// Minimal hand-written ambient declarations for `AudioWorkletGlobalScope`.
//
// TypeScript's bundled `lib.dom.d.ts` declares `AudioWorkletNode` (the
// main-thread side) but NOT `AudioWorkletProcessor`/`registerProcessor`/the
// worklet-scope globals — those live in a different global scope
// (`AudioWorkletGlobalScope`, not `Window`) that TS's DOM lib doesn't model.
// This file exists only so `oxidaw-processor.ts` type-checks; it is not a
// full AudioWorkletGlobalScope typing (no `AudioParamDescriptor`,
// `parameterDescriptors`, etc. — this project doesn't use AudioParam
// automation, see ADR-0002: parameters travel over the command ring/port
// instead).

/** Sample rate of the enclosing `BaseAudioContext`, fixed for its lifetime. */
declare const sampleRate: number;
/** Number of sample-frames rendered since the audio context started. */
declare const currentFrame: number;
/** Same clock as `AudioContext.currentTime`, but read from the rendering thread. */
declare const currentTime: number;

interface AudioWorkletProcessorInit {
  processorOptions?: Record<string, unknown>;
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletProcessorInit);
  /**
   * Called once per render quantum. `inputs`/`outputs` are
   * `[input][channel]` / `[output][channel]` arrays of `Float32Array`, each
   * `sampleRate`-dependent-length (128 at layout v1's `render_quantum`, per
   * §10.3). Return `true` to keep the node alive.
   */
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletProcessorInit) => AudioWorkletProcessor,
): void;
