// Run with: node index-delete-playing.selfcheck.js
// hype-audio-2026-W48-2: deleting the clip that is playing must stop playback first, or it keeps playing as 'Untitled'.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const m = /delItem\.onclick = function \(\) \{([\s\S]*?)\n        \};/.exec(html);
assert.ok(m, 'Delete menu handler found');
const body = m[1];
const del = body.indexOf('HypeAudio.deleteClip(clip.id)');
const stop = body.search(/if \(HypeAudio\.isCurrent\(clip\.id\)\) HypeAudio\.stopPlayback\(\);/);
assert.ok(del >= 0, 'handler still deletes the clip');
assert.ok(stop >= 0, 'handler stops playback when the clip is current');
assert.ok(stop < del, 'playback must stop before deleteClip');
console.log('index-delete-playing selfcheck OK');
