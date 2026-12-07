// Every Supabase request the page client makes gives up after 15 s (engineering standard item 7, ledger L-063). Before 2026-12-07
// the shared client had no fetch limit, so a stalled sync read or write, sign-in or token refresh waited forever. Clip uploads
// do not go through this client (hype-audio.js uploads to a signed URL with its own deadlines).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'hype-auth.js'), 'utf8');

function load({ withAbortController = true } = {}) {
  const timers = [];
  let options = null;
  const sandbox = {
    window: {
      supabase: { createClient: (_url, _key, opts) => { options = opts; return { auth: { onAuthStateChange() {} } }; } },
      SUPABASE_CONFIG: { URL: 'https://x.invalid', KEY: 'k' },
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    // A request that never answers until its signal aborts.
    fetch: (_input, init) => new Promise((resolve, reject) => {
      if (!init || !init.signal) return resolve('unbounded');
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')));
    }),
  };
  if (withAbortController) sandbox.AbortController = AbortController;
  vm.runInNewContext(source, sandbox);
  sandbox.window.HypeAuth.getClient();
  return { fetch: options && options.global && options.global.fetch, timers };
}

(async () => {
  const a = load();
  assert.equal(typeof a.fetch, 'function', 'the client is created with a bounded global.fetch');
  const stalled = a.fetch('https://x.invalid/rest/v1/app_state', { method: 'GET', headers: {} });
  assert.deepEqual(a.timers.map(t => t.ms), [15000]);
  a.timers[0].fn();
  await assert.rejects(stalled, /timed out/);

  const b = load();
  const caller = new AbortController();
  const cancelled = b.fetch('https://x.invalid/rest/v1/app_state', { signal: caller.signal });
  caller.abort(new Error('caller cancelled'));
  await assert.rejects(cancelled, /caller cancelled/);

  const c = load({ withAbortController: false });
  assert.equal(await c.fetch('https://x.invalid/rest/v1/app_state', {}), 'unbounded');

  console.log('hype-auth-deadline.selfcheck.js: client requests give up after 15 s; a caller abort still cancels');
})().catch(error => { console.error(error); process.exitCode = 1; });
