import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { encodeJsonFrame, JsonFrameDecoder } from '../native-host/protocol.mjs';
import {
  canAttachAuthorizedTab,
  createTabAudioBridge,
  providerForMeetingTabUrl,
  validateTabCaptureRequest,
} from '../tab-audio-bridge.mjs';

function readFrames(socket) {
  const decoder = new JsonFrameDecoder({ maxFrameBytes: 128 * 1024 });
  const queued = [];
  const waiters = [];
  socket.on('data', (chunk) => {
    for (const message of decoder.push(chunk)) {
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(message);
      else queued.push(message);
    }
  });
  socket.on('error', (error) => {
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  });
  return {
    next(timeoutMs = 1500) {
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for native bridge frame.'));
        }, timeoutMs);
        const waiter = {
          resolve(value) { clearTimeout(timer); resolve(value); },
          reject(error) { clearTimeout(timer); reject(error); },
        };
        waiters.push(waiter);
      });
    },
  };
}

async function connectBridge(port) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return { socket, reader: readFrames(socket) };
}

const baseCapture = (overrides = {}) => ({
  meetingId: 'meeting-1',
  sessionKey: 'meet:abc-defg-hij',
  stopping: false,
  processName: 'chrome.exe',
  processId: 4321,
  provider: 'google_meet',
  title: 'Design Sync - Google Chrome',
  windowId: 515,
  chromeTabCaptureOnly: true,
  appQueue: { pushed: [], push(samples) { this.pushed.push(samples); } },
  micQueue: {
    cleared: 0,
    clear() { this.cleared += 1; },
  },
  tabAudioSource: null,
  tabAudioStatus: 'waiting_for_authorization',
  ...overrides,
});

const basePayload = () => ({
  type: 'tab.authorize',
  tabId: 17,
  browserWindowId: 4,
  url: 'https://meet.google.com/abc-defg-hij',
  title: 'Design Sync',
  active: true,
});

test('provider URL matching only admits supported HTTPS meeting domains', () => {
  assert.equal(providerForMeetingTabUrl('https://meet.google.com/abc-defg-hij'), 'google_meet');
  assert.equal(providerForMeetingTabUrl('https://app.zoom.us/wc/123/join'), 'zoom');
  assert.equal(providerForMeetingTabUrl('https://teams.microsoft.com/v2'), 'teams');
  assert.equal(providerForMeetingTabUrl('https://cisco.webex.com/meet/room'), 'webex');
  assert.equal(providerForMeetingTabUrl('http://meet.google.com/abc-defg-hij'), null);
  assert.equal(providerForMeetingTabUrl('https://example.com/meet'), null);
});

test('one-time authorization initially binds provider, browser PID, tab identity and native window', () => {
  const capture = baseCapture();
  assert.equal(validateTabCaptureRequest({ capture, payload: basePayload(), browserPid: 4321 }).ok, true);
  assert.equal(validateTabCaptureRequest({
    capture,
    payload: { ...basePayload(), title: 'Jane Doe is presenting - Google Meet', url: 'https://meet.google.com/abc-defg-hij' },
    browserPid: 4321,
  }).ok, true);
  assert.equal(validateTabCaptureRequest({ capture, payload: basePayload(), browserPid: 9999 }).code, 'browser_process_mismatch');
  assert.equal(validateTabCaptureRequest({ capture, payload: { ...basePayload(), url: 'https://app.zoom.us/wc/123/join' }, browserPid: 4321 }).code, 'provider_mismatch');
  assert.equal(validateTabCaptureRequest({
    capture: baseCapture({
      provider: 'teams',
      title: 'Auto · Meeting join | Microsoft Teams meeting and 5 more pages - Personal - Microsoft Edge',
    }),
    payload: {
      ...basePayload(),
      url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
      title: 'Auto · Meeting join | Microsoft Teams meeting | Microsoft Teams',
    },
    browserPid: 4321,
  }).ok, true);
  assert.equal(validateTabCaptureRequest({
    capture: baseCapture({
      provider: 'teams',
      title: 'Auto · Meeting join | Microsoft Teams meeting and 5 more pages - Personal - Microsoft Edge',
    }),
    payload: {
      ...basePayload(),
      url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
      title: 'Different Meeting | Microsoft Teams',
    },
    browserPid: 4321,
  }).ok, true);
  assert.equal(validateTabCaptureRequest({
    capture: baseCapture({ provider: 'teams', title: 'Meeting | Microsoft Teams' }),
    payload: {
      ...basePayload(),
      url: 'https://teams.microsoft.com/v2/',
      title: 'Different Meeting | Microsoft Teams',
    },
    browserPid: 4321,
  }).ok, true);
  assert.equal(validateTabCaptureRequest({
    capture: baseCapture({
      provider: 'teams',
      title: 'Auto · Meeting join | Microsoft Teams meeting and 5 more pages - Personal - Microsoft Edge',
    }),
    payload: {
      ...basePayload(),
      active: false,
      url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
      title: 'Different Meeting | Microsoft Teams',
    },
    browserPid: 4321,
  }).code, 'tab_title_mismatch');
  assert.equal(validateTabCaptureRequest({
    capture: baseCapture({ provider: 'teams', title: 'Meeting join | Microsoft Teams meeting' }),
    payload: {
      ...basePayload(),
      active: false,
      url: 'https://teams.microsoft.com/v2',
      title: 'Different Meeting | Microsoft Teams',
    },
    browserPid: 4321,
  }).code, 'tab_title_mismatch');
  assert.equal(validateTabCaptureRequest({
    capture,
    payload: { ...basePayload(), url: 'https://meet.google.com/xyz-abcd-efg' },
    browserPid: 4321,
  }).code, 'meeting_identity_mismatch');
  assert.equal(validateTabCaptureRequest({
    capture: { ...capture, sessionKey: null },
    payload: { ...basePayload(), title: 'Other meeting', url: 'https://meet.google.com/' },
    browserPid: 4321,
  }).code, 'tab_title_mismatch');
  assert.equal(validateTabCaptureRequest({ capture, payload: { ...basePayload(), tabId: -1 }, browserPid: 4321 }).code, 'invalid_tab_metadata');
});

