// Run with: node index-sync-age.selfcheck.js
// 2026-12-01 audit hype-audio-2026-W48-4: "Synced (Ns ago)" was rendered once per status change and froze.
// The label must be re-rendered from the stored lastSyncedAt on a timer.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const m = /\/\/ SYNC-AGE-BEGIN\r?\n([\s\S]*?)\/\/ SYNC-AGE-END/.exec(html);
assert.ok(m, 'sync age block markers must exist in index.html');

let now = 1000000;
const el = { style: {}, textContent: '' };
let tick = null, cleared = 0;
const document = { getElementById: (id) => (id === 'sync-status-indicator' ? el : null) };
const window = {};
const Date2 = { now: () => now };
const setInterval2 = (fn, ms) => { assert.ok(ms <= 30000, 'refresh interval must be <= 30s'); tick = fn; return 1; };
const factory = new Function('document', 'window', 'Date', 'setInterval', m[1] + '; return { onStatus: syncStatusRender, };');
const { onStatus } = factory(document, window, Date2, setInterval2);

onStatus('synced', now - 5000);
assert.strictEqual(el.textContent, 'Synced (5s ago)');
assert.ok(tick, 'a refresh timer must be running');
now += 60000;
tick();
assert.strictEqual(el.textContent, 'Synced (65s ago)'.replace('65s', '1m'), 'label must advance without a status change');
onStatus('offline', now - 5000);
now += 60000;
tick();
assert.strictEqual(el.textContent, 'Offline', 'non-synced status must not gain an age suffix');
console.log('index sync age selfcheck: ok');
