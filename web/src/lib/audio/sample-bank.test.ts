import { describe, expect, it } from 'vitest';
import { SampleBank, SampleMemoryFullError } from './sample-bank';

describe('SampleBank', () => {
  it('grows memory per buffer and copies the PCM to the new pages', () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 8 });
    const bank = new SampleBank(memory);
    const a = bank.upload(Float32Array.from([1, 2, 3, 4]), 2);
    const b = bank.upload(new Float32Array(20_000).fill(0.5), 1); // 80 000 B: two pages
    expect([a, b]).toEqual([0, 1]);
    expect(bank.entry(a)).toEqual({ byteOffset: 65_536, frames: 2, channels: 2 });
    expect(bank.entry(b)).toEqual({ byteOffset: 2 * 65_536, frames: 20_000, channels: 1 });
    expect(memory.buffer.byteLength).toBe(4 * 65_536);
    expect(Array.from(new Float32Array(memory.buffer, 65_536, 4))).toEqual([1, 2, 3, 4]);
  });

  it('reports a full memory instead of failing silently', () => {
    const bank = new SampleBank(new WebAssembly.Memory({ initial: 1, maximum: 2 }));
    bank.upload(new Float32Array(10), 1);
    expect(() => bank.upload(new Float32Array(10), 1)).toThrow(SampleMemoryFullError);
    expect(bank.count).toBe(1);
  });

  it('refuses uploads without shared memory', () => {
    const bank = new SampleBank(null);
    expect(bank.canPlay).toBe(false);
    expect(() => bank.upload(new Float32Array(1), 1)).toThrow();
  });
});
