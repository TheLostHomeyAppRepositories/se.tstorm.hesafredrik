'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const examples = require('./fixtures/sr-v3-examples.json');
const flowCards = require('../se.tstorm.hesafredrik/drivers/vma/driver.flow.compose.json').triggers;
const { getHealth } = require('../se.tstorm.hesafredrik/api');

const source = path.join(__dirname, '../se.tstorm.hesafredrik');
const [translated, local, closed, technical, closedTechnical, exercise] = examples.alerts;
const [newCard, cancelCard] = flowCards.map(({ id }) => id);
const copy = value => JSON.parse(JSON.stringify(value));
const feed = alerts => ({ data: { timestamp: examples.timestamp, alerts } });
const reference = ({ sender, identifier, sent }) => `${sender},${identifier},${sent}`;
const area = (valueName, value) => ({ areaDesc: `Testområde ${value}`, geocode: [{ valueName, value }] });

function message(name, options = {}) {
  const { minute = 1, incident = name, areas = [area('Kommun', '2425')], ...fields } = options;
  return {
    ...translated,
    identifier: `CAP-${name}`,
    incidents: incident,
    sent: `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`,
    info: [{ ...translated.info[0], description: `Syntetiskt ${name}`, area: areas }],
    ...fields,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(callback => { resolve = callback; });
  return { promise, resolve };
}

function fixture(fetch, language = 'sv', jitter = 0) {
  let now = Date.parse('2026-01-01T00:00:00Z');
  let timerId = 0;
  const timers = new Map();
  const calls = [];
  const logs = [];
  const errors = [];
  const devices = [];
  const flow = [];
  const cards = new Map(flowCards.map(({ id, tokens: schema }) => [id, {
    registerRunListener(listener) { this.run = listener; },
    async trigger(device, tokens, state) {
      assert.deepEqual(Object.keys(tokens).sort(), schema.map(({ name }) => name).sort());
      for (const { name, type } of schema) assert.equal(typeof tokens[name], type);
      if (await this.run({ device }, state)) flow.push({ id, device, tokens: copy(tokens), state: copy(state) });
    },
  }]));
  const homey = {
    i18n: { getLanguage: () => language },
    drivers: { getDriver: id => { assert.equal(id, 'vma'); return driver; } },
    flow: { getDeviceTriggerCard: id => cards.get(id) },
    setTimeout(callback, delay) {
      timers.set(++timerId, { callback, at: now + delay });
      return timerId;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  class Component {
    log(...args) { logs.push(args); }
    error(...args) { logs.push(args); errors.push(args); }
  }
  const sdk = { App: Component, Device: Component, Driver: Component };
  const axios = {
    CancelToken: { source: () => {
      const token = { cancelled: false };
      return { token, cancel() { token.cancelled = true; } };
    } },
    get(url, options) {
      const endpoint = {
        'https://vmaapi.sr.se/api/v3/alerts': 'production',
        'https://vmaapi.sr.se/testapi/v3/alerts': 'test',
      }[url];
      assert.ok(endpoint);
      assert.equal(options.headers.Accept, 'application/json');
      assert.equal(options.timeout, 10000);
      calls.push({ endpoint, at: now, token: options.cancelToken });
      return fetch(endpoint);
    },
  };
  function load(file) {
    const filename = path.join(source, file);
    const requireLocal = createRequire(filename);
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module,
      Date: { now: () => now, parse: Date.parse },
      Math: Object.assign(Object.create(Math), { random: () => jitter }),
      require: name => ({ homey: sdk, axios }[name] || requireLocal(name)),
    }, { filename });
    return new module.exports();
  }

  const driver = Object.assign(load('drivers/vma/driver.js'), { homey, getDevices: () => devices });
  const app = Object.assign(load('app.js'), { homey });
  homey.app = app;

  async function add(code, { testing = false, store = {} } = {}) {
    const d = load('drivers/vma/device.js');
    const caps = { onoff: null, alarm_generic: null, message: null };
    let settings = { test_mode: testing };
    const listeners = new Map();
    Object.assign(d, {
      homey, driver, store, caps,
      getName: () => code,
      getData: () => ({ id: code }),
      getSettings: () => ({ ...settings }),
      async changeMode(testMode) {
        const newSettings = { test_mode: testMode };
        await d.onSettings({ oldSettings: settings, newSettings, changedKeys: ['test_mode'] });
        settings = newSettings;
      },
      async switchOnOff(value) {
        await listeners.get('onoff')(value);
        caps.onoff = value;
      },
      hasCapability: name => Object.hasOwn(caps, name),
      getCapabilityValue: name => caps[name],
      async setCapabilityValue(name, value) { caps[name] = value; },
      registerCapabilityListener: (name, listener) => listeners.set(name, listener),
      getStoreValue: name => Object.hasOwn(store, name) ? copy(store[name]) : null,
      async setStoreValue(name, value) { store[name] = copy(value); },
    });
    await d.onInit();
    devices.push(d);
    return d;
  }

  function next() {
    const [id, entry] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    timers.delete(id);
    now = entry.at;
    return entry.callback();
  }
  async function advance(ms) {
    const until = now + ms;
    while ([...timers.values()].some(({ at }) => at <= until)) await next();
    now = until;
  }
  async function start() {
    await driver.onInit();
    await app.onInit();
  }
  const events = device => flow.filter(event => event.device === device).map(({ id, tokens }) => [id, tokens.incident_id]);
  return { app, driver, devices, calls, logs, errors, timers, cards, start, add, next, advance, events, flow, now: () => now };
}

test('six SR-shaped examples reach the real run listeners, with geography, locale and status filters', async () => {
  const f = fixture(async () => feed(examples.alerts), 'en');
  await f.start();
  const municipality = await f.add('2425');
  const county = await f.add('24');
  const nearby = await f.add('2480');
  const nationwide = await f.add('00');
  const testing = await f.add('00', { testing: true });
  await f.advance(2000);
  assert.deepEqual(f.calls.map(({ endpoint }) => endpoint), ['production', 'test']);
  assert.deepEqual(f.events(municipality), [[newCard, translated.incidents], [newCard, exercise.incidents]]);
  assert.deepEqual(f.events(county), f.events(municipality));
  assert.deepEqual(f.events(nearby), [[newCard, exercise.incidents]]);
  assert.deepEqual(f.events(nationwide), [[newCard, translated.incidents], [newCard, local.incidents], [newCard, exercise.incidents]]);
  assert.deepEqual(f.events(testing), [[newCard, translated.incidents], [newCard, local.incidents], [newCard, technical.incidents], [newCard, exercise.incidents]]);
  const [first, second] = f.flow.filter(event => event.device === municipality);
  assert.deepEqual(first.state, {});
  assert.equal(first.tokens.message, translated.info[1].description);
  assert.equal(second.tokens.exercise, true);
  assert.equal(f.flow.find(event => event.tokens.incident_id === technical.incidents).tokens.test, true);
  assert.equal(await f.cards.get(newCard).run({ device: municipality }, {}), true);
  await municipality.switchOnOff(false);
  assert.equal(await f.cards.get(newCard).run({ device: municipality }, {}), false);
  assert.equal(await f.cards.get(cancelCard).run({ device: municipality }, {}), false);
  assert.deepEqual(f.errors, []);
});

test('validates geocode pairs, matches a county to its municipalities, and skips malformed entries', async () => {
  const countyAlert = message('county', { areas: [null, { geocode: [null, { valueName: 'Kommun', value: '01' }] }, area('Län', '01')] });
  const localAlert = message('local', { minute: 2, areas: [{ areaDesc: 'Switch', geocode: [area('Kommun', '2425').geocode[0], area('Kommun', '0180').geocode[0]] }] });
  localAlert.info.unshift(null, { description: 'Malformed', language: {}, area: {} });
  const bad = [null, 8, [], {}, { ...countyAlert, identifier: null }, { ...countyAlert, sent: '1' },
    { ...countyAlert, status: 'System' }, { ...countyAlert, scope: 'Private' },
    message('badArea', { areas: [area('Län', '00'), area('Sverige', '01'), area('Kommun', 140), area(['Kommun'], '0140')] }),
    { ...countyAlert, msgType: 'Error' }];
  const f = fixture(async () => feed([...bad, localAlert, countyAlert]));
  await f.start();
  const municipality = await f.add('0140');
  const county = await f.add('01');
  const otherMunicipality = await f.add('0180');
  const otherCounty = await f.add('24');
  const nationwide = await f.add('00');
  await f.advance(2000);
  assert.deepEqual(f.events(municipality), [[newCard, 'county']]);
  assert.deepEqual(f.events(county), [[newCard, 'county'], [newCard, 'local']]);
  assert.deepEqual(f.events(otherMunicipality), f.events(county));
  assert.deepEqual(f.events(otherCounty), [[newCard, 'local']]);
  assert.deepEqual(f.events(nationwide), f.events(county));
  assert.deepEqual(f.errors, []);
});

test('real pairing handlers expose existing county, municipality and nationwide IDs', async () => {
  const f = fixture(async () => feed([]));
  await f.start();
  const handlers = new Map();
  await f.driver.onPair({ setHandler: (id, listener) => handlers.set(id, listener) });
  await handlers.get('set_county')({ id: '24' });
  const regional = (await handlers.get('list_devices')()).map(device => device.data.id);
  assert.equal(regional[0], '24');
  assert.ok(regional.includes('2425'));
  await handlers.get('set_county')({ id: '00' });
  assert.deepEqual(copy(await handlers.get('list_devices')()).map(device => device.data.id), ['00']);
});

test('mixed order, repeated reads and restart give ordered explicit transitions and latest active display', async () => {
  const alert = message('first');
  const other = message('remaining', { minute: 2 });
  const update = message('update', { minute: 3, msgType: 'Update', incident: 'first', references: reference(alert) });
  const cancel = message('cancel', { minute: 4, msgType: 'Cancel', incident: 'first', references: reference(update), info: null });
  let alerts = [update, other, alert, update];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const device = await f.add('2425');
  await f.advance(2000);
  assert.deepEqual(f.events(device), [[newCard, 'first'], [newCard, 'remaining'], [newCard, 'first']]);
  assert.equal(device.caps.message, 'Syntetiskt update');
  alerts = [cancel, alert, update, other, cancel];
  await f.advance(30000);
  assert.deepEqual(f.events(device).at(-1), [cancelCard, 'first']);
  assert.equal(f.flow.at(-1).tokens.message, 'Syntetiskt update');
  assert.equal(device.caps.message, 'Syntetiskt remaining');
  alerts.reverse();
  await f.advance(30000);
  assert.equal(f.events(device).length, 4);
  await f.app.onUninit();

  const restarted = fixture(async () => feed(alerts));
  await restarted.start();
  const restored = await restarted.add('2425', { store: device.store });
  assert.equal(restored.caps.message, 'Syntetiskt remaining');
  await restarted.advance(2000);
  alerts = [];
  await restarted.advance(30000);
  assert.equal(restored.caps.message, 'Syntetiskt remaining');
  assert.equal(restored.caps.alarm_generic, true);
  assert.deepEqual(restarted.events(restored), []);
});

test('an area-less cancel resolves a list of IDs and extended references, including after restart', async () => {
  const first = message('one', { incident: 'one\t two' });
  const additional = message('three', { minute: 2 });
  const linked = message('four', { minute: 3 });
  const cancel = message('multi', { minute: 4, msgType: 'Cancel', incident: 'one\n  two alias', info: [],
    references: `${reference(additional).replace('00:02:00Z', '01:02:00+01:00')}\t${reference(linked)} bad-reference` });
  let alerts = [first, additional, linked];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const device = await f.add('24');
  await f.advance(2000);
  assert.deepEqual(f.events(device), [[newCard, 'one two'], [newCard, 'three'], [newCard, 'four']]);
  alerts = [cancel];
  await f.advance(30000);
  assert.deepEqual(f.events(device).at(-1), [cancelCard, 'one two alias']);
  assert.equal(device.caps.alarm_generic, false);
  assert.equal(device.caps.message, null);
  await f.app.onUninit();

  alerts = [linked, cancel, first, additional];
  const restarted = fixture(async () => feed(alerts));
  await restarted.start();
  const restored = await restarted.add('24', { store: device.store });
  await restarted.advance(2000);
  assert.equal(restored.caps.alarm_generic, false);
  assert.deepEqual(restarted.events(restored), []);
});

for (const sharedReference of [false, true]) {
  test(`Cancel A leaves B active after a shared update and late Alert B (shared reference: ${sharedReference})`, async () => {
    const a = message('A');
    const b = message('B', { minute: 2 });
    const update = message('AB', { minute: 3, msgType: 'Update', incident: 'A B',
      references: `${reference(a)} ${reference(b)}` });
    const cancelA = message('close-A', { minute: 4, msgType: 'Cancel', incident: 'A', info: null,
      references: reference(sharedReference ? update : a) });
    const cancelB = message('close-B', { minute: 5, msgType: 'Cancel', incident: 'B', info: null,
      references: reference(b) });
    let alerts = [a];
    const f = fixture(async () => feed(alerts));
    await f.start();
    const device = await f.add('24');
    await f.advance(2000);
    alerts = [update];
    await f.advance(30000);
    alerts = [b];
    await f.advance(30000);
    alerts = [cancelA];
    await f.advance(30000);
    assert.deepEqual(f.events(device), [[newCard, 'A'], [newCard, 'A B'], [cancelCard, 'A']]);
    assert.equal(device.caps.alarm_generic, true);
    assert.equal(device.caps.message, 'Syntetiskt AB');
    alerts = [cancelB];
    await f.advance(30000);
    assert.deepEqual(f.events(device).at(-1), [cancelCard, 'B']);
    assert.equal(device.caps.alarm_generic, false);
  });
}

test('a test Cancel with the same incident ID can close only the test device', async () => {
  const alert = message('shared');
  const testAlert = message('test', { incident: 'shared', status: 'Test' });
  const cancel = message('test-cancel', { minute: 2, msgType: 'Cancel', incident: 'shared', status: 'Test',
    info: [], references: reference(testAlert) });
  let cancelRead = false;
  const f = fixture(async endpoint => feed(cancelRead ? [cancel] : [endpoint === 'test' ? testAlert : alert]));
  await f.start();
  const production = await f.add('24');
  const testing = await f.add('24', { testing: true });
  await f.advance(2000);
  cancelRead = true;
  await f.advance(30000);
  assert.deepEqual(f.events(production), [[newCard, 'shared']]);
  assert.deepEqual(f.events(testing), [[newCard, 'shared'], [cancelCard, 'shared']]);
  assert.equal(production.caps.message, 'Syntetiskt shared');
  assert.equal(testing.caps.message, null);
});

test('a same-time Cancel wins regardless of list order and leaves other incidents active', async () => {
  const alert = message('pair', { incident: 'one two' });
  const cancel = message('close-one', { msgType: 'Cancel', incident: 'one', info: null });
  const update = message('update-two', { msgType: 'Update', incident: 'two' });
  let alerts = [cancel, update, alert];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const device = await f.add('24');
  await f.advance(2000);
  assert.deepEqual(f.events(device), [[newCard, 'one two'], [newCard, 'two'], [cancelCard, 'one']]);
  assert.equal(device.caps.message, 'Syntetiskt update-two');
  alerts = [...alerts].reverse();
  await f.advance(30000);
  assert.equal(f.events(device).length, 3);
  assert.equal(device.caps.message, 'Syntetiskt update-two');
});

test('Cancel before Alert suppresses replay, and Update can change the affected area without a Cancel', async () => {
  const original = message('original');
  const moved = message('moved', { minute: 3, msgType: 'Update', incident: 'original', areas: [area('Kommun', '0180')], references: reference(original) });
  const late = message('late', { minute: 2 });
  const earlyCancel = message('earlyCancel', { minute: 4, msgType: 'Cancel', incident: 'alias', info: null, references: reference(late) });
  let alerts = [original, earlyCancel];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const wasAffected = await f.add('2425');
  const nowAffected = await f.add('0180');
  await f.advance(2000);
  alerts = [late, moved];
  await f.advance(30000);
  assert.deepEqual(f.events(wasAffected), [[newCard, 'original']]);
  assert.equal(wasAffected.caps.alarm_generic, false);
  assert.deepEqual(f.events(nowAffected), [[newCard, 'original']]);
  assert.equal(nowAffected.caps.message, 'Syntetiskt moved');
  alerts = [original, moved, late, earlyCancel];
  await f.advance(30000);
  assert.equal(wasAffected.caps.alarm_generic, false);
  assert.equal(nowAffected.caps.message, 'Syntetiskt moved');
  assert.equal(f.flow.length, 2);
});

test('late translation of a CAP identifier updates the display without replaying a Flow', async () => {
  let alert = { ...translated, info: translated.info.slice(0, 1) };
  const f = fixture(async () => feed([alert]), 'en');
  await f.start();
  const device = await f.add('2425');
  await f.advance(2000);
  assert.equal(device.caps.message, translated.info[0].description);
  alert = translated;
  await f.advance(30000);
  assert.equal(device.caps.message, translated.info[1].description);
  assert.deepEqual(f.events(device), [[newCard, translated.incidents]]);
});

for (const lateTranslation of [false, true]) {
  test(`a shared Update does not warn again when a late reference expands its targets (translation: ${lateTranslation})`, async () => {
    const original = message('AC', { incident: 'A C' });
    const update = message('AB', { minute: 2, msgType: 'Update', incident: 'A B',
      references: reference(original) });
    const english = { ...update.info[0], language: 'en', description: 'Translated AB' };
    let alerts = [update];
    const f = fixture(async () => feed(alerts), 'en');
    await f.start();
    const device = await f.add('2425');
    await f.advance(2000);
    assert.deepEqual(f.events(device), [[newCard, 'A B']]);
    assert.equal(f.flow[0].tokens.message, 'Syntetiskt AB');

    alerts = [original];
    await f.advance(30000);
    const expected = [[newCard, 'A B'], [newCard, 'A C']];
    assert.deepEqual(f.events(device), expected);
    assert.equal(new Map(device.store.vma_poll_state.production).get('C').version.sent, Date.parse(original.sent));

    alerts = [lateTranslation ? { ...update, info: [...update.info, english] } : update];
    await f.advance(30000);
    const display = lateTranslation ? english.description : update.info[0].description;
    const records = new Map(device.store.vma_poll_state.production);
    assert.equal(records.get('C').version.sent, Date.parse(update.sent));
    assert.equal(device.caps.message, display);
    assert.deepEqual(f.events(device), expected);
  });
}

test('a shared Update can first warn through a reference when its direct incidents are closed', async () => {
  const original = message('AC', { incident: 'A C', areas: [area('Kommun', '0180')] });
  const update = message('AB', { minute: 2, msgType: 'Update', incident: 'A B',
    references: reference(original) });
  const cancelA = message('close-A', { minute: 3, msgType: 'Cancel', incident: 'A',
    info: null, references: reference(update) });
  const cancelB = message('close-B', { minute: 4, msgType: 'Cancel', incident: 'B', info: null });
  let alerts = [original];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const device = await f.add('2425');
  await f.advance(2000);
  alerts = [cancelA, cancelB];
  await f.advance(30000);
  assert.deepEqual(f.events(device), []);

  alerts = [update];
  await f.advance(30000);
  const expected = [[newCard, 'A B']];
  assert.deepEqual(f.events(device), expected);
  const records = new Map(device.store.vma_poll_state.production);
  assert.equal(records.get('A').display, null);
  assert.equal(records.get('B').display, null);
  assert.equal(records.get('C').display.tokens.message, 'Syntetiskt AB');
  await f.advance(30000);
  assert.deepEqual(f.events(device), expected);
});

for (const history of ['Cancel first', 'rejected warning', 'acknowledged warning']) {
  test(`a late reference reconciles a shared Update after ${history}`, async () => {
    const cancelFirst = history === 'Cancel first';
    const rejected = history === 'rejected warning';
    const acknowledged = history === 'acknowledged warning';
    const original = message('AC', { incident: 'A C', areas: [area('Kommun', '0180')] });
    const update = message('AB', { minute: 2, msgType: 'Update', incident: 'A B',
      references: reference(original) });
    const cancel = message('close-AB', { minute: 3, msgType: 'Cancel', incident: 'A B',
      info: null, references: reference(update) });
    let alerts = [cancelFirst ? cancel : update];
    const fetch = async () => feed(alerts);
    const f = fixture(fetch);
    const trigger = f.cards.get(newCard).trigger;
    let attempts = 0;
    f.cards.get(newCard).trigger = async function (...args) {
      attempts++;
      if (rejected) throw new Error('Rejected warning');
      await trigger.apply(this, args);
    };
    await f.start();
    const device = await f.add('2425');
    await f.advance(2000);
    const initial = acknowledged ? [[newCard, 'A B']] : [];
    assert.deepEqual(f.events(device), initial);
    assert.equal(attempts, cancelFirst ? 0 : 1);
    assert.equal(device.store.vma_poll_state.deliveries.production.length, Number(rejected));

    alerts = [cancel, update];
    await f.advance(30000);
    assert.deepEqual(f.events(device), cancelFirst ? initial : [...initial, [cancelCard, 'A B']]);
    assert.equal(attempts, cancelFirst ? 0 : 1);
    const stored = device.store.vma_poll_state;
    assert.deepEqual(stored.deliveries.production, []);
    for (const id of ['A', 'B']) {
      const record = new Map(stored.production).get(id);
      assert.equal(record.version.sent, Date.parse(cancel.sent));
      assert.ok(record.links.includes(JSON.stringify([update.sender, update.identifier, Date.parse(update.sent)])));
    }
    await f.app.onUninit();

    alerts = [original];
    const restarted = fixture(fetch, 'en');
    await restarted.start();
    const restored = await restarted.add('2425', { store: device.store });
    await restarted.advance(2000);
    assert.deepEqual(restarted.events(restored), []);
    alerts = [update];
    await restarted.advance(30000);
    const expected = acknowledged ? [] : [[newCard, 'A B']];
    assert.deepEqual(restarted.events(restored), expected);
    assert.equal(restored.caps.message, 'Syntetiskt AB');
    const records = new Map(restored.store.vma_poll_state.production);
    assert.equal(records.get('A').display, null);
    assert.equal(records.get('B').display, null);
    assert.equal(records.get('C').version.sent, Date.parse(update.sent));

    const english = { ...update.info[0], language: 'en', description: 'Translated AB' };
    alerts = [update, { ...update, info: [...update.info, english] }];
    await restarted.advance(30000);
    assert.deepEqual(restarted.events(restored), expected);
    assert.equal(restored.caps.message, english.description);
  });
}

test('a pending shared warning keeps its queue position when a late reference survives the Cancel', async () => {
  const original = message('AC', { incident: 'A C', areas: [area('Kommun', '0180')] });
  const update = message('AB', { minute: 2, msgType: 'Update', incident: 'A B',
    references: reference(original) });
  const cancel = message('close-AB', { minute: 3, msgType: 'Cancel', incident: 'A B',
    info: null, references: reference(update) });
  let alerts = [update];
  const f = fixture(async () => feed(alerts));
  const trigger = f.cards.get(newCard).trigger;
  let attempts = 0;
  f.cards.get(newCard).trigger = async function (...args) {
    if (++attempts === 1) throw new Error('Rejected warning');
    await trigger.apply(this, args);
  };
  await f.start();
  const device = await f.add('2425');
  await f.advance(2000);
  assert.deepEqual(f.events(device), []);

  alerts = [cancel, update, original, update];
  await f.advance(30000);
  assert.deepEqual(f.events(device), [[newCard, 'A B'], [cancelCard, 'A B']]);
  assert.equal(attempts, 2);
  assert.equal(device.caps.message, 'Syntetiskt AB');
  await f.advance(30000);
  assert.equal(attempts, 2);
});

test('a shared warning acknowledgement survives a failed write in memory and stays local to the endpoint and device', async () => {
  const shared = message('AB', { incident: 'A B' });
  const fetch = async () => feed([shared, shared]);
  const f = fixture(fetch);
  await f.start();
  const device = await f.add('2425');
  const other = await f.add('24');
  const save = device.setStoreValue;
  device.setStoreValue = async (name, value) => {
    if (f.events(device).length) throw new Error('Acknowledgement write failed');
    await save(name, value);
  };
  await f.advance(2000);
  const warning = [newCard, 'A B'];
  assert.deepEqual(f.events(device), [warning]);
  assert.deepEqual(f.events(other), [warning]);
  const queue = device.store.vma_poll_state.deliveries.production;
  assert.equal(queue.length, 1);
  assert.deepEqual(queue[0].incidentIds, ['A', 'B']);
  assert.equal(f.errors.length, 1);

  device.setStoreValue = save;
  await f.advance(30000);
  assert.deepEqual(f.events(device), [warning]);
  assert.deepEqual(device.store.vma_poll_state.deliveries.production, []);
  await device.changeMode(true);
  await f.advance(100);
  assert.deepEqual(f.events(device), [warning, warning]);
  assert.deepEqual(f.events(other), [warning]);
  await device.changeMode(false);
  await f.advance(100);
  assert.deepEqual(f.events(device), [warning, warning]);
});

test('old polling stores preserve an active shared warning and retry an explicitly pending one', async () => {
  const original = message('AC', { incident: 'A C', areas: [area('Kommun', '0180')] });
  const update = message('AB', { minute: 2, msgType: 'Update', incident: 'A B',
    references: reference(original) });
  let alerts = [update];
  const fetch = async () => feed(alerts);
  const f = fixture(fetch);
  const trigger = f.cards.get(newCard).trigger;
  f.cards.get(newCard).trigger = async function (device, ...args) {
    if (device.getData().id === '24') throw new Error('Rejected warning');
    await trigger.call(this, device, ...args);
  };
  await f.start();
  const active = await f.add('2425');
  const pending = await f.add('24');
  await f.advance(2000);
  assert.deepEqual(f.events(active), [[newCard, 'A B']]);
  assert.deepEqual(f.events(pending), []);
  await f.app.onUninit();

  delete active.store.vma_poll_state.acknowledgedWarnings;
  delete pending.store.vma_poll_state.acknowledgedWarnings;
  alerts = [original, update];
  const restarted = fixture(fetch);
  await restarted.start();
  const restoredActive = await restarted.add('2425', { store: active.store });
  const restoredPending = await restarted.add('24', { store: pending.store });
  await restarted.advance(2000);
  assert.deepEqual(restarted.events(restoredActive), []);
  assert.deepEqual(restarted.events(restoredPending), [[newCard, 'A B']]);
  assert.equal(new Map(restoredActive.store.vma_poll_state.production).get('C').version.sent, Date.parse(update.sent));
});

test('legacy stored alert maps and arrays restore existing devices without replay', async () => {
  let alerts = [translated];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const regional = await f.add('2425', { store: { incidents: { [translated.incidents]: translated }, onoff: true } });
  const nationwide = await f.add('00', { store: { incidents: [translated] } });
  assert.equal(nationwide.caps.message, translated.info[0].description);
  assert.equal(regional.caps.message, translated.info[0].description);
  await f.advance(2000);
  assert.equal(f.flow.length, 0);
  alerts = [message('clear', { sent: closed.sent, msgType: 'Cancel', incidents: translated.incidents, info: [] })];
  await f.advance(30000);
  assert.deepEqual(f.events(regional), [[cancelCard, translated.incidents]]);
  assert.deepEqual(f.events(nationwide), [[cancelCard, translated.incidents]]);
  assert.equal(regional.caps.message, null);
});

for (const arrival of ['Cancel first', 'Alert first', 'Cancel first with B already active']) {
  test(`a shared Alert keeps B active and respects the A tombstone (${arrival})`, async () => {
    const cancelFirst = arrival !== 'Alert first';
    const existingB = arrival === 'Cancel first with B already active';
    const b = message('B');
    const shared = message('AB', { minute: 2, incident: 'A B' });
    const cancelA = message('close-A', { minute: 3, msgType: 'Cancel', incident: 'A',
      info: null, references: reference(shared) });
    const updateB = message('update-B', { minute: 4, msgType: 'Update', incident: 'B' });
    const cancelB = message('close-B', { minute: 5, msgType: 'Cancel', incident: 'B',
      info: null, references: reference(updateB) });
    let alerts = [...(existingB ? [b] : []), cancelFirst ? cancelA : shared];
    const f = fixture(async () => feed(alerts));
    await f.start();
    const device = await f.add('24');
    await f.advance(2000);
    alerts = [cancelFirst ? shared : cancelA];
    await f.advance(30000);
    const expected = [...(existingB ? [[newCard, 'B']] : []), [newCard, 'A B']];
    if (!cancelFirst) expected.push([cancelCard, 'A']);
    assert.deepEqual(f.events(device), expected);
    assert.equal(device.caps.message, 'Syntetiskt AB');
    const records = new Map(device.store.vma_poll_state.production);
    assert.equal(records.get('A').display, null);
    assert.equal(records.get('A').version.sent, Date.parse(cancelA.sent));
    assert.equal(records.get('B').version.sent, Date.parse(shared.sent));
    assert.ok(records.get('B').display);

    alerts = [shared, updateB, b];
    await f.advance(30000);
    expected.push([newCard, 'B']);
    assert.deepEqual(f.events(device), expected);
    assert.equal(device.caps.message, 'Syntetiskt update-B');
    alerts = [cancelB, shared];
    await f.advance(30000);
    expected.push([cancelCard, 'B']);
    assert.deepEqual(f.events(device), expected);
    assert.equal(device.caps.alarm_generic, false);
    assert.equal(device.caps.message, null);
    assert.deepEqual(new Map(device.store.vma_poll_state.production).get('A'), records.get('A'));
  });
}

for (const endpoint of ['production', 'test']) {
  test(`a rejected store write retains an omitted Cancel on ${endpoint}`, async () => {
    const status = endpoint === 'test' ? 'Test' : 'Actual';
    const testing = endpoint === 'test';
    const other = message('remaining', { status });
    const warning = message('warning', { minute: 2, status });
    const cancel = message('clear', { minute: 3, msgType: 'Cancel', incident: 'warning', info: null, status });
    let alerts = [other, warning];
    const f = fixture(async current => feed(current === endpoint ? alerts : []));
    await f.start();
    const device = await f.add('2425', { testing });
    const unaffected = await f.add('24', { testing });
    await f.advance(2000);
    const initial = [[newCard, 'remaining'], [newCard, 'warning']];
    assert.deepEqual(f.events(device), initial);
    const save = device.setStoreValue;
    device.setStoreValue = async () => { throw new Error('Temporary store failure'); };
    alerts = [cancel];
    await f.advance(30000);
    assert.equal(device.caps.message, 'Syntetiskt warning');
    assert.deepEqual(f.events(device), initial);
    const expected = [...initial, [cancelCard, 'warning']];
    assert.deepEqual(f.events(unaffected), expected);
    assert.equal(unaffected.caps.message, 'Syntetiskt remaining');

    alerts = [];
    await f.advance(30000);
    assert.deepEqual(f.events(device), initial);
    device.setStoreValue = save;
    await f.advance(30000);
    assert.deepEqual(f.events(device), expected);
    assert.equal(device.caps.message, 'Syntetiskt remaining');
    assert.equal(device.caps.alarm_generic, true);
    alerts = [warning, cancel];
    await f.advance(30000);
    assert.deepEqual(f.events(device), expected);
    assert.deepEqual(f.events(unaffected), expected);
    assert.deepEqual(f.errors, [[`VMA ${endpoint} processing failed: store`]]);
  });
}

test('a failed production Cancel stays pending across a mode switch and precedes a newer warning', async () => {
  const warning = message('warning');
  const cancel = message('clear', { minute: 2, msgType: 'Cancel', incident: 'warning', info: null });
  const reopened = message('reopened', { minute: 3, incident: 'warning' });
  const testWarning = message('test-warning', { incident: 'warning', status: 'Test' });
  let production = [warning];
  const f = fixture(async endpoint => feed(endpoint === 'production' ? production : [testWarning]));
  await f.start();
  const device = await f.add('24');
  await f.advance(2000);
  const save = device.setStoreValue;
  device.setStoreValue = async () => { throw new Error('Temporary store failure'); };
  production = [cancel];
  await f.advance(30000);
  device.setStoreValue = save;

  await device.changeMode(true);
  await f.advance(100);
  const expected = [[newCard, 'warning'], [newCard, 'warning']];
  assert.deepEqual(f.events(device), expected);
  assert.equal(device.caps.message, 'Syntetiskt test-warning');
  const productionRecord = new Map(device.store.vma_poll_state.production).get('warning');
  assert.equal(productionRecord.version.sent, Date.parse(warning.sent));

  production = [reopened];
  await device.changeMode(false);
  await f.advance(100);
  expected.push([cancelCard, 'warning'], [newCard, 'warning']);
  assert.deepEqual(f.events(device), expected);
  assert.equal(device.caps.message, 'Syntetiskt reopened');
  const lateCancel = message('late-clear', { minute: 2, msgType: 'Cancel', incident: 'warning',
    references: reference(warning), info: null });
  production = [cancel, lateCancel];
  await f.advance(30000);
  assert.deepEqual(f.events(device), expected);
  assert.equal(device.caps.message, 'Syntetiskt reopened');
});

test('a restart before the first successful Cancel write restores the last durable warning', async () => {
  const warning = message('warning');
  const cancel = message('clear', { minute: 2, msgType: 'Cancel', incident: 'warning', info: null });
  let alerts = [warning];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const device = await f.add('24');
  await f.advance(2000);
  device.setStoreValue = async () => { throw new Error('Temporary store failure'); };
  alerts = [cancel];
  await f.advance(30000);
  assert.equal(f.errors.length, 1);
  await f.app.onUninit();

  alerts = [];
  const restarted = fixture(async () => feed(alerts));
  await restarted.start();
  const restored = await restarted.add('24', { store: device.store });
  await restarted.advance(2000);
  assert.equal(restored.caps.message, 'Syntetiskt warning');
  assert.equal(restored.caps.alarm_generic, true);
  assert.deepEqual(restarted.events(restored), []);
});

test('a rejected device storage write has no partial effects and retries independently from another device', async () => {
  const alert = message('one');
  const cancel = message('clear', { minute: 2, msgType: 'Cancel', incident: 'one', info: null });
  let alerts = [alert];
  const f = fixture(async () => feed(alerts));
  await f.start();
  const device = await f.add('2425');
  const other = await f.add('24');
  const save = device.setStoreValue;
  let fail = true;
  device.setStoreValue = async (name, value) => {
    if (fail) throw new Error('Temporary store failure');
    await save(name, value);
  };
  await f.advance(2000);
  assert.equal(device.caps.message, null);
  assert.deepEqual(f.events(device), []);
  assert.deepEqual(f.events(other), [[newCard, 'one']]);
  fail = false;
  await f.advance(30000);
  assert.deepEqual(f.events(device), [[newCard, 'one']]);
  fail = true;
  alerts = [cancel];
  await f.advance(30000);
  assert.equal(device.caps.alarm_generic, true);
  assert.deepEqual(f.events(other), [[newCard, 'one'], [cancelCard, 'one']]);
  fail = false;
  await f.advance(30000);
  assert.equal(device.caps.alarm_generic, false);
  assert.deepEqual(f.events(device), f.events(other));
  assert.equal(f.errors.length, 2);
});

for (const endpoint of ['production', 'test']) {
  test(`rejected warning and Cancel retry without replaying acknowledged Flows on ${endpoint}`, async () => {
    const testing = endpoint === 'test';
    const options = { status: testing ? 'Test' : 'Actual' };
    const warning = message('retry', options);
    const other = message('acknowledged', { ...options, minute: 2 });
    const cancel = message('clear', { ...options, minute: 3, msgType: 'Cancel', incident: 'retry', info: null });
    let alerts = [warning, other];
    const fetch = async current => feed(current === endpoint ? alerts : []);
    const f = fixture(fetch);
    const diagnostics = (run, phase) => run.logs.filter(([label, context]) => {
      if (!label.startsWith('VMA Flow trigger ')) return false;
      const log = JSON.parse(context);
      return log.incident_id === 'retry' && log.phase === phase;
    });
    const entry = (event, phase) => [`VMA Flow trigger ${event}`, JSON.stringify({ phase, incident_id: 'retry', endpoint, device: '24' })];
    const newTrigger = f.cards.get(newCard).trigger;
    f.cards.get(newCard).trigger = async function (device, tokens, state) {
      if (tokens.incident_id === 'retry') throw new Error(`Rejected warning: ${tokens.message}`);
      await newTrigger.call(this, device, tokens, state);
    };
    await f.start();
    const device = await f.add('24', { testing });
    await f.advance(2000);
    assert.deepEqual(f.events(device), [[newCard, 'acknowledged']]);
    assert.equal(device.caps.message, 'Syntetiskt acknowledged');
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.errors, [[`VMA ${endpoint} processing failed: trigger`]]);
    assert.deepEqual(diagnostics(f, 'warning'), [entry('attempt', 'warning')]);
    await f.app.onUninit();

    const restarted = fixture(fetch);
    const cancelTrigger = restarted.cards.get(cancelCard).trigger;
    let cancelAttempts = 0;
    restarted.cards.get(cancelCard).trigger = async function (device, tokens, state) {
      if (++cancelAttempts === 1) throw new Error(`Rejected Cancel: ${tokens.message}`);
      await cancelTrigger.call(this, device, tokens, state);
    };
    await restarted.start();
    const restored = await restarted.add('24', { testing, store: device.store });
    await restarted.advance(2000);
    assert.deepEqual(restarted.events(restored), [[newCard, 'retry']]);
    alerts = [cancel];
    await restarted.advance(30000);
    assert.equal(restored.caps.message, 'Syntetiskt acknowledged');
    assert.deepEqual(restarted.events(restored), [[newCard, 'retry']]);
    assert.equal(restarted.errors.length, 1);
    await restarted.advance(60000);
    assert.equal(cancelAttempts, 2);
    assert.deepEqual(restarted.events(restored), [[newCard, 'retry'], [cancelCard, 'retry']]);
    assert.deepEqual(diagnostics(restarted, 'warning'), [entry('attempt', 'warning'), entry('returned', 'warning')]);
    assert.deepEqual(diagnostics(restarted, 'cancel'), [
      entry('attempt', 'cancel'), entry('attempt', 'cancel'), entry('returned', 'cancel'),
    ]);
    await restarted.advance(30000);
    assert.equal(diagnostics(restarted, 'cancel').length, 3);
  });
}

