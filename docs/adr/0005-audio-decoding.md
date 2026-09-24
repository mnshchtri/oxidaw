# ADR-0005: Audio decoding — `symphonia` (Rust) everywhere, not the browser's `decodeAudioData`

## Status
Accepted

## Context

Imported audio files (WAV, MP3, FLAC, OGG/Vorbis, AAC, ALAC...) need to become PCM sample buffers, both in the browser (import flow, waveform peak generation) and on the server (`oxidaw-render`, for offline export and any server-side processing of uploaded audio). The browser's built-in `AudioContext.decodeAudioData()` is convenient and often hardware/OS-accelerated, but:

- **It's browser-implementation-defined.** Different browsers (and different versions of the same browser) can produce measurably different PCM samples decoding the *same* MP3/AAC file, because each ships its own decoder (often the OS's system codec). This directly conflicts with the workspace's "browser and native render must be bit-identical or within a documented tolerance" requirement — if the authoritative decode step itself varies by browser, that requirement can't be satisfied regardless of how carefully the rest of the engine is written.
- **There's no server-side equivalent.** `oxidaw-render`/`oxidaw-server` run natively with no browser present, so they need a real decoder regardless. If the browser path uses `decodeAudioData` and the server uses something else, that's two decoders to keep in sync — worse than the "different browsers disagree" problem, not better.
- Format support varies by browser/OS (e.g. FLAC support arrived late in some browsers; AAC support depends on OS codec licensing on some platforms).

## Options Considered

**A. `AudioContext.decodeAudioData()` in the browser, a native decoding crate on the server.**
Rejected: two independent decode implementations that can disagree with each other and with themselves across browser versions — unacceptable given the parity requirement.

**B. `symphonia` (pure Rust, MIT/Apache-2.0, no `unsafe`, actively maintained) compiled into both `oxidaw-wasm` (browser) and used natively in `oxidaw-render`/`oxidaw-server`.**
Chosen. Same decoder, same code, same output, on both targets — by construction, not by coincidence.

## Decision

- `symphonia` is the single decode path for every target. `oxidaw-project` (or a shared decode module used by both `oxidaw-wasm` and `oxidaw-render`) wraps it behind a small internal API: `decode(bytes: &[u8]) -> PcmBuffer`.
- **Format scope for v1:** WAV, FLAC, OGG/Vorbis, MP3 are the core supported import formats (all unencumbered and well-supported by `symphonia`). AAC/ALAC decode support exists in `symphonia` but is deprioritized/flagged: AAC in particular carries patent-licensing considerations in some jurisdictions for encoders that don't apply the same way to a pure decoder, but this is a legal question worth a deliberate answer before shipping AAC import as a headline feature, not an engineering one — tracked as a follow-up, not blocking M0–M6.
- `decodeAudioData` is **not used** as the authoritative decode path anywhere. It may be considered later purely as an optional fast-preview optimization (e.g., instant waveform sketch while the authoritative `symphonia` decode runs in the background), explicitly documented as non-authoritative if ever added — out of scope for now.
- **Threading:** decoding is not part of the audio thread's `process()` — it's a variable-latency, potentially-allocating operation, which the real-time-safety rule forbids on the audio thread. Decoding runs in a plain Web Worker (browser) using the `wasm-bindgen`-permitted, non-realtime build of the relevant crate (per ADR-0001's scoping note), or natively in a Tokio blocking task (server). The decoded PCM is written once into shared, immutable sample storage that the audio thread subsequently only *reads* from — safe without locks because it's write-once-then-read-only per clip.
- Peak/waveform data (ADR-0004) is generated from this same decoded PCM, in Rust, right after decode — one decode pass feeds both playback-ready samples and multi-resolution peak files.

## Consequences

**Positive:** browser playback, waveform display, and server export/parity all agree exactly because they share one decoder implementation — this is what makes the "bit-identical between WASM and native" parity test (M6) achievable at all. One codebase to maintain, test, and fix bugs in, instead of two.

**Negative / costs:**
- Larger WASM payload than relying on the browser's built-in decoder (symphonia + codecs adds real weight to the non-realtime WASM bundle) — mitigated by code-splitting: this bundle loads lazily on first import, not as part of the initial app/AudioWorklet bootstrap.
- We inherit `symphonia`'s bug surface and format-support gaps instead of the browser vendor's — acceptable given it's actively maintained and the alternative (per-browser divergence) is worse for this project's specific parity requirement.
- Decode is measurably slower than a native OS codec in some cases (pure Rust vs. hardware-accelerated system decoders) — acceptable for an import-time, one-shot operation; not a concern for real-time playback since decode happens ahead of time, not per-block.

## Links
Related: [ADR-0001](0001-audio-runtime-wasm-audioworklet.md) (non-realtime wasm-bindgen surface this runs on), [ADR-0004](0004-timeline-waveform-meter-rendering.md) (consumes this decode's peak-data output), M6 parity test in [ARCHITECTURE.md](../ARCHITECTURE.md).
