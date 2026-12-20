import { app, dialog, Menu, nativeImage, Tray, shell, BrowserWindow, ipcMain } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import WebSocket from 'ws';
import loopback from 'loopback-capture';
import mic, { devices as listMicrophoneDevices } from '@audio/mic';
import { startUiServer } from './ui-server.mjs';
import { meetingKey, meetingCaptureKey, classifyWindowTransition, SessionContinuity, graceForKey, shouldKeepBrowserCaptureDuringTabSwitch } from './meeting-session.mjs';
import { createMeetingSession, resumeMeetingSession, suspendMeetingSession, upgradeMeetingIdentitySession } from './meeting-api.mjs';
import { pumpReader } from './mic-reader.mjs';
import { selectMicrophoneDevice, isRecoverableMicrophoneDeviceError, microphoneRetryDelayMs, waitForStableMicrophoneDevice } from './microphone-devices.mjs';
import { captureStopReason, selectStartCandidate, resolveAutoCapture, normalizeDesktopWindows, findAmbiguousMeetingProcessIds, describeMeetingProcessIdentities } from './capture-policy.mjs';
import { planAutoCaptureEnd, addRestartBlock, reconcileRestartBlocks, MeetingHandoffTracker } from './meeting-control.mjs';
import { normalizeMeetingObservations, markActiveMeetingObservations } from './meeting-observation.mjs';
import { MeetingLifecycleRegistry, lifecycleEventMatchesRestartBlock } from './meeting-lifecycle.mjs';
import { WebexMeetingControlTracker } from './webex-meeting-controls.mjs';
import { FramePacer } from './frame-pacer.mjs';
import { SampleQueue } from './sample-queue.mjs';
import { measurePcm16StereoChannel, isPcmChannelActive } from './audio-meter.mjs';
import { getAudioSignalStatus } from './audio-signal-status.mjs';
import { getFreshMeetingMicState, getMeetingMicDisplayState, isMeetingMicCaptureAllowed, isZoomDesktopCapture, normalizeMeetingMicState, shouldTrackMeetingMicState, updateMeetingMicState } from './meeting-mic-state.mjs';
import { resolveStableMeetingWindow } from './meeting-identity.mjs';
import { createTabAudioBridge } from './tab-audio-bridge.mjs';
import { resolveAudioCapturePlan } from './audio-capture-policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const ROOT_ENV = path.join(PROJECT_ROOT, '.env');
if (existsSync(ROOT_ENV)) dotenv.config({ path: ROOT_ENV });
const DEV_WORKSPACE_URL = process.env.CONTEXA_DEV_UI_URL || 'http://127.0.0.1:5173';
const UI_HOST = '127.0.0.1';
const UI_PORT = Number(process.env.CONTEXA_UI_PORT || 4173);
let WORKSPACE_URL = `http://${UI_HOST}:${UI_PORT}/?desktop=1`;

const API_BASE = (process.env.CONTEXA_API_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const WS_BASE = API_BASE.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
const POLL_MS = 2500;
const STOP_AFTER_MISSING_MS = Math.max(5, Number(process.env.CONTEXA_STOP_AFTER_MISSING_SECONDS || 15)) * 1000;
// After capture stops, the session stays open this long so the same meeting can resume in it
// (tab switch, window recreated, brief disconnect) instead of creating a duplicate session.
// Capture stops when no one has been audible for this long (the meeting page may still be open,
// e.g. "You left the meeting"). 0 disables idle ending.
const IDLE_END_MS = Math.max(0, Number(process.env.CONTEXA_IDLE_END_SECONDS ?? 180)) * 1000;
// After an idle stop, the same still-open page may not restart capture for this long.
const IDLE_RESTART_BLOCK_MS = Math.max(0, Number(process.env.CONTEXA_IDLE_RESTART_BLOCK_SECONDS ?? 600)) * 1000;
// Zoom/Teams/Webex windows closing normally means the call is over, so those end sooner.
const NATIVE_SESSION_GRACE_MS = Math.max(0, Number(process.env.CONTEXA_NATIVE_SESSION_GRACE_SECONDS ?? 60)) * 1000;
const CAPTURE_POLICY = { stopAfterMissingMs: STOP_AFTER_MISSING_MS, idleEndMs: IDLE_END_MS };
const MEETING_HANDOFF_QUIET_MS = Math.max(5, Number(process.env.CONTEXA_MEETING_HANDOFF_QUIET_SECONDS || process.env.CONTEXA_CROSS_PROVIDER_HANDOFF_QUIET_SECONDS || 30)) * 1000;
const SESSION_GRACE_MS = Math.max(0, Number(process.env.CONTEXA_SESSION_GRACE_SECONDS || 300)) * 1000;
const PCM_RATE = 48000;
const OUTPUT_FRAME_MS = 100;
const MIXER_TICK_MS = 20;
const FRAME_SAMPLES = PCM_RATE * OUTPUT_FRAME_MS / 1000;

let tray;
let mainWindow = null;
let uiServer = null;
let tabAudioBridge = null;
let isQuitting = false;
let shutdownInProgress = false;
let shutdownComplete = false;
let settings = { autoCaptureEnabled: false, consentVersion: 0, firstRunPromptSeen: false, autoCapturePausedByUser: false };
let currentCapture = null;
let monitorTimer = null;
let sessionCleanupTimer = null;
let monitorInFlight = false;
let lastCaptureError = '';
let lastStartAttemptKey = '';
let lastStartAttemptAt = 0;
let serviceBootstrapPromise = null;
let localServicesStartPromise = null;
let migrationPromise = null;
let migrationsApplied = false;
const continuity = new SessionContinuity({ graceMs: SESSION_GRACE_MS });
// Tracks observations for every detected meeting, even while one audio stream is active.
const lifecycleRegistry = new MeetingLifecycleRegistry({ missingGraceMs: 30_000, retentionMs: 15 * 60_000 });
const meetingHandoffTracker = new MeetingHandoffTracker({ quietMs: MEETING_HANDOFF_QUIET_MS, confirmations: 2, candidateWindowMs: 15_000 });
const WEBEX_WINDOW_ABSENCE_GRACE_MS = Math.max(20, Number(process.env.CONTEXA_WEBEX_WINDOW_ABSENCE_SECONDS || 60)) * 1000;
const webexMeetingControlTracker = new WebexMeetingControlTracker({ missedPollsToEnd: 2, windowAbsenceGraceMs: WEBEX_WINDOW_ABSENCE_GRACE_MS });
const webexUiaCacheByPid = new Map();
const WEBEX_UIA_CACHE_MS = 12_000;
const WEBEX_UIA_STALE_ON_ERROR_MS = 60_000;
let lastMeetingMicProbeDiagnostic = '';
let lastChromeMicStateDiagnostic = '';
let finalizeTimer = null;
let restartBlocks = [];
let lastMeetingWindowSnapshot = '';
let lastWebexAccessibilitySnapshot = '';
let lastWebexWindowRecreationSnapshot = '';
let lastMonitorError = '';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function httpOk(url, timeoutMs = 1200) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForHttp(url, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await httpOk(url, 1500)) return true;
    await sleep(800);
  }
  return false;
}

async function ensureLocalMigrations() {
  if (migrationsApplied) return true;
  if (migrationPromise) return migrationPromise;
  migrationPromise = (async () => {
    const backendDir = path.join(PROJECT_ROOT, 'backend');
    const pythonPath = path.join(backendDir, '.venv', 'Scripts', 'python.exe');
    if (!existsSync(pythonPath)) {
      await dialog.showMessageBox({
        type: 'error', title: 'Contexa backend is not installed',
        message: 'The backend Python environment is missing, so database updates cannot be checked.',
        detail: `Expected ${pythonPath}. Run Start-Contexa.ps1 once to set up the backend.`,
      });
      return false;
    }
    try {
      const { stdout, stderr } = await execFileAsync(pythonPath, ['-m', 'alembic', 'upgrade', 'head'], {
        cwd: backendDir, windowsHide: true, timeout: 90000, maxBuffer: 2 * 1024 * 1024,
      });
      if (stdout.trim()) console.info('Database migration output:', stdout.trim());
      if (stderr.trim()) console.info('Database migration notes:', stderr.trim());
      migrationsApplied = true;
      console.info('Contexa database schema is up to date.');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Could not apply Contexa database migrations:', message);
      await dialog.showMessageBox({
        type: 'error', title: 'Contexa database update failed',
        message: 'Contexa could not apply its additive database migrations.',
        detail: `${message}\n\nYour database volume was not reset. Check backend/.venv, DATABASE_URL and the Alembic revision in the existing database.`,
      });
      return false;
    }
  })().finally(() => { migrationPromise = null; });
  return migrationPromise;
}

function spawnHidden(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: Boolean(options.shell),
  });
  child.once('error', (error) => console.error(`Could not start ${command}:`, error.message));
  child.unref();
  return child;
}

async function ensureLocalServices() {
  // Remote deployments should be managed by their owner; this helper only bootstraps
  // the local development stack bundled with the repository.
  let apiUrl;
  try { apiUrl = new URL(API_BASE); } catch { return false; }
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(apiUrl.hostname);
  if (!isLocal) return await httpOk(`${API_BASE}/health/db`);
  if (await httpOk(`${API_BASE}/health/db`)) return ensureLocalMigrations();

  if (!serviceBootstrapPromise) {
    serviceBootstrapPromise = (async () => {
      try {
        await execFileAsync('docker.exe', ['compose', 'up', '-d', 'postgres'], {
          cwd: PROJECT_ROOT, windowsHide: true, timeout: 90000, maxBuffer: 2 * 1024 * 1024,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Could not start the local PostgreSQL container:', message);
        await dialog.showMessageBox({
          type: 'error', title: 'Contexa database is not running',
          message: 'Contexa could not start PostgreSQL automatically.',
          detail: 'Open Docker Desktop and ensure Docker Compose is available. Your existing database volume is left untouched. Error: ' + message,
        });
        return false;
      }

      const pythonPath = path.join(PROJECT_ROOT, 'backend', '.venv', 'Scripts', 'python.exe');
      if (!(await httpOk(`${API_BASE}/health`))) {
        if (!existsSync(pythonPath)) {
          await dialog.showMessageBox({
            type: 'error', title: 'Contexa backend is not installed',
            message: 'The backend virtual environment was not found.',
            detail: `Expected ${pythonPath}. Run Start-Contexa.ps1 once to set up the backend, then reopen Contexa.`,
          });
          return false;
        }
        const port = apiUrl.port || (apiUrl.protocol === 'https:' ? '443' : '80');
        spawnHidden(pythonPath, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', port], {
          cwd: path.join(PROJECT_ROOT, 'backend'),
        });
      }

      if (!(await waitForHttp(`${API_BASE}/health/db`, 60000))) {
        await dialog.showMessageBox({
          type: 'error', title: 'Contexa backend did not become ready',
          message: 'The API/database did not respond after startup.',
          detail: 'Check PostgreSQL, backend/.venv and the backend terminal/log. Contexa will not capture audio until the backend is reachable.',
        });
        return false;
      }

      return ensureLocalMigrations();
    })().finally(() => { serviceBootstrapPromise = null; });
  }
  return serviceBootstrapPromise;
}

async function startFrontendServer() {
  if (uiServer) return true;
  const distRoot = path.resolve(PROJECT_ROOT, 'frontend', 'dist');
  uiServer = await startUiServer({ distRoot, host: UI_HOST, port: UI_PORT });
  return true;
}

async function ensureFrontendRunning() {
  // The default path serves the compiled React bundle from inside Electron. The browser
  // is never opened as a separate app. Vite is opt-in for development only.
  if (process.env.CONTEXA_DEV_UI === 'true') {
    WORKSPACE_URL = `${DEV_WORKSPACE_URL.replace(/\/$/, '')}/?desktop=1`;
    if (await httpOk(WORKSPACE_URL)) return true;
    const frontendDir = path.join(PROJECT_ROOT, 'frontend');
    if (!existsSync(path.join(frontendDir, 'node_modules', 'vite'))) {
      await dialog.showMessageBox({
        type: 'error', title: 'Contexa development UI is unavailable',
        message: 'The Vite development server is not installed.',
        detail: 'Run npm ci in the frontend folder, or unset CONTEXA_DEV_UI to use the compiled desktop UI.',
      });
      return false;
    }
    spawnHidden('cmd.exe', ['/d', '/s', '/c', 'npm run dev -- --host 127.0.0.1'], { cwd: frontendDir });
    return await waitForHttp(WORKSPACE_URL, 20000);
  }

  try {
    await startFrontendServer();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await dialog.showMessageBox({
      type: 'error', title: 'Contexa desktop UI could not start',
      message: 'The compiled React interface is missing or its local server could not start.',
      detail: `${message}\n\nRun desktop\\setup-and-run.ps1 to install dependencies and build the UI.`,
    });
    return false;
  }
}

async function openMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return true;
  }
  if (!(await ensureFrontendRunning())) return false;

  const windowIconPath = path.join(__dirname, 'assets', 'contexa.ico');
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 940,
    minWidth: 1020,
    minHeight: 680,
    show: false,
    title: 'Contexa',
    backgroundColor: '#f5f7fb',
    autoHideMenuBar: true,
    icon: existsSync(windowIconPath) ? windowIconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(WORKSPACE_URL.split('?')[0])) void shell.openExternal(url);
    return { action: 'deny' };
  });
  try {
    await mainWindow.loadURL(WORKSPACE_URL);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await dialog.showMessageBox({ type: 'error', title: 'Contexa could not open', message, detail: 'The desktop window could not load the local interface.' });
    mainWindow?.destroy();
    mainWindow = null;
    return false;
  }
}

