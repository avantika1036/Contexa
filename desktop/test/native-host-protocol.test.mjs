import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeJsonFrame, JsonFrameDecoder } from '../native-host/protocol.mjs';

test('native-host protocol encodes a little-endian length-prefixed UTF-8 JSON object', () => {
  const frame = encodeJsonFrame({ type: 'host.ping', value: 'Contexa' });
  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  assert.deepEqual(JSON.parse(frame.subarray(4).toString('utf8')), { type: 'host.ping', value: 'Contexa' });
});

test('native-host decoder handles partial and coalesced frames', () => {
  const first = encodeJsonFrame({ type: 'one' });
  const second = encodeJsonFrame({ type: 'two', value: 2 });
  const decoder = new JsonFrameDecoder();
  assert.deepEqual(decoder.push(first.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(Buffer.concat([first.subarray(3), second])), [
    { type: 'one' },
    { type: 'two', value: 2 },
  ]);
});

test('native-host decoder rejects oversized and invalid JSON frames', () => {
  const decoder = new JsonFrameDecoder({ maxFrameBytes: 8 });
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32LE(9, 0);
  assert.throws(() => decoder.push(oversized), /Invalid JSON frame length/);

  const invalidJson = Buffer.alloc(4 + 1);
  invalidJson.writeUInt32LE(1, 0);
  invalidJson[4] = 0x7b;
  assert.throws(() => new JsonFrameDecoder().push(invalidJson));
});
