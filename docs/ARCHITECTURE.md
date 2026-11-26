# Oxidaw Architecture

Status: M0 draft. This document describes the target architecture; most of it does not exist yet (see `docs/MILESTONES.md` for what's built vs. planned). Decisions here are backed by ADRs in `docs/adr/` — this doc explains how the pieces fit together; the ADRs explain why each piece was chosen.

## 1. Guiding principles

1. **One engine, two targets.** `oxidaw-engine` + `oxidaw-dsp` compile unmodified to `wasm32-unknown-unknown` (browser playback, inside an AudioWorklet) and to native (server-side offline render via `oxidaw-render`). The same code produces the same audio in both places — verified by a parity test at M6 (see [ADR-0005](adr/0005-audio-decoding.md) for why the decoder is also shared, which is what makes this achievable).
2. **The audio thread is sacred.** Inside `process()`: no heap allocation, no locks, no panics, no I/O, no logging. All buffers preallocated. Denormals flushed to zero **in code** (`oxidaw_dsp::denormal::flush` on every feedback state variable), never with hardware FTZ/DAZ: wasm has no such mode, so enabling it natively would break M6 parity ([ADR-0011](adr/0011-effects.md) §1). Every user-facing parameter is smoothed (no zipper noise). Commands from the UI are applied at sample-accurate offsets within a block, not "whenever convenient."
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
                       # The Effect trait + descriptors (ADR-0011); tests/catalog.rs
                       # generates effect-catalog.json from them (see below).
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

**The effect catalog** (ADR-0011 §1) crosses that "no dependency" line as a generated file instead of a crate dependency: `oxidaw-dsp`'s `tests/catalog.rs` serialises every effect descriptor to `crates/oxidaw-project/effect-catalog.json` (embedded by `oxidaw-project` for validation) and a byte-identical copy at `web/src/lib/effects/effect-catalog.json` (the web build's Docker context only contains `web/`). The test fails if either copy is stale; `UPDATE_CATALOG=1` regenerates both.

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

As implemented in R1 ([ADR-0012](adr/0012-audio-recording.md)). The engine doesn't know about tracks or takes: while capture is on it stamps every input chunk with its timeline frame and appends it to the capture ring (§10.9). The recorder Worker turns the ring into one WAV per armed track in OPFS, and the main thread turns those into clips.

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI
    participant Mic as getUserMedia
    participant Ring as Command Ring (SAB)
    participant Engine as AudioWorklet
    participant Cap as Capture ring (SAB)
    participant Rec as Recorder Worker
    participant OPFS

    User->>UI: arm a track (click)
    UI->>Mic: getUserMedia({audio: {deviceId, channelCount: 2,\nechoCancellation/noiseSuppression/autoGainControl: false}})
    Mic-->>UI: MediaStream
    UI->>Engine: MediaStreamAudioSourceNode → engine node input\n(Firefox at another device rate: bridge context + SAB ring)
    UI->>Ring: CMD_TRACK_MONITOR(slot, mode) if the track monitors
    User->>UI: Record (R)
    UI->>Rec: start {memory, shmPtr, takes}: open files, skip stale records
    UI->>Ring: CMD_CAPTURE(1), CMD_TRANSPORT_PLAY
    loop every render chunk
        Engine->>Cap: record {timeline_frame, frames, pass, 128 stereo f32}
        Engine->>Engine: input meter (meters entry 65)
    end
    loop every 20 ms
        Rec->>Cap: drain records, advance read_index
        Rec->>OPFS: append each take's channels (SyncAccessHandle)
    end
    User->>UI: Stop (Space / R / Play)
    UI->>Ring: CMD_CAPTURE(0), CMD_TRANSPORT_STOP
    UI->>UI: wait until the engine ran 2 more blocks
    UI->>Rec: stop
    Rec->>OPFS: final drain, patch WAV headers
    Rec-->>UI: per take: first frame, frames, dropout,\npasses {pass, timelineFrame, fileFrame, frames}
    UI->>UI: start − latency estimate → beat (tempo map),\ndecode like an import, add assets + clips as one undo step
