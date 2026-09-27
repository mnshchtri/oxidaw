import { describe, expect, it } from 'vitest';
import { browserFormat, encodeExport, EXPORT_FORMATS, quantize } from './export-encode';

describe('quantize', () => {
  // The same cases as encode.rs's `quantize_rounds_and_clamps`.
  it('rounds and clamps like the native encoder', () => {
    expect(quantize(0, 16)).toBe(0);
    expect(quantize(1, 16)).toBe(32_767);
    expect(quantize(-1, 16)).toBe(-32_768);
    expect(quantize(2, 24)).toBe(8_388_607);
    expect(quantize(-2, 24)).toBe(-8_388_608);
    expect(quantize(0.5, 16)).toBe(16_384);
    expect(quantize(NaN, 16)).toBe(0);
    expect(quantize(0.3, 16)).toBe(9_830);
  });

  it('rounds ties away from zero', () => {
    expect(quantize(2.5 / 32_768, 16)).toBe(3);
    expect(quantize(-2.5 / 32_768, 16)).toBe(-3);
    expect(Object.is(quantize(-0.1 / 32_768, 16), 0)).toBe(true);
  });
});

describe('encodeExport', () => {
  it('writes float samples verbatim', () => {
    const bytes = encodeExport('wav32f', Float32Array.of(0.25, -1.5), 2, 44_100);
    const view = new DataView(bytes.buffer);
    expect(bytes.length).toBe(44 + 8);
    expect(view.getUint32(4, true)).toBe(44);
    expect(view.getUint16(20, true)).toBe(3);
    expect(view.getUint32(24, true)).toBe(44_100);
    expect(view.getFloat32(44, true)).toBe(0.25);
  });

  it('writes 16 and 24-bit little-endian PCM', () => {
    const samples = Float32Array.of(1, -1);
    const v16 = new DataView(encodeExport('wav16', samples, 2, 48_000).buffer);
    expect(v16.getUint16(20, true)).toBe(1);
    expect(v16.getUint16(34, true)).toBe(16);
    expect(v16.getUint16(32, true)).toBe(4);
    expect(v16.getInt16(44, true)).toBe(32_767);
    expect(v16.getInt16(46, true)).toBe(-32_768);

    const b24 = encodeExport('wav24', samples, 2, 48_000);
    expect(b24.length).toBe(44 + 6);
    expect([...b24.subarray(44)]).toEqual([0xff, 0xff, 0x7f, 0x00, 0x00, 0x80]);
  });
});

describe('browserFormat', () => {
  it('keeps a format the browser can render', () => {
    for (const { id } of EXPORT_FORMATS) expect(browserFormat(id)).toBe(id);
  });

  it('falls back from the formats only the server offers', () => {
    // The server adds FLAC; picking it there and coming back must not leave
    // the browser export with something it cannot encode.
    expect(browserFormat('flac16')).toBe('wav24');
    expect(browserFormat('flac24')).toBe('wav24');
  });
});
