import { meetingLinkProvider, selectIdleAuthorizedTab } from './meeting-link-adoption.mjs';

const NATIVE_HOST = 'com.contexa.meeting_audio';
const HOST_READY_TIMEOUT_MS = 10_000;
const AUTHORIZATION_TIMEOUT_MS = 10_000;
const MAX_AUTHORIZED_TABS = 8;
const MIC_STATE_FRAME_TTL_MS = 2500;

// Each authorization lasts only for the current Chrome and Contexa session. While
// both remain open, an authorized tab can be reused without another gesture per call.
const authorizations = new Map();
const startingTabs = new Set();
const stoppingTabs = new Set();
const pendingMeetingTabs = new Map();
const adoptionInProgress = new Set();

function setBadge(tabId, text, color, title) {
  void chrome.action.setBadgeText({ tabId, text });
  if (color) void chrome.action.setBadgeBackgroundColor({ tabId, color });
  if (title) void chrome.action.setTitle({ tabId, title });
}

function providerForUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  const matches = (domain) => host === domain || host.endsWith(`.${domain}`);
  if (matches('meet.google.com')) return 'google_meet';
  if (matches('zoom.us')) return 'zoom';
  if (matches('teams.microsoft.com') || matches('teams.live.com') || matches('teams.cloud.microsoft')) return 'teams';
  if (matches('webex.com')) return 'webex';
  return null;
}

function boundedControlCount(value) {
  const count = Number(value);
  return Number.isSafeInteger(count) ? Math.max(0, Math.min(10_000, count)) : 0;
}

function aggregateMicState(entry) {
  const now = Date.now();
  for (const [frameId, reading] of entry.micFrameReadings) {
    if (now - reading.receivedAt > MIC_STATE_FRAME_TTL_MS) entry.micFrameReadings.delete(frameId);
  }
  const readings = [...entry.micFrameReadings.values()];
  const candidates = readings.filter((reading) => reading.muteLikeControls > 0);
  const states = new Set(candidates.map((reading) => reading.state));
  const hasUnknownCandidate = candidates.some((reading) =>
    reading.classifiedStates !== 1 || !['muted', 'unmuted'].includes(reading.state));
  let state = 'unknown';
  if (candidates.length > 0 && !hasUnknownCandidate && states.size === 1) {
    const candidateState = [...states][0];
    if (candidateState === 'muted' || candidates.every((reading) => reading.stableReports >= 2)) {
      state = candidateState;
    }
  }
  return {
    state,
    controlsScanned: readings.reduce((total, reading) => Math.min(10_000, total + reading.controlsScanned), 0),
    muteLikeControls: candidates.reduce((total, reading) => Math.min(10_000, total + reading.muteLikeControls), 0),
    classifiedStates: candidates.reduce((total, reading) => Math.min(10_000, total + reading.classifiedStates), 0),
  };
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [offscreenUrl] });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Keep explicitly authorized meeting-tab streams available across meetings in those tabs; forward PCM only while Contexa has a matching active meeting session.',
  });
}

function waitForPortMessage(port, expected, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => cleanup(() => reject(new Error(`Timed out waiting for ${expected.join(' or ')} from Contexa Desktop.`))), timeoutMs);
    const onMessage = (message) => {
      if (expected.includes(message?.type)) cleanup(() => resolve(message));
      else if (message?.type === 'host.error' || message?.type === 'tab.authorization_rejected' || message?.type === 'capture.error') {
        cleanup(() => reject(new Error(message.message || 'Contexa rejected tab audio authorization.')));
      }
    };
    const onDisconnect = () => cleanup(() => reject(new Error(chrome.runtime.lastError?.message || 'Contexa native host disconnected.')));
    function cleanup(done) {
      clearTimeout(timeout);
      port.onMessage.removeListener(onMessage);
      port.onDisconnect.removeListener(onDisconnect);
      done();
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
  });
}

