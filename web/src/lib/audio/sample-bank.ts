// Decoded clip audio in the engine's shared memory (ADR-0009 §2). Each
// upload grows the memory by exactly the pages it needs and copies the
// interleaved f32 PCM into the new pages — the "allocator" is `memory.grow`
// itself. Nothing is freed until the session closes and the memory is
// dropped, which keeps undo trivial: a deleted clip's buffer is still there.

import { OXIDAW_MAX_BUFFERS } from './layout';
import type { BufferEntry } from './shared-engine';

const PAGE_BYTES = 65_536;

export class SampleMemoryFullError extends Error {
  constructor(reason: string) {
    super(`Sample memory is full: ${reason}. Remove unused audio or reopen the session.`);
  }
}

export class SampleBank {
  private readonly entries: BufferEntry[] = [];

  /** `memory` is `null` on the MessagePort fallback: nothing can be uploaded, so nothing plays. */
  constructor(readonly memory: WebAssembly.Memory | null) {}

  get canPlay(): boolean {
    return this.memory !== null;
  }

  /** Buffers uploaded so far; ids are `0..count`. */
  get count(): number {
    return this.entries.length;
  }

  entry(id: number): BufferEntry {
    return this.entries[id];
  }

  /** Copies `pcm` (interleaved, `channels` wide) into engine memory and returns its buffer id. */
  upload(pcm: Float32Array, channels: number): number {
    if (!this.memory) throw new Error('no shared memory: clip playback is unavailable');
    if (this.entries.length >= OXIDAW_MAX_BUFFERS) {
      throw new SampleMemoryFullError(`at most ${OXIDAW_MAX_BUFFERS} audio files per session`);
    }
    const pages = Math.max(1, Math.ceil(pcm.byteLength / PAGE_BYTES));
    let oldPages: number;
    try {
      // `grow` returns the previous size, so the new pages start there.
      oldPages = this.memory.grow(pages);
    } catch {
      throw new SampleMemoryFullError('the 1 GiB limit is reached');
    }
    const byteOffset = oldPages * PAGE_BYTES;
    // Re-read `buffer` after growing: for shared memory the old
    // SharedArrayBuffer still works but keeps its old, shorter length.
    new Float32Array(this.memory.buffer, byteOffset, pcm.length).set(pcm);
    this.entries.push({ byteOffset, frames: pcm.length / channels, channels });
    return this.entries.length - 1;
  }
}