for (const form of ['seconds', 'date']) {
  test(`Retry-After (${form}) isolates backoff while empty and failed reads preserve state`, async () => {
    let productionReads = 0;
    const f = fixture(async endpoint => {
      if (endpoint === 'test') return feed([technical]);
      productionReads++;
      if (productionReads === 1) return feed([translated]);
      if (productionReads === 2) throw Object.assign(new Error('throttled'), { response: { status: 429,
        headers: { 'Retry-After': form === 'seconds' ? '90' : new Date(f.now() + 90000).toUTCString() } } });
      if (productionReads === 3) return { data: { alerts: null } };
      if (productionReads === 4) throw new Error('timeout');
      return feed([]);
    });
    await f.start();
    const production = await f.add('00');
    const testing = await f.add('00', { testing: true });
    await f.advance(32000);
    assert.equal(productionReads, 2);
    f.app.requestPoll('production');
    await f.advance(89999);
    assert.equal(productionReads, 2);
    assert.equal(f.calls.filter(call => call.endpoint === 'test').length, 4);
    await f.advance(1);
    assert.equal(productionReads, 3);
    await f.advance(59999);
    assert.equal(productionReads, 3);
    await f.advance(120001);
    assert.equal(productionReads, 5);
    assert.deepEqual(f.events(production), [[newCard, translated.incidents]]);
    assert.deepEqual(f.events(testing), [[newCard, technical.incidents]]);
    assert.equal(production.caps.alarm_generic, true);
    assert.equal(production.caps.message, translated.info[0].description);
  });
}

