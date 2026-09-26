// The capture ring's consumer side (ADR-0012 §3–§4), used by the recorder
// Worker. The engine appends one record per rendered chunk while capture is
// on: a 16-byte header `{timeline_frame, frames, 0, 0}` and up to 128
// interleaved stereo f32 frames. Indices are free-running u32 record
// counters; the engine stores `write_index` with Release after a record,
// and this side stores `read_index` after consuming, which frees the slots.

import {
  CAPTURE_FIELD_OFFSET,
  CAPTURE_OFFSET,
  CAPTURE_RECORD_BYTES,
  CAPTURE_RECORD_FRAMES,
  CAPTURE_RECORD_HEADER_BYTES,
} from './layout';

const PAGE_BYTES = 65_536;
/** Seconds of input the ring holds before the engine starts dropping records. */
export const CAPTURE_RING_SECONDS = 4;

export interface CaptureRingPlacement {
  byteOffset: number;
  capacity: number;
}

/**
 * Grows `memory` by enough pages for ~`CAPTURE_RING_SECONDS` of records at
 * `sampleRate` (≈1.5 MB at 48 kHz). Like clip audio, it's never freed while
 * the session is open.
 */
export function allocateCaptureRing(
  memory: WebAssembly.Memory,
  sampleRate: number,
): CaptureRingPlacement {
  const capacity = Math.ceil((CAPTURE_RING_SECONDS * sampleRate) / CAPTURE_RECORD_FRAMES);
  const pages = Math.ceil((capacity * CAPTURE_RECORD_BYTES) / PAGE_BYTES);
  const byteOffset = memory.grow(pages) * PAGE_BYTES;
  return { byteOffset, capacity };
}

export class CaptureRingReader {
  private readonly index: Int32Array;
  private readonly records: DataView;
  private readonly pcm: Float32Array;
  private readonly capacity: number;

  /**
   * `buffer` is the engine's memory (its buffer at a size that covers the
   * ring), `shmPtr` the control block's address. The ring's placement is
   * read once, here: it doesn't move while a session is open.
   */
  constructor(buffer: SharedArrayBuffer | ArrayBuffer, shmPtr: number) {
    this.index = new Int32Array(buffer, shmPtr + CAPTURE_OFFSET, 0xc0 / 4);
    const placement = new Uint32Array(
      buffer,
      shmPtr + CAPTURE_OFFSET + CAPTURE_FIELD_OFFSET.RING_BYTE_OFFSET,
      2,
    );
    const byteOffset = placement[0];
    this.capacity = placement[1];
    if (byteOffset === 0 || this.capacity === 0) throw new Error('no capture ring is placed');
    this.records = new DataView(buffer, byteOffset, this.capacity * CAPTURE_RECORD_BYTES);
    this.pcm = new Float32Array(buffer, byteOffset, (this.capacity * CAPTURE_RECORD_BYTES) / 4);
  }

  private get writeIndex(): number {
    return Atomics.load(this.index, CAPTURE_FIELD_OFFSET.WRITE_INDEX / 4) >>> 0;
  }

  private get readIndex(): number {
    return Atomics.load(this.index, CAPTURE_FIELD_OFFSET.READ_INDEX / 4) >>> 0;
  }

  /** Records the engine couldn't write because the ring was full, since it started. */
  get dropped(): number {
    return Atomics.load(this.index, CAPTURE_FIELD_OFFSET.DROPPED / 4) >>> 0;
  }

  /** Forgets everything written so far, so a take starts with fresh input. */
  skipToEnd(): void {
    Atomics.store(this.index, CAPTURE_FIELD_OFFSET.READ_INDEX / 4, this.writeIndex | 0);
  }

  /**
   * Hands every pending record to `onRecord` — its timeline frame
   * (`CAPTURE_STOPPED` when the transport was stopped), its interleaved
   * stereo samples (a view into the ring, valid only during the call), its
   * frame count and its loop pass — then frees them. Returns how many there were.
   */
  drain(
    onRecord: (timelineFrame: number, pcm: Float32Array, frames: number, pass: number) => void,
  ): number {
    const write = this.writeIndex;
    let read = this.readIndex;
    const pending = (write - read) >>> 0;
    for (let n = 0; n < pending; n++, read = (read + 1) >>> 0) {
      const at = (read % this.capacity) * CAPTURE_RECORD_BYTES;
      const timelineFrame = this.records.getUint32(at, true);
      // The engine never writes more, but a torn or corrupt header mustn't
      // read past the record.
      const frames = Math.min(this.records.getUint32(at + 4, true), CAPTURE_RECORD_FRAMES);
      const start = (at + CAPTURE_RECORD_HEADER_BYTES) / 4;
      const pass = this.records.getUint32(at + 8, true);
      onRecord(timelineFrame, this.pcm.subarray(start, start + frames * 2), frames, pass);
    }
    Atomics.store(this.index, CAPTURE_FIELD_OFFSET.READ_INDEX / 4, read | 0);
    return pending;
  }
}