```

Punch and loop recording (R3, [ADR-0015](adr/0015-punch-loop-takes.md) §3) change only the last step. The file always holds the whole take; the clips are windows onto it (`take-window.ts`). A punch take's clip is cut to the region. A loop recording gets one clip per pass: a new `pass` value in the records starts a new pass in the Worker, whose file simply carries on. The latency moves the whole file earlier before the passes are cut to the region, and each clip goes on the lowest free take lane.

## 8. Sequence: Adding an effect

As implemented in M3 ([ADR-0011](adr/0011-effects.md) §2–§5). The engine never receives "add" or "remove" commands: chain *layouts* travel in the double-buffered effect table and are swapped in with the arrangement, so a chain is never observed half-edited; only parameter and bypass *changes* travel as commands.

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI (Effects Rack)
    participant Model as Project model + undo (TS)
    participant Sync as EffectSync / ArrangementSync
    participant SHM as Effect table (SAB)
    participant Ring as Command Ring (SAB)
    participant Engine as AudioWorklet

    User->>UI: Add effect → "3-Band EQ" on a track
    UI->>Model: addEffect edit (new UUID, default params), pushed on the undo stack
    Sync->>Sync: next frame: assign instance slot, epoch and\narena region (zeroed) to the new UUID
    Sync->>SHM: write clips, effect table and tempo table (gen+1) & 1
    Sync->>Ring: CMD_ARRANGEMENT_SWAP(gen+1)
    Engine->>Ring: drain at the block boundary
    Engine->>SHM: rebuild each chain's order from the table:\nnew (slot, epoch) → create instance in the static pool (no alloc)\nknown (slot, epoch) → keep its state
    Engine-->>Sync: telemetry acknowledges gen+1\n(slots of removed effects are now free)
    UI->>UI: generated panel from the catalog descriptors (id, range, default, unit, scale)
    User->>UI: drag a slider
    UI->>Model: setEffectParam edit (merged per drag)
    Sync->>Ring: CMD_EFFECT_PARAM(slot << 8 | param, value)
    Engine->>Engine: control-rate smoothing toward the target
```

**Routing.** Inserts are pre-fader: each track's clips are summed at unity into a track bus, the track's chain runs on it, then gain and pan apply, and the tracks sum into the master bus, which the master chain processes before the meters and output. Pan law: a track holding any stereo clip uses the balance law, with its mono clips at −3 dB so they sit where constant-power would put them at centre; a mono-only track keeps constant-power. A track with no effects therefore sounds as it did in M2, except a mixed mono+stereo track panned off centre, whose mono clips now follow the balance law.

## 9. Sequence: Export (offline render)

The browser renders the session itself and downloads the file, which is the default and always available ([ADR-0018](adr/0018-offline-export-and-parity.md) §5). A project that is in an account can also be rendered by the server (§6), which offers FLAC and doesn't need the page's audio at all. The same render happens either way; the parity test pins it.

