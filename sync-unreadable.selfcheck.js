// Run with: node sync-unreadable.selfcheck.js
// collect() used to send a synced key whose local value does not parse as its raw string. If hype_audio turned corrupt after the
// page's first pull, the next push (any other synced key's write) or unload flush wrote that string over the cloud library whenever
// the version token matched (found reviewing PR #26, 2026-12-07). Drives the REAL sync.js: nothing is sent while a synced value is
// unreadable. The next full pull (page load) replaces the corrupt value from the cloud through applyRemote, unchanged.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, 'sync.js'), 'utf8');
const casSource = fs.readFileSync(path.join(__dirname, 'hype-cas-write.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function fail(msg) { console.error('FAIL: ' + msg); process.exit(1); }

const LIBRARY = [{ id: 'c1', title: 'one', updated_at: 1 }];
const store = { hype_audio: JSON.stringify(LIBRARY), hype_audio_events: '[]' };
const cloud = { row: { data: { hype_audio: LIBRARY, hype_audio_events: [] }, updated_at: 'v1' }, writes: 0, flushes: [] };
const fakeSupa = {
  from: () => ({
    select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: JSON.parse(JSON.stringify(cloud.row)), error: null }) }) }),
    insert: () => ({ select: () => Promise.resolve({ data: null, error: { code: '23505' } }) }),
    update: (row) => {
      const preds = {};
      const chain = {
        eq: (c, v) => { preds[c] = v; return chain; },
        select: () => {
          if (cloud.row.updated_at !== preds.updated_at) return Promise.resolve({ data: [], error: null });
          cloud.writes++;
          cloud.row = { data: row.data, updated_at: 'v' + (cloud.writes + 1) };
          return Promise.resolve({ data: [{ updated_at: cloud.row.updated_at }], error: null });
        },
      };
      return chain;
    },
  }),
  channel: () => ({ on() { return this; }, subscribe() { return this; } }),
};
const events = {};
const sandbox = {
  window: {
    supabase: { createClient: () => fakeSupa },
    SUPABASE_CONFIG: { URL: 'https://selfcheck.invalid', KEY: 'ANON-KEY' },
    addEventListener(evt, cb) { events[evt] = cb; },
  },
  document: { addEventListener() {}, visibilityState: 'visible' },
  localStorage: {
    get length() { return Object.keys(store).length; },
    key: (i) => Object.keys(store)[i],
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
  fetch: (url, opts) => { cloud.flushes.push({ url, opts }); return Promise.resolve({ ok: true, status: 204 }); },
  console: { error() {}, warn() {}, log() {} }, setTimeout, clearTimeout, JSON, Date, Object, Array, Promise,
};
vm.createContext(sandbox);
vm.runInContext(casSource, sandbox);
vm.runInContext(source, sandbox);
sandbox.window.initCloudSync({ appKey: 'hype-audio', syncedKeys: ['hype_audio', 'hype_audio_events'], onStatusChange: () => {} });

(async () => {
  await sleep(100); // initial pull round-trips
  store.hype_audio = '[{"id":"c1","title":"on'; // turns corrupt mid-session (written past the setItem hook)
  sandbox.localStorage.setItem('hype_audio_events', JSON.stringify([{ id: 'e1', type: 'play', at: 1 }]));
  await sleep(900);
  if (cloud.writes !== 0) fail('a push went out while hype_audio was unreadable; cloud hype_audio is now ' + JSON.stringify(cloud.row.data.hype_audio).slice(0, 60));
  sandbox.window.HypeAuth = undefined; // legacy bearer, so the flush path runs
  events.beforeunload && events.beforeunload();
  await sleep(50);
  if (cloud.flushes.length !== 0) fail('the unload flush sent an unreadable hype_audio');
  if (!Array.isArray(cloud.row.data.hype_audio)) fail('the cloud library is no longer a list');
  console.log('sync-unreadable.selfcheck.js: an unreadable synced value is never pushed or flushed');
  process.exit(0);
})();
