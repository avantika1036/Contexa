const captures = new Map();
let heartbeatTimer = null;

function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

function ensureHeartbeat() {
  if (heartbeatTimer || captures.size === 0) return;
  heartbeatTimer = setInterval(() => {
    void chrome.runtime.sendMessage({ type: 'TAB_AUDIO_HEARTBEAT' }).catch(() => undefined);
  }, 15_000);
}

function clearHeartbeatIfIdle() {
  if (captures.size > 0 || !heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

async function stopCapture(tabId, { notify = false } = {}) {
  const state = captures.get(Number(tabId));
  if (!state) return;
  captures.delete(Number(tabId));
  state.forwardingEnabled = false;
  try { state.workletNode?.disconnect(); } catch { /* best effort */ }
  for (const track of state.mediaStream?.getTracks() || []) track.stop();
  if (state.audioContext && state.audioContext.state !== 'closed') {
    try { await state.audioContext.close(); } catch { /* best effort */ }
  }
  clearHeartbeatIfIdle();
  if (notify) {
    void chrome.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_ENDED', tabId: Number(tabId) }).catch(() => undefined);
  }
}

async function startCapture(streamId, tabId) {
  const id = Number(tabId);
  await stopCapture(id);
  const mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
    },
    video: false,
  });
  const audioContext = new AudioContext();
  await audioContext.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
  const source = audioContext.createMediaStreamSource(mediaStream);
  const workletNode = new AudioWorkletNode(audioContext, 'contexa-tab-pcm', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'max',
    channelInterpretation: 'speakers',
    processorOptions: { targetRate: 48_000, frameSamples: 4_800 },
  });
  const state = { mediaStream, audioContext, workletNode, forwardingEnabled: false };
  captures.set(id, state);
  workletNode.port.onmessage = (event) => {
    if (!state.forwardingEnabled || event.data?.type !== 'pcm' || !(event.data.pcm instanceof ArrayBuffer)) return;
    void chrome.runtime.sendMessage({ type: 'TAB_AUDIO_PCM', tabId: id, data: toBase64(event.data.pcm) })
      .then((result) => {
        if (!result?.ok && !result?.dropped) throw new Error(result?.message || 'The native audio bridge did not accept a PCM frame.');
      })
      .catch((error) => {
        state.forwardingEnabled = false;
        void chrome.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_ERROR', tabId: id, message: error?.message || 'Could not forward meeting-tab audio.' }).catch(() => undefined);
      });
  };
  source.connect(workletNode);
  // Chrome suppresses normal tab playback during tabCapture; pass it through so the user keeps hearing it.
  workletNode.connect(audioContext.destination);
  mediaStream.getAudioTracks().forEach((track) => {
    track.addEventListener('ended', () => { void stopCapture(id, { notify: true }); }, { once: true });
  });
  await audioContext.resume();
  ensureHeartbeat();
  return { ok: true, sampleRate: audioContext.sampleRate, tabId: id };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'OFFSCREEN_START_CAPTURE') {
    startCapture(String(message.streamId || ''), Number(message.tabId))
      .then((result) => sendResponse(result))
      .catch(async (error) => {
        await stopCapture(Number(message.tabId));
        sendResponse({ ok: false, message: error?.message || 'Could not capture this tab.' });
      });
    return true;
  }
  if (message?.type === 'OFFSCREEN_SET_FORWARDING') {
    const state = captures.get(Number(message.tabId));
    if (state) {
      state.forwardingEnabled = Boolean(message.enabled);
      state.workletNode.port.postMessage({ type: 'SET_FORWARDING', enabled: state.forwardingEnabled });
    }
    sendResponse({ ok: true, forwardingEnabled: Boolean(state?.forwardingEnabled) });
    return false;
  }
  if (message?.type === 'OFFSCREEN_STOP_CAPTURE') {
    if (Number.isInteger(Number(message.tabId))) stopCapture(Number(message.tabId)).then(() => sendResponse({ ok: true }));
    else Promise.all([...captures.keys()].map((tabId) => stopCapture(tabId))).then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
