// @vitest-environment node
/// <reference types="node" />
// Runs the committed decoder .wasm (npm run build:wasm-decoder) for real.
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeAudio, DecodeError } from './decoder';
import { encodeWav } from './wav';

let module: WebAssembly.Module;

beforeAll(async () => {
  const bytes = await readFile(new URL('./wasm-decoder/oxidaw-decoder.wasm', import.meta.url));
  module = await WebAssembly.compile(bytes);
});

function sine(frames: number, rate: number, hz: number): Float32Array {
  return Float32Array.from(
    { length: frames },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate),
  );
}

describe('decodeAudio (real decoder wasm)', () => {
  it('decodes a float WAV at the project rate sample-exactly', async () => {
    const pcm = sine(1000, 48000, 440);
    const out = await decodeAudio(module, encodeWav(pcm, 1, 48000), 'wav', 48000);
    expect(out).toMatchObject({ channels: 1, frames: 1000, sourceSampleRate: 48000 });
    expect(out.pcm).toEqual(pcm);
    expect(out.peaks.length).toBe(2 * Math.ceil(1000 / 256));
  });

  it('resamples 44.1 kHz stereo to 48 kHz', async () => {
    const mono = sine(44100, 44100, 440);
    const stereo = new Float32Array(mono.length * 2);
    mono.forEach((s, i) => stereo.set([s, -s], i * 2));
    const out = await decodeAudio(module, encodeWav(stereo, 2, 44100), null, 48000);
    expect(out).toMatchObject({ channels: 2, frames: 48000, sourceSampleRate: 44100 });
    expect(out.pcm.length).toBe(96000);
  });

  it('reports garbage as a DecodeError and recovers for the next file', async () => {
    await expect(decodeAudio(module, new Uint8Array(64), 'mp3', 48000)).rejects.toBeInstanceOf(
      DecodeError,
    );
    const ok = await decodeAudio(module, encodeWav(sine(10, 48000, 1), 1, 48000), 'wav', 48000);
    expect(ok.frames).toBe(10);
  });
});
