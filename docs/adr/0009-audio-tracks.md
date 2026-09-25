# ADR-0009: Audio tracks — import, sample memory, and multitrack playback (layout v2)

## Status
Accepted. Implements the M2 audio-track scope from [ADR-0005](0005-audio-decoding.md) and [ADR-0008](0008-project-sessions-local-persistence.md). Supersedes `ARCHITECTURE.md` §10 layout v1 with layout v2, which is a strict extension of v1.

## Context

Phase 2 of the session work (`docs/MILESTONES.md`, "S — Project hub + DAW sessions") turns audio tracks into real tracks:

- import a file onto an audio track
- see it as a clip with a waveform
- play all tracks together through the engine, with each track's volume, pan, mute and solo applied to the sound
- per-track meters
- seek and return to the start

What exists today:

- **The engine is `no_std` with no allocator** (`oxidaw-wasm`, built with `-Z build-std=core,panic_abort`). It never calls `memory.grow`. Its only memory is its own statics: the §10 control block and two 128-frame scratch buffers.
- **Layout v1 has no way to refer to audio data.** §10 says: "Audio sample memory — decoded PCM buffers … specified at M2 with the decode pipeline."
- **The engine plays one test-tone voice.** Commands address it by `target_id = 0`.
- **The transport can't seek.** The session's Play button runs a silent playhead.
- **ADR-0005 already decided the decoder:** `symphonia`, running in a Web Worker, with peaks generated in Rust from the same decode. It didn't say where the decoder module lives or how its output reaches the engine.

Researching the pieces turned up these constraints:

1. **Sample data has to be inside the engine's linear memory.** Wasm code can only read its own memory. The worklet's memory is the shared `WebAssembly.Memory` the main thread created (§10.1), so the main thread can grow it and write into the new pages. The pages returned by `memory.grow` are guaranteed unused: the engine's statics and stack sit below the initial size, and nothing else ever allocates.
2. **An arrangement change can't be many small commands.** A clip list is variable-length and too large for the 16-byte command slots. The engine also must never see a half-written list. The standard real-time pattern is double buffering: write the inactive copy, then publish a "swap" command through the existing ring. Its Release/Acquire ordering already guarantees that everything written before the publish is visible to the engine when it drains the command.
3. **The `.cargo/config.toml` wasm32 rustflags are shared-memory flags.** They apply to every `wasm32-unknown-unknown` build. A second, ordinary (non-shared, `std`) wasm module for the decoder must override them. Setting `RUSTFLAGS` does this: it takes precedence over `target.<triple>.rustflags`. The build also uses its own target dir, so the two builds don't keep invalidating each other's cache.
4. **symphonia is MPL-2.0, not MIT/Apache-2.0 as ADR-0005 states.** MPL-2.0 is a file-level copyleft. Using the crates unmodified as dependencies puts no obligation on this project's own code. If we ever modify symphonia's source files, those files must stay MPL-2.0 and their source must be offered. `deny.toml` currently rejects MPL-2.0.
5. **Sample rate.** The engine plays samples 1:1, so every buffer must be at the rate the `AudioContext` runs at. `new AudioContext({ sampleRate })` accepts any rate from 8–96 kHz in Chrome, Firefox and Safari, and the browser resamples to the device. So the context runs at the **project's** sample rate, and imports are resampled to it once, at import time.
6. **Where the original file bytes live.** ADR-0008 already chose OPFS for audio bytes. Writing through `FileSystemSyncAccessHandle` works in a dedicated Worker in all three engines. `createWritable()` on the main thread is newer and less uniform. The decode Worker therefore does the OPFS I/O too.

## Options Considered

**Sample memory**

- **A. The engine allocates.** Add an allocator to `oxidaw-wasm` and export `alloc`. Rejected: it puts `alloc` (and `memory.grow`) into the real-time build that is currently allocation-free by construction, and allocating would still have to happen off the audio thread.
- **B. The main thread grows the shared memory and writes the PCM into the new pages.** It then records `{offset, frames, channels}` in a buffer table inside the control block. **Chosen.** The engine stays allocation-free, and it only reads the buffers after the swap command publishes them.

**Decoder module placement**

