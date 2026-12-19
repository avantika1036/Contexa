import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('Chrome meeting mute state aggregates frames and requires stable unmuted evidence', async () => {
  const source = await readFile(new URL('../chrome-extension/service-worker.js', import.meta.url), 'utf8');
  const workerSource = source.replace(/^import .+\r?\n/m, '')
    + '\nglobalThis.testAuthorizations = authorizations;';
  const listeners = {};
  const makeEvent = (name) => ({
    addListener: (listener) => { listeners[name] = listener; },
  });
  const context = {
    chrome: {
      action: { onClicked: makeEvent('action.onClicked') },
      runtime: { onMessage: makeEvent('runtime.onMessage') },
      tabs: {
        onRemoved: makeEvent('tabs.onRemoved'),
        onActivated: makeEvent('tabs.onActivated'),
        onUpdated: makeEvent('tabs.onUpdated'),
        onAttached: makeEvent('tabs.onAttached'),
      },
      tabCapture: { onStatusChanged: makeEvent('tabCapture.onStatusChanged') },
    },
    console,
    URL,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(workerSource, context);

  const postedMessages = [];
  context.testAuthorizations.set(17, {
    tabId: 17,
    provider: 'google_meet',
    captureId: 'capture-1',
    micFrameReadings: new Map(),
    port: { postMessage: (message) => postedMessages.push(message) },
  });
  const sendMicState = (message, frameId) => {
    let response;
    listeners['runtime.onMessage'](
      {
        type: 'CONTEXTA_MEETING_MIC_STATE',
        provider: 'google_meet',
        ...message,
      },
      { tab: { id: 17 }, frameId, url: 'https://meet.google.com/abc-defg-hij' },
      (value) => { response = value; },
    );
    return response;
  };

  sendMicState({
    state: 'unknown',
    controlsScanned: 7,
    muteLikeControls: 0,
    classifiedStates: 0,
  }, 0);
  assert.equal(postedMessages[0].state, 'unknown');

  const iframeReading = {
    state: 'unmuted',
    controlsScanned: 3,
    muteLikeControls: 1,
    classifiedStates: 1,
  };
  const response = sendMicState(iframeReading, 2);
  assert.equal(response.forwarded, true);
  assert.equal(postedMessages[1].state, 'unknown');
  sendMicState(iframeReading, 2);

  assert.equal(postedMessages.length, 3);
  assert.equal(postedMessages[2].type, 'meeting.mic_state');
  assert.equal(postedMessages[2].captureId, 'capture-1');
  assert.equal(postedMessages[2].tabId, 17);
  assert.equal(postedMessages[2].state, 'unmuted');
  assert.equal(postedMessages[2].controlsScanned, 10);
  assert.equal(postedMessages[2].muteLikeControls, 1);
  assert.equal(postedMessages[2].classifiedStates, 1);

  sendMicState({
    state: 'muted',
    controlsScanned: 3,
    muteLikeControls: 1,
    classifiedStates: 1,
  }, 3);
  assert.equal(postedMessages[3].state, 'unknown');
});
