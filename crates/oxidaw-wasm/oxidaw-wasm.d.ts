/**
 * Hand-written type declarations for oxidaw-wasm's realtime ABI surface
 * (ADR-0001: raw `extern "C"` exports, no wasm-bindgen glue — this file is
 * the manually-maintained substitute for wasm-bindgen's generated types).
 *
 * See `docs/dsp/wasm-abi.md` for the full contract this mirrors,
 * including the shared-memory layout (ARCHITECTURE.md §10), the exact
 * startup sequence, and the deviations from ADR-0001's illustrative
 * example ABI.
 *
 * This describes the shape of `instance.exports` after
 * `WebAssembly.instantiate(module, { env: { memory } })` inside the
 * AudioWorkletProcessor constructor (ARCHITECTURE.md §10.1 step 3). It is
 * NOT an npm-style module — there's no `import` target here, just a type
 * to annotate whatever `WebAssembly.Instance` you get back, e.g.:
 *
 *   const instance = await WebAssembly.instantiate(module, { env: { memory } });
 *   const exports = instance.exports as unknown as OxidawWasmExports;
 */

/**
 * All WASM32 pointers are plain JS `number`s (32-bit byte offsets into the
 * shared `WebAssembly.Memory`), not any special TypeScript pointer type —
 * this is the same convention `extern "C" fn(*mut u8) -> ...` uses on the
 * Rust side: `i32`/`u32` cross the ABI boundary as `number`, and the
 * *meaning* of "this number is actually an address" is carried by naming
 * and this doc, not the type system on either side (ADR-0001's whole
 * premise is trading that static guarantee for zero marshaling overhead
 * and no wasm-bindgen runtime).
 */
export type Ptr = number;

export interface OxidawWasmExports {
  /**
   * Address of the statically-reserved §10 control block (command ring +
   * telemetry) inside this module's own linear memory. Call once, after
   * instantiation, before `oxidaw_init`.
   */
  oxidaw_shm_ptr(): Ptr;

  /**
   * Length in bytes of the region `oxidaw_shm_ptr()` points to. Always
   * `16640` (`0x4100`, `OXIDAW_SHM_BYTES`) for layout v1 — call it rather
   * than hard-coding the constant so a future layout-version bump can't
   * silently desync the two sides.
   */
  oxidaw_shm_len(): number;

  /**
   * Address of the interleaved `f32` input scratch buffer for
   * `oxidaw_process`'s `ptrIn` argument. Currently unread by the engine
   * (M1 has no audio input) — exported now so the ABI shape doesn't
   * change when a later milestone needs it. Safe to pass straight
   * through without writing anything today.
   */
  oxidaw_audio_in_ptr(): Ptr;

  /**
   * Address of the interleaved `f32` output scratch buffer for
   * `oxidaw_process`'s `ptrOut` argument. Length is
   * `RENDER_QUANTUM (128) * NUM_CHANNELS (2)` `f32`s = 1024 bytes. Read
   * this out (e.g. via a `Float32Array` view) after every `oxidaw_process`
   * call and copy the relevant channels into the real
   * `AudioWorkletProcessor.process()` output arrays.
   */
  oxidaw_audio_out_ptr(): Ptr;

  /**
   * Initializes the engine and writes the §10 header/ring/telemetry
   * initial state. Call exactly once, with `ringBufferPtr`/`ringBufferLen`
   * set to `oxidaw_shm_ptr()`/`oxidaw_shm_len()`'s own return values (per
   * §10.1: "the pointer is still passed in by the host, it just
   * originates from the module").
   *
   * @param sampleRate  The `AudioContext`'s sample rate, e.g. `ctx.sampleRate`.
   * @param ringBufferPtr  Must be `oxidaw_shm_ptr()`'s return value.
   * @param ringBufferLen  Must be `oxidaw_shm_len()`'s return value.
   * @returns `0` (`OXIDAW_OK`) on success, `-1`
   *   (`OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED`) if `ringBufferLen` is too
   *   small or `ringBufferPtr` isn't 64-byte aligned (should not happen
   *   if you pass the values above straight through). `-2`
   *   (`OXIDAW_ERR_LAYOUT_VERSION`) is documented by §10.1 but is not
   *   currently reachable from this function — see wasm-abi.md's
   *   "Deviations" section. The host is still responsible for its own
   *   §10.1-step-5 check: read `magic`/`layout_version` back out of the
   *   control block after a `0` return and refuse to start if they don't
   *   match your compiled-in constants.
   */
  oxidaw_init(sampleRate: number, ringBufferPtr: Ptr, ringBufferLen: number): number;

