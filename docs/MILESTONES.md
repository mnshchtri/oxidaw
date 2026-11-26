# Milestone Plan

Status legend: ✅ done · 🔄 in progress · ⬜ not started

| Milestone | Status |
|---|---|
| M0 — Research + ADRs + ARCHITECTURE.md + repo skeleton + CI | ✅ done |
| M1 — Hello audio (WASM sine wave in AudioWorklet, SAB command queue, latency report) | ✅ (Firefox/Safari latency numbers pending) |
| S — Project hub + DAW sessions ([ADR-0008](adr/0008-project-sessions-local-persistence.md)), phase 1 | 🔄 |
| M2 — Engine core: transport, tempo, tracks, mixer, metering | ✅ ([ADR-0009](adr/0009-audio-tracks.md), [ADR-0010](adr/0010-tempo-map.md)) |
| M3 — DSP effects + preset system + effects rack UI | ✅ phases 3a–3d done ([ADR-0011](adr/0011-effects.md)) |
| R — Recording from an audio interface, pulled ahead of M3 3b ([ADR-0012](adr/0012-audio-recording.md)) | ✅ R1 (record), R2 (calibration, metronome), R3a (loop, punch) and R3b (loop recording, takes) done |
| E — Clip editing, pulled ahead of R2 ([ADR-0013](adr/0013-clip-editing.md)) | ✅ E1 (basic editing) and E2 (fades, crossfades, clip gain, clipboard, marquee) done |
| M4 — Timeline editing, undo/redo, recording | ✅ (all of it delivered in R and E) |
| M5 — Backend: auth, project save/load, uploads, presets | ✅ ([ADR-0017](adr/0017-accounts-and-sync.md)); 5a–5d done |
| M6 — Offline export + WASM/native parity test | ✅ ([ADR-0018](adr/0018-offline-export-and-parity.md)); 6a–6c done |
| M7 — MIDI, synth, drum machine, piano roll, automation | 🔄 ([ADR-0019](adr/0019-midi-notes-and-a-piano-roll.md)); 7a.1–7a.3 done (a note can be written, auditioned and arranged on the timeline), 7b (the synth) next |
| M8 (stretch) — Real-time collaboration via CRDT | ⬜ |

Each milestone after M0 requires explicit approval before implementation starts, per the project's working agreement (research/design first, code second). After each milestone: tests pass, `cargo clippy -- -D warnings` clean, `cargo fmt` applied, and a summary of what was built / what's next / trade-offs made.

## Proposed adjustments to the original list

The milestone list from the brief is sound as scoped; four scope clarifications are worth calling out explicitly rather than leaving implicit:

