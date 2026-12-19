import net from 'node:net';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { encodeJsonFrame, JsonFrameDecoder } from './native-host/protocol.mjs';
import { isBrowserProcess, normalizeProcessName } from './providers/shared.mjs';
import { updateMeetingMicState } from './meeting-mic-state.mjs';

export const TAB_AUDIO_SAMPLE_RATE = 48_000;
export const TAB_AUDIO_PROTOCOL_VERSION = 1;
const MAX_PCM_CHUNK_BYTES = 48_000; // Up to 500 ms of mono 48 kHz s16le.
const MAX_BRIDGE_FRAME_BYTES = 128 * 1024;

export function contexaLocalDataDirectory(env = process.env, homeDirectory = os.homedir()) {
  const localAppData = String(env.LOCALAPPDATA || '').trim()
    || path.join(homeDirectory, 'AppData', 'Local');
  return path.join(localAppData, 'Contexa');
}

export function providerForMeetingTabUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || '')); } catch { return null; }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const matches = (domain) => host === domain || host.endsWith(`.${domain}`);
  if (matches('meet.google.com')) return 'google_meet';
  if (matches('zoom.us')) return 'zoom';
  if (matches('teams.microsoft.com') || matches('teams.live.com') || matches('teams.cloud.microsoft')) return 'teams';
  if (matches('webex.com')) return 'webex';
  return null;
}

function normalizedMeetingTitle(value) {
  return String(value || '')
    .replace(/\u200b|\u200c|\u200d|\ufeff/g, '')
    .replace(/^auto\s*[·|–—-]\s*/i, '')
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*[-–—|]\s*(?:Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Chromium|Opera)\s*$/i, '')
    .replace(/\s+and\s+\d+\s+more\s+pages\s*[-–—|]\s*[^|]+$/i, '')
    .replace(/\s*[-–—|]\s*(?:Microsoft Teams|Cisco Webex(?: Meetings)?|Webex(?: Meetings)?|Zoom(?: Workplace)?)\s*$/i, '')
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function googleMeetCodeFromUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || '')); } catch { return null; }
  return parsed.pathname.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:\/|$)/i)?.[1]?.toLowerCase() || null;
}

function googleMeetCodeFromCapture(capture) {
  const identityCode = String(capture?.sessionKey || '').match(/^meet:([a-z]{3}-[a-z]{4}-[a-z]{3})$/i)?.[1];
  const titleCode = String(capture?.title || '').match(/\b([a-z]{3}-[a-z]{4}-[a-z]{3})\b/i)?.[1];
  return (identityCode || titleCode || '').toLowerCase() || null;
}

