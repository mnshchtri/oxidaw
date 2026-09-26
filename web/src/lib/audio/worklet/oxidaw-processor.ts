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
// Audio input (ADR-0012 §2, 'sab' mode only): `inputs[0]` — the audio
// interface, when one is connected — is copied into the engine's input
// buffer every block: a mono input is duplicated to both channels, and no
// input is silence. On Firefox, when the device runs at another rate, the
// input arrives through the bridge ring instead (see input-bridge-ring.ts),
// attached with a `{ type: 'input-bridge' }` port message.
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
import { BridgeReader } from '../input-bridge-ring';
import { OXIDAW_MAX_CHANNELS, OXIDAW_RENDER_QUANTUM, type CommandTagValue } from '../layout';
import { TelemetryReader, type TelemetrySnapshot } from '../telemetry';

/**
 * Where the MessagePort-fallback stub engine's `oxidaw_process` writes its
 * planar output, in WASM linear-memory bytes. NOT part of the §10
 * control-block contract, and NOT how the real `oxidaw-wasm` engine works
 * (see `RealEngineAudioBuffers` below) — this offset convention is only
 * used in 'message-port' mode, where the hand-rolled WASM stub
 * (wasm-stub/oxidaw-stub-fallback.wat) is still the engine, per M1's
 * documented scope decision (see the file-header comment on this file and
 * docs/MILESTONES.md's M1 "Known limitations" note): the real engine
 * requires shared memory to instantiate at all, so the non-isolated
 * fallback path keeps using this stub to prove the transport/protocol,
 * not to produce real DSP audio.
 */
const OUTPUT_SCRATCH_BYTE_OFFSET = 0x10000;
const OUTPUT_SCRATCH_MAX_FRAMES = 4096;

/**
 * Real-engine ('sab' mode) interleaved audio scratch buffers — fixes M1
 * integration Bug 1 (wrong audio buffer addressing). Unlike the stub above,
 * `oxidaw-wasm` does NOT use a fixed offset the caller has to know in
 * advance: it exposes two statically-allocated interleaved `f32` scratch
 * buffers via `oxidaw_audio_in_ptr()`/`oxidaw_audio_out_ptr()`, at
 * compiler-chosen addresses elsewhere in linear memory (see
 * docs/dsp/wasm-abi.md, "`oxidaw_audio_in_ptr`/`oxidaw_audio_out_ptr` are
 * new"). Call both once after `oxidaw_init()` succeeds and cache the
 * returned pointers/views — they are stable for the lifetime of the
 * instance (backed by `static`s, not heap-allocated), so there is no need
 * to re-query them every block. Samples are interleaved
 * (`[frame0_ch0, frame0_ch1, frame1_ch0, frame1_ch1, ...]`), not planar.
 */
interface RealEngineAudioBuffers {
  inPtr: number;
  outPtr: number;
  /** One interleaved view over the in-buffer, `RENDER_QUANTUM * MAX_CHANNELS` floats. */
  interleavedIn: Float32Array;
  /** One interleaved view over the out-buffer, `RENDER_QUANTUM * MAX_CHANNELS` floats. */
  interleavedOut: Float32Array;
}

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
  // Only present on the real engine (this file's 'sab' mode) — the
  // MessagePort-fallback stub doesn't export these (Bug 1 fix, see
  // `RealEngineAudioBuffers` above), so they're optional here rather than
  // required on `OxidawExports` as a whole.
  oxidaw_audio_in_ptr?(): number;
  oxidaw_audio_out_ptr?(): number;
  memory?: WebAssembly.Memory;
}

interface RelayedCommand {
  tag: number;
  targetId: number;
  value: number;
  sampleOffset: number;
}

/** Attaches (`buffer` set) or detaches (`null`) the Firefox input bridge. */
interface InputBridgeMessage {
  type: 'input-bridge';
  buffer: SharedArrayBuffer | null;
  /** The input context's rate, which the bridge resamples from. */
  sampleRate: number;
}

function isInputBridgeMessage(data: unknown): data is InputBridgeMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { type?: unknown }).type === 'input-bridge'
  );
}

