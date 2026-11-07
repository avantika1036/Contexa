import { isBrowserProcess, makeProviderMatch, normalizeWindowTitle } from './shared.mjs';

const GOOGLE_MEET_TITLE = /google meet|meet\.google|\bmeet\s*[-–|]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i;
// Browser permission prompts and ordinary Meet landing pages are not meeting surfaces.
// Keep explicit waiting-room / pre-join titles eligible as `joining` observations, but
// require a call code for generic page titles so an unjoined Meet homepage cannot compete
// with a real meeting in the same browser process.
const EXCLUDED_TITLE = /\b(?:settings|extensions|history|downloads)\b|\bwants to\b|\buse your microphone\b|\ballow (?:this )?site\b/i;
const JOINING_TITLE = /waiting room|waiting to be admitted|waiting for (?:the )?(?:host|organizer)|connecting to (?:the )?meeting|joining (?:the )?(?:meeting|call)|meeting\s+join(?:ing)?|ready to join|join (?:now|meeting|call)\b/i;
const MEET_CODE = /\b([a-z]{3}-[a-z]{4}-[a-z]{3})\b/i;

export function detectGoogleMeetWindow(processName, title, metadata = {}) {
  const value = normalizeWindowTitle(title);
  if (!isBrowserProcess(processName) || !value || EXCLUDED_TITLE.test(value)) return null;
  if (!GOOGLE_MEET_TITLE.test(value)) return null;

  const code = value.match(MEET_CODE)?.[1]?.toLowerCase() || null;
  // A bare `Google Meet`, `meet.google.com`, or event/page title is not evidence that
  // the browser is in a meeting. Explicit waiting/joining copy remains observable, while
  // ordinary page-title fallbacks are ignored until Meet exposes its call code.
  if (!code && !JOINING_TITLE.test(value)) return null;
  return makeProviderMatch({
    provider: 'google_meet',
    source: 'browser_window',
    rule: code ? 'google_meet_call_code' : 'google_meet_page_title',
    processName,
    meetingId: code,
    confidence: code ? 'high' : 'medium',
  });
}