function updateBadgeForTab(entry) {
  if (entry.captureId) {
    setBadge(entry.tabId, 'LIVE', '#16794b', 'Meeting-tab audio is live. Authorization lasts for this Chrome and Contexa session; click to revoke.');
  } else {
    setBadge(entry.tabId, 'ARMED', '#2563eb', 'Tab authorized for this Chrome and Contexa session. Future meetings in this tab connect automatically; restarts require authorization again. Click to revoke.');
  }
}

async function connectNativeHost(entry) {
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  entry.port = port;
  port.onMessage.addListener((message) => onNativeMessage(entry.tabId, message));
  port.onDisconnect.addListener(() => onNativeDisconnect(entry.tabId));
  const ready = await waitForPortMessage(port, ['host.ready'], HOST_READY_TIMEOUT_MS);
  if (ready.protocolVersion !== 1) throw new Error('The Contexa native host protocol version is incompatible.');
  entry.portConnected = true;
  return port;
}

async function startAuthorization(tab) {
  if (!tab || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId)) throw new Error('Chrome did not provide a valid active tab.');
  if (authorizations.has(tab.id) || startingTabs.has(tab.id)) return;
  if (authorizations.size + startingTabs.size >= MAX_AUTHORIZED_TABS) {
    throw new Error(`Contexa can keep up to ${MAX_AUTHORIZED_TABS} meeting tabs authorized. Revoke a tab you no longer use first.`);
  }
  const provider = providerForUrl(tab.url);
  if (!provider) throw new Error('Open a supported Google Meet, Zoom, Teams or Webex meeting tab first.');

  startingTabs.add(tab.id);
  setBadge(tab.id, '…', '#856404', 'Contexa is authorizing this meeting tab');
  let port = null;
  try {
    // Chrome requires this to run from the user gesture that invoked the extension.
    // The stream remains alive across navigations in this same tab until revoked/closed.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    await ensureOffscreenDocument();
    const offscreenStart = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START_CAPTURE', streamId, tabId: tab.id,
    });
    if (!offscreenStart?.ok) throw new Error(offscreenStart?.message || 'The offscreen tab-audio processor could not start.');

    pendingMeetingTabs.delete(tab.id);
    const entry = {
      tabId: tab.id,
      browserWindowId: tab.windowId,
      provider,
      url: tab.url,
      title: tab.title || '',
      active: true,
      lastActivatedAt: Date.now(),
      portConnected: false,
      allowMeetingLinkAdoption: false,
      desktopMeetingActive: false,
      adopting: false,
      authorizationId: null,
      captureId: null,
      port: null,
      micFrameReadings: new Map(),
    };
    authorizations.set(tab.id, entry);
    port = await connectNativeHost(entry);
    const authorized = waitForPortMessage(port, ['tab.authorized'], AUTHORIZATION_TIMEOUT_MS);
    port.postMessage({
      type: 'tab.authorize',
      provider,
      tabId: tab.id,
      browserWindowId: tab.windowId,
      url: tab.url,
      title: tab.title || '',
      active: true,
    });
    const result = await authorized;
    entry.authorizationId = result.authorizationId;
    try {
      await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
        files: ['meeting-mic-state.js'],
      });
    } catch (error) {
      console.warn(`[Contexa] Could not inspect the meeting mute control in tab ${tab.id}:`, error?.message || error);
    }
    updateBadgeForTab(entry);
    console.info(`[Contexa] Persistent tab authorization active for ${provider}, tab=${tab.id}.`);
  } catch (error) {
    const failedEntry = authorizations.get(tab.id);
    authorizations.delete(tab.id);
    try { (port || failedEntry?.port)?.disconnect(); } catch { /* best effort */ }
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_CAPTURE', tabId: tab.id }).catch(() => undefined);
    const reason = error instanceof Error ? error.message : String(error);
    setBadge(tab.id, '!', '#b42318', `Authorization failed: ${reason}`.slice(0, 200));
    throw error;
  } finally {
    startingTabs.delete(tab.id);
  }
}

