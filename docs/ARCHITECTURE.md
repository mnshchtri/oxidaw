# Oxidaw Architecture

Status: M0 draft. This document describes the target architecture; most of it does not exist yet (see `docs/MILESTONES.md` for what's built vs. planned). Decisions here are backed by ADRs in `docs/adr/` — this doc explains how the pieces fit together; the ADRs explain why each piece was chosen.

## 1. Guiding principles

1. **One engine, two targets.** `oxidaw-engine` + `oxidaw-dsp` compile unmodified to `wasm32-unknown-unknown` (browser playback, inside an AudioWorklet) and to native (server-side offline render via `oxidaw-render`). The same code produces the same audio in both places — verified by a parity test at M6 (see [ADR-0005](adr/0005-audio-decoding.md) for why the decoder is also shared, which is what makes this achievable).
2. **The audio thread is sacred.** Inside `process()`: no heap allocation, no locks, no panics, no I/O, no logging. All buffers preallocated. Denormals flushed to zero. Every user-facing parameter is smoothed (no zipper noise). Commands from the UI are applied at sample-accurate offsets within a block, not "whenever convenient."
3. **Ownership split:** the **main thread owns the project model** (the `serde`-serializable source of truth — see [ADR-0007](adr/0007-project-model-undo-crdt-readiness.md)); the **audio thread owns render state** (the live DSP graph, smoothed parameter values, playhead). The UI never mutates render state directly — it sends commands through the ring buffer (ADR-0002), and the engine is the only thing that applies them, at a block boundary, in engine-defined order.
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
    oxidaw-engine/    # audio graph, tracks, buses, mixer, transport, tempo map,
                       # sample-accurate scheduling. Owns render state.
    oxidaw-project/   # serde project model + versioned schema/migrations + undo stack.
                       # Owned by the main thread.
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

Crate dependency direction: `oxidaw-dsp` has no dependency on any other workspace crate. `oxidaw-engine` depends on `oxidaw-dsp`. `oxidaw-project` depends on neither (pure data + migrations + undo). `oxidaw-wasm` and `oxidaw-render` both depend on `oxidaw-engine` + `oxidaw-project` and are the two "targets" referred to by principle #1. `oxidaw-server` depends on `oxidaw-project` (to validate/store project JSON) and `oxidaw-render` (to run exports) but never on `oxidaw-wasm`.

## 5. Thread/process model (browser)

```mermaid
flowchart LR
    subgraph MainThread["Main thread (UI)"]
        Svelte["Svelte 5 UI"]
        ProjectModel["oxidaw-project\n(source of truth)"]
        UndoStack["Undo/redo command stack"]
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

The `SharedArrayBuffer`-backed WASM linear memory holds three regions, sizes and offsets defined once in Rust (`#[repr(C)]` structs) and mirrored by hand in a TypeScript layout constant — both sides have a unit test asserting struct size/offset (see ADR-0001/0002 consequences). Exact byte layout is finalized at M1 alongside the "hello audio" spike; this section will be filled in with the concrete struct definitions once M1 lands.

- **Command ring** (UI → engine): fixed-size POD command slots, SPSC, drained at the top of each `process()` call.
- **Telemetry ring** (engine → UI): latest-value-wins meters + playhead, written once per block.
- **Audio sample memory**: decoded PCM buffers (write-once at decode time, read-only from the audio thread thereafter — no locking needed).

## 11. Cross-origin isolation requirement

`oxidaw-server` serves the frontend with:
```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```
This unlocks `SharedArrayBuffer` (ADR-0002) and unthrottled `performance.now()`, both required for the primary low-latency transport. CI includes an E2E check (headless Chrome) asserting `self.crossOriginIsolated === true`. The `MessagePort` fallback (ADR-0002) exists for deployments that can't set these headers (e.g. certain embedded contexts), with a documented degraded-mode UI notice.

## 12. What's not decided yet

- Exact shared-memory struct layout (byte-level) — finalized at M1.
- Reverb algorithm choice (Freeverb vs. FDN) — to be decided and documented in `docs/dsp/reverb.md` at M3, per the brief's request to "pick and justify."
- OIDC federation — explicitly deferred per [ADR-0006](adr/0006-backend-stack.md); revisit if a concrete identity-provider requirement appears.
- M8 collaborative-undo design — explicitly deferred per [ADR-0007](adr/0007-project-model-undo-crdt-readiness.md); gets its own ADR if M8 is undertaken.

## Related documents

- [docs/adr/](adr/) — Architecture Decision Records (the "why" behind every choice referenced above).
- [docs/MILESTONES.md](MILESTONES.md) — milestone plan and current status.
- `docs/dsp/` — DSP math notes (populated starting M3).
