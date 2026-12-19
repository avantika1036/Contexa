const VALID_STATES = new Set(['muted', 'unmuted', 'unknown']);
const STATE_LEASE_MS = 4000;

export function normalizeMeetingMicState(value) {
  return VALID_STATES.has(value) ? value : 'unknown';
}

export function classifyMeetingMicState(controlNames) {
  if (!Array.isArray(controlNames)) return 'unknown';
  const states = new Set();
  for (const value of controlNames) {
    const name = String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
      .replace(/\s*(?:\([^)]*\)|[·—-]\s*(?:press|shortcut|ctrl|control|command|⌘).*)$/i, '')
      .replace(/[\s.!,:;]+$/, '')
      .replace(/\s+(?:toggle )?(?:button|control)$/i, '');
    if (/\b(?:currently|is(?:\s+currently)?|are(?:\s+currently)?)\s+muted\b/i.test(name)) {
      states.add('muted');
    } else if (/\b(?:currently|is(?:\s+currently)?|are(?:\s+currently)?)\s+unmuted\b/i.test(name)) {
      states.add('unmuted');
    } else if (/^(?:unmute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|click to unmute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|turn on (?:the )?(?:my )?(?:microphone|mic|audio)|enable (?:the )?(?:my )?(?:microphone|mic|audio)|(?:you(?: are|'re)|(?:audio|microphone|mic)(?:\s+is)?)\s+muted|muted\s+(?:audio|microphone|mic)|(?:audio|microphone|mic)(?:\s+is)?\s+(?:off|disabled)|(?:audio|microphone|mic)\s*:\s*(?:off|disabled)|muted)$/i.test(name)) {
      states.add('muted');
    } else if (/^(?:mute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|click to mute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|turn off (?:the )?(?:my )?(?:microphone|mic|audio)|disable (?:the )?(?:my )?(?:microphone|mic|audio)|(?:you(?: are|'re)|(?:audio|microphone|mic)(?:\s+is)?)\s+unmuted|unmuted\s+(?:audio|microphone|mic)|(?:audio|microphone|mic)(?:\s+is)?\s+(?:on|enabled)|(?:audio|microphone|mic)\s*:\s*(?:on|enabled)|unmuted)$/i.test(name)) {
      states.add('unmuted');
    }
  }
  return states.size === 1 ? [...states][0] : 'unknown';
}

export function updateMeetingMicState(capture, value, updatedAt = Date.now()) {
  if (!capture) return 'unknown';
  const state = normalizeMeetingMicState(value);
  capture.meetingAppMuteState = state;
  capture.meetingAppMuteStateUpdatedAt = Number.isFinite(updatedAt) ? updatedAt : 0;
  if (state !== 'unmuted') capture.micQueue?.clear?.();
  return state;
}

export function getFreshMeetingMicState(capture, now = Date.now()) {
  if (!capture || normalizeMeetingMicState(capture.meetingAppMuteState) !== 'unmuted') {
    return capture ? normalizeMeetingMicState(capture.meetingAppMuteState) : 'unknown';
  }
  const updatedAt = Number(capture.meetingAppMuteStateUpdatedAt);
  return Number.isFinite(updatedAt) && now >= updatedAt && now - updatedAt <= STATE_LEASE_MS
    ? 'unmuted'
    : 'unknown';
}

// Zoom Workplace Desktop currently exposes no reliable local-microphone mute
// control through the Windows accessibility tree used by Contexa. Defer mute
// tracking for that one native provider only. Zoom Web remains browser-tab
// capture and continues to use the extension's verified mute-state observer.
export function isZoomDesktopCapture(capture) {
  return Boolean(capture)
    && String(capture.provider || '').toLowerCase() === 'zoom'
    && capture.browserTabCaptureOnly !== true;
}

export function shouldTrackMeetingMicState(capture) {
  return Boolean(capture) && !isZoomDesktopCapture(capture);
}

export function isMeetingMicCaptureAllowed(capture, now = Date.now()) {
  if (!capture) return false;
  if (isZoomDesktopCapture(capture)) return true;
  return getFreshMeetingMicState(capture, now) === 'unmuted';
}

export function getMeetingMicDisplayState(capture, now = Date.now()) {
  if (!capture) return null;
  if (isZoomDesktopCapture(capture)) return 'not_tracked';
  return getFreshMeetingMicState(capture, now);
}

