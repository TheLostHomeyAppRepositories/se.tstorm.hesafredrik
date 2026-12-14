/* eslint-disable quote-props */

'use strict';

const { Driver } = require('homey');
const { AreaCodes } = require('./areacodes');
const { bestEffort } = require('../../health');

class MyDriver extends Driver {

  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    bestEffort(() => this.log('VMA driver has been initialized'));
    this.pairingCounty = null;

    this._vma_trigger = this.homey.flow.getDeviceTriggerCard('vma_trigger');
    this._vma_cancel_trigger = this.homey.flow.getDeviceTriggerCard('vma_cancel_trigger');

    const isEnabled = async ({ device }) => {
      try {
        return !device || Boolean(await device.getCapabilityValue('onoff'));
      } catch (error) {
        bestEffort(() => this.error('Failed to check whether the VMA device is enabled:', error));
        return false;
      }
    };
    this._vma_trigger.registerRunListener(isEnabled);
    this._vma_cancel_trigger.registerRunListener(isEnabled);
  }

  async triggerVMA(device, tokens, state, endpoint) {
    if (typeof tokens.message !== 'string' || !tokens.message.trim()) return;
    await this.triggerWithDiagnostics(this._vma_trigger, 'warning', device, tokens, state, endpoint);
  }

  async triggerVMACancel(device, tokens, state, endpoint) {
    await this.triggerWithDiagnostics(this._vma_cancel_trigger, 'cancel', device, tokens, state, endpoint);
  }

  async triggerWithDiagnostics(card, phase, device, tokens, state, endpoint) {
    let context;
    bestEffort(() => {
      context = JSON.stringify({
        phase, incident_id: tokens.incident_id, endpoint, device: device.getData().id,
      });
      this.log('VMA Flow trigger attempt', context);
    });
    await card.trigger(device, tokens, state);
    bestEffort(() => {
      if (context) this.log('VMA Flow trigger returned', context);
    });
  }

  /**
   * onPair is called when the user starts pairing a new device
   * @param {object} session
   * @returns {Promise<void>}
   */
  async onPair(session) {
    this.log('VMA driver onPair');

    session.setHandler('get_counties', async (data) => {
      this.log('VMA driver onPair get_counties');
      const counties = [];

      // Add Sverige (00) first
      if (AreaCodes['00']) {
        counties.push({
          name: AreaCodes['00'].name,
          id: '00',
        });

        // Add visual separator
        counties.push({
          name: '────────────────────────',
          id: 'separator',
        });
      }

      // Add remaining counties sorted by name
      const otherCodes = Object.keys(AreaCodes).filter((code) => code !== '00');
      const sortedCodes = otherCodes.sort((a, b) => {
        return AreaCodes[a].name.localeCompare(AreaCodes[b].name);
      });

      sortedCodes.forEach((code) => {
        const { name } = AreaCodes[code];
        counties.push({
          name,
          id: code,
        });
      });

      return counties;
    });

    session.setHandler('set_county', async (data) => {
      this.log('VMA driver onPair set_county');
      this.log('Received data:', JSON.stringify(data));

      // Ignore empty or separator selection
      if (!data || !data.id || data.id === 'separator' || data.id === '') {
        this.log('Invalid selection, ignoring:', data && data.id);
        return;
      }

      this.log(`Setting pairingCounty to: ${data.id}`);
      this.pairingCounty = data.id;
    });

    session.setHandler('showView', async (viewId) => {
      this.log(`View: ${viewId}`);
    });

    session.setHandler('list_devices', async () => {
      this.log('VMA driver onPair list_devices');
      return this.onPairListDevices();
    });
  }

  /**
   * onPairListDevices is called when a user is adding a device
   * and the 'list_devices' view is called.
   * This should return an array with the data of devices that are available for pairing.
   */
  async onPairListDevices() {
    this.log('VMA driver onPairListDevices');
    this.log(`pairingCounty is: ${this.pairingCounty}`);
    const devices = [];

    if (this.pairingCounty == null) {
      // Show all counties and municipalities (but exclude "00" which is only accessible via county selection)
      Object.keys(AreaCodes).forEach((code) => {
        if (code === '00') return; // Skip Sverige, must be selected via county list

        // Get code and name
        const { name } = AreaCodes[code];
        const device = {
          name: `VMA ${code} ${name}`,
          data: {
            id: code,
          },
        };
        devices.push(device);
      });
    } else if (this.pairingCounty === '00') {
      // Special case: "00" (Sweden) has no sub-areas, just add the nationwide device
      const device = {
        name: `VMA ${this.pairingCounty} ${AreaCodes[this.pairingCounty].name}`,
        data: {
          id: this.pairingCounty,
        },
      };
      devices.push(device);
    } else {
      const county = AreaCodes[this.pairingCounty];
      devices.push({ name: `VMA ${this.pairingCounty} ${county.name}`, data: { id: this.pairingCounty } });
      Object.keys(county).forEach((code) => {
        if (code === 'name') return;
        // Get code and name
        const name = county[code];
        const device = {
          name: `VMA ${code} ${name}`,
          data: {
            id: code,
          },
        };
        devices.push(device);
      });
    }

    return devices;
  }

}

module.exports = MyDriver;
