'use strict';

const Homey = require('homey');
const axios = require('axios');
const { normalizeAlerts } = require('./drivers/vma/alerts');

const ENDPOINTS = {
  production: 'https://vmaapi.sr.se/api/v3/alerts',
  test: 'https://vmaapi.sr.se/testapi/v3/alerts',
};
const REQUEST_TIMEOUT = 10000;
const POLL_INTERVAL = 30000;
const POLL_JITTER = 5000;
const MAX_BACKOFF = 300000;
const MAX_TIMER_DELAY = 2147483647;

function retryAfterTime(header, now) {
  if (typeof header !== 'string') return 0;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    return Math.min(Number.MAX_SAFE_INTEGER, now + Number(value) * 1000);
  }
  if (!/GMT$/i.test(value)) return 0;
  return Date.parse(value) || 0;
}

class HesaFredrikApp extends Homey.App {

  async onInit() {
    this.stopped = false;
    this.polls = new Map();
    for (const endpoint of Object.keys(ENDPOINTS)) {
      this.polls.set(endpoint, {
        timer: null, due: 0, request: null, wakeAt: Infinity, failures: 0, retryAt: 0,
      });
      this.requestPoll(endpoint, 2000);
    }
  }

  requestPoll(endpoint, delay = 0) {
    if (this.stopped || !this.polls) return;
    const poll = this.polls.get(endpoint);
    const now = Date.now();
    if (poll.request) {
      poll.wakeAt = Math.min(now + delay, poll.wakeAt);
      return;
    }

    const due = Math.min(now + MAX_TIMER_DELAY, Math.max(now + delay, poll.retryAt));
    if (poll.timer !== null) {
      if (poll.due <= due) return;
      this.homey.clearTimeout(poll.timer);
    }
    poll.due = due;
    poll.timer = this.homey.setTimeout(async () => {
      poll.timer = null;
      await this.pollEndpoint(endpoint, poll);
    }, due - now);
  }

  async pollEndpoint(endpoint, poll) {
    const isCurrent = () => !this.stopped && this.polls.get(endpoint) === poll;
    if (!isCurrent() || poll.request) return;
    try {
      if (Date.now() < poll.retryAt) return;
      const driver = this.homey.drivers.getDriver('vma');
      const targets = driver.getDevices()
        .map((device) => ({ device, target: device.getPollTarget() }))
        .filter(({ target }) => target && target.endpoint === endpoint);
      if (!targets.length) return;

      poll.request = axios.CancelToken.source();
      const alerts = await this.fetchAlerts(endpoint, poll);
      if (!isCurrent() || !alerts) return;

      await Promise.all(targets.map(async ({ device, target }) => {
        try {
          await device.processAlerts(alerts, target, isCurrent);
        } catch (error) {
          this.error(`Failed to process VMA alerts for ${device.getName()}:`, error);
        }
      }));
    } catch (error) {
      this.error(`VMA ${endpoint} poll failed:`, error);
    } finally {
      poll.request = null;
      const delay = Math.min(POLL_INTERVAL + Math.floor(Math.random() * POLL_JITTER),
        Math.max(0, poll.wakeAt - Date.now()));
      poll.wakeAt = Infinity;
      if (isCurrent()) this.requestPoll(endpoint, delay);
    }
  }

  async fetchAlerts(endpoint, poll) {
    try {
      const response = await axios.get(ENDPOINTS[endpoint], {
        timeout: REQUEST_TIMEOUT,
        cancelToken: poll.request.token,
        headers: {
          'User-Agent': 'Homey Hesa Fredrik (https://apps.athom.com/app/se.tstorm.hesafredrik)',
          Accept: 'application/json',
        },
      });
      const alerts = response.data && response.data.alerts;
      if (!Array.isArray(alerts)) throw new Error('Invalid VMA response: alerts must be an array');
      poll.failures = 0;
      poll.retryAt = 0;
      return normalizeAlerts(alerts, endpoint);
    } catch (error) {
      if (this.stopped) return null;
      poll.failures = Math.min(poll.failures + 1, 10);
      const now = Date.now();
      const headers = error.response && error.response.headers;
      const header = headers && (headers['retry-after'] || headers['Retry-After']);
      const backoff = Math.min(POLL_INTERVAL * 2 ** (poll.failures - 1), MAX_BACKOFF);
      poll.retryAt = Math.max(now + backoff, retryAfterTime(header, now));
      this.error(`VMA ${endpoint} fetch failed:`, error.response ? error.response.status : error.message);
      return null;
    }
  }

  async onUninit() {
    this.stopped = true;
    for (const poll of this.polls.values()) {
      if (poll.timer !== null) this.homey.clearTimeout(poll.timer);
      if (poll.request) poll.request.cancel();
    }
  }

}

module.exports = HesaFredrikApp;
