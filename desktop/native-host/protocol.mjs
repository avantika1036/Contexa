export const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;

export function encodeJsonFrame(value, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  if (payload.length === 0 || payload.length > maxFrameBytes) {
    throw new RangeError(`JSON frame must contain 1..${maxFrameBytes} bytes.`);
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export class JsonFrameDecoder {
  constructor({ maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
      throw new TypeError('Frame input must be a Buffer or Uint8Array.');
    }
    if (chunk.length) this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    const messages = [];

    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length === 0 || length > this.maxFrameBytes) {
        throw new RangeError(`Invalid JSON frame length: ${length}.`);
      }
      if (this.buffer.length < 4 + length) break;
      const payload = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const message = JSON.parse(payload.toString('utf8'));
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new TypeError('JSON frame must contain an object.');
      }
      messages.push(message);
    }
    return messages;
  }
}
