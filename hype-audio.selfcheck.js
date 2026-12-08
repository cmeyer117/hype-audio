// Run with: node hype-audio.selfcheck.js
'use strict';

const store = {};
global.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};

// Minimal Audio shim -- playRandomLoop/stopPlayback (needed to test
// isPlayingMoment's randomFilter state) go through playSingle(), which does
// `new Audio(clip.storage_url)`. Node has no Audio global.
global.Audio = function (src) {
  this.src = src;
  this.paused = true;
};
global.Audio.prototype.play = function () { this.paused = false; return Promise.resolve(); };
global.Audio.prototype.pause = function () { this.paused = true; };

const HypeAudio = require('./hype-audio.js');

function assertEqual(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { console.error(`FAIL: ${label}\n  expected: ${e}\n  actual:   ${a}`); process.exit(1); }
}

// addClip + listClips
HypeAudio.addClip({ id: '1', title: 'A', mentality: 'goggins', moment: 'pre_workout', play_count: 0 });
HypeAudio.addClip({ id: '2', title: 'B', mentality: 'dorian', moment: 'mid_set', play_count: 0 });
assertEqual(HypeAudio.listClips().length, 2, 'addClip adds to the list');

// updateClip
HypeAudio.updateClip('1', { play_count: 5 });
assertEqual(HypeAudio.listClips().find((c) => c.id === '1').play_count, 5, 'updateClip patches the right clip');

// pickRandom with mentality filter
assertEqual(HypeAudio.pickRandom({ mentality: 'dorian' }).id, '2', 'pickRandom respects a mentality filter');
assertEqual(HypeAudio.pickRandom({ mentality: 'nonexistent' }), null, 'pickRandom returns null when nothing matches');

// pickRandom with pillar filter — clips 1/2 have no pillar (unmigrated legacy shape)
HypeAudio.addClip({ id: '3', title: 'C', mentality: 'worship', pillar: 'faith', play_count: 0 });
assertEqual(HypeAudio.pickRandom({ pillar: 'iron' }), null, 'pickRandom with pillar:iron finds nothing among unmigrated/faith clips');
assertEqual(HypeAudio.pickRandom({ pillar: 'faith' }).id, '3', 'pickRandom respects a pillar filter');

// pickRandom with useCase/deliveryRole (item: Focus mode + cue sets)
HypeAudio.addClip({ id: 'focus1', title: 'Rain', mentality: 'focustest-ambient', pillar: 'iron', use_case: 'study_focus', delivery_role: 'noise', play_count: 0 });
HypeAudio.addClip({ id: 'focus2', title: 'Hype Speech', mentality: 'focustest-speech', pillar: 'mindset', use_case: 'study_focus', delivery_role: 'motivational_speech', play_count: 0 });
assertEqual(HypeAudio.pickRandom({ useCase: 'study_focus', deliveryRole: ['instrumental', 'noise', 'silence_baseline'] }).id, 'focus1', 'pickRandom(useCase+deliveryRole) excludes a study_focus clip whose delivery_role is not in the list');
assertEqual(HypeAudio.pickRandom({ useCase: 'nonexistent-use-case' }), null, 'pickRandom(useCase) returns null when nothing matches');
assertEqual(HypeAudio.pickRandom({ deliveryRole: ['instructional_cue'] }), null, 'pickRandom(deliveryRole) alone excludes clips with no matching delivery_role among focus1/focus2');

// pickRandom with mentality+deliveryRole (cue sets)
HypeAudio.addClip({ id: 'cue1', title: 'Brace cue', mentality: 'brace', pillar: 'carl', delivery_role: 'instructional_cue', play_count: 0 });
assertEqual(HypeAudio.pickRandom({ mentality: 'brace', deliveryRole: ['instructional_cue'] }).id, 'cue1', 'pickRandom(mentality+deliveryRole) finds the matching cue clip');
assertEqual(HypeAudio.pickRandom({ mentality: 'brace', deliveryRole: ['motivational_speech'] }), null, 'pickRandom(mentality+deliveryRole) excludes a mentality match with the wrong delivery_role');

// pickFavoriteWeighted shares the exact same filter shape -- it must honor
// useCase/deliveryRole too, not just pillar/mentality/moment.
assertEqual(HypeAudio.pickFavoriteWeighted({ mentality: 'brace', deliveryRole: ['motivational_speech'] }), null, 'pickFavoriteWeighted(mentality+deliveryRole) excludes a mentality match with the wrong delivery_role');
assertEqual(HypeAudio.pickFavoriteWeighted({ useCase: 'study_focus', deliveryRole: ['noise'] }).id, 'focus1', 'pickFavoriteWeighted(useCase+deliveryRole) narrows to the matching clip');
assertEqual(HypeAudio.pickFavoriteWeighted({ useCase: 'nonexistent-use-case' }), null, 'pickFavoriteWeighted(useCase) returns null when nothing matches');

// Beds (music/instrumental/noise/silence_baseline) never enter a hype loop when the filter names no deliveryRole.
const storeBeforeBeds = Object.assign({}, store);
['music', 'instrumental', 'noise', 'silence_baseline'].forEach((role) => {
  HypeAudio.addClip({ id: 'bed-' + role, title: 'Bed', mentality: 'bedtest', moment: 'pre_workout', pillar: 'iron', delivery_role: role, play_count: 0 });
  assertEqual(HypeAudio.pickRandom({ mentality: 'bedtest' }), null, 'pickRandom without deliveryRole skips a ' + role + ' bed');
  assertEqual(HypeAudio.pickFavoriteWeighted({ mentality: 'bedtest' }), null, 'pickFavoriteWeighted without deliveryRole skips a ' + role + ' bed');
  assertEqual(HypeAudio.pickRandom({ mentality: 'bedtest', deliveryRole: [role] }).id, 'bed-' + role, 'pickRandom naming deliveryRole ' + role + ' still finds the bed');
});
Object.keys(store).forEach((k) => { if (k in storeBeforeBeds) store[k] = storeBeforeBeds[k]; });

// deleteClip is a soft-delete (tombstone) — the whole reason is so a cloud-sync
// merge from another device/tab can't silently un-delete a clip (mergeArrays
// in sync.js can't tell "never synced" from "deleted" once an entry is just gone).
HypeAudio.deleteClip('3');
assertEqual(HypeAudio.listActiveClips().map((c) => c.id), ['1', '2', 'focus1', 'focus2', 'cue1'], 'deleted clip drops out of listActiveClips');
assertEqual(HypeAudio.listClips().map((c) => c.id), ['1', '2', '3', 'focus1', 'focus2', 'cue1'], 'deleted clip stays in listClips as a tombstone, not removed');
assertEqual(HypeAudio.listClips().find((c) => c.id === '3').deleted, true, 'tombstone is marked deleted:true');
assertEqual(Object.keys(HypeAudio.listClips().find((c) => c.id === '3')).sort(), ['deleted', 'deleted_at', 'id', 'updated_at'], 'a tombstone keeps only id + delete marks (keep in step with the hype_audio slimming in sync.js mergeArrays)');
assertEqual(HypeAudio.pickRandom({}).id === '3', false, 'pickRandom never returns a deleted clip');

// migrateGogginsToMindset — splits Goggins-mentality iron clips into their own pillar
HypeAudio.addClip({ id: '4', title: 'D', mentality: 'David Goggins', pillar: 'iron', play_count: 0 });
HypeAudio.addClip({ id: '5', title: 'E', mentality: 'dorian', pillar: 'iron', play_count: 0 });
HypeAudio.migrateGogginsToMindset();
assertEqual(HypeAudio.listClips().find((c) => c.id === '4').pillar, 'mindset', 'goggins-mentality iron clip migrates to mindset');
assertEqual(HypeAudio.listClips().find((c) => c.id === '5').pillar, 'iron', 'non-goggins iron clip stays iron');
HypeAudio.migrateGogginsToMindset();
assertEqual(HypeAudio.listClips().find((c) => c.id === '4').pillar, 'mindset', 'migration is idempotent');