async function stopAuthorization(tabId, reason = 'user_revoked', { hostShutdown = false } = {}) {
  if (stoppingTabs.has(tabId)) return;
  const entry = authorizations.get(tabId);
  if (!entry) return;
  stoppingTabs.add(tabId);
  pendingMeetingTabs.delete(tabId);
  entry.captureId = null;
  try {
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_FORWARDING', tabId, enabled: false }).catch(() => undefined);
    if (entry.port && !hostShutdown) {
      const revoked = waitForPortMessage(entry.port, ['tab.revoked'], 1000).catch(() => null);
      try { entry.port.postMessage({ type: 'tab.revoke', reason }); } catch { /* best effort */ }
      await revoked;
    }
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_CAPTURE', tabId }).catch(() => undefined);
    try { entry.port?.disconnect(); } catch { /* best effort */ }
  } finally {
    authorizations.delete(tabId);
    entry.portConnected = false;
    stoppingTabs.delete(tabId);
    setBadge(tabId, '', null, 'Authorize this meeting tab once for automatic Contexa audio');
  }
}


function hasActiveAuthorizedCapture() {
  return [...authorizations.values()].some((entry) => Boolean(entry.captureId) || Boolean(entry.desktopMeetingActive));
}

async function tryAdoptMeetingTab(tabId, tabSnapshot = null) {
  const numericTabId = Number(tabId);
  if (!Number.isInteger(numericTabId) || authorizations.has(numericTabId) || startingTabs.has(numericTabId) || adoptionInProgress.has(numericTabId)) return false;
  let candidate = tabSnapshot?.id === numericTabId ? tabSnapshot : null;
  try {
    candidate ||= await chrome.tabs.get(numericTabId);
  } catch {
    pendingMeetingTabs.delete(numericTabId);
    return false;
  }
  const provider = meetingLinkProvider(candidate.url);
  if (!provider) {
    pendingMeetingTabs.delete(numericTabId);
    return false;
  }
  pendingMeetingTabs.set(numericTabId, {
    tabId: numericTabId,
    provider,
    windowId: candidate.windowId,
    url: candidate.url,
    active: Boolean(candidate.active),
    lastSeenAt: Date.now(),
  });
  while (pendingMeetingTabs.size > 24) {
    const oldestTabId = [...pendingMeetingTabs.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0]?.tabId;
    if (!Number.isInteger(oldestTabId)) break;
    pendingMeetingTabs.delete(oldestTabId);
  }
  if (!candidate.active) return false;

  const entries = [...authorizations.values()].map((entry) => ({ ...entry, portConnected: Boolean(entry.port && entry.portConnected) }));
  const target = selectIdleAuthorizedTab(entries, {
    targetWindowId: Number.isInteger(candidate.windowId) ? candidate.windowId : null,
    hasActiveCapture: hasActiveAuthorizedCapture(),
  });
  if (!target) return false;
  const liveTarget = authorizations.get(target.tabId);
  if (!liveTarget) return false;

  adoptionInProgress.add(numericTabId);
  liveTarget.adopting = true;
  liveTarget.allowMeetingLinkAdoption = false;
  liveTarget.pendingAdoptionTabId = numericTabId;
  setBadge(numericTabId, '→', '#2563eb', 'Contexa is moving this meeting invitation into your already-authorized audio tab.');
  setBadge(liveTarget.tabId, 'OPEN', '#2563eb', 'Contexa is opening the invitation in this already-authorized tab.');
  let adopted = false;
  try {
    // Re-read both tabs immediately before navigating. Never log the full meeting URL,
    // which can contain meeting IDs, passcodes, or invitation tokens.
    const latestCandidate = await chrome.tabs.get(numericTabId);
    const latestProvider = meetingLinkProvider(latestCandidate.url);
    if (!latestCandidate.active || latestProvider !== provider) return false;
    const targetTab = await chrome.tabs.get(liveTarget.tabId);
    if (targetTab.id === numericTabId || !authorizations.has(liveTarget.tabId) || !liveTarget.portConnected || !liveTarget.port) return false;

    if (targetTab.windowId !== latestCandidate.windowId) {
      await chrome.windows.update(targetTab.windowId, { focused: true });
    }
    // Chrome maintains tabCapture across navigation in the same tab. Reuse that
    // authorized tab so the user's new-tab invitation does not require another click.
    await chrome.tabs.update(liveTarget.tabId, { url: latestCandidate.url, active: true });
    await chrome.tabs.remove(numericTabId).catch(() => undefined);
    pendingMeetingTabs.delete(numericTabId);
    console.info(`[Contexa] Adopted a new ${provider} meeting-link tab into authorized tab ${liveTarget.tabId}; invitation URL omitted.`);

    // If the destination never becomes a meeting session, make the tab available
    // for another invitation instead of permanently locking the authorization.
    adopted = true;
    setTimeout(() => {
      if (liveTarget.pendingAdoptionTabId !== numericTabId || liveTarget.captureId) return;
      liveTarget.pendingAdoptionTabId = null;
      liveTarget.adopting = false;
      liveTarget.allowMeetingLinkAdoption = true;
      updateBadgeForTab(liveTarget);
    }, 60_000);
    return true;
  } catch (error) {
    console.warn('[Contexa] Could not adopt the new meeting tab:', error?.message || error);
    liveTarget.pendingAdoptionTabId = null;
    liveTarget.adopting = false;
    liveTarget.allowMeetingLinkAdoption = true;
    updateBadgeForTab(liveTarget);
    return false;
  } finally {
    adoptionInProgress.delete(numericTabId);
    if (!adopted && liveTarget.pendingAdoptionTabId === numericTabId) {
      liveTarget.pendingAdoptionTabId = null;
      liveTarget.adopting = false;
      liveTarget.allowMeetingLinkAdoption = true;
      updateBadgeForTab(liveTarget);
    }
  }
}

