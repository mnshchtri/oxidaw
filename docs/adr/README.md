# Architecture Decision Records

We use a lightweight MADR-style format: Context, Options Considered, Decision, Consequences.

An ADR is immutable once accepted — if a decision changes later, write a new ADR that supersedes it (link both ways) rather than editing history.

| # | Title | Status |
|---|-------|--------|
| [0001](0001-audio-runtime-wasm-audioworklet.md) | Audio runtime: Rust → WASM in an AudioWorkletProcessor, raw ABI not wasm-bindgen | Accepted |
| [0002](0002-main-thread-audio-thread-communication.md) | Main↔audio thread communication: SharedArrayBuffer ring buffers with MessagePort fallback | Accepted |
| [0003](0003-frontend-framework.md) | Frontend framework: Svelte 5 + TypeScript + Vite | Accepted |
| [0004](0004-timeline-waveform-meter-rendering.md) | Timeline/waveform/meter rendering: DOM + Canvas 2D (OffscreenCanvas), not WebGL | Accepted |
| [0005](0005-audio-decoding.md) | Audio decoding: symphonia (Rust) everywhere, not `decodeAudioData` | Accepted |
| [0006](0006-backend-stack.md) | Backend: Axum + Tokio + sqlx/PostgreSQL + S3-compatible storage + JWT | Accepted |
| [0007](0007-project-model-undo-crdt-readiness.md) | Project model & undo: command-pattern stack now, CRDT-ready shape, no CRDT until M8 | Accepted (undo/live-model parts superseded by 0008) |
| [0008](0008-project-sessions-local-persistence.md) | Projects & sessions: TypeScript-owned editing model, Rust-owned schema, local-first persistence | Accepted (partially supersedes 0007) |
| [0009](0009-audio-tracks.md) | Audio tracks: import in a decode Worker, shared sample memory, layout v2 double-buffered arrangement | Accepted |
| [0010](0010-tempo-map.md) | Tempo map: clips anchored in beats, schema v3, time-linear timeline, engine stays frame-only | Accepted |
| [0011](0011-effects.md) | Effects: static-dispatch effect pool, published chains, effect memory arena, schema v4, layout v3 | Accepted |
| [0012](0012-audio-recording.md) | Audio recording: hardware input through the engine, capture ring drained by a Worker, takes as WAV assets | Accepted |
| [0013](0013-clip-editing.md) | Clip editing: non-destructive edits, latest clip on top, one undo step per gesture, schema v6 | Accepted |
| [0014](0014-recording-timing.md) | Recording timing: engine metronome from a published click grid, count-in without moving the playhead, loopback calibration | Accepted |
| [0015](0015-punch-loop-takes.md) | Punch, loop recording and takes: one beat-anchored loop region, engine-side looping, continuous take files, comping on take lanes | Accepted |
| [0016](0016-fades-crossfades-clip-gain.md) | Fades, crossfades and clip gain: per-record gain and fades in the engine, crossfades derived from the stack, in-app clipboard, marquee selection | Accepted |
| [0017](0017-accounts-and-sync.md) | Accounts and sync: optional accounts over a local-first app, revision-checked project uploads, presigned audio, server-side presets | Accepted |
| [0018](0018-offline-export-and-parity.md) | Offline export and parity: one render protocol for both hosts, a settle command, browser and server export, a hashed parity fixture | Accepted |
| [0019](0019-midi-notes-and-a-piano-roll.md) | MIDI notes: a note event table per track, a deterministic voice pool, and a piano roll — M7a | Proposed |
| [0020](0020-subtractive-synth.md) | The subtractive synth: a per-track instrument record, published parameters, schema v10, layout v9 — M7b | Proposed |
