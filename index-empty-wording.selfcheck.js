// Run with: node index-empty-wording.selfcheck.js
// Empty states and the cue alert must point at the Add button, not "above/below" forms or raw mentality keys.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
assert.ok(!/Record a clip below/.test(html), 'stale "Record a clip below" wording');
assert.ok(!/upload one (above|below)/.test(html), 'stale "upload one above/below" wording');
assert.ok(html.includes("' cue yet. Record one with Add, mentality ' + c.label + ', delivery role Instructional cue.'"), 'cue alert must use the label, not the raw key');
assert.strictEqual((html.match(/clips yet — add one with the Add button\./g) || []).length, 3, 'three clip empty states point at Add');
console.log('index empty wording selfcheck: ok');
