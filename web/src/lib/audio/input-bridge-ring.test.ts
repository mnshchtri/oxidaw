import { describe, expect, it } from 'vitest';
import {
  BRIDGE_RING_FRAMES,
  BRIDGE_TARGET_FILL,
  BridgeReader,
  BridgeWriter,
  createBridgeBuffer,
} from './input-bridge-ring';

function block(start: number, frames = 128): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => start + i);
}

describe('input bridge ring', () => {
  it('waits for the target fill, then passes equal-rate audio through unchanged', () => {
    const buffer = createBridgeBuffer();
    const writer = new BridgeWriter(buffer);
    const reader = new BridgeReader(buffer, 48_000, 48_000);
    const out = new Float32Array(256);
    writer.write(block(0), undefined);
    expect(reader.read(out, 128)).toBe(false);
    expect(out.every((s) => s === 0)).toBe(true);
    for (let n = 1; n < BRIDGE_TARGET_FILL / 128; n++) writer.write(block(n * 128), undefined);
    expect(reader.read(out, 128)).toBe(true);
    // At exactly the target fill there's no drift correction.
    expect(out[0]).toBe(0);
    expect(out[2 * 100]).toBeCloseTo(100, 5);
    expect(out[2 * 100 + 1]).toBeCloseTo(100, 5); // mono on both sides
  });

  it('keeps stereo channels apart', () => {
    const buffer = createBridgeBuffer();
    const writer = new BridgeWriter(buffer);
    const reader = new BridgeReader(buffer, 48_000, 48_000);
    for (let n = 0; n < BRIDGE_TARGET_FILL / 128; n++) {
      writer.write(new Float32Array(128).fill(0.25), new Float32Array(128).fill(-0.5));
    }
    const out = new Float32Array(256);
    expect(reader.read(out, 128)).toBe(true);
    expect(out[10]).toBeCloseTo(0.25, 6);
    expect(out[11]).toBeCloseTo(-0.5, 6);
  });

  it('resamples 44.1 kHz input to 48 kHz by interpolating', () => {
    const buffer = createBridgeBuffer();
    const writer = new BridgeWriter(buffer);
    const reader = new BridgeReader(buffer, 44_100, 48_000);
    for (let n = 0; n < BRIDGE_TARGET_FILL / 128; n++) writer.write(block(n * 128), undefined);
    const out = new Float32Array(256);
    expect(reader.read(out, 128)).toBe(true);
    // A ramp stays a ramp, stepping by the rate ratio.
    expect(out[2 * 10] - out[2 * 9]).toBeCloseTo(44_100 / 48_000, 5);
  });

  it('underruns to silence and a full ring drops the writer’s block', () => {
    const buffer = createBridgeBuffer();
    const writer = new BridgeWriter(buffer);
    const reader = new BridgeReader(buffer, 48_000, 48_000);
    for (let n = 0; n < BRIDGE_TARGET_FILL / 128; n++) writer.write(block(0), undefined);
    const out = new Float32Array(2 * 1024);
    // Asking for more than is buffered underruns rather than reading garbage.
    expect(reader.read(out, 1024)).toBe(false);
    for (let n = 0; n < BRIDGE_RING_FRAMES / 128 + 4; n++) writer.write(block(0), undefined);
    // Still readable: the extra blocks were dropped, not wrapped over unread audio.
    expect(reader.read(out, 128)).toBe(true);
  });
});
