// SPSC command ring producer — UI thread side of ARCHITECTURE.md §10.5.
//
// Exactly one producer (the UI thread) is ever expected to call `push`. The
// consumer (the audio thread, inside the AudioWorkletProcessor / WASM engine)
// is on the other side of the SharedArrayBuffer and is not implemented here —
// see docs/adr/0001-audio-runtime-wasm-audioworklet.md for why the consumer
// lives in Rust/WASM rather than TS.

import {
  clamp,
  commandSlotByteOffset,
  COMMAND_SLOT_FIELD_OFFSET,
  FREQUENCY_RANGE_HZ,
  GAIN_RANGE_LINEAR,
  OXIDAW_COMMAND_CAPACITY,
  PRODUCER_OFFSET,
  CONSUMER_OFFSET,
  TRACK_GAIN_RANGE_LINEAR,
  CommandTag,
  type CommandTagValue,
} from './layout';
import type { MonitorMode } from './transport';

export interface Command {
  tag: CommandTagValue;
  targetId: number;
  /** For SET_FREQUENCY: Hz. For SET_GAIN: linear amplitude (§10.5 — not dB). Ignored for transport commands. */
  value: number;
  /** Frames into the block this command should apply at (`0 <= n < render_quantum`). `0` = "start of block", which is what the UI produces — sub-block scheduling from timed UI actions is out of scope for M1. */
  sampleOffset: number;
}

/**
 * Producer-side handle onto the command ring living inside the shared
 * control block. Constructed once the SAB is available (i.e. only on the
 * `SabTransport` path — the MessagePort fallback never touches this class,
 * see message-port-transport.ts).
 *
 * Byte layout, indices, and the publish protocol below are §10.4/§10.5,
 * transcribed field-for-field — see command-ring.test.ts.
 */
export class CommandRingProducer {
  private readonly i32: Int32Array;
  private readonly u32: Uint32Array;
  private readonly f32: Float32Array;

  /**
   * `controlBlock` must be a view whose byte 0 is the start of the control
   * block (i.e. `oxidaw_shm_ptr()`). Normally a `SharedArrayBuffer` (the
   * `SabTransport` path). Also accepts a plain `ArrayBuffer` — `Atomics`
   * operations are defined on non-shared buffers too (ES2021+) — which is
   * what lets `oxidaw-processor.ts` reuse this exact class *inside* the
   * worklet in MessagePort-fallback mode: there it is relaying
   * postMessage-delivered commands into its own private (non-shared) memory
   * as a same-thread producer, ahead of its own `oxidaw_process` consuming
   * them via the identical §10.5 protocol.
   */
  constructor(controlBlock: SharedArrayBuffer | ArrayBuffer, byteOffset = 0) {
    // Int32Array for Atomics (which requires an Int32Array/BigInt64Array
    // view — Atomics has no unsigned view; we treat the bit pattern as
    // unsigned via `>>> 0` at every read, per §10.4's "never compare the
    // indices with <" note).
    this.i32 = new Int32Array(controlBlock, byteOffset);
    this.u32 = new Uint32Array(controlBlock, byteOffset);
    this.f32 = new Float32Array(controlBlock, byteOffset);
  }

  private get writeIndexWord(): number {
    return PRODUCER_OFFSET.COMMAND_WRITE_INDEX / 4;
  }
  private get readIndexWord(): number {
    return CONSUMER_OFFSET.COMMAND_READ_INDEX / 4;
  }
  private get droppedCountWord(): number {
    return PRODUCER_OFFSET.COMMAND_DROPPED_COUNT / 4;
  }

