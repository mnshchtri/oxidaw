# Oxidaw Architecture

Status: M0 draft. This document describes the target architecture; most of it does not exist yet (see `docs/MILESTONES.md` for what's built vs. planned). Decisions here are backed by ADRs in `docs/adr/` — this doc explains how the pieces fit together; the ADRs explain why each piece was chosen.

## 1. Guiding principles

1. **One engine, two targets.** `oxidaw-engine` + `oxidaw-dsp` compile unmodified to `wasm32-unknown-unknown` (browser playback, inside an AudioWorklet) and to native (server-side offline render via `oxidaw-render`). The same code produces the same audio in both places — verified by a parity test at M6 (see [ADR-0005](adr/0005-audio-decoding.md) for why the decoder is also shared, which is what makes this achievable).
2. **The audio thread is sacred.** Inside `process()`: no heap allocation, no locks, no panics, no I/O, no logging. All buffers preallocated. Denormals flushed to zero. Every user-facing parameter is smoothed (no zipper noise). Commands from the UI are applied at sample-accurate offsets within a block, not "whenever convenient."
3. **Ownership split:** the **main thread owns the project model** (the `serde`-serializable source of truth — see [ADR-0007](adr/0007-project-model-undo-crdt-readiness.md); per [ADR-0008](adr/0008-project-sessions-local-persistence.md) the live model and undo history are TypeScript, and `oxidaw-project` owns the document format); the **audio thread owns render state** (the live DSP graph, smoothed parameter values, playhead). The UI never mutates render state directly — it sends commands through the ring buffer (ADR-0002), and the engine is the only thing that applies them, at a block boundary, in engine-defined order.
4. **Real-time-safety is tested, not just hoped for.** Native tests run under a debug-build allocation guard (`assert_no_alloc` or equivalent) around every call to the render path, so an accidental allocation in `process()` fails CI instead of shipping as an intermittent glitch.

## 2. Product overview: user journey

This is what using Oxidaw looks like from the outside — no threads, no WASM, just the workflow. Everything below this section describes how it's built to support this journey.

```mermaid
flowchart TD
    A["Open Oxidaw in your browser"] --> B["Start a new project or open a saved one"]
    B --> C["Import audio files\n(drag and drop)"]
    C --> D["Arrange clips on the timeline"]
    D --> E["Record your own audio\n(mic input)"]
    D --> F["Add effects: EQ,\ncompression, reverb, delay..."]
    E --> G["Play it all back,\nwatch levels move in real time"]
    F --> G
    G --> H{"Happy with the mix?"}
    H -- "No, keep editing" --> D
    H -- "Yes" --> I["Click Export"]
    I --> J["Download finished\nWAV / FLAC file"]
    B -.->|"auto-saved as you work"| K[("Your account")]
```

## 3. System view (client, backend, data, infra)

The system end to end, one level above the browser-internals detail in §5. This is the view for anyone reasoning about deployment, scaling, or how a request crosses process/service boundaries — not just what runs on the audio thread.

```mermaid
flowchart TB
    subgraph Client["Browser (Client)"]
        UI["Svelte 5 UI\n(project model + undo stack)"]
        Worker["Web Worker\nsymphonia decode + peak gen"]
        Worklet["AudioWorklet (realtime)\noxidaw-engine + oxidaw-dsp\ncompiled to wasm32"]
        SAB[("SharedArrayBuffer\ncommand + telemetry rings")]
    end

    subgraph Backend["oxidaw-server (Axum, Rust)"]
        API["REST API\n(OpenAPI via utoipa)"]
        AuthMod["Auth (JWT)"]
        JobWorker["Export job worker (Tokio)\nruns oxidaw-render (native)"]
    end

    subgraph Data["Data layer"]
        PG[("PostgreSQL\nprojects, users, render_jobs")]
        S3[("S3-compatible storage\naudio uploads + exports")]
    end

    subgraph Infra["Deploy: k3s/k8s via Helm"]
        Ingress["Ingress\n(COOP/COEP headers)"]
    end

    UI <--> SAB
    SAB <--> Worklet
    UI --> Worker
    Worker -->|"PCM + peaks"| Worklet
    UI -->|"HTTPS/JSON"| API
    API --> AuthMod
    API <--> PG
    API -->|"presigned URLs"| S3
    API --> JobWorker
    JobWorker --> PG
    JobWorker -->|"same engine code,\nnative target"| S3
    Ingress --> API
    Ingress --> UI
```

The `Client` subgraph here is the same territory §5's thread/process diagram zooms into — this view exists to show how it fits alongside the backend, data layer, and Helm-deployed ingress, which §5 omits by design.

## 4. Workspace layout

```
oxidaw/
  crates/
    oxidaw-dsp/       # pure DSP primitives: filters, oscillators, envelopes, effects.
                       # no_std-friendly, zero allocation in process().
    oxidaw-engine/    # audio graph, tracks, buses, mixer, transport,
                       # sample-accurate scheduling. Owns render state.
    oxidaw-project/   # serde project document: versioned schema, validation, migrations,
                       # tempo map (beats <-> time, ADR-0010).
                       # The format's owner; the live model + undo are TS (ADR-0008).
    oxidaw-wasm/       # WASM bindings: raw extern "C" realtime ABI for the AudioWorklet
                       # (ADR-0001), plus a separate wasm-bindgen-based non-realtime
                       # surface (decode, peak generation) for use in a plain Worker.
    oxidaw-render/    # native offline renderer (CLI + library): WAV/FLAC export,
                       # used by the server and by the M6 parity test.
    oxidaw-server/    # Axum API: auth, projects, uploads, presets, render jobs.
  web/                # TypeScript + Svelte 5 + Vite frontend, AudioWorklet processor glue.
  deploy/             # Dockerfiles, docker-compose (local dev), Helm chart (k3s/k8s).
  docs/               # this file, ADRs, DSP notes.
```

Crate dependency direction: `oxidaw-dsp` has no dependency on any other workspace crate. `oxidaw-engine` depends on `oxidaw-dsp`. `oxidaw-project` depends on neither (pure data + validation + migrations). `oxidaw-wasm` and `oxidaw-render` both depend on `oxidaw-engine` + `oxidaw-project` and are the two "targets" referred to by principle #1. `oxidaw-server` depends on `oxidaw-project` (to validate/store project JSON) and `oxidaw-render` (to run exports) but never on `oxidaw-wasm`.

## 5. Thread/process model (browser)

```mermaid
flowchart LR
    subgraph MainThread["Main thread (UI)"]
        Svelte["Svelte 5 UI"]
        ProjectModel["Project model (TS)\n(source of truth; schema\nowned by oxidaw-project)"]
        UndoStack["Undo/redo history (TS)"]
        Loader["WASM loader\n(fetch + compile Module)"]
    end
    subgraph DecodeWorker["Web Worker (non-realtime)"]
        Decoder["oxidaw-wasm (wasm-bindgen build)\nsymphonia decode + peak generation"]
    end
    subgraph AudioWorklet["AudioWorkletGlobalScope (realtime)"]
        Engine["oxidaw-wasm (raw ABI build)\noxidaw-engine + oxidaw-dsp"]
    end
    SAB[("SharedArrayBuffer\ncommand ring + telemetry ring")]

    Svelte <--> ProjectModel
    ProjectModel <--> UndoStack
    Svelte -- "imported file bytes" --> Decoder
    Decoder -- "PCM + peak data\n(SharedArrayBuffer)" --> Engine
    Loader -- "compiled WebAssembly.Module\n(processorOptions)" --> Engine
    Svelte -- "commands" --> SAB
    SAB -- "commands" --> Engine
    Engine -- "meters + playhead" --> SAB
    SAB -- "meters + playhead" --> Svelte
    Engine -- "PCM out" --> Speakers(("Audio output"))
```

## 6. Sequence: Play / Stop

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI
    participant Ring as Command Ring (SAB)
    participant Engine as AudioWorklet (oxidaw-engine)

    User->>UI: click Play
    UI->>UI: compute target sample_offset for "now"
    UI->>Ring: enqueue Command{Play, sample_offset}
    Note over Ring: lock-free SPSC write, Atomics.store
    loop every audio block (~2.7-10ms)
        Engine->>Ring: drain pending commands
        Engine->>Engine: apply Play at sample_offset within block
        Engine->>Engine: advance playhead, render audio
        Engine->>Ring: write telemetry (playhead, meters)
    end
    loop every rAF tick (~16.7ms)
        UI->>Ring: read latest telemetry
        UI->>UI: move playhead cursor, update meters (canvas)
    end
    User->>UI: click Stop
    UI->>Ring: enqueue Command{Stop, sample_offset}
    Engine->>Engine: apply Stop, output silence
```

## 7. Sequence: Recording

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI
    participant Mic as getUserMedia
    participant Ring as Command Ring (SAB)
    participant Engine as AudioWorklet

    User->>UI: arm track, click Record
    UI->>Mic: getUserMedia({audio: {echoCancellation:false,\nnoiseSuppression:false, autoGainControl:false}})
    Mic-->>UI: MediaStream
    UI->>UI: create MediaStreamAudioSourceNode,\nconnect into the AudioWorklet graph
    UI->>Ring: enqueue Command{ArmRecord, track_id}
    UI->>Ring: enqueue Command{Play, sample_offset}
    loop every block
        Engine->>Engine: capture input samples into a\npreallocated ring buffer for this track
        Engine->>Ring: write meter telemetry for input level
    end
    User->>UI: click Stop
    UI->>Ring: enqueue Command{Stop}
    Engine-->>UI: (via a dedicated "recording flush" message,\nnot the realtime ring) captured buffer handle
    UI->>UI: apply input-monitoring latency compensation,\ncreate a new Clip in oxidaw-project, push Command\nonto the undo stack
```

## 8. Sequence: Adding an effect

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI (Effects Rack)
    participant Project as oxidaw-project
    participant Undo as Undo Stack
    participant Ring as Command Ring (SAB)
    participant Engine as AudioWorklet

    User->>UI: drag "Compressor" onto a channel's insert slot
    UI->>Project: build AddEffectCommand{track_id, effect_id (new UUID), slot}
    UI->>Undo: push command, execute
    Project->>Project: apply command to project model\n(source of truth updated first)
    Project->>Ring: enqueue Command{AddEffect, effect_type, effect_id, track_id, slot}
    Engine->>Ring: drain, instantiate effect instance\n(preallocated pool, no runtime alloc)
    Engine->>Engine: splice into the mixer graph at the next block boundary
    UI->>UI: auto-generate control panel from the effect's\nparameter descriptors (id, range, default, unit)
    User->>UI: adjust a knob
    UI->>Ring: enqueue Command{SetParam, effect_id, param_id, value, sample_offset}
    Engine->>Engine: apply with per-sample smoothing toward target value
```

## 9. Sequence: Export (offline render)

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI
    participant API as oxidaw-server (Axum)
    participant DB as PostgreSQL (render_jobs)
    participant Worker as Export worker (Tokio task)
    participant Render as oxidaw-render (native)
    participant S3 as Object storage

    User->>UI: click Export
    UI->>API: POST /projects/{id}/export {format, range}
    API->>DB: insert render_jobs row (status=pending)
    API-->>UI: 202 {job_id}
    Worker->>DB: poll & claim pending job (status=running)
    Worker->>Render: run offline render over the SAME\noxidaw-engine/oxidaw-dsp code as the browser
    Render->>Render: decode source clips via symphonia\n(same decoder as browser import, ADR-0005)
    Render-->>Worker: rendered WAV/FLAC bytes
    Worker->>S3: upload rendered file
    Worker->>DB: update job (status=complete, file_key)
    loop UI polls or subscribes
        UI->>API: GET /export-jobs/{job_id}
        API->>DB: read status
        API-->>UI: status / progress
    end
    UI->>API: GET /export-jobs/{job_id}/download
    API-->>UI: presigned S3 URL
```

## 10. Shared-memory layout (ADR-0001 / ADR-0002)

**Layout version 2 — normative. Frozen as of M2** ([ADR-0009](adr/0009-audio-tracks.md)); v2 is a strict extension of M1's v1: the first `0x4100` bytes are byte-identical, v2 only fills previously reserved words and appends regions (§10.7). This section is the single source of truth for the Rust↔TypeScript shared-memory contract. Rust defines it as `#[repr(C)]` structs with compile-time size/offset assertions; TypeScript mirrors it as a `LAYOUT` constant with a unit test asserting every offset below. Neither side may change a number here without changing this table and bumping `layout_version`.

The `SharedArrayBuffer`-backed WASM linear memory holds three regions:

- **Control block** — the command ring, the telemetry block, the meters, and the buffer/arrangement tables, specified byte-for-byte in §10.1–§10.7 below.
- **Audio sample memory** — decoded PCM buffers, one `memory.grow` each, written by the main thread at import/session-open and read-only from the audio thread thereafter — no locking needed. Located through the buffer table (§10.7).

### 10.1 Shared memory creation and handoff

The audio-thread WASM module is built with `-C target-feature=+atomics,+bulk-memory` (ADR-0001) and **imports** its memory as `env.memory`. The **main thread** creates it, which is what makes the same `SharedArrayBuffer` reachable from both threads without a handshake:

```js
const memory = new WebAssembly.Memory({ initial: 256, maximum: 16384, shared: true }); // 16 MiB → 1 GiB
```

`maximum` is mandatory for shared memory. A session creates the memory when it opens (not when the engine starts), so audio imported before the first Play is already in place (ADR-0009 §2). `memory.buffer` is a `SharedArrayBuffer` (this is the only reason §11's COOP/COEP headers exist).

Startup order, per ADR-0001 (compile on the main thread, hand the `Module` through `processorOptions`):

1. Main thread: `WebAssembly.compile(bytes)` → `Module`; create the shared `Memory` above.
2. Main thread: `new AudioWorkletNode(ctx, 'oxidaw-engine', { processorOptions: { module, memory, sampleRate: ctx.sampleRate } })`.
3. Worklet constructor: `WebAssembly.instantiate(module, { env: { memory } })`, then read `oxidaw_shm_ptr()` / `oxidaw_shm_len()` and call `oxidaw_init(sampleRate, ptr, len)`. `process()` outputs silence and drains nothing until this returns `0` and the ready flag is set — no promise is ever awaited inside `process()`.
4. Worklet: `port.postMessage({ type: 'ready', shmPtr })` **once**. This is the only message on the hot path's lifetime; it is not sent per block.
5. Main thread: build its typed-array views at `shmPtr`, verify `magic` and `layout_version` against its own compiled-in constants, and refuse to start if either differs.

The control block is a statically reserved, 64-byte-aligned region inside the module's own linear memory; `oxidaw_shm_ptr()` returns its address. ADR-0001's `oxidaw_init(sample_rate, ring_buffer_ptr, ring_buffer_len)` signature is unchanged — the pointer is still passed in by the host, it just originates from the module rather than from a host-side allocator, since the worklet-facing ABI deliberately has no allocator export.

`oxidaw_init` writes the header, zeroes the indices and the telemetry block, and sets `ENGINE_READY`. Returns `0` on success, `-1` if `ring_buffer_len < OXIDAW_SHM_BYTES` or the pointer is misaligned, `-2` if the engine's layout version is not one the host asked for.

### 10.2 Constants

| Constant | Value |
|---|---|
| `OXIDAW_SHM_MAGIC` | `0x5744584F` (`"OXDW"`, little-endian) |
| `OXIDAW_LAYOUT_VERSION` | `2` |
| `OXIDAW_COMMAND_CAPACITY` | `1024` slots (power of two — required) |
| `OXIDAW_COMMAND_SLOT_SIZE` | `16` bytes |
| `OXIDAW_MAX_CHANNELS` | `2` (layout v1) |
| `OXIDAW_MAX_TRACKS` | `64` track slots |
| `OXIDAW_MAX_BUFFERS` | `256` sample buffers |
| `OXIDAW_MAX_CLIPS` | `1024` clips per arrangement table |
| `OXIDAW_SHM_BYTES` | `87424` (`0x15580`) |

All multi-byte values are **little-endian** (wasm32 linear memory is LE). TypeScript should use typed-array views for the hot path — `Uint32Array` / `Float32Array` over the `SharedArrayBuffer` — and reserve `DataView` (with `littleEndian = true` passed explicitly) for tests. The base pointer is 64-byte aligned and every field is naturally 4-byte aligned, which is what the atomic accesses below require.

The three cache-line-separated regions (header / producer / consumer) exist to keep the UI thread's writes off the same line as the audio thread's, so a knob drag cannot stall `process()` with false sharing.

### 10.3 Header — `0x0000`–`0x003F` (read-only after `oxidaw_init`)

| Offset | Type | Field |
|---|---|---|
| `0x0000` | `u32` | `magic` |
| `0x0004` | `u32` | `layout_version` |
| `0x0008` | `u32` | `sample_rate` |
| `0x000C` | `u32` | `command_capacity` |
| `0x0010` | `u32` | `command_slot_size` |
| `0x0014` | `u32` | `channel_count` |
| `0x0018` | `u32` | `command_slots_offset` (= `0x00C0`) |
| `0x001C` | `u32` | `telemetry_offset` (= `0x40C0`) |
| `0x0020` | `u32` | `render_quantum` (= `128`) |
| `0x0024` | `u32` | `meters_offset` (= `0x4100`) — v2 |
| `0x0028` | `u32` | `buffer_table_offset` (= `0x4500`) — v2 |
| `0x002C` | `u32` | `arrangement_offset` (= `0x5500`) — v2 |
| `0x0030` | `u32` | `max_tracks` (= `64`) — v2 |
| `0x0034` | `u32` | `max_buffers` (= `256`) — v2 |
| `0x0038` | `u32` | `max_clips` (= `1024`) — v2 |
| `0x003C`–`0x003F` | — | reserved, zero |

### 10.4 Ring indices

Producer line — written **only** by the UI thread:

| Offset | Type | Field |
|---|---|---|
| `0x0040` | `u32` | `command_write_index` (atomic) |
| `0x0044` | `u32` | `command_dropped_count` (atomic) |
| `0x0048`–`0x007F` | — | reserved, zero |

Consumer line — written **only** by the audio thread:

| Offset | Type | Field |
|---|---|---|
| `0x0080` | `u32` | `command_read_index` (atomic) |
| `0x0084`–`0x00BF` | — | reserved, zero |

Both indices are free-running `u32` counters that wrap at 2³². Because the capacity is a power of two, `slot = index & (capacity - 1)` stays exact across the wrap, and `used = (write - read) >>> 0` is correct as long as the subtraction is done in unsigned 32-bit arithmetic on both sides. Never compare the indices with `<`.

### 10.5 Command slots — `0x00C0`–`0x40BF`

Slot `i` lives at `0x00C0 + 16 * (index & 1023)`:

| Offset | Type | Field |
|---|---|---|
| `+0x00` | `u32` | `tag` |
| `+0x04` | `u32` | `target_id` |
| `+0x08` | `f32` | `value` |
| `+0x0C` | `u32` | `sample_offset` (frames into the block the command applies at, `0 ≤ n < render_quantum`) |

Tags:

| Tag | Name | `target_id` | `value` |
|---|---|---|---|
| `0` | `CMD_NOOP` | — | — |
| `1` | `CMD_TRANSPORT_PLAY` | `0` | ignored |
| `2` | `CMD_TRANSPORT_STOP` | `0` | ignored |
| `3` | `CMD_SET_FREQUENCY` | voice id (`0` at M1) | Hz, finite; engine clamps to `[20, 20000]` |
| `4` | `CMD_SET_GAIN` | voice id (`0` at M1) | **linear** amplitude in `[0, 1]` |
| `5` | `CMD_TRANSPORT_SEEK` | frame (`u32`) | ignored |
| `6` | `CMD_ARRANGEMENT_SWAP` | generation (`u32`); table = `generation & 1` | ignored |
| `7`–`255` | reserved — transport/global | | |
| `256` | `CMD_TRACK_GAIN` | track slot | **linear** gain, clamped `[0, 4]`; mute/solo folded in by the UI |
| `257` | `CMD_TRACK_PAN` | track slot | pan, clamped `[-1, 1]` |
| `258`–`1023` | reserved — graph/effect commands | | |

`CMD_SET_GAIN` carries linear amplitude, not dB. The UI's slider is in dB and the UI converts (`10 ** (dB / 20)`) before writing, so the audio thread never evaluates a transcendental per command. The engine smooths both frequency and gain per-sample toward the target (principle §1.2) — the ring carries targets, not ramps. The engine must consume and ignore tags it does not recognise rather than stopping the drain, so a newer UI against an older engine degrades instead of deadlocking.

**Producer (UI thread, exactly one):**

1. `w = Atomics.load(idx, WRITE)`, `r = Atomics.load(idx, READ)`
2. if `((w - r) >>> 0) >= capacity` → drop: `Atomics.add(idx, DROPPED, 1)`, return `false`. Never block, never spin (ADR-0002 backpressure policy).
3. write the four slot fields with plain stores
4. `Atomics.store(idx, WRITE, (w + 1) >>> 0)` — this store is the publish barrier; the plain field writes above must not be reordered past it, which `Atomics.store`'s seq-cst ordering guarantees.

**Consumer (audio thread, exactly one, at the top of `process()`):**

1. `r` = its own `read_index` (relaxed — it is the only writer), `w` = atomic load of `write_index` (acquire)
2. while `r != w`: read the slot, apply it at its `sample_offset`, `r = r.wrapping_add(1)`
3. atomic store `read_index = r`

Bounded by `capacity` iterations per block, no allocation, no logging.

### 10.6 Telemetry block — `0x40C0`–`0x40FF` (seqlock, single writer = audio thread)

| Offset | Type | Field |
|---|---|---|
| `+0x00` | `u32` | `seq` (atomic; even = stable, odd = write in progress) |
| `+0x04` | `u32` | `status_flags` |
| `+0x08` | `u32` | `playhead_lo` (low 32 bits of the playhead sample position) |
| `+0x0C` | `u32` | `playhead_hi` (high 32 bits) |
| `+0x10` | `f32` | `peak[0]` |
| `+0x14` | `f32` | `peak[1]` |
| `+0x18` | `f32` | `rms[0]` |
| `+0x1C` | `f32` | `rms[1]` |
| `+0x20` | `u32` | `block_counter` |
| `+0x24` | `u32` | `applied_command_count` |
| `+0x28` | `u32` | `overflow_observed_count` |
| `+0x2C` | `u32` | `arrangement_generation` — the last `CMD_ARRANGEMENT_SWAP` applied (v2) |
| `+0x30`–`0x3F` | — | reserved, zero |

`status_flags` bits (all others reserved, zero):

| Bit | Name | Meaning |
|---|---|---|
| `0x1` | `ENGINE_READY` | `oxidaw_init` completed |
| `0x2` | `PLAYING` | transport is running (the engine starts stopped; the playhead advances only while this is set) |
| `0x4` | `COMMAND_RING_OVERFLOW_SEEN` | a producer-side drop has been observed at least once |
| `0x8` | `OUTPUT_CLIPPED` | `abs(sample) >= 1.0` somewhere in the most recent block |

The playhead is split into two `u32` halves rather than an `f64` so that the whole block is 4-byte aligned and readable through one `Uint32Array` view; the seqlock is what makes the pair tearing-free, so the reader must recombine them only inside a successful read (`hi * 2**32 + lo`).

**Writer (audio thread, once per block, after rendering):** `s = seq`; atomic store `seq = s + 1` (odd); write the fields; atomic store `seq = s + 2` (even).

**Reader (UI thread, on each `requestAnimationFrame`):** load `seq`; if odd, retry. Read the fields. Load `seq` again; if it changed, retry. **Bounded retries (4), then reuse the previous frame's values** — the UI thread must never spin unboundedly, and must never call `Atomics.wait` (ADR-0002: it blocks the calling thread).

`peak`/`rms` are latest-value-wins, not a queue — the UI wants what's current, not meter history. A rAF tick at ~16.7ms skips roughly 3–6 blocks' worth of writes by design.

### 10.7 Meters, buffer table, arrangement tables — `0x4100`–`0x1557F` (v2)

| Region | Offset | Size | Written by | Contents |
|---|---|---|---|---|
| meters | `0x4100` | `0x400` | audio thread | `(1 + MAX_TRACKS) × { peak_l f32, peak_r f32 }`; entry 0 = master, entry `1 + slot` = track. Relaxed stores, no seqlock (tearing between tracks is harmless); the engine applies the ballistics (hold, 20 dB/s fall). |
| buffer table | `0x4500` | `0x1000` | UI thread | `MAX_BUFFERS × 16 B { byte_offset u32, frames u32, channels u32, reserved }` — interleaved `f32` PCM in linear memory. |
| arrangement A | `0x5500` | `0x8040` | UI thread | `0x40` header `{ clip_count u32 }` + `MAX_CLIPS × 32 B` clip records |
| arrangement B | `0xD540` | `0x8040` | UI thread | same |

Clip record: `buffer_id u32, track_slot u32, start_frame u32, length_frames u32, source_offset_frames u32`, 12 reserved bytes. All frames are at the project sample rate (the session runs its AudioContext at that rate); `start_frame` is the clip's `startBeat` resolved through the tempo map on the main thread (ADR-0010). Records are sorted by `track_slot`.

**Publishing (UI thread).** Write only when the engine has acknowledged the previous generation (`telemetry.arrangement_generation == published`): write any new buffer-table entries and table `(published + 1) & 1`, then push `CMD_ARRANGEMENT_SWAP(published + 1)`. The ring's publish store (§10.5 step 4) orders the plain table writes before the command, and the engine only ever reads the table it last acknowledged, so no table is read and written at once. Track gain/pan commands for a slot are sent before its clips are published.

**Validation (audio thread).** The engine bounds-checks every clip against the buffer table and every buffer against the current memory size; an invalid entry is skipped (silent), never read out of bounds. `oxidaw_init` zeroes these regions, so the UI rewrites the buffer table on every new engine instance.

## 11. Cross-origin isolation requirement

`oxidaw-server` serves the frontend with:
```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```
This unlocks `SharedArrayBuffer` (ADR-0002) and unthrottled `performance.now()`, both required for the primary low-latency transport. CI includes an E2E check (headless Chrome) asserting `self.crossOriginIsolated === true`. The `MessagePort` fallback (ADR-0002) exists for deployments that can't set these headers (e.g. certain embedded contexts), with a documented degraded-mode UI notice.

## 12. What's not decided yet

- ~~Exact shared-memory struct layout (byte-level) — finalized at M1.~~ **Decided:** layout v1 froze at M1; v2 (audio sample memory, meters, arrangement tables — ADR-0009) is frozen in §10 above.
- Reverb algorithm choice (Freeverb vs. FDN) — to be decided and documented in `docs/dsp/reverb.md` at M3, per the brief's request to "pick and justify."
- OIDC federation — explicitly deferred per [ADR-0006](adr/0006-backend-stack.md); revisit if a concrete identity-provider requirement appears.
- M8 collaborative-undo design — explicitly deferred per [ADR-0007](adr/0007-project-model-undo-crdt-readiness.md); gets its own ADR if M8 is undertaken.

## Related documents

- [docs/adr/](adr/) — Architecture Decision Records (the "why" behind every choice referenced above).
- [docs/MILESTONES.md](MILESTONES.md) — milestone plan and current status.
- `docs/dsp/` — DSP math notes (populated starting M3).