```mermaid
sequenceDiagram
    actor User
    participant UI as Svelte UI (Export dialog)
    participant API as oxidaw-server (Axum)
    participant DB as PostgreSQL (render_jobs)
    participant Worker as Export worker (Tokio task)
    participant S3 as Object storage

    User->>UI: pick "The server", a format and a tail
    UI->>API: POST /api/v1/projects/{id}/exports {format, tailSeconds}
    API->>DB: read the project's current revision
    API->>DB: insert render_jobs row (pending, revision, attempts=0)
    API-->>UI: 202 job
    loop while the dialog is open, backing off between looks
        UI->>API: GET /api/v1/projects/{id}/exports
        API-->>UI: each job's status, error and output_bytes
    end
    Worker->>DB: claim a pending job
(FOR UPDATE SKIP LOCKED, attempts+1)
    Worker->>DB: read the document at the job's pinned revision
    Worker->>S3: read the project's audio
    Worker->>Worker: oxidaw_render::render + encode, off the runtime
    Worker->>S3: upload exports/<account>/<job>.<ext>
    Worker->>DB: finish it (done, output_key, output_bytes)
    Note over Worker,DB: a job whose heartbeat stops for 10 minutes is
reclaimed and claimed again, up to 3 attempts, and only
the current attempt may write the result
    UI->>API: GET /api/v1/exports/{id}/download
    API-->>UI: {url, expiresIn, filename}
    UI->>S3: download the file straight from storage
    Note over API,DB: DELETE /api/v1/exports/{id} takes the file and the row;
the sweep takes finished jobs past OXIDAW_EXPORT_RETENTION_DAYS
```

The dialog only offers the server when the account is signed in, `/meta` says the server has object storage, and the project is in the account — a project this browser has never synced has nothing on the server to render.

## 10. Shared-memory layout (ADR-0001 / ADR-0002)

**Layout version 8 — normative. Frozen as of M7 phase 7a.2** ([ADR-0019](adr/0019-midi-notes-and-a-piano-roll.md)); v8 appends the note tables (§10.11) after the click grid tables and changes nothing before `0x2A7C0`, so every earlier offset is as in v7. v7 ([ADR-0016](adr/0016-fades-crossfades-clip-gain.md)) changes no offset and no size: it gives meaning to the last three reserved words of each clip record (gain and fades, §10.7). v6 changed no offset and no size either: it gives meaning to two previously reserved words of each arrangement header (the loop region, §10.7) and one previously reserved word of each capture record header (the loop pass, §10.9). v5 was a strict extension of R1's v4: the first `0x29740` bytes are byte-identical to v4 apart from two newly assigned command tags, a meaning for `CMD_TRANSPORT_PLAY`'s previously ignored `target_id` and one new status flag, and v5 appends the click grid tables (§10.10). v4 extended M3's v3, which extended M2's v2, which extended M1's v1: v4's first `0x29680` bytes are byte-identical to v3 apart from two newly assigned command tags and the input meter in a previously unused meters entry, and v4 appends the capture block (§10.9). v3 itself kept the first `0x15580` bytes of v2 apart from one previously reserved header word (`0x003C`) and appended §10.8. This section is the single source of truth for the Rust↔TypeScript shared-memory contract. Rust defines it as `#[repr(C)]` structs with compile-time size/offset assertions; TypeScript mirrors it as a `LAYOUT` constant with a unit test asserting every offset below. Neither side may change a number here without changing this table and bumping `layout_version`.

The `SharedArrayBuffer`-backed WASM linear memory holds three regions:

- **Control block** — the command ring, the telemetry block, the meters, the buffer/arrangement tables, the effect/tempo tables, the capture block, the click grid tables and the note tables, specified byte-for-byte in §10.1–§10.10 below.
- **Audio sample memory** — decoded PCM buffers, one `memory.grow` each, written by the main thread at import/session-open and read-only from the audio thread thereafter — no locking needed. Located through the buffer table (§10.7).
- **Effect memory** (v3) — per-instance delay/reverb buffers, grown the same way but written by the audio thread; located through the effect table (§10.8).
- **Capture ring** (v4) — input records for recording, grown once when a session opens, written by the audio thread and consumed by the recorder Worker; located through the capture block (§10.9).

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
| `OXIDAW_LAYOUT_VERSION` | `8` |
| `OXIDAW_COMMAND_CAPACITY` | `1024` slots (power of two — required) |
| `OXIDAW_COMMAND_SLOT_SIZE` | `16` bytes |
| `OXIDAW_MAX_CHANNELS` | `2` (layout v1) |
| `OXIDAW_MAX_TRACKS` | `64` track slots |
| `OXIDAW_MAX_BUFFERS` | `256` sample buffers |
| `OXIDAW_MAX_CLIPS` | `1024` clips per arrangement table |
| `OXIDAW_MAX_EFFECTS` | `256` effect instances (pool size) — v3 |
| `OXIDAW_MAX_INSERTS` | `8` effects per chain — v3 |
| `OXIDAW_MAX_EFFECT_PARAMS` | `16` parameters per effect — v3 |
| `OXIDAW_MAX_TEMPO_SEGMENTS` | `1024` segments per tempo table — v3 |
| `OXIDAW_MAX_CLICK_SEGMENTS` | `128` segments per click grid table — v5 |
| `OXIDAW_MAX_NOTES` | `1024` notes per note table — v8 |
| `OXIDAW_SHM_BYTES` | `223296` (`0x36840`) |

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
| `0x003C` | `u32` | `effect_table_offset` (= `0x15580`) — v3 |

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
| `1` | `CMD_TRANSPORT_PLAY` | count-in frames (`u32`, `0` = none; v5) — ignored if already playing | ignored |
| `2` | `CMD_TRANSPORT_STOP` | `0` | ignored |
| `3` | `CMD_SET_FREQUENCY` | voice id (`0` at M1) | Hz, finite; engine clamps to `[20, 20000]` |
| `4` | `CMD_SET_GAIN` | voice id (`0` at M1) | **linear** amplitude in `[0, 1]` |
| `5` | `CMD_TRANSPORT_SEEK` | frame (`u32`) | ignored |
| `6` | `CMD_ARRANGEMENT_SWAP` | generation (`u32`); table = `generation & 1` | ignored |
| `7` | `CMD_METRONOME` | `0` | `≠ 0` = click on the grid while the transport runs, `0` = off (v5) |
| `8` | `CMD_METRONOME_GAIN` | `0` | **linear** click gain, clamped `[0, 1]`, smoothed (v5) |
| `9` | `CMD_SETTLE` | `0` | ignored — every engine smoother jumps to its target; an offline render sends it before Play (ADR-0018 §1) |
| `10`–`255` | reserved — transport/global | | |
| `256` | `CMD_TRACK_GAIN` | track slot | **linear** gain, clamped `[0, 4]`; mute/solo folded in by the UI |
| `257` | `CMD_TRACK_PAN` | track slot | pan, clamped `[-1, 1]` |
| `258` | `CMD_EFFECT_PARAM` | `instance_slot << 8 \| param_index` | plain value in the parameter's unit; the effect clamps and smooths it |
| `259` | `CMD_EFFECT_ENABLED` | instance slot | `0` = bypass, anything else = enable (5 ms crossfade) |
| `260` | `CMD_CAPTURE` | `0` | `1` = append input records to the capture ring, `0` = stop (v4) |
| `261` | `CMD_TRACK_MONITOR` | track slot | `0` off, `1` input 1, `2` input 2, `3` both: mixed into the track before its inserts, even while stopped (v4) |
| `262` | `CMD_NOTE_ON` | track slot | `pitch + velocity * 0.99` (pitch `0..=127`, velocity `0.0..=1.0`): a live note on the track's own live voice pool, held until its off, sounding whether or not the transport runs (v8, ADR-0019 §3). Not part of the arrangement, so it never changes a render |
| `263` | `CMD_NOTE_OFF` | track slot | the pitch to release (v8) |
| `264`–`1023` | reserved — graph/effect commands | | |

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
| `0x10` | `COUNTING_IN` | a count-in is playing: `PLAYING` is set but the playhead holds (v5) |

The playhead is split into two `u32` halves rather than an `f64` so that the whole block is 4-byte aligned and readable through one `Uint32Array` view; the seqlock is what makes the pair tearing-free, so the reader must recombine them only inside a successful read (`hi * 2**32 + lo`).