async function adoptPendingActiveMeetingTab() {
  const pending = [...pendingMeetingTabs.values()]
    .filter((item) => item.active && Date.now() - item.lastSeenAt < 10 * 60_000)
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt);
  for (const item of pending) {
    if (await tryAdoptMeetingTab(item.tabId)) return true;
  }
  // Recover if the MV3 service worker was suspended after the invitation opened.
  try {
    const activeTabs = await chrome.tabs.query({ active: true });
    for (const tab of activeTabs) {
      if (await tryAdoptMeetingTab(tab.id, tab)) return true;
    }
  } catch (error) {
    console.warn('[Contexa] Could not inspect active tabs for a waiting meeting invitation:', error?.message || error);
  }
  return false;
}

function onNativeMessage(tabId, message) {
  const entry = authorizations.get(tabId);
  if (!entry) return;
  if (message?.type === 'meeting.state') {
    entry.desktopMeetingActive = Boolean(message.active);
    if (message.active) {
      entry.allowMeetingLinkAdoption = false;
      entry.adopting = false;
      entry.pendingAdoptionTabId = null;
    } else if (message.allowNextMeeting === true) {
      entry.allowMeetingLinkAdoption = true;
      entry.adopting = false;
      entry.pendingAdoptionTabId = null;
    } else {
      entry.allowMeetingLinkAdoption = false;
    }
    if (!message.active && message.allowNextMeeting === true) void adoptPendingActiveMeetingTab();
    return;
  }
  if (message?.type === 'capture.attach') {
    entry.captureId = String(message.captureId || '');
    entry.micFrameReadings.clear();
    entry.allowMeetingLinkAdoption = false;
    entry.adopting = false;
    entry.pendingAdoptionTabId = null;
    void chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_FORWARDING', tabId, enabled: Boolean(entry.captureId) });
    void chrome.tabs.sendMessage(tabId, { type: 'REQUEST_MEETING_MIC_STATE' }).catch(() => undefined);
    updateBadgeForTab(entry);
    return;
  }
  if (message?.type === 'capture.pause') {
    if (!message.captureId || message.captureId === entry.captureId) entry.captureId = null;
    entry.micFrameReadings.clear();
    void chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_FORWARDING', tabId, enabled: false });
    if (message.allowNextMeeting === true) {
      entry.allowMeetingLinkAdoption = true;
      entry.adopting = false;
      entry.pendingAdoptionTabId = null;
    }
    updateBadgeForTab(entry);
    if (message.allowNextMeeting === true) void adoptPendingActiveMeetingTab();
    return;
  }
  if (message?.type === 'tab.reauthorization_required') {
    console.warn(`[Contexa] Tab ${tabId} moved to another Chrome window; reauthorization is required.`);
    void stopAuthorization(tabId, 'tab_moved_to_another_window');
    return;
  }
  if (message?.type === 'tab.revoked' || message?.type === 'host.shutdown') {
    void stopAuthorization(tabId, message.reason || message.type, { hostShutdown: true });
    return;
  }
  if (message?.type === 'capture.stop' || message?.type === 'capture.error' || message?.type === 'host.error') {
    console.error('[Contexa] Native audio bridge:', message.message || message.code || message.type);
    void stopAuthorization(tabId, message.reason || 'bridge_error', { hostShutdown: message.type === 'host.shutdown' });
  }
}