function startMonitoring() {
  if (monitorTimer) clearInterval(monitorTimer);
  if (sessionCleanupTimer) clearInterval(sessionCleanupTimer);
  if (!settings.autoCaptureEnabled) return;
  monitorTimer = setInterval(() => void monitorMeetingWindows(), POLL_MS);
  // Reconcile orphaned desktop-auto history rows as the app runs, not just at startup.
  // The API protects sessions with a live WebSocket/audio stream.
  sessionCleanupTimer = setInterval(() => void runSessionCleanup(), 60_000);
  void monitorMeetingWindows();
}

function stopMonitoring() {
  if (monitorTimer) clearInterval(monitorTimer);
  if (sessionCleanupTimer) clearInterval(sessionCleanupTimer);
  monitorTimer = null;
  sessionCleanupTimer = null;
}

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

async function loadSettings() {
  try {
    const raw = await readFile(settingsPath(), 'utf8');
    settings = { ...settings, ...JSON.parse(raw) };
  } catch {
    // First launch uses safe defaults: automatic capture is off until the user opts in.
  }
}

async function saveSettings() {
  await mkdir(app.getPath('userData'), { recursive: true });
  await writeFile(settingsPath(), JSON.stringify(settings, null, 2), 'utf8');
}

function setStartupEnabled(enabled) {
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    openAsHidden: true,
    path: process.execPath,
    args: [__dirname],
  });
}

function summarizePowerShellFailure(error) {
  const raw = [error?.stderr, error?.stdout].map((value) => String(value || '').trim()).filter(Boolean).join('\n');
  const lines = raw.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/CommandLine|webex:\/\/|joinTXId|protocolUri/i.test(line))
    .slice(-4);
  const detail = lines.join(' | ').replace(/(?:[A-Z]:\\[^\s:]+)+/gi, '<path>').slice(0, 360);
  const code = error?.code ?? error?.signal ?? 'unknown';
  return detail ? `exit=${code}: ${detail}` : `exit=${code}`;
}

async function runPowerShellJson(scriptPath, args = [], timeoutMs = 5000) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args,
    ], { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(`PowerShell helper failed (${path.basename(scriptPath)}): ${summarizePowerShellFailure(error)}`);
  }

  const content = String(stdout || '').trim();
  if (!content) throw new Error(`${path.basename(scriptPath)} returned no JSON output.`);
  try {
    return JSON.parse(content);
  } catch (error) {
    throw new Error(`${path.basename(scriptPath)} returned invalid JSON (${error instanceof Error ? error.message : 'parse error'}).`);
  }
}

async function refreshNativeMeetingMicState(capture) {
  if (!capture || capture.browserTabCaptureOnly || !shouldTrackMeetingMicState(capture) || capture.stopping || capture.micMuteProbeInFlight) return;
  const provider = String(capture.provider || '').toLowerCase();
  const windowId = Number(capture.windowId);
  if (!['zoom', 'teams', 'webex'].includes(provider) || !Number.isInteger(windowId) || windowId <= 0) {
    if (capture.setMeetingMicState) capture.setMeetingMicState('unknown');
    else updateMeetingMicState(capture, 'unknown');
    return;
  }

  capture.micMuteProbeInFlight = true;
  try {
    const isWebex = provider === 'webex';
    const snapshotPath = path.join(__dirname, isWebex ? 'webex-uia-snapshot.ps1' : 'meeting-mic-state-snapshot.ps1');
    const args = isWebex
      ? ['-TargetPid', String(capture.processId)]
      : ['-TargetWindowId', String(windowId), '-TargetProcessId', String(capture.processId), '-Provider', provider];
    const result = await runPowerShellJson(snapshotPath, args, isWebex ? 5000 : 3000);
    const state = result?.inspected === true && (!isWebex || result.meetingControlsPresent === true)
      ? normalizeMeetingMicState(isWebex ? result.microphoneState : result.state)
      : 'unknown';
    if (capture.setMeetingMicState) capture.setMeetingMicState(state);
    else updateMeetingMicState(capture, state);
    const probeError = result?.error ? `:probe_error=${result.error}` : '';
    const formatCounts = (counts) => Object.entries(counts && typeof counts === 'object' ? counts : {})
      .filter(([name]) => /^[A-Za-z0-9_.#-]{1,80}$/.test(name))
      .slice(0, 20)
      .map(([name, count]) => `${name}=${Number(count) || 0}`)
      .join(',');
    const controlTypes = formatCounts(result?.controlTypeCounts);
    const classNames = formatCounts(result?.classNameCounts);
    const structure = controlTypes || classNames ? `:types=${controlTypes}:classes=${classNames}` : '';
    const muteLikeControls = isWebex ? result?.microphoneControlsFound : result?.muteLikeControls;
    const meetingControlStatus = isWebex
      ? `:meeting_controls=${result?.meetingControlsPresent === true ? 'present' : 'absent'}`
      : '';
    const diagnostic = `provider=${provider}:uia=${result?.inspected === true ? 'available' : 'unavailable'}:mic=${state}:windows=${Number(result?.windowsScanned) || 0}:controls=${Number(result?.controlsScanned) || 0}:mute_like=${Number(muteLikeControls) || 0}:legacy=${Number(result?.legacyControls) || 0}:toggle=${Number(result?.toggleControls) || 0}:text=${Number(result?.textPatternControls) || 0}:classified=${Number(result?.classifiedStates) || 0}${meetingControlStatus}${structure}${probeError}`;
    if (diagnostic !== lastMeetingMicProbeDiagnostic) {
      lastMeetingMicProbeDiagnostic = diagnostic;
      console.info(`[Meeting microphone mute] ${diagnostic}; microphone audio is forwarded only for a fresh verified unmuted state.`);
    }
  } catch (error) {
    if (capture.setMeetingMicState) capture.setMeetingMicState('unknown');
    else updateMeetingMicState(capture, 'unknown');
    const diagnostic = `provider=${provider}:uia=unavailable`;
    if (diagnostic !== lastMeetingMicProbeDiagnostic) {
      lastMeetingMicProbeDiagnostic = diagnostic;
      console.warn(`[Meeting microphone mute] UI Automation could not verify the mute control; microphone forwarding is blocked: ${error?.message || error}`);
    }
  } finally {
    capture.micMuteProbeInFlight = false;
  }
}

async function getDesktopWindowSnapshot() {
  // Ordinary window enumeration must never depend on Webex UI Automation. If the
  // Webex COM/UIA probe fails, Google Meet/Zoom/Teams/browser detection still gets
  // a complete HWND snapshot for this poll.
  const basicSnapshotScript = path.join(__dirname, 'windows-window-snapshot.ps1');
  const webexUiaScript = path.join(__dirname, 'webex-uia-snapshot.ps1');
  let normalized;
  try {
    const rawWindows = await runPowerShellJson(basicSnapshotScript, [], 5000);
    normalized = normalizeDesktopWindows(rawWindows);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const diagnostic = message.split('\n')[0].replace(/(?:[A-Z]:\\[^\s:]+)+/gi, '<path>').slice(0, 240);
    if (diagnostic !== lastCaptureError) {
      lastCaptureError = diagnostic;
      console.error(`[Meeting detector] basic Windows snapshot failed: ${diagnostic}`);
    }
    return [];
  }

  const webexHostRows = normalized.filter((row) =>
    String(row.processName || '').toLowerCase().replace(/\.exe$/, '') === 'ciscocollabhost'
      && String(row.title || '').trim().toLowerCase() === 'webex'
  );
  const webexPids = [...new Set(webexHostRows.map((row) => Number(row.pid)).filter((pid) => Number.isInteger(pid) && pid > 0))];
  const presentWebexPids = new Set(webexPids);
  // Never carry a positive UIA result across a complete top-level-window absence.
  // A recreated HWND must receive a fresh probe before it can reset the absence timer.
  for (const cachedPid of webexUiaCacheByPid.keys()) {
    if (!presentWebexPids.has(cachedPid)) webexUiaCacheByPid.delete(cachedPid);
  }
  const webexMetadataByPid = new Map();

  for (const pid of webexPids) {
    const now = Date.now();
    const cached = webexUiaCacheByPid.get(pid);
    if (cached && now - cached.checkedAt < WEBEX_UIA_CACHE_MS) {
      webexMetadataByPid.set(pid, cached.result);
      continue;
    }
    try {
      // The helper now searches only the Webex top-level window and the four meeting
      // control names. Keep a bounded timeout, and reuse the last successful result
      // briefly if the process/UIA provider stalls during a transition.
      const result = await runPowerShellJson(webexUiaScript, ['-TargetPid', String(pid)], 20_000);
      if (result && typeof result === 'object' && result.inspected === true) {
        if (result.meetingControlsPresent === true) {
          // Cache positive evidence briefly to avoid launching another STA helper on
          // every 2.5s poll. Do not cache an inspected absence: each debounce miss must
          // come from a distinct live UIA query, not replayed cached data.
          // Start the cache lifetime after the slow UIA process completes, not
          // before it launches. Webex probes can take ~10 seconds on this client.
          webexUiaCacheByPid.set(pid, { checkedAt: Date.now(), result });
        } else {
          webexUiaCacheByPid.delete(pid);
        }
        webexMetadataByPid.set(pid, result);
      } else if (cached && Date.now() - cached.checkedAt < WEBEX_UIA_STALE_ON_ERROR_MS
        && cached.result?.meetingControlsPresent === true) {
        // An explicit `inspected:false` JSON response is still an unknown result.
        // Preserve the last active proof as stale rather than replaying it as a
        // fresh successful positive UIA scan.
        webexMetadataByPid.set(pid, {
          ...cached.result,
          inspected: false,
          meetingControlsPresent: true,
          stalePositive: true,
          error: result?.error || 'uia-inspection-unavailable',
        });
      } else {
        webexMetadataByPid.set(pid, result && typeof result === 'object' ? result : { inspected: false, error: 'invalid-result' });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const diagnostic = message.split('\n')[0].replace(/(?:[A-Z]:\\[^\s:]+)+/gi, '<path>').slice(0, 360);
      const cachedAgeMs = cached ? Date.now() - cached.checkedAt : Number.POSITIVE_INFINITY;
      if (cached && cachedAgeMs < WEBEX_UIA_STALE_ON_ERROR_MS && cached.result?.meetingControlsPresent === true) {
        // A timed-out helper is unknown, not a negative scan. Carry forward the
        // last verified host identity and positive controls as explicitly stale
        // evidence. The tracker will keep the current call identity but will not
        // count this as a fresh successful scan or as evidence that the call ended.
        webexMetadataByPid.set(pid, {
          ...cached.result,
          inspected: false,
          meetingControlsPresent: true,
          stalePositive: true,
          error: 'uia-process-failed',
        });
      } else {
        webexMetadataByPid.set(pid, { inspected: false, error: 'uia-process-failed' });
      }
      if (diagnostic !== lastCaptureError) {
        lastCaptureError = diagnostic;
        console.warn(`[Webex desktop] UI Automation probe failed for PID ${pid}; using a recent successful result when available: ${diagnostic}`);
      }
    }
  }

  const enriched = normalized.map((row) => {
    const metadata = webexMetadataByPid.get(Number(row.pid));
    if (!metadata || String(row.processName || '').toLowerCase().replace(/\.exe$/, '') !== 'ciscocollabhost'
      || String(row.title || '').trim().toLowerCase() !== 'webex') return row;
    return {
      ...row,
      ...(metadata.hostedInstance === true ? { webexHostedInstance: true } : {}),
      ...(metadata.executablePathVerified === true ? { webexExecutablePathVerified: true } : {}),
      ...(metadata.accessoriesHelper === true ? { webexAccessoriesHelper: true } : {}),
      ...(metadata.inspected === true ? { webexUiAutomationInspected: true } : {}),
      ...(metadata.meetingControlsPresent === true ? { webexMeetingControlsPresent: true } : {}),
      ...(metadata.stalePositive === true ? { webexMeetingControlsStale: true } : {}),
      ...(typeof metadata.error === 'string' ? { webexUiAutomationError: metadata.error } : {}),
      ...(Number.isFinite(Number(metadata.elapsedMs)) ? { webexUiAutomationElapsedMs: Number(metadata.elapsedMs) } : {}),
    };
  });

  const webexDiagnostic = enriched
    .filter((row) => String(row.processName || '').toLowerCase().replace(/\.exe$/, '') === 'ciscocollabhost' && row.title.toLowerCase() === 'webex')
    .map((row) => {
      const status = row.webexUiAutomationInspected === true ? 'available' : 'unavailable';
      const controls = row.webexMeetingControlsPresent === true ? 'present' : 'absent';
      const reason = row.webexUiAutomationError ? `:${row.webexUiAutomationError}` : '';
      const elapsed = Number.isFinite(Number(row.webexUiAutomationElapsedMs)) ? `:${row.webexUiAutomationElapsedMs}ms` : '';
      return `pid=${row.pid}:uia=${status}:meeting-controls=${controls}${reason}${elapsed}`;
    })
    .sort()
    .join(' | ');
  if (webexDiagnostic !== lastWebexAccessibilitySnapshot) {
    lastWebexAccessibilitySnapshot = webexDiagnostic;
    console.info(`[Webex desktop] accessibility evidence: ${webexDiagnostic || 'no verified CiscoCollabHost Webex window'}`);
  }

  const tracked = webexMeetingControlTracker.update(enriched, { now: Date.now() });
  for (const event of webexMeetingControlTracker.consumeEvents()) {
    console.info(`[Webex desktop] no verified Webex host window for ${Math.round(event.missingForMs / 1000)}s; ending call identity webex:window:${event.pid}:${event.canonicalWindowId}${event.callEpoch > 1 ? `-call${event.callEpoch}` : ''}. A subsequent call in this process will receive a new epoch.`);
  }

  return tracked;
}

async function getMeetingWindows() {
  return normalizeMeetingObservations(await getDesktopWindowSnapshot());
}

function stereoPcmToMono(buffer) {
  const frameBytes = 4; // s16le, two channels
  const frames = Math.floor(buffer.length / frameBytes);
  const mono = new Int16Array(frames);
  for (let index = 0; index < frames; index += 1) {
    const left = buffer.readInt16LE(index * frameBytes);
    const right = buffer.readInt16LE(index * frameBytes + 2);
    mono[index] = Math.round((left + right) / 2);
  }
  return mono;
}

function monoPcmBufferToSamples(buffer) {
  const count = Math.floor(buffer.length / 2);
  const samples = new Int16Array(count);
  for (let index = 0; index < count; index += 1) samples[index] = buffer.readInt16LE(index * 2);
  return samples;
}

function createStereoFrame(appQueue, micQueue) {
  const appSamples = appQueue.pull(FRAME_SAMPLES);
  const micSamples = micQueue.pull(FRAME_SAMPLES);
  // Keep source provenance intact: left channel = meeting-process audio;
  // right channel = microphone. This lets Deepgram distinguish the local
  // participant from remote speakers instead of guessing from one mono mix.
  const output = Buffer.allocUnsafe(FRAME_SAMPLES * 4);
  for (let index = 0; index < FRAME_SAMPLES; index += 1) {
    const appSample = Math.round(appSamples[index] * 0.9);
    const micSample = Math.round(micSamples[index] * 0.85);
    const offset = index * 4;
    output.writeInt16LE(Math.max(-32768, Math.min(32767, appSample)), offset);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, micSample)), offset + 2);
  }
  return output;
}

