// The browser's export formats (ADR-0018 §3, §5): WAV at 16 or 24-bit PCM
// or 32-bit float. A mirror of `crates/oxidaw-render/src/encode.rs`, so an
// export from either side is the same file: integer formats round to
// nearest (half away from zero, like Rust's `f64::round`) and clamp, with
// no dither.

import { WAV_HEADER_BYTES } from './wav';

export type ExportFormat = 'wav16' | 'wav24' | 'wav32f';

export const EXPORT_FORMATS: readonly { id: ExportFormat; label: string }[] = [
  { id: 'wav16', label: 'WAV 16-bit' },
  { id: 'wav24', label: 'WAV 24-bit' },
  { id: 'wav32f', label: 'WAV 32-bit float' },
];

/**
 * What a browser export can do with `format`, which the server may offer more
 * of than the browser can render: FLAC here becomes the default WAV.
 */
export function browserFormat(format: string): ExportFormat {
  return EXPORT_FORMATS.some((f) => f.id === format) ? (format as ExportFormat) : 'wav24';
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;

/**
 * `x` as a `bits`-bit integer: `round(x × 2^(bits-1))`, clamped. NaN is 0.
 * `Math.round` rounds a negative tie up (−2.5 → −2) where Rust rounds it
 * away from zero (−3), so the sign is taken off first.
 */
export function quantize(x: number, bits: number): number {
  const scale = 2 ** (bits - 1);
  const v = Math.fround(x) * scale;
  if (Number.isNaN(v)) return 0;
  const rounded = Math.sign(v) * Math.round(Math.abs(v));
  // `+ 0` turns −0 into 0.
  return Math.min(Math.max(rounded, -scale), scale - 1) + 0;
}

/** A canonical 44-byte WAV header for `dataBytes` bytes of samples. */
function header(
  view: DataView,
  formatTag: number,
  channels: number,
  sampleRate: number,
  bits: number,
  dataBytes: number,
): void {
  const ascii = (at: number, s: string) =>
    [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  const blockAlign = channels * (bits / 8);
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, formatTag, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
}

/** Encodes interleaved `samples` with `channels` channels. */
export function encodeExport(
  format: ExportFormat,
  samples: Float32Array,
  channels: number,
  sampleRate: number,
): Uint8Array<ArrayBuffer> {
  const bits = format === 'wav16' ? 16 : format === 'wav24' ? 24 : 32;
  const bytesPer = bits / 8;
  const dataBytes = samples.length * bytesPer;
  const bytes = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(bytes.buffer);
  const tag = format === 'wav32f' ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM;
  header(view, tag, channels, sampleRate, bits, dataBytes);
  if (format === 'wav32f') {
    // The engine's own samples, unchanged.
    samples.forEach((x, i) => view.setFloat32(WAV_HEADER_BYTES + i * 4, x, true));
  } else {
    samples.forEach((x, i) => {
      const q = quantize(x, bits);
      const at = WAV_HEADER_BYTES + i * bytesPer;
      // Little-endian two's complement: the low `bytesPer` bytes.
      for (let b = 0; b < bytesPer; b++) view.setUint8(at + b, (q >> (8 * b)) & 0xff);
    });
  }
  return bytes;
}
