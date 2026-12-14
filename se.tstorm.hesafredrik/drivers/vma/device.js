'use strict';

const { Device } = require('homey');
const { normalizeAlerts, applyAlert, latestDisplay } = require('./alerts');
const { bestEffort } = require('../../health');

const STORE_KEY = 'vma_poll_state';

function endpointFor(settings) {
  return settings.test_mode === true ? 'test' : 'production';
}

function activeWarningKeys(records) {
  const active = new Set();
  for (const { version, display } of records.values()) {
    if (display) active.add(version.key);
  }
  return active;
}

function restoreAcknowledgements(records, deliveries, keys) {
  if (keys) return new Set(keys);
  // Older stores only give us the current display and pending queue. Preserve
  // active warnings without a pending delivery and leave historical links alone.
  const active = activeWarningKeys(records);
  for (const { cancel, key } of deliveries) {
    if (!cancel) active.delete(key);
  }
  return active;
}

function reconcileDeliveries(records, queued, notifications, acknowledged) {
  const active = activeWarningKeys(records);
  const known = new Set(acknowledged);
  // Keep the queue position for retries and discard warnings with no remaining
  // applicable incident, even if a replay in this poll preceded their Cancel.
  const pending = queued.filter(({ cancel, key }) => {
    if (cancel) return true;
    const retain = !known.has(key) && active.has(key);
    known.add(key);
    return retain;
  });
  for (const notification of notifications) {
    const { cancel, key } = notification;
    if (cancel || !known.has(key)) {
      pending.push(notification);
      if (!cancel) known.add(key);
    }
  }
  return pending;
}

class MyDevice extends Device {

  async onInit() {
    this.revision = 0;
    this.pendingWork = Promise.resolve();
    this.pendingState = {};
    const endpoint = endpointFor(this.getSettings());
    const stored = this.getStoreValue(STORE_KEY);
    this.records = {
      production: new Map(stored && stored.production ? stored.production : []),
      test: new Map(stored && stored.test ? stored.test : []),
    };
    this.deliveries = stored && stored.deliveries ? stored.deliveries : { production: [], test: [] };
    const acknowledged = stored && stored.acknowledgedWarnings;
    this.acknowledgedWarnings = {
      production: restoreAcknowledgements(this.records.production, this.deliveries.production, acknowledged && acknowledged.production),
      test: restoreAcknowledgements(this.records.test, this.deliveries.test, acknowledged && acknowledged.test),
    };
    this.migrationPending = Boolean(stored && !acknowledged);
    if (!stored) await this.migrateIncidents(endpoint);

    this.onoff = this.getStoreValue('onoff') !== false;
    if (!this.hasCapability('message')) await this.addCapability('message');
    this.registerCapabilityListener('onoff', async (value) => {
      await this.setStoreValue('onoff', value);
      this.onoff = value;
      this.revision += 1;
      if (value) this.homey.app.requestPoll(endpointFor(this.getSettings()), 100);
      bestEffort(() => {
        const currentEndpoint = endpointFor(this.getSettings());
        const eligible = this.pollReady && value && !this.switchingMode
          && (!this.expectedEndpoint || this.expectedEndpoint === currentEndpoint);
        this.homey.app.observeDeviceAvailability(this, eligible ? currentEndpoint : null);
      });
    });
    await this.setCapabilityValue('onoff', this.onoff);
    await this.updateCapabilities(latestDisplay(this.records[endpoint]));
    this.pollReady = true;
    bestEffort(() => {
      const target = this.getPollTarget();
      this.homey.app.observeDeviceAvailability(this, target && target.endpoint);
    });
  }

  getPollTarget() {
    if (!this.pollReady || !this.onoff || this.switchingMode || !this.getCapabilityValue('onoff')) return null;
    const endpoint = endpointFor(this.getSettings());
    if (this.expectedEndpoint && this.expectedEndpoint !== endpoint) return null;
    return { endpoint, revision: this.revision };
  }

  enqueue(work) {
    const pending = this.pendingWork.then(work);
    this.pendingWork = pending.catch(() => {});
    return pending;
  }