/** The one-time authorization must initially match the currently detected meeting. */
export function validateTabCaptureRequest({ capture, payload, browserPid }) {
  if (!capture || capture.stopping) return { ok: false, code: 'no_active_capture', message: 'Contexa has no active detected meeting session. Join a supported meeting first.' };
  if (!isBrowserProcess(capture.processName) || normalizeProcessName(capture.processName) !== 'chrome') {
    return { ok: false, code: 'not_chrome_meeting', message: 'The active Contexa session is not a Chrome browser meeting.' };
  }
  if (Number(browserPid) !== Number(capture.processId)) {
    return { ok: false, code: 'browser_process_mismatch', message: 'The selected Chrome tab does not belong to the browser process Contexa detected.' };
  }
  const urlProvider = providerForMeetingTabUrl(payload?.url);
  if (!urlProvider || urlProvider !== String(capture.provider || '').toLowerCase()) {
    return { ok: false, code: 'provider_mismatch', message: 'The selected tab does not match the meeting provider Contexa detected.' };
  }
  if (!Number.isInteger(Number(payload?.tabId)) || Number(payload.tabId) < 0
    || !Number.isInteger(Number(payload?.browserWindowId)) || Number(payload.browserWindowId) < 0) {
    return { ok: false, code: 'invalid_tab_metadata', message: 'Chrome did not provide a valid tab and window identity.' };
  }
  if (!Number.isInteger(Number(capture.windowId)) || Number(capture.windowId) <= 0) {
    return { ok: false, code: 'invalid_native_window', message: 'Contexa could not bind the selected tab to a stable Chrome window.' };
  }
  const tabTitle = normalizedMeetingTitle(payload?.title);
  const detectedTitle = normalizedMeetingTitle(capture.title);
  if (urlProvider === 'google_meet') {
    const tabCode = googleMeetCodeFromUrl(payload?.url);
    const detectedCode = googleMeetCodeFromCapture(capture);
    if (tabCode && detectedCode && tabCode !== detectedCode) {
      return { ok: false, code: 'meeting_identity_mismatch', message: 'The selected Google Meet call code does not match the meeting Contexa detected.' };
    }
    if (!tabCode || !detectedCode) {
      if (!tabTitle || !detectedTitle || tabTitle !== detectedTitle) {
        return { ok: false, code: 'tab_title_mismatch', message: 'Contexa could not verify this Google Meet tab by call code or matching title. Switch to the detected meeting tab and try again.' };
      }
    }
  } else if (urlProvider === 'teams' && payload?.active === true) {
    // The toolbar click authorizes this exact active Teams tab; Teams can change
    // the tab title and route after the meeting has started.
  } else if (!tabTitle || !detectedTitle || tabTitle !== detectedTitle) {
    return { ok: false, code: 'tab_title_mismatch', message: 'The selected tab title does not match the meeting window Contexa detected. Switch to the detected meeting tab and try again.' };
  }
  return { ok: true, provider: urlProvider };
}

/** Reuse authorization only for the exact browser PID + native window + Chrome tab. */
export function canAttachAuthorizedTab({ authorization, capture, browserPid }) {
  if (!authorization || !capture || capture.stopping) return false;
  if (!authorization.active || !authorization.provider) return false;
  if (!capture.chromeTabCaptureOnly) return false;
  if (Number(browserPid) !== Number(capture.processId)) return false;
  if (Number(authorization.nativeWindowId) !== Number(capture.windowId)) return false;
  if (Number(authorization.browserWindowId) < 0 || Number(authorization.tabId) < 0) return false;
  return authorization.provider === String(capture.provider || '').toLowerCase();
}

function decodePcm16Base64(value) {
  const encoded = String(value || '');
  if (!encoded || encoded.length > Math.ceil(MAX_PCM_CHUNK_BYTES / 3) * 4 + 8
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > MAX_PCM_CHUNK_BYTES || buffer.length % 2 !== 0) return null;
  return buffer;
}

function pcmBufferToSamples(buffer) {
  const samples = new Int16Array(buffer.length / 2);
  for (let index = 0; index < samples.length; index += 1) samples[index] = buffer.readInt16LE(index * 2);
  return samples;
}

function send(socket, message) {
  if (socket.destroyed || !socket.writable) return false;
  try { socket.write(encodeJsonFrame(message, MAX_BRIDGE_FRAME_BYTES)); return true; } catch { return false; }
}