1. **M2 needs a *read-only* basic timeline view, not just audio-engine plumbing.** "Multiple tracks playing imported audio clips in sync" is hard to verify or demo without *seeing* the clips laid out on a timeline. Proposal: M2 includes a minimal, non-editable track-lane view (clip position/length as static rectangles + waveform, per [ADR-0004](adr/0004-timeline-waveform-meter-rendering.md)) so the milestone is independently demoable. Full editing interaction (move/trim/split/snap) stays in M4 as originally scoped — M2's view is look-but-don't-touch.
2. **M2 pulls forward the decode pipeline from ADR-0005.** "Playing imported audio clips" requires the `symphonia`-based decode path (and its Web Worker, per [ADR-0001](adr/0001-audio-runtime-wasm-audioworklet.md)'s non-realtime surface) to exist by M2, not M3+. Noting this so M2's estimate accounts for it — it's a real chunk of work, not incidental.
3. **M4 explicitly includes the round-trip latency calibration tool** mentioned in the brief's Frontend section ("Latency compensation for recording, with a round-trip latency calibration tool"). It wasn't named as a milestone bullet but belongs with M4's recording work, not left implicit.
4. **CI's audio-playback E2E smoke test needs a concrete verification strategy**, since headless Chrome doesn't produce audible output: it should assert on measurable state instead of "sound played" — e.g. `AudioContext.state === 'running'`, a hook that reports processed block count / non-silent RMS from the engine via the telemetry ring, and `self.crossOriginIsolated === true` per [ADR-0002](adr/0002-main-thread-audio-thread-communication.md). Documented here so it's not discovered as a surprise when CI is written at M0/M1.

None of these change milestone boundaries or ordering — they're scoping clarifications, flagged per the project's "tell me if something's wrong instead of silently working around it" instruction.

## M0 — Research + ADRs + ARCHITECTURE.md + repo skeleton + CI

- [x] 7 ADRs in `docs/adr/`
- [x] `docs/ARCHITECTURE.md` with Mermaid sequence diagrams (play/stop, recording, add-effect, export)
- [x] This milestone plan
- [x] Cargo workspace skeleton (6 crates, compiling stubs)
- [x] `web/` Svelte 5 + TypeScript + Vite skeleton (+ ESLint, Prettier, Vitest, Playwright)
- [x] `deploy/` skeleton (docker-compose for local dev, Dockerfile stubs, minimal Helm chart)
- [x] CI: GitHub Actions — fmt, clippy, native tests, wasm32 cross-compile check, frontend lint/typecheck/unit/e2e, cargo-deny, container image scan (Trivy)
- [x] Verify: `cargo build`/`test`/`clippy -D warnings`/`fmt --check` clean; `npm run lint`/`check`/`test`/`build`/`e2e` clean; production `Dockerfile` builds and its `/healthz` responds; `helm lint`/`helm template` clean; `docker compose config` valid — all run for real during M0, not just written

**Explicitly out of scope for M0:** any actual DSP, engine, or AudioWorklet code — that's M1. M0 produces empty-but-compiling crates and a UI shell with no audio.

## M1 — Hello audio

- Rust → WASM sine oscillator running inside a real `AudioWorkletProcessor`, per [ADR-0001](adr/0001-audio-runtime-wasm-audioworklet.md) (raw ABI, module handed via `processorOptions`).
- `SharedArrayBuffer` command ring controlling frequency/gain live from a UI slider, per [ADR-0002](adr/0002-main-thread-audio-thread-communication.md).
- The `MessagePort` fallback path built and tested (not deferred) so the transport abstraction is proven end-to-end before M2 builds on it.
- Finalize the exact shared-memory struct layout (byte-level), documented in `docs/ARCHITECTURE.md` §10.
- Measure and report round-trip latency (UI slider move → audible change) across Chrome, Firefox, Safari.
- CI's Playwright smoke test (point 4 above) stood up here, since this is the first milestone with real audio to assert against.

**Latency results** (the "Measure latency" button in `AudioPanel.svelte`;
method and caveats in the comment block in `engine-store.svelte.ts`). The
measured figure is _UI publish → engine has applied the command_. Actually
hearing the change also includes the output device's buffering
(`AudioContext.outputLatency`), which is listed separately:

| Browser           | Transport           | n   | min                | p50     | mean    | p90     | max      | `baseLatency` | `outputLatency` |
| ----------------- | ------------------- | --- | ------------------ | ------- | ------- | ------- | -------- | ------------- | --------------- |
| Chrome 152, Linux | shared-array-buffer | 50  | 0.05 ms            | 4.06 ms | 4.92 ms | 9.69 ms | 10.57 ms | 10.67 ms      | 32 ms           |
| Firefox           | —                   | —   | pending manual run |         |         |         |          |               |                 |
| Safari            | —                   | —   | pending manual run |         |         |         |          |               |                 |

In Chrome, the spread is uniform from 0 up to `baseLatency` (10.67 ms =
512 frames at 48 kHz), not up to one 128-frame render quantum (2.67 ms).
That means Chrome on Linux fetches audio in 512-frame callbacks and runs
4 quanta back-to-back inside each one, so a command waits for the next
callback, not the next quantum. The engine adds effectively nothing
beyond the browser's own callback size. Hearing the change therefore
takes about 32–43 ms end to end, and most of that is the output device's
buffering, which is outside the engine's control. `outputLatency` was
read from a second `AudioContext` with the same defaults, because the
engine's context isn't exposed to page scripts.

**Known limitation (deliberate M1 scope decision):** the real `oxidaw-wasm`
engine requires shared linear memory to instantiate at all (it's built
`--shared-memory`/`--import-memory`, per `docs/dsp/wasm-abi.md`), which in
turn requires cross-origin isolation (`SharedArrayBuffer` gated behind COOP
`same-origin` + COEP `require-corp`). So the two transport paths are not
equivalent in M1:
- **SAB path** (cross-origin isolated): the real engine, real DSP, real
  audible audio.
- **MessagePort fallback path** (not cross-origin isolated): still uses the
  hand-rolled WASM stub from before the real engine landed
  (`wasm-stub/oxidaw-stub-fallback.wat`). It proves the
  transport/protocol — command batching, telemetry — end-to-end, but does
  **not** run the real DSP graph and produces no live synthesis. The UI
  says this explicitly (`AudioPanel.svelte`'s "Reduced mode: transport
  verified, no live synthesis (needs cross-origin isolation)" banner) and
  `oxidaw-processor.ts` documents it at the fallback's call site. Giving the
  MessagePort path the real engine too (which only needs private,
  non-shared memory — see the ABI doc) is future work, not required for M1.

## S — Project hub + DAW sessions

Requested after the M1 review: opening Oxidaw should land on a project
list; creating a project opens an empty session where tracks of any kind
can be added and edited. Decisions are in
[ADR-0008](adr/0008-project-sessions-local-persistence.md). This is a
cross-cutting slice, not a replacement for M2–M7: it builds the project and
session *shell*, and later milestones fill it with sound.

**Phase 1 (this change): the session shell, no track audio**

- [x] Schema v1 project document owned by `oxidaw-project` (Rust), mirrored
  in `web/src/lib/project/model.ts`, pinned by one golden JSON fixture
  tested on both sides.
- [x] Local persistence: IndexedDB, autosave (400 ms debounce, flush on
  close/`pagehide`), `navigator.storage.persist()` on first create.
- [x] Hash routes: `#/` hub, `#/project/<id>` session.
- [x] Hub: list, create (name, tempo, time signature, sample rate), delete
  with an inline confirmation.
- [x] Session: add Voice/Audio, Instrument and Drum Machine tracks; rename,
  recolor, mute, solo, volume, pan, delete; project rename, tempo, time
  signature; mixer panel; bar/beat ruler; playhead and bars.beats timecode
  from engine telemetry; Play/Pause; the M1 panel as an "Engine" drawer.
- [x] Undo/redo for every edit (buttons, Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z,
  Ctrl+Y); continuous gestures such as a fader drag coalesce into one step.
- [x] Engine starts stopped; the playhead advances only while playing.
- [x] Removed the M0 visual mock (`lib/daw/*`, `mock-data.ts`) and the
  unused SAB WASM stub.

**What phase 1 deliberately did not do** (all of it landed with M2's
audio tracks, below): tracks made no sound and Play ran the transport
silently; mute/solo/volume/pan were stored but not applied to audio; there
were no level meters, since fake ones would mislead; and there was no
return-to-start, which needed a seek command the v1 ABI lacked.

**Next phases** (each folds into the milestone that owns the engine work):

1. ✅ Audio tracks (M2) — see the M2 checklist below.
2. Editing and recording (M4): move/trim/split clips, snap, loop,
   recording into audio tracks, latency calibration.
3. Instrument and drum tracks (M7): Web MIDI input, synth, drum machine
   step sequencer, piano roll, automation.

## M2 — Engine core

- Transport (play/stop/seek), tempo map, sample-accurate scheduling within a block.
- Multiple tracks playing imported audio clips in sync.
- Import pipeline: `symphonia` decode (ADR-0005) in a Web Worker, feeding write-once shared PCM storage.
- Mixer: gain, constant-power pan, mute/solo, peak+RMS metering (ADR-0002 telemetry ring → Canvas meters per ADR-0004).
- Minimal read-only timeline view (adjustment #1 above).

**Status** ✅ ([ADR-0009](adr/0009-audio-tracks.md), [ADR-0010](adr/0010-tempo-map.md); layout v2, schema v3):

- [x] Import (file picker per audio track, or drop files on its lane):
  `symphonia` decode + rubato resample to the project rate in a Web Worker
  (WAV, FLAC, OGG/Vorbis, MP3); originals stored in OPFS and decoded again
  on session open; orphaned files cleaned up on open and with the project.
- [x] Decoded PCM in the engine's shared memory (`memory.grow` per buffer,
  1 GiB cap, reported as "sample memory full").
- [x] Clips on lanes with canvas waveforms; select + Delete (undoable).
- [x] Multitrack playback: double-buffered arrangement tables, per-track
  gain/pan (mute and solo folded into gain), master bus.
- [x] Meters: per-track and master peak meters on canvas (engine-side
  ballistics). Master RMS stays in telemetry.
- [x] Seek: click the ruler; return to start (button, Home).
- [x] Tempo map (ADR-0010): step tempo changes and time-signature changes
  on a tempo lane (+ Tempo / + Meter at the playhead, click to select,
  Delete, toolbar edits the entry in effect). Clips are placed in beats and
  keep their bar through tempo edits; so does the playhead. The timeline is
  time-linear (60 px/s). Conversion math in `oxidaw-project::tempo`,
  mirrored in TypeScript and checked against shared vectors.
- [x] Commands apply at their `sample_offset` within a block (the UI
  sends `0` for now; nothing is scheduled ahead yet).

Known limits: 64 audio tracks, 256 imported files and 1024 clips per
session; no clip playback on the MessagePort fallback (no shared memory);
channels beyond two are dropped; no declick on seek or clip edges (M4);
no tempo ramps, time-stretching or metronome (ADR-0010 §7).

## M3 — DSP effects + presets

- Biquad filters (RBJ cookbook) → 3-band + parametric EQ; compressor, limiter, noise gate; delay (tempo-sync, feedback, filtering); chorus/flanger; reverb (Freeverb vs. FDN decision + `docs/dsp/reverb.md`); distortion/saturation with oversampling.
- `Effect` trait + parameter descriptor system; auto-generated control panel UI from descriptors.
- Preset system: serde JSON, versioned, factory presets ("Vocal Warmth", "Punchy Drums", "Lo-Fi", "Big Room Reverb").
- Effects rack UI: drag-to-reorder insert slots.

Delivered in four phases ([ADR-0011](adr/0011-effects.md) §8):

- [x] **3a — framework + EQ:** `Effect` trait, descriptors, generated `effect-catalog.json`; static effect pool and chains (pre-fader track inserts, master chain); layout v3 (effect and tempo tables, `CMD_EFFECT_PARAM`/`CMD_EFFECT_ENABLED`, ARCHITECTURE §10.8); effect memory arena; schema v4 (`Track.effects`, `Project.masterEffects`); `EffectSync`; rack with generated panels, drag/Move buttons/Alt+↑↓ reorder, bypass, undo; `eq3`, `parametric_eq`; [`docs/dsp/biquad.md`](dsp/biquad.md).
- [x] **3b — dynamics:** `compressor` (soft knee, peak/RMS detector, makeup, mix), `limiter` (1.5 ms lookahead brickwall, the first effect with arena memory), `gate` (hold, hysteresis, range); the `envelope` primitive; [`docs/dsp/dynamics.md`](dsp/dynamics.md).
- [x] **3c — time and modulation:** `delay` (tempo sync, glide, ping-pong, cut filters on the echoes), `chorus` (also the flanger), `reverb` (predelay, allpass diffuser, 8-line Householder FDN, damping); the `delay_line`, `lfo` and `fdn` primitives; [`docs/dsp/reverb.md`](dsp/reverb.md).
- [x] **3d — distortion + presets:** `distortion` (drive, Soft/Hard/Tube/Fold shapes, tone, output, mix) at 4× through two polyphase IIR half-band stages (the `oversample` primitive); preset format v1 validated in Rust and on the web; factory presets "Vocal Warmth", "Punchy Drums", "Lo-Fi" and "Big Room Reverb"; user presets in IndexedDB (save the chain or one slot, rename, delete); chain presets from the rack's Presets popover, slot presets from each panel, each one undo step; the engine static no longer stored in the wasm file (294 KB → 80 KB); [`docs/dsp/distortion.md`](dsp/distortion.md).

## R — Recording ([ADR-0012](adr/0012-audio-recording.md))

Pulled ahead of M3 3b–3d at the user's request (record a guitar through a Focusrite-class interface, on every browser and OS).

- [x] **R1 — record:** input device picker and permission (voice processing off, unplug handling), engine input path (Firefox rate bridge), input meter, layout v4 capture block and ring (ARCHITECTURE §10.9), `CMD_CAPTURE`/`CMD_TRACK_MONITOR`, recorder Worker writing float WAV takes to OPFS, schema v5 (`Track.input`, `Track.monitor`), arm/input/monitor in the track header, Record (R), Input drawer with the latency estimate and manual offset, takes as one undo step, dropout marking. Firefox and Safari checked by hand only.
- [x] **R2 — timing:** layout v5 click grid tables (ARCHITECTURE §10.10), `CMD_METRONOME`/`CMD_METRONOME_GAIN`, click on the tempo and meter grid after the master chain, one-bar count-in holding the playhead (`COUNTING_IN`), Click and Count-in toggles and click volume remembered per browser, loopback latency measurement and check per input device and rate, stored round trip replacing the estimate. The real loopback is checked by hand.
- [x] **R3a — loop and punch** ([ADR-0015](adr/0015-punch-loop-takes.md)): schema v7 (`Project.loop`, `loopEnabled`, `punchEnabled`, `Clip.lane`), layout v6 (loop words in the arrangement header, capture record `pass`; ARCHITECTURE §10.7, §10.9), sample-accurate engine wrap, loop strip above the ruler (draw, move, resize, snap, click toggles Loop), Loop (L) and Punch (P) toggles, "Loop selection", punch recording with a bar of pre-roll, auto-stop a bar after out and the clip cut to `[in, out]`, armed tracks silent inside the region while recording.
- [x] **R3b — loop recording and takes** ([ADR-0015](adr/0015-punch-loop-takes.md) §3–§4): the recorder Worker reports each loop pass (`TakeResult.passes`), loop recording with a clip per pass ("take n.p", compensated, cut to the region, a short last pass dropped) on the lowest free lane, expandable tracks with a row per take lane (covered parts dimmed), comping by dragging a range, click to bring a take to the top, dragging clips between lanes, "Move to new lane" and "Remove unused takes".

## E — Clip editing ([ADR-0013](adr/0013-clip-editing.md))

Pulled ahead of R2 at the user's request: recorded takes need to be moved, trimmed and split like in any DAW.

- [x] **E1 — basic editing:** move (also across audio tracks), trim either edge, split (S, or at the pointer from the menu), duplicate (Ctrl/Cmd+D), delete, multi-select (Shift/Ctrl-click), snap to the beat (G, Alt bypasses), Escape cancels a drag, a clip context menu (also on the Menu key and Shift+F10), clip mute (M) and rename, latest-clip-on-top playback through visible spans, schema v6 (`Clip.name`, `Clip.muted`), one undo step per gesture, editing locked while recording.
- [x] **E2 — finishing touches** ([ADR-0016](adr/0016-fades-crossfades-clip-gain.md)): fade handles, automatic crossfades, clip gain (engine side: layout v7, schema v8), copy/paste, marquee selection. The loop region moved to R3a.
  - [x] **E2a — fades, crossfades, gain:** schema v8, layout v7 (gain and fades in the clip record), equal-power curve in `oxidaw-dsp`, `playbackSpans` with automatic crossfades, fade and gain handles.
  - [x] **E2b — clipboard and marquee:** copy, cut, paste at the playhead and "Paste here", marquee selection.

## M4 — Timeline editing, undo/redo, recording

- ~~Move/trim/split/duplicate clips, snap to grid~~ Moved to phase E1 ([ADR-0013](adr/0013-clip-editing.md)). Fades are in E2; the loop region was done in R3a.
- ~~Undo/redo for clip edits~~ Done in E1: one undo step per gesture, on the history from the S phase ([ADR-0008](adr/0008-project-sessions-local-persistence.md)).
- ~~Recording: `getUserMedia` with echo cancellation/noise suppression/AGC explicitly disabled, input monitoring, latency compensation.~~ Moved ahead as phase R ([ADR-0012](adr/0012-audio-recording.md)), R1.
- ~~Round-trip latency calibration tool (adjustment #3 above).~~ Moved to phase R2.
- ~~Keyboard shortcuts for editing~~ E1 added S, M, G, Ctrl/Cmd+D and Delete, next to undo/redo, Space and R.

## M5 — Backend

- Axum + sqlx/PostgreSQL + S3-compatible storage, per [ADR-0006](adr/0006-backend-stack.md).
- Auth: local email/password → JWT (OIDC federation explicitly deferred, see ADR-0006).
- Projects CRUD, autosave/versioning, presigned-upload flow, presets CRUD.
- OpenAPI via `utoipa`, structured logging via `tracing`, COOP/COEP/CORP headers on the frontend-serving path.

Accounts are optional and the browser stays the working copy; an account project syncs with a revision check ([ADR-0017](adr/0017-accounts-and-sync.md)). Delivered in four phases (§8):

- [x] **5a — server and accounts:** config, migrations, hardening, problem details, `/meta`, register/login/refresh/logout/me with rotating refresh tokens, `reset-password`, OpenAPI, serving `web/dist`, the web API client and account UI.
- [x] **5b — projects:** projects and versions, revision checks, the sync loop and conflict dialog, hub integration.
- [x] **5c — audio:** presigned upload and download, format sniffing, quota, cleanup, asset sync.
- [x] **5d — presets and deploy:** presets in the account; compose, Dockerfile and Helm wired to the real config.

## M6 — Offline export + parity test

Designed in [ADR-0018](adr/0018-offline-export-and-parity.md):

- [x] **6a — native render:** `CMD_SETTLE`; the tempo, span and effect-layout ports with shared vectors; `oxidaw_render::render`, WAV and FLAC writers and the CLI; the parity fixture and its native hash.
- [x] **6b — browser export:** the render Worker, the Export dialog and the parity e2e.
- [x] **6c — server export:** jobs, worker, endpoints, sweep and UI. `render_jobs` with the revision each job pins, the worker loop (`FOR UPDATE SKIP LOCKED`, heartbeat, reclaim after 10 minutes, 3 attempts, and a claim-attempt fence so a worker that lost its job finishes nothing), the retention sweep, the five endpoints with named presigned downloads, `/meta` saying whether the server can render, the Export dialog's server half, and the compose/Helm settings.

The original scope:

- `oxidaw-render` native CLI/library producing WAV/FLAC.
- Port `playbackSpans` (visible spans plus automatic crossfades, [ADR-0016](adr/0016-fades-crossfades-clip-gain.md) §3) to Rust, tested against the TypeScript version on shared fixtures, so the render publishes the same clip records as the browser.
- Export job flow: submit → Postgres-backed job queue → worker runs `oxidaw-render` → upload to object storage → status/download (sequence diagram in `docs/ARCHITECTURE.md` §9).
- **Parity test:** same project rendered via the browser (WASM) and via `oxidaw-render` (native) must produce bit-identical (or documented-tolerance) PCM output — this is the payoff of ADR-0001's "one engine, two targets" principle and ADR-0005's shared-decoder decision; if it fails, that's a signal something in those ADRs' assumptions broke, not something to patch around silently.

## M7 — MIDI, synth, drum machine, piano roll, automation

- Web MIDI API input.
- Subtractive synth: band-limited oscillators (PolyBLEP), ADSR, filter.
- Sample-based drum machine.
- Piano roll editor, automation lanes.

Delivered in slices, one ADR each, so the note data lands before the things that play it ([ADR-0019](adr/0019-midi-notes-and-a-piano-roll.md) covers 7a):

- [x] **7a — notes, voice and piano roll:** schema 9 with notes on a clip ✅ (7a.1), the engine's note table and deterministic voice pool, the render's table and the parity fixture ✅ (7a.2: layout v8, `oxidaw_dsp::synth`, instrument tracks play notes in both hosts), and the piano roll with live auditioning (7a.3: `CMD_NOTE_ON`/`CMD_NOTE_OFF`, a note clip is made by double-clicking an instrument lane). Instrument tracks make a sound and a note can be written in the UI, and note clips can be moved, trimmed, split, duplicated, copied and pasted on the timeline, carrying or cropping their notes.
- [ ] **7b — the synth:** the subtractive voice's topology, its parameters as published, and the instrument panel.
- [ ] **7c — the drum machine:** the step sequencer, and a decision on samples versus synthesis that is still open.
- [ ] **7d — Web MIDI input:** a controller playing the voices, and note recording if it earns its place.
- [ ] **7e — automation:** parameter lanes and curves, which ADR-0011 deferred to here.

## M8 (stretch) — Real-time collaboration via CRDT

- Own ADR before implementation, specifically addressing collaborative undo (flagged as unsolved in [ADR-0007](adr/0007-project-model-undo-crdt-readiness.md)) — not assumed to be "just add `yrs`."