// pickRandom accepts an array of pillars (Row's widget pulls iron+mindset together)
const multiPick = HypeAudio.pickRandom({ pillar: ['iron', 'mindset'] });
assertEqual(['4', '5', 'focus1', 'focus2'].indexOf(multiPick.id) !== -1, true, 'pickRandom with a pillar array matches any listed pillar');
assertEqual(HypeAudio.pickRandom({ pillar: ['dorian-nonexistent'] }), null, 'pickRandom with a pillar array excludes non-matching pillars');

// migrateCarlToOwnPillar — splits Carl's-own-voice iron clips into their own pillar
HypeAudio.addClip({ id: '6', title: 'F', mentality: 'carl rant', pillar: 'iron', play_count: 0 });
HypeAudio.migrateCarlToOwnPillar();
assertEqual(HypeAudio.listClips().find((c) => c.id === '6').pillar, 'carl', 'carl-mentality iron clip migrates to its own carl pillar');
assertEqual(HypeAudio.listClips().find((c) => c.id === '5').pillar, 'iron', 'non-carl, non-goggins iron clip stays iron');
HypeAudio.migrateCarlToOwnPillar();
assertEqual(HypeAudio.listClips().find((c) => c.id === '6').pillar, 'carl', 'migration is idempotent');

// mediaSessionNext / mediaSessionPrevious -- pure decision functions for
// lock-screen skip buttons, mode-aware across the three play modes.
const queueState = { clips: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], index: 0 };

// Sequential (queue) mode
assertEqual(
  HypeAudio.mediaSessionNext(queueState, null, null),
  { type: 'clip', clip: { id: 'b' }, index: 1 },
  'nexttrack in sequential mode advances to the next clip in the queue'
);
assertEqual(
  HypeAudio.mediaSessionNext({ clips: [{ id: 'a' }, { id: 'b' }], index: 1 }, null, null),
  { type: 'none' },
  'nexttrack at the end of the queue does nothing'
);
assertEqual(
  HypeAudio.mediaSessionPrevious(queueState, null, null, 5),
  { type: 'restart' },
  'previoustrack more than 3s into a clip restarts it instead of going back'
);
assertEqual(
  HypeAudio.mediaSessionPrevious(queueState, null, null, 1),
  { type: 'restart' },
  'previoustrack within 3s at the start of the queue restarts the current (first) clip'
);
assertEqual(
  HypeAudio.mediaSessionPrevious({ clips: [{ id: 'a' }, { id: 'b' }], index: 1 }, null, null, 1),
  { type: 'clip', clip: { id: 'a' }, index: 0 },
  'previoustrack within 3s and not at the start goes back one clip'
);

// Random loop mode
const randomNext = HypeAudio.mediaSessionNext(null, { pillar: 'mindset' }, null);
assertEqual(randomNext.type, 'clip', 'nexttrack in random-loop mode returns a fresh clip from the filter');
assertEqual(randomNext.index, null, 'nexttrack in random-loop mode has no queue index to update');
assertEqual(
  HypeAudio.mediaSessionNext(null, { pillar: 'nonexistent-pillar' }, null),
  { type: 'none' },
  'nexttrack in random-loop mode with no matching clips does nothing'
);
assertEqual(
  HypeAudio.mediaSessionPrevious(null, { pillar: 'mindset' }, null, 1),
  { type: 'none' },
  'previoustrack in random-loop mode does nothing -- no meaningful "previous" in an infinite random stream'
);

// Repeat mode
assertEqual(
  HypeAudio.mediaSessionNext(null, null, { id: 'a' }),
  { type: 'restart' },
  'nexttrack in repeat mode restarts the current clip rather than skipping'
);
assertEqual(
  HypeAudio.mediaSessionPrevious(null, null, { id: 'a' }, 1),
  { type: 'restart' },
  'previoustrack in repeat mode restarts the current clip'
);

// No active mode
assertEqual(
  HypeAudio.mediaSessionNext(null, null, null),
  { type: 'none' },
  'nexttrack with no active play mode does nothing'
);

// isPlayingMoment -- distinguishes "random-looping this moment" (home-screen
// PRE/MID-SET/POST buttons) from "a pillar's own PLAY RANDOM", both of
// which share the same randomFilter state.
HypeAudio.addClip({ id: '7', title: 'G', mentality: 'worship', pillar: 'faith', moment: 'pre_workout', play_count: 0 });
HypeAudio.playRandomLoop({ moment: 'pre_workout' });
assertEqual(HypeAudio.isPlayingMoment('pre_workout'), true, 'isPlayingMoment is true for the moment currently looping');
assertEqual(HypeAudio.isPlayingMoment('mid_set'), false, 'isPlayingMoment is false for a different moment');

HypeAudio.playRandomLoop({ pillar: 'faith' });
assertEqual(HypeAudio.isPlayingMoment('pre_workout'), false, 'isPlayingMoment is false when the active random loop is pillar-scoped, not moment-scoped, even if a matching clip happens to have that moment');

HypeAudio.stopPlayback();

// Caller context enriches the single playback event instead of adding a
// second event beside playSingle's actual-onplay event.
const cueBeforeEvents = HypeAudio.listHypeEvents().length;
const cueAudio = HypeAudio.playClip(HypeAudio.listClips().find(c => c.id === 'focus1'), {
  useCase: 'study_focus', deliveryRole: 'noise', sessionId: 'session-context-test',
});
cueAudio.onplay();
const cueEvents = HypeAudio.listHypeEvents();
assertEqual(cueEvents.length, cueBeforeEvents + 1, 'playback context still creates exactly one play event');
assertEqual(cueEvents[cueEvents.length - 1].sessionId, 'session-context-test', 'playback event retains caller session context');
assertEqual(cueEvents[cueEvents.length - 1].deliveryRole, 'noise', 'playback event retains delivery metadata');
HypeAudio.stopPlayback();
assertEqual(HypeAudio.isPlayingMoment('pre_workout'), false, 'isPlayingMoment is false once playback is stopped');

// isPlayingRandomFilter -- exact-match check so a pillar's own PLAY RANDOM
// button doesn't show active just because *some* random loop (e.g. a
// moment-mode one) happens to be running. Bug found live: a Faith pillar's
// "PLAY RANDOM" button showed "STOP" while a moment-mode loop was playing,
// because the old check (isPlayingRandom(), just !!randomFilter) can't tell
// "this pillar's own loop" from "any random loop at all."
HypeAudio.playRandomLoop({ moment: 'pre_workout' });
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'faith' }), false, 'a pillar random-play button is not active while a moment-mode loop (not that pillar\'s own) is playing');
HypeAudio.playRandomLoop({ pillar: 'faith' });
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'faith' }), true, 'a pillar random-play button is active when that exact pillar-scoped loop is playing');
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'faith', mentality: 'worship' }), false, 'a mentality-scoped random-play button is not active when only the pillar-wide (no mentality) loop is playing');
HypeAudio.playRandomLoop({ pillar: 'faith', mentality: 'worship' });
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'faith', mentality: 'worship' }), true, 'a mentality-scoped random-play button is active for its exact filter');
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'faith' }), false, 'a pillar-wide random-play button is not active while a more specific mentality-scoped loop within it is playing');
HypeAudio.stopPlayback();
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'faith' }), false, 'isPlayingRandomFilter is false once playback is stopped');