function tokenMatches(received, expected) {
  const left = Buffer.from(String(received || ''), 'utf8');
  const right = Buffer.from(String(expected || ''), 'utf8');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export async function createTabAudioBridge({ getCapture, onStatus = () => {}, dataDirectory = contexaLocalDataDirectory() }) {
  if (typeof getCapture !== 'function') throw new TypeError('getCapture must be a function.');
  const token = randomBytes(32).toString('hex');
  const configPath = path.join(dataDirectory, 'tab-audio-bridge.json');
  const server = net.createServer();
  const clients = new Set();
  let closed = false;
  let desktopMeetingState = { active: false, allowNextMeeting: false };

  function detachClient(client, reason = 'paused', { allowNextMeeting = false } = {}) {
    const capture = getCapture();
    const captureId = client.captureId;
    if (captureId && capture?.tabAudioSource?.captureId === captureId) {
      capture.tabAudioSource = null;
      capture.tabAudioStatus = client.authorization ? 'authorized_waiting' : 'disconnected';
      updateMeetingMicState(capture, 'unknown');
      onStatus({ status: reason, meetingId: client.meetingId, authorizationId: client.authorization?.authorizationId || null });
    }
    if (captureId) send(client.socket, { type: 'capture.pause', captureId, reason, allowNextMeeting: Boolean(allowNextMeeting) });
    client.captureId = null;
    client.meetingId = null;
  }

  function tryAttach(client) {
    const capture = getCapture();
    if (!client.authenticated || !client.authorization || client.captureId) return false;
    if (!canAttachAuthorizedTab({ authorization: client.authorization, capture, browserPid: client.browserPid })) return false;
    if (capture.tabAudioSource && capture.tabAudioSource.client !== client) return false;

    const captureId = randomUUID();
    client.captureId = captureId;
    client.meetingId = capture.meetingId;
    capture.tabAudioSource = {
      captureId,
      client,
      socket: client.socket,
      tabId: client.authorization.tabId,
      browserWindowId: client.authorization.browserWindowId,
      title: client.authorization.title,
      urlHost: client.authorization.urlHost,
      connectedAt: Date.now(),
      authorizationId: client.authorization.authorizationId,
    };
    updateMeetingMicState(capture, 'unknown', 0);
    capture.tabAudioStatus = 'connected';
    send(client.socket, { type: 'capture.attach', captureId, meetingId: capture.meetingId, provider: capture.provider });
    onStatus({ status: 'connected', meetingId: capture.meetingId, provider: capture.provider, authorizationId: client.authorization.authorizationId });
    console.info(`[Chrome tab audio] attached authorized tab provider=${capture.provider} browserPid=${client.browserPid} tabId=${client.authorization.tabId} meeting=${capture.meetingId}`);
    return true;
  }

  server.on('connection', (socket) => {
    socket.setNoDelay(true);
    const decoder = new JsonFrameDecoder({ maxFrameBytes: MAX_BRIDGE_FRAME_BYTES });
    const client = { socket, authenticated: false, browserPid: null, extensionOrigin: null, captureId: null, meetingId: null, authorization: null };
    clients.add(client);
    const authenticationTimer = setTimeout(() => {
      if (client.authenticated || socket.destroyed) return;
      send(socket, { type: 'host.error', code: 'bridge_authentication_timeout', message: 'The Chrome native host did not authenticate with Contexa in time.' });
      socket.destroy();
    }, 5000);

    const disconnect = () => {
      clearTimeout(authenticationTimer);
      detachClient(client, 'disconnected');
      clients.delete(client);
      if (client.authorization) onStatus({ status: 'disconnected', authorizationId: client.authorization.authorizationId });
      client.authorization = null;
    };
    socket.on('close', disconnect);
    socket.on('error', () => disconnect());
    socket.on('data', (chunk) => {
      let messages;
      try { messages = decoder.push(chunk); } catch { socket.destroy(); return; }
      for (const payload of messages) {
        if (!client.authenticated) {
          const origin = String(payload.extensionOrigin || '');
          const extensionId = origin.match(/^chrome-extension:\/\/([a-p]{32})\/?$/)?.[1];
          const browserPid = Number(payload.browserPid);
          if (payload.type !== 'host.hello' || !tokenMatches(payload.token, token) || !extensionId
            || !Number.isInteger(browserPid) || browserPid <= 0
            || payload.protocolVersion !== TAB_AUDIO_PROTOCOL_VERSION) {
            send(socket, { type: 'host.error', code: 'bridge_authentication_failed', message: 'The Contexa Chrome native host could not authenticate with the desktop app.' });
            socket.destroy();
            return;
          }
          client.authenticated = true;
          clearTimeout(authenticationTimer);
          client.browserPid = browserPid;
          client.extensionOrigin = origin;
          send(socket, { type: 'host.ready', protocolVersion: TAB_AUDIO_PROTOCOL_VERSION });
          send(socket, { type: 'meeting.state', ...desktopMeetingState });
          continue;
        }

        if (payload.type === 'tab.authorize') {
          if (client.authorization) {
            send(socket, { type: 'tab.authorization_rejected', code: 'already_authorized', message: 'This extension connection already has a tab authorization. Revoke it before authorizing another tab.' });
            continue;
          }
          const capture = getCapture();
          const validation = validateTabCaptureRequest({ capture, payload, browserPid: client.browserPid });
          if (!validation.ok) {
            send(socket, { type: 'tab.authorization_rejected', code: validation.code, message: validation.message });
            continue;
          }
          client.authorization = {
            authorizationId: randomUUID(),
            tabId: Number(payload.tabId),
            browserWindowId: Number(payload.browserWindowId),
            nativeWindowId: Number(capture.windowId),
            provider: validation.provider,
            title: String(payload.title || '').slice(0, 180),
            urlHost: new URL(payload.url).hostname.toLowerCase(),
            active: true,
            authorizedAt: Date.now(),
          };
          send(socket, { type: 'tab.authorized', authorizationId: client.authorization.authorizationId, persistence: 'current_chrome_and_desktop_session' });
          onStatus({ status: 'authorized', authorizationId: client.authorization.authorizationId, provider: validation.provider });
          tryAttach(client);
          continue;
        }

        if (payload.type === 'tab.update') {
          const authorization = client.authorization;
          if (!authorization || Number(payload.tabId) !== authorization.tabId) continue;
          if (Number(payload.browserWindowId) !== authorization.browserWindowId) {
            detachClient(client, 'tab_moved');
            send(socket, { type: 'tab.reauthorization_required', reason: 'tab_moved_to_another_window' });
            continue;
          }
          const urlProvider = payload.provider === null ? null : providerForMeetingTabUrl(payload.url);
          authorization.provider = urlProvider;
          authorization.title = String(payload.title || '').slice(0, 180);
          try { authorization.urlHost = new URL(payload.url).hostname.toLowerCase(); } catch { authorization.urlHost = ''; }
          authorization.active = Boolean(payload.active);
          if (!authorization.active && client.captureId) {
            // Keep a stream attached to its current meeting while its tab is backgrounded.
            // Active-tab state is required only when attaching to a subsequent meeting.
          }
          if (!authorization.provider && client.captureId) detachClient(client, 'unsupported_navigation');
          if (authorization.active) tryAttach(client);
          onStatus({ status: 'authorization_updated', authorizationId: authorization.authorizationId, active: authorization.active, provider: authorization.provider });
          send(socket, { type: 'tab.updated', tabId: authorization.tabId, active: authorization.active, provider: authorization.provider });
          continue;
        }

        if (payload.type === 'tab.revoke') {
          detachClient(client, 'revoked');
          client.authorization = null;
          send(socket, { type: 'tab.revoked' });
          onStatus({ status: 'revoked' });
          continue;
        }

        if (payload.type === 'audio.chunk') {
          const capture = getCapture();
          if (!client.captureId || payload.captureId !== client.captureId
            || !capture || capture.stopping || capture.meetingId !== client.meetingId
            || capture.tabAudioSource?.captureId !== client.captureId) continue;
          if (payload.sampleRate !== TAB_AUDIO_SAMPLE_RATE || payload.channels !== 1 || payload.format !== 's16le') {
            send(socket, { type: 'capture.error', code: 'unsupported_pcm_format', message: 'Contexa expects mono 48 kHz signed 16-bit PCM from the Chrome tab.' });
            continue;
          }
          const pcm = decodePcm16Base64(payload.data);
          if (!pcm) {
            send(socket, { type: 'capture.error', code: 'invalid_pcm_chunk', message: 'The Chrome tab audio chunk was invalid or too large.' });
            continue;
          }
          capture.appQueue?.push(pcmBufferToSamples(pcm));
          continue;
        }

        if (payload.type === 'meeting.mic_state') {
          const capture = getCapture();
          if (!client.authorization || !client.captureId || payload.captureId !== client.captureId
            || Number(payload.tabId) !== client.authorization.tabId
            || payload.provider !== client.authorization.provider
            || !capture || capture.stopping || capture.meetingId !== client.meetingId
            || capture.tabAudioSource?.captureId !== client.captureId) continue;
          const state = ['muted', 'unmuted', 'unknown'].includes(payload.state) ? payload.state : 'unknown';
          const previousState = capture.meetingAppMuteState;
          const diagnostics = {
            controlsScanned: Number.isSafeInteger(payload.controlsScanned) ? Math.max(0, Math.min(10_000, payload.controlsScanned)) : 0,
            muteLikeControls: Number.isSafeInteger(payload.muteLikeControls) ? Math.max(0, Math.min(10_000, payload.muteLikeControls)) : 0,
            classifiedStates: Number.isSafeInteger(payload.classifiedStates) ? Math.max(0, Math.min(10_000, payload.classifiedStates)) : 0,
          };
          const previousDiagnostics = capture.meetingMicDiagnostics;
          const diagnosticsChanged = !previousDiagnostics
            || diagnostics.controlsScanned !== previousDiagnostics.controlsScanned
            || diagnostics.muteLikeControls !== previousDiagnostics.muteLikeControls
            || diagnostics.classifiedStates !== previousDiagnostics.classifiedStates;
          updateMeetingMicState(capture, state);
          capture.meetingMicDiagnostics = diagnostics;
          if (state !== previousState || diagnosticsChanged) {
            onStatus({
              status: 'meeting_mic_state',
              meetingId: capture.meetingId,
              provider: capture.provider,
              state,
              stateChanged: state !== previousState,
              ...diagnostics,
            });
          }
          continue;
        }

        if (payload.type === 'host.ping') send(socket, { type: 'host.pong' });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  await mkdir(dataDirectory, { recursive: true });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not determine the local tab-audio bridge port.');
  await writeFile(configPath, JSON.stringify({ protocolVersion: TAB_AUDIO_PROTOCOL_VERSION, host: '127.0.0.1', port: address.port, token }), { encoding: 'utf8', mode: 0o600 });

  function setMeetingState({ active = false, allowNextMeeting = false } = {}) {
    desktopMeetingState = {
      active: Boolean(active),
      allowNextMeeting: !active && Boolean(allowNextMeeting),
    };
    for (const client of clients) {
      if (client.authenticated && client.authorization) send(client.socket, { type: 'meeting.state', ...desktopMeetingState });
    }
  }

  function attachCurrentMeeting() {
    const capture = getCapture();
    if (!capture || capture.stopping || !capture.chromeTabCaptureOnly) return false;
    let attached = false;
    for (const client of clients) attached = tryAttach(client) || attached;
    return attached;
  }

  function stopMeeting(meetingId, reason = 'paused', { allowNextMeeting = false } = {}) {
    const capture = getCapture();
    if (!capture || String(capture.meetingId) !== String(meetingId)) return;
    const source = capture.tabAudioSource;
    if (!source) return;
    const client = source.client;
    detachClient(client, reason, { allowNextMeeting });
    console.info(`[Chrome tab audio] paused forwarding for meeting=${meetingId}; nextMeeting=${Boolean(allowNextMeeting)}; tab authorization remains active.`);
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const client of clients) {
      try { send(client.socket, { type: 'host.shutdown' }); } catch { /* best effort */ }
      client.socket.destroy();
    }
    clients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    await rm(configPath, { force: true }).catch(() => undefined);
  }

  return { port: address.port, configPath, attachCurrentMeeting, stopMeeting, setMeetingState, close };
}