  /**
   * Publish one command. Returns `true` if written, `false` if the ring was
   * full and the write was dropped (§10.5 backpressure policy: never block,
   * never spin — drop and count).
   */
  push(command: Command): boolean {
    const w = Atomics.load(this.i32, this.writeIndexWord) >>> 0;
    const r = Atomics.load(this.i32, this.readIndexWord) >>> 0;

    if ((w - r) >>> 0 >= OXIDAW_COMMAND_CAPACITY) {
      Atomics.add(this.i32, this.droppedCountWord, 1);
      if (import.meta.env?.DEV) {
        // dev-only overflow signal, per ADR-0002's "surfaced via console.warn
        // in dev builds only" — `no-console` isn't enabled by this repo's
        // eslint config, so no disable directive is needed here.
        console.warn(
          `[oxidaw] command ring full — dropped tag=${command.tag} target=${command.targetId}. ` +
            'This indicates the engine has stalled under normal use (ADR-0002).',
        );
      }
      return false;
    }

    const slotByteOffset = commandSlotByteOffset(w);
    const base = slotByteOffset / 4; // word index into the u32/f32 views (all fields are 4-byte aligned).

    // Plain (non-atomic) stores — the Atomics.store of the write index below
    // is the publish barrier that makes these visible-in-order to the
    // consumer (§10.5 step 4).
    this.u32[base + COMMAND_SLOT_FIELD_OFFSET.TAG / 4] = command.tag;
    this.u32[base + COMMAND_SLOT_FIELD_OFFSET.TARGET_ID / 4] = command.targetId;
    this.f32[base + COMMAND_SLOT_FIELD_OFFSET.VALUE / 4] = command.value;
    this.u32[base + COMMAND_SLOT_FIELD_OFFSET.SAMPLE_OFFSET / 4] = command.sampleOffset;

    Atomics.store(this.i32, this.writeIndexWord, (w + 1) >>> 0);
    return true;
  }

  /** Convenience wrapper for `CMD_SET_FREQUENCY` — clamps to §10.5's documented engine-side range so the UI doesn't rely on the engine's clamp behaving identically. */
  setFrequency(voiceId: number, hz: number, sampleOffset = 0): boolean {
    return this.push({
      tag: CommandTag.SET_FREQUENCY,
      targetId: voiceId,
      value: clamp(hz, FREQUENCY_RANGE_HZ.min, FREQUENCY_RANGE_HZ.max),
      sampleOffset,
    });
  }

  /** Convenience wrapper for `CMD_SET_GAIN` — expects *linear* amplitude (see `dbToLinear` in layout.ts for the UI's dB->linear conversion). */
  setGain(voiceId: number, linearGain: number, sampleOffset = 0): boolean {
    return this.push({
      tag: CommandTag.SET_GAIN,
      targetId: voiceId,
      value: clamp(linearGain, GAIN_RANGE_LINEAR.min, GAIN_RANGE_LINEAR.max),
      sampleOffset,
    });
  }

  /** `CMD_TRANSPORT_PLAY`; `countInFrames` (a u32) holds the playhead for a count-in first (v5). */
  play(sampleOffset = 0, countInFrames = 0): boolean {
    return this.push({
      tag: CommandTag.TRANSPORT_PLAY,
      targetId: clamp(Math.round(countInFrames), 0, 0xffff_ffff),
      value: 0,
      sampleOffset,
    });
  }

  /** `CMD_METRONOME` (v5): the grid click on or off. */
  setMetronome(on: boolean): boolean {
    return this.push({
      tag: CommandTag.METRONOME,
      targetId: 0,
      value: on ? 1 : 0,
      sampleOffset: 0,
    });
  }

  /** `CMD_METRONOME_GAIN` (v5): linear click gain. */
  setMetronomeGain(linearGain: number): boolean {
    return this.push({
      tag: CommandTag.METRONOME_GAIN,
      targetId: 0,
      value: clamp(linearGain, 0, 1),
      sampleOffset: 0,
    });
  }

  /** `CMD_SETTLE` (ADR-0018 §1): every engine smoother jumps to its target. */
  settle(): boolean {
    return this.push({ tag: CommandTag.SETTLE, targetId: 0, value: 0, sampleOffset: 0 });
  }

  stop(sampleOffset = 0): boolean {
    return this.push({ tag: CommandTag.TRANSPORT_STOP, targetId: 0, value: 0, sampleOffset });
  }

