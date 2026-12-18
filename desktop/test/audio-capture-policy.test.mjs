import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAudioCapturePlan } from '../audio-capture-policy.mjs';

test('all browser processes fail closed to tab-scoped audio instead of process loopback', () => {
  for (const processName of ['chrome.exe', 'msedge.exe', 'brave.exe', 'firefox.exe', 'opera.exe', 'opera_gx.exe', 'vivaldi.exe']) {
    const plan = resolveAudioCapturePlan(processName);
    assert.equal(plan.browserTabCaptureOnly, true, processName);
    assert.equal(plan.useProcessLoopback, false, processName);
  }
});

test('only Chrome uses the current Contexa tab-audio extension integration', () => {
  assert.equal(resolveAudioCapturePlan('chrome.exe').chromeTabCaptureOnly, true);
  for (const processName of ['msedge.exe', 'brave.exe', 'firefox.exe', 'vivaldi.exe']) {
    assert.equal(resolveAudioCapturePlan(processName).chromeTabCaptureOnly, false, processName);
  }
});

test('native meeting applications retain the existing process-loopback path', () => {
  for (const processName of ['zoom.exe', 'ms-teams.exe', 'CiscoCollabHost.exe']) {
    const plan = resolveAudioCapturePlan(processName);
    assert.equal(plan.browserTabCaptureOnly, false, processName);
    assert.equal(plan.useProcessLoopback, true, processName);
  }
});
