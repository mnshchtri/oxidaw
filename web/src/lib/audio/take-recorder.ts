// Turns capture records into takes (ADR-0012 §4): one float WAV per armed
// track, holding the input channels that track records. Independent of
// OPFS and of the ring so it can be unit-tested; the recorder Worker wires
// it to both.

import { CAPTURE_STOPPED } from './layout';
import { WAV_HEADER_BYTES, wavHeader } from './wav';

/** Which input channels a take records — the track's `input` setting. */
export type TakeChannels = 'in1' | 'in2' | 'stereo';

/** Where a take's bytes go: `FileSystemSyncAccessHandle.write`'s shape. */
export interface TakeSink {
  write(data: Uint8Array, options: { at: number }): number;
}

/**
 * A run of the take recorded in one loop pass (ADR-0015 §3): where it
 * starts on the timeline and in the file. A take recorded without Loop is
 * one pass.
 */
export interface TakePass {
  /** Loop wraps since play, from the capture records. */
  pass: number;
  timelineFrame: number;
  fileFrame: number;
  frames: number;
}

/** A gap longer than this in the timeline isn't a dropout but a jump (a seek), and isn't filled. */
const MAX_FILLED_GAP_SECONDS = 10;

export class TakeRecorder {
  /** Timeline frame of the take's first sample; `null` until the transport has played into it. */
  startFrame: number | null = null;
  /** Frames written so far. */
  frames = 0;
  /** Whether audio was lost (the ring overflowed) or the timeline jumped. */
  dropout = false;
  /** The take's passes, in order; the last one is still growing. */
  readonly passes: TakePass[] = [];

  private readonly width: number;
  private pending = new Float32Array(0);
  private pendingFrames = 0;

  constructor(
    private readonly sink: TakeSink,
    readonly channels: TakeChannels,
    private readonly sampleRate: number,
  ) {
    this.width = channels === 'stereo' ? 2 : 1;
    // Sizes are patched in `finish`; until then a crash leaves a file
    // whose header says it's empty, which the next session cleans up.
    this.sink.write(wavHeader(this.width, sampleRate, 0), { at: 0 });
  }

  /** Where the next record's first frame should fall on the timeline. */
  private get expectedFrame(): number {
    const last = this.passes[this.passes.length - 1];
    return last.timelineFrame + last.frames;
  }

  /**
   * Adds one capture record. Records from while the transport was stopped
   * (pre-roll) are skipped. A forward gap in the timeline — records the
   * engine dropped — is filled with silence so the rest stays in time.
   * A new loop pass starts a new `TakePass` instead: the timeline jumped
   * back, and the file simply carries on.
   */
  push(timelineFrame: number, pcm: Float32Array, frames: number, pass = 0): void {
    if (timelineFrame === CAPTURE_STOPPED || frames === 0) return;
    const last = this.passes[this.passes.length - 1];
    if (this.startFrame === null) this.startFrame = timelineFrame;
    if (!last || last.pass !== pass) {
      const fileFrame = this.frames + this.pendingFrames;
      this.passes.push({ pass, timelineFrame, fileFrame, frames: 0 });
    } else if (timelineFrame !== this.expectedFrame) {
      this.dropout = true;
      const gap = timelineFrame - this.expectedFrame;
      if (gap > 0 && gap <= MAX_FILLED_GAP_SECONDS * this.sampleRate) this.append(null, gap);
    }
    this.append(pcm, frames);
  }

  /** Writes what's buffered. Called after each drain, so memory stays flat however long the take. */
  flush(): void {
    if (this.pendingFrames === 0) return;
    const samples = this.pendingFrames * this.width;
    const bytes = new Uint8Array(this.pending.buffer, 0, samples * 4);
    // Float32Array bytes are in the platform's order; every browser
    // platform is little-endian, as WAV is.
    this.sink.write(bytes, { at: WAV_HEADER_BYTES + this.frames * this.width * 4 });
    this.frames += this.pendingFrames;
    this.pendingFrames = 0;
  }

  /** Flushes and writes the final sizes into the header. Returns the file's size in bytes. */
  finish(): number {
    this.flush();
    const dataBytes = this.frames * this.width * 4;
    this.sink.write(wavHeader(this.width, this.sampleRate, dataBytes), { at: 0 });
    return WAV_HEADER_BYTES + dataBytes;
  }

  /** Buffers `frames` frames of `pcm` (interleaved stereo), or silence for `null`. */
  private append(pcm: Float32Array | null, frames: number): void {
    const needed = (this.pendingFrames + frames) * this.width;
    if (needed > this.pending.length) {
      const grown = new Float32Array(Math.max(needed, this.pending.length * 2));
      grown.set(this.pending.subarray(0, this.pendingFrames * this.width));
      this.pending = grown;
    }
    let at = this.pendingFrames * this.width;
    if (pcm === null) {
      this.pending.fill(0, at, at + frames * this.width);
    } else if (this.channels === 'stereo') {
      this.pending.set(pcm.subarray(0, frames * 2), at);
    } else {
      const channel = this.channels === 'in1' ? 0 : 1;
      for (let i = 0; i < frames; i++) this.pending[at++] = pcm[i * 2 + channel];
    }
    this.pendingFrames += frames;
    this.passes[this.passes.length - 1].frames += frames;
  }
}