function channelHasAudioActivity(buffer, channelIndex) {
  return isPcmChannelActive(measurePcm16StereoChannel(buffer, channelIndex));
}

async function endMeetingSession(meetingId, { discardIfEmpty = true } = {}) {
  const query = discardIfEmpty ? '?discard_if_empty=true' : '';
  try {
    await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/end${query}`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    console.error(`Could not end Contexa session ${meetingId}:`, error);
  }
}

async function suspendMeeting(meetingId) {
  try {
    await suspendMeetingSession({ apiBase: API_BASE, meetingId });
    console.info(`Session ${meetingId} is suspended and can be resumed during the recovery window.`);
    return true;
  } catch (error) {
    // Leaving the row active is safer than ending a possibly live meeting. The auto
    // endpoint can still recover it after an abrupt app/process exit.
    console.warn(`Could not persist suspension for Contexa session ${meetingId}:`, error?.message || error);
    return false;
  }
}

async function finalizePendingSession(reason) {
  clearTimeout(finalizeTimer);
  finalizeTimer = null;
  const pending = continuity.release();
  if (!pending) return;
  console.info(`Ending session ${pending.meetingId} (${reason}).`);
  await endMeetingSession(pending.meetingId);
}

function deferSessionEnd({ meetingId, key, title, pid = null }) {
  const graceMs = graceForKey(key, { browserMs: SESSION_GRACE_MS, nativeMs: NATIVE_SESSION_GRACE_MS });
  const superseded = continuity.defer({ meetingId, key, title, pid, graceMs });
  if (superseded) void endMeetingSession(superseded.meetingId);
  clearTimeout(finalizeTimer);
  finalizeTimer = setTimeout(() => { void finalizePendingSession('grace period elapsed'); }, graceMs + 1000);
  console.info(`Session ${meetingId} (${key}) stays open for ${Math.round(graceMs / 1000)}s in case the same meeting resumes.`);
}

async function runSessionCleanup() {
  try {
    const response = await fetch(`${API_BASE}/api/meetings/cleanup?auto_idle_minutes=5`, { method: 'POST', signal: AbortSignal.timeout(8000) });
    if (response.ok) console.info('Session cleanup:', JSON.stringify(await response.json()));
  } catch (error) {
    console.warn('Session cleanup skipped:', error?.message || error);
  }
}

function startLocalServices() {
  if (localServicesStartPromise) return localServicesStartPromise;
  localServicesStartPromise = (async () => {
    const ready = await ensureLocalServices();
    if (!ready) {
      tray?.displayBalloon?.({ title: 'Contexa is waiting for local services', content: 'Open Contexa to see setup details. Docker, the backend and database may need attention.' });
      return false;
    }
    await runSessionCleanup();
    if (settings.autoCaptureEnabled) startMonitoring();
    return true;
  })().finally(() => { localServicesStartPromise = null; });
  return localServicesStartPromise;
}

async function createMeeting(title, sessionKey, processName, captureKey = sessionKey) {
  const meeting = await createMeetingSession({ apiBase: API_BASE, title, sessionKey, captureKey, processName });
  if (captureKey && captureKey !== sessionKey) {
    console.info(`[Meeting session] backend ${meeting.reused_by_server ? 'reused' : 'created'} session=${meeting.id} using recoveryKey=${captureKey}`);
  }
  if (meeting.durable_identity_fallback) {
    const warning = 'The running FastAPI process does not expose /api/meetings/auto (HTTP 404/405). Contexa created a compatibility session so capture can continue, but database-backed duplicate prevention is unavailable until the older backend process is stopped and Contexa is restarted.';
    console.warn(warning);
    tray?.displayBalloon?.({ title: 'Contexa backend needs restarting', content: 'Meeting capture can continue, but durable session deduplication is unavailable until the updated FastAPI backend is loaded. Restart Contexa when this meeting ends.' });
  }
  return meeting;
}

function connectMeetingSocket(meetingId) {
  const socket = new WebSocket(`${WS_BASE}/ws/meeting/${encodeURIComponent(meetingId)}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out connecting the auto-capture stream to Contexa.')), 12000);
    socket.once('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitForTranscriptionReady(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Deepgram did not confirm the streaming session within 15 seconds. Check DEEPGRAM_API_KEY and backend logs.')), 15000);
    const handler = (data) => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.type === 'transcription.ready') {
        clearTimeout(timer);
        socket.off('message', handler);
        resolve();
      } else if (message.type === 'transcription.error' || message.type === 'error') {
        clearTimeout(timer);
        socket.off('message', handler);
        reject(new Error(message.message || 'Transcription did not start.'));
      }
    };
    socket.on('message', handler);
  });
}

