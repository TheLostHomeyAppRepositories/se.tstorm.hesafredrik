'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = path.join(__dirname, '../se.tstorm.hesafredrik');
const html = fs.readFileSync(path.join(source, 'settings/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]+?)<\/script>/)[1];
const locales = ['sv', 'en'].map(language => require(path.join(source, 'locales', language + '.json')).health);
const at = Date.parse('2026-01-03T19:05:01Z');
const snapshot = () => ({
  startedAt: at,
  sources: {
    production: {
      active: true,
      stale: true,
      successes: [
        { at: at + 32000, rawCount: 2, normalizedCount: 0 },
        { at: at + 2000, rawCount: 0, normalizedCount: 0 },
      ],
      fetchError: { kind: 'http', status: 429 },
      nextRetryAt: at + 240000,
      processingErrors: ['store', 'trigger'],
    },
    test: { active: false, stale: false, successes: [], fetchError: null, nextRetryAt: null, processingErrors: [] },
  },
});

function settingsFixture(language, initiallyHidden = false) {
  const local = locales.find(messages => messages.language === language);
  const timers = new Map();
  const visibilityListeners = new Map();
  const pageListeners = new Map();
  const requests = [];
  let reloads = 0;
  let reloadClick;
  let ready = 0;
  let timerId = 0;
  let now = 0;
  const elements = new Map(['health', 'reload', 'started', 'status', 'source-fields', 'production', 'test']
    .map(id => [id, { hidden: ['health', 'reload'].includes(id), textContent: '' }]));
  const labels = [...html.matchAll(/data-label="([^"]+)"/g)].map(([, label]) => ({ dataset: { label } }));
  Object.assign(elements.get('reload'), labels.find(label => label.dataset.label === 'reload'), {
    disabled: false,
    addEventListener(name, callback) {
      assert.equal(name, 'click');
      reloadClick = callback;
    },
  });
  labels[labels.findIndex(label => label.dataset.label === 'reload')] = elements.get('reload');
  const makeFields = () => [...html.matchAll(/data-value="([^"]+)"/g)].map(([, value]) => ({ dataset: { value } }));
  elements.get('source-fields').content = { cloneNode: makeFields };
  for (const id of ['production', 'test']) {
    const element = elements.get(id);
    element.appendChild = fields => { element.fields = fields; };
    element.querySelectorAll = () => element.fields;
  }
  const document = {
    hidden: initiallyHidden,
    documentElement: {},
    getElementById: id => elements.get(id),
    querySelectorAll: selector => {
      assert.equal(selector, '[data-label]');
      return labels;
    },
    addEventListener: (name, callback) => visibilityListeners.set(name, callback),
  };
  const window = {
    addEventListener: (name, callback) => pageListeners.set(name, callback),
    location: { reload() { reloads++; } },
  };
  const homey = {
    ready: () => { ready++; },
    __(key) {
      const match = /^health\.(\w+)$/.exec(key);
      assert.ok(match);
      assert.ok(Object.hasOwn(local, match[1]), key);
      return local[match[1]];
    },
    api(method, route, body, callback) {
      assert.equal(ready, 1);
      requests.push({ method, route, body, callback });
    },
  };
  const context = vm.createContext({
    document, window, homey, performance: { now: () => now },
    setTimeout(callback, delay) {
      assert.equal(timers.size, 0);
      timers.set(++timerId, { at: now + delay, callback });
      return timerId;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(script + '\nonHomeyReady(homey);', context);
  return {
    document, elements, local, timers, labels, requests,
    clickReload: () => reloadClick(),
    reloads: () => reloads,
    elapseWithoutTimers(ms) { now += ms; },
    fields: id => Object.fromEntries(elements.get(id).fields.map(field => [field.dataset.value, field.textContent])),
    hide(hidden) {
      document.hidden = hidden;
      visibilityListeners.get('visibilitychange')();
    },
    page(name) { pageListeners.get(name)(); },
    advance(ms) {
      const until = now + ms;
      while (true) {
        const [id, first] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
        if (!first || first.at > until) break;
        timers.delete(id);
        now = first.at;
        first.callback();
      }
      now = until;
    },
  };
}

for (const language of ['sv', 'en']) {
  test(`settings localize read-only status, timestamps and errors in ${language}`, () => {
    const f = settingsFixture(language);
    assert.equal(f.document.documentElement.lang, language);
    assert.equal(f.elements.get('status').textContent, f.local.loading);
    assert.equal(f.elements.get('reload').hidden, true);
    assert.equal(f.elements.get('reload').textContent, f.local.reload);
    const [{ method, route, body, callback }] = f.requests;
    assert.deepEqual({ method, route, body }, { method: 'GET', route: '/health', body: null });
    callback(null, snapshot());
    assert.equal(f.elements.get('health').hidden, false);
    assert.equal(f.elements.get('status').textContent, '');
    assert.equal(f.labels.find(label => label.dataset.label === 'empty').textContent, f.local.empty);
    const date = new Intl.DateTimeFormat(language, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', second: '2-digit',
    });
    assert.equal(f.elements.get('started').textContent, date.format(at));
    assert.deepEqual(f.fields('production'), {
      polling: f.local.stale,
      latest: date.format(at + 32000),
      previous: date.format(at + 2000),
      counts: '2 / 0',
      fetch: 'HTTP 429',
      retry: date.format(at + 240000),
      processing: [f.local.store, f.local.trigger].join(', '),
    });
    assert.equal(f.fields('test').polling, f.local.inactive);
    f.advance(4999);
    assert.equal(f.requests.length, 1);
    f.advance(1);
    const invalid = snapshot();
    invalid.startedAt = Infinity;
    Object.assign(invalid.sources.production, {
      active: true, stale: false, successes: [{ at: '<img src=x>', rawCount: {}, normalizedCount: 0 }],
      fetchError: { kind: 'malformed' }, processingErrors: ['<img src=x>'],
    });
    invalid.sources.test.active = null;
    f.requests[1].callback(null, invalid);
    assert.equal(f.elements.get('started').textContent, f.local.unknown);
    assert.equal(f.fields('production').latest, f.local.unknown);
    assert.equal(f.fields('production').counts, f.local.unknown);
    assert.equal(f.fields('production').fetch, f.local.malformed);
    assert.equal(f.fields('production').processing, f.local.unknown);
    assert.equal(f.fields('test').polling, f.local.waiting);
    f.advance(5000);
    f.requests[2].callback(new Error('<img src=x>'));
    assert.equal(f.elements.get('health').hidden, true);
    assert.equal(f.elements.get('status').textContent, f.local.unavailable);
    f.advance(5000);
    f.requests[3].callback(null, snapshot());
    assert.equal(f.elements.get('health').hidden, false);
  });
}

test('settings pause when hidden and refresh after a stale request completes within its deadline', () => {
  const f = settingsFixture('en', true);
  assert.equal(f.requests.length, 0);
  f.hide(false);
  assert.equal(f.requests.length, 1);
  f.advance(5000);
  assert.equal(f.requests.length, 1);
  f.hide(true);
  f.advance(1000);
  assert.equal(f.timers.size, 1);
  f.hide(false);
  assert.equal(f.requests.length, 1);
  f.requests[0].callback(null, snapshot());
  assert.equal(f.elements.get('health').hidden, true);
  assert.equal(f.requests.length, 2);
  f.requests[1].callback(null, snapshot());
  assert.equal(f.elements.get('health').hidden, false);
  f.requests[0].callback(new Error('duplicate old response'));
  assert.equal(f.elements.get('health').hidden, false);
  f.page('pagehide');
  f.advance(60000);
  assert.equal(f.requests.length, 2);
  assert.equal(f.timers.size, 0);
  f.page('pageshow');
  assert.equal(f.requests.length, 3);
  f.hide(true);
  f.requests[2].callback(null, snapshot());
  f.advance(60000);
  assert.equal(f.requests.length, 3);
  f.hide(false);
  assert.equal(f.requests.length, 4);
});

test('a missing settings reply stops reads across hide and restore and offers one view reload', () => {
  const f = settingsFixture('sv');
  f.requests[0].callback(null, snapshot());
  f.advance(5000);
  f.advance(9000);
  f.hide(true);
  f.page('pagehide');
  f.advance(60000);
  f.page('pageshow');
  f.hide(false);
  assert.equal(f.elements.get('status').textContent, f.local.timeout);
  assert.equal(f.elements.get('health').hidden, true);
  assert.equal(f.elements.get('reload').hidden, false);
  assert.equal(f.timers.size, 0);
  assert.equal(f.requests.length, 2);

  f.requests[1].callback(null, snapshot());
  f.hide(true);
  f.hide(false);
  f.advance(60000);
  assert.equal(f.elements.get('health').hidden, true);
  assert.equal(f.elements.get('status').textContent, f.local.timeout);
  assert.equal(f.requests.length, 2);
  assert.equal(f.timers.size, 0);
  assert.equal(f.reloads(), 0);
  f.clickReload();
  f.clickReload();
  assert.equal(f.reloads(), 1);
  assert.equal(f.requests.length, 2);

  const reloaded = settingsFixture('sv');
  reloaded.requests[0].callback(null, snapshot());
  assert.equal(reloaded.elements.get('health').hidden, false);
  assert.equal(reloaded.elements.get('reload').hidden, true);
});

for (const wake of ['callback', 'pageshow']) {
  test(`settings enforce the deadline when ${wake} runs before a delayed timeout timer`, () => {
    const f = settingsFixture('en');
    if (wake === 'pageshow') f.page('pagehide');
    f.elapseWithoutTimers(10000);
    if (wake === 'pageshow') f.page('pageshow');
    else f.requests[0].callback(null, snapshot());
    assert.equal(f.elements.get('status').textContent, f.local.timeout);
    assert.equal(f.elements.get('reload').hidden, false);
    assert.equal(f.elements.get('health').hidden, true);
    assert.equal(f.timers.size, 0);
    assert.equal(f.requests.length, 1);
  });
}
