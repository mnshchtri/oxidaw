// oxidaw-processor.ts — the real AudioWorkletProcessor, registered via
// `registerProcessor('oxidaw-engine', ...)` and loaded with
// `audioContext.audioWorklet.addModule(...)` (engine-loader.ts).
//
// Implements ADR-0001's module-delivery + readiness protocol and both
// transport modes from ADR-0002:
//
//   - 'sab' mode: `env.memory` is the SAME shared `WebAssembly.Memory` the
//     main thread created (per §10.1 step 1-2) and passed in via
//     `processorOptions.memory`. The main thread reads the control block
//     directly out of that memory — this processor never needs to send
//     telemetry or receive commands over `port` in this mode; `port` is
//     used exactly once, for the one-time `{ type: 'ready', shmPtr }`
//     message (§10.1 step 4).
//
//   - 'message-port' mode: there is no cross-origin isolation, so no shared
//     memory is possible at all (see the file-header comment in
//     wasm-stub/oxidaw-stub-fallback.wat for why that also rules out
//     reusing the SAME wasm build here — this mode instantiates the
//     non-shared-memory module variant against a *private*
//     `WebAssembly.Memory` this processor creates itself). Commands arrive
//     batched over `port` (`{ type: 'commands', commands: [...] }` — see
//     message-port-transport.ts for the wire format this expects) and are
//     relayed into this processor's own private command ring using the
//     exact same `CommandRingProducer`/§10.5 protocol the main thread would
//     use on the shared ring — this all happens on the single rendering
//     thread (the port's `onmessage` and `process()` are never concurrent),
//     so no atomics race exists despite `CommandRingProducer` using them.
//     Telemetry is read back out of that same private block with
//     `TelemetryReader` and posted out over `port` on a throttled cadence
//     (~every 8 blocks ≈ 23ms at 128 frames/48kHz — ADR-0002's "~20-30ms
//     cadence via postMessage, not per-block").
//
// Real-time safety (ADR-0001): `process()` never `await`s anything, never
// allocates unboundedly (the two `Float32Array` views over wasm memory are
// created once in the constructor, not per block), and does no logging on
// the steady-state path.

// `AudioWorkletGlobalScope` ambient globals (sampleRate, registerProcessor,
// AudioWorkletProcessor, etc.) come from ./audioworklet-globals.d.ts, which
// tsconfig.app.json's `include: ["src/**/*.ts", ...]` glob picks up
// automatically — no explicit reference needed.

import { CommandRingProducer } from '../command-ring';
import { OXIDAW_MAX_CHANNELS, OXIDAW_RENDER_QUANTUM, type CommandTagValue } from '../layout';
import { TelemetryReader, type TelemetrySnapshot } from '../telemetry';

/**
 * Where this stub engine's `oxidaw_process` writes its planar output, in
 * WASM linear-memory bytes. NOT part of the §10 control-block contract —
 * ADR-0001 does not pin down a `ptr_out` convention (flagged in the M1
 * report as TBC against the real engine's ABI). Chosen here as a
 * page-aligned address safely past the 0x4100-byte control block, with
 * headroom for channel counts/block sizes larger than layout v1's current
 * 2 channels / 128 frames.
 */
const OUTPUT_SCRATCH_BYTE_OFFSET = 0x10000;
const OUTPUT_SCRATCH_MAX_FRAMES = 4096;

/** Private-memory (`message-port` mode) command relay + telemetry throttle. */
const TELEMETRY_POST_EVERY_N_BLOCKS = 8; // ~23ms at 128 frames / 48kHz.

type TransportMode = 'sab' | 'message-port';

interface OxidawProcessorOptions {
  /** Compiled on the main thread per ADR-0001 (`WebAssembly.compile`), structured-cloned through `processorOptions`. */
  module: WebAssembly.Module;
  mode: TransportMode;
  /** Only present in 'sab' mode — the same shared `Memory` the main thread built its views over (§10.1). */
  memory?: WebAssembly.Memory;
  sampleRate: number;
}

interface OxidawExports {
  oxidaw_shm_ptr(): number;
  oxidaw_shm_len(): number;
  oxidaw_init(sampleRate: number, ptr: number, len: number): number;
  oxidaw_process(ptrIn: number, ptrOut: number, numFrames: number): void;
  memory?: WebAssembly.Memory;
}

interface RelayedCommand {
  tag: number;
  targetId: number;
  value: number;
  sampleOffset: number;
}

function isCommandsMessage(data: unknown): data is { type: 'commands'; commands: RelayedCommand[] } {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { type?: unknown }).type === 'commands' &&
    Array.isArray((data as { commands?: unknown }).commands)
  );
}

class OxidawProcessor extends AudioWorkletProcessor {
  private ready = false;
  private exports: OxidawExports | null = null;
  private memoryBuffer: ArrayBuffer | SharedArrayBuffer | null = null;
  private shmPtr = 0;

