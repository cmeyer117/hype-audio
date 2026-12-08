// Hype Audio — shared core logic (metadata list + Storage upload).
// Row's row-hype.js is an independent fork. Apply shared playback fixes
// separately; never copy this file over it. No build step, no bundler.
(function () {
  'use strict';
  const LS_KEY = 'hype_audio';

  // A stored list that does not parse (or is not a list) reads as empty, but is never written over: before 2026-12-07 the next save
  // wrote [] plus the one new item over it, losing the whole local library or play log, and sync then pushed the loss.
  // ponytail: the unreadable value just stays put; the page shows an empty list until sync or a by-hand fix replaces it.
  function readList(key) {
    try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; }
    catch (e) { return []; }
  }
  function unreadableList(key) {
    const raw = localStorage.getItem(key);
    if (raw === null) return false;
    try { return !Array.isArray(JSON.parse(raw)); } catch (e) { return true; }
  }

  function listClips() { return readList(LS_KEY); }

  function saveClips(clips) {
    if (unreadableList(LS_KEY)) throw new Error('The saved clip library could not be read, so it was not overwritten.');
    localStorage.setItem(LS_KEY, JSON.stringify(clips));
  }

  function addClip(meta) {
    const clips = listClips();
    clips.push(Object.assign({ updated_at: Date.now() }, meta));
    saveClips(clips);
  }

  function updateClip(id, patch, touchMetadata = true) {
    const clips = listClips();
    const idx = clips.findIndex((c) => c.id === id);
    if (idx === -1) return;
    clips[idx] = Object.assign({}, clips[idx], patch);
    if (touchMetadata) clips[idx].updated_at = Date.now();
    saveClips(clips);
  }

  // ---- Own Cue Studio phase 1 (docs/superpowers/specs/2026-10-08-own-cue-studio-design.md) ----
  // A trim is two numbers on the clip's metadata (trim_start / trim_end, seconds): the audio file and its storage_url are never
  // touched, so the untrimmed original is always one tap away. An exercise is a normalised name used to prefer a matching cue.
  const MIN_TRIM_WINDOW = 0.5;
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  // { start, end } (end null = play to the end) or null when there is no usable trim. An unknown duration trusts the stored window.
  function normalizeTrim(clip, duration) {
    if (!clip) return null;
    const known = isNum(duration) && duration > 0;
    let start = isNum(clip.trim_start) && clip.trim_start >= 0 ? clip.trim_start : 0;
    let end = isNum(clip.trim_end) && clip.trim_end > 0 ? clip.trim_end : null;
    if (start === 0 && end === null) return null;
    if (known) {
      if (start >= duration - MIN_TRIM_WINDOW) return null; // would leave (almost) nothing to play
      if (end !== null && end >= duration) end = null; // an end beyond the file just means "to the end"
    }
    if (end !== null && end - start < MIN_TRIM_WINDOW) return null;
    if (start === 0 && end === null) return null;
    return { start: start, end: end };
  }

  // Letters, digits, spaces and hyphens only; lowercase; one space between words; at most 60 characters. Synced rows can be written
  // by anyone holding the public key, so this runs at every boundary (on write AND again when matching), never only in the editor.
  function normalizeExerciseName(s) {
    if (typeof s !== 'string') return null;
    const n = s.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
    return n || null;
  }

  // A cue tagged "bench press" should fire for "Barbell Bench Press": the tag matches when every word of it appears in the
  // exercise's name (both normalised). Exact tag matches are tried first by the caller.
  function exerciseTagMatches(tag, wanted) {
    const t = normalizeExerciseName(tag);
    const w = normalizeExerciseName(wanted);
    if (!t || !w) return false;
    const words = w.split(/[ -]/);
    return t.split(/[ -]/).every(function (x) { return words.indexOf(x) !== -1; });
  }

  // Writes (or clears) the whole cue as one unit: trim_start, trim_end and exercise. An invalid trim is not stored. Clearing REMOVES
  // the fields. Whole-clip last-write-wins under sync (sync.js), so the three fields move together by design.
  function setClipCue(id, cue) {
    cue = cue || {};
    const clips = listClips();
    const idx = clips.findIndex(function (c) { return c.id === id; });
    if (idx === -1) return;
    const next = Object.assign({}, clips[idx]);
    delete next.trim_start; delete next.trim_end; delete next.exercise;
    const win = normalizeTrim({ trim_start: cue.trimStart, trim_end: cue.trimEnd }, undefined);
    if (win) {
      if (win.start > 0) next.trim_start = win.start;
      if (win.end !== null) next.trim_end = win.end;
    }
    const ex = normalizeExerciseName(cue.exercise);
    if (ex) next.exercise = ex;
    next.updated_at = Date.now();
    clips[idx] = next;
    saveClips(clips);
  }

  // Seeks to the trim start once metadata is known, and stops at the trim end by calling onEnd ONCE (after pausing). Installs
  // nothing for a clip with no trim fields, so an untrimmed clip behaves exactly as before. Used by playSingle AND by the editor's
  // own preview element (which must stop at the window end without going near the playback queue). Returns the live window getter.
  function watchTrim(audio, clipLike, onEnd) {
    if (!clipLike || (clipLike.trim_start == null && clipLike.trim_end == null)) return null;
    let win = null;
    let seeked = false;
    let done = false;
    function resolve() { win = normalizeTrim(clipLike, audio.duration); audio._hypeTrim = win; return win; }
    function seek() {
      const w = resolve();
      if (!seeked && w && w.start > 0) { seeked = true; audio.currentTime = w.start; }
    }
    if (audio.readyState >= 1 && isNum(audio.duration) && audio.duration > 0) seek();
    else audio.addEventListener('loadedmetadata', seek);
    audio.addEventListener('timeupdate', function () {
      if (done) return;
      const w = win || resolve();
      if (w && w.end !== null && audio.currentTime >= w.end) {
        done = true;
        try { audio.pause(); } catch (e) {}
        if (onEnd) onEnd();
      }
    });
    return { window: function () { return win; } };
  }

  // Soft-delete: mark instead of remove. A plain removal would make the
  // clip disappear from this device's array but not the shared one, and
  // the cloud-sync merge (sync.js's mergeArrays) can't tell "never synced
  // this clip" apart from "deleted this clip" once it's just gone — it
  // would add the clip back on the next merge from another device/tab
  // that still has it. A tombstone is data, so it survives the merge and
  // propagates the delete instead of getting merged away.
  // ponytail: tombstones are never pruned — fine at solo-user clip-count
  // scale, add pruning (drop tombstones older than N days) if the list grows.
  function deleteClip(id) {
    const clips = listClips();
    const idx = clips.findIndex((c) => c.id === id);
    if (idx === -1) return;
    // A tombstone keeps only id + delete marks: the full records of 265 deleted clips were 47% of a 708 KB row that every sync write sends
    // (audit 2026-11-20 dropped the transcript; improve pass 2026-11-24 drops the rest). sync.js mergeArrays slims old ones the same way.
    clips[idx] = { id: clips[idx].id, deleted: true, deleted_at: Date.now(), updated_at: Date.now() };
    saveClips(clips);
  }

  function listActiveClips() {
    return listClips().filter((c) => !c.deleted);
  }

  // The plain (non-stateMode) filter shape shared by pickRandom and
  // pickFavoriteWeighted: pillar/mentality/moment/useCase/deliveryRole, each
  // optional, pillar and deliveryRole as a string or an array of strings.
  // One implementation so the two pickers can't drift -- the favorites copy
  // used to silently ignore useCase/deliveryRole.
  const NON_HYPE_ROLES = ['music', 'instrumental', 'noise', 'silence_baseline'];
  function clipFilterPredicate(filter) {
    const pillars = Array.isArray(filter.pillar) ? filter.pillar : (filter.pillar ? [filter.pillar] : null);
    const deliveryRoles = Array.isArray(filter.deliveryRole) ? filter.deliveryRole : (filter.deliveryRole ? [filter.deliveryRole] : null);
    return function (c) {
      return (!filter.mentality || c.mentality === filter.mentality) &&
        (!filter.moment || c.moment === filter.moment) &&
        // Speeches are opened by hand: a filter that names no pillar (the auto mid-set / PR pickers) never reaches them.
        (pillars ? pillars.indexOf(c.pillar) !== -1 : c.pillar !== 'speeches') &&
        (!filter.useCase || c.use_case === filter.useCase) &&
        // Beds (music, noise) are played by hand or by a filter that names their role, never as a hype clip.
        (deliveryRoles ? deliveryRoles.indexOf(c.delivery_role) !== -1 : NON_HYPE_ROLES.indexOf(c.delivery_role) === -1);
    };
  }

  function pickRandom(filter) {
    filter = filter || {};
    let pool;
    let calmPairs = null;
    if (filter.stateMode) {
      const mode = STATE_MODES[filter.stateMode];
      if (mode) {
        pool = listActiveClips().filter(function (c) {
          return mode.pairs.some(function (p) { return c.pillar === p.pillar && c.mentality === p.mentality; });
        });
        calmPairs = mode.pairs.filter(function (p) { return p.calm; });
      } else {
        pool = [];
      }
    } else {
      pool = listActiveClips().filter(clipFilterPredicate(filter));
    }
    if (pool.length === 0) return null;
    // Own Cue Studio: prefer a cue tied to this exercise when one exists in THIS pool; otherwise the pool is unchanged.
    const wantedExercise = normalizeExerciseName(filter.exercise);
    if (wantedExercise) {
      const exact = pool.filter(function (c) { return normalizeExerciseName(c.exercise) === wantedExercise; });
      const loose = exact.length ? exact : pool.filter(function (c) { return exerciseTagMatches(c.exercise, wantedExercise); });
      if (loose.length) pool = loose;
    }
    const eligible = filterEligiblePool(pool);
    if (calmPairs && calmPairs.length && isCalmPhase(filter.phase)) {
      const weighted = [];
      eligible.forEach(function (c) {
        const calm = calmPairs.some(function (p) { return c.pillar === p.pillar && c.mentality === p.mentality; });
        const weight = calm ? PHASE_CALM_WEIGHT : 1;
        for (let i = 0; i < weight; i++) weighted.push(c);
      });
      return weighted[Math.floor(Math.random() * weighted.length)];
    }
    return eligible[Math.floor(Math.random() * eligible.length)];
  }

  // Transcripts for the clips that have none in the synced row live in ONE side row, app_state key 'hype-audio:transcripts', keyed by the
  // clip's storage file name: { "<file>.mp3": { t: text, d: seconds, l: LUFS, n: no-speech probability } }. Written by a local Whisper pass
  // (2026-11-25) and kept out of the synced 'hype-audio' row so that row stays small. Loaded once, lazily, when search or the content-ideas
  // review needs it; a failed load changes nothing (titles and in-row transcripts keep working) and is retried on the next call.
  const SIDE_TRANSCRIPTS_KEY = 'hype-audio:transcripts';
  const SIDE_NO_SPEECH_MAX = 0.6; // above this Whisper heard no speech, so its text is probably invented and is not used
  const SIDE_RETRY_MS = 30000; // after a failed read, wait this long before asking again (search calls ensureSideTranscripts on every keystroke)
  let sideTranscripts = null, sideTranscriptsLoad = null, sideFailedAt = 0;
  function clipFileName(clip) {
    const u = clip && clip.storage_url;
    if (typeof u !== 'string') return '';
    try { return decodeURIComponent(u.split('?')[0].split('/').pop()); } catch (e) { return ''; }
  }
  // The transcript for a clip: the row's own text first, else the side row's (unless Whisper flagged it as no speech), else ''.
  function transcriptOf(clip) {
    if (!clip) return '';
    if (typeof clip.transcript_text === 'string' && clip.transcript_text.trim()) return clip.transcript_text;
    const side = sideTranscripts && sideTranscripts[clipFileName(clip)];
    return side && typeof side.t === 'string' && !(side.n > SIDE_NO_SPEECH_MAX) ? side.t : '';
  }
  function sideTranscriptsLoaded() { return !!sideTranscripts; }
  // Resolves true once the side row is loaded, false when it could not be (no client, signed out, refused, offline). Never rejects.
  function ensureSideTranscripts() {
    if (sideTranscripts) return Promise.resolve(true);
    if (sideTranscriptsLoad) return sideTranscriptsLoad;
    if (sideFailedAt && Date.now() - sideFailedAt < SIDE_RETRY_MS) return Promise.resolve(false);
    const controller = new AbortController();
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(function () { controller.abort(); resolve(false); }, 8000); });
    const work = (async function () {
      try {
        const client = typeof window !== 'undefined' && window.HypeAuth && await window.HypeAuth.getClient();
        if (!client || controller.signal.aborted) return false;
        const res = await client.from('app_state').select('data').eq('key', SIDE_TRANSCRIPTS_KEY).abortSignal(controller.signal).maybeSingle();
        if (controller.signal.aborted || !res || res.error || !res.data || !res.data.data || typeof res.data.data !== 'object') return false;
        sideTranscripts = res.data.data;
        return true;
      } catch (e) { return false; }
    })();
    const p = Promise.race([work, deadline]).finally(function () { clearTimeout(timer); });
    sideTranscriptsLoad = p;
    p.then(function (ok) { if (sideTranscriptsLoad === p) { sideFailedAt = ok ? 0 : Date.now(); sideTranscriptsLoad = null; } });
    return p;
  }

  // Case-insensitive substring match across title + transcript (the row's own, or the side row's once loaded). A
  // personal library of ~1000 clips doesn't need fuzzy-search infra --
  // this is deliberately simple.
  function searchClips(query) {
    const q = (query || '').trim().toLowerCase();
    if (!q) return [];
    return listActiveClips().filter(function (c) {
      return (typeof c.title === 'string' && c.title.toLowerCase().indexOf(q) !== -1) ||
             transcriptOf(c).toLowerCase().indexOf(q) !== -1;
    });
  }

  // "Open in Hype" deep link (the Vision connector, 2026-10-13): /?clip=<id> names a clip to open. Pure: returns where it lives
  // ({ pillar, mentality, id }) or null for no param, an unknown id, a deleted clip, or a clip with no pillar. It never plays anything.
  function resolveDeepLink(search, clips) {
    if (typeof search !== 'string' || !Array.isArray(clips)) return null;
    const id = new URLSearchParams(search).get('clip');
    if (!id) return null;
    const clip = clips.find(function (c) { return c && c.id === id && !c.deleted; });
    if (!clip || typeof clip.pillar !== 'string' || !clip.pillar) return null;
    return { pillar: clip.pillar, mentality: typeof clip.mentality === 'string' ? clip.mentality : '', id: clip.id };
  }

  // Same first-segment-style truncation the migration uses for
  // suggested_title, applied here to transcript_text for the per-row
  // preview -- consistent presentation between the two.
  function quotePreview(clip, maxLen) {
    // typeof check, not `maxLen || 80` -- a caller explicitly passing 0
    // would otherwise silently get the 80-char default instead of an
    // empty/immediate truncation.
    if (typeof maxLen !== 'number') maxLen = 80;
    const text = transcriptOf(clip).trim();
    if (!text) return null;
    if (text.length <= maxLen) return text;
    const truncated = text.slice(0, maxLen).replace(/\s+\S*$/, '');
    return (truncated || text.slice(0, maxLen)) + '…';
  }

  // Pillar+mentality PAIRS, not bare mentality strings -- mentality names
  // aren't guaranteed unique across pillars (e.g. carl/faith could collide
  // with a hypothetical future faith-pillar mentality), so pairs avoid any
  // cross-pillar collision. See docs/superpowers/specs/2026-08-17-state-modes-design.md.
  // `calm: true` marks a pair as the calmer/focus-oriented side of its mode
  // -- used by pickRandom's phase-aware weighting below, not a filter.
  const STATE_MODES = {
    heavy_day: {
      pairs: [
        { pillar: 'mindset', mentality: 'goggins' },
        { pillar: 'iron', mentality: 'training' },
        { pillar: 'carl', mentality: 'carl' },
        { pillar: 'faith', mentality: 'warfare' },
      ],
    },
    need_discipline: {
      pairs: [
        { pillar: 'mindset', mentality: 'discipline', calm: true },
        { pillar: 'mindset', mentality: 'resilience' },
      ],
    },
    post_failure_reset: {
      pairs: [
        { pillar: 'faith', mentality: 'grace', calm: true },
        { pillar: 'faith', mentality: 'trials', calm: true },
        { pillar: 'carl', mentality: 'faith' },
        { pillar: 'carl', mentality: 'mortality' },
      ],
    },
    locked_in: {
      pairs: [
        { pillar: 'mindset', mentality: 'purpose', calm: true },
        { pillar: 'carl', mentality: 'mastery' },
        { pillar: 'faith', mentality: 'scripture', calm: true },
      ],
    },
  };

  // Phase-aware weighting: during a peak week the hype queue should lean
  // toward calmer/focus clips over max-intensity ones -- training intent,
  // not just workout presence. ponytail: 'peak' is the only real week-level
  // phase signal Row exposes today (its deload logic is per-exercise, not a
  // week flag) -- add 'deload' to this check if Row ever surfaces one.
  const PHASE_CALM_WEIGHT = 3;
  function isCalmPhase(phase) { return phase === 'peak' || phase === 'deload'; }

  // Rest-timer "hype me up" button: prefers a mid_set-tagged clip; falls
  // back to the same iron/mindset/carl pillar pool the "Hype Me Up" home
  // button already draws from, so the button isn't dead on arrival while
  // the mid_set pool is still empty (see docs/superpowers/specs/2026-07-27-hype-audio-row-fusion-design.md).
  function pickMidSetClip(exercise) {
    return pickRandom({ moment: 'mid_set', exercise: exercise }) || pickRandom({ pillar: ['iron', 'mindset', 'carl'], exercise: exercise });
  }

  // 2026-07-27: Carl decided he wants this on immediately (no tap needed) --
  // the mid-set hype clip and PR rant now auto-play as soon as a set is
  // logged. gym.html's startRestTimer is the call site that reads this flag.
  const AUTO_PLAY_HYPE = true;

  function playMidSetHype(exercise) {
    const clip = pickMidSetClip(exercise);
    if (clip) playClip(clip);
    return clip;
  }

  function playPrRant() {
    const clip = pickRandom({ pillar: 'carl' });
    if (clip) playClip(clip);
    return clip;
  }

  // Single-shot: pick one clip from `modeKey`'s pool and play it -- the
  // shape Row's rest-timer wants (one clip per logged set), not an
  // endless loop. Mirrors playPrRant/playMidSetHype exactly.
  function playStateMode(modeKey, phase) {
    const clip = pickRandom({ stateMode: modeKey, phase: phase });
    if (clip) playClip(clip);
    return clip;
  }

  // Only one clip should ever be audible at once — module-level handle so a
  // second playClip() call stops whatever's already playing instead of layering.
  let currentAudio = null;
  let currentClipId = null;
  // Consecutive playback errors while looping -- reset on any successful
  // play, so one dead storage_url skips ahead but an all-broken pool (or a
  // dead network that navigator.onLine missed) can't spin forever.
  let errorStreak = 0;
  let onChangeCb = null;
  // Auto-advance state: at most one of these is active at a time. `queue` is
  // a fixed snapshot (list + position) for "play down the list from here";
  // `randomFilter` re-picks a new random clip matching the filter every time
  // one ends, looping until stopped. Starting either cancels the other.
  let queue = null;
  let randomFilter = null;
  let randomEventContext = null;
  let repeatClip = null;

  // 1-day cooldown, set explicitly via toggleDislikeCooldown -- see
  // docs/superpowers/specs/2026-08-17-smarter-shuffle-design.md.
  const DISLIKE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

  function isOnCooldown(clip) {
    return !!(clip && clip.disliked_until && clip.disliked_until > Date.now());
  }

  function toggleDislikeCooldown(clipId) {
    const clip = listClips().find(function (c) { return c.id === clipId; });
    if (!clip) return;
    updateClip(clipId, { disliked_until: isOnCooldown(clip) ? null : Date.now() + DISLIKE_COOLDOWN_MS });
  }

  // Ephemeral, never synced -- reset by every mode-starter (playClip,
  // playRepeat, playFromList, playRandomLoop, playFavoritesWeightedLoop)
  // and by stopPlayback, same trigger points as errorStreak. Scoped to "the
  // current playback session," not to any one filter -- without the reset,
  // clips played via one pool (e.g. a broad moment loop) would suppress
  // themselves from an unrelated pool's picks too (code review, 2026-08-17).
  let recentlyPlayed = [];
  const RECENT_WINDOW = 5;

  // Narrows `pool` by cooldown + recency, each with a fallback to
  // guarantee a non-empty result whenever `pool` itself is non-empty -- so
  // a 2-clip mentality where both are cooling down still plays something,
  // and a pool of exactly the 5 most-recent clips still plays something.
  function filterEligiblePool(pool) {
    const notOnCooldown = pool.filter(function (c) { return !isOnCooldown(c); });
    const base = notOnCooldown.length ? notOnCooldown : pool;
    const notRecent = base.filter(function (c) { return recentlyPlayed.indexOf(c.id) === -1; });
    return notRecent.length ? notRecent : base;
  }

  function notifyChange() { if (onChangeCb) onChangeCb(); }

  // Subscribe to play/pause/end state changes so the UI can re-render the
  // right row's play/pause icon without polling.
  function onPlaybackChange(cb) { onChangeCb = cb; }

  function isPlaying(clipId) {
    return currentClipId === clipId && !!currentAudio && !currentAudio.paused;
  }

  // The clip currently loaded (playing OR paused), null once it ends or
  // playback is stopped -- what the now-playing bar renders from. A fresh
  // lookup rather than a held reference, same reasoning as onplay's
  // play_count fix: a held clip object goes stale (repeat mode reuses one
  // object forever) and self-heals metadata edited mid-playback for free.
  function getCurrentClip() {
    return currentClipId ? listClips().find(function (c) { return c.id === currentClipId; }) || null : null;
  }

  // Unlike isPlaying(), true whether the clip is playing OR paused -- used to
  // tell "resume/pause this row" apart from "start a fresh queue from here".
  function isCurrent(clipId) { return currentClipId === clipId && !!currentAudio; }

  function isPlayingRandom() { return !!randomFilter; }

  // Distinguishes "random-looping this moment" (home-screen PRE/MID-SET/POST
  // buttons) from "a pillar's own PLAY RANDOM" -- both share randomFilter,
  // but a moment-mode call never sets pillar and a pillar's own random loop
  // never sets moment. See docs/superpowers/specs/2026-07-26-moment-modes-design.md.
  function isPlayingMoment(moment) {
    return !!randomFilter && randomFilter.moment === moment && !randomFilter.pillar;
  }

  // Exact-match check for a specific PLAY RANDOM button (a pillar's own, or
  // a mentality-scoped one within it) -- distinct from isPlayingRandom(),
  // which is just !!randomFilter and can't tell "this exact filter" from
  // "any random loop at all" (e.g. a moment-mode loop, or a more/less
  // specific filter within the same pillar).
  function isPlayingRandomFilter(filter) {
    if (!randomFilter) return false;
    filter = filter || {};
    return randomFilter.pillar === filter.pillar && randomFilter.mentality === filter.mentality &&
      randomFilter.moment === filter.moment && randomFilter.stateMode === filter.stateMode;
  }

  // Favorite-weighted pick: favorited clips are ~4x as likely to be
  // picked as non-favorited ones in the same filtered pool, but
  // non-favorited clips can still come up -- not an exclusive filter,
  // a weighting. Same plain filter shape as pickRandom (clipFilterPredicate).
  function pickFavoriteWeighted(filter) {
    filter = filter || {};
    const pool = listActiveClips().filter(clipFilterPredicate(filter));
    if (pool.length === 0) return null;
    const eligible = filterEligiblePool(pool);
    const weighted = [];
    eligible.forEach(function (c) {
      const weight = c.favorite ? 4 : 1;
      for (let i = 0; i < weight; i++) weighted.push(c);
    });
    return weighted[Math.floor(Math.random() * weighted.length)];
  }

  // Mirrors playRandomLoop/randomFilter exactly, but as its own mode so
  // the existing pure-random PLAY RANDOM is never touched by favoriting
  // clips.
  let favoritesFilter = null;

  function playFavoritesWeightedLoop(filter) {
    queue = null;
    repeatClip = null;
    randomFilter = null;
    errorStreak = 0;
    recentlyPlayed = [];
    const clip = pickFavoriteWeighted(filter);
    if (!clip) { favoritesFilter = null; return null; }
    favoritesFilter = filter || {};
    return playSingle(clip);
  }

  function isPlayingFavoritesWeighted(filter) {
    if (!favoritesFilter) return false;
    filter = filter || {};
    return favoritesFilter.pillar === filter.pillar && favoritesFilter.mentality === filter.mentality && favoritesFilter.moment === filter.moment;
  }

  function isPlayingRepeat(clipId) { return !!repeatClip && repeatClip.id === clipId; }

  // Pure decision functions for lock-screen (Media Session) skip buttons.
  // Take the three play-mode states as explicit args rather than reading
  // module closure vars directly, so they're unit-testable the same way
  // pickRandom() is -- see docs/superpowers/specs/2026-07-26-gym-proof-playback-design.md.
  function mediaSessionNext(queueState, randomFilterState, repeatClipState, favoritesFilterState) {
    if (repeatClipState) return { type: 'restart' };
    if (queueState) {
      const idx = queueState.index + 1;
      if (idx < queueState.clips.length) return { type: 'clip', clip: queueState.clips[idx], index: idx };
      return { type: 'none' };
    }
    if (randomFilterState) {
      const next = pickRandom(randomFilterState);
      return next ? { type: 'clip', clip: next, index: null } : { type: 'none' };
    }
    if (favoritesFilterState) {
      const next = pickFavoriteWeighted(favoritesFilterState);
      return next ? { type: 'clip', clip: next, index: null } : { type: 'none' };
    }
    return { type: 'none' };
  }

  function mediaSessionPrevious(queueState, randomFilterState, repeatClipState, currentTimeSeconds, favoritesFilterState) {
    if (repeatClipState) return { type: 'restart' };
    if (randomFilterState || favoritesFilterState) return { type: 'none' };
    if (queueState) {
      if (currentTimeSeconds > 3) return { type: 'restart' };
      const idx = queueState.index - 1;
      if (idx >= 0) return { type: 'clip', clip: queueState.clips[idx], index: idx };
      return { type: 'restart' };
    }
    return { type: 'none' };
  }

  // App-supplied hook for resolving a clip's lock-screen artwork URL --
  // registered by the consuming page (index.html calls
  // HypeAudio.setArtworkResolver(mentalityArt)). Optional; without it,
  // metadata still shows a title, just no artwork image.
  let artworkResolver = null;
  function setArtworkResolver(fn) { artworkResolver = fn; }

  function updateMediaSessionMetadata(clip) {
    if (typeof navigator === 'undefined' || !navigator.mediaSession || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: clip.title,
      artwork: artworkResolver ? [{ src: artworkResolver(clip), sizes: '512x512', type: 'image/png' }] : [],
    });
  }

  function applyMediaSessionResult(result) {
    if (result.type === 'clip') {
      if (result.index !== null && queue) queue.index = result.index;
      playSingle(result.clip);
    } else if (result.type === 'restart' && currentAudio) {
      restartCurrent();
      currentAudio.play().catch(function () {});
    }
  }

  // Back to the start of what is HEARD: the trim start for a trimmed clip, 0 otherwise.
  function restartCurrent() {
    if (!currentAudio) return;
    currentAudio.currentTime = currentAudio._hypeTrim ? currentAudio._hypeTrim.start : 0;
  }

  // Seconds into the audible part (measured from the trim start), which is what the 'previous track' threshold means.
  function secondsIntoCurrent() {
    if (!currentAudio) return 0;
    const start = currentAudio._hypeTrim ? currentAudio._hypeTrim.start : 0;
    return Math.max(0, currentAudio.currentTime - start);
  }

  function setupMediaSessionHandlers() {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return;
    navigator.mediaSession.setActionHandler('play', function () {
      if (currentAudio) currentAudio.play().catch(function () {});
    });
    navigator.mediaSession.setActionHandler('pause', function () {
      if (currentAudio) currentAudio.pause();
    });
    navigator.mediaSession.setActionHandler('nexttrack', function () {
      applyMediaSessionResult(mediaSessionNext(queue, randomFilter, repeatClip, favoritesFilter));
    });
    navigator.mediaSession.setActionHandler('previoustrack', function () {
      applyMediaSessionResult(mediaSessionPrevious(queue, randomFilter, repeatClip, secondsIntoCurrent(), favoritesFilter));
    });
  }

  // Internal: plays exactly one clip and wires its natural end to advance()
  // -- the only thing that knows about queue/randomFilter. A user pause
  // never advances (onpause isn't wired to it), only a clip actually ending.
  function playSingle(clip, eventContext) {
    if (currentAudio) { try { currentAudio.pause(); } catch (e) {} }
    bedStop();
    const audio = new Audio(clip.storage_url);
    currentAudio = audio;
    currentClipId = clip.id;
    updateMediaSessionMetadata(clip);
    // play_count increments on the real onplay event, not right after calling
    // .play() -- that promise can reject (autoplay policy, offline, a bad
    // storage_url) with no audio ever actually starting, which used to still
    // count as a play every time (caught in Codex review, worse now that
    // auto-play fires this on every logged set instead of only a manual tap).
    // Once per Audio element: a resume after pause re-fires onplay but is
    // the same listen, not a new one.
    let counted = false;
    audio.onplay = function () {
      // A pause() called before .play()'s promise settles doesn't retract
      // the already-queued 'play' event (a real, documented browser
      // behavior, not a hypothetical) -- without this guard, rapidly
      // skipping past a clip before it audibly starts still recorded a
      // phantom play_count for it once its delayed onplay fired.
      if (audio !== currentAudio) return;
      errorStreak = 0;
      if (!counted) {
        counted = true;
        // Fresh read, not clip.play_count -- `clip` can be a stale snapshot
        // (repeat mode reuses one object forever, so counts never accumulated).
        const fresh = listClips().find(function (c) { return c.id === clip.id; });
        // Playback counts merge independently of the metadata revision.
        updateClip(clip.id, { play_count: ((fresh && fresh.play_count) || 0) + 1 }, false);
        logHypeEvent('play', clip, eventContext);
        recentlyPlayed.push(clip.id);
        if (recentlyPlayed.length > RECENT_WINDOW) recentlyPlayed.shift();
      }
      notifyChange();
    };
    audio.onpause = notifyChange;
    // The natural end and a trim end share one finish, so a late timeupdate or 'ended' can never advance twice.
    let finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      if (audio !== currentAudio) return; // stale handler after a newer play started
      bedQuoteEnded();
      currentClipId = null;
      advance();
    }
    audio.onended = finish;
    watchTrim(audio, clip, finish);
    audio.onerror = function () {
      if (audio !== currentAudio) return;
      bedStop();
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        alert('This clip isn\'t downloaded yet -- needs a connection to play for the first time.');
        // Stop cleanly rather than leave a "paused" now-playing bar whose
        // resume button would just re-poke a terminally-errored Audio.
        stopPlayback();
        return;
      }
      // A broken storage_url used to kill the loop silently (onended never
      // fires, nothing advances). Skip ahead instead, with the streak guard
      // above stopping a pool where everything is broken.
      errorStreak += 1;
      currentClipId = null;
      if (errorStreak >= 5) { stopPlayback(); return; }
      advance();
    };
    // A rejected quote play() (blocked, offline, bad url) must not leave its bed playing alone.
    audio.play().catch(function () { if (audio === currentAudio) bedStop(); });
    bedAttach(audio, clip);
    notifyChange();
    return audio;
  }

  // ---- Quote over a background bed (docs/superpowers/specs/2026-10-09-quote-over-bed-design.md) ----
  // A quote is a motivational_speech clip; a bed is a music / instrumental / noise clip. The mixer lives in quote-bed.js (optional: when
  // it is not loaded every quote simply plays alone, as before).
  const BED_ROLES = ['music', 'instrumental', 'noise'];
  const QUOTE_BED_KEY = 'hype_quote_bed';
  function isBedClip(c) { return !!c && typeof c === 'object' && !c.deleted && BED_ROLES.indexOf(c.delivery_role) !== -1; }
  function isQuoteClip(c) { return !!c && typeof c === 'object' && c.delivery_role === 'motivational_speech'; }
  function getQuoteBed() { try { return localStorage.getItem(QUOTE_BED_KEY) !== '0'; } catch (e) { return true; } }
  function setQuoteBed(on) {
    try { localStorage.setItem(QUOTE_BED_KEY, on ? '1' : '0'); } catch (e) {}
    if (!on) bedStop(); // turning it off also quiets a bed that is playing right now
  }
  function quoteBedMixer() {
    if (typeof window !== 'undefined' && window.QuoteBed) return window.QuoteBed;
    if (typeof globalThis !== 'undefined' && globalThis.QuoteBed) return globalThis.QuoteBed;
    return null;
  }
  // The pinned bed (revalidated NOW: bed_id is synced, advisory data), else a random bed of the same pillar and mentality, else the
  // same pillar, else none.
  function pickBedFor(quote) {
    if (!isQuoteClip(quote)) return null;
    const beds = listActiveClips().filter(isBedClip);
    if (!beds.length) return null;
    if (typeof quote.bed_id === 'string') {
      const pinned = beds.filter(function (b) { return b.id === quote.bed_id; })[0];
      if (pinned) return pinned;
    }
    function pickFrom(list) { return list.length ? list[Math.floor(Math.random() * list.length)] : null; }
    return pickFrom(beds.filter(function (b) { return b.pillar === quote.pillar && b.mentality === quote.mentality; })) ||
      pickFrom(beds.filter(function (b) { return b.pillar === quote.pillar; }));
  }
  // Pins (or, with a falsy bedId, clears) a bed on a quote as one write. A bedId that is not an active bed is not stored.
  function setClipBed(id, bedId) {
    const clips = listClips();
    const idx = clips.findIndex(function (c) { return c.id === id; });
    if (idx === -1) return;
    const next = Object.assign({}, clips[idx]);
    delete next.bed_id;
    if (typeof bedId === 'string' && listActiveClips().some(function (c) { return c.id === bedId && isBedClip(c); })) next.bed_id = bedId;
    next.updated_at = Date.now();
    clips[idx] = next;
    saveClips(clips);
  }
  function bedStop() { try { const m = quoteBedMixer(); if (m) m.stop(); } catch (e) {} }
  function bedQuoteEnded() { try { const m = quoteBedMixer(); if (m) m.quoteEnded(); } catch (e) {} }
  function bedAttach(audio, clip) {
    try {
      const m = quoteBedMixer();
      if (!m || !isQuoteClip(clip) || !getQuoteBed()) return;
      const bed = pickBedFor(clip);
      if (bed) m.attach(audio, bed.storage_url);
    } catch (e) {}
  }

  function advance() {
    if (repeatClip) { playSingle(repeatClip); return; }
    if (queue) {
      queue.index += 1;
      if (queue.index < queue.clips.length) { playSingle(queue.clips[queue.index]); return; }
      queue = null;
    } else if (randomFilter) {
      const next = pickRandom(randomFilter);
      if (next) { playSingle(next, randomEventContext); return; }
      randomFilter = null;
    } else if (favoritesFilter) {
      const next = pickFavoriteWeighted(favoritesFilter);
      if (next) { playSingle(next); return; }
      favoritesFilter = null;
    }
    notifyChange();
  }

  // Every mode-starter resets errorStreak and recentlyPlayed: both guards
  // are per playback session -- a streak or recency window left over from
  // an earlier session would otherwise leak into a brand-new one (an
  // earlier-session streak could false-stop it on the first error; an
  // earlier-session recentlyPlayed could suppress clips in a pool that
  // never actually played anything yet).
  function playClip(clip, eventContext) {
    queue = null;
    randomFilter = null;
    randomEventContext = null;
    randomEventContext = null;
    repeatClip = null;
    favoritesFilter = null;
    errorStreak = 0;
    recentlyPlayed = [];
    return playSingle(clip, eventContext);
  }

  // Repeats one clip over and over until stopPlayback() or a different
  // clip/mode is chosen.
  function playRepeat(clip) {
    queue = null;
    randomFilter = null;
    randomEventContext = null;
    repeatClip = clip;
    favoritesFilter = null;
    errorStreak = 0;
    recentlyPlayed = [];
    return playSingle(clip);
  }

  // Plays clipId and continues sequentially through the rest of `clips`
  // (the exact array passed in, e.g. the currently-rendered/filtered list)
  // until it reaches the end or gets interrupted.
  function playFromList(clips, clipId) {
    const idx = clips.findIndex(function (c) { return c.id === clipId; });
    if (idx === -1) return null;
    randomFilter = null;
    randomEventContext = null;
    repeatClip = null;
    favoritesFilter = null;
    errorStreak = 0;
    recentlyPlayed = [];
    queue = { clips: clips, index: idx };
    return playSingle(clips[idx]);
  }

  // Starts (or restarts) an endless random loop within `filter` -- a new
  // random pick plays every time the previous one ends, until stopPlayback()
  // or a different clip is explicitly chosen.
  function playRandomLoop(filter, eventContext) {
    queue = null;
    repeatClip = null;
    favoritesFilter = null;
    randomEventContext = eventContext || null;
    errorStreak = 0;
    recentlyPlayed = [];
    const clip = pickRandom(filter);
    if (!clip) { randomFilter = null; return null; }
    randomFilter = filter || {};
    return playSingle(clip, randomEventContext);
  }

  function stopPlayback() {
    queue = null;
    randomFilter = null;
    randomEventContext = null;
    repeatClip = null;
    favoritesFilter = null;
    if (currentAudio) { try { currentAudio.pause(); } catch (e) {} }
    bedStop();
    currentAudio = null;
    currentClipId = null;
    errorStreak = 0;
    recentlyPlayed = [];
    notifyChange();
  }

  // Play/pause toggle for a specific clip row: resumes in place if it's the
  // currently-loaded clip, starts fresh (stopping whatever else is playing,
  // no queue/loop) otherwise.
  function togglePlay(clip) {
    if (currentClipId === clip.id && currentAudio) {
      if (currentAudio.paused) { currentAudio.play().catch(function () {}); }
      else { currentAudio.pause(); }
      return currentAudio;
    }
    return playClip(clip);
  }

  // One-time-in-effect migration: normalizes any legacy mixed-case mentality
  // (from before uploads started lowercasing it) to lowercase. Without this,
  // e.g. "Goggins" and "goggins" clips form two separate subcat tiles
  // (renderSubcats groups by exact-match c.mentality) and the mixed-case one
  // silently falls through to default clip-art (also an exact-match lookup
  // against an all-lowercase manifest). Idempotent.
  function migrateMentalityCasing() {
    const clips = listClips();
    let changed = false;
    clips.forEach(function (c) {
      if (typeof c.mentality === 'string') {
        const normalized = c.mentality.trim().toLowerCase();
        if (normalized !== c.mentality) { c.mentality = normalized; changed = true; }
      }
    });
    if (changed) saveClips(clips);
  }

  // One-time-in-effect migration: clips tagged pillar:'iron' whose mentality
  // names Goggins move to their own 'mindset' pillar (Carl's 2026-07-20 call
  // to split Goggins out of Iron into its own section). Idempotent — safe to
  // call on every load, a no-op once a clip has already moved.
  function migrateGogginsToMindset() {
    const clips = listClips();
    let changed = false;
    clips.forEach(function (c) {
      if (c.pillar === 'iron' && typeof c.mentality === 'string' && c.mentality.toLowerCase().indexOf('goggins') !== -1) {
        c.pillar = 'mindset';
        changed = true;
      }
    });
    if (changed) saveClips(clips);
  }

  // Same pattern: clips tagged pillar:'iron' whose mentality names Carl
  // himself move to their own 'carl' pillar (2026-07-20, Carl's call to give
  // his own rants a dedicated section distinct from Dorian/hardcore Iron
  // content). Idempotent.
  function migrateCarlToOwnPillar() {
    const clips = listClips();
    let changed = false;
    clips.forEach(function (c) {
      if (c.pillar === 'iron' && typeof c.mentality === 'string' && c.mentality.toLowerCase().indexOf('carl') !== -1) {
        c.pillar = 'carl';
        changed = true;
      }
    });
    if (changed) saveClips(clips);
  }

  // Anonymous client-side Storage inserts are blocked by RLS (found live
  // 2026-08-17 -- both upload forms and record-your-own's Save always
  // returned null, silently). Uploads now route through /api/upload-clip,
  // a server endpoint gated by a shared passphrase (this app has exactly
  // one user and no login system -- see that file's own comment for why a
  // full Supabase Auth flow would be overkill here).
  // Eligible for the Content Ideas review queue -- see
  // docs/superpowers/specs/2026-08-17-rant-engine-design.md.
  function hasPendingContentIdea(clip) {
    return !!clip && clip.pillar === 'carl' &&
      transcriptOf(clip).trim().length > 0 &&
      clip.content_idea_sent !== true;
  }

  // Rant-capture flow: the record form lets `mentality` be saved blank, and
  // a local script (transcribe-carl-rants.py) fills in `suggested_mentality`
  // from the transcript afterward -- a suggestion only, never written to the
  // real `mentality` field itself. This predicate is what surfaces that
  // suggestion for review; confirmMentality below is the only thing that
  // ever turns a suggestion into a real, hand-confirmed mentality.
  function hasPendingMentalityReview(clip) {
    return !!clip && clip.pillar === 'carl' &&
      (typeof clip.mentality !== 'string' || clip.mentality.trim().length === 0) &&
      typeof clip.suggested_mentality === 'string' && clip.suggested_mentality.trim().length > 0;
  }

  // The only path from a suggestion to a real mentality -- always an
  // explicit call with Carl's chosen value (accepting the suggestion as-is
  // or editing it first), never automatic. Same trim+lowercase normalization
  // the record form's Save handler already applies to a hand-typed mentality.
  function confirmMentality(clipId, mentality) {
    const normalized = (mentality || '').trim().toLowerCase();
    if (!normalized) return false;
    updateClip(clipId, { mentality: normalized, suggested_mentality: null });
    return true;
  }

  // ---- Item 13: workout-state queue explainer ----------------------------

  // Read-only snapshot of which mode is currently driving advance() -- the
  // same four mutually-exclusive vars playSingle/advance already track,
  // exposed so the UI can label "why this clip" without duplicating that
  // state itself. See docs/superpowers/specs/2026-08-20-queue-explainer-recap-design.md.
  function getPlaybackContext() {
    return {
      repeat: !!repeatClip,
      queue: !!queue,
      stateMode: (randomFilter && randomFilter.stateMode) || null,
      moment: (randomFilter && !randomFilter.stateMode && randomFilter.moment) || null,
      pillar: (randomFilter && !randomFilter.stateMode && !randomFilter.moment && randomFilter.pillar) || null,
      mentality: (randomFilter && randomFilter.mentality) || null,
      favorites: !!favoritesFilter,
      favoritesPillar: (favoritesFilter && (favoritesFilter.mentality || favoritesFilter.pillar)) || null,
    };
  }

  function modeLabel(key) {
    return String(key).split('_').map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join(' ');
  }

  // Deterministic, one-line "why this clip" explanation for whatever mode is
  // active -- pure function over explicit args (not module closure state)
  // for the same testability reason mediaSessionNext/Previous already use
  // that pattern. Branch order mirrors advance()'s own precedence
  // (repeat > queue > randomFilter > favoritesFilter) so the explanation
  // never contradicts which pool actually produced the clip.
  function explainQueuePick(clip, context) {
    if (!clip) return null;
    context = context || {};
    var favoriteNote = clip.favorite ? ' (favorited)' : '';
    if (context.repeat) return 'Repeating this clip on loop.';
    if (context.queue) return 'Next in your queue' + favoriteNote + '.';
    if (context.stateMode) return 'Matches your "' + modeLabel(context.stateMode) + '" state' + favoriteNote + '.';
    if (context.moment) return 'Matches your "' + modeLabel(context.moment) + '" moment' + favoriteNote + '.';
    if (context.favorites) return 'Favorites-weighted pick' + (context.favoritesPillar ? ' from ' + context.favoritesPillar : '') + '.';
    if (context.mentality || context.pillar) return 'Random pick from ' + (context.mentality || context.pillar) + favoriteNote + '.';
    return 'You picked this clip directly' + favoriteNote + '.';
  }

  // Local-only quick feedback: 'up' toggles the same favorite field
  // pickFavoriteWeighted already reads; 'down' toggles the same 24h dislike
  // cooldown pickRandom/pickFavoriteWeighted already check via isOnCooldown.
  // Both signals stay on-device (synced only through this app's own existing
  // Supabase app_state row -- never a new or external service) and both are
  // reversible by calling again with the same clip/direction. Wrapped so a
  // storage failure here can never throw back into whatever click handler
  // (or future auto-advance path) is driving playback.
  function submitQueueFeedback(clipId, direction) {
    try {
      var clip = listClips().find(function (c) { return c.id === clipId; });
      if (!clip) return false;
      if (direction === 'up') {
        updateClip(clipId, { favorite: !clip.favorite });
        logHypeEvent('feedback_up', clip);
      } else if (direction === 'down') {
        toggleDislikeCooldown(clipId);
        logHypeEvent('feedback_down', clip);
      } else {
        return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  // ---- Item 14 support: local event log for the weekly recap -------------
  // A separate localStorage key (not the clips array) -- these are
  // append-only history entries, not clip metadata, and pruning/merging them
  // the way deleteClip's tombstones work would be the wrong model.

  var EVENTS_LS_KEY = 'hype_audio_events';
  // Pruned by age, not count -- a play log genuinely grows forever (unlike
  // the clip tombstones above, which are fine never-pruned at solo-user
  // clip-count scale). 90 days comfortably covers the 7-day recap window
  // with room to extend it later without a schema change.
  var EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
  // ponytail: hard cap as a backstop, not the primary pruning strategy --
  // age-based pruning above already keeps this small for solo-user
  // play/feedback logging. 2000 is generous headroom (~20+ events/day for
  // 90 days) that only bites if something is logging way more than expected.
  var EVENT_MAX_COUNT = 2000;

  // The workout cue Row plays from its Play cue button: the newest 'pin' event in the shared play log (clipId null = unpinned).
  // Append-only on purpose. A flag on the clip would bump its updated_at, and whole-clip last-write-wins would then let a stale
  // device erase a clip edit, or a play_count write undo the pin (Codex review 2026-11-09). The current pin survives pruning.
  function pinnedCue() {
    var best = newestPin(listHypeEvents());
    if (!best || !best.clipId) return null;
    return listActiveClips().find(function (c) { return c.id === best.clipId; }) || null;
  }
  // Pins this clip, or unpins when it is already the pinned one.
  function pinCue(id) {
    appendHypeEvent(function (now, all) {
      var previous = newestPin(all);
      var cid = previous && previous.clipId === id ? null : id;
      // A synced pin from a faster clock must not block a new choice on this device.
      var at = previous ? Math.max(now, previous.at + 1) : now;
      return { id: 'pin|' + (cid || 'none') + '|' + at, type: 'pin', clipId: cid, at: at };
    });
  }

  // The clip most recently played that still exists: what Home's "Continue last cue" starts. Null with no plays.
  function lastCue() {
    var byId = {};
    listActiveClips().forEach(function (c) { byId[c.id] = c; });
    var plays = listHypeEvents().filter(function (e) { return e && e.type === 'play' && byId[e.clipId]; });
    if (!plays.length) return null;
    plays.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    return byId[plays[0].clipId];
  }

  function listHypeEvents() { return readList(EVENTS_LS_KEY); }

  // The one write path for the event log: prune by age (dropping corrupt or
  // future-dated entries, whose age-diff would otherwise pass), append,
  // enforce the hard cap, persist. `build(now, all)` returns the entry so both
  // loggers below share the exact same pruning rules instead of two copies
  // that could drift. Swallows storage errors -- a logging failure must
  // never throw back into the playback/click path that triggered it.
  // The newest pin event: by `at`, ties broken by id, so every replica resolves the same pin whatever order its log is in
  // (Codex review 2026-11-09). Shared rule with the other app's copy of this player.
  function newestPin(events) {
    var best = null;
    events.forEach(function (e) {
      if (e && e.type === 'pin' && typeof e.at === 'number'
        && (!best || e.at > best.at || (e.at === best.at && String(e.id) > String(best.id)))) best = e;
    });
    return best;
  }
  // The play-log prune (age, future-dated, count cap) never drops the current pin: dropping it locally and getting it back from a
  // remote copy made the pin vanish and return (Codex review 2026-11-09).
  function keepPin(pruned, all) {
    var pin = newestPin(all);
    return pin && pruned.indexOf(pin) === -1 ? [pin].concat(pruned) : pruned;
  }

  function appendHypeEvent(build) {
    try {
      if (unreadableList(EVENTS_LS_KEY)) return; // keep an unreadable log rather than replace it with one entry (see readList)
      var now = Date.now();
      var all = listHypeEvents();
      var events = all.filter(function (e) {
        return e && typeof e.at === 'number' && e.at <= now && (now - e.at) <= EVENT_RETENTION_MS;
      });
      var event = build(now, all);
      event.at = event.at ?? now;
      event.updated_at = event.at;
      events.push(event);
      if (events.length > EVENT_MAX_COUNT) {
        events = events.slice(events.length - EVENT_MAX_COUNT);
      }
      events = keepPin(events, all);
      localStorage.setItem(EVENTS_LS_KEY, JSON.stringify(events));
    } catch (e) {}
  }

  // clipId+type+timestamp as the id (not a random uuid) -- gives mergeArrays
  // in sync.js a stable dedup key so the same real-world event logged on two
  // devices before they've synced doesn't get double-counted once it does.
  function logHypeEvent(type, clip, extra) {
    extra = extra || {};
    appendHypeEvent(function (now) {
      return {
        id: clip.id + '|' + type + '|' + now,
        type: type,
        clipId: clip.id,
        pillar: clip.pillar || null,
        mentality: clip.mentality || null,
        useCase: extra.useCase || null,
        deliveryRole: extra.deliveryRole || null,
        sessionId: extra.sessionId || null,
      };
    });
  }

  // No clip is associated with a focus-session outcome (especially Silence
  // mode, or a Skip with nothing played) -- logged directly rather than
  // forcing a fake clip through logHypeEvent's clip-shaped signature.
  function logFocusSessionOutcome(data) {
    appendHypeEvent(function (now) {
      return {
        id: 'focus_session_outcome|' + data.sessionId + '|' + now,
        type: 'focus_session_outcome',
        sessionId: data.sessionId,
        durationMinutes: data.durationMinutes,
        sound: data.sound,
        outcome: data.outcome,
      };
    });
  }

  var UPLOAD_SECRET_KEY = 'hype_audio_upload_secret';

  function getUploadSecret() {
    var stored = null;
    try { stored = localStorage.getItem(UPLOAD_SECRET_KEY); } catch (e) {}
    if (stored) return stored;
    var entered = window.prompt('Upload passphrase:');
    if (!entered) return null;
    try { localStorage.setItem(UPLOAD_SECRET_KEY, entered); } catch (e) {}
    return entered;
  }

  function clearUploadSecret() {
    try { localStorage.removeItem(UPLOAD_SECRET_KEY); } catch (e) {}
  }

  // Sanity ceiling only -- the file no longer passes through the Vercel
  // function (whose 4.5MB body limit is what silently broke every upload
  // over ~3.3MB under the old base64 flow), so this just catches "picked a
  // video by accident", not a transport constraint.
  var MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

  // A failed upload reaches Sentry; the user's own mistakes (no passphrase, empty or huge file) do not.
  function reportUpload(message) {
    try { if (window.HypeSentry) window.HypeSentry.report(message, 'upload'); } catch (e) {}
    return { url: null, error: message };
  }

  // Returns { url, error }. Two steps: /api/upload-clip validates the
  // passphrase and returns a one-time signed Storage upload URL, then the
  // raw file PUTs directly to Storage -- no base64, no Vercel body limit.
  async function uploadClipFile(file, metadata) {
    var secret = getUploadSecret();
    if (!secret) return { url: null, error: 'Upload cancelled — no passphrase entered.' };
    // Neither the signed-URL flow nor the Storage bucket's file_size_limit
    // enforce a lower bound (that constraint is a maximum only) -- an empty
    // file would otherwise sail through and persist as a clip with a
    // permanently-broken 0-byte storage_url.
    if (file.size === 0) return { url: null, error: 'That file is empty.' };
    if (file.size > MAX_UPLOAD_BYTES) return { url: null, error: 'File too big — max 25MB for an audio clip.' };

    var body;
    try {
      body = await uploadAction(secret, {
        filename: file.name, contentType: file.type || 'audio/webm', metadata: metadata,
      });
    } catch (e) {
      return reportUpload(e.name === 'AbortError' ? 'Upload authorization timed out. Retry with this form.' : uploadErrorText(e, 'Upload authorization failed. Retry when connected.'));
    }

    var putRes;
    var transfer = new AbortController();
    var transferTimer = setTimeout(function () { transfer.abort(); }, 120000);
    try {
      putRes = await fetch(body.uploadUrl, {
        method: 'PUT', signal: transfer.signal,
        headers: { 'Content-Type': file.type || 'audio/webm' },
        body: file,
      });
    } catch (e) {
      if (!metadata) return reportUpload('Network error during upload.');
    } finally { clearTimeout(transferTimer); }
    // A lost PUT response may still have stored the audio. Ask the server to
    // confirm that object and its library entry before reporting success.
    if (metadata) {
      try {
        var completion = await uploadAction(secret, { action: 'complete', uploadId: metadata.id });
        if (completion.confirmed === true && completion.clip && completion.clip.id === metadata.id
          && completion.clip.storage_url === body.publicUrl) {
          rememberConfirmedClip(completion.clip);
          return { url: body.publicUrl, clip: completion.clip, error: null };
        }
      } catch (e) {}
      // Confirmation is checked first: a retry of an already stored object also gets a rejected PUT.
      return reportUpload(putRes && !putRes.ok
        ? 'Storage upload failed (' + putRes.status + '). Keep this form open and retry.'
        : 'Audio is awaiting confirmation. Keep this form open and retry, or use Retry unfinished uploads.');
    }
    if (!putRes.ok) return reportUpload('Storage upload failed (' + putRes.status + ').');
    return { url: body.publicUrl, error: null };
  }

  async function uploadAction(secret, data) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 20000);
    try {
      var res = await fetch('/api/upload-clip', {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-upload-secret': secret },
        body: JSON.stringify(data),
      });
      if (res.status === 401) clearUploadSecret();
      var body;
      try { body = await res.json(); } catch (e) { throw serverUploadError('Upload request failed (' + res.status + ').'); }
      if (!res.ok) throw serverUploadError(typeof body.error === 'string' ? body.error : ('Upload request failed (' + res.status + ').'));
      return body;
    } finally { clearTimeout(timer); }
  }

  // An error built from the server's own answer. A fetch that never got one (offline, timed out) has no such mark.
  function serverUploadError(message) {
    var e = new Error(message);
    e.server = true;
    return e;
  }

  // What to show for a failed upload call: the server's words when it answered, otherwise the fallback, never the browser's raw "Failed to fetch".
  function uploadErrorText(e, fallback) {
    return (e && e.server && e.message) || fallback;
  }

  function rememberConfirmedClip(clip) {
    // Never overwrite a local edit or tombstone while recovering an old upload.
    if (!listClips().some(function (item) { return item.id === clip.id; })) addClip(clip);
  }

  // Gives up on unfinished uploads whose audio never arrived; the server saves any that did arrive.
  async function discardUploads() {
    var secret = getUploadSecret();
    if (!secret) return { clips: [], abandoned: 0, pending: 0, needsSecret: true }; // nothing was checked: the page keeps Retry on screen
    var result = await uploadAction(secret, { action: 'abandon' });
    (result.clips || []).forEach(rememberConfirmedClip);
    return result;
  }

  async function recoverUploads(ask) {
    var secret;
    try { secret = localStorage.getItem(UPLOAD_SECRET_KEY); } catch (e) {}
    if (!secret && ask) secret = getUploadSecret();
    if (!secret) return { clips: [], pending: 0, needsSecret: true };
    var result = await uploadAction(secret, { action: 'recover' });
    (result.clips || []).forEach(rememberConfirmedClip);
    return result;
  }

  // Returns { id, error }. Reuses the same stored passphrase uploadClipFile
  // already prompts for -- one secret, one trust boundary, no reason to
  // prompt twice in the same session.
  async function sendToContentIdea(clip, fields) {
    var secret = getUploadSecret();
    if (!secret) return { id: null, error: 'Cancelled — no passphrase entered.' };

    var controller = new AbortController();
    var timer;
    var deadline = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        controller.abort();
        reject(new Error('content handoff timeout'));
      }, 30000);
    });
    var unconfirmed = { id: null, error: 'Content idea not confirmed. Check Content before sending again.' };
    try {
      return await Promise.race([deadline, (async function () {
        var res = await fetch('/api/create-content-idea', {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-upload-secret': secret },
          body: JSON.stringify({
            title: fields.title,
            hook: fields.hook,
            pillar: fields.pillar,
            body: fields.body,
            sourceClipId: clip.id,
            sourceStorageUrl: clip.storage_url,
          }),
        });
        if (res.status === 401) clearUploadSecret();
        var responseBody = {};
        try { responseBody = await res.json(); } catch (e) {}
        if (!res.ok) {
          return { id: null, error: typeof responseBody?.error === 'string' ? responseBody.error : ('Failed (' + res.status + ').') };
        }
        return typeof responseBody?.id === 'string' && responseBody.id.trim()
          ? { id: responseBody.id, error: null } : unconfirmed;
      })()]);
    } catch (e) {
      return unconfirmed;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  if (typeof window !== 'undefined') {
    window.HypeAudio = {
      listClips: listClips,
      listActiveClips: listActiveClips,
      addClip: addClip,
      updateClip: updateClip,
      deleteClip: deleteClip,
      pickRandom: pickRandom,
      searchClips: searchClips,
      transcriptOf: transcriptOf,
      ensureSideTranscripts: ensureSideTranscripts,
      sideTranscriptsLoaded: sideTranscriptsLoaded,
      resolveDeepLink: resolveDeepLink,
      quotePreview: quotePreview,
      pickMidSetClip: pickMidSetClip,
      AUTO_PLAY_HYPE: AUTO_PLAY_HYPE,
      playMidSetHype: playMidSetHype,
      normalizeTrim: normalizeTrim,
      normalizeExerciseName: normalizeExerciseName,
      setClipCue: setClipCue,
      pickBedFor: pickBedFor,
      setClipBed: setClipBed,
      getQuoteBed: getQuoteBed,
      setQuoteBed: setQuoteBed,
      isBedClip: isBedClip,
      isQuoteClip: isQuoteClip,
      watchTrim: watchTrim,
      restartCurrent: restartCurrent,
      secondsIntoCurrent: secondsIntoCurrent,
      playPrRant: playPrRant,
      playStateMode: playStateMode,
      playClip: playClip,
      playFromList: playFromList,
      playRandomLoop: playRandomLoop,
      playRepeat: playRepeat,
      stopPlayback: stopPlayback,
      togglePlay: togglePlay,
      isPlaying: isPlaying,
      isCurrent: isCurrent,
      getCurrentClip: getCurrentClip,
      isPlayingRandom: isPlayingRandom,
      isPlayingMoment: isPlayingMoment,
      isPlayingRandomFilter: isPlayingRandomFilter,
      isPlayingRepeat: isPlayingRepeat,
      pickFavoriteWeighted: pickFavoriteWeighted,
      playFavoritesWeightedLoop: playFavoritesWeightedLoop,
      isPlayingFavoritesWeighted: isPlayingFavoritesWeighted,
      mediaSessionNext: mediaSessionNext,
      mediaSessionPrevious: mediaSessionPrevious,
      setArtworkResolver: setArtworkResolver,
      onPlaybackChange: onPlaybackChange,
      uploadClipFile: uploadClipFile,
      recoverUploads: recoverUploads,
      discardUploads: discardUploads,
      uploadErrorText: uploadErrorText,
      sendToContentIdea: sendToContentIdea,
      migrateMentalityCasing: migrateMentalityCasing,
      migrateGogginsToMindset: migrateGogginsToMindset,
      migrateCarlToOwnPillar: migrateCarlToOwnPillar,
      isOnCooldown: isOnCooldown,
      toggleDislikeCooldown: toggleDislikeCooldown,
      hasPendingContentIdea: hasPendingContentIdea,
      hasPendingMentalityReview: hasPendingMentalityReview,
      confirmMentality: confirmMentality,
      getPlaybackContext: getPlaybackContext,
      explainQueuePick: explainQueuePick,
      submitQueueFeedback: submitQueueFeedback,
      listHypeEvents: listHypeEvents,
      lastCue: lastCue,
      pinnedCue: pinnedCue,
      pinCue: pinCue,
      logHypeEvent: logHypeEvent,
      logFocusSessionOutcome: logFocusSessionOutcome,
    };
    setupMediaSessionHandlers();
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      listClips: listClips,
      listActiveClips: listActiveClips,
      addClip: addClip,
      updateClip: updateClip,
      deleteClip: deleteClip,
      pickRandom: pickRandom,
      searchClips: searchClips,
      transcriptOf: transcriptOf,
      ensureSideTranscripts: ensureSideTranscripts,
      sideTranscriptsLoaded: sideTranscriptsLoaded,
      resolveDeepLink: resolveDeepLink,
      quotePreview: quotePreview,
      pickMidSetClip: pickMidSetClip,
      AUTO_PLAY_HYPE: AUTO_PLAY_HYPE,
      playMidSetHype: playMidSetHype,
      normalizeTrim: normalizeTrim,
      normalizeExerciseName: normalizeExerciseName,
      setClipCue: setClipCue,
      pickBedFor: pickBedFor,
      setClipBed: setClipBed,
      getQuoteBed: getQuoteBed,
      setQuoteBed: setQuoteBed,
      isBedClip: isBedClip,
      isQuoteClip: isQuoteClip,
      watchTrim: watchTrim,
      restartCurrent: restartCurrent,
      secondsIntoCurrent: secondsIntoCurrent,
      playPrRant: playPrRant,
      playStateMode: playStateMode,
      mediaSessionNext: mediaSessionNext,
      mediaSessionPrevious: mediaSessionPrevious,
      getCurrentClip: getCurrentClip,
      playClip: playClip,
      playRepeat: playRepeat,
      playFromList: playFromList,
      playRandomLoop: playRandomLoop,
      stopPlayback: stopPlayback,
      isPlayingMoment: isPlayingMoment,
      isPlayingRandomFilter: isPlayingRandomFilter,
      pickFavoriteWeighted: pickFavoriteWeighted,
      playFavoritesWeightedLoop: playFavoritesWeightedLoop,
      isPlayingFavoritesWeighted: isPlayingFavoritesWeighted,
      migrateMentalityCasing: migrateMentalityCasing,
      migrateGogginsToMindset: migrateGogginsToMindset,
      migrateCarlToOwnPillar: migrateCarlToOwnPillar,
      isOnCooldown: isOnCooldown,
      toggleDislikeCooldown: toggleDislikeCooldown,
      hasPendingContentIdea: hasPendingContentIdea,
      hasPendingMentalityReview: hasPendingMentalityReview,
      confirmMentality: confirmMentality,
      uploadClipFile: uploadClipFile,
      recoverUploads: recoverUploads,
      discardUploads: discardUploads,
      uploadErrorText: uploadErrorText,
      getPlaybackContext: getPlaybackContext,
      explainQueuePick: explainQueuePick,
      submitQueueFeedback: submitQueueFeedback,
      listHypeEvents: listHypeEvents,
      lastCue: lastCue,
      pinnedCue: pinnedCue,
      pinCue: pinCue,
      logHypeEvent: logHypeEvent,
      logFocusSessionOutcome: logFocusSessionOutcome,
    };
  }
})();