async function startCaptureForWindow(windowInfo) {
  if (currentCapture) return;
  const initialKey = windowInfo.identityKey || meetingKey(windowInfo.processName, windowInfo.title);
  windowInfo = await resolveStableMeetingWindow({
    initialWindow: windowInfo,
    getWindows: getMeetingWindows,
    keyOf: (candidate) => candidate.identityKey || meetingKey(candidate.processName, candidate.title),
  });
  const title = windowInfo.title || `${windowInfo.processName} meeting`;
  const sessionKey = windowInfo.identityKey || meetingKey(windowInfo.processName, title);
  const captureKey = meetingCaptureKey(windowInfo);
  const { browserTabCaptureOnly, chromeTabCaptureOnly, useProcessLoopback } = resolveAudioCapturePlan(windowInfo.processName);
  if (['zoom', 'teams', 'webex'].includes(String(windowInfo.provider || '').toLowerCase())) {
    console.info(`[Meeting session] provider=${windowInfo.provider} process=${windowInfo.pid} window=${windowInfo.windowId || 'unavailable'} semanticKey=${sessionKey} recoveryKey=${captureKey || 'unavailable'}`);
  }
  if (initialKey !== sessionKey) {
    console.info(`Resolved Google Meet call identity before creating the session: ${initialKey} -> ${sessionKey}.`);
  }
  let reusedSession = false;
  let meeting;
  let socket;
  let loopbackCapture;
  let micReader;
  let micPump = null;
  let mixerTimer;
  let micFailure = null;
  let micReading = false;
  let micAvailable = false;
  let micStatus = 'connecting';
  let micDevice = null;
  let micGeneration = 0;
  let micRecoveryTimer = null;
  let micRecoveryInFlight = false;
  let micRecoveryAttempt = 0;
  let micRecoveryCancelled = false;
  let microphoneCaptureReady = false;
  let micUnavailableNotified = false;
  const appQueue = new SampleQueue(PCM_RATE * 3);
  const micQueue = new SampleQueue(PCM_RATE * 3);
  const audioStats = {
    forwardedFrames: 0, suppressedSilentFrames: 0, appActiveFrames: 0, micActiveFrames: 0,
    micBacklogMs: 0, micDroppedMs: 0, appDroppedMs: 0, micPrivacySuppressedMs: 0, lastAudibleAt: 0,
    lastMeetingAudioAt: 0, lastMicAudibleAt: 0,
    lastMicRms: 0, lastMicPeak: 0, maxMicRms: 0, maxMicPeak: 0,
    lastAppRms: 0, lastAppPeak: 0, maxAppRms: 0, maxAppPeak: 0,
  };
  let lastAudioMeterLogAt = 0;

  const publishMicrophoneStatus = () => {
    if (currentCapture?.meetingId === meeting?.id) {
      currentCapture.microphoneAvailable = micAvailable;
      currentCapture.microphoneStatus = micStatus;
      currentCapture.microphoneDevice = micDevice?.name || null;
    }
    updateTrayMenu();
  };

  const closeCurrentMicReader = () => {
    micGeneration += 1;
    micReading = false;
    const pump = micPump;
    const reader = micReader;
    micPump = null;
    micReader = null;
    try { if (pump) pump.stop(); else reader?.(null); } catch (error) { console.warn('Microphone shutdown warning:', error); }
  };

  const stopMicReader = () => {
    micRecoveryCancelled = true;
    clearTimeout(micRecoveryTimer);
    micRecoveryTimer = null;
    micAvailable = false;
    micStatus = 'unavailable';
    closeCurrentMicReader();
    publishMicrophoneStatus();
  };

  const scheduleMicrophoneRecovery = () => {
    if (micRecoveryCancelled || !microphoneCaptureReady || micRecoveryInFlight
      || micRecoveryTimer || !currentCapture || currentCapture.stopping
      || !isMeetingMicCaptureAllowed(currentCapture)) return;
    const delayMs = microphoneRetryDelayMs(micRecoveryAttempt);
    micRecoveryTimer = setTimeout(() => {
      micRecoveryTimer = null;
      void recoverMicrophoneInput();
    }, delayMs);
  };

  const applyMeetingMicState = (value) => {
    const capture = currentCapture?.meetingId === meeting?.id ? currentCapture : null;
    if (isZoomDesktopCapture(capture)) return 'not_tracked';
    const state = updateMeetingMicState(capture, value);
    if (state === 'unmuted') {
      if (!micAvailable && microphoneCaptureReady) {
        micStatus = 'reconnecting';
        publishMicrophoneStatus();
        scheduleMicrophoneRecovery();
      }
      return state;
    }

    clearTimeout(micRecoveryTimer);
    micRecoveryTimer = null;
    const nextMicStatus = state === 'muted' ? 'muted' : 'mute_state_unverified';
    const statusChanged = micAvailable || micReading || micStatus !== nextMicStatus;
    if (micReading) closeCurrentMicReader();
    micAvailable = false;
    micStatus = nextMicStatus;
    if (statusChanged) publishMicrophoneStatus();
    return state;
  };

  const handleMicError = (error) => {
    if (!micReading) return;
    micFailure = error;
    micReading = false;
    micAvailable = false;
    micStatus = 'reconnecting';
    micGeneration += 1;
    const failedPump = micPump;
    const failedReader = micReader;
    micPump = null;
    micReader = null;
    try { if (failedPump) failedPump.stop(); else failedReader?.(null); } catch (closeError) {
      console.warn('Could not close the invalidated microphone reader cleanly:', closeError);
    }
    console.error('Microphone capture error:', error);
    publishMicrophoneStatus();

    if (!microphoneCaptureReady) return;

    if (isRecoverableMicrophoneDeviceError(error)) {
      lastCaptureError = 'Windows changed the microphone input. Contexa is reconnecting; the meeting session remains active.';
      if (!micUnavailableNotified) {
        micUnavailableNotified = true;
        tray?.displayBalloon?.({
          title: 'Contexa is reconnecting your microphone',
          content: 'Windows changed the active input device. Meeting capture remains active while Contexa reconnects to the new microphone.',
        });
      }
      publishMicrophoneStatus();
      scheduleMicrophoneRecovery();
      return;
    }

    if (currentCapture?.meetingId === meeting?.id) {
      lastCaptureError = `Microphone input failed: ${error?.message || error}`;
      tray?.displayBalloon?.({ title: 'Contexa microphone unavailable', content: 'The microphone could not be read. Auto Capture is stopping rather than silently omitting your voice.' });
      void stopCapture('Microphone input failed; stopping rather than silently omitting your voice');
    }
  };

  const handleMicChunk = (chunk) => {
    if (micReading && isMeetingMicCaptureAllowed(currentCapture)) {
      micQueue.push(monoPcmBufferToSamples(chunk));
    }
  };

  const openMicrophoneInput = async ({ firstBufferTimeoutMs = 4000, selectedDevice = null } = {}) => {
    const devices = selectedDevice ? null : await listMicrophoneDevices();
    const selected = selectedDevice || selectMicrophoneDevice(devices, micDevice?.id || null);
    if (!selected) {
      throw new Error('No unambiguous Windows microphone input is available. Set a default input device in Windows Settings > System > Sound > Input.');
    }

    const generation = ++micGeneration;
    let firstBufferReceived = false;
    let resolveFirstBuffer;
    let rejectFirstBuffer;
    const firstBuffer = new Promise((resolve, reject) => {
      resolveFirstBuffer = resolve;
      rejectFirstBuffer = reject;
    });
    const reader = mic({
      device: selected.id,
      sampleRate: PCM_RATE,
      channels: 1,
      bitDepth: 16,
      backend: 'miniaudio',
      bufferSize: 50,
    });

    micReader = reader;
    micReading = true;
    micAvailable = false;
    micStatus = 'connecting';
    micDevice = selected;
    micPump = pumpReader(reader, {
      onChunk: (chunk) => {
        if (generation !== micGeneration || !micReading) return;
        handleMicChunk(chunk);
        if (!firstBufferReceived) {
          firstBufferReceived = true;
          resolveFirstBuffer();
        }
      },
      onError: (error) => {
        if (generation !== micGeneration) return;
        if (!firstBufferReceived) rejectFirstBuffer(error);
        handleMicError(error);
      },
    });

    let timeout;
    try {
      await Promise.race([
        firstBuffer,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Microphone ${selected.name} did not produce an audio buffer within ${firstBufferTimeoutMs} ms.`)), firstBufferTimeoutMs);
        }),
      ]);
    } catch (error) {
      if (generation === micGeneration && micReading) closeCurrentMicReader();
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    if (generation !== micGeneration || !micReading) {
      throw micFailure || new Error('The microphone input changed while it was opening.');
    }

    micFailure = null;
    micAvailable = true;
    micStatus = 'available';
    publishMicrophoneStatus();
    return selected;
  };

  const recoverMicrophoneInput = async () => {
    if (micRecoveryInFlight || micRecoveryCancelled || !microphoneCaptureReady
      || !currentCapture || currentCapture.stopping || micAvailable
      || !isMeetingMicCaptureAllowed(currentCapture)) return;
    micRecoveryInFlight = true;
    micRecoveryAttempt += 1;
    const attempt = micRecoveryAttempt;
    try {
      // Devices are re-enumerated on every retry so a headset or fallback microphone
      // that appears after the original endpoint was invalidated can be selected.
      const settledDevice = await waitForStableMicrophoneDevice({
        listDevices: listMicrophoneDevices,
        preferredDeviceId: micDevice?.id || null,
        attempts: 6,
        requiredConsecutive: 2,
        intervalMs: 350,
      });
      if (!isMeetingMicCaptureAllowed(currentCapture)) return;
      if (!settledDevice) throw new Error('Windows has not exposed a stable default microphone input yet.');
      console.info(`Windows microphone endpoint settled after hot-plug: ${settledDevice.name}.`);
      const selected = await openMicrophoneInput({ firstBufferTimeoutMs: 3000, selectedDevice: settledDevice });
      if (!currentCapture || currentCapture.stopping || micRecoveryCancelled) {
        closeCurrentMicReader();
        micAvailable = false;
        micStatus = 'unavailable';
        return;
      }
      if (!isMeetingMicCaptureAllowed(currentCapture)) {
        closeCurrentMicReader();
        micAvailable = false;
        micStatus = currentCapture.meetingAppMuteState === 'muted' ? 'muted' : 'mute_state_unverified';
        publishMicrophoneStatus();
        return;
      }
      micRecoveryAttempt = 0;
      micUnavailableNotified = false;
      if (lastCaptureError.startsWith('Windows changed the microphone input') || lastCaptureError.startsWith('Microphone disconnected.')) lastCaptureError = '';
      console.info(`Microphone input recovered: ${selected.name}. The existing meeting session and transcription stream were kept alive.`);
      tray?.displayBalloon?.({ title: 'Contexa microphone reconnected', content: `${selected.name}
Transcription continues in the current meeting session.` });
      publishMicrophoneStatus();
    } catch (error) {
      if (currentCapture && !isMeetingMicCaptureAllowed(currentCapture)) {
        if (micReading) closeCurrentMicReader();
        micAvailable = false;
        micStatus = currentCapture.meetingAppMuteState === 'muted' ? 'muted' : 'mute_state_unverified';
        publishMicrophoneStatus();
        return;
      }
      if (micReading) closeCurrentMicReader();
      micAvailable = false;
      micStatus = 'reconnecting';
      console.warn(`Microphone recovery attempt ${attempt} failed: ${error?.message || error}`);
      lastCaptureError = 'Microphone disconnected. Contexa is retrying Windows input devices; the meeting session remains active.';
      publishMicrophoneStatus();
    } finally {
      micRecoveryInFlight = false;
      if (!micAvailable && currentCapture && !currentCapture.stopping
        && isMeetingMicCaptureAllowed(currentCapture)) scheduleMicrophoneRecovery();
    }
  };

  try {
    const claimed = continuity.claim(sessionKey, { pid: windowInfo.pid });
    if (claimed) {
      clearTimeout(finalizeTimer);
      finalizeTimer = null;
      try {
        await resumeMeetingSession({ apiBase: API_BASE, meetingId: claimed.meetingId });
        meeting = { id: claimed.meetingId };
        reusedSession = true;
        console.info(`Resumed existing session ${claimed.meetingId} for "${title}" instead of creating a new one.`);
      } catch (resumeError) {
        if (![404, 409].includes(resumeError?.status)) throw resumeError;
        console.warn(`The deferred session ${claimed.meetingId} is no longer resumable; obtaining a valid session for ${sessionKey}.`);
        meeting = await createMeeting(title, sessionKey, windowInfo.processName, captureKey);
        reusedSession = Boolean(meeting.reused_by_server);
      }
    } else {
      // A different meeting is starting: close whatever was waiting, then start fresh.
      await finalizePendingSession('a different meeting started');
      meeting = await createMeeting(title, sessionKey, windowInfo.processName, captureKey);
      reusedSession = Boolean(meeting.reused_by_server);
      if (reusedSession) {
        console.info(`The backend returned existing active session ${meeting.id} for stable meeting identity ${sessionKey}.`);
      }
    }
    socket = await connectMeetingSocket(meeting.id);
    // A silently dead connection used to leave capture running with nothing transcribed. Stop,
    // and let the monitor restart capture in the SAME session shortly afterwards.
    const openedSocket = socket;
    openedSocket.on('close', (code) => {
      if (currentCapture?.socket !== openedSocket || currentCapture.stopping) return;
      console.warn(`Contexa transcription connection closed unexpectedly (code ${code}); reconnecting to the same session.`);
      lastStartAttemptAt = Date.now() - 20_000; // allow a restart on the next polls
      void stopCapture('The Contexa transcription connection closed unexpectedly');
    });
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.type === 'transcript.segment') {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('contexa:transcript', message);
        }
        if (message.is_final && message.segment?.text) {
          const source = message.segment.audio_channel === 1 ? 'you/microphone' : `meeting speaker ${Number(message.segment.speaker_id ?? 0) + 1}`;
          console.info(`[${title}] ${source}: ${message.segment.text}`);
        }
      } else if (message.type === 'audio.chunk.received' && Number(message.audio_chunks_missing || 0) > 0) {
        const missing = Number(message.audio_chunks_missing || 0);
        const missingMs = Number(message.audio_missing_ms || 0);
        console.warn(`[${title}] Audio delivery sequence gap detected: missing_chunks=${missing} estimated_missing_ms=${missingMs}; subsequent transcript timestamps are compensated, but missing speech cannot be reconstructed.`);
      } else if (message.type === 'transcription.error') {
        lastCaptureError = String(message.message || 'Deepgram reported a transcription error.');
        console.error('Transcription provider error:', message.message);
      }
    });
    socket.send(JSON.stringify({
      type: 'audio.start',
      source: 'desktop_auto',
      audio_format: 'linear16',
      sample_rate: PCM_RATE,
      channels: 2,
      multichannel: true,
      chunk_interval_ms: OUTPUT_FRAME_MS,
      mime_type: browserTabCaptureOnly
        ? 'audio/pcm;encoding=linear16;rate=48000;channels=2;left=meeting-tab;right=microphone'
        : 'audio/pcm;encoding=linear16;rate=48000;channels=2;left=meeting-process;right=microphone',
    }));
    await waitForTranscriptionReady(socket);

    // Chrome browser audio is never captured at process scope. The Contexa extension
    // must attach an explicitly user-authorized meeting-tab stream to appQueue instead.
    // Native meeting clients retain process loopback. Other browser processes are
    // deliberately microphone-only until an isolated tab-capture extension exists.
    if (!useProcessLoopback) {
      if (chromeTabCaptureOnly) {
        console.info(`[Chrome tab audio] Waiting for the user to click the Contexa extension on the detected meeting tab (PID ${windowInfo.pid}). Browser-wide process loopback is disabled.`);
      } else {
        console.info(`[Isolated browser audio] ${windowInfo.processName} is detected, but no tab-capture extension is installed for this browser. Browser-wide process loopback is disabled; only the microphone channel is available.`);
      }
    } else {
      loopbackCapture = new loopback.LoopbackCapture();
      loopbackCapture.start(windowInfo.pid, true, (chunk) => {
        if (Buffer.isBuffer(chunk)) appQueue.push(stereoPcmToMono(chunk));
      });
    }

    // Pin the active Windows endpoint by its current device ID. If Windows invalidates
    // it during headset insertion/removal, recoverMicrophoneInput re-enumerates devices
    // and opens the newly selected default input without ending the meeting session.
    const selectedMicrophone = await openMicrophoneInput();
    console.info(`Microphone reader started (backend=${micReader?.backend || 'miniaudio'}, requested_rate=${PCM_RATE} Hz, device=${selectedMicrophone.name}).`);

    // Wait for real mic buffers, not merely for the device object to be created.
    // A capture session must never silently run without the user's voice channel.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !micAvailable && !micFailure) {
      await sleep(100);
    }
    if (micFailure) throw new Error(`Could not open/read the microphone: ${micFailure.message || micFailure}. Check Windows microphone privacy settings and input devices.`);
    if (!micAvailable) {
      throw new Error('The microphone opened but produced no audio buffers within 4 seconds. Check Windows Settings > Privacy & security > Microphone, your selected input device, and whether another app has exclusive control.');
    }
    if (socket.readyState !== WebSocket.OPEN) throw new Error('The transcription WebSocket closed before capture started.');
    if (appQueue.totalSamples < FRAME_SAMPLES) {
      if (browserTabCaptureOnly) {
        console.info(chromeTabCaptureOnly
          ? 'Chrome tab audio is not connected yet. The microphone channel is live; remote meeting audio will begin only after the Contexa extension is explicitly started on this tab.'
          : 'Isolated tab audio is not available for this browser yet. Browser-wide process audio remains disabled; only the microphone channel is live.');
      } else {
        console.warn(`Meeting process audio has not produced a full buffer yet (PID ${windowInfo.pid}). Capture is starting with mic channel only until the app begins rendering audio.`);
      }
    }

    // 700 ms of audio time (not wall-clock time) after the last audible frame is still forwarded,
    // so Deepgram sees the pause it needs to finalize the sentence.
    const SILENCE_TAIL_FRAMES = 7;
    // Sequence only the frames actually sent. VAD-suppressed silence does not
    // advance this counter, so the backend can distinguish intentional silence
    // from a missing frame in the WebSocket delivery path.
    let audioFrameSequence = 0;
    let framesSinceAudible = Infinity;
    const emitFrame = () => {
      if (!isMeetingMicCaptureAllowed(currentCapture)) {
        // Samples held while muted or while mute state is unverified are intentionally
        // withheld. Keep them out of the queue-overflow/lost-audio counter.
        micQueue.clear({ reason: 'privacy' });
        if (micReading && currentCapture?.meetingAppMuteState === 'unmuted') {
          currentCapture.setMeetingMicState?.('unknown');
        }
      }
      const frame = createStereoFrame(appQueue, micQueue);
      const appLevel = measurePcm16StereoChannel(frame, 0);
      const micLevel = measurePcm16StereoChannel(frame, 1);
      const appActive = isPcmChannelActive(appLevel);
      const micActive = isPcmChannelActive(micLevel);
      audioStats.lastAppRms = appLevel.rms;
      audioStats.lastAppPeak = appLevel.peak;
      audioStats.maxAppRms = Math.max(audioStats.maxAppRms, appLevel.rms);
      audioStats.maxAppPeak = Math.max(audioStats.maxAppPeak, appLevel.peak);
      audioStats.lastMicRms = micLevel.rms;
      audioStats.lastMicPeak = micLevel.peak;
      audioStats.maxMicRms = Math.max(audioStats.maxMicRms, micLevel.rms);
      audioStats.maxMicPeak = Math.max(audioStats.maxMicPeak, micLevel.peak);
      if (appActive) audioStats.appActiveFrames += 1;
      if (micActive) audioStats.micActiveFrames += 1;
      const meterNow = Date.now();
      if (meterNow - lastAudioMeterLogAt >= 2000) {
        lastAudioMeterLogAt = meterNow;
        console.info(`[${title}] Audio input meter (no audio content logged): mic_state=${currentCapture?.meetingAppMuteState || 'unknown'} mic_status=${micStatus} mic_rms=${micLevel.rms} mic_peak=${micLevel.peak} mic_max_rms=${audioStats.maxMicRms} mic_max_peak=${audioStats.maxMicPeak} mic_gate_active=${micActive} app_rms=${appLevel.rms} app_peak=${appLevel.peak} app_gate_active=${appActive} mic_backlog_ms=${Math.round((micQueue.totalSamples / PCM_RATE) * 1000)}`);
      }
      const activityAt = Date.now();
      if (appActive) audioStats.lastMeetingAudioAt = activityAt;
      if (micActive) audioStats.lastMicAudibleAt = activityAt;
      if (appActive || micActive) {
        framesSinceAudible = 0;
        audioStats.lastAudibleAt = activityAt;
      } else {
        framesSinceAudible += 1;
      }
      // Preserve active speech and a short tail, while suppressing long silent periods.
      if (framesSinceAudible >= SILENCE_TAIL_FRAMES) {
        audioStats.suppressedSilentFrames += 1;
        return;
      }
      audioStats.forwardedFrames += 1;
      socket.send(JSON.stringify({
        type: 'audio.chunk.meta',
        sequence: audioFrameSequence++,
        duration_ms: OUTPUT_FRAME_MS,
        // Cumulative counters make loss visible even when an individual metadata/binary
        // pair is delayed or retried. The backend keeps the highest accepted value.
        microphone_queue_dropped_samples: micQueue.droppedSamples,
        meeting_queue_dropped_samples: appQueue.droppedSamples,
        microphone_privacy_suppressed_samples: micQueue.privacySuppressedSamples,
      }));
      socket.send(frame, { binary: true }, (error) => {
        if (error) {
          lastCaptureError = `Could not send audio to Contexa: ${error.message}`;
          console.error(lastCaptureError);
        }
      });
      if (audioStats.forwardedFrames % 500 === 0) {
        console.info(`Audio channel activity: forwarded=${audioStats.forwardedFrames}, meeting_audio_active=${audioStats.appActiveFrames}, microphone_active=${audioStats.micActiveFrames}, mic_backlog_ms=${Math.round(audioStats.micBacklogMs)}, mic_dropped_ms=${Math.round(audioStats.micDroppedMs)}, meeting_dropped_ms=${Math.round(audioStats.appDroppedMs)}`);
      }
    };

    // Pace output against a monotonic clock. A plain setInterval(100) fires about every 109 ms on
    // Windows, which let the microphone backlog grow (late transcripts) until audio was dropped.
    const pacer = new FramePacer({ frameMs: OUTPUT_FRAME_MS });
    pacer.start();
    mixerTimer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      let frames = pacer.due();
      // Drain any residual backlog (for example after an event-loop stall) a little faster than real time.
      if (micQueue.totalSamples > FRAME_SAMPLES * 3 || appQueue.totalSamples > FRAME_SAMPLES * 3) frames += 1;
      for (let remaining = frames; remaining > 0; remaining -= 1) emitFrame();
      audioStats.micBacklogMs = (micQueue.totalSamples / PCM_RATE) * 1000;
      audioStats.micDroppedMs = (micQueue.droppedSamples / PCM_RATE) * 1000;
      audioStats.appDroppedMs = (appQueue.droppedSamples / PCM_RATE) * 1000;
      audioStats.micPrivacySuppressedMs = (micQueue.privacySuppressedSamples / PCM_RATE) * 1000;
    }, MIXER_TICK_MS);

    currentCapture = {
      meetingId: meeting.id,
      sessionKey,
      captureKey,
      provider: windowInfo.provider || null,
      title,
      processId: windowInfo.pid,
      windowId: windowInfo.windowId || null,
      processName: windowInfo.processName,
      startedAt: Date.now(),
      lastMatchedAt: Date.now(),
      detectionState: 'meeting-window-confirmed',
      socket,
      loopbackCapture,
      appQueue,
      browserTabCaptureOnly,
      chromeTabCaptureOnly,
      tabAudioStatus: browserTabCaptureOnly
        ? chromeTabCaptureOnly ? (tabAudioBridge ? 'waiting_for_authorization' : 'bridge_unavailable') : 'unsupported_browser'
        : null,
      tabAudioSource: null,
      meetingAppMuteState: isZoomDesktopCapture({ provider: windowInfo.provider, browserTabCaptureOnly }) ? 'not_tracked' : 'unknown',
      meetingAppMuteStateUpdatedAt: 0,
      setMeetingMicState: applyMeetingMicState,
      micReader,
      stopMicReader,
      mixerTimer,
      audioStats,
      microphoneAvailable: micAvailable,
      microphoneStatus: micStatus,
      microphoneDevice: micDevice?.name || null,
      stopping: false,
    };
    if (!isZoomDesktopCapture(currentCapture)) applyMeetingMicState('unknown');
    if (!browserTabCaptureOnly && !isZoomDesktopCapture(currentCapture)) {
      currentCapture.micMuteMonitorTimer = setInterval(() => {
        void refreshNativeMeetingMicState(currentCapture);
      }, 500);
      void refreshNativeMeetingMicState(currentCapture);
    } else {
      lastMeetingMicProbeDiagnostic = '';
      lastChromeMicStateDiagnostic = '';
    }
    // Tell every authorized extension tab that a desktop meeting is active. This also
    // prevents link adoption from navigating the persistent tab during native meetings.
    tabAudioBridge?.setMeetingState({ active: true });
    // Reuse a tab authorization from an earlier meeting in this same Chrome tab/window.
    // The bridge only opens its audio gate after matching this active meeting session.
    if (chromeTabCaptureOnly) tabAudioBridge?.attachCurrentMeeting();
    microphoneCaptureReady = true;
    if (!micAvailable && isMeetingMicCaptureAllowed(currentCapture)) {
      micStatus = 'reconnecting';
      scheduleMicrophoneRecovery();
    }
    lastCaptureError = '';
    const microphoneMode = isZoomDesktopCapture(currentCapture)
      ? 'local microphone (Zoom Desktop mute state not tracked; captured for the active Contexa session)'
      : 'local microphone (forwarded only while the meeting mute state is verified unmuted)';
    console.info(`Automatic meeting capture started: ${title} (PID ${windowInfo.pid}); stereo channel 0=${browserTabCaptureOnly ? (chromeTabCaptureOnly ? 'authorized Chrome meeting-tab audio' : 'isolated browser tab audio (not yet connected)') : 'meeting-process audio'}, channel 1=${microphoneMode}; raw audio is not stored.`);
    const chromeTabAudioConnected = chromeTabCaptureOnly && currentCapture?.tabAudioStatus === 'connected';
    const captureNotice = isZoomDesktopCapture(currentCapture)
      ? `${title}\nZoom Desktop mute state is not tracked. Contexa captures your local microphone for the full duration of this meeting session, including when Zoom shows you as muted. Pause or end Contexa capture to stop microphone collection.`
      : browserTabCaptureOnly
        ? chromeTabCaptureOnly
          ? chromeTabAudioConnected
            ? `${title}\nMeeting-tab audio is connected. Authorization lasts while Chrome and Contexa remain open; restarting either app, closing the tab, or moving it to another Chrome window requires authorization again.`
            : `${title}\nMeeting-tab audio is not connected. Click the Contexa extension on this meeting tab to authorize it. Authorization resets when Chrome or Contexa restarts, or when this tab closes or moves. Until connected, only your microphone is captured; browser-wide audio is never captured.`
          : `${title}\nThis browser does not have a Contexa tab-capture extension yet. Browser-wide audio is disabled; only your microphone is captured.`
        : `${title}\nMeeting-process audio and your microphone are transcribed on separate channels. Raw audio is not stored.`;
    tray?.displayBalloon?.({
      title: chromeTabCaptureOnly && !chromeTabAudioConnected ? 'Chrome meeting detected' : 'Contexa is capturing a meeting',
      content: captureNotice,
    });
    updateTrayMenu();
  } catch (error) {
    console.error('Could not start automatic meeting capture:', error);
    clearInterval(mixerTimer);
    clearInterval(currentCapture?.micMuteMonitorTimer);
    stopMicReader();
    try { loopbackCapture?.stop(); } catch { /* best-effort cleanup */ }
    try { socket?.close(); } catch { /* best-effort cleanup */ }
    if (meeting?.id) {
      await sleep(500);
      if (reusedSession) {
        // Keep the original session recoverable for the next attempt.
        await suspendMeeting(meeting.id);
        deferSessionEnd({ meetingId: meeting.id, key: sessionKey, title, pid: windowInfo.pid });
      } else {
        // A failed start must not leave an empty session in the meeting history.
        await endMeetingSession(meeting.id, { discardIfEmpty: true });
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    lastCaptureError = message;
    tray?.displayBalloon?.({ title: 'Contexa could not start capture', content: message });
    updateTrayMenu();
  }
}

async function stopCapture(reason = 'Meeting window disappeared', { endNow = false, suspendOnly = false, persistSession = true, allowNextMeeting = false } = {}) {
  const capture = currentCapture;
  if (!capture || capture.stopping) return;
  capture.stopping = true;
  tabAudioBridge?.stopMeeting(capture.meetingId, reason, { allowNextMeeting });
  tabAudioBridge?.setMeetingState({ active: false, allowNextMeeting });
  currentCapture = null;
  clearInterval(capture.mixerTimer);
  clearInterval(capture.micMuteMonitorTimer);
  try { capture.stopMicReader?.(); } catch (error) { console.warn('Microphone shutdown warning:', error); }
  try { capture.loopbackCapture?.stop(); } catch (error) { console.warn('Loopback shutdown warning:', error); }

  if (capture.socket?.readyState === WebSocket.OPEN) {
    try {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { cleanup(); resolve(); }, 7000);
        const handler = (data, isBinary) => {
          if (isBinary) return;
          let message;
          try { message = JSON.parse(data.toString()); } catch { return; }
          if (message.type === 'message.received' && message.message_type === 'audio.stop') {
            cleanup();
            resolve();
          }
        };
        const cleanup = () => { clearTimeout(timer); capture.socket.off('message', handler); };
        capture.socket.on('message', handler);
        capture.socket.send(JSON.stringify({ type: 'audio.stop', source: 'desktop_auto' }));
      });
      await new Promise((resolve) => {
        if (capture.socket.readyState === WebSocket.CLOSED) return resolve();
        const timer = setTimeout(() => {
          try { capture.socket.terminate(); } catch { /* best effort */ }
          resolve();
        }, 2000);
        capture.socket.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try { capture.socket.close(1000, 'Auto-capture stopped'); } catch {
          clearTimeout(timer);
          try { capture.socket.terminate(); } catch { /* best effort */ }
          resolve();
        }
      });
    } catch (error) {
      console.warn('Could not wait for final Deepgram transcript flush:', error);
      try { capture.socket.terminate(); } catch { /* best effort */ }
    }
  } else {
    try { capture.socket?.terminate(); } catch { /* best effort */ }
  }

  await sleep(500);
  if (persistSession) {
    if (endNow) {
      await endMeetingSession(capture.meetingId, { discardIfEmpty: true });
    } else {
      const suspended = await suspendMeeting(capture.meetingId);
      if (suspended) {
        console.info(`[Meeting session] suspended meeting=${capture.meetingId} recoveryKey=${capture.captureKey || 'unavailable'}`);
      }
      if (!suspendOnly) {
        deferSessionEnd({ meetingId: capture.meetingId, key: capture.sessionKey, title: capture.title, pid: capture.processId });
      }
    }
  }
  console.info(`Automatic meeting capture stopped: ${capture.title}. Reason: ${reason}. Audio stats: ${JSON.stringify(capture.audioStats || {})}`);
  updateTrayMenu();
}

async function monitorMeetingWindows() {
  if (monitorInFlight || !settings.autoCaptureEnabled || process.platform !== 'win32') return;
  monitorInFlight = true;
  try {
    const desktopWindows = await getDesktopWindowSnapshot();
    restartBlocks = reconcileRestartBlocks(restartBlocks, desktopWindows, Date.now());
    const detectedObservations = normalizeMeetingObservations(desktopWindows);
    const activeObservations = markActiveMeetingObservations(detectedObservations, currentCapture);
    const lifecycle = lifecycleRegistry.update(activeObservations, { now: Date.now() });
    const matches = lifecycle.observations;
    lastMonitorError = '';

    const recreatedWebexWindows = matches
      .filter((item) => item.provider === 'webex'
        && item.evidence?.some((evidence) => evidence.kind === 'webex_window_recreated'))
      .map((item) => {
        const previousWindowId = currentCapture?.provider === 'webex'
          && Number(currentCapture.processId) === Number(item.pid)
          ? currentCapture.windowId
          : item.webexCanonicalWindowId;
        return `pid=${item.pid}:${previousWindowId || item.webexCanonicalWindowId}->${item.windowId}:${item.identityKey}`;
      })
      .sort()
      .join(' | ');
    if (recreatedWebexWindows && recreatedWebexWindows !== lastWebexWindowRecreationSnapshot) {
      lastWebexWindowRecreationSnapshot = recreatedWebexWindows;
      console.info(`[Webex desktop] top-level window recreated during the same verified call; preserving its Contexa session identity: ${recreatedWebexWindows}`);
    } else if (!recreatedWebexWindows) {
      lastWebexWindowRecreationSnapshot = '';
    }

    // A terminal-to-present transition is a genuine rejoin of the same stable call ID.
    // It may lift that call's restart block, but ordinary tab returns never do.
    if (restartBlocks.length) {
      const rejoined = lifecycle.events.filter((event) =>
        restartBlocks.some((block) => lifecycleEventMatchesRestartBlock(event, block))
      );
      if (rejoined.length) {
        for (const event of rejoined) {
          console.info(`[Meeting lifecycle] rejoined ${event.provider}/${event.identityKey} (epoch ${event.epoch}); clearing only that meeting's restart block.`);
        }
        restartBlocks = restartBlocks.filter((block) =>
          !rejoined.some((event) => lifecycleEventMatchesRestartBlock(event, block))
        );
      }
    }

    for (const event of lifecycle.events) {
      if (['discovered', 'temporarily_missing', 'missing_expired', 'returned'].includes(event.type)) {
        console.info(`[Meeting lifecycle] ${event.type}: ${event.provider}/${event.identityKey}, state=${event.state}, epoch=${event.epoch}.`);
      }
    }

    // Log only recognized meeting-window metadata. Ordinary window titles can contain
    // document names or other private content and must not be copied into Contexa logs.
    const windowSnapshot = matches
      .map((item) => `${item.provider}/${item.source}:${item.identityKey}:${item.state}:${item.confidence}:${item.pid}:${item.windowFocus}:epoch${item.lifecycleEpoch}`)
      .sort()
      .join(' | ');
    if (windowSnapshot !== lastMeetingWindowSnapshot) {
      lastMeetingWindowSnapshot = windowSnapshot;
      console.info(`[Meeting detector] supported meeting windows: ${windowSnapshot || '(none)'}`);
    }
    // Process-loopback audio cannot distinguish two separate meetings owned by one PID.
    // Fail closed instead of attaching mixed audio to whichever meeting won arbitration.
    const registrySnapshot = lifecycle.snapshot || [];
    const ambiguousMeetingPids = findAmbiguousMeetingProcessIds([...matches, ...registrySnapshot]);
    if (currentCapture && ambiguousMeetingPids.includes(Number(currentCapture.processId))) {
      meetingHandoffTracker.reset();
      const competingIdentities = describeMeetingProcessIdentities([...matches, ...registrySnapshot], currentCapture.processId);
      const missingWindows = registrySnapshot.flatMap((entry) =>
        (entry.windows || []).filter((window) => Number(window.pid) === Number(currentCapture.processId)
          && window.state === 'temporarily_missing')
      );
      const remainingGraceMs = Math.max(0, ...missingWindows.map((window) =>
        lifecycleRegistry.missingGraceMs - Math.max(0, Date.now() - Number(window.missingSince || Date.now()))
      ));
      const recoveryNote = remainingGraceMs > 0
        ? ` A competing window is temporarily missing; Contexa will keep capture paused for up to ${Math.ceil(remainingGraceMs / 1000)}s unless it returns or terminal evidence arrives.`
        : '';
      console.warn(`[Meeting arbitration] pausing capture for PID ${currentCapture.processId}: multiple independent meetings share this process, and process-loopback audio cannot isolate them. Competing observations: ${competingIdentities.join(' | ') || 'identity details unavailable'}.${recoveryNote} Meeting-tab/native isolated capture is required before simultaneous meetings can be captured independently.`);
      await stopCapture('Multiple independent meetings share this process; process-level audio cannot isolate them safely', { suspendOnly: true });
      return;
    }

    // Do not jump to another browser/meeting window merely because the current title
    // briefly changed. Wait for the active target to be absent for the grace period.
    if (currentCapture) {
      const now = Date.now();
      const transition = classifyWindowTransition(matches, currentCapture);

      if (transition.type === 'meeting-ended') {
        restartBlocks = addRestartBlock(restartBlocks, {
          pid: currentCapture.processId,
          provider: currentCapture.provider,
          key: currentCapture.sessionKey,
          windowId: currentCapture.windowId,
          until: now + IDLE_RESTART_BLOCK_MS,
        });
        console.info(`Provider window explicitly reports ${transition.window.state}; finalizing capture for ${currentCapture.meetingId}.`);
        meetingHandoffTracker.reset();
        await stopCapture(`Provider reported meeting ${transition.window.state}`, { endNow: true, allowNextMeeting: true });
        return;
      }

      const handoffCandidate = meetingHandoffTracker.observe(matches, currentCapture, {
        now,
        transitionType: transition.type,
        lastMeetingAudioAt: currentCapture.audioStats?.lastMeetingAudioAt || 0,
        restartBlocks,
      });
      if (handoffCandidate) {
        const previousCapture = currentCapture;
        console.info(`[Meeting arbitration] confirmed foreground ${handoffCandidate.provider} meeting (PID ${handoffCandidate.pid}, identity ${handoffCandidate.identityKey}) after ${Math.round(MEETING_HANDOFF_QUIET_MS / 1000)}s without meeting-side audio from ${previousCapture.provider}; handing off the single capture stream.`);
        // A foreground switch is not evidence that the previous meeting ended. Suspend
        // its session without adding an End Meeting restart block; a later foreground
        // return may reclaim the same persisted session through its capture identity.
        await stopCapture(`A different foreground meeting was selected: ${handoffCandidate.title || handoffCandidate.displayTitle || handoffCandidate.provider}`, { suspendOnly: true });
        await startCaptureForWindow(handoffCandidate);
        return;
      }

      if (transition.type === 'same-window') {
        currentCapture.lastMatchedAt = now;
        if (currentCapture.detectionState === 'browser-tab-unverified') {
          console.info(`Meeting window became identifiable again for session ${currentCapture.meetingId}; continuing the same capture.`);
        }
        currentCapture.detectionState = 'meeting-window-confirmed';
      } else if (transition.type === 'same-meeting-identity-upgrade') {
        const previousKey = currentCapture.sessionKey;
        const upgradedWindowTitle = transition.window.title || currentCapture.title;
        try {
          await upgradeMeetingIdentitySession({
            apiBase: API_BASE,
            meetingId: currentCapture.meetingId,
            sessionKey: transition.sessionKey,
            title: upgradedWindowTitle,
            processName: transition.window.processName,
          });
          currentCapture.sessionKey = transition.sessionKey;
          currentCapture.title = upgradedWindowTitle;
          currentCapture.processName = transition.window.processName || currentCapture.processName;
          currentCapture.lastMatchedAt = now;
          currentCapture.detectionState = 'meeting-window-confirmed';
          console.info(`Google Meet exposed its call ID after capture began; persisted identity upgrade on existing Contexa session ${currentCapture.meetingId}: ${previousKey} -> ${transition.sessionKey}.`);
        } catch (error) {
          currentCapture.lastMatchedAt = now;
          console.error(`Could not persist Google Meet identity upgrade ${previousKey} -> ${transition.sessionKey}; the current session remains provisional and will retry:`, error?.message || error);
        }
      } else if (shouldKeepBrowserCaptureDuringTabSwitch(transition.type, desktopWindows, currentCapture)) {
        // Chrome/Edge usually expose the selected tab's title, not every background tab.
        // When the Meet title disappears but its owning browser process still has a HWND,
        // treat this as an unverified tab/window switch instead of a meeting departure.
        // The existing opted-in capture stream remains attached to the same browser process;
        // the 180-second idle policy still ends a genuinely silent/ended call.
        currentCapture.lastMatchedAt = now;
        if (currentCapture.detectionState !== 'browser-tab-unverified') {
          console.info(`Meeting title temporarily unavailable, but browser process ${currentCapture.processId} is still present. Preserving Contexa session ${currentCapture.meetingId} instead of suspending it.`);
        }
        currentCapture.detectionState = 'browser-tab-unverified';
      } else if (transition.type === 'different-meeting') {
        const differentIdentifiedMeeting = transition.window;
        // A different explicit call ID in the same long-lived browser process is a new meeting,
        // not a title flap. End the old session before starting the new one.
        restartBlocks = addRestartBlock(restartBlocks, {
          pid: currentCapture.processId,
          provider: currentCapture.provider,
          key: currentCapture.sessionKey,
          windowId: currentCapture.windowId,
          until: Date.now() + IDLE_RESTART_BLOCK_MS,
        });
        await stopCapture(`A different meeting identity was detected (${currentCapture.sessionKey} → ${meetingKey(differentIdentifiedMeeting.processName, differentIdentifiedMeeting.title)})`, { endNow: true, allowNextMeeting: true });
        await startCaptureForWindow(differentIdentifiedMeeting);
        return;
      } else if (transition.type === 'same-meeting-new-process') {
        // The same stable call moved to a replacement browser process/window. Defer the end and
        // let SessionContinuity reclaim the same Contexa session by exact meeting identity.
        await stopCapture('The same meeting moved to another application process');
        await startCaptureForWindow(transition.window);
        return;
      }

      const stop = captureStopReason({
        now,
        startedAt: currentCapture.startedAt,
        lastMatchedAt: currentCapture.lastMatchedAt,
        lastAudibleAt: currentCapture.audioStats?.lastAudibleAt || 0,
        lastMeetingAudioAt: currentCapture.audioStats?.lastMeetingAudioAt || 0,
        policy: CAPTURE_POLICY,
      });
      if (stop?.reason === 'window-missing') {
        await stopCapture(`The meeting window was not present for ${Math.round(stop.missingForMs / 1000)} seconds and no one was audible for ${Math.round(stop.quietForMs / 1000)} seconds`);
      } else if (stop?.reason === 'idle') {
        // Microphone-only speech must not keep a departed browser call alive indefinitely.
        // The timeout uses meeting/application audio, while the microphone remains a
        // separate transcript channel. This is a fallback until provider DOM state is
        // available; long meetings with no incoming app audio can be ended by this policy.
        restartBlocks = addRestartBlock(restartBlocks, {
          pid: currentCapture.processId,
          provider: currentCapture.provider,
          key: currentCapture.sessionKey,
          windowId: currentCapture.windowId,
          until: now + IDLE_RESTART_BLOCK_MS,
        });
        const idleSource = stop.activitySource === 'meeting-audio' ? 'meeting-side audio' : 'meeting-side audio (not observed since capture began)';
        await stopCapture(`No ${idleSource} for ${Math.round(stop.quietForMs / 1000)} seconds; ending the automatic capture`, { endNow: true });
      }
      return;
    }

    meetingHandoffTracker.reset();
    const selection = selectStartCandidate(matches, restartBlocks, Date.now(), (windowInfo) => windowInfo.identityKey || meetingKey(windowInfo.processName, windowInfo.title), registrySnapshot);
    restartBlocks = selection.blocks || selection.block || [];
    const match = selection.candidate;
    if (match) {
      const attemptKey = `${match.pid}:${match.identityKey || meetingKey(match.processName, match.title)}`;
      const elapsedSinceAttempt = Date.now() - lastStartAttemptAt;
      if (attemptKey !== lastStartAttemptKey || elapsedSinceAttempt >= 30000) {
        lastStartAttemptKey = attemptKey;
        lastStartAttemptAt = Date.now();
        if (await ensureLocalServices()) await startCaptureForWindow(match);
        else console.warn('Automatic capture paused: local Contexa services are not available yet.');
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== lastMonitorError) {
      console.error('[Meeting detector] monitoring cycle failed:', message);
      lastMonitorError = message;
    }
  } finally {
    monitorInFlight = false;
    updateTrayMenu();
  }
}

function getDesktopStatus() {
  return {
    isDesktop: true,
    autoCaptureEnabled: Boolean(settings.autoCaptureEnabled),
    captureActive: Boolean(currentCapture),
    meetingTitle: currentCapture?.title ?? null,
    captureMode: currentCapture?.browserTabCaptureOnly ? 'browser_tab' : currentCapture ? 'process_loopback' : null,
    tabAudioStatus: currentCapture?.tabAudioStatus ?? null,
    tabAudioTitle: currentCapture?.tabAudioSource?.title ?? null,
    meetingAudioSignal: currentCapture
      ? getAudioSignalStatus(currentCapture.audioStats?.lastMeetingAudioAt)
      : 'not_detected',
    microphoneSignal: currentCapture && isMeetingMicCaptureAllowed(currentCapture)
      ? getAudioSignalStatus(currentCapture.audioStats?.lastMicAudibleAt)
      : 'not_detected',
    meetingAppMuteState: getMeetingMicDisplayState(currentCapture),
    audioDiagnostics: currentCapture?.audioStats ? {
      forwardedFrames: Number(currentCapture.audioStats.forwardedFrames) || 0,
      suppressedSilentFrames: Number(currentCapture.audioStats.suppressedSilentFrames) || 0,
      meetingActiveFrames: Number(currentCapture.audioStats.appActiveFrames) || 0,
      microphoneActiveFrames: Number(currentCapture.audioStats.micActiveFrames) || 0,
      microphoneBacklogMs: Math.round(Number(currentCapture.audioStats.micBacklogMs) || 0),
      microphoneDroppedMs: Math.round(Number(currentCapture.audioStats.micDroppedMs) || 0),
      meetingDroppedMs: Math.round(Number(currentCapture.audioStats.appDroppedMs) || 0),
      microphonePrivacySuppressedMs: Math.round(Number(currentCapture.audioStats.micPrivacySuppressedMs) || 0),
    } : null,
    microphoneAvailable: currentCapture ? Boolean(currentCapture.microphoneAvailable) : false,
    microphoneStatus: currentCapture?.microphoneStatus ?? 'unavailable',
    microphoneDevice: currentCapture?.microphoneDevice ?? null,
    lastCaptureError: lastCaptureError || null,
  };
}

async function enableAutoCapture() {
  if (settings.autoCaptureEnabled) {
    const ready = await ensureLocalServices();
    if (ready) {
      await runSessionCleanup();
      startMonitoring();
    }
    updateTrayMenu();
    return {
      ok: ready,
      message: ready
        ? (currentCapture ? 'Auto Capture is enabled and a meeting is being captured.' : 'Auto Capture is enabled. Contexa is watching for supported meetings.')
        : 'Auto Capture is enabled, but Contexa services are not ready. Check Docker, the backend and database.',
      status: getDesktopStatus(),
    };
  }

  if (![1, 2].includes(Number(settings.consentVersion))) {
    const result = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Enable Auto Capture', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      title: 'Enable Contexa Auto Capture',
      message: 'Contexa keeps meeting audio and your microphone on separate channels. For supported providers, it forwards microphone audio only while the meeting app is verified unmuted. Zoom Workplace Desktop is an exception: its mute state is not tracked, so your microphone remains captured throughout the active Contexa meeting session, even when Zoom shows you as muted.',
      detail: 'Raw audio is streamed for transcription and is not stored by Contexa. When mute detection is supported, microphone audio is blocked whenever the meeting mute control is active or its state cannot be verified. Exception: Zoom Workplace Desktop does not expose a reliable mute state through the current Contexa integration, so its local microphone channel remains active for the full Contexa meeting session, even while Zoom reports you as muted. Your local microphone can therefore pick up your voice and nearby room sounds during a Zoom Desktop meeting. Zoom Web continues to use browser-tab mute detection. For Chrome meetings, the extension checks visible button labels on supported meeting pages and captures only the authorized meeting tab; browser-wide Chrome process audio is not captured. Authorization lasts for the current Chrome and Contexa session. Restarting either app, closing the authorized tab, or moving it to another Chrome window requires authorization again. Teams and Webex desktop retain their existing mute-state detection. Please notify participants and obtain required permissions. You can pause or quit capture at any time.',
    });
    if (result.response !== 0) {
      return { ok: false, message: 'Auto Capture was not enabled.', status: getDesktopStatus() };
    }
    settings.consentVersion = 2;
  }

  const ready = await ensureLocalServices();
  if (!ready) {
    return { ok: false, message: 'Contexa services are not ready. Check Docker, the backend and database.', status: getDesktopStatus() };
  }

  await runSessionCleanup();
  settings.autoCaptureEnabled = true;
  settings.autoCapturePausedByUser = false;
  settings.firstRunPromptSeen = true;
  await saveSettings();
  setStartupEnabled(true);
  startMonitoring();
  updateTrayMenu();
  return { ok: true, message: 'Auto Capture is enabled. Contexa will start when a supported meeting is detected.', status: getDesktopStatus() };
}

