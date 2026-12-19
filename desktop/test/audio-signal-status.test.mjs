import test from 'node:test';
import assert from 'node:assert/strict';
import { getAudioSignalStatus } from '../audio-signal-status.mjs';

test('reports whether each audio channel has a recent signal without inferring mute', () => {
  assert.equal(getAudioSignalStatus(0, 10_000), 'not_detected');
  assert.equal(getAudioSignalStatus(8_000, 10_000), 'active');
  assert.equal(getAudioSignalStatus(4_000, 10_000), 'quiet');
  assert.equal(getAudioSignalStatus(Number.NaN, 10_000), 'not_detected');
});