function onNativeDisconnect(tabId) {
  const entry = authorizations.get(tabId);
  if (!entry || stoppingTabs.has(tabId)) return;
  authorizations.delete(tabId);
  pendingMeetingTabs.delete(tabId);
  entry.portConnected = false;
  void chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_CAPTURE', tabId }).catch(() => undefined);
  setBadge(tabId, '!', '#b42318', 'Contexa audio connection ended. Restart Contexa if needed, then click to authorize this tab again.');
}

async function sendTabUpdate(tabId, activeOverride = null) {
  const entry = authorizations.get(tabId);
  if (!entry?.port) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (Number(tab.windowId) !== Number(entry.browserWindowId)) {
      void stopAuthorization(tabId, 'tab_moved_to_another_window');
      return;
    }
    if (typeof tab.url === 'string') entry.url = tab.url;
    if (typeof tab.title === 'string') entry.title = tab.title;
    entry.provider = providerForUrl(entry.url);
    if (activeOverride !== null) entry.active = Boolean(activeOverride);
    entry.port.postMessage({
      type: 'tab.update',
      tabId: entry.tabId,
      browserWindowId: entry.browserWindowId,
      provider: entry.provider,
      url: entry.url || '',
      title: entry.title || '',
      active: entry.active,
    });
  } catch (error) {
    console.warn(`[Contexa] Could not refresh authorized tab ${tabId}:`, error?.message || error);
  }
}

