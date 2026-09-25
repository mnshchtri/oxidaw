// JS side of oxidaw-project's decoder module
// (crates/oxidaw-project/src/decoder_abi.rs, ADR-0009 §1): copy a file in,
// decode, copy the PCM and peaks out. Runs in the decode Worker; kept free
// of Worker/DOM APIs so it can be tested in Node against the real .wasm.

interface DecoderExports {
  memory: WebAssembly.Memory;
  oxd_alloc(len: number): number;
  oxd_decode(
    filePtr: number,
    fileLen: number,
    extPtr: number,
    extLen: number,
    targetRate: number,
  ): number;
  oxd_result_samples_ptr(): number;
  oxd_result_frames(): number;
  oxd_result_channels(): number;
  oxd_result_source_rate(): number;
  oxd_result_peaks_ptr(): number;
  oxd_result_peaks_len(): number;
  oxd_error_ptr(): number;
  oxd_error_len(): number;
}

export interface DecodedAudio {
  /** Interleaved f32 at the target rate. */
  pcm: Float32Array;
  channels: number;
  frames: number;
  sourceSampleRate: number;
  /** `[min, max]` per 256-frame block, channels mixed — the waveform. */
  peaks: Float32Array;
}

export class DecodeError extends Error {}

/**
 * Decodes one file. Each call gets a fresh instance of the (already
 * compiled) module: instantiating is cheap, it hands the previous file's
 * memory back to the GC, and a Rust panic (a wasm trap) can't leave a
 * broken instance behind for the next file.
 */
export async function decodeAudio(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  extension: string | null,
  targetRate: number,
): Promise<DecodedAudio> {
  const instance = await WebAssembly.instantiate(module, {});
  const x = instance.exports as unknown as DecoderExports;
  // wasm32 pointers and lengths arrive as signed i32; `>>> 0` reads them as
  // unsigned so addresses above 2 GiB don't go negative.
  const u = (n: number) => n >>> 0;

  const filePtr = u(x.oxd_alloc(bytes.length));
  new Uint8Array(x.memory.buffer, filePtr, bytes.length).set(bytes);
  let extPtr = 0;
  let extLen = 0;
  if (extension) {
    const ext = new TextEncoder().encode(extension);
    extPtr = u(x.oxd_alloc(ext.length));
    extLen = ext.length;
    new Uint8Array(x.memory.buffer, extPtr, extLen).set(ext);
  }

  let status: number;
  try {
    status = x.oxd_decode(filePtr, bytes.length, extPtr, extLen, targetRate);
  } catch (error) {
    // A trap: a decoder bug or an allocation beyond the 4 GiB wasm32 limit.
    throw new DecodeError(`decoder crashed: ${error instanceof Error ? error.message : error}`);
  }
  // `memory.buffer` is re-read after every call: decoding may have grown
  // the memory, which detaches the old (non-shared) ArrayBuffer.
  if (status !== 0) {
    const message = new Uint8Array(x.memory.buffer, u(x.oxd_error_ptr()), u(x.oxd_error_len()));
    throw new DecodeError(new TextDecoder().decode(message));
  }

  const frames = u(x.oxd_result_frames());
  const channels = u(x.oxd_result_channels());
  // `slice` copies out of wasm memory into standalone buffers, which can
  // then be transferred to the main thread without copying again.
  const pcm = new Float32Array(
    x.memory.buffer,
    u(x.oxd_result_samples_ptr()),
    frames * channels,
  ).slice();
  const peaks = new Float32Array(
    x.memory.buffer,
    u(x.oxd_result_peaks_ptr()),
    u(x.oxd_result_peaks_len()),
  ).slice();
  return { pcm, channels, frames, sourceSampleRate: u(x.oxd_result_source_rate()), peaks };
}
