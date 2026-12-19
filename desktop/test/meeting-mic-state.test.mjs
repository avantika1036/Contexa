import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyMeetingMicState,
  getFreshMeetingMicState,
  updateMeetingMicState,
  isZoomDesktopCapture,
  shouldTrackMeetingMicState,
  isMeetingMicCaptureAllowed,
  getMeetingMicDisplayState,
} from '../meeting-mic-state.mjs';
import { SampleQueue } from '../sample-queue.mjs';

test('classifies only unambiguous meeting microphone controls', () => {
  assert.equal(classifyMeetingMicState(['Unmute microphone']), 'muted');
  assert.equal(classifyMeetingMicState(['Mute my audio']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Turn on microphone']), 'muted');
  assert.equal(classifyMeetingMicState(['Turn off microphone']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Mute (Ctrl+Shift+M)']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Turn off microphone · Ctrl + D']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Enable microphone']), 'muted');
  assert.equal(classifyMeetingMicState(['Disable microphone']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Click to unmute']), 'muted');
  assert.equal(classifyMeetingMicState(['Click to mute my microphone']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Mute microphone.']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Microphone is off']), 'muted');
  assert.equal(classifyMeetingMicState(['Microphone is enabled']), 'unmuted');
  assert.equal(classifyMeetingMicState(['You are unmuted']), 'unmuted');
  assert.equal(classifyMeetingMicState(['Mute, currently unmuted, Alt+A, Noise removal is on. Mute my audio (Alt+A)']), 'unmuted');
  assert.equal(classifyMeetingMicState(['The meeting control reports that I am currently muted.']), 'muted');
  assert.equal(classifyMeetingMicState(['Mute all']), 'unknown');
  assert.equal(classifyMeetingMicState(['Mute', 'Unmute']), 'unknown');
  assert.equal(classifyMeetingMicState([]), 'unknown');
});

test('microphone forwarding requires a fresh verified unmuted state', () => {
  const capture = { meetingAppMuteState: 'unmuted', meetingAppMuteStateUpdatedAt: 6000 };
  assert.equal(getFreshMeetingMicState(capture, 9000), 'unmuted');
  assert.equal(getFreshMeetingMicState(capture, 10_001), 'unknown');
  assert.equal(getFreshMeetingMicState({ meetingAppMuteState: 'muted' }, 9000), 'muted');
  assert.equal(getFreshMeetingMicState(null, 9000), 'unknown');
});

test('muted or unknown state immediately discards queued microphone samples', () => {
  const micQueue = new SampleQueue(100);
  micQueue.push(Int16Array.from([1, 2, 3]));
  const capture = { micQueue };
  assert.equal(updateMeetingMicState(capture, 'muted', 100), 'muted');
  assert.equal(micQueue.totalSamples, 0);
  assert.equal(micQueue.droppedSamples, 3);
  micQueue.push(Int16Array.from([4, 5]));
  assert.equal(updateMeetingMicState(capture, 'unknown', 200), 'unknown');
  assert.equal(micQueue.totalSamples, 0);
});


test('Zoom Desktop defers mute tracking while Zoom Web remains mute-gated', () => {
  const zoomDesktop = {
    provider: 'zoom',
    browserTabCaptureOnly: false,
    meetingAppMuteState: 'unknown',
  };
  assert.equal(isZoomDesktopCapture(zoomDesktop), true);
  assert.equal(shouldTrackMeetingMicState(zoomDesktop), false);
  assert.equal(isMeetingMicCaptureAllowed(zoomDesktop), true);
  assert.equal(getMeetingMicDisplayState(zoomDesktop), 'not_tracked');

  const zoomWeb = {
    provider: 'zoom',
    browserTabCaptureOnly: true,
    meetingAppMuteState: 'unknown',
  };
  assert.equal(isZoomDesktopCapture(zoomWeb), false);
  assert.equal(shouldTrackMeetingMicState(zoomWeb), true);
  assert.equal(isMeetingMicCaptureAllowed(zoomWeb), false);
  assert.equal(getMeetingMicDisplayState(zoomWeb), 'unknown');
});

test('Teams and Webex Desktop keep the existing verified-unmuted requirement', () => {
  for (const provider of ['teams', 'webex']) {
    const capture = { provider, browserTabCaptureOnly: false, meetingAppMuteState: 'unknown' };
    assert.equal(shouldTrackMeetingMicState(capture), true);
    assert.equal(isMeetingMicCaptureAllowed(capture), false);
    capture.meetingAppMuteState = 'unmuted';
    capture.meetingAppMuteStateUpdatedAt = Date.now();
    assert.equal(isMeetingMicCaptureAllowed(capture), true);
  }
});