test('in-flight requests neither overlap nor delay the other endpoint', async () => {
  const pendingRequest = deferred();
  const f = fixture(endpoint => endpoint === 'test' ? Promise.resolve(feed([technical])) : pendingRequest.promise);
  await f.start();
  await f.add('00');
  const testing = await f.add('00', { testing: true });
  const pending = f.next();
  f.app.requestPoll('production');
  f.app.requestPoll('production');
  await f.advance(60000);
  assert.equal(f.calls.filter(call => call.endpoint === 'production').length, 1);
  assert.equal(f.calls.filter(call => call.endpoint === 'test').length, 3);
  assert.deepEqual(f.events(testing), [[newCard, technical.incidents]]);
  pendingRequest.resolve(feed([translated]));
  await pending;
  await f.advance(0);
  assert.equal(f.calls.filter(call => call.endpoint === 'production').length, 2);
});

test('test mode changes invalidate pending responses, including a round trip back to the original mode', async () => {
  const oldProduction = deferred();
  const oldTest = deferred();
  let productionReads = 0;
  let testReads = 0;
  const f = fixture(endpoint => {
    if (endpoint === 'production') return ++productionReads === 1 ? oldProduction.promise : Promise.resolve(feed([local]));
    return ++testReads === 1 ? oldTest.promise : Promise.resolve(feed([technical]));
  });
  await f.start();
  const switched = await f.add('00');
  const unchanged = await f.add('00');
  const alreadyTesting = await f.add('00', { testing: true });
  const pendingProduction = f.next();
  const pendingTest = f.next();
  await switched.changeMode(true);
  await switched.changeMode(false);
  oldProduction.resolve(feed([translated]));
  await pendingProduction;
  assert.deepEqual(f.events(switched), []);
  assert.deepEqual(f.events(unchanged), [[newCard, translated.incidents]]);
  await switched.changeMode(true);
  oldTest.resolve(feed([closed, closedTechnical]));
  await pendingTest;
  assert.deepEqual(f.events(switched), []);
  assert.equal(switched.caps.message, null);
  await f.advance(100);
  assert.deepEqual(f.events(switched), [[newCard, technical.incidents]]);
  assert.deepEqual(f.events(alreadyTesting), [[newCard, technical.incidents]]);
  await switched.changeMode(false);
  assert.equal(switched.caps.message, null);
  await f.advance(100);
  assert.deepEqual(f.events(switched), [[newCard, technical.incidents], [newCard, local.incidents]]);
  await switched.changeMode(true);
  await f.advance(100);
  assert.equal(switched.caps.message, technical.info[0].description);
  assert.equal(f.events(switched).length, 2);
});

