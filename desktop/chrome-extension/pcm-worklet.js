import { StreamingPcm16Resampler } from './pcm-resampler.js';

class ContexaTabPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetRate = Number(options.processorOptions?.targetRate || 48_000);
    const frameSamples = Number(options.processorOptions?.frameSamples || 4_800);
    this.resampler = new StreamingPcm16Resampler({ inputRate: sampleRate, outputRate: targetRate, frameSamples });
    this.forwardingEnabled = false;
    this.port.onmessage = (event) => {
      if (event.data?.type === 'SET_FORWARDING') this.forwardingEnabled = Boolean(event.data.enabled);
    };
  }

  process(inputs, outputs) {
    const inputChannels = inputs[0] || [];
    const outputChannels = outputs[0] || [];
    if (!inputChannels.length) return true;

    const frameCount = inputChannels[0].length;
    const mono = this.forwardingEnabled ? new Float32Array(frameCount) : null;
    for (let frame = 0; frame < frameCount; frame += 1) {
      let value = 0;
      for (let channel = 0; channel < inputChannels.length; channel += 1) {
        const sample = inputChannels[channel][frame] || 0;
        if (mono) value += sample;
      }
      for (let output = 0; output < outputChannels.length; output += 1) {
        const source = inputChannels[Math.min(output, inputChannels.length - 1)];
        outputChannels[output][frame] = source?.[frame] || 0;
      }
      if (mono) mono[frame] = value / inputChannels.length;
    }

    if (mono) {
      for (const pcmFrame of this.resampler.push(mono)) {
        const transferable = pcmFrame.buffer;
        this.port.postMessage({ type: 'pcm', pcm: transferable }, [transferable]);
      }
    }
    return true;
  }
}

registerProcessor('contexa-tab-pcm', ContexaTabPcmProcessor);
