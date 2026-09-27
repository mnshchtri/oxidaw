# `oxidaw-wasm` ABI reference (M1, layout v2 at M2, v3 at M3, v4 at R1, v5 at R2, v6 at R3a)

Authoritative handoff doc for the frontend (worklet/UI glue) side of M1
"hello audio". This documents what `oxidaw-wasm` actually exports today —
verified by compiling it and inspecting the resulting `.wasm` binary, not
just read off the source. Where this implementation differs from
[ADR-0001](../adr/0001-audio-runtime-wasm-audioworklet.md)'s illustrative
example ABI or adds to it, that's called out explicitly in
["Deviations from ADR-0001"](#deviations-from-adr-0001) below — nothing here
was silently improvised against the frozen spec.

The shared-memory layout itself (header/ring/telemetry byte offsets) is
frozen in [`ARCHITECTURE.md` §10](../ARCHITECTURE.md) — this doc restates
the parts relevant to calling the ABI but §10 is the source of truth for
the layout; `crates/oxidaw-engine/src/shm.rs` is the source of truth for
the Rust-side constants, in lockstep with §10 by hand.

A hand-written TypeScript declaration file mirroring this doc lives at
[`crates/oxidaw-wasm/oxidaw-wasm.d.ts`](../../crates/oxidaw-wasm/oxidaw-wasm.d.ts)
(placed inside this crate rather than under `web/` to avoid colliding with
the frontend agent's in-progress work there — copy or `import type` it from
wherever `web/` ends up needing it).

## Building the module

```sh
rustup toolchain install "$(cat wasm-nightly.txt)" --component rust-src
cargo +"$(cat wasm-nightly.txt)" build --target wasm32-unknown-unknown \
    --profile wasm-release -p oxidaw-wasm -Z build-std=core,panic_abort
```

`npm run build:wasm-engine` (in `web/`) runs this and copies the result
into place.

The nightly is pinned in `wasm-nightly.txt` at the repo root. CI rebuilds
the engine and diffs it against the committed `.wasm`, and two nightlies can
emit different bytes, so CI and local builds must use the same one. Moving
the pin is a one-line change: edit the file, reinstall, rebuild the wasm and
commit both.

Nightly + `-Z build-std=core,panic_abort` is required, not optional: the
prebuilt `core`/`std` rustc ships for `wasm32-unknown-unknown` is not
compiled with atomics support, so linking `--shared-memory` (needed for
`SharedArrayBuffer`-backed cross-thread memory per §10.1) against it fails.
See `.cargo/config.toml` for the full explanation and the `rustflags` this
depends on (`+atomics,+bulk-memory`, `--shared-memory`, `--import-memory`,
`--max-memory=1073741824`). CI (`.github/workflows/rust.yml`'s `wasm-build`
job) runs this exact invocation as a regression gate.

Verified output (M3 phase 3d, layout v7, nightly 2026-09-26): a
79,892-byte `.wasm` artifact (31 KB gzipped). 3c's was 224,261 bytes and
3b's 207,811. Almost all of that was a data segment holding the initial
image of the engine static: as an `Option<Engine>`, its `None` is encoded
in a niche inside `Engine`, so the value isn't all-zero bytes and the
whole engine had to be stored in the file. Adding the distortion made
every effect slot bigger and took the file to 293,893 bytes. 3d changed
the static to `MaybeUninit<Engine>` (`READY` already says whether it has
been written), which needs no bytes in the file; the data section went
from 219,722 bytes to 6,486. The artifact
exports exactly the six functions below and imports its memory as
`env.memory` with `min=22 max=16384 shared=true` (64 KiB pages — `22`
pages covers the statics including the 174,016-byte control block and the
~146 KB effect pool,
`16384` pages = 1 GiB matches `--max-memory`; ADR-0009 §2 raised it from
M1's 256 MiB for decoded clip audio). The app creates the memory with
`initial: 256` (16 MiB) regardless. Confirmed by manually parsing the compiled binary's
import/export sections (no `wasm-objdump`/`wasm2wat` available in this
environment).

## Instantiation sequence

Per §10.1 and ADR-0001's "module delivery" sequence: compile the module on
the main thread, pass the compiled `WebAssembly.Module` (not source bytes)
to the worklet via `processorOptions`, instantiate inside the
`AudioWorkletProcessor` constructor, and gate `process()` on a plain ready
flag — never an awaited promise inside `process()` itself.

```js
// Main thread: create the shared memory the module will import.
const memory = new WebAssembly.Memory({
  initial: 256,
  maximum: 16384,
  shared: true,
});

// Main thread: compile once, hand the *compiled module* (not bytes) to
// the worklet via processorOptions — instantiation happens worklet-side.
const module = await WebAssembly.compileStreaming(fetch("oxidaw_wasm.wasm"));
audioWorkletNode = new AudioWorkletNode(ctx, "oxidaw-processor", {
  processorOptions: { module, memory },
});
```

```js
// Inside the AudioWorkletProcessor subclass's constructor:
const { module, memory } = options.processorOptions;
const instance = await WebAssembly.instantiate(module, { env: { memory } });
this.exports = /** @type {OxidawWasmExports} */ (instance.exports);

const shmPtr = this.exports.oxidaw_shm_ptr();
const shmLen = this.exports.oxidaw_shm_len();
const rc = this.exports.oxidaw_init(sampleRate, shmPtr, shmLen);
if (rc !== 0) {
  // handle OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED — see "oxidaw_init" below.
}

// §10.1 step 5: the host is responsible for its own version check —
// oxidaw_init cannot reject a version mismatch by itself (see Deviations).
const view = new DataView(memory.buffer, shmPtr, shmLen);
if (view.getUint32(0x0000, true) !== OXIDAW_LAYOUT.MAGIC ||
    view.getUint32(0x0004, true) !== OXIDAW_LAYOUT.LAYOUT_VERSION) {
  // refuse to start; module/host disagree on layout.
}

this.ready = true; // only set after the above succeeds
```

```js
// process(): gate on the plain boolean, never an awaited promise here.
process(inputs, outputs) {
  if (!this.ready) return true;
  const ptrIn = this.exports.oxidaw_audio_in_ptr();
  const ptrOut = this.exports.oxidaw_audio_out_ptr();
  this.exports.oxidaw_process(ptrIn, ptrOut, 128);
  const out = new Float32Array(this.exports.memory.buffer, ptrOut, 128 * 2);
  // de-interleave `out` into outputs[0][0]/outputs[0][1], etc.
  return true;
}
```

Command production (setting frequency/gain, transport play/stop) is
**not** a WASM call at all — see
["`oxidaw_push_command` is not exported"](#1-oxidaw_push_command-is-not-exported-direct-js-atomics-instead)
below; it's direct `Atomics` writes into the control block from the main
thread.

## Exported functions

All six, exactly as they appear in the compiled binary's export section:

### `oxidaw_shm_ptr() -> *mut u8`

Returns the address of the statically-reserved §10 control block (header +
command ring + telemetry) inside the module's own linear memory. Call once
after instantiation, before `oxidaw_init`. The address is stable for the
lifetime of the instance (backed by a `static`, not heap-allocated).

### `oxidaw_shm_len() -> u32`

Returns `SHM_BYTES` = `16640` (`0x4100`) for layout v1. Call this instead
of hard-coding the constant, so a future layout-version bump can't
silently desync the two sides.

### `oxidaw_audio_in_ptr() -> *mut f32`

Returns the address of a statically-reserved, interleaved `f32` scratch
buffer sized `RENDER_QUANTUM (128) * MAX_CHANNELS (2)` = 256 floats
(1024 bytes) — the buffer to pass as `oxidaw_process`'s `ptr_in`. See
["`oxidaw_audio_in_ptr`/`oxidaw_audio_out_ptr` are additions"](#2-oxidaw_audio_in_ptroxidaw_audio_out_ptr-are-new-not-in-any-doc)
below for why this exists.

### `oxidaw_audio_out_ptr() -> *mut f32`

Same shape as `oxidaw_audio_in_ptr`, for `oxidaw_process`'s `ptr_out`.
After each `oxidaw_process` call, read this buffer out (e.g. via a
`Float32Array` view over `memory.buffer`) and de-interleave it into the
worklet's real output channel arrays.

### `oxidaw_init(sample_rate: f32, ring_buffer_ptr: *mut u8, ring_buffer_len: u32) -> i32`

Initializes the engine and writes the header/ring/telemetry initial state
into the control block. Call exactly once, with `ring_buffer_ptr` /
`ring_buffer_len` set to `oxidaw_shm_ptr()` / `oxidaw_shm_len()`'s own
return values — per §10.1, "the pointer is still passed in by the host, it
just originates from the module" (this module is both the "host" of its
own static buffer and the thing that hands the address back out).

Signature is unchanged from ADR-0001/§10.1's 3-parameter form — no 4th
`expected_layout_version` parameter was added. See
["`oxidaw_init`'s `-2` path is currently unreachable"](#3-oxidaw_inits--2-oxidaw_err_layout_version-path-is-unreachable)
below for what that implies about the return codes.

Returns:
- `0` (`OXIDAW_OK`) — success.
- `-1` (`OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED`) — `ring_buffer_len` is
  smaller than `SHM_BYTES`, or `ring_buffer_ptr` isn't 64-byte aligned
  (`SHM_ALIGN`). Should not happen if the caller passes
  `oxidaw_shm_ptr()`/`oxidaw_shm_len()`'s own values straight through, since
  the backing `static` is `#[repr(align(64))]`.
- `-2` (`OXIDAW_ERR_LAYOUT_VERSION`) — documented by §10.1 but not
  reachable from this function today; see the Deviations section.

**Safety (Rust side):** this is a `pub unsafe extern "C" fn` — it
dereferences `ring_buffer_ptr`, so the contract is "caller (the JS host)
guarantees the pointer is valid, points into the shared memory the module
itself imported, and is not concurrently accessed by another thread during
this call." In practice this always holds because the pointer always
originates from `oxidaw_shm_ptr()`.

### `oxidaw_process(ptr_in: *const f32, ptr_out: *mut f32, num_frames: u32)`

Renders one block. Call once per `AudioWorkletProcessor.process()`
invocation, passing `oxidaw_audio_in_ptr()`/`oxidaw_audio_out_ptr()`'s
values. Since layout v4 the engine reads `ptr_in`: `num_frames`
interleaved stereo input frames, which the worklet fills from its
`inputs[0]` (or the Firefox input bridge), zeros when there's no input.
They feed the input meter, monitoring and capture (ARCHITECTURE §10.9).

`num_frames` is silently clamped to `RENDER_QUANTUM` (128) rather than
trusting caller input — defensive against an oversized/malicious value
causing an out-of-bounds write, without introducing unbounded work in the
real-time path. Always pass `128` (the standard Web Audio render quantum);
there's no reason to pass anything else in M1.

If `oxidaw_init` has not yet completed successfully, or `ptr_out` is null,
this returns without writing anything to `ptr_out` — the caller should
still gate on its own ready flag (set only after a `0` return from
`oxidaw_init`) rather than relying on this as the sole guard, since reading
stale/zeroed output is silent and easy to miss.

## Shared-memory layout (as implemented)

Restated from §10 for convenience; §10 is authoritative if this and
§10 ever disagree.

| Region | Offset | Size | Notes |
|---|---|---|---|
| Header | `0x0000` | 64 B | magic, layout_version, sample_rate, command_capacity, command_slot_size, channel_count, command_slots_offset, telemetry_offset, render_quantum |
| Command write index / dropped count | `0x0040` | 8 B | producer-owned (main thread) |
| Command read index | `0x0080` | 4 B | consumer-owned (audio thread) |
| Command slots | `0x00C0` | 1024 × 16 B = 16384 B | slot *i* at `0x00C0 + 16 * (i & 1023)`; fields `tag:u32, target_id:u32, value:f32, sample_offset:u32` |
| Telemetry | `0x40C0` | 64 B | seqlock-protected — see §10.6 |
| Meters (v2) | `0x4100` | 65 × 8 B | engine-written `{peak_l, peak_r}`; master then track slots — §10.7 |
| Buffer table (v2) | `0x4500` | 256 × 16 B | UI-written `{byte_offset, frames, channels, _}` |
| Arrangement A / B (v2) | `0x5500` / `0xD540` | `0x8040` each | UI-written, double-buffered clip tables; header `{clip_count, loop_start_frame, loop_end_frame}` (loop words v6) — §10.7 |
| Effect tables A / B (v3) | `0x15580` / `0x1D5C0` | `0x8040` each | UI-written, 128-byte effect records — §10.8 |
| Tempo tables A / B (v3) | `0x25600` / `0x27640` | `0x2040` each | UI-written `{start_frame, seconds_per_beat}` segments |
| Capture block (v4) | `0x29680` | `0xC0` | three writer lines: engine `{write_index, dropped}`, Worker `{read_index}`, UI `{ring_byte_offset, ring_capacity}` — §10.9 |
| Click grid tables A / B (v5) | `0x29740` / `0x29F80` | `0x840` each | UI-written `{start_frame, clicks_per_bar, first_click_in_bar, frames_per_click: f64}` segments — §10.10 |

The meters region also holds the input meter since v4, entry 65 (after
the 64 track slots). Total `SHM_BYTES = 174016` (`0x2A7C0`). `SHM_ALIGN = 64`.

Command tags: `CMD_NOOP=0`, `CMD_TRANSPORT_PLAY=1`, `CMD_TRANSPORT_STOP=2`,
`CMD_SET_FREQUENCY=3`, `CMD_SET_GAIN=4`, `CMD_TRANSPORT_SEEK=5`,
`CMD_ARRANGEMENT_SWAP=6`, `CMD_METRONOME=7`, `CMD_METRONOME_GAIN=8`, `CMD_TRACK_GAIN=256`, `CMD_TRACK_PAN=257`,
`CMD_EFFECT_PARAM=258`, `CMD_EFFECT_ENABLED=259`, `CMD_CAPTURE=260`,
`CMD_TRACK_MONITOR=261`.

Telemetry status-flag bits: `ENGINE_READY=0x1`, `PLAYING=0x2`,
`COMMAND_RING_OVERFLOW_SEEN=0x4`, `OUTPUT_CLIPPED=0x8`, `COUNTING_IN=0x10`.

The command ring's producer side is driven entirely by direct `Atomics`
operations on this control block from the main thread — no WASM call is
involved in enqueueing a command. See §10.5 for the exact
store/fence/increment sequence the JS producer must follow, and the
seqlock read protocol in §10.6 for reading telemetry back out (read `seq`,
read the fields, read `seq` again, retry if either read was odd or the two
didn't match — this module's own `read_telemetry` in
`crates/oxidaw-engine/src/shm.rs` is a working reference implementation of
that retry loop, usable as a model even though it's Rust, not JS).

## Deviations from ADR-0001

Three points where this implementation departs from or adds to
ADR-0001's illustrative example ABI list, and why. None of these are
silent — each was resolved by re-reading §10 (frozen, more detailed,
authoritative over ADR-0001's own "Concretely: ...etc." example list where
the two disagree) and is flagged here per this task's explicit
instruction to report deviations rather than improvise past them quietly.

### 1. `oxidaw_push_command` is not exported (direct JS `Atomics` instead)

ADR-0001's Decision section lists `oxidaw_push_command(cmd_ptr)` as part
of its illustrative example ABI. This is **not** part of the real M1 ABI.
§10.5 — frozen, and far more detailed than ADR-0001's one-line mention —
fully specifies the command-ring producer side as direct JS `Atomics`
operations on the shared control block, with **zero WASM function calls**
in that loop (the whole point being that the main thread never blocks on
or waits for the audio thread to enqueue a command). `oxidaw-wasm` exports
no such function; only a `#[cfg(test)]`-only `test_push_command` helper
exists internally, wrapping `oxidaw_engine::shm::ShmView::push_command`
for this crate's own native unit tests, standing in for "the JS host" in
those tests. **This is the single most important deviation to be aware
of** — do not look for or add an `oxidaw_push_command` export; write
commands directly into the ring per §10.5's algorithm instead.

### 2. `oxidaw_audio_in_ptr`/`oxidaw_audio_out_ptr` are new (not in any doc)

Neither ADR-0001 nor §10 names these two functions. §10's frozen
`SHM_BYTES` region covers only the control block (command ring +
telemetry) — it was never meant to carry raw audio samples. §12
("What's not decided yet") explicitly leaves the audio-sample memory
layout as a separate, still-open question for M2 (real PCM/decoded audio).
But `oxidaw_process(ptr_in, ptr_out, num_frames)` needs *some* valid
addresses to be called with today, for M1's sine-oscillator test signal.
Rather than block on an M2 decision or invent an ad-hoc packing inside the
control block (which would violate §10's frozen byte layout), this
implementation adds two small statically-allocated interleaved `f32`
scratch buffers (256 floats / 1024 bytes each — one render quantum ×
2 channels) with their own dedicated accessor functions, mirroring the
existing `oxidaw_shm_ptr()` accessor pattern. This is additive, not a
change to any frozen layout, and is scoped to be easy to replace once M2
defines the real audio-buffer contract.

### 3. `oxidaw_init`'s `-2`/`OXIDAW_ERR_LAYOUT_VERSION` path is unreachable

§10.1 states `oxidaw_init(sample_rate, ring_buffer_ptr, ring_buffer_len)`'s
signature "is unchanged" — three parameters, no host-supplied
"expected layout version" to compare against. That means the module has
nothing to compare its own compiled-in `LAYOUT_VERSION` against inside
`oxidaw_init` itself, so the function can never actually produce a `-2`
return today (the constant/error code still exists, matching §10's
documented error-code table, it's just not reachable from this call).
The real version-mismatch detection is JS-side, per §10.1 step 5: after
`oxidaw_init` returns `0`, read `magic`/`layout_version` back out of the
header (offsets `0x0000`/`0x0004`) and compare against the host's own
compiled-in constants, refusing to start the worklet if they disagree.
The instantiation snippet above shows this check. (One cleanup note: an
older doc comment on `OXIDAW_ERR_LAYOUT_VERSION` in
`crates/oxidaw-engine/src/shm.rs` referenced "the extra parameter" from an
earlier, since-abandoned draft plan — it has been corrected to match this
resolution.)

## `no_std` / nightly build chain (why, cascading through the workspace)

`oxidaw-dsp` and `oxidaw-engine` are `no_std` unconditionally
(`#![cfg_attr(not(test), no_std)]`) — they're pure `rlib`s so this costs
nothing on native targets, and it's needed for `oxidaw-engine`/`oxidaw-dsp`
code to be usable from `oxidaw-wasm`'s wasm32 build at all (a `no_std`
crate can't depend on a `std`-using one for the parts that end up in the
final wasm32 link).

`oxidaw-wasm` itself is `no_std` only when `target_arch = "wasm32"`
(`#![cfg_attr(all(not(test), target_arch = "wasm32"), no_std)]`), *not*
unconditionally, because — unlike the other two crates — it's also a
native `cdylib`/`rlib` that performs a real link on a plain
`cargo build`/`cargo test` (used for its own native unit test suite). Full
unconditional `no_std` there would require solving `eh_personality` /
panic-runtime linking for the native target for no benefit, since the
native build was never going to ship to a browser. Gating on
`target_arch = "wasm32"` gets `no_std`'s real payoff (no heap, no `std`
allocator, no panic-machinery pulled in) exactly where it matters — the
artifact that actually runs in the AudioWorklet — while keeping native
`cargo test` simple.

The wasm32 build additionally needs `-Z build-std=core,panic_abort`
(nightly-only) because the prebuilt `core` shipped for
`wasm32-unknown-unknown` isn't compiled with atomics support, and this
module needs atomics (`+atomics,+bulk-memory` target features, `Atomics`
usable from both sides) for the shared-memory control block. See
`.cargo/config.toml` for the full explanation, including why the custom
`wasm-release` Cargo profile (`inherits = "release"`, `panic = "abort"`)
is used instead of plain `--release` (a workspace member can't override
`[profile.release]` for itself alone) — and why that profile's own
`panic = "abort"` is belt-and-suspenders rather than load-bearing, since
`-Z build-std=core,panic_abort` already forces `-C panic=abort` for
everything it rebuilds.

`#[panic_handler]` (required once `no_std` reaches a real link, i.e. the
wasm32 cdylib) traps immediately via `core::arch::wasm32::unreachable()`
rather than looping forever — this surfaces to the host as a catchable
`WebAssembly.RuntimeError` instead of hanging the audio thread.

## Real-time safety

`oxidaw_process` and everything it calls (`Engine::process_block`, the
oscillator, the smoothers, the seqlock telemetry writer) perform zero heap
allocation, zero locks, zero panics (defensive clamping instead of
`assert!`/indexing panics on untrusted input), and zero I/O/logging, per
the non-negotiable real-time constraint. `num_frames.min(MAX_FRAMES_PER_BLOCK)`
is the one piece of input clamping in the hot path; everything else is
either a fixed-size static buffer access or a bounded loop over at most
`RENDER_QUANTUM` frames.

## Output buffer layout

Interleaved, not planar: `oxidaw_audio_out_ptr()`'s buffer is
`[frame0_ch0, frame0_ch1, frame1_ch0, frame1_ch1, ...]` for
`NUM_CHANNELS = 2`, matching the command-slot/header convention elsewhere
in §10 of packing related values contiguously rather than as parallel
arrays. The worklet side is responsible for de-interleaving this into
`outputs[0][0]`/`outputs[0][1]`'s planar `Float32Array`s that Web Audio
expects.

## Decoder module ABI (`oxidaw-project`, M2)

A second, separate wasm module decodes imported audio in a Web Worker
([ADR-0009](../adr/0009-audio-tracks.md) §1). It is **not** the engine:
stable Rust with `std`, its own private (non-shared) memory, no imports,
built by `npm run build:wasm-decoder` into
`web/src/lib/audio/wasm-decoder/oxidaw-decoder.wasm` (≈1.0 MB, ≈420 KB
gzipped). Source: `crates/oxidaw-project/src/decoder_abi.rs`; JS side:
`web/src/lib/audio/decoder.ts`. The Worker instantiates the compiled
module afresh per file, so a trap can't poison the next decode.

| Export | Signature | Meaning |
|---|---|---|
| `oxd_alloc` | `(len: usize) -> *mut u8` | Buffer for the caller to fill (file bytes, extension). |
| `oxd_free` | `(ptr, len)` | Frees an `oxd_alloc` buffer not passed to `oxd_decode`. |
| `oxd_decode` | `(file_ptr, file_len, ext_ptr, ext_len, target_rate: u32) -> i32` | Takes ownership of both buffers (`ext_ptr` may be null); `0` ok, `-1` error. |
| `oxd_result_samples_ptr` | `() -> usize` | Interleaved `f32` PCM at `target_rate`. |
| `oxd_result_frames` / `oxd_result_channels` / `oxd_result_source_rate` | `() -> usize` | Result shape; channels is 1 or 2. |
| `oxd_result_peaks_ptr` / `oxd_result_peaks_len` | `() -> usize` | `[min, max]` `f32` pairs, one per 256 frames, channels mixed. |
| `oxd_error_ptr` / `oxd_error_len` | `() -> usize` | UTF-8 message after a `-1`. |
| `oxd_clear` | `()` | Frees the current result. |

Pointers and lengths come back as wasm `i32`; read them with `>>> 0`, and
re-read `memory.buffer` after `oxd_decode` (decoding grows the memory,
which detaches the old non-shared `ArrayBuffer`).

