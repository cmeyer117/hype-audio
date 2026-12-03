const assert = require('node:assert/strict');
const store = { hype_audio_upload_secret: 'fixture-only' };
global.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
const HypeAudio = require('./hype-audio.js');
const clip = { id: 'stable', title: 'Recording', storage_url: 'https://fixture.invalid/audio.webm' };
let confirmed = false;
const requests = [];
global.fetch = async (url, options) => {
  if (options.method === 'PUT') throw new Error('lost response after storage committed');
  const body = JSON.parse(options.body);
  requests.push(body);
  const response = body.action === 'complete' ? { confirmed, clip }
    : body.action === 'recover' ? { clips: [clip], pending: 0 }
      : { uploadUrl: 'https://fixture.invalid/put', publicUrl: clip.storage_url };
  return { ok: true, status: 200, json: async () => response };
};
async function main() {
  const file = { name: 'recording.webm', size: 15, type: 'audio/webm' };
  assert.equal((await HypeAudio.uploadClipFile(file, clip)).url, null);
  assert.equal(HypeAudio.listClips().length, 0);
  confirmed = true;
  assert.equal((await HypeAudio.uploadClipFile(file, clip)).url, clip.storage_url);
  await HypeAudio.recoverUploads();
  assert.equal(HypeAudio.listClips().length, 1);
  assert.equal(requests.filter(r => !r.action).every(r => r.metadata.id === 'stable'), true);
  HypeAudio.updateClip('stable', { deleted: true });
  await HypeAudio.recoverUploads();
  assert.equal(HypeAudio.listClips()[0].deleted, true);
  // A rejected PUT (size limit, bad type) must name the failure, not claim the audio is awaiting confirmation.
  global.fetch = async (url, options) => {
    if (options.method === 'PUT') return { ok: false, status: 413 };
    const body = JSON.parse(options.body);
    const response = body.action === 'complete' ? { confirmed, clip } : { uploadUrl: 'https://fixture.invalid/put', publicUrl: clip.storage_url };
    return { ok: true, status: 200, json: async () => response };
  };
  confirmed = false;
  const rejected = await HypeAudio.uploadClipFile(file, clip);
  assert.equal(rejected.url, null);
  assert.match(rejected.error, /Storage upload failed \(413\)/);
  // A retry whose object is already stored also gets a rejected PUT: the server's confirmation still wins.
  confirmed = true;
  assert.equal((await HypeAudio.uploadClipFile(file, clip)).url, clip.storage_url);
  // Discarding asks the server to abandon, and keeps any clip it found stored after all.
  const sent = [];
  global.fetch = async (url, options) => {
    sent.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ abandoned: 1, pending: 0, clips: [{ ...clip, id: 'found' }] }) };
  };
  assert.equal((await HypeAudio.discardUploads()).abandoned, 1);
  assert.deepEqual(sent, [{ action: 'abandon' }]);
  assert.equal(HypeAudio.listClips().some(c => c.id === 'found'), true);
  // A non-JSON error body (HTML gateway page) must not leak the raw JSON parse error.
  global.fetch = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token < in JSON'); } });
  await assert.rejects(HypeAudio.recoverUploads(), { message: 'Upload request failed (502).' });
  // 2026-12-01: the recovery line shows a server's words, but a lost connection keeps the friendly fallback, not the browser's raw "Failed to fetch".
  const fallback = 'Upload recovery unavailable. Retry when connected.';
  const textFor = async () => { try { await HypeAudio.recoverUploads(); } catch (e) { return HypeAudio.uploadErrorText(e, fallback); } return 'no error'; };
  global.fetch = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal(await textFor(), fallback, 'offline');
  global.fetch = async () => { const e = new Error('The operation was aborted.'); e.name = 'AbortError'; throw e; };
  assert.equal(await textFor(), fallback, 'timed out');
  global.fetch = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } });
  assert.equal(await textFor(), 'Upload request failed (502).', 'non-JSON server answer');
  global.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: 'Wrong upload passphrase.' }) });
  assert.equal(await textFor(), 'Wrong upload passphrase.', 'a server refusal names itself');
  assert.equal(HypeAudio.uploadErrorText(null, fallback), fallback);
  // The same rule for the upload form: starting an upload offline names the retry, not "Failed to fetch".
  global.fetch = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal((await HypeAudio.uploadClipFile(file, { ...clip, id: 'offline-form' })).error, 'Upload authorization failed. Retry when connected.');
  global.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: 'Wrong upload passphrase.' }) });
  assert.equal((await HypeAudio.uploadClipFile(file, { ...clip, id: 'refused-form' })).error, 'Wrong upload passphrase.');
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, 'index.html'), 'utf8'),
    /catch \(e\) \{ [^\n]*status\.textContent = HypeAudio\.uploadErrorText\(e, 'Upload recovery unavailable\. Retry when connected\.'\); \}/, 'the page uses it');
  // 2026-12-02: with no stored passphrase and no prompt, recovery cannot run; say so, so the page can show the Retry button.
  delete store.hype_audio_upload_secret;
  global.fetch = async () => { throw new Error('must not call the server without a passphrase'); };
  assert.deepEqual(await HypeAudio.recoverUploads(false), { clips: [], pending: 0, needsSecret: true });
  // 2026-12-03: the same for Discard when the passphrase prompt is cancelled: nothing was checked, so Retry stays on screen.
  global.window = { prompt: () => null };
  assert.equal((await HypeAudio.discardUploads()).needsSecret, true);
  console.log('upload-client-recovery.selfcheck.js: uncertain PUT, confirmation and recovery are idempotent');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
