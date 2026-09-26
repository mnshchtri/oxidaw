import { describe, expect, it } from 'vitest';
import { CaptureRingReader } from './capture-ring';
import {
  CAPTURE_FIELD_OFFSET,
  CAPTURE_OFFSET,
  CAPTURE_RECORD_BYTES,
  CAPTURE_RECORD_HEADER_BYTES,
  CAPTURE_STOPPED,
  OXIDAW_SHM_BYTES,
} from './layout';
import { TakeRecorder, type TakeSink } from './take-recorder';
import { WAV_HEADER_BYTES } from './wav';

/** An in-memory file with FileSystemSyncAccessHandle's `write`. */
class MemoryFile implements TakeSink {
  bytes = new Uint8Array(0);

  write(data: Uint8Array, { at }: { at: number }): number {
    if (at + data.length > this.bytes.length) {
      const grown = new Uint8Array(at + data.length);
      grown.set(this.bytes);
      this.bytes = grown;
    }
    this.bytes.set(data, at);
    return data.length;
  }

  get view(): DataView {
    return new DataView(this.bytes.buffer);
  }

  samples(): Float32Array {
    return new Float32Array(this.bytes.slice(WAV_HEADER_BYTES).buffer);
  }
}

/** Interleaved stereo: left = `base + i`, right = `-(base + i)`. */
function stereo(base: number, frames: number): Float32Array {
  const pcm = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    pcm[i * 2] = base + i;
    pcm[i * 2 + 1] = -(base + i);
  }
  return pcm;
}

describe('TakeRecorder', () => {
  it('skips pre-roll, starts at the first playing record and splits channels', () => {
    const file1 = new MemoryFile();
    const file2 = new MemoryFile();
    const both = new MemoryFile();
    const takes = [
      new TakeRecorder(file1, 'in1', 48_000),
      new TakeRecorder(file2, 'in2', 48_000),
      new TakeRecorder(both, 'stereo', 48_000),
    ];
    for (const take of takes) {
      take.push(CAPTURE_STOPPED, stereo(99, 128), 128);
      take.push(1000, stereo(0, 128), 128);
      take.push(1128, stereo(128, 50), 50);
    }
    const sizes = takes.map((t) => t.finish());
    for (const take of takes) {
      expect(take.startFrame).toBe(1000);
      expect(take.frames).toBe(178);
      expect(take.dropout).toBe(false);
    }
    expect(sizes).toEqual([44 + 178 * 4, 44 + 178 * 4, 44 + 178 * 8]);
    expect(Array.from(file1.samples().slice(0, 3))).toEqual([0, 1, 2]);
    expect(file1.samples()[177]).toBe(177);
    expect(Array.from(file2.samples().slice(0, 3))).toEqual([-0, -1, -2]);
    expect(Array.from(both.samples().slice(0, 4))).toEqual([0, -0, 1, -1]);
  });

  it('patches the header sizes on finish', () => {
    const file = new MemoryFile();
    const take = new TakeRecorder(file, 'stereo', 44_100);
    expect(file.view.getUint32(40, true)).toBe(0);
    take.push(0, stereo(0, 128), 128);
    take.flush();
    take.push(128, stereo(0, 128), 128);
    take.finish();
    expect(file.view.getUint32(4, true)).toBe(36 + 256 * 8);
    expect(file.view.getUint16(22, true)).toBe(2);
    expect(file.view.getUint32(24, true)).toBe(44_100);
    expect(file.view.getUint32(40, true)).toBe(256 * 8);
    expect(file.bytes.length).toBe(44 + 256 * 8);
  });

  it('fills a gap from dropped records with silence and marks the dropout', () => {
    const file = new MemoryFile();
    const take = new TakeRecorder(file, 'in1', 48_000);
    take.push(0, stereo(1, 128), 128);
    take.push(384, stereo(1, 128), 128); // two records lost
    take.finish();
    expect(take.dropout).toBe(true);
    expect(take.frames).toBe(512);
    const samples = file.samples();
    expect(samples[127]).toBe(128);
    expect(samples.slice(128, 384).every((s) => s === 0)).toBe(true);
    expect(samples[384]).toBe(1);
  });

  it('starts a pass at each loop wrap without filling the jump back', () => {
    const file = new MemoryFile();
    const take = new TakeRecorder(file, 'in1', 48_000);
    take.push(1000, stereo(0, 128), 128); // the first pass starts inside the region
    take.push(1128, stereo(0, 72), 72, 0);
    take.push(500, stereo(0, 128), 128, 1); // wrapped to the loop start
    take.push(628, stereo(0, 128), 128, 1);
    take.push(500, stereo(0, 50), 50, 2);
    take.finish();
    expect(take.dropout).toBe(false);
    expect(take.frames).toBe(506);
    expect(take.passes).toEqual([
      { pass: 0, timelineFrame: 1000, fileFrame: 0, frames: 200 },
      { pass: 1, timelineFrame: 500, fileFrame: 200, frames: 256 },
      { pass: 2, timelineFrame: 500, fileFrame: 456, frames: 50 },
    ]);
  });

  it('fills a dropout inside a pass, and a dropout across a wrap only shortens the passes', () => {
    const file = new MemoryFile();
    const take = new TakeRecorder(file, 'in1', 48_000);
    take.push(500, stereo(1, 128), 128, 0);
    take.push(756, stereo(1, 128), 128, 0); // one record lost inside pass 0
    // Pass 0's last record and pass 1's first are lost: pass 1 starts late.
    take.push(628, stereo(1, 128), 128, 1);
    take.finish();
    expect(take.dropout).toBe(true);
    expect(take.passes).toEqual([
      { pass: 0, timelineFrame: 500, fileFrame: 0, frames: 384 },
      { pass: 1, timelineFrame: 628, fileFrame: 384, frames: 128 },
    ]);
    const samples = file.samples();
    expect(samples.slice(128, 256).every((s) => s === 0)).toBe(true);
    expect(samples[384]).toBe(1);
  });

  it('records nothing when the transport never played', () => {
    const file = new MemoryFile();
    const take = new TakeRecorder(file, 'in1', 48_000);
    take.push(CAPTURE_STOPPED, stereo(0, 128), 128);
    expect(take.finish()).toBe(WAV_HEADER_BYTES);
    expect(take.startFrame).toBeNull();
  });
});