**Writer (audio thread, once per block, after rendering):** `s = seq`; atomic store `seq = s + 1` (odd); write the fields; atomic store `seq = s + 2` (even).

**Reader (UI thread, on each `requestAnimationFrame`):** load `seq`; if odd, retry. Read the fields. Load `seq` again; if it changed, retry. **Bounded retries (4), then reuse the previous frame's values** — the UI thread must never spin unboundedly, and must never call `Atomics.wait` (ADR-0002: it blocks the calling thread).

`peak`/`rms` are latest-value-wins, not a queue — the UI wants what's current, not meter history. A rAF tick at ~16.7ms skips roughly 3–6 blocks' worth of writes by design.

### 10.7 Meters, buffer table, arrangement tables — `0x4100`–`0x1557F` (v2)

| Region | Offset | Size | Written by | Contents |
|---|---|---|---|---|
| meters | `0x4100` | `0x400` | audio thread | `{ peak_l f32, peak_r f32 }` entries; entry 0 = master, entry `1 + slot` = track, entry `1 + MAX_TRACKS` (65) = the audio input, written every block (v4). Relaxed stores, no seqlock (tearing between tracks is harmless); the engine applies the ballistics (hold, 20 dB/s fall). |
| buffer table | `0x4500` | `0x1000` | UI thread | `MAX_BUFFERS × 16 B { byte_offset u32, frames u32, channels u32, reserved }` — interleaved `f32` PCM in linear memory. |
| arrangement A | `0x5500` | `0x8040` | UI thread | `0x40` header `{ clip_count u32, loop_start_frame u32, loop_end_frame u32 }` (loop words v6; the rest reserved, zero) + `MAX_CLIPS × 32 B` clip records |
| arrangement B | `0xD540` | `0x8040` | UI thread | same |

Clip record: `buffer_id u32, track_slot u32, start_frame u32, length_frames u32, source_offset_frames u32, gain f32, fade_in_frames u32, fade_out_frames u32` (the last three v7; before v7 they were reserved, zero). All frames are at the project sample rate (the session runs its AudioContext at that rate); `start_frame` is the clip's `startBeat` resolved through the tempo map on the main thread (ADR-0010). Records are sorted by `track_slot`.

**Publishing (UI thread).** Write only when the engine has acknowledged the previous generation (`telemetry.arrangement_generation == published`): write any new buffer-table entries and table `(published + 1) & 1`, then push `CMD_ARRANGEMENT_SWAP(published + 1)`. The ring's publish store (§10.5 step 4) orders the plain table writes before the command, and the engine only ever reads the table it last acknowledged, so no table is read and written at once. Track gain/pan commands for a slot are sent before its clips are published.