test('shutdown aborts a pending fetch and prevents dispatch or rescheduling', async () => {
  const pendingRequest = deferred();
  const f = fixture(() => pendingRequest.promise);
  await f.start();
  await f.advance(2000);
  assert.deepEqual(f.calls, []);
  const device = await f.add('00');
  await device.onAdded();
  const pending = f.next();
  await f.app.onUninit();
  assert.equal(f.calls[0].token.cancelled, true);
  pendingRequest.resolve(feed([translated]));
  await pending;
  assert.equal(device.caps.message, null);
  assert.equal(f.flow.length, 0);
  assert.equal(f.timers.size, 0);
});

test('shutdown or a mode change during a store write prevents stale capability changes and Flows', async () => {
  for (const stop of [true, false]) {
    const write = deferred();
    const writing = deferred();
    const f = fixture(async endpoint => feed(endpoint === 'production' ? [translated] : [technical]));
    await f.start();
    const device = await f.add('00');
    const save = device.setStoreValue;
    device.setStoreValue = async (name, value) => {
      writing.resolve();
      await write.promise;
      await save(name, value);
    };
    const poll = f.next();
    await writing.promise;
    const invalidate = stop ? f.app.onUninit() : device.changeMode(true);
    write.resolve();
    await invalidate;
    await poll;
    assert.equal(device.caps.message, null);
    assert.equal(f.flow.length, 0);
    if (stop) assert.equal(f.timers.size, 0);
    else {
      await f.advance(100);
      assert.deepEqual(f.events(device), [[newCard, technical.incidents]]);
      await device.changeMode(false);
      assert.equal(device.caps.message, null);
      await f.advance(30100);
      assert.equal(device.caps.message, translated.info[0].description);
      assert.deepEqual(f.events(device), [[newCard, technical.incidents], [newCard, translated.incidents]]);
      assert.deepEqual(f.calls.map(({ endpoint }) => endpoint), ['production', 'test', 'production', 'production']);
    }
  }
});

