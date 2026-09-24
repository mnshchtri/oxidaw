# ADR-0001: Audio runtime — Rust → WASM inside an AudioWorkletProcessor, raw ABI not wasm-bindgen

## Status
Accepted

## Context

The audio engine (`oxidaw-engine` + `oxidaw-dsp`) must run on the audio rendering thread in the browser with hard real-time constraints: a missed deadline is an audible glitch. The Web Audio API's only sanctioned way to run custom sample-accurate processing is `AudioWorkletProcessor`, which executes in a dedicated `AudioWorkletGlobalScope` — a JS realm that is deliberately stripped down for real-time safety.

Three sub-decisions bundle together here:

1. Do we run compiled Rust (via WASM) inside the worklet at all, vs. hand-writing the hot path in JS and calling out to WASM only for heavier DSP?
2. How do we get the compiled `WebAssembly.Module` into the worklet, given the worklet scope cannot `fetch()`?
3. Do we use `wasm-bindgen`'s generated JS glue inside the worklet, or hand-roll a raw `extern "C"` ABI?

**Known pitfalls investigated:**

- `AudioWorkletGlobalScope` has no `fetch()`. `wasm-bindgen`'s default web target loads the `.wasm` file via `fetch` + `WebAssembly.instantiateStreaming`, which simply does not run inside a worklet.
- `TextEncoder`/`TextDecoder` are not guaranteed inside `AudioWorkletGlobalScope`. `wasm-bindgen`'s glue uses `TextDecoder` for every `String`/`&str` that crosses the JS↔WASM boundary (function args, return values, and even internally for panic messages). This is a long-standing tracked issue upstream (`wasm-bindgen` #2367) with no first-party fix — the maintainers' guidance is "don't do string marshaling in a worklet."
- The worklet's `process()` callback is synchronous and called every ~2.7–10ms (block size dependent); there is no `await` inside it, and module instantiation itself is asynchronous (`WebAssembly.instantiate`), so the module must be *fully ready* before the first `process()` call, which means instantiation has to happen either before `registerProcessor`, or be gated behind a "ready" flag with silence output until then.
- `WebAssembly.Module` objects are structured-cloneable, so a `Module` compiled on the main thread (where `fetch` works) can be handed to the worklet via `AudioWorkletNode`'s `processorOptions`, then instantiated locally with `WebAssembly.instantiate(module, importObject)` inside the worklet's constructor.

## Options Considered

**A. Hand-write the audio-thread hot path in JS, use WASM only for occasional heavy DSP calls.**
Rejected outright — it splits the DSP implementation across two languages, defeats the "one engine, two targets" principle (native offline render is Rust), and JS `Float32Array` math is slower and harder to keep allocation-free than Rust.

**B. Compile `oxidaw-wasm` with `wasm-bindgen`, use its glue inside the worklet, work around the `fetch`/`TextDecoder` gaps with polyfills.**
Technically possible (community workarounds exist: injecting a `TextDecoder` polyfill via the worklet's `port`, using `-sSINGLE_FILE`-style base64-embedded wasm to dodge `fetch`). Rejected as the primary path because:
- It keeps a permanent, fragile dependency on browser quirks that have shifted over time and differ by engine.
- Every `wasm-bindgen`-marshaled call (even numeric ones, for anything touching `Result`/`Option`/slices in some codegen paths) risks pulling in string-handling glue transitively, so "just avoid strings" is not fully enforceable by convention alone.
- It works against real-time safety anyway: `wasm-bindgen`'s JS↔WASM calling convention allocates on the WASM heap for non-trivial types, which is exactly the kind of hidden allocation we're trying to eliminate from `process()`.

**C. Compile `oxidaw-wasm`'s worklet entry points as raw `extern "C"` functions (no `wasm-bindgen`), talk to it over a hand-written minimal JS shim using only numbers and shared linear memory.**
Chosen.

## Decision

- `oxidaw-wasm`'s AudioWorklet-facing API is a small set of `#[no_mangle] extern "C" fn` exports operating only on primitives (`i32`/`u32`/`f32`) and raw pointers/offsets into the WASM linear memory (which is a `SharedArrayBuffer`-backed shared memory — see ADR-0002). No `wasm-bindgen`, no `js-sys`, no `web-sys` in this crate's worklet-facing surface. Concretely: `oxidaw_process(ptr_in, ptr_out, num_frames)`, `oxidaw_push_command(cmd_ptr)`, `oxidaw_init(sample_rate, ring_buffer_ptr, ring_buffer_len)`, etc.
- Build with `wasm32-unknown-unknown` and `-C target-feature=+atomics,+bulk-memory` (required for shared WASM memory), `cargo build --release`, no `wasm-pack` for this crate — plain `rustc`/`cargo` output plus a small hand-written `.d.ts` describing the numeric ABI.
- **Module delivery:** compile+instantiate the module on the main thread (`WebAssembly.compile(bytes)`), pass the resulting `WebAssembly.Module` through `AudioWorkletNode`'s `processorOptions`, and `WebAssembly.instantiate(module, importObject)` inside the processor's constructor. The processor outputs silence and ignores commands until instantiation resolves and an `oxidaw_init` call has completed; this is tracked with a boolean flag, not a promise awaited inside `process()`.
- This ADR governs only the **worklet-side realtime entry point**. Non-realtime WASM usage — audio file decoding (ADR-0005), waveform peak generation — runs in a plain `Worker` (not `AudioWorkletGlobalScope`), which has `fetch`/`TextDecoder`/async available normally. That code path is free to use `wasm-bindgen` for ergonomics; it's a different crate target (or a different `cfg`-gated API surface) than the worklet's raw ABI.

## Consequences

**Positive:**
- No dependency on the `fetch`/`TextDecoder`-in-worklet browser quirks at all — sidesteps the whole class of bugs.
- Forces the realtime boundary to be allocation-free and string-free by construction, which is required for real-time safety anyway (see the workspace-wide "no heap allocation in `process()`" rule).
- Smaller worklet-side WASM binary (no `wasm-bindgen` runtime glue).

**Negative / costs:**
- We lose `wasm-bindgen`'s ergonomics (automatic memory management for complex types, generated TypeScript types) for this one crate's worklet surface. We hand-write and hand-maintain a small `.d.ts` and a thin TS wrapper class around the numeric ABI.
- Any change to the shared-memory command/meter layout must be kept in lockstep by hand between Rust (`#[repr(C)]` structs) and TypeScript (matching `DataView`/`Float32Array` offsets). We mitigate this with a single source-of-truth layout doc in `docs/ARCHITECTURE.md` and unit tests on both sides that assert struct size/offsets.
- Requires `RUSTFLAGS="-C target-feature=+atomics,+bulk-memory"` and a nightly-adjacent build config for shared memory support in stable Rust's `wasm32-unknown-unknown` target as of 2026 — documented in the workspace `.cargo/config.toml`, verified once at M1.

## Links
Related: [ADR-0002](0002-main-thread-audio-thread-communication.md) (shared memory layout this ABI operates on), [ADR-0005](0005-audio-decoding.md) (the non-realtime wasm-bindgen-permitted surface).
