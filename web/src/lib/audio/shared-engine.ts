// SharedEngineView — main-thread access to the regions layout v2–v8 add
// (ADR-0009, ADR-0011, ADR-0012, ADR-0014, ADR-0019): the buffer, arrangement,
// effect, tempo, click grid and note tables it writes, the capture ring's placement, and the meters the engine
// writes. Only exists on the SharedArrayBuffer path; the MessagePort
// fallback has no shared memory and so no clip playback.
//
// Ordering: every write here is a plain store. They become visible to the
// engine because the command that makes the engine *look* at them
// (`CMD_ARRANGEMENT_SWAP`) is published with the ring's `Atomics.store`,
// which orders all earlier writes before it (§10.5 step 4).

import type { ClickSegment } from '../project/tempo';
import {
  clickTableOffset,
  CLICK_FIELD_OFFSET,
  CLICK_HEADER_SIZE,
  CLICK_SEGMENT_SIZE,
  OXIDAW_MAX_CLICK_SEGMENTS,
  OXIDAW_MAX_NOTES,
  OXIDAW_SHM_BYTES,
  noteTableOffset,
  NOTE_ENTRY_SIZE,
  NOTE_FIELD_OFFSET,
  NOTE_HEADER_SIZE,
  effectTableOffset,
  EFFECT_FIELD_OFFSET,
  EFFECT_HEADER_SIZE,
  EFFECT_RECORD_SIZE,
  OXIDAW_MAX_EFFECT_PARAMS,
  OXIDAW_MAX_EFFECTS,
  OXIDAW_MAX_TEMPO_SEGMENTS,
  tempoTableOffset,
  TEMPO_HEADER_SIZE,
  TEMPO_SEGMENT_SIZE,
  arrangementTableOffset,
  CAPTURE_FIELD_OFFSET,
  CAPTURE_OFFSET,
  INPUT_METER_INDEX,
  ARRANGEMENT_HEADER_FIELD_OFFSET,
  ARRANGEMENT_HEADER_SIZE,
  BUFFER_ENTRY_SIZE,
  BUFFER_TABLE_OFFSET,
  CLIP_ENTRY_SIZE,
  CLIP_FIELD_OFFSET,
  METERS_OFFSET,
  OXIDAW_MAX_BUFFERS,
  OXIDAW_MAX_CLIPS,
} from './layout';

export interface BufferEntry {
  /** Byte address of the first sample in the engine's linear memory. */
  byteOffset: number;
  frames: number;
  channels: number;
}

export interface ClipEntry {
  bufferId: number;
  trackSlot: number;
  startFrame: number;
  lengthFrames: number;
  sourceOffsetFrames: number;
  /** Linear (v7, ADR-0016 §2). */
  gain: number;
  /** Measured from the record's own edges. */
  fadeInFrames: number;
  fadeOutFrames: number;
}

export interface NoteEntry {
  trackSlot: number;
  /** The note's position in the table; the engine never reads it. */
  noteId: number;
  /** MIDI pitch, 0 to 127. */
  pitch: number;
  /** 0 to 1. */
  velocity: number;
  startFrame: number;
  lengthFrames: number;
}

/** A loop region in timeline frames, `endFrame` exclusive. */
export interface LoopFrames {
  startFrame: number;
  endFrame: number;
}

export interface EffectEntry {
  instanceSlot: number;
  typeId: number;
  epoch: number;
  /** 0 = master, `1 + track slot` = that track. */
  chain: number;
  position: number;
  enabled: boolean;
  /** Bytes from the start of the engine's linear memory; 0 with `arenaLen` 0 for no memory. */
  arenaOffset: number;
  /** f32s. */
  arenaLen: number;
  /** In the effect's parameter order, at most `OXIDAW_MAX_EFFECT_PARAMS`. */
  params: readonly number[];
}

export interface TempoEntry {
  startFrame: number;
  secondsPerBeat: number;
}

/** Floats `readMeters` fills: `{peak_l, peak_r}` for master, then each track slot, then the input. */
export const METER_FLOATS = (1 + INPUT_METER_INDEX) * 2;
/** Where the input's `{peak_l, peak_r}` sit in `readMeters`' output. */
export const INPUT_METER_FLOAT = INPUT_METER_INDEX * 2;

export class SharedEngineView {
  private readonly u32: Uint32Array;
  private readonly f32: Float32Array;
  /** The control block is 64-byte aligned, so every f64 field is 8-aligned. */
  private readonly f64: Float64Array;

  /**
   * `controlBlock` + `byteOffset` locate the control block (`oxidaw_shm_ptr()`).
   * Views over a shared memory's buffer stay valid after `memory.grow` (a
   * SharedArrayBuffer is never detached), and the control block sits in the
   * engine's static data, below any grown pages, so these are built once.
   */
  constructor(
    controlBlock: SharedArrayBuffer | ArrayBuffer,
    /** The control block's address in the engine's memory (`oxidaw_shm_ptr()`). */
    readonly byteOffset = 0,
  ) {
    this.u32 = new Uint32Array(controlBlock, byteOffset);
    this.f32 = new Float32Array(controlBlock, byteOffset);
    this.f64 = new Float64Array(controlBlock, byteOffset, OXIDAW_SHM_BYTES / 8);
  }