async function pauseAutoCapture() {
  settings.autoCaptureEnabled = false;
  settings.autoCapturePausedByUser = true; // stays paused across restarts until the user turns it back on
  restartBlocks = [];
  settings.firstRunPromptSeen = true;
  setStartupEnabled(false);
  stopMonitoring();
  await saveSettings();
  await stopCapture('Auto Capture was paused by the user', { endNow: true });
  await finalizePendingSession('Auto Capture was paused by the user');
  updateTrayMenu();
  return { ok: true, message: 'Auto Capture is paused. No new meeting audio will be captured.', status: getDesktopStatus() };
}

async function endAutoCapturedMeeting(meetingId) {
  const plan = planAutoCaptureEnd(meetingId, currentCapture, Date.now(), IDLE_RESTART_BLOCK_MS);
  if (!plan.ok) {
    return {
      ok: false,
      message: 'A valid meeting session is required.',
      status: getDesktopStatus(),
    };
  }

  if (plan.shouldStop) {
    // Block only the just-ended meeting identity. Other providers (for example Zoom)
    // remain eligible on the next detector poll.
    restartBlocks = addRestartBlock(restartBlocks, plan.restartBlock);
    if (String(currentCapture.provider || '').toLowerCase() === 'webex'
      && lifecycleRegistry.markManuallyEnded(currentCapture.sessionKey, { now: Date.now() })) {
      console.info(`[Meeting lifecycle] Webex session ${currentCapture.sessionKey} was manually ended in Contexa; waiting for a fresh pre-join surface before admitting the next call.`);
    }
    await stopCapture('Meeting ended from the Contexa workspace', { persistSession: false, allowNextMeeting: true });
  }

  return {
    ok: true,
    stopped: plan.shouldStop,
    message: plan.shouldStop ? 'Desktop audio capture has stopped.' : 'No desktop audio stream was attached to this session.',
    status: getDesktopStatus(),
  };
}