for (const msgType of ['Update', 'Cancel']) {
  test(`a queued production warning superseded by ${msgType} during downtime does not replay after restart`, async () => {
    const alert = message('shared');
    const testAlert = message('shared', { status: 'Test' });
    const replacement = message('replacement', { minute: 2, msgType, incident: 'shared',
      references: reference(alert), ...(msgType === 'Cancel' ? { info: null } : {}) });
    const f = fixture(async () => feed([alert]));
    const writing = deferred();
    const write = deferred();
    await f.start();
    const device = await f.add('24');
    const save = device.setStoreValue;
    device.setStoreValue = async (name, value) => {
      writing.resolve();
      await write.promise;
      await save(name, value);
    };
    const poll = f.next();
    await writing.promise;
    const modeChange = device.changeMode(true);
    write.resolve();
    await modeChange;
    await poll;
    assert.deepEqual(f.events(device), []);
    await f.app.onUninit();

    let productionAlerts = [alert, replacement];
    const restarted = fixture(async endpoint => feed(endpoint === 'test' ? [testAlert] : productionAlerts));
    await restarted.start();
    const restored = await restarted.add('24', { testing: true, store: device.store });
    assert.equal(restored.caps.message, null);
    await restarted.advance(2000);
    assert.equal(restored.caps.message, testAlert.info[0].description);
    assert.deepEqual(restarted.events(restored), [[newCard, 'shared']]);
    await restored.changeMode(false);
    await restarted.advance(100);
    const expectedCard = msgType === 'Cancel' ? cancelCard : newCard;
    assert.deepEqual(restarted.events(restored), [[newCard, 'shared'], [expectedCard, 'shared']]);
    assert.equal(restarted.flow.at(-1).tokens.message,
      msgType === 'Cancel' ? 'Syntetiskt shared' : 'Syntetiskt replacement');
    assert.equal(restored.caps.message, msgType === 'Cancel' ? null : 'Syntetiskt replacement');
    productionAlerts = [alert];
    await restarted.advance(30000);
    assert.equal(restarted.events(restored).length, 2);
    assert.deepEqual(restarted.calls.map(({ endpoint }) => endpoint), ['test', 'production', 'production']);
  });
}