  private outputView0: Float32Array | null = null;
  private outputView1: Float32Array | null = null;

  // message-port mode only:
  private readonly mode: TransportMode;
  private commandRelay: CommandRingProducer | null = null;
  private telemetryReader: TelemetryReader | null = null;
  private blocksSinceLastTelemetryPost = 0;

  constructor(options?: AudioWorkletProcessorInit) {
    super(options);
    const opts = options?.processorOptions as OxidawProcessorOptions | undefined;
    this.mode = opts?.mode ?? 'sab';
    if (opts) {
      // Instantiation is async; process() must not await it (ADR-0001), so
      // we kick it off here and gate process() on `this.ready`.
      void this.initialize(opts);
    }
    this.port.onmessage = (event: MessageEvent) => this.handleMessage(event.data);
  }

  private async initialize(opts: OxidawProcessorOptions): Promise<void> {
    const memory =
      opts.mode === 'sab'
        ? opts.memory! // provided by the main thread, per §10.1.
        : new WebAssembly.Memory({ initial: 256, maximum: 4096 }); // private, non-shared.

    const instance = await WebAssembly.instantiate(opts.module, { env: { memory } });
    const exports = instance.exports as unknown as OxidawExports;
    this.exports = exports;
    this.memoryBuffer = memory.buffer;

    const ptr = exports.oxidaw_shm_ptr();
    const len = exports.oxidaw_shm_len();
    const initResult = exports.oxidaw_init(opts.sampleRate, ptr, len);
    if (initResult !== 0) {
      // Nothing sensible to do but stay silent forever and let the main
      // thread's own readiness timeout (engine-loader.ts) surface this.
      return;
    }

    this.shmPtr = ptr;
    this.outputView0 = new Float32Array(this.memoryBuffer, OUTPUT_SCRATCH_BYTE_OFFSET, OUTPUT_SCRATCH_MAX_FRAMES);
    this.outputView1 = new Float32Array(
      this.memoryBuffer,
      OUTPUT_SCRATCH_BYTE_OFFSET + OUTPUT_SCRATCH_MAX_FRAMES * 4,
      OUTPUT_SCRATCH_MAX_FRAMES,
    );

    if (opts.mode === 'message-port') {
      this.commandRelay = new CommandRingProducer(this.memoryBuffer, 0);
      this.telemetryReader = new TelemetryReader(this.memoryBuffer, 0);
      this.port.postMessage({ type: 'ready' });
    } else {
      this.port.postMessage({ type: 'ready', shmPtr: ptr });
    }

    this.ready = true;
  }

  private handleMessage(data: unknown): void {
    if (this.mode !== 'message-port' || !isCommandsMessage(data) || !this.commandRelay) return;
    for (const command of data.commands) {
      // Relayed as-is (already clamped by MessagePortTransport's
      // setFrequency/setGain — layout.ts's clamp — before it was sent); push()
      // re-applies the ring's own overflow bookkeeping, not a second clamp.
      // `tag` crosses postMessage as a plain number (structured clone), so it
      // is re-asserted against CommandTagValue here rather than at the
      // message boundary — §10.5 requires unrecognised tags to be consumed
      // and ignored by the drain, not rejected here.
      this.commandRelay.push({
        tag: command.tag as CommandTagValue,
        targetId: command.targetId,
        value: command.value,
        sampleOffset: command.sampleOffset,
      });
    }
  }

  private maybePostTelemetry(): void {
    if (this.mode !== 'message-port' || !this.telemetryReader) return;
    this.blocksSinceLastTelemetryPost += 1;
    if (this.blocksSinceLastTelemetryPost < TELEMETRY_POST_EVERY_N_BLOCKS) return;
    this.blocksSinceLastTelemetryPost = 0;
    const snapshot: TelemetrySnapshot = this.telemetryReader.read();
    this.port.postMessage({ type: 'telemetry', ...snapshot });
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!this.ready || !this.exports || !this.outputView0 || !this.outputView1) {
      // Silence until instantiation + oxidaw_init complete (ADR-0001: no
      // promise awaited here, just a flag checked every block).
      for (const channel of output) channel.fill(0);
      return true;
    }

    const numFrames = output[0]?.length ?? OXIDAW_RENDER_QUANTUM;
    this.exports.oxidaw_process(0, OUTPUT_SCRATCH_BYTE_OFFSET, numFrames);

    const channelViews = [this.outputView0, this.outputView1];
    for (let ch = 0; ch < output.length; ch++) {
      const src = channelViews[Math.min(ch, OXIDAW_MAX_CHANNELS - 1)];
      output[ch].set(src.subarray(0, numFrames));
    }

    this.maybePostTelemetry();
    return true;
  }
}

registerProcessor('oxidaw-engine', OxidawProcessor);
