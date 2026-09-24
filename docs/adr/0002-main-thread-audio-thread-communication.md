# ADR-0002: Main↔audio thread communication — SharedArrayBuffer ring buffers, MessagePort fallback

## Status
Accepted

## Context

Three kinds of data cross the main-thread/audio-thread boundary continuously while playing:

1. **Commands** (UI → engine): parameter changes (gain, pan, filter cutoff...), transport control (play/stop/seek), adding/removing an effect. These should apply with sample accuracy at a scheduled point, not "whenever the JS event loop gets around to it."
2. **Meters** (engine → UI): peak/RMS levels per channel, updated every audio block (~2.7–10ms), read by the UI at display refresh rate (~16.7ms).
3. **Playhead position** (engine → UI): current sample/time position, needed at display refresh rate for the timeline cursor.

`AudioWorkletNode.port` (`MessagePort`) is the API-sanctioned channel, but every `postMessage` does a structured clone, is delivered asynchronously on the *next* microtask/macrotask turn (not synchronized to block boundaries), and worklet-side message handling competes with `process()` on the same thread's event queue — a burst of incoming messages can, in principle, delay a `process()` call. It's also unsuitable for "read the current value at any time without waiting for a message," which is what meters/playhead want.

`SharedArrayBuffer` + `Atomics` gives true shared memory: the audio thread writes, the UI thread reads (or vice versa) without a serialization round-trip, and a lock-free SPSC (single-producer/single-consumer) ring buffer can move discrete command messages sample-accurately (write happens before the block that should apply it; the engine drains the queue at the top of each `process()` call and applies commands at the correct offset within the block).

The catch: `SharedArrayBuffer` is only exposed to a page that is **cross-origin isolated**, i.e. serving `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`) on the top-level document. This has been Chrome/Firefox/Edge stable-supported since 2020–2021, and Safari has supported it behind the same headers since Safari 15.2. The practical friction is deployment-side: COEP `require-corp` blocks any cross-origin subresource (images, fonts, third-party embeds) that doesn't itself send `Cross-Origin-Resource-Policy`, and COOP breaks `window.opener`-based cross-origin popup flows (e.g. some OAuth popup patterns). Both are fully within our control for a self-hosted app, but matter if Oxidaw is ever embedded in a third-party page via iframe, or if an OIDC provider's login flow relies on a popup that isn't COOP-aware.

## Options Considered

**A. `MessagePort` for everything.**
Simplest, zero deployment requirements, works unconditionally. Rejected as the primary transport: not sample-accurate for commands (arrives "sometime soon," not "before sample N"), and meters/playhead would need a message per update at up to ~370Hz (every block) which is both wasteful and still not truly "read anytime."

**B. `SharedArrayBuffer` + lock-free ring buffers for everything, no fallback.**
Best performance and accuracy, but makes the whole app non-functional (silent failure or hard error) on any deployment that can't set COOP/COEP (e.g. embedded contexts, some restrictive corporate proxies that strip headers, misconfigured CDNs). Rejected as too brittle for a v1 product, though it's the right *default*.

**C. `SharedArrayBuffer` ring buffers as the primary transport, with a `MessagePort`-based degraded-mode fallback when `self.crossOriginIsolated` is false.**
Chosen.

## Decision

- Two fixed-capacity **lock-free SPSC ring buffers** over `SharedArrayBuffer`, one per direction:
  - **Command ring** (UI → engine): fixed-size POD command structs (`{ tag: u32, target_id: u32, f32_arg: f32, sample_offset: u32 }`-shaped, no strings — parameters are addressed by a numeric ID resolved from a registry built at graph-construction time, not by name, to keep the struct fixed-size and the audio thread allocation-free). Producer (UI) writes and advances a write index with `Atomics.store`; consumer (engine) reads and advances a read index at the top of every `process()` call, applying each command at its `sample_offset` within the block for sample accuracy.
  - **Telemetry ring** (engine → UI): peak/RMS per channel per block, plus current playhead sample position, written once per block by the engine. The UI reads the *latest* written slot on every `requestAnimationFrame` tick (latest-value-wins, not a queue — the UI never needs stale meter history, only whatever is current).
- **Backpressure policy:** the command ring is sized generously (documented capacity in `docs/ARCHITECTURE.md`) for realistic UI interaction rates (knob drags, not a firehose). If the UI-side producer finds the ring full, it does **not** block or busy-spin — it drops the write and increments a debug-only overflow counter surfaced via `console.warn` in dev builds only, since a full command ring under normal use indicates a bug (e.g. the engine has stalled), not a case to silently paper over. The audio thread, as consumer, never blocks on an empty ring — it just applies zero commands that block.
- The UI thread polls the telemetry ring via `requestAnimationFrame`, not `Atomics.wait` (which would block the calling thread — fine on a dedicated worker, wrong on the main UI thread).
- **Feature detection & fallback:** on startup, check `self.crossOriginIsolated`. If `true`, use the `SharedArrayBuffer` path. If `false`, fall back to a `MessagePort`-based command queue (batched, best-effort) and throttled meter/playhead updates (~20–30ms cadence via `postMessage`, not per-block). The fallback is a documented degraded mode — the UI surfaces a small non-blocking notice ("running without cross-origin isolation: reduced automation precision") rather than failing silently or refusing to run. `oxidaw-server` (ADR-0006) sets COOP/COEP by default so the primary deployment path always gets the fast transport; the fallback exists for embedding/edge-case scenarios.

## Consequences

**Positive:** sample-accurate command application, zero-copy meter/playhead reads, no GC pressure from message objects, works within the real-time-safety constraints on the audio thread (no allocation, no blocking).

**Negative / costs:**
- Two code paths (SAB + MessagePort fallback) to build, test, and keep behaviorally consistent — mitigated by hiding both behind a single `TransportChannel` interface on the TS side so engine-facing code doesn't care which is active.
- The server (and any reverse proxy / CDN in front of it) must correctly set and forward COOP/COEP headers — a deploy-time footgun if misconfigured (documented in `deploy/` and covered by an E2E smoke-test assertion in CI that checks `crossOriginIsolated === true` in headless Chrome).
- Ring buffer memory layout is a hand-maintained contract between Rust and TypeScript (same caveat as ADR-0001) — mitigated the same way, with a shared layout doc and size/offset assertions in tests on both sides.

## Links
Related: [ADR-0001](0001-audio-runtime-wasm-audioworklet.md) (the WASM memory this lives in), [ADR-0006](0006-backend-stack.md) (server sets the COOP/COEP headers).