chrome.action.onClicked.addListener((tab) => {
  if (!tab || !Number.isInteger(tab.id)) return;
  if (authorizations.has(tab.id)) void stopAuthorization(tab.id, 'user_revoked');
  else if (!startingTabs.has(tab.id)) {
    void startAuthorization(tab).catch((error) => console.error('[Contexa] Tab authorization failed:', error?.message || error));
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'TAB_AUDIO_PCM') {
    const entry = authorizations.get(Number(message.tabId));
    if (entry?.port && entry.captureId && !stoppingTabs.has(entry.tabId)) {
      try {
        entry.port.postMessage({
          type: 'audio.chunk',
          captureId: entry.captureId,
          format: 's16le', sampleRate: 48_000, channels: 1,
          data: message.data,
        });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, message: error?.message || 'Native messaging failed.' });
      }
    } else sendResponse({ ok: true, dropped: true });
    return false;
  }
  if (message?.type === 'TAB_AUDIO_HEARTBEAT') {
    for (const entry of authorizations.values()) {
      try { entry.port?.postMessage({ type: 'host.ping' }); } catch { /* reconnect on disconnect */ }
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'CONTEXTA_MEETING_MIC_STATE') {
    const tabId = Number(sender?.tab?.id);
    const entry = authorizations.get(tabId);
    const senderProvider = providerForUrl(sender?.url);
    if (entry && senderProvider === entry.provider && message.provider === entry.provider) {
      if (!entry.micFrameReadings) entry.micFrameReadings = new Map();
      const frameId = Number.isInteger(sender?.frameId) ? sender.frameId : 0;
      const state = ['muted', 'unmuted', 'unknown'].includes(message.state) ? message.state : 'unknown';
      const reading = {
        state,
        controlsScanned: boundedControlCount(message.controlsScanned),
        muteLikeControls: boundedControlCount(message.muteLikeControls),
        classifiedStates: boundedControlCount(message.classifiedStates),
        receivedAt: Date.now(),
        stableReports: 1,
      };
      const previous = entry.micFrameReadings.get(frameId);
      if (previous
        && previous.state === reading.state
        && previous.controlsScanned === reading.controlsScanned
        && previous.muteLikeControls === reading.muteLikeControls
        && previous.classifiedStates === reading.classifiedStates
        && Date.now() - previous.receivedAt <= MIC_STATE_FRAME_TTL_MS) {
        reading.stableReports = previous.stableReports + 1;
      }
      entry.micFrameReadings.set(frameId, reading);
      if (entry.port && entry.captureId) {
        const aggregate = aggregateMicState(entry);
        try {
          entry.port.postMessage({
            type: 'meeting.mic_state',
            captureId: entry.captureId,
            tabId: entry.tabId,
            provider: entry.provider,
            ...aggregate,
          });
        } catch (error) {
          console.warn(`[Contexa] Could not forward microphone mute state for tab ${tabId}:`, error?.message || error);
        }
      }
    }
    sendResponse({ ok: true, forwarded: Boolean(entry?.port && entry?.captureId && senderProvider === entry.provider && message.provider === entry.provider) });
    return false;
  }
  if (message?.type === 'OFFSCREEN_CAPTURE_ENDED' || message?.type === 'OFFSCREEN_CAPTURE_ERROR') {
    const tabId = Number(message.tabId);
    console.warn(`[Contexa] Offscreen audio for tab ${tabId} ended:`, message.message || message.type);
    void stopAuthorization(tabId, 'tab_capture_ended');
  }
  if (message?.type === 'CONTEXTA_TAB_CAPTURE_STATUS') {
    const entry = authorizations.get(Number(message.tabId));
    sendResponse({
      status: !entry ? 'idle' : entry.captureId ? 'active' : 'authorized_waiting',
      tabId: entry?.tabId ?? null,
      authorizationId: entry?.authorizationId ?? null,
      activeCaptureId: Boolean(entry?.captureId),
    });
    return false;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingMeetingTabs.delete(tabId);
  adoptionInProgress.delete(tabId);
  if (authorizations.has(tabId)) void stopAuthorization(tabId, 'tab_closed');
});

chrome.tabs.onActivated.addListener((info) => {
  void tryAdoptMeetingTab(info.tabId);
  for (const entry of authorizations.values()) {
    if (entry.browserWindowId !== info.windowId) continue;
    const isActive = entry.tabId === info.tabId;
    if (entry.active === isActive) continue;
    entry.active = isActive;
    if (isActive) entry.lastActivatedAt = Date.now();
    try {
      entry.port?.postMessage({
        type: 'tab.update', tabId: entry.tabId, browserWindowId: entry.browserWindowId,
        provider: entry.provider, url: entry.url || '', title: entry.title || '', active: isActive,
      });
    } catch { /* the native disconnect handler will clean up */ }
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const entry = authorizations.get(tabId);
  if (!entry?.port) {
    if (changeInfo.url || changeInfo.status === 'complete') void tryAdoptMeetingTab(tabId, tab);
    return;
  }
  if (changeInfo.status === 'loading' || changeInfo.url) {
    // Close the audio gate during every navigation. Reopen only after verifying
    // that the destination is a supported meeting provider.
    entry.url = typeof changeInfo.url === 'string' ? changeInfo.url : '';
    entry.provider = null;
    entry.micFrameReadings.clear();
    entry.port.postMessage({
      type: 'tab.update', tabId: entry.tabId, browserWindowId: entry.browserWindowId,
      provider: null, url: entry.url || '', title: entry.title || '', active: entry.active,
    });
    return;
  }
  if (changeInfo.title || changeInfo.status === 'complete') void sendTabUpdate(tabId);
});

chrome.tabs.onAttached.addListener((tabId) => {
  if (authorizations.has(tabId)) void stopAuthorization(tabId, 'tab_moved_to_another_window');
});

chrome.tabCapture.onStatusChanged.addListener((info) => {
  if (authorizations.has(info.tabId) && (info.status === 'stopped' || info.status === 'error')) {
    void stopAuthorization(info.tabId, `tab_capture_${info.status}`);
  }
});
