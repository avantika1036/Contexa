import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamingPcm16Resampler } from '../chrome-extension/pcm-resampler.js';

test('streaming PCM resampler converts a 44.1 kHz stream to 48 kHz frames', () => {
  const resampler = new StreamingPcm16Resampler({ inputRate: 44_100, outputRate: 48_000, frameSamples: 4_800 });
  const input = new Float32Array(44_101);
  input.fill(0.25);
  const frames = resampler.push(input);
  assert.equal(frames.length, 10);
  assert.ok(frames.every((frame) => frame instanceof Int16Array && frame.length === 4_800));
  assert.ok(frames[0][100] >= 8_100 && frames[0][100] <= 8_300);
});

test('streaming PCM resampler preserves sample continuity across input blocks', () => {
  const resampler = new StreamingPcm16Resampler({ inputRate: 48_000, outputRate: 48_000, frameSamples: 128 });
  const first = resampler.push(new Float32Array(128).fill(0.1));
  const second = resampler.push(new Float32Array(128).fill(-0.1));
  assert.equal(first.length, 0);
  assert.equal(second.length, 1);
  assert.ok(second[0][0] > 0);
  assert.ok(second[0][127] > 0); // completes the positive block queued by the first push
  const third = resampler.push(new Float32Array(1).fill(-0.1));
  assert.equal(third.length, 1);
  assert.ok(third[0][0] < 0);
});