// searchClips -- case-insensitive substring across title + transcript_text
HypeAudio.addClip({ id: 'search1', title: 'Discipline Equals Freedom', mentality: 'goggins', play_count: 0 });
HypeAudio.addClip({ id: 'search2', title: 'Untitled', mentality: 'dorian', transcript_text: 'Stay hard no matter what happens', play_count: 0 });
assertEqual(HypeAudio.searchClips('freedom').map(c => c.id), ['search1'], 'searchClips matches on title, case-insensitive');
assertEqual(HypeAudio.searchClips('STAY HARD').map(c => c.id), ['search2'], 'searchClips matches on transcript_text, case-insensitive');
assertEqual(HypeAudio.searchClips('nonexistent phrase'), [], 'searchClips returns [] when nothing matches');
assertEqual(HypeAudio.searchClips(''), [], 'searchClips returns [] for an empty query');
HypeAudio.addClip({ id: 'search3', title: null, mentality: 'dorian', transcript_text: 123, play_count: 0 });
assertEqual(HypeAudio.searchClips('anything').map(c => c.id).indexOf('search3'), -1, 'searchClips ignores clips with non-string title/transcript_text instead of throwing');

// quotePreview -- truncation + graceful absence
const longClip = { transcript_text: 'a'.repeat(100) };
assertEqual(HypeAudio.quotePreview(longClip, 10).length, 11, 'quotePreview truncates to maxLen + ellipsis char');
assertEqual(HypeAudio.quotePreview({ transcript_text: 'short' }, 80), 'short', 'quotePreview returns full text when under maxLen');
assertEqual(HypeAudio.quotePreview({}, 80), null, 'quotePreview returns null with no transcript_text');
assertEqual(HypeAudio.quotePreview({ transcript_text: 'hello world' }, 0), '…', 'quotePreview with maxLen:0 truncates immediately rather than using the 80-char default');

// pickFavoriteWeighted -- only returns clips from the correctly-filtered
// pool (weighting itself isn't asserted exactly since it's random)
HypeAudio.addClip({ id: 'fav1', title: 'A', mentality: 'goggins', pillar: 'iron', favorite: true, play_count: 0 });
HypeAudio.addClip({ id: 'fav2', title: 'B', mentality: 'goggins', pillar: 'iron', favorite: false, play_count: 0 });
HypeAudio.addClip({ id: 'fav3', title: 'C', mentality: 'dorian', pillar: 'iron', favorite: true, play_count: 0 });
for (let i = 0; i < 20; i++) {
  const picked = HypeAudio.pickFavoriteWeighted({ pillar: 'iron', mentality: 'goggins' });
  assertEqual(['fav1', 'fav2'].indexOf(picked.id) !== -1, true, 'pickFavoriteWeighted only picks from the filtered pool');
}
assertEqual(HypeAudio.pickFavoriteWeighted({ pillar: 'nonexistent' }), null, 'pickFavoriteWeighted returns null for an empty pool');

// playFavoritesWeightedLoop / isPlayingFavoritesWeighted / stopPlayback --
// playSingle() (and every play* function that goes through it, including
// the pre-existing playRandomLoop) returns the Audio object, not the clip,
// so only truthiness is meaningful here -- production code already only
// checks that ("if (!clip) alert(...)"), never reads .id off the return.
const favPlayResult = HypeAudio.playFavoritesWeightedLoop({ pillar: 'iron', mentality: 'goggins' });
assertEqual(!!favPlayResult, true, 'playFavoritesWeightedLoop returns a truthy result when the pool has a match');
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'goggins' }), true, 'isPlayingFavoritesWeighted true while the loop is active');
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'dorian' }), false, 'isPlayingFavoritesWeighted false for a different filter');
HypeAudio.stopPlayback();
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'goggins' }), false, 'stopPlayback clears favoritesFilter');

// Mutual exclusion: starting any other mode must clear favoritesFilter,
// not just stopPlayback -- this is the real bug Codex's review caught.
HypeAudio.playFavoritesWeightedLoop({ pillar: 'iron', mentality: 'goggins' });
HypeAudio.playClip(HypeAudio.listActiveClips().find(c => c.id === 'fav1'));
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'goggins' }), false, 'playClip clears a previously-active favoritesFilter');

HypeAudio.playFavoritesWeightedLoop({ pillar: 'iron', mentality: 'goggins' });
HypeAudio.playRepeat(HypeAudio.listActiveClips().find(c => c.id === 'fav1'));
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'goggins' }), false, 'playRepeat clears a previously-active favoritesFilter');

HypeAudio.playFavoritesWeightedLoop({ pillar: 'iron', mentality: 'goggins' });
HypeAudio.playFromList([HypeAudio.listActiveClips().find(c => c.id === 'fav1')], 'fav1');
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'goggins' }), false, 'playFromList clears a previously-active favoritesFilter');

HypeAudio.playFavoritesWeightedLoop({ pillar: 'iron', mentality: 'goggins' });
HypeAudio.playRandomLoop({ pillar: 'iron', mentality: 'goggins' });
assertEqual(HypeAudio.isPlayingFavoritesWeighted({ pillar: 'iron', mentality: 'goggins' }), false, 'playRandomLoop clears a previously-active favoritesFilter');
HypeAudio.stopPlayback();

// mediaSessionNext/Previous favorites-mode awareness
const favNextResult = HypeAudio.mediaSessionNext(null, null, null, { pillar: 'iron', mentality: 'goggins' });
assertEqual(favNextResult.type, 'clip', 'mediaSessionNext picks a clip when favoritesFilterState is active');
const favPrevResult = HypeAudio.mediaSessionPrevious(null, null, null, 0, { pillar: 'iron', mentality: 'goggins' });
assertEqual(favPrevResult.type, 'none', 'mediaSessionPrevious is a no-op during a favorites loop, same as randomFilter');

// getCurrentClip -- what the now-playing bar renders from
const npClip = HypeAudio.listActiveClips().find(c => c.id === 'fav1');
HypeAudio.playClip(npClip);
assertEqual(HypeAudio.getCurrentClip().id, 'fav1', 'getCurrentClip returns the loaded clip while playing');
HypeAudio.stopPlayback();
assertEqual(HypeAudio.getCurrentClip(), null, 'getCurrentClip is null after stopPlayback');

// play_count -- counts once per playback (a resume re-fires onplay but is
// the same listen), and accumulates across repeat-mode restarts (the old
// code re-read a stale clip snapshot, so repeats never accumulated).
const countClipBefore = HypeAudio.listClips().find(c => c.id === 'fav1').play_count || 0;
store.hype_audio = JSON.stringify(HypeAudio.listClips().map(c => c.id === 'fav1' ? { ...c, updated_at: 100 } : c));
const countAudio = HypeAudio.playClip(npClip);
countAudio.onplay();
countAudio.onplay(); // simulated resume after pause
assertEqual(HypeAudio.listClips().find(c => c.id === 'fav1').play_count, countClipBefore + 1, 'play_count increments once per Audio element, resume does not re-count');
const repeatAudio = HypeAudio.playRepeat(npClip);
repeatAudio.onplay();
assertEqual(HypeAudio.listClips().find(c => c.id === 'fav1').play_count, countClipBefore + 2, 'play_count accumulates across plays via a fresh read, not the stale clip snapshot');
assertEqual(HypeAudio.listClips().find(c => c.id === 'fav1').updated_at, 100, 'playback leaves the clip metadata revision alone');
HypeAudio.stopPlayback();

