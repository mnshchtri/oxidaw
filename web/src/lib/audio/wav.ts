// A minimal 32-bit float WAV encoder. Used by tests (and the e2e suite's
// generated fixture) to make audio files without shipping binaries.

export function encodeWav(
  interleaved: Float32Array,
  channels: number,
  sampleRate: number,
): Uint8Array {
  const dataBytes = interleaved.length * 4;
  const out = new DataView(new ArrayBuffer(44 + dataBytes));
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
  interleaved.forEach((s, i) => out.setFloat32(44 + i * 4, s, true));
  return new Uint8Array(out.buffer);
}
