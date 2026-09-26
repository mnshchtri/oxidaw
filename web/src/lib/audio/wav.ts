// 32-bit float WAV: the header on its own for the recorder, which streams
// the samples after it and patches the sizes when a take ends (ADR-0012
// §4), and a whole-file encoder for tests (and the e2e suite's generated
// fixture), which make audio files without shipping binaries.

/** Bytes before the samples. */
export const WAV_HEADER_BYTES = 44;

/**
 * A float WAV header for `dataBytes` bytes of interleaved samples. The
 * sizes are u32s, so a take stops fitting at 4 GiB (3 hours of 48 kHz
 * stereo).
 */
export function wavHeader(channels: number, sampleRate: number, dataBytes: number): Uint8Array {
  const out = new DataView(new ArrayBuffer(WAV_HEADER_BYTES));
  const ascii = (at: number, s: string) =>
    [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, 'RIFF');
  out.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 3, true); // WAVE_FORMAT_IEEE_FLOAT
  out.setUint16(22, channels, true);
  out.setUint32(24, sampleRate, true);
  out.setUint32(28, sampleRate * channels * 4, true);
  out.setUint16(32, channels * 4, true);
  out.setUint16(34, 32, true);
  ascii(36, 'data');
  out.setUint32(40, dataBytes, true);
  return new Uint8Array(out.buffer);
}

export function encodeWav(
  interleaved: Float32Array,
  channels: number,
  sampleRate: number,
): Uint8Array {
  const dataBytes = interleaved.length * 4;
  const bytes = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  bytes.set(wavHeader(channels, sampleRate, dataBytes));
  const out = new DataView(bytes.buffer);
  interleaved.forEach((s, i) => out.setFloat32(WAV_HEADER_BYTES + i * 4, s, true));
  return bytes;
}