- **A. A new `oxidaw-decode` crate.** Rejected: the workspace layout is a fixed requirement of the brief.
- **B. `oxidaw-wasm` behind a feature flag.** Rejected: one crate would produce two unrelated artifacts, one `no_std` + shared memory and one `std` + private memory.
- **C. An `audio` module in `oxidaw-project`, plus a raw-ABI `decoder_abi` module compiled only for wasm32.** It is built as a cdylib with `cargo rustc --crate-type cdylib`. **Chosen.** ADR-0005 names `oxidaw-project` as a home for the decoder. `oxidaw-render` (M6) and `oxidaw-server` (M5) get the exact same `decode()` natively.

**Decoder ABI**

- **A. `wasm-bindgen`, as ADR-0005 assumed.** Rejected for now. It would add the `wasm-bindgen` CLI and generated JS glue to the build, just to pass a byte array in and a few typed arrays out.
- **B. Raw `extern "C"`, the same style as ADR-0001's engine ABI.** **Chosen.** The decoder exports `oxd_alloc`/`oxd_free`, `oxd_decode`, and getters for the result. The Worker copies bytes in and typed arrays out.

## Decision

### 1. Import pipeline

```
File (picker / drop) ──► main: read bytes ──► decode Worker
                                              ├─ OPFS: projects/<projectId>/audio/<assetId>  (original bytes, write-once)
                                              └─ oxidaw-project decoder (wasm, private memory)
                                                   symphonia decode → f32 interleaved
                                                   downmix >2 ch to first two channels
                                                   rubato FFT resample → project rate
                                                   peaks (min/max per 256 frames, channels mixed)
main ◄── { pcm: Float32Array, channels, frames, sourceRate, peaks } (transferred)
main: SampleBank.upload(pcm) → memory.grow + copy → buffer id
main: edit = add asset + add clip (one undo step)
```

