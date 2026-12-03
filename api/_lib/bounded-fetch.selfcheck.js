// node api/_lib/bounded-fetch.selfcheck.js
// Every server-side Supabase call has a time limit of its own (health item 7, 2026-12-03). Until then the three
// service-role clients relied on the platform's function cap, so a stalled database call held the request to the
// cap and "recover" could spend it all on one upload.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const { boundedFetch } = await import(pathToFileURL(path.join(__dirname, 'bounded-fetch.mjs')).href);
  // AbortSignal.timeout does not keep Node alive on its own; without this the process would exit before the limit fires.
  const keepAlive = setInterval(() => {}, 1000);

  // A call that never answers is cut off.
  const hang = (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  await assert.rejects(boundedFetch(20, hang)('https://fixture.invalid'), { name: 'TimeoutError' });

  // A call that answers passes through untouched, with the caller's options kept.
  let seen;
  const answer = async (url, options) => { seen = { url, options }; return { ok: true }; };
  assert.deepEqual(await boundedFetch(1000, answer)('https://fixture.invalid/x', { method: 'POST', headers: { a: '1' } }), { ok: true });
  assert.equal(seen.options.method, 'POST');
  assert.deepEqual(seen.options.headers, { a: '1' });

  // A caller's own cancel still works.
  const controller = new AbortController();
  const cancelled = boundedFetch(60000, hang)('https://fixture.invalid', { signal: controller.signal });
  controller.abort(new Error('caller cancelled'));
  await assert.rejects(cancelled, { message: 'caller cancelled' });

  // Every service-role client in api/ is built with it.
  for (const f of ['upload-clip.mjs', 'create-content-idea.mjs']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const clients = src.match(/createClient\([^\n]*\)/g) || [];
    assert.ok(clients.length > 0, f + ' creates a client');
    for (const call of clients) assert.match(call, /global: \{ fetch: boundedFetch\(\) \}/, f + ': ' + call);
  }
  clearInterval(keepAlive);
  console.log('bounded-fetch.selfcheck.js: server Supabase calls are cut off after their time limit');
})().catch((error) => { console.error(error); process.exitCode = 1; });