  /** `CMD_TRANSPORT_SEEK`: move the playhead to timeline frame `frame` (a u32). */
  seek(frame: number, sampleOffset = 0): boolean {
    return this.push({
      tag: CommandTag.TRANSPORT_SEEK,
      targetId: clamp(Math.floor(frame), 0, 0xffff_ffff),
      value: 0,
      sampleOffset,
    });
  }

  /** `CMD_ARRANGEMENT_SWAP`: switch the engine to table `generation & 1`, which must already be written. */
  arrangementSwap(generation: number): boolean {
    return this.push({
      tag: CommandTag.ARRANGEMENT_SWAP,
      targetId: generation >>> 0,
      value: 0,
      sampleOffset: 0,
    });
  }

  /** `CMD_TRACK_GAIN`: linear gain for a track slot (mute/solo already folded in). */
  setTrackGain(slot: number, linearGain: number): boolean {
    return this.push({
      tag: CommandTag.TRACK_GAIN,
      targetId: slot,
      value: clamp(linearGain, TRACK_GAIN_RANGE_LINEAR.min, TRACK_GAIN_RANGE_LINEAR.max),
      sampleOffset: 0,
    });
  }

  /** `CMD_TRACK_PAN`: −1 (left) … +1 (right) for a track slot. */
  setTrackPan(slot: number, pan: number): boolean {
    return this.push({
      tag: CommandTag.TRACK_PAN,
      targetId: slot,
      value: clamp(pan, -1, 1),
      sampleOffset: 0,
    });
  }

  /**
   * `CMD_EFFECT_PARAM`: parameter `param` of instance `slot`, a plain value
   * in the parameter's unit (the engine clamps it against the descriptor).
   * Non-finite values are dropped rather than written.
   */
  setEffectParam(slot: number, param: number, value: number): boolean {
    if (!Number.isFinite(value)) return false;
    return this.push({
      tag: CommandTag.EFFECT_PARAM,
      targetId: ((slot & 0xff) << 8) | (param & 0xff),
      value,
      sampleOffset: 0,
    });
  }

  /** `CMD_EFFECT_ENABLED`: bypass (`false`) or enable instance `slot`, with a short crossfade. */
  setEffectEnabled(slot: number, enabled: boolean): boolean {
    return this.push({
      tag: CommandTag.EFFECT_ENABLED,
      targetId: slot,
      value: enabled ? 1 : 0,
      sampleOffset: 0,
    });
  }

  /** `CMD_CAPTURE`: start (`true`) or stop writing input blocks to the capture ring (layout v4). */
  setCapture(on: boolean): boolean {
    return this.push({ tag: CommandTag.CAPTURE, targetId: 0, value: on ? 1 : 0, sampleOffset: 0 });
  }

  /** `CMD_TRACK_MONITOR`: mix the input into track `slot` — 0 off, 1 input 1, 2 input 2, 3 both. */
  setTrackMonitor(slot: number, mode: MonitorMode): boolean {
    return this.push({
      tag: CommandTag.TRACK_MONITOR,
      targetId: slot,
      value: mode,
      sampleOffset: 0,
    });
  }

  /** `CMD_NOTE_ON`: start a live note on track `slot`; `pitch` 0..127, `velocity` 0..1. */
  noteOn(slot: number, pitch: number, velocity: number): boolean {
    const p = Math.min(127, Math.max(0, Math.round(pitch)));
    const v = Math.min(1, Math.max(0, velocity));
    return this.push({
      tag: CommandTag.NOTE_ON,
      targetId: slot,
      value: Math.fround(p + v * 0.99),
      sampleOffset: 0,
    });
  }

  /** `CMD_NOTE_OFF`: release the live notes of `pitch` on track `slot`. */
  noteOff(slot: number, pitch: number): boolean {
    const p = Math.min(127, Math.max(0, Math.round(pitch)));
    return this.push({ tag: CommandTag.NOTE_OFF, targetId: slot, value: p, sampleOffset: 0 });
  }

  /** Diagnostics only — reads the producer-visible dropped-write counter (§10.4). */
  get droppedCount(): number {
    return Atomics.load(this.i32, this.droppedCountWord) >>> 0;
  }
}