describe('CaptureRingReader', () => {
  /** A control block plus a 4-record ring, written the way the engine does. */
  function fakeEngine(capacity = 4) {
    const ringOffset = 0x30000;
    const buffer = new SharedArrayBuffer(ringOffset + capacity * CAPTURE_RECORD_BYTES);
    const u32 = new Uint32Array(buffer);
    const f32 = new Float32Array(buffer);
    const word = (field: number) => (CAPTURE_OFFSET + field) / 4;
    u32[word(CAPTURE_FIELD_OFFSET.RING_BYTE_OFFSET)] = ringOffset;
    u32[word(CAPTURE_FIELD_OFFSET.RING_CAPACITY)] = capacity;
    const write = (timelineFrame: number, value: number, pass = 0) => {
      const w = u32[word(CAPTURE_FIELD_OFFSET.WRITE_INDEX)];
      const r = u32[word(CAPTURE_FIELD_OFFSET.READ_INDEX)];
      if ((w - r) >>> 0 >= capacity) {
        u32[word(CAPTURE_FIELD_OFFSET.DROPPED)] += 1;
        return;
      }
      const at = ringOffset + (w % capacity) * CAPTURE_RECORD_BYTES;
      u32[at / 4] = timelineFrame;
      u32[at / 4 + 1] = 128;
      u32[at / 4 + 2] = pass;
      f32.fill(value, (at + CAPTURE_RECORD_HEADER_BYTES) / 4, (at + CAPTURE_RECORD_BYTES) / 4);
      u32[word(CAPTURE_FIELD_OFFSET.WRITE_INDEX)] = (w + 1) >>> 0;
    };
    return { buffer, u32, word, write };
  }

  it('drains in order across the wrap and frees the slots', () => {
    const engine = fakeEngine();
    const reader = new CaptureRingReader(engine.buffer, 0);
    const seen: [number, number][] = [];
    const collect = (frame: number, pcm: Float32Array) => seen.push([frame, pcm[0]]);
    for (let n = 0; n < 3; n++) engine.write(n * 128, n);
    expect(reader.drain(collect)).toBe(3);
    for (let n = 3; n < 7; n++) engine.write(n * 128, n);
    expect(reader.drain(collect)).toBe(4);
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6].map((n) => [n * 128, n]));
    expect(reader.dropped).toBe(0);
  });

  it('hands over each record’s loop pass', () => {
    const engine = fakeEngine();
    const reader = new CaptureRingReader(engine.buffer, 0);
    engine.write(0, 0, 0);
    engine.write(128, 0, 3);
    const passes: number[] = [];
    reader.drain((_frame, _pcm, _frames, pass) => passes.push(pass));
    expect(passes).toEqual([0, 3]);
  });

  it('a full ring counts drops; skipToEnd discards stale records', () => {
    const engine = fakeEngine();
    const reader = new CaptureRingReader(engine.buffer, 0);
    for (let n = 0; n < 6; n++) engine.write(n * 128, n);
    expect(reader.dropped).toBe(2);
    reader.skipToEnd();
    expect(reader.drain(() => {})).toBe(0);
  });

  it('keeps working when the indices wrap past u32', () => {
    const engine = fakeEngine();
    engine.u32[engine.word(CAPTURE_FIELD_OFFSET.WRITE_INDEX)] = 0xffff_fffe;
    engine.u32[engine.word(CAPTURE_FIELD_OFFSET.READ_INDEX)] = 0xffff_fffe;
    const reader = new CaptureRingReader(engine.buffer, 0);
    for (let n = 0; n < 4; n++) engine.write(n, n);
    const frames: number[] = [];
    expect(reader.drain((frame) => frames.push(frame))).toBe(4);
    expect(frames).toEqual([0, 1, 2, 3]);
  });

  it('refuses a control block without a ring', () => {
    expect(() => new CaptureRingReader(new SharedArrayBuffer(OXIDAW_SHM_BYTES), 0)).toThrow(
      /no capture ring/,
    );
  });
});
