import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeetingObservation } from '../meeting-observation.mjs';
import { MeetingLifecycleRegistry, lifecycleEventMatchesRestartBlock } from '../meeting-lifecycle.mjs';
import { findAmbiguousMeetingProcessIds, selectStartCandidate } from '../capture-policy.mjs';

const PID = 36_380;
const WINDOW_ID = '263506';

function webexBrowserWindow(title, overrides = {}) {
  return createMeetingObservation({
    pid: PID,
    processName: 'chrome.exe',
    title,
    foreground: true,
    windowId: WINDOW_ID,
    ...overrides,
  });
}

const preJoinTitle = 'Get ready to join - Meeting - Webex';
const inMeetingTitle = 'In meeting - Meeting - Webex';
const leftTitle = 'You left the meeting - Webex';

const keyOf = (row) => row.identityKey;

test('Webex pre-join and in-meeting title variants share one HWND-scoped identity', () => {
  const preJoin = webexBrowserWindow(preJoinTitle);
  const active = webexBrowserWindow(inMeetingTitle);

  assert.equal(preJoin.state, 'joining');
  assert.equal(active.state, 'candidate');
  assert.equal(preJoin.identityKey, `webex:browser-window:${PID}:${WINDOW_ID}`);
  assert.equal(active.identityKey, preJoin.identityKey);
  assert.equal(preJoin.durableIdentity, false);
});

test('Webex browser pre-join is tracked but does not start an audio session', () => {
  const registry = new MeetingLifecycleRegistry();
  const result = registry.update([webexBrowserWindow(preJoinTitle)], { now: 1_000 });

  assert.equal(result.snapshot.length, 1);
  assert.equal(result.snapshot[0].state, 'joining');
  assert.equal(result.observations[0].identityKey, `webex:window:${PID}:${WINDOW_ID}`);
  assert.equal(
    selectStartCandidate(result.observations, [], 1_000, keyOf, result.snapshot).candidate,
    null,
  );
});

test('Webex pre-join to in-meeting transition keeps one lifecycle and one session identity', () => {
  const registry = new MeetingLifecycleRegistry();
  const beforeJoin = registry.update([webexBrowserWindow(preJoinTitle)], { now: 1_000 });
  const afterJoin = registry.update([webexBrowserWindow(inMeetingTitle)], { now: 4_000 });

  assert.equal(afterJoin.snapshot.length, 1, 'title transition must not create a second meeting');
  assert.equal(afterJoin.snapshot[0].state, 'candidate');
  assert.equal(afterJoin.snapshot[0].epoch, 1);
  assert.equal(afterJoin.events.length, 1);
  assert.equal(afterJoin.events[0].type, 'state_changed');
  assert.equal(afterJoin.observations[0].identityKey, beforeJoin.observations[0].identityKey);
  assert.equal(afterJoin.observations[0].identityKey, `webex:window:${PID}:${WINDOW_ID}`);
  assert.equal(
    selectStartCandidate(afterJoin.observations, [], 4_000, keyOf, afterJoin.snapshot).candidate?.identityKey,
    `webex:window:${PID}:${WINDOW_ID}`,
  );
});