// onerror skip-ahead -- a broken storage_url used to silently kill the
// queue/loop (onended never fires, nothing advances).
const errClips = [
  HypeAudio.listClips().find(c => c.id === 'fav1'),
  HypeAudio.listClips().find(c => c.id === 'fav2'),
];
const errAudio = HypeAudio.playFromList(errClips, 'fav1');
errAudio.onerror();
assertEqual(HypeAudio.getCurrentClip().id, 'fav2', 'a playback error advances to the next clip instead of killing the queue');
errAudio.onerror(); // stale handler on the replaced Audio must be inert
assertEqual(HypeAudio.getCurrentClip().id, 'fav2', 'a stale Audio\'s late onerror does not advance again');
HypeAudio.stopPlayback();

// errorStreak resets per playback session -- a streak left over from an
// earlier failed session must not stop a brand-new one on its first error.
const pumpAudio = HypeAudio.playClip(errClips[0]);
pumpAudio.onerror(); pumpAudio.onerror(); pumpAudio.onerror(); pumpAudio.onerror(); // streak: 4
const freshAudio = HypeAudio.playFromList(errClips, 'fav1');
freshAudio.onerror(); // would hit the streak-5 stop without the per-session reset
assertEqual(HypeAudio.getCurrentClip() && HypeAudio.getCurrentClip().id, 'fav2', 'a new playback session resets the error streak instead of inheriting a stale one');
HypeAudio.stopPlayback();

// Offline error stops playback cleanly -- no "paused" now-playing state
// left pointing at a terminally-errored Audio.
// Node 24's globalThis.navigator is getter-only, so plain assignment throws.
Object.defineProperty(global, 'navigator', { value: { onLine: false }, configurable: true });
global.alert = function () {};
const offlineAudio = HypeAudio.playClip(errClips[0]);
offlineAudio.onerror();
assertEqual(HypeAudio.getCurrentClip(), null, 'an offline playback error stops playback instead of leaving a dead resumable state');
delete global.navigator;
delete global.alert;

// getCurrentClip does a fresh lookup, not a held reference -- self-heals a
// title edited mid-playback instead of serving a stale snapshot.
const freshTestAudio = HypeAudio.playClip(HypeAudio.listActiveClips().find(c => c.id === 'fav1'));
HypeAudio.updateClip('fav1', { title: 'Edited Mid-Playback' });
assertEqual(HypeAudio.getCurrentClip().title, 'Edited Mid-Playback', 'getCurrentClip reflects a metadata edit made while the clip is still playing, not a stale snapshot');
HypeAudio.stopPlayback();

// onplay staleness guard -- pause() called before a play() promise settles
// doesn't retract the already-queued 'play' event in real browsers, so a
// skipped clip's onplay can still fire after a newer clip has taken over.
// It must be a no-op then, same as onended/onerror already guard.
const staleA = HypeAudio.playClip(HypeAudio.listActiveClips().find(c => c.id === 'fav1'));
const countBeforeStaleFire = HypeAudio.listClips().find(c => c.id === 'fav1').play_count || 0;
const staleB = HypeAudio.playClip(HypeAudio.listActiveClips().find(c => c.id === 'fav2'));
staleA.onplay(); // A's Audio element is stale now that B has taken over
assertEqual(HypeAudio.listClips().find(c => c.id === 'fav1').play_count, countBeforeStaleFire, 'a stale Audio\'s late onplay does not record a phantom play_count for the clip the user already skipped past');
assertEqual(HypeAudio.getCurrentClip().id, 'fav2', 'a stale Audio\'s late onplay does not disturb which clip is actually current');
HypeAudio.stopPlayback();

// migrateMentalityCasing -- normalizes legacy mixed-case mentality so it
// doesn't form a second, separate subcat tile from lowercase new uploads.
HypeAudio.addClip({ id: 'casing1', title: 'Mixed Case', mentality: 'Goggins Legacy', pillar: 'iron', play_count: 0 });
HypeAudio.migrateMentalityCasing();
assertEqual(HypeAudio.listClips().find(c => c.id === 'casing1').mentality, 'goggins legacy', 'migrateMentalityCasing lowercases a legacy mixed-case mentality');
HypeAudio.migrateMentalityCasing();
assertEqual(HypeAudio.listClips().find(c => c.id === 'casing1').mentality, 'goggins legacy', 'migration is idempotent');

// toggleDislikeCooldown / isOnCooldown -- an explicit "Not now" action that
// excludes a clip from random/favorites picks for 1 day, then it's
// automatically back in rotation.
HypeAudio.addClip({ id: 'shuffle1', title: 'Shuffle Test A', mentality: 'test', pillar: 'iron', play_count: 0 });
assertEqual(HypeAudio.isOnCooldown(HypeAudio.listClips().find(c => c.id === 'shuffle1')), false, 'a fresh clip is not on cooldown');
HypeAudio.toggleDislikeCooldown('shuffle1');
const cooledClip = HypeAudio.listClips().find(c => c.id === 'shuffle1');
assertEqual(HypeAudio.isOnCooldown(cooledClip), true, 'toggleDislikeCooldown puts the clip on cooldown');
assertEqual(cooledClip.disliked_until > Date.now(), true, 'disliked_until is set in the future');
assertEqual(cooledClip.disliked_until <= Date.now() + 24 * 60 * 60 * 1000, true, 'disliked_until is at most 1 day out');
HypeAudio.toggleDislikeCooldown('shuffle1');
assertEqual(HypeAudio.isOnCooldown(HypeAudio.listClips().find(c => c.id === 'shuffle1')), false, 'toggling again while on cooldown clears it');
HypeAudio.toggleDislikeCooldown('nonexistent-id'); // must not throw

// filterEligiblePool (via pickRandom) -- cooldown exclusion, with a
// fallback so an all-cooled-down pool still returns a pick.
HypeAudio.addClip({ id: 'shuffle2', title: 'Shuffle Test B', mentality: 'shuffletest', pillar: 'iron', play_count: 0 });
HypeAudio.addClip({ id: 'shuffle3', title: 'Shuffle Test C', mentality: 'shuffletest', pillar: 'iron', play_count: 0 });
HypeAudio.toggleDislikeCooldown('shuffle2');
for (let i = 0; i < 10; i++) {
  assertEqual(HypeAudio.pickRandom({ mentality: 'shuffletest' }).id, 'shuffle3', 'pickRandom excludes a clip on cooldown when an eligible one exists');
}
HypeAudio.toggleDislikeCooldown('shuffle3'); // now both shuffle2 and shuffle3 are on cooldown
const bothCooledPick = HypeAudio.pickRandom({ mentality: 'shuffletest' });
assertEqual(['shuffle2', 'shuffle3'].indexOf(bothCooledPick.id) !== -1, true, 'pickRandom still returns a pick when the whole pool is on cooldown (fallback engages)');
HypeAudio.toggleDislikeCooldown('shuffle2'); // clear both for the recency test below
HypeAudio.toggleDislikeCooldown('shuffle3');

// No-repeat window -- a clip just played is excluded from the next pick as
// long as an alternative exists in the same pool. The Node Audio shim
// doesn't auto-fire 'play' (see the shim near the top of this file), so
// onplay must be invoked manually -- same pattern the play_count tests
// above already use (e.g. `countAudio.onplay()`). recentlyPlayed is
// populated inside onplay, not by playClip() itself.
const shuffle2Audio = HypeAudio.playClip(HypeAudio.listClips().find(c => c.id === 'shuffle2'));
shuffle2Audio.onplay();
for (let i = 0; i < 10; i++) {
  assertEqual(HypeAudio.pickRandom({ mentality: 'shuffletest' }).id, 'shuffle3', 'pickRandom avoids repicking the clip that just played when an alternative exists');
}
HypeAudio.stopPlayback();

