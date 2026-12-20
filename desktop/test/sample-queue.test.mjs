import test from 'node:test';
import assert from 'node:assert/strict';
import { SampleQueue } from '../sample-queue.mjs';

test('queue overflow counts only samples discarded to enforce the capacity', () => {
  const queue = new SampleQueue(4);
  queue.push(new Int16Array([1, 2, 3]));
  queue.push(new Int16Array([4, 5, 6]));

  assert.equal(queue.totalSamples, 3);
  assert.equal(queue.droppedSamples, 3);
  assert.equal(queue.privacySuppressedSamples, 0);
  assert.deepEqual([...queue.pull(3)], [4, 5, 6]);
});

test('privacy clear is reported separately from queue overflow', () => {
  const queue = new SampleQueue(8);
  queue.push(new Int16Array([1, 2, 3, 4]));
  queue.clear({ reason: 'privacy' });

  assert.equal(queue.totalSamples, 0);
  assert.equal(queue.droppedSamples, 0);
  assert.equal(queue.privacySuppressedSamples, 4);
});

test('ordinary clear retains its existing discard accounting', () => {
  const queue = new SampleQueue(8);
  queue.push(new Int16Array([1, 2, 3]));
  queue.clear();

  assert.equal(queue.droppedSamples, 3);
  assert.equal(queue.privacySuppressedSamples, 0);
});
