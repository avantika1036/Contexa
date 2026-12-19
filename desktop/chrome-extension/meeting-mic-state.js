(() => {
  const host = location.hostname.toLowerCase();
  const provider = host === 'meet.google.com' || host.endsWith('.meet.google.com') ? 'google_meet'
    : host === 'zoom.us' || host.endsWith('.zoom.us') ? 'zoom'
      : host === 'teams.microsoft.com' || host.endsWith('.teams.microsoft.com')
        || host === 'teams.live.com' || host.endsWith('.teams.live.com')
        || host === 'teams.cloud.microsoft' || host.endsWith('.teams.cloud.microsoft') ? 'teams'
        : host === 'webex.com' || host.endsWith('.webex.com') ? 'webex' : null;
  if (!provider || location.protocol !== 'https:') return;
  if (globalThis.__contexaMeetingMicStateInstalled) return;
  globalThis.__contexaMeetingMicStateInstalled = true;

  let lastState = '';
  let pendingReport = null;

  function getVisibleControls() {
    const controls = [];
    const roots = [document.documentElement];
    const visited = new Set();
    while (roots.length > 0) {
      const root = roots.pop();
      if (!root || visited.has(root)) continue;
      visited.add(root);
      for (const element of root.querySelectorAll('*')) {
        if (element.matches('button,[role="button"]')) controls.push(element);
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return controls;
  }

  function classifyControlName(value) {
    const name = String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
      .replace(/\s*(?:\([^)]*\)|[·—-]\s*(?:press|shortcut|ctrl|control|command|⌘).*)$/i, '');
    if (/^(?:unmute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|turn on (?:the )?(?:my )?(?:microphone|mic|audio)|enable (?:the )?(?:my )?(?:microphone|mic|audio))$/i.test(name)) {
      return 'muted';
    }
    if (/^(?:mute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|turn off (?:the )?(?:my )?(?:microphone|mic|audio)|disable (?:the )?(?:my )?(?:microphone|mic|audio))$/i.test(name)) {
      return 'unmuted';
    }
    return null;
  }

  function getMuteState() {
    const states = new Set();
    const controls = getVisibleControls();
    let controlsScanned = 0;
    let muteLikeControls = 0;
    for (const control of controls) {
      if (!control.getClientRects().length || control.disabled || control.getAttribute('aria-disabled') === 'true') continue;
      controlsScanned += 1;
      const names = [
        control.getAttribute('aria-label'),
        control.getAttribute('title'),
        control.getAttribute('data-tooltip'),
        control.getAttribute('data-tooltip-content'),
        control.getAttribute('aria-description'),
        control.innerText,
      ].filter(Boolean);
      if (names.some((value) => /\b(?:mute|unmute|microphone|mic|audio)\b/i.test(value))) muteLikeControls += 1;
      for (const value of names) {
        const state = classifyControlName(value);
        if (state) {
          states.add(state);
          break;
        }
      }
    }
    return {
      state: states.size === 1 ? [...states][0] : 'unknown',
      controlsScanned,
      muteLikeControls,
      classifiedStates: states.size,
    };
  }

  function reportState(force = true) {
    if (pendingReport) clearTimeout(pendingReport);
    pendingReport = null;
    const reading = getMuteState();
    const state = reading.state;
    if (!force && state === lastState) return;
    lastState = state;
    void chrome.runtime.sendMessage({
      type: 'CONTEXTA_MEETING_MIC_STATE',
      provider,
      state,
      controlsScanned: reading.controlsScanned,
      muteLikeControls: reading.muteLikeControls,
      classifiedStates: reading.classifiedStates,
    }).catch(() => undefined);
  }

  function scheduleReport() {
    if (pendingReport) return;
    pendingReport = setTimeout(() => {
      pendingReport = null;
      reportState(false);
    }, 120);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'REQUEST_MEETING_MIC_STATE') reportState();
  });

  const observer = new MutationObserver(scheduleReport);
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
  reportState();
  setInterval(() => {
    const reading = getMuteState();
    if (reading.state !== lastState) reportState();
    else void chrome.runtime.sendMessage({
      type: 'CONTEXTA_MEETING_MIC_STATE',
      provider,
      ...reading,
    }).catch(() => undefined);
  }, 1000);
})();