// Recency fallback -- a pool of exactly one clip still returns that clip
// even after it was "just played" (recency filter would otherwise empty it).
HypeAudio.addClip({ id: 'shuffle4', title: 'Shuffle Test D', mentality: 'shuffleonly', pillar: 'iron', play_count: 0 });
const shuffle4Audio = HypeAudio.playClip(HypeAudio.listClips().find(c => c.id === 'shuffle4'));
shuffle4Audio.onplay();
assertEqual(HypeAudio.pickRandom({ mentality: 'shuffleonly' }).id, 'shuffle4', 'pickRandom falls back to the just-played clip when it is the only one in the pool');
HypeAudio.stopPlayback();

// filterEligiblePool applies to pickFavoriteWeighted too -- the previous
// block only covered pickRandom.
HypeAudio.addClip({ id: 'shuffle5', title: 'Shuffle Test E', mentality: 'favshuffletest', pillar: 'iron', favorite: true, play_count: 0 });
HypeAudio.addClip({ id: 'shuffle6', title: 'Shuffle Test F', mentality: 'favshuffletest', pillar: 'iron', favorite: true, play_count: 0 });
HypeAudio.toggleDislikeCooldown('shuffle5');
for (let i = 0; i < 10; i++) {
  assertEqual(HypeAudio.pickFavoriteWeighted({ mentality: 'favshuffletest' }).id, 'shuffle6', 'pickFavoriteWeighted excludes a clip on cooldown when an eligible one exists');
}
HypeAudio.toggleDislikeCooldown('shuffle5'); // clear for cleanliness

// recentlyPlayed is scoped to "the current playback session," not global
// forever -- code review caught that without a reset in every mode-starter,
// clips played via one pool would suppress themselves from an unrelated
// pool's picks too. Play shuffle3 via one filter, then start a fresh
// session against a completely different pool and confirm nothing there
// is wrongly excluded.
HypeAudio.addClip({ id: 'shuffle7', title: 'Shuffle Test G', mentality: 'unrelatedpool', pillar: 'faith', play_count: 0 });
const bleedAudio = HypeAudio.playClip(HypeAudio.listClips().find(c => c.id === 'shuffle3'));
bleedAudio.onplay(); // shuffle3 now in recentlyPlayed
HypeAudio.playRandomLoop({ mentality: 'unrelatedpool' }); // a fresh mode-starter -- must reset recentlyPlayed
assertEqual(HypeAudio.pickRandom({ mentality: 'unrelatedpool' }).id, 'shuffle7', 'starting a new session against an unrelated pool is not contaminated by a different pool\'s recent plays');
HypeAudio.stopPlayback();

// STATE_MODES / pickRandom({ stateMode }) -- pillar+mentality PAIRS, not
// bare mentality strings, so a clip matching the mentality but the wrong
// pillar is correctly excluded.
HypeAudio.addClip({ id: 'mode1', title: 'Mode Test A', pillar: 'mindset', mentality: 'discipline', play_count: 0 });
HypeAudio.addClip({ id: 'mode2', title: 'Mode Test B', pillar: 'mindset', mentality: 'resilience', play_count: 0 });
HypeAudio.addClip({ id: 'mode3', title: 'Mode Test C', pillar: 'carl', mentality: 'discipline', play_count: 0 }); // same mentality, wrong pillar -- must NOT match need_discipline
for (let i = 0; i < 15; i++) {
  const picked = HypeAudio.pickRandom({ stateMode: 'need_discipline' }).id;
  assertEqual(['mode1', 'mode2'].indexOf(picked) !== -1, true, 'pickRandom({stateMode}) only returns clips matching one of the mode\'s exact pillar+mentality pairs');
}
assertEqual(HypeAudio.pickRandom({ stateMode: 'not_a_real_mode' }), null, 'pickRandom({stateMode}) with an unknown key returns null instead of throwing');

// filterEligiblePool (cooldown exclusion, from the smarter-shuffle feature)
// applies identically on the stateMode path -- it's the same shared call,
// not a per-branch reimplementation.
HypeAudio.toggleDislikeCooldown('mode1');
for (let i = 0; i < 15; i++) {
  assertEqual(HypeAudio.pickRandom({ stateMode: 'need_discipline' }).id, 'mode2', 'pickRandom({stateMode}) excludes a cooled-down clip the same way the plain pillar/mentality path already does');
}
HypeAudio.toggleDislikeCooldown('mode1'); // clear for cleanliness

// Item 4.3: phase-aware weighting -- a peak week leans the stateMode pool
// toward its `calm: true` pair(s) (mode1 = mindset/discipline) over the
// non-calm one (mode2 = mindset/resilience), 3x weight, not an exclusive
// filter -- mode2 can still come up. A normal (no phase) pick sees no bias.
let calmCount = 0;
for (let i = 0; i < 300; i++) {
  if (HypeAudio.pickRandom({ stateMode: 'need_discipline', phase: 'peak' }).id === 'mode1') calmCount++;
}
assertEqual(calmCount > 180, true, 'a peak-week pick favors the calm pair heavily (~75% expected at 3x weight, got ' + calmCount + '/300)');
assertEqual(calmCount < 300, true, 'a peak-week pick still lets the non-calm pair come up sometimes, not an exclusive filter');

let deloadCalmCount = 0;
for (let i = 0; i < 300; i++) {
  if (HypeAudio.pickRandom({ stateMode: 'need_discipline', phase: 'deload' }).id === 'mode1') deloadCalmCount++;
}
assertEqual(deloadCalmCount > 180, true, 'a deload-week pick also favors the calm pair (got ' + deloadCalmCount + '/300)');

let normalCalmCount = 0;
for (let i = 0; i < 300; i++) {
  if (HypeAudio.pickRandom({ stateMode: 'need_discipline' }).id === 'mode1') normalCalmCount++;
}
assertEqual(normalCalmCount > 100 && normalCalmCount < 200, true, 'a normal week (no phase) picks roughly evenly, no calm bias (got ' + normalCalmCount + '/300)');

let cutCalmCount = 0;
for (let i = 0; i < 300; i++) {
  if (HypeAudio.pickRandom({ stateMode: 'need_discipline', phase: 'cut' }).id === 'mode1') cutCalmCount++;
}
assertEqual(cutCalmCount > 100 && cutCalmCount < 200, true, 'a non-peak/deload phase (e.g. cut) does not bias toward the calm pair (got ' + cutCalmCount + '/300)');

// heavy_day has no calm-tagged pair -- phase weighting is a no-op there,
// every pick still comes from the mode's full pool.
HypeAudio.addClip({ id: 'heavy2', title: 'Heavy Test B', pillar: 'iron', mentality: 'training', play_count: 0 });
for (let i = 0; i < 20; i++) {
  assertEqual(HypeAudio.pickRandom({ stateMode: 'heavy_day', phase: 'peak' }).id, 'heavy2', 'a mode with no calm pair is unaffected by phase weighting (still returns the pool\'s only member)');
}
HypeAudio.deleteClip('heavy2');

// playStateMode -- single-shot wrapper Row calls (mirrors playPrRant's
// exact shape: pick once, play once, return the clip or null).
HypeAudio.addClip({ id: 'heavy1', title: 'Heavy Test', pillar: 'mindset', mentality: 'goggins', play_count: 0 });
const heavyPick = HypeAudio.playStateMode('heavy_day');
assertEqual(!!heavyPick, true, 'playStateMode plays a clip when the mode has eligible clips');
assertEqual(HypeAudio.getCurrentClip().id, heavyPick.id, 'playStateMode actually starts playback of the picked clip');
HypeAudio.stopPlayback();
assertEqual(HypeAudio.playStateMode('not_a_real_mode'), null, 'playStateMode on an unknown key returns null and plays nothing');
assertEqual(HypeAudio.getCurrentClip(), null, 'playStateMode on an unknown key does not disturb playback state');