  /**
   * Renders one block of audio into the buffer at `ptrOut`. Call this
   * once per `AudioWorkletProcessor.process()` invocation, after copying
   * any live input into `ptrIn` (currently optional — see
   * `oxidaw_audio_in_ptr`'s docs) and before reading `ptrOut` back out.
   *
   * Outputs silence (does not write to `ptrOut` at all) if `oxidaw_init`
   * has not yet completed successfully — the caller should still gate on
   * its own "ready" flag (§10.1 step 3/4) rather than relying on this as
   * the only guard.
   *
   * @param ptrIn  Must be `oxidaw_audio_in_ptr()`'s return value.
   * @param ptrOut  Must be `oxidaw_audio_out_ptr()`'s return value.
   * @param numFrames  Frames to render; always `128` for a standard Web
   *   Audio render quantum. Values above `128` are silently clamped by
   *   the engine rather than causing an out-of-bounds write.
   */
  oxidaw_process(ptrIn: Ptr, ptrOut: Ptr, numFrames: number): void;

  /** WASM32 linear memory the above pointers index into (imported, not exported, but listed here for completeness — see the instantiation snippet in this file's header comment). */
  readonly memory?: WebAssembly.Memory;
}

/**
 * §10.2 constants, mirrored here as a `const` object so TypeScript code
 * doesn't have to duplicate magic numbers inline. Keep these in lockstep
 * with `ARCHITECTURE.md` §10.2 and `crates/oxidaw-engine/src/shm.rs` by
 * hand — see that module's own doc comment and ADR-0001's documented cost
 * ("any change to the shared-memory command/meter layout must be kept in
 * lockstep by hand").
 */
export const OXIDAW_LAYOUT = {
  MAGIC: 0x5744_584f, // "OXDW", little-endian
  LAYOUT_VERSION: 1,
  COMMAND_CAPACITY: 1024,
  COMMAND_SLOT_SIZE: 16,
  MAX_CHANNELS: 2,
  SHM_BYTES: 16640, // 0x4100
  RENDER_QUANTUM: 128,

  // Header — 0x0000-0x003F (read-only after oxidaw_init)
  HEADER_OFFSET: 0x0000,
  OFF_MAGIC: 0x0000,
  OFF_LAYOUT_VERSION: 0x0004,
  OFF_SAMPLE_RATE: 0x0008,
  OFF_COMMAND_CAPACITY: 0x000c,
  OFF_COMMAND_SLOT_SIZE: 0x0010,
  OFF_CHANNEL_COUNT: 0x0014,
  OFF_COMMAND_SLOTS_OFFSET: 0x0018,
  OFF_TELEMETRY_OFFSET: 0x001c,
  OFF_RENDER_QUANTUM: 0x0020,

  // Ring indices — §10.4
  OFF_COMMAND_WRITE_INDEX: 0x0040, // producer line, UI thread only
  OFF_COMMAND_DROPPED_COUNT: 0x0044,
  OFF_COMMAND_READ_INDEX: 0x0080, // consumer line, audio thread only

  // Command slots — §10.5, slot i at 0x00C0 + 16 * (index & 1023)
  COMMAND_SLOTS_OFFSET: 0x00c0,
  CMD_OFF_TAG: 0x00,
  CMD_OFF_TARGET_ID: 0x04,
  CMD_OFF_VALUE: 0x08,
  CMD_OFF_SAMPLE_OFFSET: 0x0c,

  CMD_NOOP: 0,
  CMD_TRANSPORT_PLAY: 1,
  CMD_TRANSPORT_STOP: 2,
  CMD_SET_FREQUENCY: 3,
  CMD_SET_GAIN: 4,

  // Telemetry block — §10.6, 0x40C0-0x40FF
  TELEMETRY_OFFSET: 0x40c0,
  T_OFF_SEQ: 0x00,
  T_OFF_STATUS_FLAGS: 0x04,
  T_OFF_PLAYHEAD_LO: 0x08,
  T_OFF_PLAYHEAD_HI: 0x0c,
  T_OFF_PEAK0: 0x10,
  T_OFF_PEAK1: 0x14,
  T_OFF_RMS0: 0x18,
  T_OFF_RMS1: 0x1c,
  T_OFF_BLOCK_COUNTER: 0x20,
  T_OFF_APPLIED_COMMAND_COUNT: 0x24,
  T_OFF_OVERFLOW_OBSERVED_COUNT: 0x28,

  STATUS_ENGINE_READY: 0x1,
  STATUS_PLAYING: 0x2,
  STATUS_COMMAND_RING_OVERFLOW_SEEN: 0x4,
  STATUS_OUTPUT_CLIPPED: 0x8,

  OXIDAW_OK: 0,
  OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED: -1,
  OXIDAW_ERR_LAYOUT_VERSION: -2,
} as const;
