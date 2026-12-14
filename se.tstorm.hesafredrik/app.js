'use strict';

const Homey = require('homey');
const axios = require('axios');
const { normalizeAlerts } = require('./drivers/vma/alerts');
const { Health, bestEffort } = require('./health');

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
    this.health = null;
    bestEffort(() => {
      this.health = new Health(Object.keys(ENDPOINTS), Date.now(), this);
    });
    for (const endpoint of Object.keys(ENDPOINTS)) {
      this.polls.set(endpoint, {
        timer: null, due: 0, request: null, wakeAt: Infinity, failures: 0, retryAt: 0,
      });
      this.requestPoll(endpoint, 2000);
    }
  }

  getHealth() {
    if (this.stopped || !this.health) throw new Error('VMA health unavailable');
    return this.health.snapshot(Date.now(), this.polls);
  }

  observeDeviceAvailability(changedDevice, endpoint) {
    if (this.stopped || !this.health) return;
    const devices = this.homey.drivers.getDriver('vma').getDevices();
    const active = new Set(devices.filter((device) => device !== changedDevice)
      .map((device) => device.getPollTarget()).filter(Boolean).map((target) => target.endpoint));
    if (endpoint) active.add(endpoint);
    for (const source of Object.keys(ENDPOINTS)) {
      bestEffort(() => this.health.activity(source, active.has(source)));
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
      bestEffort(() => this.health.activity(endpoint, targets.length > 0));
      if (!targets.length) return;

      poll.request = axios.CancelToken.source();
      const alerts = await this.fetchAlerts(endpoint, poll);
      if (!isCurrent() || !alerts) return;

      let issues;
      bestEffort(() => {
        issues = new Set();
      });
      await Promise.all(targets.map(async ({ device, target }) => {
        let storeFailed = false;
        const report = (stage) => bestEffort(() => {
          if (stage === 'store') storeFailed = true;
          issues.add(stage);
        });
        try {
          await device.processAlerts(alerts, target, isCurrent, report);
        } catch (error) {
          if (!storeFailed) report('queue');
        }
      }));
      bestEffort(() => {
        if (isCurrent()) this.health.processing(endpoint, issues);
      });
    } catch (error) {
      bestEffort(() => {
        if (isCurrent()) this.health.processing(endpoint, ['poll']);
      });
    } finally {
      poll.request = null;
      const delay = Math.min(POLL_INTERVAL + Math.floor(Math.random() * POLL_JITTER),
        Math.max(0, poll.wakeAt - Date.now()));
      poll.wakeAt = Infinity;
      if (isCurrent()) this.requestPoll(endpoint, delay);
    }
  }

  async fetchAlerts(endpoint, poll) {
    let received = false;
    try {
      const response = await axios.get(ENDPOINTS[endpoint], {
        timeout: REQUEST_TIMEOUT,
        cancelToken: poll.request.token,
        headers: {
          'User-Agent': 'Homey Hesa Fredrik (https://apps.athom.com/app/se.tstorm.hesafredrik)',
          Accept: 'application/json',
        },
      });
      received = true;
      const alerts = response.data && response.data.alerts;
      if (!Array.isArray(alerts)) throw new Error('Invalid VMA response: alerts must be an array');
      poll.failures = 0;
      poll.retryAt = 0;
      const normalized = normalizeAlerts(alerts, endpoint);
      bestEffort(() => {
        if (!this.stopped && this.polls.get(endpoint) === poll) {
          this.health.success(endpoint, Date.now(), alerts.length, normalized.length);
        }
      });
      return normalized;
    } catch (error) {
      if (this.stopped) return null;
      poll.failures = Math.min(poll.failures + 1, 10);
      const now = Date.now();
      const headers = error.response && error.response.headers;
      const header = headers && (headers['retry-after'] || headers['Retry-After']);
      const backoff = Math.min(POLL_INTERVAL * 2 ** (poll.failures - 1), MAX_BACKOFF);
      poll.retryAt = Math.max(now + backoff, retryAfterTime(header, now));
      bestEffort(() => {
        if (this.polls.get(endpoint) !== poll) return;
        const status = error.response && error.response.status;
        const isHttpError = Number.isInteger(status) && status >= 100 && status <= 599;
        let kind = isHttpError ? 'http' : 'network';
        if (received) kind = 'malformed';
        this.health.failure(endpoint, kind, kind === 'http' ? status : null);
      });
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
