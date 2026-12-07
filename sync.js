// =============================================================
// Shared cloud-sync helper. initCloudSync({appKey, syncedKeys, syncedPrefixes, onApplied, ...}) syncs the listed
// localStorage keys with the app_state row `appKey` under the owner session (hype-auth.js), using compare-and-swap writes.
// =============================================================
(function () {
  'use strict';
  const SUPABASE_URL = window.SUPABASE_CONFIG.URL;
  const SUPABASE_KEY = window.SUPABASE_CONFIG.KEY;

  window.initCloudSync = function (config) {
    const appKey = config && config.appKey;
    const syncedKeys = (config && config.syncedKeys) || [];
    const syncedPrefixes = (config && config.syncedPrefixes) || [];
    const onApplied = config && config.onApplied;
    if (!appKey || !window.supabase) return;
    if (!SUPABASE_URL || !SUPABASE_KEY) return;
    if (SUPABASE_URL.indexOf('PASTE-') === 0 || SUPABASE_KEY.indexOf('PASTE-') === 0) return;

    let supa = null, pushTimer = null, suppressSync = false, lastSyncedJson = null;
    // updated_at of the cloud row as last merged or written by this device: the compare-and-swap token for
    // pushNow (null = no cloud row seen yet, so the first write is an insert). See hype-cas-write.js.
    let cloudUpdatedAt = null;
    const CAS_ATTEMPTS = 3;
    // Nothing may push until the initial fetch has round-tripped successfully
    // at least once. Without this, a page that never got a chance to pull
    // real data (slow network, tab closed early) could still push its
    // legitimately-empty local state on tab-close and overwrite good remote
    // data with nothing -- this happened for real 2026-07-25 (see SESSION_LOG).
    let syncReady = false;
    // True once a failed remote-state apply has been logged; cleared when a sync succeeds so the next streak logs again.
    let applyFailLogged = false;

    function matches(k) {
      if (!k) return false;
      if (syncedKeys.indexOf(k) !== -1) return true;
      for (let i = 0; i < syncedPrefixes.length; i++) {
        if (k.indexOf(syncedPrefixes[i]) === 0) return true;
      }
      return false;
    }
    function listAllKeys() {
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (matches(k)) out.push(k);
      }
      return out;
    }
    // null when a synced value does not parse: sending it would write the raw string over the cloud copy (2026-12-07). Nothing is
    // pushed or flushed until the next full pull (page load) replaces it: applyRemote merges a corrupt local value as empty.
    // ponytail: a wake pull skips the full read when the cloud version has not moved, so repair waits for a reload; rare enough.
    let unreadableLogged = false;
    function collect() {
      const out = {};
      for (const k of listAllKeys()) {
        const v = localStorage.getItem(k);
        if (v == null) continue;
        try { out[k] = JSON.parse(v); } catch (e) {
          if (!unreadableLogged) { unreadableLogged = true; report(new Error('hype sync: local ' + k + ' does not parse; not sending it'), 'sync:unreadable'); }
          return null;
        }
      }
      return out;
    }
    const origSet = localStorage.setItem.bind(localStorage);
    const origRemove = localStorage.removeItem.bind(localStorage);
    localStorage.setItem = function (k, v) {
      origSet(k, v);
      try { if (!suppressSync && matches(k)) schedulePush(); } catch (e) {}
    };
    localStorage.removeItem = function (k) {
      origRemove(k);
      try { if (!suppressSync && matches(k)) schedulePush(); } catch (e) {}
    };
    function mergeArrays(remoteArr, localArr, keyName) {
      const byKey = new Map();
      for (const entry of [...remoteArr, ...localArr]) {
        const key = entry && typeof entry === 'object' && 'id' in entry ? entry.id : JSON.stringify(entry);
        const existing = byKey.get(key);
        if (!existing) { byKey.set(key, entry); continue; }
        // A tombstone (entry.deleted) always wins over a non-tombstoned
        // duplicate — a delete that hasn't round-tripped to this side yet
        // shouldn't get merged away.
        const existingDeleted = !!(existing && existing.deleted);
        const entryDeleted = !!(entry && entry.deleted);
        if (entryDeleted && !existingDeleted) { byKey.set(key, entry); continue; }
        if (existingDeleted && !entryDeleted) continue;
        // Otherwise last-write-wins by updated_at (a plain "remote wins"
        // silently clobbered any local edit -- e.g. a favorite toggle --
        // that hadn't round-tripped yet, including from a second writer
        // like Row's mini-player sharing this same key). Missing
        // updated_at (older entries) sorts as oldest.
        const existingTs = (existing && existing.updated_at) || 0;
        const entryTs = (entry && entry.updated_at) || 0;
        const entryWins = entryTs > existingTs;
        const winner = entryWins ? entry : existing;
        const other = entryWins ? existing : entry;
        if (keyName === 'hype_audio' && winner?.id && !winner.deleted && typeof other?.play_count === 'number' && other.play_count > (winner.play_count || 0)) {
          byKey.set(key, { ...winner, play_count: other.play_count });
        } else if (entryWins) byKey.set(key, winner);
      }
      // Row diet 2026-11-24: a deleted clip is kept only as id + delete marks (hype-audio.js deleteClip writes the same four keys), so the merge
      // that every pull runs also shrinks old full-record tombstones, and the slimmed row is pushed back by applyRemote's divergence check.
      const slim = (e) => (keyName === 'hype_audio' && e && typeof e === 'object' && e.deleted === true
        ? Object.fromEntries(['id', 'deleted', 'deleted_at', 'updated_at'].filter((f) => f in e).map((f) => [f, e[f]])) : e);
      return Array.from(byKey.values(), slim);
    }
    function applyRemote(remote) {
      if (!remote || typeof remote !== 'object') return false;
      suppressSync = true;
      let changed = false;
      // True when the merged result pulls in a local-only entry the server
      // hasn't seen yet (e.g. an offline edit made before this fetch/realtime
      // payload landed). Both call sites set lastSyncedJson to the raw remote
      // payload *before* calling applyRemote, so without this the merged-in
      // local data would never get pushed back until some unrelated key
      // happened to change later -- confirmed real via Codex audit 2026-08-20.
      let divergesFromRemote = false;
      let applyHadFailure = false;
      try {
        for (const k of Object.keys(remote)) {
          if (!matches(k)) continue;
          let incomingValue = remote[k];
          if (Array.isArray(incomingValue)) {
            let localValue = [];
            try { localValue = JSON.parse(localStorage.getItem(k) || '[]'); } catch (e) {}
            if (Array.isArray(localValue)) incomingValue = mergeArrays(incomingValue, localValue, k);
          }
          const incoming = JSON.stringify(incomingValue);
          if (incoming !== JSON.stringify(remote[k])) divergesFromRemote = true;
          const local = localStorage.getItem(k);
          if (local !== incoming) {
            try { origSet(k, incoming); changed = true; } catch (e) {
              // Full or blocked store: the app keeps stale data. Log once per streak and show the
              // retrying status (re-armed when an inbound apply succeeds). Reporting must never throw.
              applyHadFailure = true;
              try {
                if (!applyFailLogged) {
                  applyFailLogged = true;
                  console.error('hype sync: could not apply remote state for ' + k, e);
                  report(e, 'sync:apply');
                }
                statusState.applyFailed = true;
                updateStatus();
              } catch (e2) {}
            }
          }
        }
      } finally { suppressSync = false; }
      // Only a completed inbound apply clears applyFailed (never a push), then pushing resumes.
      if (!applyHadFailure && statusState.applyFailed) {
        statusState.applyFailed = false;
        applyFailLogged = false;
        updateStatus();
        schedulePush(); // local edits made while pushes were held back
      }
      if (changed && typeof onApplied === 'function') { try { onApplied(); } catch (e) {} }
      if (divergesFromRemote) schedulePush();
      return changed;
    }
    // Once a synced key has ever existed in localStorage, a push where NONE
    // of them exist any more (the key(s) fully removed, not just emptied)
    // is always a stale/corrupted local state, never a legitimate user
    // action -- no consumer of this file has a "delete the whole key"
    // feature, only per-entry edits/deletes that leave the key itself in
    // place. This is the second half of the syncReady fix above: syncReady
    // only guards the window before the first successful sync, but a local
    // clear (e.g. a browser dev-tools command) *after* a successful sync
    // leaves syncReady permanently true while collect() now returns nothing
    // -- confirmed to actually happen, wiping production data a second time
    // on 2026-07-25 even with the syncReady guard already in place.
    // Deliberately NOT checking "is every value's own content empty" (e.g.
    // an array that's legitimately shrunk to zero items) -- that's a real,
    // valid state a consumer's own delete feature can produce.
    function isTrivial(state) { return Object.keys(state).length === 0; }
    // A push failure used to be silently swallowed with no retry -- if
    // nothing else touched a synced key afterward (e.g. the user backgrounds
    // the app right after the write that mattered), the change could sit
    // unsynced indefinitely with zero indication anything was wrong.
    // Confirmed to actually happen 2026-08-18: a content-idea "sent" flag
    // never round-tripped for ~10 hours. Pure so it's unit-testable the same
    // way mergeArrays is (see sync.selfcheck.js) -- returns the ms to wait
    // before the next immediate retry, or null once attempts are exhausted
    // (caller then falls back to one longer-delay follow-up push instead of
    // giving up silently). Not a full persistent retry queue -- that would
    // be over-engineering for a single-user app.
    function nextRetryDelayMs(attempt) {
      return attempt < 2 ? 500 * (attempt + 1) : null;
    }
    // Pure state->display mapping for the owner-facing status indicator
    // (index.html renders whatever this returns). Kept separate from the
    // state tracking below so it's unit-testable the same way mergeArrays
    // and nextRetryDelayMs are (see sync.selfcheck.js).
    function computeSyncStatus(s) {
      if (s.initFailed) return 'offline';
      if (s.signedOut) return 'signedout';
      if (s.pushInFlight) return 'saving';
      if (s.blocked) return 'blocked';
      if (s.retrying || s.applyFailed) return 'retrying';
      return 'synced';
    }
    // A permission denial (Postgres RLS 42501, HTTP 401/403) never fixes itself by
    // retrying, so it gets its own visible state instead of "Retrying..." forever.
    // Found 2026-09-30: writes to app_state key 'hype-audio' have been RLS-denied since
    // the 2026-09-22 anon-policy tightening, and nothing on screen said so.
    // `status` is the HTTP status of the response: in supabase-js v2 it sits NEXT TO `error`
    // in the result object ({ data, error, status }), not on the error itself, so a revoked
    // key's 401 is only visible there.
    function isPermissionError(e, status) {
      if (!e) return false;
      if (status === 401 || status === 403) return true;
      if (e.code === '42501' || e.status === 401 || e.status === 403) return true;
      return /row-level security|permission denied|not authorized|jwt|invalid api key/i.test(String(e.message || ''));
    }
    const statusState = { initFailed: false, pushInFlight: false, retrying: false, blocked: false, signedOut: false, applyFailed: false };
    let lastSyncedAt = null;
    const onStatusChange = config && config.onStatusChange;
    function report(e, where) { try { if (window.HypeSentry) window.HypeSentry.report(e, where); } catch (_) {} }
    function updateStatus() {
      if (typeof onStatusChange === 'function') {
        try { onStatusChange(computeSyncStatus(statusState), lastSyncedAt); } catch (e) {}
      }
    }
    async function pushNow(attempt) {
      attempt = attempt || 0;
      if (!supa || !syncReady) return;
      // A remote value was never applied, so local state may be stale: do not push it over the newer remote.
      // The next refetch/realtime event retries the apply; a successful apply resumes pushing.
      if (statusState.applyFailed) return;
      const state = collect();
      if (!state || isTrivial(state)) return; // null: a synced value does not parse (see collect)
      const json = JSON.stringify(state);
      if (json === lastSyncedJson) return;
      statusState.pushInFlight = true;
      updateStatus();
      // supa.from(...).upsert(...) returns a PostgrestFilterBuilder -- a
      // thenable, not a real Promise -- so it has no .catch() method.
      // Chaining .catch() directly on it (an earlier "simplification" here)
      // threw a synchronous TypeError before the request was ever sent,
      // which silently broke every push. Confirmed live 2026-08-18 via
      // temporary console logging (a genuine edit's write never reached
      // Supabase, no console output, until the real exception surfaced).
      // try/catch around a proper await is the safe pattern for these
      // builders.
      // Codex audit 2026-10-03 (P1): the write is a compare-and-swap on the row's updated_at, not a blind
      // upsert, so a favorite/upload/event another writer landed since our last read is no longer dropped. A
      // conflict pulls the row, merges it into localStorage via applyRemote, and retries (bounded).
      let error = { message: 'write conflict: retries exhausted' }, status;
      let sendState = state, sendJson = json;
      try {
        for (let c = 0; c < CAS_ATTEMPTS; c++) {
          const res = await window.HypeCasWrite.casWrite(supa, appKey, sendState, cloudUpdatedAt);
          if (res.status === 'ok') { cloudUpdatedAt = res.token; error = null; break; }
          if (res.status === 'error') { error = res.error; status = res.httpStatus; break; }
          const pull = await supa.from('app_state').select('data, updated_at').eq('key', appKey).maybeSingle();
          if (pull.error) { error = pull.error; status = pull.status; break; }
          cloudUpdatedAt = (pull.data && pull.data.updated_at) || null;
          if (pull.data && pull.data.data) { lastSyncedJson = JSON.stringify(pull.data.data); applyRemote(pull.data.data); }
          sendState = collect();
          if (!sendState) { error = { message: 'local state does not parse' }; break; }
          sendJson = JSON.stringify(sendState);
          if (isTrivial(sendState) || sendJson === lastSyncedJson) { error = null; break; } // merge left nothing to send
        }
      } catch (e) {
        error = e;
      }
      statusState.pushInFlight = false;
      if (statusState.applyFailed) {
        // A conflict-pull apply failed mid-push: the merged state is not safe to treat as synced.
        updateStatus();
        return;
      }
      if (!error) {
        lastSyncedJson = sendJson;
        lastSyncedAt = Date.now();
        statusState.retrying = false;
        statusState.blocked = false;
        updateStatus();
        return;
      }
      statusState.blocked = isPermissionError(error, status);
      if (!statusState.retrying) report(error, 'sync:push'); // one event per retry streak
      statusState.retrying = true;
      updateStatus();
      // Route the retry/fallback timer through pushTimer (not a bare
      // setTimeout) so schedulePush's clearTimeout can still supersede a
      // pending retry with a fresh push when a new local edit arrives --
      // otherwise the debounce it exists to enforce is defeated and two
      // pushNow calls can end up in flight at once.
      const delay = nextRetryDelayMs(attempt);
      if (delay !== null) {
        pushTimer = setTimeout(() => pushNow(attempt + 1), delay);
      } else {
        pushTimer = setTimeout(schedulePush, 30000);
      }
    }
    function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(pushNow, 250); }
    // Guards against collect()+JSON.stringify running repeatedly for one
    // real exit -- beforeunload/pagehide/visibilitychange can all fire in
    // quick succession for a single tab-close, and visibilitychange alone
    // can fire repeatedly on mobile (app-switcher taps, lock/unlock).
    let lastFlushAt = 0;
    function flushOnUnload() {
      if (!syncReady || statusState.applyFailed) return;
      // With hype-auth.js loaded the bearer MUST be the owner's session token; a missing one
      // means "not signed in right now", so decline to flush rather than fall back to the
      // anon key (an explicitly forbidden anonymous write). Legacy copies without hype-auth.js
      // keep the anon key. (Codex review 2026-09-30.)
      const bearer = window.HypeAuth ? window.HypeAuth.accessToken() : SUPABASE_KEY;
      if (!bearer) return;
      const now = Date.now();
      if (now - lastFlushAt < 1000) return;
      lastFlushAt = now;
      const state = collect();
      if (!state || isTrivial(state)) return; // null: a synced value does not parse (see collect)
      const json = JSON.stringify(state);
      if (json === lastSyncedJson) return;
      // Only mark synced once the response actually comes back ok -- a
      // silently-failed keepalive push used to mark itself synced anyway,
      // which meant a later successful pushNow() would see json ===
      // lastSyncedJson and skip the write for good. That's the exact
      // failure class this file exists to close, and the new
      // visibilitychange listener made this path fire far more often (any
      // backgrounding, not just real teardown) -- a background tab keeps
      // running JS, so waiting for the real response here is safe, unlike
      // a true beforeunload/pagehide teardown where the tab is gone either
      // way and this distinction can't matter.
      try {
        // Codex audit 2026-10-03 (P1): conditional on the version we last merged, never merge-duplicates (that
        // was the blind upsert). With a token it is a PATCH that matches no rows if a newer write landed, and a
        // 204 then says nothing about whether it applied, so a conditional flush never marks itself synced: the
        // next pushNow merges and re-sends if needed (a no-op once the flush did land).
        const req = window.HypeCasWrite.unloadRequest(SUPABASE_URL, appKey, state, cloudUpdatedAt);
        fetch(req.url, {
          method: req.method,
          headers: {
            'apikey': SUPABASE_KEY,
            // The owner's session token (kept current by hype-auth.js; sync, because a page
            // teardown can't await), not the anon key -- the anon role can't write this row.
            'Authorization': 'Bearer ' + bearer,
            'Content-Type': 'application/json',
            'Prefer': req.prefer,
          },
          body: req.body,
          keepalive: true,
        }).then((resp) => { if (req.method === 'PATCH') return; if (resp.ok) { lastSyncedJson = json; lastSyncedAt = Date.now(); statusState.retrying = false; statusState.blocked = false; updateStatus(); } else if (resp.status === 401 || resp.status === 403) { statusState.blocked = true; updateStatus(); } }).catch(() => {});
      } catch (e) {}
    }
    // Bumped by every init() and by sign-out: an init whose generation is stale (a sign-out or a
    // newer init happened while it awaited) must not flip syncReady back on or apply remote data
    // (Codex review 2026-09-30: a sign-out during the initial SELECT was being undone).
    let initGen = 0;
    async function init() {
      const myGen = ++initGen;
      // ONE shared client (hype-auth.js's) so there is a single GoTrue instance on the page;
      // without hype-auth.js (older copies of this file) it behaves exactly as before.
      supa = (window.HypeAuth && window.HypeAuth.getClient()) || window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
      // The anon role can no longer read or write this row (owner-only RLS), so cloud sync
      // needs the owner session. Signed out = local-only + a tappable "Sign in to sync";
      // 'unknown' = could not reach the auth server (offline), handled like a failed init.
      if (window.HypeAuth) {
        const auth = await window.HypeAuth.status();
        if (myGen !== initGen) return;
        if (auth === 'signedout') { statusState.signedOut = true; updateStatus(); return; }
        if (auth === 'unknown') { statusState.initFailed = true; updateStatus(); return; }
      }
      statusState.signedOut = false;
      try {
        const { data, error } = await supa.from('app_state').select('data, updated_at').eq('key', appKey).maybeSingle();
        if (myGen !== initGen) return;   // signed out (or superseded) while the read was in flight
        if (!error) {
          syncReady = true;
          statusState.initFailed = false;
          cloudUpdatedAt = (data && data.updated_at) || null; // CAS token for the next write
          if (data && data.data && Object.keys(data.data).length > 0) {
            lastSyncedJson = JSON.stringify(data.data);
            lastSyncedAt = Date.now();
            applyRemote(data.data); // clears applyFailed only if every write succeeds
          } else {
            // Nothing inbound to apply, so nothing is outstanding.
            statusState.applyFailed = false;
            applyFailLogged = false;
          }
          if (!(data && data.data && Object.keys(data.data).length > 0) && Object.keys(collect() || {}).length > 0) {
            schedulePush();
          }
          updateStatus();
        } else {
          statusState.initFailed = true;
          updateStatus();
        }
      } catch (e) {
        statusState.initFailed = true;
        updateStatus();
      }
    }
    init();
    // Signing in later (the "Sign in to sync" prompt) starts sync without a reload;
    // signing out stops pushes immediately.
    if (window.HypeAuth) {
      window.HypeAuth.onChange((session) => {
        if (session && !syncReady) { statusState.initFailed = false; init(); }
        else if (!session) { initGen++; syncReady = false; statusState.signedOut = true; updateStatus(); }
      });
    }
    // A network outage may recover without an auth event. Repeat the guarded
    // initial pull before allowing any local data to reach the cloud.
    function retryInit() {
      if (!syncReady && statusState.initFailed) init();
      else if (syncReady && statusState.applyFailed) init(); // refetch and retry the failed apply
    }
    window.addEventListener('online', retryInit);
    window.addEventListener('beforeunload', flushOnUnload);
    window.addEventListener('pagehide', flushOnUnload);
    // beforeunload/pagehide are unreliable on mobile Safari/PWAs for the
    // common real-world exit -- backgrounding the app (home button, app
    // switcher, screen lock) rather than a full page navigation/close.
    // visibilitychange -> 'hidden' fires reliably for that case and is the
    // recommended mobile-safe signal for "flush before we might not get
    // another chance."
    // 2026-11-20 audit (hype-audio-4): the realtime subscription this app used to rely on was dead (app_state is not in the realtime publication, and
    // adding it would fan a 666 KB payload out on every write), so a long-open tab never saw another device's change. A wake pull replaces it, throttled
    // to once every 2 minutes, only when sync is ready and nothing is mid-flight (Row's resumePull has the same shape).
    let lastWakePull = 0;
    async function wakePull() {
      if (!syncReady || statusState.signedOut || Date.now() - lastWakePull < 2 * 60 * 1000) return;
      lastWakePull = Date.now();
      // Ask for updated_at alone first: the whole row is about 700 KB, and most wakes find it unchanged (Row's resumePull does the same).
      // A failed light read, an unknown version or a failed apply all fall through to the full pull.
      if (cloudUpdatedAt && !statusState.applyFailed) {
        try {
          const { data, error } = await supa.from('app_state').select('updated_at').eq('key', appKey).maybeSingle();
          if (!error && data && data.updated_at === cloudUpdatedAt) return;
        } catch (e) { /* fall through to the full pull */ }
      }
      init();
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushOnUnload();
      else { retryInit(); wakePull(); }
    });
    window.addEventListener('storage', (e) => { if (e.key && matches(e.key)) schedulePush(); });
  };

  // Row's po-coach app_state row holds logs, weights and pain check-ins, so its
  // public anon SELECT policy is being retired (plan: Claude Outputs/
  // 2026-09-30-row-rls-plan.md). This app has no login, so it reads the only
  // two things it needs -- training-day dates and the season phase name --
  // through get_row_training_signals(), a security-definer RPC that returns
  // just { session_dates: [...], phase } and nothing else from that row.
  // Codex review 2026-08-21: a stalled (not rejected) request used to hang
  // renderWeeklyRecap() indefinitely -- the timeout degrades to the same
  // empty-state fallback a real "no data" response already produces.
  async function fetchRowTrainingSignals() {
    if (!window.supabase) return null;
    // The shared client when hype-auth.js is loaded (one GoTrue instance per page).
    const supa = (window.HypeAuth && window.HypeAuth.getClient()) || window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ data: null }), 3000));
    try {
      const { data } = await Promise.race([supa.rpc('get_row_training_signals'), timeout]);
      return data ?? null;
    } catch {
      return null;
    }
  }

  // weekly-recap.js's optional workoutDates input: the set of training-day dates.
  window.hypeFetchRowWorkoutDates = async function () {
    const signals = await fetchRowTrainingSignals();
    return new Set(Array.isArray(signals?.session_dates) ? signals.session_dates : []);
  };

  // Item 4.3 (phase-aware clip selection): Row's current season phase name (e.g. 'peak').
  // The last fetched phase is kept under an unsynced key (not in syncedKeys) so a state button can read it
  // synchronously and play first; a failed fetch leaves the previous value alone.
  const PHASE_CACHE_KEY = 'hype_row_phase_cache';
  window.hypeCachedRowPhase = function () {
    try { return localStorage.getItem(PHASE_CACHE_KEY) || null; } catch { return null; }
  };
  window.hypeFetchRowPhase = async function () {
    const signals = await fetchRowTrainingSignals();
    const phase = signals?.phase ?? null;
    if (typeof phase === 'string' && phase) {
      try { localStorage.setItem(PHASE_CACHE_KEY, phase); } catch { /* storage full/blocked: cache is best-effort */ }
    }
    return phase;
  };

  // Deleting a clip used to only tombstone it, leaving its audio file in the hype-audio bucket forever
  // (534 orphans / 460 MB pushed the shared project over its 1 GB quota, 2026-11-01). Removes the file
  // with the signed-in owner session (storage policies "owner delete hype-audio" AND "owner read
  // hype-audio": a delete needs both, and without the read policy it matches nothing). Returns
  // 'removed' | 'in-use' | 'skip' | 'signed-out' | 'error'; anything but 'removed' leaves the file for
  // the weekly orphan guard (sunday-ledgers Part 5).
  const CLIP_PREFIX = SUPABASE_URL + '/storage/v1/object/public/hype-audio/';
  window.hypeRemoveClipFile = async function (storageUrl, activeClips) {
    if (typeof storageUrl !== 'string' || !storageUrl.startsWith(CLIP_PREFIX)) return 'skip';
    let name;
    try { name = decodeURIComponent(storageUrl.slice(CLIP_PREFIX.length).split('?')[0]); } catch { return 'skip'; }
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return 'skip';
    if ((activeClips || []).some((c) => c && c.storage_url === storageUrl)) return 'in-use';
    const supa = window.HypeAuth && window.HypeAuth.getClient();
    if (!supa) return 'signed-out';
    try {
      const { data } = await supa.auth.getSession();
      if (!data || !data.session) return 'signed-out';
      const { data: gone, error } = await supa.storage.from('hype-audio').remove([name]);
      // RLS hides rows without a SELECT policy and the call still succeeds with an empty list: count that as not removed.
      return error || !Array.isArray(gone) || gone.length === 0 ? 'error' : 'removed';
    } catch {
      return 'error';
    }
  };
})();
