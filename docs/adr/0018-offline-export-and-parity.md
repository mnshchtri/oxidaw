# ADR-0018: Offline export and parity — one render protocol for both hosts, a settle command, browser and server export, a hashed parity fixture

## Status
Accepted (2026-09-27). Details M6. It builds on ADR-0001 (one engine, two targets), ADR-0005 (one decoder), ADR-0006 (a Postgres-backed job queue for export), ADR-0009/0011/0016 (the tables the engine plays from) and ADR-0017 (accounts, S3, the job runner's host).

## Context

- **The engine only plays what it's published.** The main thread turns the project into tables in shared memory: buffers, clip records (visible spans with crossfades, ADR-0016 §3), effect chains (ADR-0011 §5), the tempo table and the click grid. Then it swaps them in with `CMD_ARRANGEMENT_SWAP` and sends track gain and pan as commands (`web/src/lib/audio/arrangement-sync.ts`). The engine knows nothing about projects.
- **That translation is TypeScript.** Tempo is already mirrored in Rust and checked against shared vectors (`tempo-vectors.json`). The span and crossfade logic, the effect layout and the gain rules exist only in TypeScript.
- **Parameters ramp.** Track gain and pan, and the test-tone voice, go through 5 ms one-pole smoothers. A fresh engine starts them at unity gain, centre pan, and a test tone at -14 dB. In a live session they've settled long before Play. A render that starts on a fresh engine would ramp from those defaults for the first few milliseconds, so a muted track would leak a click.
- **Feedback state is flushed in code** (ADR-0011 §1, `oxidaw_dsp::denormal`), and the DSP uses `libm`, so the same Rust code gives the same floats on wasm and x86. Nothing turns on FTZ.
- **`oxidaw-render` is an M0 stub.** `oxidaw-server` has Postgres, S3 presigning (ADR-0017 §4) and background tasks (the asset sweep).

## Options Considered

**1. How the native renderer drives the engine**

1. **A second, native-only mixer** that reads the project directly. That's two engines, and the parity test would only compare them with each other.
2. **The same tables and commands as the browser**, built by a Rust port of the one-shot part of `ArrangementSync`: slots, spans, effect layout, gains. **Chosen.** The engine can't tell the hosts apart, and the parity test covers the port and the engine together.

**2. How the browser renders offline**

1. **`OfflineAudioContext` with the worklet.** The browser controls the block timing, and it needs the whole AudioWorklet setup for a job that doesn't produce sound.
2. **A Worker that instantiates the engine wasm with its own memory and calls `oxidaw_process` in a loop.** It reuses `SampleBank`, `ArrangementSync` and `CommandRingProducer` unchanged, so what the Worker renders is what the session plays. **Chosen.** It runs faster than real time and off the main thread.

**3. Starting from settled parameters**

1. **Render a stopped pre-roll** until the smoothers have converged. A one-pole never quite arrives, and "long enough" would be a magic number.
2. **A new command, `CMD_SETTLE`**: every engine-level smoother jumps to its target. **Chosen.** One tag, and unknown tags were always ignored (§10.5), so no layout bump. Effects already start settled (a new instance takes the table's values).

**4. Where exports render**

1. **Only on the server.** Then projects that are only in this browser couldn't be exported.
2. **Only in the browser.** A long project keeps the tab busy, and FLAC would need an encoder in wasm.
3. **Both.** Every project can be exported to WAV in the browser. A project in the account can also be exported on the server, in the background, as WAV or FLAC. **Chosen.**

**5. What "parity" compares**

1. **A tolerance** (for example -120 dB). It would hide a real difference, such as a crossfade off by one frame.
2. **Bit-identical 32-bit float output**, compared by SHA-256 against a committed golden hash. **Chosen**, as the milestone asks. If it fails, the cause is found and fixed, not loosened.

## Decision

### 1. The offline render protocol

Both hosts do exactly this, in this order:

1. Create an engine at the project's sample rate (`Engine::new` / `oxidaw_init`).
2. Upload each asset's decoded PCM (`oxidaw_project::audio::decode`, ADR-0005) as buffers. Assets no clip plays are skipped.
3. Give each audio track a slot, `0, 1, 2…` in project order, up to 64. Publish table 1:
   - clip records;
   - effect chains: the master's first, then each track's, with instance slots `0, 1, 2…` and epochs from 1;
   - tempo segments;
   - no loop region.

   No click segments: the metronome is off, so the engine never reads the click grid.
4. Push these commands, all at sample offset 0:
   - `CMD_SET_GAIN(0, 0)`;
   - for each slot, `CMD_TRACK_GAIN` then `CMD_TRACK_PAN`;
   - `CMD_ARRANGEMENT_SWAP(1)`;
   - `CMD_SETTLE`;
   - `CMD_TRANSPORT_PLAY`.

   The metronome stays off and there's no input.
5. Call `process_block` for 128-frame blocks from frame 0. Keep `ceil(length / 128)` blocks and cut the result to `length` frames.

The **length** is the end of the last clip span that plays (after muting and hiding), plus a tail for reverb and delay. The tail in frames is `round(seconds × rate)`. The tail defaults to 2 s and is limited to 0–30 s. An export is at most 60 minutes. A project with nothing that plays can't be exported (422 on the server, a disabled button in the browser).

**`CMD_SETTLE = 9`**: the test tone's frequency and gain, every track's four pan-law gains, and the metronome gain jump to their targets. `value` and `target_id` are ignored. The web `layout.ts` mirrors the constant like the others.

### 2. The Rust side of the translation

- `oxidaw_project::tempo::TempoMap` gets `engine_segments`, ported expression for expression from `tempo.ts`. The existing tempo vectors are extended to cover it. `click_segments` isn't ported, since a render never plays the click.
- `oxidaw-render` gets:
  - `visible_spans` and `playback_spans`, ported from `visible-spans.ts`. A new shared fixture, `crates/oxidaw-render/tests/fixtures/span-vectors.json`, is checked by both the Rust tests and Vitest.
  - The gain rules: `effective_gain` (mute and solo folded in, the bottom of the range is -∞) and `clip_gain`. Linear gains are computed in `f64` as `10^(dB/20)` and stored as `f32`, like the TypeScript.
  - The effect layout: each parameter clamped to its range, a missing parameter at its default, a `choice` parameter rounded half up like `Math.round`, and effect memory of `lines × ceil(seconds × rate)` from the catalog. The catalog in `oxidaw-project` gains the `memory` field it was ignoring.
- **Levels are read as `f64`.** `Track::volume_db`, `Track::pan` and `Clip::gain_db` in `oxidaw-project` change from `f32` to `f64`. JavaScript reads them as doubles and rounds to `f32` only after the dB conversion. Parsing them straight to `f32` could round a gain differently. The JSON doesn't change.
- **The native sample memory** is one `Vec<f32>`: all PCM first, then the effect memory, each region 16-byte aligned. `SampleMemory::from_mut_slice` bounds-checks every offset as usual. The control block is a 64-byte-aligned heap allocation behind a `ShmView`.

### 3. Output formats

- **WAV:** 16-bit or 24-bit PCM, or 32-bit float. **FLAC:** 16-bit or 24-bit, encoded by `flacenc` without default features. That's pure Rust, Apache-2.0, and only on the server and in the CLI.
- Integer formats round to the nearest value and clamp: `round(x × 2^(bits-1))` in `[-2^(bits-1), 2^(bits-1) - 1]`. **No dither in v1.** Dither is random, which would break reproducible exports, and 24-bit doesn't need it. Adding optional TPDF dither for 16-bit is a follow-up.
- The browser writes WAV only.
- flacenc 0.5.1 counts the short last frame in STREAMINFO's minimum block size. The FLAC spec leaves it out, and decoders place fixed-size frames by `number × minimum`: libFLAC warns about every frame and symphonia refuses the file. The writer sets both sizes to the block size after encoding.

### 4. The CLI

```text
oxidaw-render <project.json> --assets <dir> -o <out.wav|out.flac>
              [--format wav16|wav24|wav32f|flac16|flac24] [--tail <seconds>]
```

- Each asset's file is `<dir>/<asset-id>`, or `<dir>/<asset-id>.<ext>`. The extension of the asset's `fileName` is the decoder's hint, as in the browser.
- The format defaults from the output's extension (`wav24`, `flac24`).
- The exit status is non-zero on any error: a document that doesn't validate, a missing asset, or nothing to render.
- The library's entry point is `oxidaw_render::render(&Project, &Assets, &RenderOptions) -> Result<Rendered, RenderError>`. `Rendered` holds the interleaved `f32` samples and the sample rate.

### 5. Browser export (phase 6b)

- The session toolbar gets an **Export** dialog with a format (WAV 16, 24 or 32-bit float) and a tail length.
- **This browser:**
  1. A module Worker (`render-worker.ts`) gets the project document and each used asset's PCM, copied out of the session's sample bank.
  2. It builds a fresh shared memory and engine, and runs §1 through the unchanged `ArrangementSync`.
  3. It posts progress every 64 blocks, and returns the WAV bytes as a transferable.
  4. The page downloads it as `<project name>.wav`.
- Cancel terminates the Worker. The session keeps playing while the Worker renders.

### 6. Server export (phase 6c)

- **A `render_jobs` table:**
  - `id`, `owner_id`, `project_id`, the project `revision` it renders;
  - `format`, `tail_ms`;
  - `status` (`pending`, `running`, `done` or `failed`);
  - `error`, `attempts`, `output_key`, `output_bytes`;
  - `created_at`, `started_at`, `heartbeat_at`, `finished_at`.
- **Endpoints:**

  | Endpoint | What it does |
  |---|---|
  | `POST /projects/{id}/exports {format, tailSeconds}` | Answers 202 with the job. It renders the current revision. |
  | `GET /projects/{id}/exports` | Lists that project's jobs. |
  | `GET /exports/{id}` | One job. |
  | `GET /exports/{id}/download` | A presigned GET URL, with a `Content-Disposition` filename. 409 until the job is done. |
  | `DELETE /exports/{id}` | Deletes the job. |

  An account has at most 3 unfinished jobs; another request is refused with 429.
- **The worker** is a Tokio task in `oxidaw-server`, one per instance by default (`OXIDAW_EXPORT_WORKERS`):
  1. It claims the oldest pending job with `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1)`.
  2. It downloads the assets from S3 and renders in `spawn_blocking`, updating the heartbeat.
  3. It uploads to `exports/<owner>/<job>.<ext>`.
  4. A `running` job whose heartbeat is more than 10 minutes old goes back to `pending`. After 3 attempts it's `failed`.
- **Outputs are temporary:** a sweep deletes jobs and their objects 7 days after they finish. They don't count against the storage quota.
- **The UI:** for a project in the account, the Export dialog also offers "Render on the server" (WAV or FLAC). It polls the job, and downloads through the presigned URL when it's done.
- The paths differ from ARCHITECTURE.md §9's sketch (`/export-jobs`). §9 is updated to match.

### 7. The parity test

- **The fixture:** `crates/oxidaw-render/tests/fixtures/parity/`:
  - `project.json` uses every feature the engine plays:
    - two tempo changes and a meter change;
    - a mono asset at 44.1 kHz, resampled to 48 kHz, and a stereo asset at 48 kHz;
    - offsets, a hidden clip, a muted clip, a muted track, pan;
    - clip gain, fades and automatic crossfades;
    - every effect type (including a tempo-synced delay) on tracks and on the master bus.
  - The two small WAV files it uses.
  - `parity.json`: `{ frames, sampleRate, sha256 }`, where the hash is over the render's interleaved `f32` samples in little-endian order.
- **Native side:** `cargo test -p oxidaw-render` renders the fixture and compares with `parity.json`. `UPDATE_PARITY=1` rewrites it, like the OpenAPI copy.
- **Browser side:** `web/e2e/parity.spec.ts` (Chromium):
  1. It writes the fixture into IndexedDB and OPFS the way the app stores projects.
  2. It opens the session and exports 32-bit float WAV through the dialog.
  3. It hashes the `data` chunk and compares with the same `parity.json`.

  Because both sides check one committed hash, a mismatch in either fails CI.

### 8. Phases

- **6a, native render:**
  - `CMD_SETTLE`;
  - the tempo, span and effect-layout ports with their vectors;
  - `oxidaw_render::render`;
  - WAV and FLAC writers;
  - the CLI;
  - the parity fixture and its native half.
- **6b, browser export:** the render Worker, the Export dialog, and the parity e2e.
- **6c, server export:** the jobs, worker, endpoints, sweep and UI, with the Helm and compose settings.

## Consequences

**Positive:**
- An export is the session's own sound, and the parity test pins that on every CI run.
- Projects that were never synced can be exported.
- Every translation rule now has a Rust twin checked against shared vectors. This is also what M8 and server-side features would need.

**Negative:**
- Three more TypeScript/Rust mirrors to keep in step: spans, the effect layout, and the tempo engine segments. The shared vectors and the parity hash catch drift, but a change to one side needs the other.
- Exports have no loudness normalisation, no dither and no time range yet. These are follow-ups.
- The golden hash changes whenever the DSP deliberately changes. `UPDATE_PARITY=1` makes that one command, and review has to check that it was deliberate.

## Amendments during 6b (2026-09-27)

- **The browser render publishes the project with `loopEnabled: false`.** `ArrangementSync` writes the session's loop region, which §1 leaves out; with it, the render wrapped at the loop's end. The parity fixture has an enabled loop, which is how this was found.
- **Decoding is deterministic across targets.** rubato's FFT resampler reaches RustFFT through `realfft`, whose default features turn on RustFFT's AVX, SSE and NEON code. On x86_64 that picks a different FFT at run time than the scalar one in wasm, so an asset resampled from 44.1 kHz differed by about 2e-7 between the browser and the native renderer. `vendor/realfft` is realfft 3.5.0 with `default = []` and its benches dropped, applied through the workspace's `[patch.crates-io]` and left out of the workspace. The Dockerfile copies `vendor/`. The cost is a slower native resampler. A realfft update means vendoring it again. The fixture's hash changed with this.
- **The page compiles the engine and makes the memory.** The Worker receives the `WebAssembly.Module` (`compileEngine`, cached like the session's) and a shared memory from `createEngineMemory`, so it uses the same file and memory limits as the session and fetches nothing.
- **The length comes back from the published table.** `SharedEngineView.arrangementEnd(1)` reads the clip records `ArrangementSync` wrote and returns the last end, so the span rules aren't mirrored once more for the render.
- **`export-encode.ts` mirrors the Rust WAV writer,** rounding half away from zero like `f64::round`. Its tests are `encode.rs`'s cases.
- **Every used asset must be decoded.** An export while one is still loading, or failed, stops with an error that names it.
- **The dialog says "Export in this browser"** so 6c can add the server option beside it. Without shared memory the button is disabled with a note.

## Amendments during 6c (2026-09-28)

- **A render claim is identified by its attempt, and the write is fenced on it.** §6 step 4 describes reclaiming a stale job, but says nothing about the worker that was rendering it: its render takes minutes, so it is still working when the job is taken back and claimed again by somebody else, and it then finishes last. `attempts` is incremented by the claim, not by the reclaim, and every write the worker makes — the heartbeat, the result, and a check just before the upload — matches on `id`, `status = 'running'` and its own `attempts`. A worker that has lost the job writes nothing at all, and the attempt that owns the job now has the last word. The output key is fixed by the job id, so the two workers would have written the same file anyway.
- **The download is JSON, not a redirect.** `GET /exports/{id}/download` answers `{ url, expiresIn, filename }`: the page follows the URL itself, so it can name the file and show its own progress. The `Content-Disposition` is signed into the URL as a `response-content-disposition` parameter, which is what makes the browser save it as `<project name>.<ext>`; `filename` in the body is the same string, for a page that wants to label the link. 409 until the job is `done`, with a different reason for `failed` and for still running.
- **A job's document comes from the version table too.** §6 says the job renders the current revision, which is what it pins; `document_at` reads `projects.doc` for the current revision and falls back to `project_versions.doc`, so a job that queues behind a lot of uploading can still find the revision it was asked for. The version table keeps the last 50, so a revision that is neither current nor kept is a `failed` job with a reason, not a lost row.
- **"Nothing to render" is a failed job, not an error.** The CLI exits non-zero for it (§3); a job records `failed` with `nothing to render: no clip plays`, which is a person-readable reason and not something to retry.
- **A running job can't be cancelled.** `DELETE` answers 409 while a job is `running`, rather than letting a row disappear from under its worker; pending and finished jobs are deleted with their object. Deleting a project deletes its jobs' objects on the way through.
- **`/api/v1/meta` gained `exports`.** The dialog only offers the server when it says true, so a deployment with no `S3_ENDPOINT` shows no server option and answers 503 if asked. `GET /projects/{id}/exports` is where the dialog finds the jobs it should show.
- **The formats are named in the API** — `wav16`, `wav24`, `wav32f`, `flac16`, `flac24` — and `tailSeconds` is 0–30, stored as `tail_ms`. A FLAC choice is server-only, so `browserFormat()` gives the WAV default back when the dialog switches to the browser; the other direction needs nothing, since every browser format is a server one.
- **`OXIDAW_EXPORT_WORKERS` defaults to 1 and `OXIDAW_EXPORT_RETENTION_DAYS` to 7** (1–32 and 1–365), both read like the rest of the configuration. The sweep runs hourly and only takes `done` and `failed` jobs, so a job nobody finished yet is never collected.

## Links
- [ADR-0001](0001-audio-runtime-wasm-audioworklet.md), [ADR-0005](0005-audio-decoding.md), [ADR-0006](0006-backend-stack.md), [ADR-0011](0011-effects.md), [ADR-0016](0016-fades-crossfades-clip-gain.md), [ADR-0017](0017-accounts-and-sync.md)
- `docs/ARCHITECTURE.md` §9
