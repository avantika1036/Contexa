import test from 'node:test';
import assert from 'node:assert/strict';
import { detectProviderWindow } from '../providers/index.mjs';
import { createMeetingObservation } from '../meeting-observation.mjs';

test('Zoom browser personal meeting room titles are recognized without Zoom branding', () => {
  const title = "Host's Personal Meeting Room - Google Chrome";
  const match = detectProviderWindow('chrome', title);

  assert.ok(match);
  assert.equal(match.provider, 'zoom');
  assert.equal(match.source, 'browser_window');
  assert.equal(match.rule, 'zoom_browser_personal_meeting_room');
  assert.equal(match.confidence, 'medium');
  assert.equal(match.meetingId, undefined);

  const observation = createMeetingObservation({
    processName: 'chrome',
    pid: 36380,
    windowId: '263506',
    title,
    foreground: true,
  });

  assert.ok(observation);
  assert.equal(observation.provider, 'zoom');
  assert.equal(observation.state, 'candidate');
  assert.equal(observation.source, 'browser_window');
  assert.equal(observation.durableIdentity, false);

  // This title-only evidence must not classify native helper windows or unrelated pages.
  assert.equal(detectProviderWindow('Zoom', title), null);
  assert.equal(detectProviderWindow('notepad', title), null);
  assert.equal(detectProviderWindow('chrome', 'Personal Meeting Room - Zoom Settings'), null);
});
