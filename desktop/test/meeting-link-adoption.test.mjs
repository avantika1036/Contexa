import test from 'node:test';
import assert from 'node:assert/strict';
import { meetingLinkProvider, selectIdleAuthorizedTab } from '../chrome-extension/meeting-link-adoption.mjs';

test('recognizes supported meeting invite links', () => {
  const cases = [
    ['https://meet.google.com/abc-defg-hij', 'google_meet'],
    ['https://meet.google.com/lookup/team-sync', 'google_meet'],
    ['https://us06web.zoom.us/j/1234567890?pwd=redacted', 'zoom'],
    ['https://app.zoom.us/wc/1234567890/join', 'zoom'],
    ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=x', 'teams'],
    ['https://teams.microsoft.com/meet/123456?p=token', 'teams'],
    ['https://teams.microsoft.com/dl/launcher/launcher.html?url=%2Fl%2Fmeetup-join%2F19%253ameeting_abc%2F0', 'teams'],
    ['https://company.webex.com/meet/host.name', 'webex'],
    ['https://company.webex.com/wbxmjs/joinservice/sites/company/meeting/download/abc', 'webex'],
    ['https://company.webex.com/j.php?MTID=abc', 'webex'],
  ];
  for (const [url, provider] of cases) assert.equal(meetingLinkProvider(url), provider, url);
});

test('does not adopt provider homepages, arbitrary routes or non-HTTPS URLs', () => {
  const rejected = [
    'https://meet.google.com/',
    'https://zoom.us/',
    'https://teams.microsoft.com/',
    'https://company.webex.com/',
    'https://zoom.us/profile',
    'http://meet.google.com/abc-defg-hij',
    'https://example.com/abc-defg-hij',
  ];
  for (const url of rejected) assert.equal(meetingLinkProvider(url), null, url);
});

test('prefers an idle authorized tab in the same browser window', () => {
  const entries = [
    { tabId: 1, browserWindowId: 10, portConnected: true, allowMeetingLinkAdoption: true, active: true, lastActivatedAt: 10 },
    { tabId: 2, browserWindowId: 20, portConnected: true, allowMeetingLinkAdoption: true, active: true, lastActivatedAt: 20 },
  ];
  assert.equal(selectIdleAuthorizedTab(entries, { targetWindowId: 20 })?.tabId, 2);
});

test('does not select a tab while any meeting capture is active', () => {
  const entries = [
    { tabId: 1, browserWindowId: 10, portConnected: true, allowMeetingLinkAdoption: true },
  ];
  assert.equal(selectIdleAuthorizedTab(entries, { hasActiveCapture: true }), null);
});

test('ignores disconnected, not-yet-armed, busy and already-adopting tabs', () => {
  const entries = [
    { tabId: 1, portConnected: false, allowMeetingLinkAdoption: true },
    { tabId: 2, portConnected: true, allowMeetingLinkAdoption: false },
    { tabId: 3, portConnected: true, allowMeetingLinkAdoption: true, captureId: 'capture-3' },
    { tabId: 4, portConnected: true, allowMeetingLinkAdoption: true, adopting: true },
  ];
  assert.equal(selectIdleAuthorizedTab(entries), null);
});