const readHealth = async f => copy(await getHealth({ homey: f.app.homey }));

test('the protected read-only route returns two empty successes without polling, storing, or delivering', async () => {
  const route = { getHealth: { method: 'GET', path: '/health', public: false } };
  for (const file of ['app.json', '.homeycompose/app.json']) {
    const manifest = require(path.join(source, file));
    assert.deepEqual(manifest.api, route);
    assert.deepEqual(manifest.platforms, ['local']);
    assert.equal(manifest.id, 'se.tstorm.hesafredrik');
    assert.equal(manifest.version, '2.1.1');
    assert.equal(manifest.sdk, 3);
    assert.equal(manifest.compatibility, '>=5.0.0');
  }
  const f = fixture(async () => feed([]));
  await f.start();
  const startedAt = f.now();
  const before = await readHealth(f);
  assert.equal(before.startedAt, startedAt);
  assert.equal(before.sources.production.active, null);
  const device = await f.add('00');
  let writes = 0;
  device.setStoreValue = async () => { writes++; };
  await f.advance(32000);
  const expected = {
    active: true,
    stale: false,
    successes: [
      { at: startedAt + 32000, rawCount: 0, normalizedCount: 0 },
      { at: startedAt + 2000, rawCount: 0, normalizedCount: 0 },
    ],
    fetchError: null,
    nextRetryAt: null,
    processingErrors: [],
  };
  const initialTimers = [...f.timers];
  const initialLogs = copy(f.logs);
  device.getPollTarget = () => assert.fail('API read accessed the device');
  const snapshot = await getHealth({ homey: f.app.homey });
  snapshot.sources.production.successes[0].rawCount = 99;
  snapshot.sources.production.processingErrors.push('test');
  assert.deepEqual((await readHealth(f)).sources.production, expected);
  assert.equal((await readHealth(f)).sources.test.active, false);
  assert.deepEqual([...f.timers], initialTimers);
  assert.deepEqual(f.logs, initialLogs);
  assert.equal(f.calls.length, 2);
  assert.equal(writes, 0);
  assert.deepEqual(f.flow, []);
  assert.equal(device.caps.alarm_generic, false);
  assert.equal(f.logs.filter(([line]) => line === 'VMA production first successful poll').length, 1);
});

