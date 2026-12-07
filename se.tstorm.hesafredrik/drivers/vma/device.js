'use strict';

const { Device } = require('homey');
const { normalizeAlerts, applyAlert, latestDisplay } = require('./alerts');

const STORE_KEY = 'vma_poll_state';

function endpointFor(settings) {
  return settings.test_mode === true ? 'test' : 'production';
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
    if (!stored) await this.migrateIncidents(endpoint);

    this.onoff = this.getStoreValue('onoff') !== false;
    if (!this.hasCapability('message')) await this.addCapability('message');
    this.registerCapabilityListener('onoff', async (value) => {
      await this.setStoreValue('onoff', value);
      this.onoff = value;
      this.revision += 1;
      if (value) this.homey.app.requestPoll(endpointFor(this.getSettings()), 100);
    });
    await this.setCapabilityValue('onoff', this.onoff);
    await this.updateCapabilities(latestDisplay(this.records[endpoint]));
    this.pollReady = true;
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

  processAlerts(alerts, target, appIsRunning) {
    return this.enqueue(async () => {
      const canDeliver = () => {
        if (!appIsRunning()) return false;
        const current = this.getPollTarget();
        return current && current.endpoint === target.endpoint && current.revision === target.revision;
      };
      if (!canDeliver()) return;

      const { endpoint } = target;
      const staged = this.pendingState[endpoint];
      const previous = staged ? staged.records : this.records[endpoint];
      const records = new Map(previous);
      const notifications = this.applyAlerts(records, alerts);
      const changed = records.size !== previous.size
        || [...records].some(([id, record]) => record !== previous.get(id));
      const queued = staged ? staged.deliveries : this.deliveries[endpoint];
      // Reconcile deferred warnings with the new CAP state before attempting delivery.
      const pending = queued.filter(({ cancel, key, incidentIds }) => cancel || incidentIds.some((id) => {
        const record = records.get(id);
        return record && record.display && record.version.key === key;
      }));
      if (staged || changed || pending.length !== queued.length || notifications.length
        || this.migrationPending || this.deliveryDirty) {
        const deliveries = [...pending, ...notifications];
        const nextRecords = { production: this.records.production, test: this.records.test };
        const nextDeliveries = { production: this.deliveries.production, test: this.deliveries.test };
        nextRecords[endpoint] = records;
        nextDeliveries[endpoint] = deliveries;
        // A later poll may omit these alerts. Keep this endpoint's state until the write succeeds.
        this.pendingState[endpoint] = { records, deliveries };
        // Store incident state and queued deliveries in one write.
        await this.saveState(nextRecords, nextDeliveries);
        delete this.pendingState[endpoint];
        this.records = nextRecords;
        this.deliveries = nextDeliveries;
        this.migrationPending = false;
      }

      if (!canDeliver()) return;
      await this.updateCapabilities(latestDisplay(records), canDeliver);
      await this.deliverPending(endpoint, canDeliver);
    });
  }

  async deliverPending(endpoint, canDeliver) {
    for (const delivery of this.deliveries[endpoint]) {
      if (!canDeliver()) return;
      const { cancel, tokens } = delivery;
      try {
        if (cancel) await this.driver.triggerVMACancel(this, tokens, {});
        else await this.driver.triggerVMA(this, tokens, {});
      } catch (error) {
        this.error('Failed to trigger VMA Flow:', error);
        continue;
      }

      // Keep the acknowledgement in memory if the write fails. A crash before
      // the write succeeds may cause another delivery after restart.
      this.deliveries[endpoint] = this.deliveries[endpoint].filter((item) => item !== delivery);
      this.deliveryDirty = true;
      await this.saveState(this.records, this.deliveries);
    }
  }

  applyAlerts(records, alerts) {
    const deviceCode = this.getData().id;
    const language = (this.homey.i18n.getLanguage() || 'sv').toLowerCase().split('-')[0];
    return alerts.map((alert) => applyAlert(records, alert, deviceCode, language)).filter(Boolean);
  }

  async saveState({ production, test }, deliveries) {
    await this.setStoreValue(STORE_KEY, { production: [...production], test: [...test], deliveries });
    this.deliveryDirty = false;
  }

  async migrateIncidents(endpoint) {
    const stored = this.getStoreValue('incidents');
    if (!stored || typeof stored !== 'object') return;
    const alerts = normalizeAlerts(Object.values(stored), endpoint);
    this.applyAlerts(this.records[endpoint], alerts);
    try {
      await this.saveState(this.records, this.deliveries);
    } catch (error) {
      this.migrationPending = true;
      this.error('Failed to migrate stored VMA alerts:', error);
    }
  }

  async updateCapabilities(display, canDeliver = () => true) {
    const values = { message: display ? display.message : null, alarm_generic: Boolean(display) };
    for (const [capability, value] of Object.entries(values)) {
      if (!canDeliver()) return;
      if (this.getCapabilityValue(capability) === value) continue;
      try {
        await this.setCapabilityValue(capability, value);
      } catch (error) {
        this.error(`Failed to update VMA capability ${capability}:`, error);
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
  }

  async onDeleted() {
    this.pollReady = false;
  }

}

module.exports = MyDevice;
