# ADR-0004: Timeline/waveform/meter rendering — DOM for panels, Canvas 2D (OffscreenCanvas) for the audio-visual surfaces

## Status
Accepted

## Context

Three rendering surfaces have very different needs:
- **Panels and controls** (transport bar, track headers, mixer channel-strip chrome, effects rack forms, browser/library panel): mostly static layout, text, standard interactive controls, benefits from accessibility (ARIA, keyboard focus, screen readers) and CSS.
- **Timeline** (zoomable/scrollable clip grid, waveforms, later the piano roll and automation lanes): a custom 2D drawing surface with potentially thousands of waveform sample points and grid lines redrawn on scroll/zoom, but no 3D, no per-element shading, no huge particle counts.
- **Meters** (peak/RMS bars, updated at block rate, ADR-0002's telemetry ring): tiny, extremely frequent redraws.

## Options Considered

**A. DOM for everything, including waveforms (e.g. SVG paths or many absolutely-positioned divs).**
Rejected for waveforms/meters: redrawing/repositioning hundreds–thousands of DOM nodes at 60fps (or per audio block for meters) causes layout/style recalculation costs and fights the browser's rendering pipeline. DOM is kept for panels/controls, where it's the right tool (accessibility, text layout, CSS).

**B. WebGL or WebGPU for the timeline/waveforms/meters.**
Rejected for now: a DAW timeline is 2D line/rect drawing at a scale (tens of thousands of points, not millions of independently shaded objects) that Canvas 2D handles comfortably. WebGL adds a shader pipeline, context-loss handling, and a steeper maintenance surface; WebGPU is more capable still but had materially less mature cross-browser support as of early 2026 (Safari's rollout trailed Chrome/Firefox), which conflicts with the browser-compatibility goal. Revisit only if profiling at M4 shows Canvas 2D genuinely can't keep up at realistic zoom levels/track counts — this ADR does not rule it out permanently, it just isn't justified by the requirements as scoped.

**C. Canvas 2D for timeline/waveforms/piano-roll/meters, DOM for everything else, with `OffscreenCanvas` + a dedicated Worker for the pieces that benefit from it.**
Chosen — matches the user's stated default.

## Decision

- **DOM** (rendered by Svelte components, ADR-0003) for: transport bar, track list rows' non-waveform chrome, mixer channel-strip layout, effects rack panel/forms, browser panel, all standard form controls.
- **Canvas 2D** for: the timeline's waveform + grid drawing, the (future) piano roll grid, and meter bars.
  - Waveforms are drawn from **precomputed multi-resolution peak data** generated in Rust at import time (min/max or RMS per pixel-column at several zoom levels), never from raw per-sample data at draw time — this keeps redraw cost proportional to visible width in pixels, not to clip length in samples.
  - Meters read directly from the ADR-0002 telemetry ring in a `requestAnimationFrame` loop and draw straight to canvas, bypassing Svelte reactivity entirely (per ADR-0003's design rule).
- **`OffscreenCanvas`** with `transferControlToOffscreen()`, rendering from a dedicated Worker, is used for the timeline/waveform canvas so that scroll/zoom redraw work doesn't compete with the main thread's Svelte DOM updates or get delayed by main-thread GC pauses. Meters, being small and cheap to draw, can stay on the main thread's `requestAnimationFrame` initially — move them to the same offscreen worker later only if profiling shows main-thread contention.
- **Graceful degradation:** `OffscreenCanvas`/`transferControlToOffscreen` support is checked at startup; where unavailable, the same drawing code runs on the main-thread canvas context instead (same drawing functions, different call site — not a different rendering implementation to maintain).

## Consequences

**Positive:** DOM keeps accessibility and CSS working for the majority of the UI "for free"; Canvas 2D is simple, well-supported, and sufficient for 2D waveform/grid drawing at the required scale; OffscreenCanvas isolates redraw cost from the main thread where it matters most (timeline scroll/zoom feel).

**Negative / costs:**
- Canvas content is not natively accessible — the timeline needs a parallel, hidden accessible representation (or ARIA live region summarizing playhead/selection state) for keyboard/screen-reader users; scoped as a specific task in M4, not solved by this ADR alone.
- Peak-data generation must run in Rust ahead of first paint (or progressively) — ties into `oxidaw-dsp`/`oxidaw-wasm`'s import pipeline (ADR-0005) and needs a "waveform not ready yet" placeholder state in the UI.
- Two rendering paradigms (DOM + Canvas) to keep visually consistent (theme, dark mode, hi-DPI scaling) — mitigated by sharing color/spacing tokens between CSS custom properties and the canvas drawing code.

## Links
Related: [ADR-0002](0002-main-thread-audio-thread-communication.md) (meter data source), [ADR-0003](0003-frontend-framework.md) (DOM half of the split), [ADR-0005](0005-audio-decoding.md) (peak-data generation).
