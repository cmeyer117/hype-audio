// Run with: node hype-parse-failure.selfcheck.js
// A stored clip library or event log that does not parse reads as empty, and before 2026-12-07 the next write saved that empty list
// (plus the one new item) over it: the whole local library or play log was gone, and sync then pushed the loss. An unreadable value
// is now kept: a clip write refuses with an error, and an event-log append is skipped (logging never throws).
'use strict';
const assert = require('node:assert/strict');

const store = {};
global.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};
const HypeAudio = require('./hype-audio.js');

for (const bad of ['{"hype_audio": [', 'null', '{"id":"1"}']) {
  store.hype_audio = bad;
  assert.deepEqual(HypeAudio.listClips(), [], 'an unreadable library reads as empty: ' + bad);
  assert.throws(() => HypeAudio.addClip({ id: 'new', title: 'New' }), /could not be read/, 'adding a clip refuses: ' + bad);
  assert.equal(store.hype_audio, bad, 'the unreadable library is kept, not overwritten: ' + bad);

  store.hype_audio_events = bad;
  assert.deepEqual(HypeAudio.listHypeEvents(), [], 'an unreadable event log reads as empty: ' + bad);
  HypeAudio.logHypeEvent('play', { id: 'c1', title: 'C' });
  assert.equal(store.hype_audio_events, bad, 'the unreadable event log is kept, not overwritten: ' + bad);
}

// A readable (or missing) value still saves normally.
delete store.hype_audio;
HypeAudio.addClip({ id: 'a', title: 'A' });
assert.equal(HypeAudio.listClips().length, 1);
delete store.hype_audio_events;
HypeAudio.logHypeEvent('play', { id: 'a', title: 'A' });
assert.equal(HypeAudio.listHypeEvents().length, 1);

console.log('hype-parse-failure.selfcheck.js: an unreadable library or event log is never overwritten');