function isCommandsMessage(
  data: unknown,
): data is { type: 'commands'; commands: RelayedCommand[] } {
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

  // message-port (stub engine) mode only — planar fixed-offset scratch views.
  private outputView0: Float32Array | null = null;
  private outputView1: Float32Array | null = null;

  // sab (real engine) mode only — interleaved scratch buffers at the
  // engine's own compiler-chosen addresses (Bug 1 fix).
  private realAudio: RealEngineAudioBuffers | null = null;
  private bridge: BridgeReader | null = null;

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

    if (opts.mode === 'sab') {
      // Bug 1 fix: query the real engine's own audio-buffer pointers
      // instead of assuming a fixed offset inside the control block. Safe
      // to call unconditionally here — 'sab' mode only ever instantiates
      // the real `oxidaw-wasm` module, which always exports these two.
      const inPtr = exports.oxidaw_audio_in_ptr!();
      const outPtr = exports.oxidaw_audio_out_ptr!();
      this.realAudio = {
        inPtr,
        outPtr,
        interleavedIn: new Float32Array(
          this.memoryBuffer,
          inPtr,
          OXIDAW_RENDER_QUANTUM * OXIDAW_MAX_CHANNELS,
        ),
        interleavedOut: new Float32Array(
          this.memoryBuffer,
          outPtr,
          OXIDAW_RENDER_QUANTUM * OXIDAW_MAX_CHANNELS,
        ),
      };
    } else {
      // message-port mode: the hand-rolled stub engine (see this file's
      // header comment) uses the legacy fixed-offset planar convention.
      this.outputView0 = new Float32Array(
        this.memoryBuffer,
        OUTPUT_SCRATCH_BYTE_OFFSET,
        OUTPUT_SCRATCH_MAX_FRAMES,
      );
      this.outputView1 = new Float32Array(
        this.memoryBuffer,
        OUTPUT_SCRATCH_BYTE_OFFSET + OUTPUT_SCRATCH_MAX_FRAMES * 4,
        OUTPUT_SCRATCH_MAX_FRAMES,
      );
    }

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
    if (isInputBridgeMessage(data)) {
      // Built here, on the message, so process() never allocates.
      this.bridge = data.buffer ? new BridgeReader(data.buffer, data.sampleRate, sampleRate) : null;
      return;
    }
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

  /** Interleaves the audio input into the engine's input buffer. */
  private copyInput(input: Float32Array[] | undefined, numFrames: number): void {
    const dst = this.realAudio!.interleavedIn;
    if (this.bridge) {
      this.bridge.read(dst, numFrames);
      return;
    }
    if (!input || input.length === 0) {
      dst.fill(0, 0, numFrames * OXIDAW_MAX_CHANNELS);
      return;
    }
    const left = input[0];
    const right = input.length > 1 ? input[1] : left; // mono: both sides
    for (let frame = 0; frame < numFrames; frame++) {
      dst[frame * 2] = left[frame];
      dst[frame * 2 + 1] = right[frame];
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!this.ready || !this.exports) {
      // Silence until instantiation + oxidaw_init complete (ADR-0001: no
      // promise awaited here, just a flag checked every block).
      for (const channel of output) channel.fill(0);
      return true;
    }

    const numFrames = output[0]?.length ?? OXIDAW_RENDER_QUANTUM;

    if (this.realAudio) {
      // sab mode, real engine — Bug 1 fix: pass the engine's own
      // in/out pointers (not a fixed offset), and de-interleave its
      // interleaved output into Web Audio's planar channel arrays.
      this.copyInput(inputs[0], numFrames);
      this.exports.oxidaw_process(this.realAudio.inPtr, this.realAudio.outPtr, numFrames);
      const interleaved = this.realAudio.interleavedOut;
      for (let ch = 0; ch < output.length; ch++) {
        const srcCh = Math.min(ch, OXIDAW_MAX_CHANNELS - 1);
        const dst = output[ch];
        for (let frame = 0; frame < numFrames; frame++) {
          dst[frame] = interleaved[frame * OXIDAW_MAX_CHANNELS + srcCh];
        }
      }
    } else if (this.outputView0 && this.outputView1) {
      // message-port mode, stub engine — legacy fixed-offset planar layout.
      this.exports.oxidaw_process(0, OUTPUT_SCRATCH_BYTE_OFFSET, numFrames);
      const channelViews = [this.outputView0, this.outputView1];
      for (let ch = 0; ch < output.length; ch++) {
        const src = channelViews[Math.min(ch, OXIDAW_MAX_CHANNELS - 1)];
        output[ch].set(src.subarray(0, numFrames));
      }
    } else {
      for (const channel of output) channel.fill(0);
      return true;
    }

    this.maybePostTelemetry();
    return true;
  }
}

registerProcessor('oxidaw-engine', OxidawProcessor);