test('a confirmed leave followed by another Webex call in the same HWND gets a new session epoch', () => {
  const registry = new MeetingLifecycleRegistry();
  const first = registry.update([webexBrowserWindow(inMeetingTitle)], { now: 1_000 });
  const ended = registry.update([webexBrowserWindow(leftTitle)], { now: 2_000 });
  const nextPreJoin = registry.update([webexBrowserWindow('Get ready to join - Call - Webex')], { now: 5_000 });

  assert.equal(ended.snapshot[0].state, 'left');
  assert.equal(nextPreJoin.snapshot.length, 1);
  assert.equal(nextPreJoin.snapshot[0].epoch, 2);
  assert.equal(nextPreJoin.events[0].type, 'rejoined');
  assert.notEqual(nextPreJoin.observations[0].identityKey, first.observations[0].identityKey);
  assert.equal(nextPreJoin.observations[0].identityKey, `webex:window:${PID}:${WINDOW_ID}-call2`);
  assert.equal(
    selectStartCandidate(nextPreJoin.observations, [], 5_000, keyOf, nextPreJoin.snapshot).candidate,
    null,
    'the next call must still wait until Webex enters the meeting',
  );

  const nextActive = registry.update([webexBrowserWindow('In meeting - Call - Webex')], { now: 8_000 });
  assert.equal(nextActive.observations[0].identityKey, nextPreJoin.observations[0].identityKey);
  assert.equal(nextActive.snapshot[0].epoch, 2);
  assert.equal(
    selectStartCandidate(nextActive.observations, [], 8_000, keyOf, nextActive.snapshot).candidate?.identityKey,
    `webex:window:${PID}:${WINDOW_ID}-call2`,
  );
});

test('manual Contexa stop blocks the old Webex call until a fresh pre-join starts the next epoch', () => {
  const registry = new MeetingLifecycleRegistry({ missingGraceMs: 30_000 });
  registry.update([webexBrowserWindow(inMeetingTitle)], { now: 1_000 });
  registry.update([], { now: 5_000 });
  registry.update([], { now: 36_000 });

  const currentSessionKey = `webex:window:${PID}:${WINDOW_ID}`;
  assert.equal(registry.markManuallyEnded(currentSessionKey, { now: 37_000 }), true);

  const oldCallStillVisible = registry.update([webexBrowserWindow(inMeetingTitle)], { now: 38_000 });
  assert.equal(oldCallStillVisible.snapshot[0].state, 'ended');
  assert.equal(oldCallStillVisible.snapshot[0].epoch, 1);
  assert.equal(oldCallStillVisible.events.some((event) => event.type === 'rejoined'), false);
  assert.equal(oldCallStillVisible.observations[0].identityKey, currentSessionKey);

  const nextPreJoin = registry.update([webexBrowserWindow(preJoinTitle)], { now: 40_000 });
  assert.equal(nextPreJoin.snapshot[0].state, 'joining');
  assert.equal(nextPreJoin.snapshot[0].epoch, 2);
  assert.equal(nextPreJoin.events[0].type, 'rejoined');
  assert.equal(nextPreJoin.observations[0].identityKey, `${currentSessionKey}-call2`);
  assert.equal(lifecycleEventMatchesRestartBlock(nextPreJoin.events[0], {
    provider: 'webex', pid: PID, windowId: WINDOW_ID, key: currentSessionKey,
  }), true, 'the confirmed next-call epoch must clear the prior Contexa stop block');
  assert.equal(
    selectStartCandidate(nextPreJoin.observations, [], 40_000, keyOf, nextPreJoin.snapshot).candidate,
    null,
    'the new call still waits until Webex enters the meeting',
  );

  const nextActive = registry.update([webexBrowserWindow('In meeting - Call - Webex')], { now: 43_000 });
  assert.equal(nextActive.observations[0].identityKey, `${currentSessionKey}-call2`);
  assert.equal(nextActive.snapshot[0].epoch, 2);
  assert.equal(
    selectStartCandidate(nextActive.observations, [{ provider: 'webex', pid: PID, windowId: WINDOW_ID, key: currentSessionKey, until: 100_000 }], 43_000, keyOf, nextActive.snapshot).candidate?.identityKey,
    `${currentSessionKey}-call2`,
    'a later call epoch in the same window must not be blocked by the previous call suppression',
  );
});

test('two Webex browser windows in the same PID remain independent and ambiguous', () => {
  const first = webexBrowserWindow(inMeetingTitle, { windowId: '263506' });
  const second = webexBrowserWindow('In meeting - Another meeting - Webex', { windowId: '991122', foreground: false });
  assert.notEqual(first.identityKey, second.identityKey);
  assert.deepEqual(findAmbiguousMeetingProcessIds([first, second]), [PID]);
});
