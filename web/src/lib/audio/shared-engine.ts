// SharedEngineView — main-thread access to layout v2's regions (ADR-0009):
// the buffer table and arrangement tables it writes, and the meters the
// engine writes. Only exists on the SharedArrayBuffer path; the MessagePort
// fallback has no shared memory and so no clip playback.
//
// Ordering: every write here is a plain store. They become visible to the
// engine because the command that makes the engine *look* at them
// (`CMD_ARRANGEMENT_SWAP`) is published with the ring's `Atomics.store`,
// which orders all earlier writes before it (§10.5 step 4).

import {
  arrangementTableOffset,
  ARRANGEMENT_HEADER_SIZE,
  BUFFER_ENTRY_SIZE,
  BUFFER_TABLE_OFFSET,
  CLIP_ENTRY_SIZE,
  CLIP_FIELD_OFFSET,
  METERS_OFFSET,
  OXIDAW_MAX_BUFFERS,
  OXIDAW_MAX_CLIPS,
  OXIDAW_MAX_TRACKS,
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
}

/** Floats `readMeters` fills: `{peak_l, peak_r}` for master, then each track slot. */
export const METER_FLOATS = (1 + OXIDAW_MAX_TRACKS) * 2;

export class SharedEngineView {
  private readonly u32: Uint32Array;
  private readonly f32: Float32Array;

  /**
   * `controlBlock` + `byteOffset` locate the control block (`oxidaw_shm_ptr()`).
   * Views over a shared memory's buffer stay valid after `memory.grow` (a
   * SharedArrayBuffer is never detached), and the control block sits in the
   * engine's static data, below any grown pages, so these are built once.
   */
  constructor(controlBlock: SharedArrayBuffer | ArrayBuffer, byteOffset = 0) {
    this.u32 = new Uint32Array(controlBlock, byteOffset);
    this.f32 = new Float32Array(controlBlock, byteOffset);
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
    });
    this.u32[base / 4] = clips.length;
  }

  /** Copies the meters into `out` (length ≥ `METER_FLOATS`). Values may tear between tracks, which is fine for a meter. */
  readMeters(out: Float32Array): void {
    out.set(this.f32.subarray(METERS_OFFSET / 4, METERS_OFFSET / 4 + METER_FLOATS));
  }
}