  processAlerts(alerts, target, appIsRunning, report) {
    return this.enqueue(async () => {
      const canDeliver = () => {
        if (!appIsRunning()) return false;
        const current = this.getPollTarget();
        return current && current.endpoint === target.endpoint && current.revision === target.revision;
      };
      if (!canDeliver()) return false;

      const { endpoint } = target;
      const staged = this.pendingState[endpoint];
      const previous = staged ? staged.records : this.records[endpoint];
      const records = new Map(previous);
      const notifications = this.applyAlerts(records, alerts);
      const changed = records.size !== previous.size
        || [...records].some(([id, record]) => record !== previous.get(id));
      const queued = staged ? staged.deliveries : this.deliveries[endpoint];
      const deliveries = reconcileDeliveries(records, queued, notifications, this.acknowledgedWarnings[endpoint]);
      const queueChanged = deliveries.length !== queued.length
        || deliveries.some((delivery, index) => delivery !== queued[index]);
      if (staged || changed || queueChanged || this.migrationPending || this.deliveryDirty) {
        const nextRecords = { production: this.records.production, test: this.records.test };
        const nextDeliveries = { production: this.deliveries.production, test: this.deliveries.test };
        nextRecords[endpoint] = records;
        nextDeliveries[endpoint] = deliveries;
        // A later poll may omit these alerts. Keep this endpoint's state until the write succeeds.
        this.pendingState[endpoint] = { records, deliveries };
        // Store incident state and queued deliveries in one write.
        await this.saveState(nextRecords, nextDeliveries, report);
        delete this.pendingState[endpoint];
        this.records = nextRecords;
        this.deliveries = nextDeliveries;
        this.migrationPending = false;
      }

      if (!canDeliver()) return false;
      await this.updateCapabilities(latestDisplay(records), canDeliver, report);
      await this.deliverPending(endpoint, canDeliver, report);
      return Boolean(canDeliver());
    });
  }

  async deliverPending(endpoint, canDeliver, report) {
    for (const delivery of this.deliveries[endpoint]) {
      if (!canDeliver()) return;
      const { cancel, key, tokens } = delivery;
      try {
        if (cancel) await this.driver.triggerVMACancel(this, tokens, {}, endpoint);
        else await this.driver.triggerVMA(this, tokens, {}, endpoint);
      } catch (error) {
        // Leave the delivery queued for retry.
        bestEffort(() => report('trigger'));
        continue;
      }

      // Keep the acknowledgement in memory if the write fails. A crash before
      // the write succeeds may cause another delivery after restart.
      if (!cancel) this.acknowledgedWarnings[endpoint].add(key);
      this.deliveries[endpoint] = this.deliveries[endpoint].filter((item) => item !== delivery);
      this.deliveryDirty = true;
      await this.saveState(this.records, this.deliveries, report);
    }
  }

  applyAlerts(records, alerts) {
    const deviceCode = this.getData().id;
    const language = (this.homey.i18n.getLanguage() || 'sv').toLowerCase().split('-')[0];
    return alerts.map((alert) => applyAlert(records, alert, deviceCode, language)).filter(Boolean);
  }

  async saveState({ production, test }, deliveries, report) {
    try {
      await this.setStoreValue(STORE_KEY, {
        production: [...production],
        test: [...test],
        deliveries,
        acknowledgedWarnings: {
          production: [...this.acknowledgedWarnings.production],
          test: [...this.acknowledgedWarnings.test],
        },
      });
    } catch (error) {
      if (report) bestEffort(() => report('store'));
      throw error;
    }
    this.deliveryDirty = false;
  }

  async migrateIncidents(endpoint) {
    const stored = this.getStoreValue('incidents');
    if (!stored || typeof stored !== 'object') return;
    const alerts = normalizeAlerts(Object.values(stored), endpoint);
    this.applyAlerts(this.records[endpoint], alerts);
    this.acknowledgedWarnings[endpoint] = activeWarningKeys(this.records[endpoint]);
    try {
      await this.saveState(this.records, this.deliveries);
    } catch (error) {
      this.migrationPending = true;
      bestEffort(() => this.error('Failed to migrate stored VMA alerts:', error));
    }
  }

  async updateCapabilities(display, canDeliver = () => true, report) {
    const values = { message: display ? display.message : null, alarm_generic: Boolean(display) };
    for (const [capability, value] of Object.entries(values)) {
      if (!canDeliver()) return;
      if (this.getCapabilityValue(capability) === value) continue;
      try {
        await this.setCapabilityValue(capability, value);
      } catch (error) {
        bestEffort(() => {
          if (report) report('capability');
          else this.error(`Failed to update VMA capability ${capability}:`, error);
        });
      }
    }
  }

  async onAdded() {
    this.homey.app.requestPoll(endpointFor(this.getSettings()));
  }

  async onSettings({ newSettings, changedKeys }) {
    if (!changedKeys.includes('test_mode')) return;
    this.revision += 1;
    const modeChange = Symbol('VMA mode change');
    this.modeChange = modeChange;
    this.expectedEndpoint = endpointFor(newSettings);
    this.switchingMode = true;
    // Homey may commit the new settings only after this hook resolves.
    await this.enqueue(() => this.updateCapabilities(null));
    if (modeChange !== this.modeChange) return;
    this.switchingMode = false;
    this.homey.app.requestPoll(this.expectedEndpoint, 100);
    bestEffort(() => {
      const enabled = this.pollReady && this.onoff && this.getCapabilityValue('onoff');
      this.homey.app.observeDeviceAvailability(this, enabled ? this.expectedEndpoint : null);
    });
  }

  async onDeleted() {
    this.pollReady = false;
    bestEffort(() => this.homey.app.observeDeviceAvailability(this, null));
  }

}

module.exports = MyDevice;
