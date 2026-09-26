// input-bridge-processor.ts — the Firefox input bridge's writer (ADR-0012
// §8). Runs in the input-only AudioContext at the device's rate and copies
// each input block into the shared bridge ring, which the engine's worklet
// reads and resamples. Outputs silence: it is connected to that context's
// destination only so the context keeps pulling it.

import { BridgeWriter } from '../input-bridge-ring';

class InputBridgeProcessor extends AudioWorkletProcessor {
  private readonly writer: BridgeWriter;

  constructor(options?: AudioWorkletProcessorInit) {
    super(options);
    const buffer = options?.processorOptions?.buffer as SharedArrayBuffer;
    this.writer = new BridgeWriter(buffer);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (input && input.length > 0) this.writer.write(input[0], input[1]);
    for (const channel of outputs[0] ?? []) channel.fill(0);
    return true;
  }
}

registerProcessor('oxidaw-input-bridge', InputBridgeProcessor);