- **Formats:** WAV, FLAC, OGG/Vorbis and MP3 (ADR-0005's v1 set). Only those symphonia features are compiled in.
- **Channels:** mono stays mono. Stereo stays stereo. More than two channels keeps the first two (FL/FR in every standard channel order). This is a documented limitation; a real downmix matrix is out of scope for M2.
- **Resampling:** rubato's synchronous `Fft` resampler (MIT/Apache-2.0) with `process_all`, which trims the resampler's delay. It is skipped when the rates already match.
- **Session open:** each asset is read back from OPFS and decoded again. Decoded PCM is **not** cached. Caching would roughly quadruple storage for compressed sources, and decoding takes seconds, not minutes. Revisit if opening a session gets slow.
- **Orphan cleanup:** undo history is in memory only, so when a session opens, OPFS files that no project asset references can never come back. They are deleted then. The same goes for assets no clip uses any more (a deleted clip keeps its asset so undo can restore it): opening a session drops them from the document first, then deletes their files. Deleting a project deletes its whole OPFS directory.

### 2. Sample memory

- **Max memory rises from 256 MiB to 1 GiB** (16 384 pages): `--max-memory` in `.cargo/config.toml` and `maximum` in the JS `WebAssembly.Memory`. That holds about 46 minutes of stereo 48 kHz `f32` in total, versus 11 at 256 MiB. Browsers reserve address space for the maximum up front, but commit memory only as it grows. 4 GiB would be possible in Chrome/Firefox, but it is riskier on Safari/iOS. This is the knob to turn if users hit the limit, and the UI reports "sample memory full" instead of failing silently.
- **The memory is created when the session opens,** not when the engine starts. Imports decoded before the first Play (the AudioContext needs a user gesture) can then be uploaded right away. `loadEngine({ memory })` reuses it.
- **Each buffer gets its own `memory.grow`.** Offset = old size × 64 KiB, and the data is interleaved `f32`. There is no allocator, and buffers are **never freed during a session**. Deleting a clip keeps its buffer, which undo needs anyway. Everything is released when the session closes (the worklet and its memory are dropped). Wasted space is under 64 KiB per buffer.
- **The MessagePort fallback** (no cross-origin isolation) has no shared memory, so it has **no clip playback**. Import, waveforms and editing still work, and the session shows why playback is unavailable.

### 3. Shared-memory layout v2

`LAYOUT_VERSION = 2`. The first `0x4100` bytes are **byte-identical to v1**: header fields, ring, command slots and telemetry offsets are all unchanged. The only changes are new header fields in the previously reserved `0x24–0x3F`, one new telemetry field in the previously reserved `0x2C`, and new regions appended after `0x4100`. The fallback WAT stub, which still writes a v1 block into its private memory, stays compatible without changes.

| Region | Offset | Size | Notes |
|---|---|---|---|
| header | `0x0000` | `0x40` | v1 fields; new: `meters_offset` `0x24`, `buffer_table_offset` `0x28`, `arrangement_offset` `0x2C`, `max_tracks` `0x30`, `max_buffers` `0x34`, `max_clips` `0x38` |
| producer / consumer / command slots | `0x0040` | as v1 | unchanged |
| telemetry (seqlock) | `0x40C0` | `0x40` | new: `arrangement_generation` `0x2C` |
| meters | `0x4100` | `0x400` | `(1 + MAX_TRACKS) × {peak_l f32, peak_r f32}`; entry 0 = master |
| buffer table | `0x4500` | `0x1000` | `MAX_BUFFERS (256) × 16 B {byte_offset, frames, channels, reserved}` |
| arrangement A | `0x5500` | `0x8040` | `0x40` header `{clip_count}` + `MAX_CLIPS (1024) × 32 B` |
| arrangement B | `0xD540` | `0x8040` | same |
| **total** | | `0x15580` (87 424 B) | |

Clip record (32 B): `buffer_id u32, track_slot u32, start_frame u32, length_frames u32, source_offset_frames u32`, then 12 reserved bytes (for clip gain and fades at M4). Frames are at the project sample rate. A `u32` frame index covers 24.8 h at 48 kHz.

**Meters** are written by the engine with Relaxed atomic stores, one `f32` per word, and have no seqlock. A meter tolerates tearing between tracks. The engine applies the ballistics: peak hold with a 20 dB/s fall, computed per block. The UI can then sample at any rate without missing peaks between its reads.

**New commands** (tag ranges per §10.5):

| Tag | Name | `target_id` | `value` |
|---|---|---|---|
| 5 | `CMD_TRANSPORT_SEEK` | frame (u32) | — |
| 6 | `CMD_ARRANGEMENT_SWAP` | generation (u32); table = `generation & 1` | — |
| 256 | `CMD_TRACK_GAIN` | track slot | linear gain, clamped `[0, 4]` |
| 257 | `CMD_TRACK_PAN` | track slot | pan, clamped `[-1, 1]` |

**Arrangement swap protocol.** The main thread keeps `acked` (the last generation the engine reported in telemetry) and `published`.

1. When the project changes and `published == acked`:
   1. Write table `(acked + 1) & 1`.
   2. Push `CMD_ARRANGEMENT_SWAP(acked + 1)`.
   3. Set `published = acked + 1`.
2. Otherwise, mark the arrangement dirty and retry from the rAF tick once telemetry shows the ack.

The engine only ever reads the table of the generation it last applied. The main thread only ever writes the other one, and only after that ack. So no table is ever read and written at the same time.

**Track slots.** Commands and clips address tracks by a `u32` slot, never by UUID, following ADR-0002's fixed-size, string-free commands. The main thread maps track UUIDs to slots `0..64` for the session's lifetime:

- Before a slot's clips are published, the main thread sends that slot's gain and pan.
- Mute and solo are folded into the gain on the main thread: `effective = audible ? dbToLinear(volume) : 0`, where −60 dB counts as silence. The engine's 5 ms smoothing makes mute and solo click-free.
- A session is capped at **64 tracks** (`MAX_TRACKS`).

**Validation on the audio thread.** Everything in these tables comes from another thread, so the engine checks every clip against the buffer table and the current memory size (`memory.size`, a single instruction) and skips invalid clips. A bad table can make a clip silent. It can never cause an out-of-bounds read.

### 4. Engine

- **Track state.** Each slot has a smoothed gain and pan. The pan law depends on the clip's source:
  - **Mono sources:** constant power, −3 dB at centre (`cos θ` / `sin θ`, with `θ = (pan + 1)·π/4`).
  - **Stereo sources:** balance, unity at centre, attenuating only the far side (`min(1, √2·cos θ)` / `min(1, √2·sin θ)`).

  Pan changes are rare, so `sin`/`cos` are evaluated once per command, not per sample. The engine smooths the four resulting channel gains.
- **Rendering.** Only while the transport plays, and only slots below the highest slot configured so far:
  - Each clip that overlaps `[playhead, playhead + n)` is summed into its track.
  - The track goes through its smoothed gains, then into the master bus.
  - The engine records per-track and master peaks.
  - The M1 test-tone voice is still mixed in, at gain 0 unless the diagnostics panel turns it on.
- **Seek** sets the playhead at the command's `sample_offset`. Playback continues from the new position with no crossfade. Declicking is M4 editing scope.
- **`process_block` takes a `SampleMemory`** (base address + length). The wasm build passes linear memory (base 0, `memory.size × 64 KiB`). Native tests and `oxidaw-render` pass a slice.

### 5. Project schema v2

`SCHEMA_VERSION = 2`. `oxidaw-project` migrates v1 → v2 on load, and TypeScript does the same.

- `Project.assets: Asset[]` — `{ id, name, fileName, mimeType, sizeBytes, sourceSampleRate, channels, frames }`. `frames` is counted at the project rate.
- `Track.clips: Clip[]` — `{ id, assetId, startFrame, offsetFrames, lengthFrames }`, all at the project rate.

Validation rules:

- Clips live on audio tracks only.
- A clip must reference an existing asset.
- `offsetFrames + lengthFrames ≤ asset.frames`, and `lengthFrames > 0`.
- The golden fixture becomes `project-v2.json`. `project-v1.json` stays as the migration fixture.

### 6. Build and supply chain

- **Decoder build:** `npm run build:wasm-decoder` runs this command, with `RUSTFLAGS` set to disable the shared-memory flags:

  ```
  cargo rustc -p oxidaw-project --lib --crate-type cdylib --target wasm32-unknown-unknown --profile wasm-release --target-dir target/wasm-decoder
  ```

  It uses stable Rust. The artifact is committed like the engine's, so `npm test` and `npm run build` don't need Rust. CI rebuilds it before the e2e job but does **not** byte-diff it. Its `std` panic paths embed toolchain- and machine-specific strings, so reproducibility across machines isn't guaranteed. The engine's `no_std` build stays byte-diffed.
- **`deny.toml`:** MPL-2.0 is allowed **only** for the `symphonia*` crates, as a scoped exception rather than a global allow.
- **ADR-0005 correction:** symphonia's licence is MPL-2.0. The ABI is raw C, not `wasm-bindgen`.

## Consequences

**Positive**
- Real multitrack playback through the one engine that M6's native renderer will also run. The decode is the same code natively and in the browser.
- The real-time build stays `no_std`, allocation-free and lock-free. Arrangement edits and file sizes never make the audio thread wait or allocate.
- Layout v2 is a strict extension of v1, so the fallback stub and existing telemetry readers keep working.

**Negative / costs**
- **Sample memory is capped at 1 GiB per session and never reclaimed until the session closes.** Heavy import-and-delete sessions can run into the cap. A free list or compaction is future work.
- **The MessagePort fallback has no clip playback.**
- **Decoding again on every session open** costs a few seconds for long compressed files.
- **The FFT resampler is a whole-file operation.** Peak memory in the Worker is about 3× the decoded size during import.
- **One more committed binary** (the decoder wasm: ≈1.0 MB, ≈420 KB gzipped, fetched once per session by the decode Worker), and it isn't byte-verified in CI.
- **MPL-2.0 enters the dependency tree,** with the obligations described above if symphonia's own files are ever modified.
- **Channels beyond two are dropped, not downmixed.**
- **No clip moving or trimming yet** (M4), and no crossfade on seek or clip edges. Clips start and end on the sample the file does, which can click if the file doesn't start at silence.

## Links
[ADR-0001](0001-audio-runtime-wasm-audioworklet.md), [ADR-0002](0002-main-thread-audio-thread-communication.md), [ADR-0004](0004-timeline-waveform-meter-rendering.md), [ADR-0005](0005-audio-decoding.md), [ADR-0008](0008-project-sessions-local-persistence.md), `ARCHITECTURE.md` §10, `docs/dsp/wasm-abi.md`.
