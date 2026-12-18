const SUPPORTED_PROVIDERS = new Set(['google_meet', 'zoom', 'teams', 'webex']);

function parseHttpsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function providerForMeetingHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  const matches = (domain) => host === domain || host.endsWith(`.${domain}`);
  if (matches('meet.google.com')) return 'google_meet';
  if (matches('zoom.us')) return 'zoom';
  if (matches('teams.microsoft.com') || matches('teams.live.com') || matches('teams.cloud.microsoft')) return 'teams';
  if (matches('webex.com')) return 'webex';
  return null;
}

/**
 * True only for recognizable meeting invitation/join URLs, not provider homepages.
 * Keep this deliberately narrower than provider host detection to avoid hijacking
 * ordinary provider pages opened in a new tab.
 */
export function meetingLinkProvider(value) {
  const url = parseHttpsUrl(value);
  if (!url) return null;
  const provider = providerForMeetingHost(url.hostname);
  if (!SUPPORTED_PROVIDERS.has(provider)) return null;
  let decodedPath = url.pathname || '/';
  try { decodedPath = decodeURIComponent(decodedPath); } catch { /* preserve the encoded path for conservative matching */ }
  const path = decodedPath.toLowerCase();
  const nestedTargets = [...url.searchParams.values()].map((value) => {
    let decoded = value;
    for (let index = 0; index < 2; index += 1) {
      try { decoded = decodeURIComponent(decoded); } catch { break; }
    }
    return decoded.toLowerCase();
  });
  const nestedTargetText = nestedTargets.join(' ');

  if (provider === 'google_meet') {
    return /^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3})(?:\/|$)/.test(path)
      || /^\/lookup\//.test(path) ? provider : null;
  }
  if (provider === 'zoom') {
    return /^\/(?:j|wc|w|join|s|my)\//.test(path) ? provider : null;
  }
  if (provider === 'teams') {
    return /^\/l\/meetup-join\//.test(path)
      || /^\/meet\//.test(path)
      || /^\/v2\/(?:meet|meetings|join)\//.test(path)
      || /\/l\/meetup-join\//.test(nestedTargetText)
      || /\/meet\//.test(nestedTargetText) ? provider : null;
  }
  if (provider === 'webex') {
    return /^\/(?:meet|join)\//.test(path)
      || /^\/wbxmjs\/joinservice\//.test(path)
      || /^\/webappng\/sites\/[^/]+\/meeting\//.test(path)
      || (path === '/j.php' && url.searchParams.has('MTID')) ? provider : null;
  }
  return null;
}

/**
 * Pick an explicitly authorized, connected tab that is waiting for the next call.
 * Never reuse a tab while any authorized tab is currently forwarding meeting audio.
 */
export function selectIdleAuthorizedTab(entries, { targetWindowId = null, hasActiveCapture = false } = {}) {
  if (hasActiveCapture) return null;
  const candidates = [...(entries || [])].filter((entry) =>
    entry
    && Number.isInteger(entry.tabId)
    && entry.portConnected === true
    && entry.allowMeetingLinkAdoption === true
    && !entry.captureId
    && !entry.adopting,
  );
  candidates.sort((left, right) => {
    const leftSameWindow = targetWindowId !== null && left.browserWindowId === targetWindowId ? 1 : 0;
    const rightSameWindow = targetWindowId !== null && right.browserWindowId === targetWindowId ? 1 : 0;
    if (leftSameWindow !== rightSameWindow) return rightSameWindow - leftSameWindow;
    const leftActive = left.active ? 1 : 0;
    const rightActive = right.active ? 1 : 0;
    if (leftActive !== rightActive) return rightActive - leftActive;
    return Number(right.lastActivatedAt || 0) - Number(left.lastActivatedAt || 0);
  });
  return candidates[0] || null;
}
