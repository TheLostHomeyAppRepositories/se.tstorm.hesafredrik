'use strict';

const MESSAGE_ORDER = ['Alert', 'Update', 'Cancel'];
const PUBLIC_STATUSES = ['Actual', 'Exercise'];
const GEOCODES = { Kommun: /^\d{4}$/, Län: /^(?!00)\d{2}$/, Sverige: /^00$/ };

function items(value) {
  return Array.isArray(value) ? value : [];
}

function string(value) {
  return typeof value === 'string' ? value : '';
}

function words(value) {
  return [...new Set(string(value).trim().split(/\s+/).filter(Boolean))];
}

function sentTime(value) {
  const date = string(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(date)) return NaN;
  return Date.parse(date);
}

function messageKey(sender, identifier, sent) {
  if (!string(sender).trim() || !string(identifier).trim() || !Number.isFinite(sent)) return null;
  return JSON.stringify([sender, identifier, sent]);
}

function normalizeArea(area) {
  const codes = items(area && area.geocode)
    .filter((geo) => geo && typeof geo.valueName === 'string'
      && Object.prototype.hasOwnProperty.call(GEOCODES, geo.valueName)
      && GEOCODES[geo.valueName].test(string(geo.value)))
    .map((geo) => geo.value);
  return codes.length ? { description: string(area.areaDesc), codes } : null;
}

function normalizeInfo(info) {
  if (!info || !(string(info.description).trim() || string(info.event).trim())) return null;
  const areas = items(info.area).map(normalizeArea).filter(Boolean);
  return areas.length ? { info, areas } : null;
}

function compareVersions(a, b) {
  return a.sent - b.sent || a.order - b.order || Number(a.key > b.key) - Number(a.key < b.key);
}

function normalizeAlerts(alerts, endpoint) {
  const result = [];
  for (const alert of alerts) {
    if (!alert || alert.scope !== 'Public') continue;
    const { status, msgType } = alert;
    if (!(PUBLIC_STATUSES.includes(status) || (endpoint === 'test' && status === 'Test'))) continue;
    const order = MESSAGE_ORDER.indexOf(msgType);
    const ids = words(alert.incidents);
    const sent = sentTime(alert.sent);
    const key = messageKey(alert.sender, alert.identifier, sent);
    if (order < 0 || !ids.length || !key) continue;

    const references = words(alert.references).map((reference) => {
      const [sender, identifier, date, extra] = reference.split(',');
      const referenceSent = sentTime(date);
      return extra === undefined && referenceSent <= sent ? messageKey(sender, identifier, referenceSent) : null;
    }).filter(Boolean);
    const info = items(alert.info).map(normalizeInfo).filter(Boolean);
    if (!info.length && msgType !== 'Cancel') continue;
    result.push({
      ids, version: { key, sent, order }, msgType, status, references, info,
    });
  }
  return result.sort((a, b) => compareVersions(a.version, b.version));
}

function matchesArea(deviceCode, alertCode) {
  return deviceCode === '00' || alertCode === '00' || deviceCode === alertCode
    || (deviceCode.length !== alertCode.length && deviceCode.slice(0, 2) === alertCode.slice(0, 2));
}

function getDisplay(alert, deviceCode, language) {
  let best = null;
  for (const { info, areas } of alert.info) {
    const matchingAreas = areas.filter(({ codes }) => codes.some((code) => matchesArea(deviceCode, code)));
    if (!matchingAreas.length) continue;
    const infoLanguage = string(info.language).toLowerCase().split('-')[0];
    const rank = infoLanguage === language ? 2 : Number(infoLanguage === 'sv');
    const { status } = alert;
    const display = {
      rank,
      tokens: {
        message: string(info.description).trim() ? info.description : info.event,
        description: string(info.description),
        severity: string(info.severity),
        urgency: string(info.urgency),
        event: string(info.event),
        area: matchingAreas[0].description,
        status,
        exercise: status === 'Exercise',
        test: status === 'Test',
      },
    };
    if (!best || rank > best.rank) best = display;
  }
  return best;
}

function latestDisplay(records) {
  let latest = null;
  for (const record of records.values()) {
    if (record.display && (!latest || compareVersions(record.version, latest.version) > 0)) {
      latest = record;
    }
  }
  return latest && latest.display.tokens;
}

function addLinks(previous, links) {
  const merged = [...new Set([...previous, ...links])];
  return merged.length === previous.length ? previous : merged;
}

function applyAlert(records, alert, deviceCode, language) {
  const {
    ids, version, references, msgType,
  } = alert;
  const cancel = msgType === 'Cancel';
  const targets = new Set(ids);
  const related = new Set();
  for (const [id, record] of records) {
    if (record.links.includes(version.key) && (!cancel || targets.has(id))) related.add(id);
  }
  const unknownReferences = [];
  for (const key of references) {
    const owners = [...records].filter(([, record]) => record.links.includes(key));
    if (!owners.length) unknownReferences.push(key);
    for (const [id] of owners) {
      // A shared reference cannot widen a Cancel beyond its named incidents.
      if (!cancel || owners.length === 1 || ids.includes(id)) related.add(id);
    }
  }
  for (const id of related) targets.add(id);
  const sharedWarning = !cancel && ids.length > 1;
  // A shared warning records its key on every named incident. A late reference
  // can add targets on replay without making the warning new again.
  const sharedReplay = sharedWarning && ids.every((id) => {
    const record = records.get(id);
    return record && record.links.includes(version.key);
  });
  // A newer linked record can supersede an alias of a single incident.
  const supersededAlias = !cancel && !sharedWarning
    && [...related].some((id) => compareVersions(version, records.get(id).version) < 0);
  // Only keep unambiguous aliases, or tombstones for explicit Cancel references.
  const unresolvedLinks = cancel || (targets.size === 1 && references.length === 1) ? unknownReferences : [];
  const display = cancel ? null : getDisplay(alert, deviceCode, language);
  const replaced = new Map();
  let alreadySeen = false;

  for (const id of targets) {
    const previous = records.get(id);
    if (!previous && supersededAlias) continue;
    const order = previous ? compareVersions(version, previous.version) : 1;
    const knownLinks = previous ? previous.links : [];
    const seen = knownLinks.includes(version.key);
    const links = addLinks(knownLinks, [version.key, ...unresolvedLinks]);
    if (order <= 0) {
      const betterDisplay = order === 0 && display && (!previous.display || display.rank > previous.display.rank);
      if (order === 0 || seen) alreadySeen = true;
      if (betterDisplay || links !== knownLinks) {
        records.set(id, {
          version: previous.version,
          links,
          display: betterDisplay ? display : previous.display,
        });
      }
      continue;
    }

    if (seen) alreadySeen = true;
    records.set(id, { version, links, display });
    if (sharedWarning && seen) continue;
    if (previous && previous.display) replaced.set(id, previous);
    if (display) replaced.set(id, records.get(id));
  }

  if ((sharedWarning ? sharedReplay : alreadySeen) || !replaced.size) return null;
  if (cancel) {
    const { message, area } = latestDisplay(replaced);
    return { cancel, tokens: { message, area, incident_id: ids.join(' ') } };
  }
  if (!display) return null;
  const tokens = { incident_id: ids.join(' ') };
  Object.assign(tokens, display.tokens);
  return {
    cancel,
    key: version.key,
    incidentIds: [...replaced.keys()],
    tokens,
  };
}

module.exports = { normalizeAlerts, applyAlert, latestDisplay };
