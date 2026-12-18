import { isBrowserProcess, normalizeProcessName } from './providers/shared.mjs';

/**
 * Browser process loopback can include unrelated tabs, so browser-owned meetings
 * require an isolated, explicitly authorized tab source. Native meeting clients
 * retain the existing process-loopback path until their isolated integrations exist.
 */
export function resolveAudioCapturePlan(processName) {
  const browserTabCaptureOnly = isBrowserProcess(processName);
  return {
    browserTabCaptureOnly,
    chromeTabCaptureOnly: browserTabCaptureOnly && normalizeProcessName(processName) === 'chrome',
    useProcessLoopback: !browserTabCaptureOnly,
  };
}