**Gain and fades (v7, ADR-0016 §2).** `gain` is linear (the UI converts the clip's `gainDb`; −60 dB and below write `0`). Each output frame at position `p` in the record (`0 ≤ p < length_frames`) is multiplied by `gain · in(p) · out(p)`, where `in(p) = curve(p / fade_in_frames)` while `p < fade_in_frames` and `out(p) = curve((length_frames − p) / fade_out_frames)` while `length_frames − p < fade_out_frames` (both `1` otherwise), and `curve(x) ≈ sin(π/2 · x)` is `oxidaw_dsp::fade::curve`. The fades are measured from the record's own edges and clamped to fit it, the fade-out after the fade-in. Crossfades aren't a separate field: the UI extends the lower record into the upper one and gives both matching fades (`playbackSpans`, ADR-0016 §3), and the engine's sum of the two is the equal-power crossfade.

**Loop region (v6, ADR-0015 §2).** The header's `loop_start_frame` / `loop_end_frame` (end exclusive) are published with the clips and read at the same `CMD_ARRANGEMENT_SWAP`. The engine loops only when `loop_end_frame > loop_start_frame + 128` (`MIN_LOOP_FRAMES`); the UI writes `0, 0` for no loop. While the transport rolls with the playhead before `loop_end_frame`, a chunk ends at the loop end, and the playhead jumps to `loop_start_frame` on the exact frame it reaches the end, mid-block if need be. Clips, the click grid and capture records all follow the jump. A playhead at or past the end (a seek past it, or playing from there) plays on without wrapping. The count-in holds the playhead and never wraps.

**Validation (audio thread).** The engine bounds-checks every clip against the buffer table and every buffer against the current memory size; an invalid entry is skipped (silent), never read out of bounds. `oxidaw_init` zeroes these regions, so the UI rewrites the buffer table on every new engine instance.

### 10.8 Effect tables, tempo tables — `0x15580`–`0x2967F` (v3)

| Region | Offset | Size | Written by | Contents |
|---|---|---|---|---|
| effect table A | `0x15580` | `0x8040` | UI thread | `0x40` header `{ count u32 }` + `MAX_EFFECTS × 128 B` effect records |
| effect table B | `0x1D5C0` | `0x8040` | UI thread | same |
| tempo table A | `0x25600` | `0x2040` | UI thread | `0x40` header `{ count u32 }` + `MAX_TEMPO_SEGMENTS × 8 B { start_frame u32, seconds_per_beat f32 }` |
| tempo table B | `0x27640` | `0x2040` | UI thread | same |

Effect record (128 B):

| Offset | Type | Field |
|---|---|---|
| `+0` | `u32` | `instance_slot` — pool index, `< MAX_EFFECTS` |
| `+4` | `u32` | `type_id` — the descriptor's type number (catalog) |
| `+8` | `u32` | `epoch` — never `0`; a new `(instance_slot, epoch)` pair creates the instance, a known one keeps its state |
| `+12` | `u32` | `chain` — `0` = master, `1 + track_slot` = that track |
| `+16` | `u32` | `position` in the chain, `< MAX_INSERTS` |
| `+20` | `u32` | `enabled` (`0`/`1`) — read only when the instance is created |
| `+24` | `u32` | `arena_offset` — byte offset of the instance's effect memory, relative to the memory base like a buffer's `byte_offset`; `0` with `arena_len` `0` |
| `+28` | `u32` | `arena_len` — effect memory length in `f32`s |
| `+32` | `f32 × 16` | `params`, in descriptor order — read only when the instance is created |
| `+96`–`+127` | — | reserved, zero |

Tempo segments are sorted by `start_frame`. They are the project's tempo map (ADR-0010) resolved to frames on the main thread, so the engine can give tempo-synced effects `seconds_per_beat` without knowing about beats.

**Publishing.** Every publish writes the clip, effect and tempo tables of the same index (`generation & 1`) before the one `CMD_ARRANGEMENT_SWAP`, so the three always switch together (§10.7's protocol, unchanged). Parameter and bypass changes between publishes go through `CMD_EFFECT_PARAM` / `CMD_EFFECT_ENABLED`. The main thread (`EffectSync`) only reuses a removed effect's slot and memory after the engine has acknowledged a table without it, and zeroes reused memory before publishing it.

**Effect memory.** Effects that need buffers (delay lines, reverb) get a region of linear memory grown with `memory.grow`, like sample memory; the main thread aligns regions to 16 bytes. Unlike sample memory, the audio thread writes it, and each region belongs to one instance. Every block, the engine checks the region against the current memory size and `f32` alignment; a region that fails, or is shorter than the type needs at the current sample rate, bypasses its effect.

**Validation (audio thread).** An entry with an out-of-range slot, chain or position, or an unknown `type_id`, is skipped (that effect doesn't run); the engine never reads out of bounds. `oxidaw_init` zeroes these regions.

### 10.9 Capture block — `0x29680`–`0x2973F` (v4)

Three cache lines, one per writer. It has no header field (the header is full since v3); its offset is fixed.

| Offset | Type | Written by | Field |
|---|---|---|---|
| `+0x00` | `u32` | audio thread | `write_index` — records written (free-running; stored with Release after the record) |
| `+0x04` | `u32` | audio thread | `dropped` — records dropped because the ring was full |
| `+0x08`–`+0x3F` | — | | reserved, zero |
| `+0x40` | `u32` | recorder Worker | `read_index` — records consumed (free-running) |
| `+0x44`–`+0x7F` | — | | reserved, zero |
| `+0x80` | `u32` | UI thread | `ring_byte_offset` — the ring in linear memory, `0` = none |
| `+0x84` | `u32` | UI thread | `ring_capacity` — in records |
| `+0x88`–`+0xBF` | — | | reserved, zero |

**Records** (`1040` B): a 16-byte header `{ timeline_frame u32, frames u32, pass u32, reserved }` (`pass` v6: loop wraps since Play from a standstill, wrapping; a record never spans a wrap), then `128` interleaved stereo `f32` frames. One record per rendered chunk (a block split by a command gives two), so every record's `timeline_frame` is exact. `timeline_frame` is `0xFFFFFFFF` while the transport is stopped. A mono input is duplicated to both channels; no input records silence.

**Protocol.** The UI thread grows the ring (~4 s) when the session opens and writes its placement into each new engine's block before the first `CMD_CAPTURE`. While capture is on, the engine appends a record if `(write_index − read_index) >>> 0 < ring_capacity`, else increments `dropped`; it never blocks. The Worker stores `read_index` after consuming, which frees the slots; it starts a take by skipping to `write_index`. `oxidaw_init` zeroes the block, and a missing or out-of-bounds ring means nothing is captured.

### 10.10 Click grid tables — `0x29740`–`0x2A7BF` (v5)

| Region | Offset | Size | Written by | Contents |
|---|---|---|---|---|
| click grid A | `0x29740` | `0x840` | UI thread | `0x40` header `{ count u32 }` + `MAX_CLICK_SEGMENTS × 16 B` segments |
| click grid B | `0x29F80` | `0x840` | UI thread | same |

Segment (16 B), sorted by `start_frame`:

| Offset | Type | Field |
|---|---|---|
| `+0` | `u32` | `start_frame` — the segment's first click |
| `+4` | `u16` | `clicks_per_bar` — `> 0` |
| `+6` | `u16` | `first_click_in_bar` — the first click's index in its bar, `< clicks_per_bar`; index `0` is accented |
| `+8` | `f64` | `frames_per_click` — `≥ 64`; stored as two little-endian words, so the `Uint32Array` view still covers it |

Click `n` of a segment sits at `start_frame + round(n × frames_per_click)`; a segment ends where the next one starts. The UI thread builds the grid from the tempo and meter maps: one click per grid beat (the signature's denominator note), one segment per stretch of constant tempo and meter, starting at its first click. `f64` because an `f32` period drifts by frames over a long segment.

### 10.11 Note tables — `0x2A7C0`–`0x3683F` (v8)

| Region | Offset | Size | Written by | Contents |
|---|---|---|---|---|
| note table A | `0x2A7C0` | `0x6040` | UI thread | `0x40` header `{ count u32 }` + `MAX_NOTES × 24 B` records |
| note table B | `0x30800` | `0x6040` | UI thread | same |

Note record (24 B), sorted by `track_slot` and then `start_frame`:

| Offset | Type | Field |
|---|---|---|
| `+0` | `u32` | `track_slot` |
| `+4` | `u32` | `note_id` — the note's position in the table; informational, the engine never reads it |
| `+8` | `u32` | `pitch` — MIDI note number, clamped to 127 |
| `+12` | `f32` | `velocity` — `0..=1` |
| `+16` | `u32` | `start_frame` |
| `+20` | `u32` | `length_frames` — held for this long (at least 1); the voice's release follows |

The header has no room left (`0x0000`–`0x003F` is full), so, like the tempo and click tables, the tables have no header field: the offsets are constants. Table `generation & 1` is read on `CMD_ARRANGEMENT_SWAP`, together with the clips, effects, tempo and click grid, so a clip and the notes beside it change in the same block (ADR-0019 §2). The engine finds each slot's run of notes in one pass and stops at the first record out of `(track_slot, start_frame)` order.

**Voices.** Each track slot owns 16 voices (`oxidaw_dsp::synth::VoicePool`). A note starts on its exact `start_frame` and is released on `start_frame + length_frames`, both decided per frame, so the output doesn't depend on how the host cuts blocks. A new note takes the lowest-numbered idle voice, else the voice whose note ends earliest (lowest index among equals). Voices sum into the track's bus before its inserts, gain and pan. A seek, a loop wrap or a stop releases them; a new table makes each track find its next note again but leaves sounding voices alone. A project that has notes and no clips plays for as long as its last note (`oxidaw-render`'s `end_frame` and the web's `arrangementEnd` count both tables).

**Publishing.** Written with the clip, effect and tempo tables of the same index before the one `CMD_ARRANGEMENT_SWAP` (§10.8), so all four switch together.

**Count-in.** `CMD_TRANSPORT_PLAY` with a non-zero `target_id` from a standstill sets `PLAYING` and `COUNTING_IN`, and plays that many frames of clicks with the playhead held: clicks at the spacing and meter of the segment at the playhead (0.5 s and 4 per bar without a grid), counted back from the end so the song's downbeat follows the last one by one spacing. Clips, the test tone and capture timestamps wait with the playhead (capture records carry `0xFFFFFFFF`). `CMD_TRANSPORT_STOP` cancels it.

**Rendering.** The click (a decaying 30 ms sine, 1.5 kHz accented, 1 kHz otherwise) is added to the master output after the master chain, so effects don't colour it; it isn't captured. It plays during a count-in, and on the grid while the transport runs with `CMD_METRONOME` on.

**Validation (audio thread).** A segment that fails the bounds above yields no clicks; `oxidaw_init` zeroes the tables.

## 11. Cross-origin isolation requirement

`oxidaw-server` serves the frontend with:
```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```
This unlocks `SharedArrayBuffer` (ADR-0002) and unthrottled `performance.now()`, both required for the primary low-latency transport. CI includes an E2E check (headless Chrome) asserting `self.crossOriginIsolated === true`. The `MessagePort` fallback (ADR-0002) exists for deployments that can't set these headers (e.g. certain embedded contexts), with a documented degraded-mode UI notice.

## 12. What's not decided yet

- ~~Exact shared-memory struct layout (byte-level) — finalized at M1.~~ **Decided:** layout v1 froze at M1; v2 (audio sample memory, meters, arrangement tables — ADR-0009), v3 (effects and tempo tables — ADR-0011), v4 (capture — ADR-0012), v5 (metronome and count-in — ADR-0014), v6 (loop region and pass — ADR-0015) and v7 (clip gain and fades — ADR-0016) and v8 (note tables — ADR-0019) are frozen in §10 above.
- Reverb algorithm choice (Freeverb vs. FDN) — to be decided and documented in `docs/dsp/reverb.md` at M3, per the brief's request to "pick and justify."
- OIDC federation — explicitly deferred per [ADR-0006](adr/0006-backend-stack.md); revisit if a concrete identity-provider requirement appears.
- M8 collaborative-undo design — explicitly deferred per [ADR-0007](adr/0007-project-model-undo-crdt-readiness.md); gets its own ADR if M8 is undertaken.

## Related documents

- [docs/adr/](adr/) — Architecture Decision Records (the "why" behind every choice referenced above).
- [docs/MILESTONES.md](MILESTONES.md) — milestone plan and current status.
- `docs/dsp/` — DSP math notes (populated starting M3).
