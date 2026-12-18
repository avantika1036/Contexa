export class StreamingPcm16Resampler {
  constructor({ inputRate, outputRate = 48_000, frameSamples = 4_800 } = {}) {
    if (!Number.isFinite(inputRate) || inputRate < 8_000 || inputRate > 192_000) {
      throw new RangeError('inputRate must be between 8000 and 192000 Hz.');
    }
    if (!Number.isFinite(outputRate) || outputRate < 8_000 || outputRate > 96_000) {
      throw new RangeError('outputRate must be between 8000 and 96000 Hz.');
    }
    if (!Number.isInteger(frameSamples) || frameSamples < 1) throw new RangeError('frameSamples must be a positive integer.');
    this.step = inputRate / outputRate;
    this.frameSamples = frameSamples;
    this.buffer = [];
    this.position = 0;
    this.frame = new Int16Array(frameSamples);
    this.frameOffset = 0;
  }

  push(samples) {
    if (!samples || typeof samples.length !== 'number') throw new TypeError('samples must be array-like.');
    for (let index = 0; index < samples.length; index += 1) {
      const sample = Number(samples[index]);
      this.buffer.push(Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0);
    }
    const frames = [];
    while (this.position + 1 < this.buffer.length) {
      const index = Math.floor(this.position);
      const fraction = this.position - index;
      const value = this.buffer[index] + (this.buffer[index + 1] - this.buffer[index]) * fraction;
      const scaled = value < 0 ? Math.round(value * 32768) : Math.round(value * 32767);
      this.frame[this.frameOffset++] = Math.max(-32768, Math.min(32767, scaled));
      this.position += this.step;
      if (this.frameOffset === this.frameSamples) {
        frames.push(this.frame);
        this.frame = new Int16Array(this.frameSamples);
        this.frameOffset = 0;
      }
    }
    const consumed = Math.min(Math.floor(this.position), Math.max(0, this.buffer.length - 1));
    if (consumed > 0) {
      this.buffer.splice(0, consumed);
      this.position -= consumed;
    }
    return frames;
  }
}