// isPlayingRandomFilter distinguishes one state-mode loop from another
// (and from a plain pillar/mentality or moment loop), same exact-match
// pattern already covers for those.
HypeAudio.playRandomLoop({ stateMode: 'need_discipline' });
assertEqual(HypeAudio.isPlayingRandomFilter({ stateMode: 'need_discipline' }), true, 'isPlayingRandomFilter is true for the exact active state-mode loop');
assertEqual(HypeAudio.isPlayingRandomFilter({ stateMode: 'heavy_day' }), false, 'isPlayingRandomFilter is false for a different state mode');
assertEqual(HypeAudio.isPlayingRandomFilter({ pillar: 'mindset' }), false, 'isPlayingRandomFilter is false for a plain pillar filter while a state-mode loop is active');
HypeAudio.stopPlayback();

// hasPendingContentIdea -- eligible for the Content Ideas review queue:
// pillar carl, has a transcript, not already sent.
HypeAudio.addClip({ id: 'rant1', title: 'Rant Test A', pillar: 'carl', mentality: 'carl', transcript_text: 'A real transcript.', play_count: 0 });
assertEqual(HypeAudio.hasPendingContentIdea(HypeAudio.listClips().find(c => c.id === 'rant1')), true, 'a carl clip with a transcript and not yet sent is eligible');
HypeAudio.addClip({ id: 'rant2', title: 'Rant Test B', pillar: 'carl', mentality: 'carl', play_count: 0 });
assertEqual(HypeAudio.hasPendingContentIdea(HypeAudio.listClips().find(c => c.id === 'rant2')), false, 'a carl clip with no transcript is not eligible');
HypeAudio.addClip({ id: 'rant3', title: 'Rant Test C', pillar: 'carl', mentality: 'carl', transcript_text: 'Already sent.', content_idea_sent: true, play_count: 0 });
assertEqual(HypeAudio.hasPendingContentIdea(HypeAudio.listClips().find(c => c.id === 'rant3')), false, 'a carl clip already sent is not eligible even with a transcript');
HypeAudio.addClip({ id: 'rant4', title: 'Rant Test D', pillar: 'faith', mentality: 'grace', transcript_text: 'Not a carl clip.', play_count: 0 });
assertEqual(HypeAudio.hasPendingContentIdea(HypeAudio.listClips().find(c => c.id === 'rant4')), false, 'a non-carl clip is never eligible, even with a transcript');

// hasPendingMentalityReview / confirmMentality -- rant-capture flow: a
// script-suggested mentality is never auto-applied, only surfaced for Carl
// to confirm or override by hand.
HypeAudio.addClip({ id: 'review1', title: 'Rant Review A', pillar: 'carl', mentality: '', suggested_mentality: 'discipline', play_count: 0 });
assertEqual(HypeAudio.hasPendingMentalityReview(HypeAudio.listClips().find(c => c.id === 'review1')), true, 'a carl clip with a blank mentality and a suggestion is pending review');
HypeAudio.addClip({ id: 'review2', title: 'Rant Review B', pillar: 'carl', mentality: '', play_count: 0 });
assertEqual(HypeAudio.hasPendingMentalityReview(HypeAudio.listClips().find(c => c.id === 'review2')), false, 'a carl clip with no suggestion yet is not pending review');
HypeAudio.addClip({ id: 'review3', title: 'Rant Review C', pillar: 'carl', mentality: 'carl', suggested_mentality: 'discipline', play_count: 0 });
assertEqual(HypeAudio.hasPendingMentalityReview(HypeAudio.listClips().find(c => c.id === 'review3')), false, 'a clip that already has a hand-picked mentality is never pending review, even with a leftover suggestion');
HypeAudio.addClip({ id: 'review4', title: 'Rant Review D', pillar: 'faith', mentality: '', suggested_mentality: 'grace', play_count: 0 });
assertEqual(HypeAudio.hasPendingMentalityReview(HypeAudio.listClips().find(c => c.id === 'review4')), false, 'a non-carl clip is never pending review, even with a blank mentality and a suggestion');

assertEqual(HypeAudio.confirmMentality('review1', 'discipline'), true, 'confirmMentality accepts a non-empty mentality and reports success');
assertEqual(HypeAudio.listClips().find(c => c.id === 'review1').mentality, 'discipline', 'confirmMentality sets the clip\'s real mentality field');
assertEqual(HypeAudio.listClips().find(c => c.id === 'review1').suggested_mentality, null, 'confirmMentality clears the suggestion once it\'s been hand-confirmed');
assertEqual(HypeAudio.hasPendingMentalityReview(HypeAudio.listClips().find(c => c.id === 'review1')), false, 'a confirmed clip drops out of the pending-review queue');
assertEqual(HypeAudio.confirmMentality('review2', '  Goggins  '), true, 'confirmMentality trims and normalizes an edited-by-hand value');
assertEqual(HypeAudio.listClips().find(c => c.id === 'review2').mentality, 'goggins', 'confirmMentality lowercases the confirmed mentality, matching every other mentality field');
assertEqual(HypeAudio.confirmMentality('review3', '   '), false, 'confirmMentality refuses a blank/whitespace-only value and reports failure');
assertEqual(HypeAudio.listClips().find(c => c.id === 'review3').mentality, 'carl', 'a refused confirmMentality call leaves the clip\'s existing mentality untouched');

// explainQueuePick -- state prioritization. Branch order must mirror
// advance()'s own precedence (repeat > queue > randomFilter > favoritesFilter)
// so the explanation never contradicts which pool actually produced the
// clip, even when a context object (hypothetically) had more than one flag set.
const explainClip = { id: 'explain1', title: 'Explain Test', favorite: false };
const favoritedExplainClip = { id: 'explain2', title: 'Explain Test Fav', favorite: true };
assertEqual(HypeAudio.explainQueuePick(null, {}), null, 'explainQueuePick returns null for no clip');
assertEqual(HypeAudio.explainQueuePick(explainClip, { repeat: true, queue: true, stateMode: 'heavy_day' }), 'Repeating this clip on loop.', 'repeat takes priority over every other mode');
assertEqual(HypeAudio.explainQueuePick(explainClip, { queue: true, stateMode: 'heavy_day', favorites: true }), 'Next in your queue.', 'queue takes priority over stateMode/moment/favorites');
assertEqual(HypeAudio.explainQueuePick(explainClip, { stateMode: 'heavy_day', moment: 'mid_set', favorites: true }), 'Matches your "Heavy Day" state.', 'stateMode takes priority over moment/favorites');
assertEqual(HypeAudio.explainQueuePick(explainClip, { moment: 'mid_set', favorites: true }), 'Matches your "Mid Set" moment.', 'moment takes priority over favorites');
assertEqual(HypeAudio.explainQueuePick(explainClip, { favorites: true, favoritesPillar: 'iron' }), 'Favorites-weighted pick from iron.', 'favorites mode names its pillar when given one');
assertEqual(HypeAudio.explainQueuePick(explainClip, { favorites: true }), 'Favorites-weighted pick.', 'favorites mode with no pillar still gives a clean sentence');
assertEqual(HypeAudio.explainQueuePick(explainClip, { mentality: 'goggins' }), 'Random pick from goggins.', 'a plain mentality/pillar random pick names the mentality');
assertEqual(HypeAudio.explainQueuePick(explainClip, {}), 'You picked this clip directly.', 'no-history fallback: an empty context (a directly-tapped clip) still gets a deterministic explanation, not a crash');
assertEqual(HypeAudio.explainQueuePick(favoritedExplainClip, { mentality: 'goggins' }), 'Random pick from goggins (favorited).', 'a favorited clip gets the (favorited) note appended');
assertEqual(HypeAudio.explainQueuePick(favoritedExplainClip, {}), 'You picked this clip directly (favorited).', 'the (favorited) note also applies to the direct-pick fallback');