test('poll health distinguishes stalled, inactive and restarted sources and keeps two successes per source', async () => {
  const stalled = deferred();
  let reads = 0;
  const f = fixture(async endpoint => {
    if (endpoint === 'test') return feed([technical, null]);
    return ++reads === 1 ? feed([translated, technical]) : stalled.promise;
  });
  await f.start();
  const production = await f.add('00');
  await f.add('00', { testing: true });
  await f.advance(2000);
  const first = f.now();
  const inFlight = f.next();
  await f.advance(59999);
  assert.equal((await readHealth(f)).sources.production.stale, false);
  await f.advance(1);
  let snapshot = await readHealth(f);
  assert.equal(snapshot.sources.production.stale, true);
  assert.deepEqual(snapshot.sources.production.successes, [{ at: first, rawCount: 2, normalizedCount: 1 }]);
  assert.deepEqual(snapshot.sources.test.successes, [
    { at: first + 90000, rawCount: 2, normalizedCount: 1 },
    { at: first + 60000, rawCount: 2, normalizedCount: 1 },
  ]);
  assert.equal(snapshot.sources.test.stale, false);
  await production.switchOnOff(false);
  snapshot = await readHealth(f);
  assert.equal(snapshot.sources.production.active, false);
  assert.equal(snapshot.sources.production.stale, false);
  assert.equal(snapshot.sources.test.active, true);
  await f.app.onUninit();
  await assert.rejects(() => readHealth(f), /unavailable/);
  stalled.resolve(feed([]));
  await inFlight;
  assert.equal(f.timers.size, 0);

  const restarted = fixture(async () => feed([]));
  await restarted.start();
  const restored = await restarted.add('00', { store: production.store });
  assert.equal(restored.caps.alarm_generic, true);
  assert.equal((await readHealth(restarted)).sources.production.active, false);
  await restored.switchOnOff(true);
  snapshot = await readHealth(restarted);
  assert.equal(snapshot.sources.production.active, true);
  assert.deepEqual(snapshot.sources.production.successes, []);
  assert.equal(snapshot.sources.production.stale, false);
  await restarted.advance(100);
  await restarted.advance(30000);
  assert.equal(restored.caps.alarm_generic, true);
  assert.deepEqual(restarted.events(restored), []);
  assert.deepEqual((await readHealth(restarted)).sources.production.successes.map(x => x.rawCount), [0, 0]);
});

test('poll health tracks timeout, malformed input, HTTP 429 and recovery without repeating errors', async () => {
  let reads = 0;
  const f = fixture(async endpoint => {
    if (endpoint === 'test') return feed([]);
    reads++;
    if (reads <= 2) throw new Error('simulated timeout details');
    if (reads === 3) return { data: { alerts: 'invalid' } };
    if (reads === 4) throw Object.assign(new Error('simulated throttle details'), {
      response: { status: 429, headers: { 'retry-after': '240' } },
    });
    return feed([null]);
  });
  await f.start();
  const production = await f.add('00');
  await f.add('00', { testing: true });

  const assertFailure = async (kind, status, wait) => {
    const health = (await readHealth(f)).sources.production;
    assert.deepEqual(health.fetchError, { kind, status });
    assert.equal(health.nextRetryAt, f.now() + wait);
    assert.deepEqual(health.successes, []);
    assert.deepEqual(health.processingErrors, []);
  };
  await f.advance(2000);
  await assertFailure('network', null, 30000);
  await f.advance(30000);
  await assertFailure('network', null, 60000);
  assert.deepEqual(f.errors, [['VMA production fetch failed: network']]);
  await f.advance(60000);
  await assertFailure('malformed', null, 120000);
  await f.advance(120000);
  await assertFailure('http', 429, 240000);
  const deadline = f.now() + 240000;
  await production.switchOnOff(false);
  assert.equal((await readHealth(f)).sources.production.nextRetryAt, null);
  await production.switchOnOff(true);
  assert.equal((await readHealth(f)).sources.production.nextRetryAt, deadline);
  await f.advance(239999);
  assert.equal(reads, 4);
  assert.equal((await readHealth(f)).sources.test.fetchError, null);
  await f.advance(1);
  assert.equal(reads, 5);
  const { production: health, test: testHealth } = (await readHealth(f)).sources;
  assert.deepEqual(health.successes, [{ at: deadline, rawCount: 1, normalizedCount: 0 }]);
  assert.equal(health.fetchError, null);
  assert.equal(health.nextRetryAt, null);
  assert.equal(testHealth.successes.length, 2);
  assert.deepEqual(f.errors, [
    ['VMA production fetch failed: network'],
    ['VMA production fetch failed: malformed'],
    ['VMA production fetch failed: http 429'],
  ]);
  assert.equal(f.logs.filter(([line]) => line === 'VMA production fetch recovered').length, 1);
});

