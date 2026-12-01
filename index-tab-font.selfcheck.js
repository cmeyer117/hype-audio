// Run with: node index-tab-font.selfcheck.js
// Guards the bottom tab labels' size (audit hype-audio-2026-W48-11): .tab font-size must be at least 11px.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const rule = /\.tab\s*\{([^}]*)\}/.exec(html);
assert.ok(rule, 'expected a .tab rule in index.html');
const size = /font-size:\s*(\d+(?:\.\d+)?)px/.exec(rule[1]);
assert.ok(size, '.tab rule must set a px font-size');
assert.ok(Number(size[1]) >= 11, `.tab font-size is ${size[1]}px, expected at least 11px`);
console.log('index-tab-font selfcheck passed');
