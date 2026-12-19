const SIGNAL_FRESHNESS_MS = 5000;

export function getAudioSignalStatus(lastActiveAt, now = Date.now()) {
  if (!Number.isFinite(lastActiveAt) || lastActiveAt <= 0) return 'not_detected';
  return now - lastActiveAt <= SIGNAL_FRESHNESS_MS ? 'active' : 'quiet';
}
