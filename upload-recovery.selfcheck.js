const assert = require('node:assert/strict');
const fs = require('node:fs');

async function main() {
  const { prepareUpload, completeUpload, recoverUploads, abandonUploads } = await import('./api/_lib/upload-intents.mjs');
  const rows = new Map(), objects = new Set();
  let rejectLibraryWrite = true, listFails = false;
  const db = {
    storage: { from: () => ({ list: async (_folder, options) => listFails ? { error: { message: 'synthetic outage' } }
      : { data: objects.has(options.search) ? [{ name: options.search, metadata: { size: 10 } }] : [] } }) },
    from() {
      let key, changes, expected, prefix, phase, limit, inserting = false;
      const q = {
        select() { return q; },
        eq(field, value) { if (field === 'key') key = value; if (field === 'updated_at') expected = value; if (field === 'data->>phase') phase = value; return q; },
        like(_field, value) { prefix = value.slice(0, -1); return q; },
        order() { return q; },
        limit(value) { limit = value; return q; },
        is(field) { if (field === 'updated_at') expected = null; return q; },
        maybeSingle: async () => ({ data: rows.get(key) ?? null }),
        insert(row) { key = row.key; changes = row; inserting = true; return q; },
        update(row) { changes = row; return q; },
        then(resolve, reject) {
          if (prefix) return Promise.resolve({ data: [...rows.values()].filter(row => row.key.startsWith(prefix) && row.data.phase === phase).slice(0, limit) }).then(resolve, reject);
          if (inserting && rows.has(key)) return Promise.resolve({ data: null, error: { code: '23505' } }).then(resolve, reject);
          if (key === 'hype-audio' && rejectLibraryWrite) return Promise.resolve({ error: { message: 'synthetic denial' } }).then(resolve, reject);
          if (expected !== undefined && rows.get(key)?.updated_at !== expected) return Promise.resolve({ data: [] }).then(resolve, reject);
          if (phase && rows.get(key)?.data?.phase !== phase) return Promise.resolve({ data: [] }).then(resolve, reject);
          const saved = { ...rows.get(key), ...structuredClone(changes) };
          rows.set(key, saved);
          return Promise.resolve({ data: [saved] }).then(resolve, reject);
        },
      };
      return q;
    },
  };
  const metadata = { id: 'fixture-upload', title: 'Fixture recording', pillar: 'carl' };
  await prepareUpload(db, metadata.id, 'fixture.webm', metadata, 'https://fixture.invalid/fixture.webm');
  assert.equal(rows.has('hype:upload:fixture-upload'), true);
  await prepareUpload(db, metadata.id, 'fixture.webm', metadata, 'https://fixture.invalid/fixture.webm');
  await assert.rejects(prepareUpload(db, metadata.id, 'fixture.webm', { ...metadata, title: 'Edited before retry' }, 'https://fixture.invalid/fixture.webm'),
    error => error.code === 'UPLOAD_IDENTITY_CONFLICT', 'a changed retry cannot silently confirm the old title and clear the new draft');
  assert.equal(rows.get('hype:upload:fixture-upload').data.clip.title, metadata.title, 'retain the original operation for reconciliation');
  assert.equal((await completeUpload(db, metadata.id)).confirmed, false);
  objects.add('fixture.webm');
  await assert.rejects(completeUpload(db, metadata.id), /metadata/);
  assert.equal(rows.get('hype:upload:fixture-upload').data.phase, 'pending');
  rejectLibraryWrite = false;
  assert.equal((await completeUpload(db, metadata.id)).confirmed, true);
  assert.equal((await completeUpload(db, metadata.id)).confirmed, true);
  assert.equal(rows.get('hype-audio').data.hype_audio.length, 1);
  rows.get('hype-audio').data.hype_audio[0].deleted = true;
  await assert.rejects(completeUpload(db, metadata.id), /deleted/);
  rows.clear();
  for (let n = 0; n < 11; n++) {
    const id = 'batch-' + n, name = id + '.webm';
    objects.add(name);
    await prepareUpload(db, id, name, { id, title: id }, 'https://fixture.invalid/' + name);
  }
  const first = await recoverUploads(db);
  assert.equal(first.clips.length, 10);
  assert.equal(first.hasMore, true, 'recovery must disclose work beyond the first batch');
  const last = await recoverUploads(db);
  assert.equal(last.clips.length, 1);
  assert.equal(last.hasMore, false);

  // A rejected transfer leaves an intent whose audio never arrived. Discarding clears only those.
  rows.clear(); objects.clear();
  const intent = id => ['hype:upload:' + id, () => rows.get('hype:upload:' + id).data.phase];
  const prepare = id => prepareUpload(db, id, id + '.webm', { id, title: id }, 'https://fixture.invalid/' + id + '.webm');
  await prepare('rejected');
  await prepare('stored');
  objects.add('stored.webm');
  const dropped = await abandonUploads(db);
  assert.equal(dropped.abandoned, 1);
  assert.deepEqual(dropped.clips.map(c => c.id), ['stored'], 'stored audio is saved to the library, never discarded');
  assert.equal(intent('rejected')[1](), 'abandoned');
  assert.equal((await recoverUploads(db)).pending, 0, 'a discarded upload stops being reported');
  // Retrying from the form revives it, so a lost reply can still be recovered.
  await prepare('rejected');
  assert.equal(intent('rejected')[1](), 'pending');
  objects.add('rejected.webm');
  assert.deepEqual((await recoverUploads(db)).clips.map(c => c.id), ['rejected']);
  // When the audio cannot be checked, nothing is discarded.
  await prepare('unknown');
  listFails = true;
  const unsure = await abandonUploads(db);
  assert.deepEqual([unsure.abandoned, unsure.pending, intent('unknown')[1]()], [0, 1, 'pending']);
  // A clip deleted while its upload was pending can never complete, so discarding has to clear it.
  listFails = false; rows.clear(); objects.clear();
  await prepare('removed');
  objects.add('removed.webm');
  rows.set('hype-audio', { key: 'hype-audio', data: { hype_audio: [{ id: 'removed', deleted: true }] }, updated_at: new Date().toISOString() });
  const cleared = await abandonUploads(db);
  assert.deepEqual([cleared.abandoned, cleared.pending, cleared.clips.length, intent('removed')[1]()], [1, 0, 0, 'abandoned']);
  assert.deepEqual(rows.get('hype-audio').data.hype_audio, [{ id: 'removed', deleted: true }], 'the deletion stands');
  console.log('upload-recovery.selfcheck.js: intents survive failed metadata and retries preserve identity');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