  writeBuffer(id: number, entry: BufferEntry): void {
    if (id < 0 || id >= OXIDAW_MAX_BUFFERS) throw new RangeError(`buffer id ${id}`);
    const word = (BUFFER_TABLE_OFFSET + id * BUFFER_ENTRY_SIZE) / 4;
    this.u32[word] = entry.byteOffset;
    this.u32[word + 1] = entry.frames;
    this.u32[word + 2] = entry.channels;
  }

  /** Replaces table `table & 1`. `clips` must be sorted by `trackSlot` (the engine stops at the first out-of-order clip). */
  writeArrangement(table: number, clips: readonly ClipEntry[]): void {
    if (clips.length > OXIDAW_MAX_CLIPS) throw new RangeError(`${clips.length} clips`);
    const base = arrangementTableOffset(table);
    clips.forEach((clip, i) => {
      const word = (base + ARRANGEMENT_HEADER_SIZE + i * CLIP_ENTRY_SIZE) / 4;
      this.u32[word + CLIP_FIELD_OFFSET.BUFFER_ID / 4] = clip.bufferId;
      this.u32[word + CLIP_FIELD_OFFSET.TRACK_SLOT / 4] = clip.trackSlot;
      this.u32[word + CLIP_FIELD_OFFSET.START_FRAME / 4] = clip.startFrame;
      this.u32[word + CLIP_FIELD_OFFSET.LENGTH_FRAMES / 4] = clip.lengthFrames;
      this.u32[word + CLIP_FIELD_OFFSET.SOURCE_OFFSET_FRAMES / 4] = clip.sourceOffsetFrames;
      this.f32[word + CLIP_FIELD_OFFSET.GAIN / 4] = clip.gain;
      this.u32[word + CLIP_FIELD_OFFSET.FADE_IN_FRAMES / 4] = clip.fadeInFrames;
      this.u32[word + CLIP_FIELD_OFFSET.FADE_OUT_FRAMES / 4] = clip.fadeOutFrames;
    });
    this.u32[base / 4] = clips.length;
  }

  /**
   * Replaces note table `table & 1`. `notes` must be sorted by `trackSlot`,
   * then `startFrame` (the engine stops at the first note out of order).
   */
  writeNotes(table: number, notes: readonly NoteEntry[]): void {
    if (notes.length > OXIDAW_MAX_NOTES) throw new RangeError(`${notes.length} notes`);
    const base = noteTableOffset(table);
    notes.forEach((note, i) => {
      const word = (base + NOTE_HEADER_SIZE + i * NOTE_ENTRY_SIZE) / 4;
      this.u32[word + NOTE_FIELD_OFFSET.TRACK_SLOT / 4] = note.trackSlot;
      this.u32[word + NOTE_FIELD_OFFSET.NOTE_ID / 4] = note.noteId;
      this.u32[word + NOTE_FIELD_OFFSET.PITCH / 4] = note.pitch;
      this.f32[word + NOTE_FIELD_OFFSET.VELOCITY / 4] = note.velocity;
      this.u32[word + NOTE_FIELD_OFFSET.START_FRAME / 4] = note.startFrame;
      this.u32[word + NOTE_FIELD_OFFSET.LENGTH_FRAMES / 4] = note.lengthFrames;
    });
    this.u32[base / 4] = notes.length;
  }

  /**
   * One past the last frame any clip in arrangement table `table & 1`, or
   * any note in the note table beside it, plays; 0 when it has none. The
   * offline render (ADR-0018 §1) reads it back to know where the song ends.
   */
  arrangementEnd(table: number): number {
    const base = arrangementTableOffset(table);
    let end = 0;
    const notes = noteTableOffset(table);
    for (let i = 0; i < this.u32[notes / 4]; i++) {
      const word = (notes + NOTE_HEADER_SIZE + i * NOTE_ENTRY_SIZE) / 4;
      end = Math.max(
        end,
        this.u32[word + NOTE_FIELD_OFFSET.START_FRAME / 4] +
          this.u32[word + NOTE_FIELD_OFFSET.LENGTH_FRAMES / 4],
      );
    }
    for (let i = 0; i < this.u32[base / 4]; i++) {
      const word = (base + ARRANGEMENT_HEADER_SIZE + i * CLIP_ENTRY_SIZE) / 4;
      end = Math.max(
        end,
        this.u32[word + CLIP_FIELD_OFFSET.START_FRAME / 4] +
          this.u32[word + CLIP_FIELD_OFFSET.LENGTH_FRAMES / 4],
      );
    }
    return end;
  }

