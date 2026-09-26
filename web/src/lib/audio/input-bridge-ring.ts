// The Firefox input bridge's ring (ADR-0012 §8). Firefox can't connect a
// MediaStream to an AudioContext running at a different rate, so the input
// is opened in a second, input-only context at the device's rate. A bridge
// worklet there writes the input into this ring; the engine's worklet reads
// it back, resampled to the engine's rate.
//
// Both sides run on audio threads, so nothing here allocates after
// construction. One writer (the bridge worklet) and one reader (the engine
// worklet): the writer owns `write`, the reader owns `read`, each stored
// with `Atomics.store` after the samples it covers.

/** Frames the ring holds: ~170 ms at 48 kHz, far more than the reader ever lags. */
export const BRIDGE_RING_FRAMES = 8192;
/** Frames the reader keeps buffered: enough to absorb the two contexts' block jitter. */
export const BRIDGE_TARGET_FILL = 512;

const WRITE = 0;
const READ = 1;
const HEADER_BYTES = 16;

/** How hard the reader steers its rate towards the target fill; ±0.5 % at most. */
const DRIFT_GAIN = 0.00002;
const MAX_DRIFT = 0.005;

/** A new ring's backing store, to hand to both worklets. */
export function createBridgeBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(HEADER_BYTES + BRIDGE_RING_FRAMES * 2 * 4);
}

/** Seconds of delay the bridge adds, for the latency estimate. */
export function bridgeLatencySeconds(deviceRate: number): number {
  return BRIDGE_TARGET_FILL / deviceRate;
}

class BridgeRing {
  protected readonly index: Int32Array;
  protected readonly data: Float32Array;

  constructor(buffer: SharedArrayBuffer) {
    this.index = new Int32Array(buffer, 0, 2);
    this.data = new Float32Array(buffer, HEADER_BYTES, BRIDGE_RING_FRAMES * 2);
  }

  /** Frames written and not yet read. `>>> 0` keeps the difference right across the u32 wrap. */
  protected fill(): number {
    return (Atomics.load(this.index, WRITE) - Atomics.load(this.index, READ)) >>> 0;
  }
}

export class BridgeWriter extends BridgeRing {
  /**
   * Appends one block. A full ring (the reader stopped) drops the block:
   * the writer must never wait on an audio thread.
   */
  write(left: Float32Array, right: Float32Array | undefined): void {
    const frames = left.length;
    if (this.fill() + frames > BRIDGE_RING_FRAMES) return;
    const write = Atomics.load(this.index, WRITE) >>> 0;
    const r = right ?? left; // mono input: the same signal on both sides
    for (let i = 0; i < frames; i++) {
      const at = ((write + i) % BRIDGE_RING_FRAMES) * 2;
      this.data[at] = left[i];
      this.data[at + 1] = r[i];
    }
    Atomics.store(this.index, WRITE, (write + frames) | 0);
  }
}

export class BridgeReader extends BridgeRing {
  /** Source frames per output frame, before drift correction. */
  private readonly ratio: number;
  /** Fractional read position past the ring's read index. */
  private phase = 0;
  private started = false;

  constructor(buffer: SharedArrayBuffer, sourceRate: number, targetRate: number) {
    super(buffer);
    this.ratio = sourceRate / targetRate;
  }

  /**
   * Fills `out` with `frames` interleaved stereo frames at the target rate.
   * Waits (with silence) until the target fill is reached, then steers its
   * rate a little to keep the fill there: the two contexts' clocks are the
   * same hardware's in practice, but not to the sample. Returns whether the
   * frames are real input (not an underrun).
   */
  read(out: Float32Array, frames: number): boolean {
    const available = this.fill();
    if (!this.started) {
      if (available < BRIDGE_TARGET_FILL) return silence(out, frames);
      this.started = true;
    }
    const error = (available - BRIDGE_TARGET_FILL) * DRIFT_GAIN;
    const step = this.ratio * (1 + Math.max(-MAX_DRIFT, Math.min(MAX_DRIFT, error)));
    // Frame `i` interpolates between source frames `k` and `k + 1`.
    const needed = Math.floor(this.phase + step * frames) + 2;
    if (available < needed) {
      // Underrun: start again from the target fill rather than stutter.
      this.started = false;
      return silence(out, frames);
    }
    const read = Atomics.load(this.index, READ) >>> 0;
    let position = this.phase;
    for (let i = 0; i < frames; i++) {
      const k = Math.floor(position);
      const t = position - k;
      const a = ((read + k) % BRIDGE_RING_FRAMES) * 2;
      const b = ((read + k + 1) % BRIDGE_RING_FRAMES) * 2;
      out[i * 2] = this.data[a] + (this.data[b] - this.data[a]) * t;
      out[i * 2 + 1] = this.data[a + 1] + (this.data[b + 1] - this.data[a + 1]) * t;
      position += step;
    }
    const consumed = Math.floor(position);
    this.phase = position - consumed;
    Atomics.store(this.index, READ, (read + consumed) | 0);
    return true;
  }
}

function silence(out: Float32Array, frames: number): false {
  out.fill(0, 0, frames * 2);
  return false;
}
