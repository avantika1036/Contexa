import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('Chrome meeting content script reports mute toggles from visible control labels', async () => {
  const source = await readFile(new URL('../chrome-extension/meeting-mic-state.js', import.meta.url), 'utf8');
  const messages = [];
  let intervalCallback;
  let muteLabel = 'Mute microphone';
  const control = {
    disabled: false,
    innerText: '',
    getClientRects: () => [{}],
    getAttribute: (name) => name === 'aria-label' ? muteLabel : null,
    matches: () => true,
  };
  const context = {
    location: { hostname: 'meet.google.com', protocol: 'https:' },
    document: {
      documentElement: {
        querySelectorAll: (selector) => selector === '*' ? [control] : [],
      },
    },
    MutationObserver: class {
      observe() {}
    },
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (message) => { messages.push(message); return { ok: true }; },
      },
    },
    setTimeout,
    clearTimeout,
    setInterval: (callback) => { intervalCallback = callback; return 1; },
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.at(-1).state, 'unmuted');
  assert.equal(messages.at(-1).controlsScanned, 1);
  assert.equal(messages.at(-1).muteLikeControls, 1);
  assert.equal(messages.at(-1).classifiedStates, 1);

  muteLabel = 'Unmute microphone';
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.at(-1).state, 'muted');

  control.getClientRects = () => [];
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.at(-1).state, 'unknown');
});

test('Chrome meeting content script inspects controls inside open shadow roots', async () => {
  const source = await readFile(new URL('../chrome-extension/meeting-mic-state.js', import.meta.url), 'utf8');
  const messages = [];
  const control = {
    disabled: false,
    innerText: '',
    getClientRects: () => [{}],
    getAttribute: (name) => name === 'data-tooltip' ? 'Turn off microphone · Ctrl + D' : null,
    matches: () => true,
  };
  const shadowRoot = { querySelectorAll: (selector) => selector === '*' ? [control] : [] };
  const shadowHost = { shadowRoot, matches: () => false };
  const context = {
    location: { hostname: 'meet.google.com', protocol: 'https:' },
    document: {
      documentElement: {
        querySelectorAll: (selector) => selector === '*' ? [shadowHost] : [],
      },
    },
    MutationObserver: class {
      observe() {}
    },
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (message) => { messages.push(message); return { ok: true }; },
      },
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.at(-1).state, 'unmuted');
});

test('Chrome injects meeting mute detection into every authorized provider frame', async () => {
  const [manifestSource, workerSource] = await Promise.all([
    readFile(new URL('../chrome-extension/manifest.json', import.meta.url), 'utf8'),
    readFile(new URL('../chrome-extension/service-worker.js', import.meta.url), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestSource);
  assert.equal(manifest.content_scripts.some((script) =>
    script.js.includes('meeting-mic-state.js') && script.all_frames === true), true);
  assert.match(workerSource, /target:\s*\{\s*tabId:\s*tab\.id,\s*allFrames:\s*true\s*\}/);
});

test('Chrome meeting content script prefers the current accessible label over stale tooltip text', async () => {
  const source = await readFile(new URL('../chrome-extension/meeting-mic-state.js', import.meta.url), 'utf8');
  const messages = [];
  const control = {
    disabled: false,
    innerText: '',
    getClientRects: () => [{}],
    getAttribute: (name) => {
      if (name === 'aria-label') return 'Turn off microphone';
      if (name === 'title') return 'Unmute microphone';
      return null;
    },
    matches: () => true,
  };
  const context = {
    location: { hostname: 'meet.google.com', protocol: 'https:' },
    document: {
      documentElement: {
        querySelectorAll: (selector) => selector === '*' ? [control] : [],
      },
    },
    MutationObserver: class {
      observe() {}
    },
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (message) => { messages.push(message); return { ok: true }; },
      },
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.at(-1).state, 'unmuted');
});

test('Chrome meeting content script is safe to inject again after tab authorization', async () => {
  const source = await readFile(new URL('../chrome-extension/meeting-mic-state.js', import.meta.url), 'utf8');
  let observerCount = 0;
  let intervalCount = 0;
  const context = {
    location: { hostname: 'meet.google.com', protocol: 'https:' },
    document: { documentElement: { querySelectorAll: () => [] } },
    MutationObserver: class {
      constructor() { observerCount += 1; }
      observe() {}
    },
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async () => ({ ok: true }),
      },
    },
    setTimeout,
    clearTimeout,
    setInterval: () => { intervalCount += 1; return 1; },
  };
  const sandbox = vm.createContext(context);
  vm.runInContext(source, sandbox);
  vm.runInContext(source, sandbox);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observerCount, 1);
  assert.equal(intervalCount, 1);
});