// getPlaybackContext -- read-only snapshot of the real module state behind
// the four play modes, exercised through the actual playRandomLoop/
// playFavoritesWeightedLoop/playRepeat/playFromList entry points (not just
// hand-built fixtures) so this proves the snapshot matches reality, not
// just its own shape.
HypeAudio.addClip({ id: 'ctx1', title: 'Context Test A', pillar: 'mindset', mentality: 'goggins', play_count: 0 });
HypeAudio.playRandomLoop({ stateMode: 'heavy_day' });
assertEqual(HypeAudio.getPlaybackContext().stateMode, 'heavy_day', 'getPlaybackContext reports the active stateMode');
HypeAudio.stopPlayback();
assertEqual(HypeAudio.getPlaybackContext().stateMode, null, 'stopPlayback clears the reported stateMode');
HypeAudio.playRepeat(HypeAudio.listClips().find(c => c.id === 'ctx1'));
assertEqual(HypeAudio.getPlaybackContext().repeat, true, 'getPlaybackContext reports repeat mode');
HypeAudio.stopPlayback();

// submitQueueFeedback -- reversible, local-only, and never throws even for
// a bogus clip id or direction (the "must never interrupt playback"
// acceptance requirement -- a feedback-path failure has to fail safe).
HypeAudio.addClip({ id: 'feedback1', title: 'Feedback Test', pillar: 'iron', mentality: 'dorian', play_count: 0, favorite: false });
assertEqual(HypeAudio.submitQueueFeedback('feedback1', 'up'), true, 'thumbs-up on a real clip returns true');
assertEqual(HypeAudio.listClips().find(c => c.id === 'feedback1').favorite, true, 'thumbs-up favorites the clip');
assertEqual(HypeAudio.submitQueueFeedback('feedback1', 'up'), true, 'thumbs-up again returns true (reversible)');
assertEqual(HypeAudio.listClips().find(c => c.id === 'feedback1').favorite, false, 'thumbs-up again un-favorites the clip -- feedback is reversible');
assertEqual(HypeAudio.submitQueueFeedback('feedback1', 'down'), true, 'thumbs-down on a real clip returns true');
assertEqual(HypeAudio.isOnCooldown(HypeAudio.listClips().find(c => c.id === 'feedback1')), true, 'thumbs-down puts the clip on the existing dislike cooldown');
assertEqual(HypeAudio.submitQueueFeedback('feedback1', 'down'), true, 'thumbs-down again returns true (reversible)');
assertEqual(HypeAudio.isOnCooldown(HypeAudio.listClips().find(c => c.id === 'feedback1')), false, 'thumbs-down again clears the cooldown -- feedback is reversible');
assertEqual(HypeAudio.submitQueueFeedback('nonexistent-id', 'up'), false, 'submitQueueFeedback on an unknown clip id fails safe (returns false, does not throw)');
assertEqual(HypeAudio.submitQueueFeedback('feedback1', 'sideways'), false, 'submitQueueFeedback with an unrecognized direction fails safe (returns false, does not throw)');

// logHypeEvent / listHypeEvents -- the local event log the weekly recap
// (item 14) reads. A real play already logs a 'play' event (wired into
// playSingle's onplay handler); submitQueueFeedback logs its own type.
const beforeEventCount = HypeAudio.listHypeEvents().length;
const eventClipAudio = HypeAudio.playClip(HypeAudio.listClips().find(c => c.id === 'ctx1'));
eventClipAudio.onplay();
const afterPlayEvents = HypeAudio.listHypeEvents();
assertEqual(afterPlayEvents.length, beforeEventCount + 1, 'a real play appends exactly one event to the log');
assertEqual(afterPlayEvents[afterPlayEvents.length - 1].type, 'play', 'the appended event is type play');
assertEqual(afterPlayEvents[afterPlayEvents.length - 1].clipId, 'ctx1', 'the play event records the right clip id');
HypeAudio.stopPlayback();
HypeAudio.submitQueueFeedback('feedback1', 'up'); // toggles favorite back on and logs feedback_up
const afterFeedbackEvents = HypeAudio.listHypeEvents();
assertEqual(afterFeedbackEvents[afterFeedbackEvents.length - 1].type, 'feedback_up', 'a thumbs-up appends a feedback_up event');

console.log('hype-audio.selfcheck.js: all queue-explainer assertions passed');

// logHypeEvent extra param (Focus mode / cue sets measurement)
HypeAudio.logHypeEvent('play', { id: 'focus1', pillar: 'iron', mentality: 'focustest-ambient' }, { useCase: 'study_focus', deliveryRole: 'noise', sessionId: 'sess-1' });
const focusLoggedEvent = HypeAudio.listHypeEvents().filter((e) => e.clipId === 'focus1' && e.type === 'play').at(-1);
assertEqual(focusLoggedEvent.useCase, 'study_focus', 'logHypeEvent records useCase from the extra param');
assertEqual(focusLoggedEvent.deliveryRole, 'noise', 'logHypeEvent records deliveryRole from the extra param');
assertEqual(focusLoggedEvent.sessionId, 'sess-1', 'logHypeEvent records sessionId from the extra param');

// Existing callers with no extra param keep working unchanged
HypeAudio.logHypeEvent('play', { id: '1', pillar: undefined, mentality: 'goggins' });
const plainEvent = HypeAudio.listHypeEvents().find((e) => e.clipId === '1' && e.type === 'play');
assertEqual(plainEvent.useCase, null, 'logHypeEvent defaults useCase to null when extra is omitted');

// focus_session_outcome -- no clip involved
HypeAudio.logFocusSessionOutcome({ sessionId: 'sess-1', durationMinutes: 25, sound: 'audio', outcome: 'yes' });
const outcomeEvent = HypeAudio.listHypeEvents().find((e) => e.type === 'focus_session_outcome');
assertEqual(outcomeEvent.sessionId, 'sess-1', 'logFocusSessionOutcome records sessionId');
assertEqual(outcomeEvent.outcome, 'yes', 'logFocusSessionOutcome records outcome');

// logHypeEvent pruning: hard cap on count, and future-dated/corrupt events
// are dropped even though their (now - e.at) age-diff would pass the
// retention-window check.
const seedNow = Date.now();
store['hype_audio_events'] = JSON.stringify(
  Array.from({ length: 2010 }, (_, i) => ({ id: 'seed' + i, type: 'play', clipId: 'x', at: seedNow - (2010 - i), updated_at: seedNow }))
);
HypeAudio.logHypeEvent('play', { id: 'cap-test' });
const cappedEvents = HypeAudio.listHypeEvents();
assertEqual(cappedEvents.length, 2000, 'logHypeEvent prunes down to the 2000-entry cap');
assertEqual(cappedEvents[cappedEvents.length - 1].clipId, 'cap-test', 'the cap keeps the most recently logged event');
assertEqual(cappedEvents[0].id, 'seed11', 'the cap drops the oldest entries first');

store['hype_audio_events'] = JSON.stringify([
  { id: 'future1', type: 'play', clipId: 'x', at: Date.now() + 1000 * 60 * 60 * 24, updated_at: Date.now() },
]);
HypeAudio.logHypeEvent('play', { id: 'after-future' });
const eventsAfterFuture = HypeAudio.listHypeEvents();
assertEqual(eventsAfterFuture.some((e) => e.id === 'future1'), false, 'a future-dated event is dropped even though its age-diff would pass retention');
assertEqual(eventsAfterFuture.length, 1, 'only the newly logged event survives once the future-dated one is pruned');