test('authorization can only attach to the same Chrome PID and native browser window while its tab is active', () => {
  const authorization = { provider: 'google_meet', tabId: 17, browserWindowId: 4, nativeWindowId: 515, active: true };
  assert.equal(canAttachAuthorizedTab({ authorization, capture: baseCapture({ meetingId: 'meeting-2' }), browserPid: 4321 }), true);
  assert.equal(canAttachAuthorizedTab({ authorization, capture: baseCapture({ windowId: 777 }), browserPid: 4321 }), false);
  assert.equal(canAttachAuthorizedTab({ authorization, capture: baseCapture({ processId: 8888 }), browserPid: 4321 }), false);
  assert.equal(canAttachAuthorizedTab({ authorization: { ...authorization, active: false }, capture: baseCapture(), browserPid: 4321 }), false);
  assert.equal(canAttachAuthorizedTab({ authorization, capture: baseCapture({ provider: 'zoom' }), browserPid: 4321 }), false);
});

test('authorized tab stays alive across meetings while PCM forwarding is gated by the active meeting session', async (t) => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'contexa-tab-audio-'));
  let capture = baseCapture();
  const statuses = [];
  const bridge = await createTabAudioBridge({
    getCapture: () => capture,
    onStatus: (event) => statuses.push(event),
    dataDirectory,
  });
  bridge.setMeetingState({ active: true, meetingId: 'meeting-1', provider: 'google_meet' });
  t.after(async () => {
    await bridge.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const config = JSON.parse(await readFile(bridge.configPath, 'utf8'));
  const { socket, reader } = await connectBridge(bridge.port);
  t.after(() => socket.destroy());

  socket.write(encodeJsonFrame({
    type: 'host.hello', token: config.token,
    extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/',
    browserPid: 4321, protocolVersion: 1,
  }));
  assert.equal((await reader.next()).type, 'host.ready');
  const initialMeetingState = await reader.next();
  assert.equal(initialMeetingState.type, 'meeting.state');
  assert.equal(initialMeetingState.active, true);

  socket.write(encodeJsonFrame(basePayload()));
  const authorized = await reader.next();
  assert.equal(authorized.type, 'tab.authorized');
  assert.ok(authorized.authorizationId);
  assert.equal(authorized.persistence, 'current_chrome_and_desktop_session');
  const firstAttach = await reader.next();
  assert.equal(firstAttach.type, 'capture.attach');
  assert.ok(firstAttach.captureId);
  assert.equal(capture.tabAudioStatus, 'connected');
  assert.equal(capture.tabAudioSource.tabId, 17);
  const clearsBeforeMute = capture.micQueue.cleared;

  socket.write(encodeJsonFrame({
    type: 'meeting.mic_state', captureId: firstAttach.captureId,
    tabId: 999, provider: 'google_meet', state: 'unmuted',
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capture.meetingAppMuteState, 'unknown');

  socket.write(encodeJsonFrame({
    type: 'meeting.mic_state', captureId: firstAttach.captureId,
    tabId: 17, provider: 'google_meet', state: 'muted',
    controlsScanned: 18, muteLikeControls: 1, classifiedStates: 1,
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capture.meetingAppMuteState, 'muted');
  assert.deepEqual(capture.meetingMicDiagnostics, {
    controlsScanned: 18, muteLikeControls: 1, classifiedStates: 1,
  });
  assert.equal(capture.micQueue.cleared, clearsBeforeMute + 1);
  const firstMuteUpdateAt = capture.meetingAppMuteStateUpdatedAt;
  socket.write(encodeJsonFrame({
    type: 'meeting.mic_state', captureId: firstAttach.captureId,
    tabId: 17, provider: 'google_meet', state: 'muted',
    controlsScanned: 18, muteLikeControls: 1, classifiedStates: 1,
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(capture.meetingAppMuteStateUpdatedAt > firstMuteUpdateAt);
  assert.deepEqual(
    statuses.filter((event) => event.status === 'meeting_mic_state').map((event) => event.state),
    ['muted'],
  );
  socket.write(encodeJsonFrame({
    type: 'meeting.mic_state', captureId: firstAttach.captureId,
    tabId: 17, provider: 'google_meet', state: 'unmuted',
    controlsScanned: 18, muteLikeControls: 1, classifiedStates: 1,
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capture.meetingAppMuteState, 'unmuted');
  assert.deepEqual(
    statuses.filter((event) => event.status === 'meeting_mic_state').map((event) => event.state),
    ['muted', 'unmuted'],
  );

  const pcm = Buffer.alloc(8);
  pcm.writeInt16LE(1200, 0);
  pcm.writeInt16LE(-1200, 2);
  pcm.writeInt16LE(2400, 4);
  pcm.writeInt16LE(-2400, 6);
  socket.write(encodeJsonFrame({
    type: 'audio.chunk', captureId: firstAttach.captureId,
    format: 's16le', sampleRate: 48_000, channels: 1, data: pcm.toString('base64'),
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capture.appQueue.pushed.length, 1);
  assert.deepEqual([...capture.appQueue.pushed[0]], [1200, -1200, 2400, -2400]);

  bridge.stopMeeting('meeting-1', 'Meeting ended from the Contexa workspace', { allowNextMeeting: true });
  const paused = await reader.next();
  assert.equal(paused.type, 'capture.pause');
  assert.equal(paused.allowNextMeeting, true);
  bridge.setMeetingState({ active: false, allowNextMeeting: true });
  const desktopStopped = await reader.next();
  assert.equal(desktopStopped.type, 'meeting.state');
  assert.equal(desktopStopped.active, false);
  assert.equal(desktopStopped.allowNextMeeting, true);
  assert.equal(capture.tabAudioSource, null);
  assert.equal(capture.tabAudioStatus, 'authorized_waiting');
  assert.equal(capture.meetingAppMuteState, 'unknown');

  // Silence/out-of-meeting PCM is not accepted while no capture ID is attached.
  socket.write(encodeJsonFrame({
    type: 'audio.chunk', captureId: firstAttach.captureId,
    format: 's16le', sampleRate: 48_000, channels: 1, data: pcm.toString('base64'),
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capture.appQueue.pushed.length, 1);

  // The next meeting in the same detected Chrome window is attached without a new authorization.
  capture = baseCapture({ meetingId: 'meeting-2', title: 'Planning Sync - Google Chrome' });
  assert.equal(bridge.attachCurrentMeeting(), true);
  const secondAttach = await reader.next();
  assert.equal(secondAttach.type, 'capture.attach');
  assert.notEqual(secondAttach.captureId, firstAttach.captureId);

  socket.write(encodeJsonFrame({
    type: 'audio.chunk', captureId: secondAttach.captureId,
    format: 's16le', sampleRate: 48_000, channels: 1, data: pcm.toString('base64'),
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capture.appQueue.pushed.length, 1);

  bridge.stopMeeting('meeting-2');
  const secondPaused = await reader.next();
  assert.equal(secondPaused.type, 'capture.pause');
  assert.equal(secondPaused.allowNextMeeting, false);

  // A different tab becoming active in the same Chrome window is not auto-attached.
  socket.write(encodeJsonFrame({
    type: 'tab.update', tabId: 17, browserWindowId: 4,
    provider: 'google_meet', url: 'https://meet.google.com/abc-defg-hij', title: 'Design Sync', active: false,
  }));
  assert.equal((await reader.next()).type, 'tab.updated');
  capture = baseCapture({ meetingId: 'meeting-3', title: 'Another Meeting - Google Chrome' });
  assert.equal(bridge.attachCurrentMeeting(), false);

  // Returning to the authorized tab allows the next session to attach automatically.
  socket.write(encodeJsonFrame({
    type: 'tab.update', tabId: 17, browserWindowId: 4,
    provider: 'google_meet', url: 'https://meet.google.com/next-call', title: 'Another Meeting', active: true,
  }));
  const thirdAttach = await reader.next();
  assert.equal(thirdAttach.type, 'capture.attach');
  assert.ok(statuses.some((event) => event.status === 'connected'));
  assert.ok(statuses.some((event) => event.status === 'paused'));
});


test('multiple explicitly authorized tabs remain separate and only the active matching tab attaches', async (t) => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'contexa-tab-audio-multi-'));
  let capture = baseCapture();
  const bridge = await createTabAudioBridge({ getCapture: () => capture, dataDirectory });
  bridge.setMeetingState({ active: true, meetingId: 'meeting-1', provider: 'google_meet' });
  t.after(async () => {
    await bridge.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const config = JSON.parse(await readFile(bridge.configPath, 'utf8'));

  const first = await connectBridge(bridge.port);
  t.after(() => first.socket.destroy());
  first.socket.write(encodeJsonFrame({
    type: 'host.hello', token: config.token,
    extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/',
    browserPid: 4321, protocolVersion: 1,
  }));
  assert.equal((await first.reader.next()).type, 'host.ready');
  const initialState = await first.reader.next();
  assert.equal(initialState.type, 'meeting.state');
  assert.equal(initialState.active, true);
  first.socket.write(encodeJsonFrame(basePayload()));
  assert.equal((await first.reader.next()).type, 'tab.authorized');
  assert.equal((await first.reader.next()).type, 'capture.attach');

  // The first tab becomes backgrounded when the second tab is selected.
  first.socket.write(encodeJsonFrame({
    type: 'tab.update', tabId: 17, browserWindowId: 4,
    provider: 'google_meet', url: 'https://meet.google.com/abc-defg-hij', title: 'Design Sync', active: false,
  }));
  assert.equal((await first.reader.next()).type, 'tab.updated');

  const second = await connectBridge(bridge.port);
  t.after(() => second.socket.destroy());
  second.socket.write(encodeJsonFrame({
    type: 'host.hello', token: config.token,
    extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/',
    browserPid: 4321, protocolVersion: 1,
  }));
  assert.equal((await second.reader.next()).type, 'host.ready');
  const secondInitialState = await second.reader.next();
  assert.equal(secondInitialState.type, 'meeting.state');
  assert.equal(secondInitialState.active, true);
  second.socket.write(encodeJsonFrame({
    ...basePayload(), tabId: 18, browserWindowId: 4,
  }));
  assert.equal((await second.reader.next()).type, 'tab.authorized');

  bridge.stopMeeting('meeting-1');
  assert.equal((await first.reader.next()).type, 'capture.pause');
  capture = baseCapture({ meetingId: 'meeting-2', title: 'Design Sync - Google Chrome' });
  assert.equal(bridge.attachCurrentMeeting(), true);
  const secondAttach = await second.reader.next();
  assert.equal(secondAttach.type, 'capture.attach');
  assert.equal(capture.tabAudioSource.tabId, 18);

  // Navigating the authorized tab outside a supported provider closes the PCM gate.
  second.socket.write(encodeJsonFrame({
    type: 'tab.update', tabId: 18, browserWindowId: 4,
    provider: null, url: 'https://example.com/', title: 'Example', active: true,
  }));
  assert.equal((await second.reader.next()).type, 'capture.pause');
  assert.equal(capture.tabAudioSource, null);
});

test('bridge rejects unauthenticated native hosts', async (t) => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'contexa-tab-audio-auth-'));
  const bridge = await createTabAudioBridge({ getCapture: () => baseCapture(), dataDirectory });
  t.after(async () => {
    await bridge.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const { socket, reader } = await connectBridge(bridge.port);
  t.after(() => socket.destroy());
  socket.write(encodeJsonFrame({
    type: 'host.hello', token: 'wrong-token',
    extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/',
    browserPid: 4321, protocolVersion: 1,
  }));
  assert.equal((await reader.next()).code, 'bridge_authentication_failed');
});