  /**
   * Sets the loop region of arrangement table `table & 1`, in frames
   * (ADR-0015 §2); `null` turns looping off. Written with the table it
   * belongs to, before the swap.
   */
  writeLoop(table: number, region: LoopFrames | null): void {
    const base = arrangementTableOffset(table);
    this.u32[(base + ARRANGEMENT_HEADER_FIELD_OFFSET.LOOP_START_FRAME) / 4] =
      region?.startFrame ?? 0;
    this.u32[(base + ARRANGEMENT_HEADER_FIELD_OFFSET.LOOP_END_FRAME) / 4] = region?.endFrame ?? 0;
  }

  /** Replaces effect table `table & 1`. Only a new instance reads `enabled` and `params`; later changes are commands. */
  writeEffects(table: number, effects: readonly EffectEntry[]): void {
    if (effects.length > OXIDAW_MAX_EFFECTS) throw new RangeError(`${effects.length} effects`);
    const base = effectTableOffset(table);
    effects.forEach((effect, i) => {
      if (effect.params.length > OXIDAW_MAX_EFFECT_PARAMS) {
        throw new RangeError(`${effect.params.length} params`);
      }
      const word = (base + EFFECT_HEADER_SIZE + i * EFFECT_RECORD_SIZE) / 4;
      this.u32[word + EFFECT_FIELD_OFFSET.INSTANCE_SLOT / 4] = effect.instanceSlot;
      this.u32[word + EFFECT_FIELD_OFFSET.TYPE_ID / 4] = effect.typeId;
      this.u32[word + EFFECT_FIELD_OFFSET.EPOCH / 4] = effect.epoch;
      this.u32[word + EFFECT_FIELD_OFFSET.CHAIN / 4] = effect.chain;
      this.u32[word + EFFECT_FIELD_OFFSET.POSITION / 4] = effect.position;
      this.u32[word + EFFECT_FIELD_OFFSET.ENABLED / 4] = effect.enabled ? 1 : 0;
      this.u32[word + EFFECT_FIELD_OFFSET.ARENA_OFFSET / 4] = effect.arenaOffset;
      this.u32[word + EFFECT_FIELD_OFFSET.ARENA_LEN / 4] = effect.arenaLen;
      const params = word + EFFECT_FIELD_OFFSET.PARAMS / 4;
      this.f32.fill(0, params, params + OXIDAW_MAX_EFFECT_PARAMS);
      this.f32.set(effect.params, params);
    });
    this.u32[base / 4] = effects.length;
  }

  /** Replaces tempo table `table & 1`. `segments` must be sorted by `startFrame`, the first at 0. */
  writeTempo(table: number, segments: readonly TempoEntry[]): void {
    if (segments.length > OXIDAW_MAX_TEMPO_SEGMENTS) {
      throw new RangeError(`${segments.length} tempo segments`);
    }
    const base = tempoTableOffset(table);
    segments.forEach((segment, i) => {
      const word = (base + TEMPO_HEADER_SIZE + i * TEMPO_SEGMENT_SIZE) / 4;
      this.u32[word] = segment.startFrame;
      this.f32[word + 1] = segment.secondsPerBeat;
    });
    this.u32[base / 4] = segments.length;
  }

  /** Replaces click grid table `table & 1`. `segments` must be sorted by `startFrame`. */
  writeClicks(table: number, segments: readonly ClickSegment[]): void {
    if (segments.length > OXIDAW_MAX_CLICK_SEGMENTS) {
      throw new RangeError(`${segments.length} click segments`);
    }
    const base = clickTableOffset(table);
    segments.forEach((segment, i) => {
      const at = base + CLICK_HEADER_SIZE + i * CLICK_SEGMENT_SIZE;
      this.u32[(at + CLICK_FIELD_OFFSET.START_FRAME) / 4] = segment.startFrame;
      // Two u16s in one word, `clicks_per_bar` in the low half.
      this.u32[(at + CLICK_FIELD_OFFSET.CLICKS_PER_BAR) / 4] =
        segment.clicksPerBar | (segment.firstClickInBar << 16);
      this.f64[(at + CLICK_FIELD_OFFSET.FRAMES_PER_CLICK) / 8] = segment.framesPerClick;
    });
    this.u32[base / 4] = segments.length;
  }

  /**
   * Places the capture ring (ADR-0012 §3): `capacity` records at
   * `byteOffset` in linear memory. Set before the first `CMD_CAPTURE`,
   * whose publish makes it visible to the engine.
   */
  setCaptureRing(byteOffset: number, capacity: number): void {
    const word = (CAPTURE_OFFSET + CAPTURE_FIELD_OFFSET.RING_BYTE_OFFSET) / 4;
    this.u32[word] = byteOffset;
    this.u32[word + 1] = capacity;
  }

  /** Copies the meters into `out` (length ≥ `METER_FLOATS`). Values may tear between tracks, which is fine for a meter. */
  readMeters(out: Float32Array): void {
    out.set(this.f32.subarray(METERS_OFFSET / 4, METERS_OFFSET / 4 + METER_FLOATS));
  }
}