// Speeches pillar (2026-10-12): opened by hand only. A filter that names no pillar (the auto mid-set / PR pickers) must never return one,
// while an explicit pillar:'speeches' filter still finds it.
HypeAudio.addClip({ id: 'speech1', title: 'Noon', mentality: 'speechtest-charge', moment: 'speechtest-moment', pillar: 'speeches', delivery_role: 'motivational_speech', play_count: 0 });
assertEqual(HypeAudio.pickRandom({ moment: 'speechtest-moment' }), null, 'pickRandom with no pillar never returns a speeches clip');
assertEqual(HypeAudio.pickRandom({ mentality: 'speechtest-charge' }), null, 'pickRandom(mentality only) never returns a speeches clip');
assertEqual(HypeAudio.pickRandom({ pillar: 'speeches' }).id, 'speech1', 'pickRandom(pillar:speeches) still finds it');
assertEqual(HypeAudio.pickRandom({ pillar: ['iron', 'speeches'], mentality: 'speechtest-charge' }).id, 'speech1', 'a pillar list that includes speeches finds it');

// lastCue: the newest play event whose clip still exists and is not deleted (Home "Continue last cue", 2026-11-09)
(function () {
  const key = Object.keys(store).find((k) => /events/.test(k));
  const evKey = key || 'hype_audio_events';
  store[evKey] = JSON.stringify([
    { id: 'a', type: 'play', clipId: '1', at: 1000 },
    { id: 'b', type: 'play', clipId: '2', at: 3000 },
    { id: 'c', type: 'focus_session_outcome', at: 4000 },
    { id: 'd', type: 'play', clipId: 'gone', at: 5000 },
  ]);
  assertEqual(HypeAudio.lastCue() && HypeAudio.lastCue().id, '2', 'lastCue skips non-play events and clips that no longer exist');
  store[evKey] = '[]';
  assertEqual(HypeAudio.lastCue(), null, 'lastCue is null with no plays');
})();

// pinned workout cue = the newest 'pin' event in the shared play log (append-only: pinning never rewrites a clip, so a stale
// device cannot erase a clip edit and a play cannot undo a pin; Codex review 2026-11-09)
(function () {
  const id = () => HypeAudio.pinnedCue() && HypeAudio.pinnedCue().id;
  const before = JSON.stringify(HypeAudio.listClips());
  assertEqual(id(), null, 'no pin to start');
  HypeAudio.pinCue('1');
  assertEqual(id(), '1', 'pin one clip');
  HypeAudio.pinCue('2');
  assertEqual(id(), '2', 'pinning another clip moves the pin');
  assertEqual(JSON.stringify(HypeAudio.listClips()), before, 'pinning never rewrites a clip');
  const evKey = 'hype_audio_events';
  const ev = JSON.parse(store[evKey]);
  ev.push({ id: 'pin|1|late', type: 'pin', clipId: '1', at: Date.now() + 5000, updated_at: Date.now() + 5000 }); // a later pin from another device
  store[evKey] = JSON.stringify(ev);
  assertEqual(id(), '1', 'the newest pin event wins after sync');
  HypeAudio.pinCue('2');
  assertEqual(id(), '2', 'a deliberate pin wins over the already-observed fast device pin');
  HypeAudio.pinCue('2'); // now 2 is the pinned clip, so tapping it unpins
  assertEqual(id(), null, 'tapping the pinned clip unpins it');
  ev.length = 0; ev.push(...JSON.parse(store[evKey]));
  ev.push({ id: 'pin|none|later', type: 'pin', clipId: null, at: Date.now() + 9000, updated_at: Date.now() + 9000 });
  store[evKey] = JSON.stringify(ev);
  assertEqual(id(), null, 'a newer unpin event clears the pin');
  ev.push({ id: 'pin|2|latest', type: 'pin', clipId: '2', at: Date.now() + 12000, updated_at: Date.now() + 12000 });
  store[evKey] = JSON.stringify(ev);
  assertEqual(id(), '2', 'pin again after an unpin');
  HypeAudio.deleteClip('2');
  assertEqual(id(), null, 'a deleted clip is not the pin');
  store[evKey] = '[]';
})();

// pin tiebreak and pruning (Codex review 2026-11-09)
(function () {
  const evKey = 'hype_audio_events';
  const pin = (clipId, at) => ({ id: 'pin|' + (clipId || 'none') + '|' + at, type: 'pin', clipId, at, updated_at: at });
  HypeAudio.addClip({ id: 'tp1', title: 'T1', mentality: 'dorian', play_count: 0 });
  HypeAudio.addClip({ id: 'tp2', title: 'T2', mentality: 'dorian', play_count: 0 });
  store[evKey] = JSON.stringify([pin('tp1', 5000), pin('tp2', 5000)]);
  const tieA = HypeAudio.pinnedCue() && HypeAudio.pinnedCue().id;
  store[evKey] = JSON.stringify([pin('tp2', 5000), pin('tp1', 5000)]);
  assertEqual(HypeAudio.pinnedCue() && HypeAudio.pinnedCue().id, tieA, 'two pins at the same instant resolve the same way in any order');
  store[evKey] = JSON.stringify([pin('tp1', Date.now() - 100 * 86400000)]);
  HypeAudio.pinCue('tp2'); HypeAudio.pinCue('tp2'); // pin then unpin tp2: two appends
  store[evKey] = JSON.stringify([pin('tp1', Date.now() - 100 * 86400000)]);
  HypeAudio.playClip(HypeAudio.listClips().find((c) => c.id === 'tp2'));
  assertEqual(HypeAudio.pinnedCue() && HypeAudio.pinnedCue().id, 'tp1', 'logging a play never prunes the current pin, however old');
  store[evKey] = JSON.stringify([pin('tp1', Date.now() + 60000)]);
  HypeAudio.playClip(HypeAudio.listClips().find((c) => c.id === 'tp2'));
  assertEqual(HypeAudio.pinnedCue() && HypeAudio.pinnedCue().id, 'tp1', 'nor a future-dated one');
  store[evKey] = '[]';
})();

// the 2000-event cap keeps the current pin too (keepPin after the count slice)
(function () {
  const evKey = 'hype_audio_events';
  const base = Date.now() - 5 * 86400000;
  const seeded = [{ id: 'pin|tp1|old', type: 'pin', clipId: 'tp1', at: Date.now() - 30 * 86400000, updated_at: Date.now() - 30 * 86400000 }];
  for (let i = 0; i < 2000; i++) seeded.push({ id: 'tp2|play|' + i, type: 'play', clipId: 'tp2', at: base + i, updated_at: base + i });
  store[evKey] = JSON.stringify(seeded);
  HypeAudio.playClip(HypeAudio.listClips().find((c) => c.id === 'tp2'));
  assertEqual(HypeAudio.pinnedCue() && HypeAudio.pinnedCue().id, 'tp1', 'the cap prune never drops the current pin');
  assertEqual(JSON.parse(store[evKey]).length <= 2001, true, 'the capped log stays at most 2001 events (cap + re-added pin)');
  store[evKey] = '[]';
})();

// uploadClipFile rejects a 0-byte file before ever hitting the network --
// neither the signed-URL flow nor the Storage bucket's file_size_limit
// (a maximum only) reject an empty file otherwise.
(async function () {
  store['hype_audio_upload_secret'] = 'test-secret'; // pre-seed so getUploadSecret skips window.prompt
  const result = await HypeAudio.uploadClipFile({ size: 0, name: 'empty.mp3', type: 'audio/mpeg' });
  assertEqual(result.url, null, 'uploadClipFile rejects a 0-byte file');
  assertEqual(typeof result.error === 'string' && result.error.length > 0, true, 'uploadClipFile gives a real error message for a 0-byte file');

  console.log('hype-audio.selfcheck.js: all assertions passed');
})();