test('processing errors are independent of fetch health and recover after queue, store, capability and trigger failures', async () => {
  const f = fixture(async endpoint => feed(endpoint === 'production' ? [translated] : []));
  await f.start();
  const queue = await f.add('00');
  const store = await f.add('00');
  const capability = await f.add('00');
  const trigger = await f.add('00');
  const unaffected = await f.add('00', { testing: true });
  const enqueue = queue.enqueue;
  const save = store.setStoreValue;
  const setCapability = capability.setCapabilityValue;
  const card = f.cards.get(newCard);
  const run = card.trigger;
  queue.enqueue = async () => { throw new Error('simulated queue error'); };
  store.setStoreValue = async () => { throw new Error('simulated store error'); };
  capability.setCapabilityValue = async () => { throw new Error('simulated capability error'); };
  card.trigger = async function (device, ...args) {
    if (device === trigger) throw new Error('simulated trigger error');
    return run.call(this, device, ...args);
  };
  await f.advance(32000);
  const snapshot = await readHealth(f);
  assert.equal(snapshot.sources.production.fetchError, null);
  assert.equal(snapshot.sources.production.successes.length, 2);
  assert.deepEqual(snapshot.sources.production.processingErrors, ['capability', 'queue', 'store', 'trigger']);
  assert.deepEqual(snapshot.sources.test.processingErrors, []);
  assert.deepEqual(f.errors, [['VMA production processing failed: capability, queue, store, trigger']]);
  assert.deepEqual(f.events(capability), [[newCard, translated.incidents]]);
  assert.deepEqual(f.events(trigger), []);
  assert.equal(trigger.store.vma_poll_state.deliveries.production.length, 1);
  assert.deepEqual(f.events(unaffected), []);
  queue.enqueue = enqueue;
  store.setStoreValue = save;
  capability.setCapabilityValue = setCapability;
  card.trigger = run;
  await f.advance(30000);
  assert.deepEqual((await readHealth(f)).sources.production.processingErrors, []);
  assert.equal(f.logs.filter(([line]) => line === 'VMA production processing recovered').length, 1);
  for (const device of [queue, store, capability, trigger]) {
    assert.deepEqual(f.events(device), [[newCard, translated.incidents]]);
    assert.equal(device.caps.alarm_generic, true);
    assert.deepEqual(device.store.vma_poll_state.deliveries.production, []);
  }
});

for (const scenario of ['all skipped', 'same issue on two devices', 'lost device']) {
  test(`processing health recovers only after relevant work completes (${scenario})`, async () => {
    const warning = message('retry');
    const pendingFetch = deferred();
    let productionReads = 0;
    const f = fixture(async endpoint => {
      if (endpoint === 'test') return feed([]);
      return ++productionReads === 2 ? pendingFetch.promise : feed([warning]);
    });
    await f.start();
    const selected = await f.add('00');
    const other = scenario === 'all skipped' ? null : await f.add('00');
    const card = f.cards.get(newCard);
    const trigger = card.trigger;
    const attempts = [];
    card.trigger = async function (device, ...args) {
      attempts.push(device);
      if (productionReads === 1) throw new Error('Rejected trigger');
      return trigger.call(this, device, ...args);
    };
    const processingErrors = async () => (await readHealth(f)).sources.production.processingErrors;
    const recoveries = () => f.logs.filter(([line]) => line === 'VMA production processing recovered').length;
    await f.advance(2000);
    assert.deepEqual(await processingErrors(), ['trigger']);
    assert.equal(attempts.filter(device => device === selected).length, 1);
    assert.equal(selected.store.vma_poll_state.deliveries.production.length, 1);

    const pendingPoll = f.next();
    assert.equal(productionReads, 2);
    if (scenario === 'lost device') {
      await selected.onDeleted();
      f.devices.splice(f.devices.indexOf(selected), 1);
    } else {
      await selected.switchOnOff(false);
      await selected.switchOnOff(true);
    }
    pendingFetch.resolve(feed([warning]));
    await pendingPoll;
    assert.equal(attempts.filter(device => device === selected).length, 1);
    assert.deepEqual(f.events(selected), []);
    assert.equal(selected.store.vma_poll_state.deliveries.production.length, 1);
    if (other) assert.deepEqual(f.events(other), [[newCard, 'retry']]);

    if (scenario !== 'lost device') {
      assert.deepEqual(await processingErrors(), ['trigger']);
      assert.equal(recoveries(), 0);
      await f.advance(100);
      assert.equal(productionReads, 3);
      assert.equal(attempts.filter(device => device === selected).length, 2);
      assert.deepEqual(f.events(selected), [[newCard, 'retry']]);
      assert.deepEqual(selected.store.vma_poll_state.deliveries.production, []);
    }
    assert.deepEqual(await processingErrors(), []);
    assert.equal(recoveries(), 1);
  });
}

test('throwing diagnostics preserve exact poll schedule, writes, queues, capabilities, and notification attempts', async () => {
  async function replay(breakDiagnostics) {
    const warning = message('one');
    const cancel = message('clear', { minute: 2, msgType: 'Cancel', incident: 'one', info: null });
    let requests = 0;
    const f = fixture(async endpoint => {
      if (endpoint === 'test') return feed([technical]);
      requests++;
      if (requests === 1) throw Object.assign(new Error('throttled'), {
        response: { status: 429, headers: { 'retry-after': '45' } },
      });
      return feed(requests < 5 ? [warning] : [cancel]);
    });
    const trace = [];
    const fail = () => { throw new Error('simulated diagnostics failure'); };
    if (breakDiagnostics) {
      f.app.log = fail;
      f.app.error = fail;
      f.driver.log = fail;
      f.driver.error = fail;
    }
    await f.start();
    if (breakDiagnostics) {
      for (const method of ['activity', 'success', 'failure', 'processing', 'pollFailure', 'snapshot']) {
        f.app.health[method] = fail;
      }
      await assert.rejects(() => readHealth(f), /simulated diagnostics failure/);
    }
    const device = await f.add('00');
    await f.add('00', { testing: true });
    const save = device.setStoreValue;
    let writes = 0;
    device.setStoreValue = async (key, value) => {
      trace.push(['store', f.now(), key, copy(value)]);
      if (++writes === 1) throw new Error('simulated store error');
      await save(key, value);
    };
    const update = device.setCapabilityValue;
    let capabilityRejected = false;
    device.setCapabilityValue = async (key, value) => {
      trace.push(['capability', f.now(), key, value]);
      if (!capabilityRejected) {
        capabilityRejected = true;
        throw new Error('simulated capability error');
      }
      await update(key, value);
    };
    const card = f.cards.get(newCard);
    const trigger = card.trigger;
    let attempts = 0;
    card.trigger = async function (target, tokens, state) {
      trace.push(['trigger', f.now(), target === device, copy(tokens), copy(state)]);
      if (target === device && ++attempts === 1) throw new Error('simulated trigger error');
      return trigger.call(this, target, tokens, state);
    };
    const checkpoints = [];
    for (const interval of [2000, 30000, 15000, 30000, 30000, 30000, 30000]) {
      await f.advance(interval);
      checkpoints.push({
        timers: [...f.timers.values()].map(({ at }) => at).sort(),
        store: copy(device.store),
        staged: Object.fromEntries(Object.entries(device.pendingState)
          .map(([endpoint, state]) => [endpoint, copy(state.deliveries)])),
        queue: copy(device.deliveries),
        caps: copy(device.caps),
        notifications: f.events(device),
      });
    }
    assert.equal(requests, 6);
    assert.deepEqual(f.events(device), [[newCard, 'one'], [cancelCard, 'one']]);
    return { trace, calls: copy(f.calls), checkpoints };
  }
  assert.deepEqual(await replay(true), await replay(false));
});

test('health reports the scheduled retry including jitter and follows mode changes and deletion', async () => {
  const f = fixture(async endpoint => {
    if (endpoint === 'production') throw new Error('simulated timeout');
    return feed([]);
  }, 'sv', 0.8);
  await f.start();
  const device = await f.add('00');
  const other = await f.add('24');
  await f.advance(2000);
  const retryAt = f.now() + 34000;
  assert.equal((await readHealth(f)).sources.production.nextRetryAt, retryAt);
  await device.changeMode(true);
  let snapshot = await readHealth(f);
  assert.equal(snapshot.sources.production.active, true);
  assert.equal(snapshot.sources.test.active, true);
  await other.onDeleted();
  snapshot = await readHealth(f);
  assert.equal(snapshot.sources.production.active, false);
  assert.equal(snapshot.sources.production.nextRetryAt, null);
  await f.advance(100);
  assert.equal(f.calls[1].endpoint, 'test');
  await device.onDeleted();
  assert.equal((await readHealth(f)).sources.test.active, false);
});