ipcMain.handle('contexa:get-status', () => getDesktopStatus());
ipcMain.handle('contexa:enable-auto-capture', () => enableAutoCapture());
ipcMain.handle('contexa:pause-auto-capture', () => pauseAutoCapture());
ipcMain.handle('contexa:end-auto-captured-meeting', (_event, meetingId) => endAutoCapturedMeeting(meetingId));

function updateTrayMenu() {
  if (!tray) return;
  const microphoneHint = currentCapture
    ? isZoomDesktopCapture(currentCapture)
      ? currentCapture.microphoneStatus === 'available' ? ' (Zoom Desktop mute not tracked; local mic on)' : ' (Zoom Desktop mute not tracked)'
      : getFreshMeetingMicState(currentCapture) === 'muted'
        ? ' (microphone muted)'
        : getFreshMeetingMicState(currentCapture) === 'unknown'
          ? ' (microphone forwarding blocked until mute state is verified)'
          : currentCapture.microphoneStatus === 'available' ? '' : ' (microphone reconnecting)'
    : '';
  const browserAudioHint = currentCapture?.browserTabCaptureOnly
    ? currentCapture.chromeTabCaptureOnly
      ? currentCapture.tabAudioStatus === 'connected' ? ' (tab audio connected)' : currentCapture.tabAudioStatus === 'authorized_waiting' ? ' (Chrome tab authorized for this session; waiting for meeting)' : ' (authorize Chrome tab for this session)'
      : ' (isolated tab audio not yet supported for this browser)'
    : '';
  tray.setToolTip(currentCapture
    ? `Contexa — Recording: ${currentCapture.title}${browserAudioHint}${microphoneHint}`
    : settings.autoCaptureEnabled ? 'Contexa — Watching for meetings' : 'Contexa — Auto Capture paused');
  const menu = Menu.buildFromTemplate([
    { label: currentCapture ? `Capturing: ${currentCapture.title}` : settings.autoCaptureEnabled ? 'Auto Capture is enabled' : 'Auto Capture is paused', enabled: false },
    { label: 'Open Contexa', click: () => { void openMainWindow(); void startLocalServices(); } },
    { type: 'separator' },
    {
      label: settings.autoCaptureEnabled ? 'Pause Auto Capture' : 'Enable Auto Capture',
      click: async () => {
        if (settings.autoCaptureEnabled) await pauseAutoCapture();
        else await enableAutoCapture();
        updateTrayMenu();
      },
    },
    { label: 'Open Project README', click: () => shell.openPath(path.resolve(__dirname, '..', 'README.md')) },
    { type: 'separator' },
    { label: 'Quit Contexa', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  isQuitting = true;
  stopMonitoring();
  clearTimeout(finalizeTimer);
  // Any previously deferred session has already been persisted as suspended. Do not
  // convert it to ended merely because the desktop process is closing.
  continuity.release();
  void (async () => {
    try {
      if (currentCapture) {
        await stopCapture('Contexa is closing; preserving the meeting for recovery', { suspendOnly: true });
      }
    } finally {
      try { await tabAudioBridge?.close(); } catch (error) { console.warn('Chrome tab-audio bridge shutdown warning:', error?.message || error); }
      try { uiServer?.close(); } catch { /* best effort */ }
      shutdownComplete = true;
      app.quit();
    }
  })();
});

// Ctrl+C / console termination should get the same best-effort transcript flush and
// persisted suspension as the tray Quit command. A hard kill cannot run this hook;
// active stable-key sessions remain recoverable through POST /api/meetings/auto.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shutdownInProgress || shutdownComplete) return;
    shutdownInProgress = true;
    isQuitting = true;
    stopMonitoring();
    clearTimeout(finalizeTimer);
    continuity.release();
    void (async () => {
      try {
        if (currentCapture) {
          await stopCapture(`Contexa received ${signal}; preserving the meeting for recovery`, { suspendOnly: true });
        }
      } finally {
        try { await tabAudioBridge?.close(); } catch { /* best effort */ }
        app.exit(signal === 'SIGINT' ? 130 : 0);
      }
    })();
  });
}

app.setName('Contexa');
app.setAppUserModelId('com.contexa.desktop');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    if (process.platform !== 'win32') {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Contexa Desktop',
        message: 'This first desktop app build supports Windows 10/11 only.',
        detail: 'This initial desktop capture build supports Windows 10/11 only.',
      });
      app.quit();
      return;
    }

    await loadSettings();
    if (!settings.firstRunPromptSeen && ![1, 2].includes(Number(settings.consentVersion))) {
      const result = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['Enable Auto Capture', 'Not now'],
        defaultId: 0,
        cancelId: 1,
        title: 'Set up Contexa Desktop',
        message: 'Enable hands-free meeting capture?',
        detail: 'When enabled, Contexa watches for supported meeting windows. For supported providers, it forwards your microphone audio only while the meeting mute control is verified unmuted; muted or unknown states block that channel. Exception: Zoom Workplace Desktop mute state is not tracked, so your local microphone is captured for the duration of that Contexa meeting session, including while Zoom shows you as muted. For Chrome, click the Contexa extension on a detected meeting tab to authorize it. That authorization lasts only while Chrome and Contexa remain open; restarting either app, closing the tab, or moving it to another Chrome window requires authorization again. Later supported meetings can reuse the authorized tab while both apps remain open. Contexa forwards audio only from the matching authorized tab and never captures all Chrome-process audio. Raw audio is streamed for transcription and is not stored. You remain responsible for participant notice and consent. You can revoke tab authorization by clicking the extension again, or enable/pause automatic capture from the main window or system tray.',
      });
      settings.firstRunPromptSeen = true;
      if (result.response === 0) {
        settings.consentVersion = 2;
        settings.autoCapturePausedByUser = false;
      } else {
        settings.autoCapturePausedByUser = true;
      }
    } else if (!settings.firstRunPromptSeen) {
      settings.firstRunPromptSeen = true;
    }

    // With recorded consent, Auto Capture is on at every launch unless the user paused it.
    settings.autoCaptureEnabled = resolveAutoCapture(settings);
    await saveSettings();
    setStartupEnabled(settings.autoCaptureEnabled);

    try {
      tabAudioBridge = await createTabAudioBridge({
        getCapture: () => currentCapture,
        onStatus: (event) => {
          if (currentCapture && (!event.meetingId || String(currentCapture.meetingId) === String(event.meetingId))) {
            if (event.status === 'connected') currentCapture.tabAudioStatus = 'connected';
            else if (event.status === 'paused' || event.status === 'authorized' || event.status === 'authorized_waiting' || event.status === 'unsupported_navigation' || event.status === 'tab_moved') currentCapture.tabAudioStatus = 'authorized_waiting';
            else if (event.status === 'revoked' || event.status === 'disconnected') currentCapture.tabAudioStatus = 'waiting_for_authorization';
            else if (event.status === 'meeting_mic_state') {
              currentCapture.setMeetingMicState?.(event.state);
              if (event.stateChanged === true && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('contexa:meeting-mic-state', getMeetingMicDisplayState(currentCapture));
              }
              const diagnostic = `provider=${event.provider || currentCapture.provider}:state=${event.state}:controls=${Number(event.controlsScanned) || 0}:mute_like=${Number(event.muteLikeControls) || 0}:classified=${Number(event.classifiedStates) || 0}`;
              if (diagnostic !== lastChromeMicStateDiagnostic) {
                lastChromeMicStateDiagnostic = diagnostic;
                console.info(`[Chrome meeting microphone mute] ${diagnostic}; microphone audio is forwarded only when the visible meeting control is verified unmuted.`);
              }
            }
            if (event.status === 'connected' || event.status === 'paused' || event.status === 'revoked'
              || event.status === 'disconnected' || event.status === 'unsupported_navigation' || event.status === 'tab_moved') {
              currentCapture.setMeetingMicState?.('unknown');
            }
          }
          if (event.status === 'connected') {
            console.info(`[Chrome tab audio] authorized tab source attached to meeting ${event.meetingId}.`);
          } else if (event.status === 'disconnected') {
            console.warn(`[Chrome tab audio] tab audio authorization disconnected for meeting ${event.meetingId}; browser process loopback remains disabled.`);
          } else if (event.status !== 'meeting_mic_state') {
            console.info(`[Chrome tab audio] source ${event.status} for meeting ${event.meetingId || 'none'}.`);
          }
          if (event.status !== 'meeting_mic_state') updateTrayMenu();
        },
      });
      console.info(`[Chrome tab audio] Local native-messaging relay ready on 127.0.0.1:${tabAudioBridge.port}.`);
    } catch (error) {
      tabAudioBridge = null;
      console.error('Could not initialize the Chrome tab-audio bridge:', error?.message || error);
    }

    const iconPath = path.join(__dirname, 'assets', 'contexa-tray.png');
    tray = new Tray(nativeImage.createFromPath(iconPath));
    tray.on('click', () => { void openMainWindow(); });
    tray.on('double-click', () => { void openMainWindow(); });
    updateTrayMenu();

    // Always open the desktop window at startup. Local API/DB bootstrap runs separately,
    // so the UI can show useful setup/status messages instead of launching a browser.
    await openMainWindow();
    // Bring the API/database up and finish stale-session cleanup BEFORE detection starts.
    // Otherwise the first monitor tick can create/reuse a meeting while cleanup is still
    // closing stale rows from the previous Electron process.
    void startLocalServices();
  });

  app.on('second-instance', () => {
    void openMainWindow();
    if (tray) void startLocalServices();
  });
}
