# ADR-0003: Frontend framework — Svelte 5 + TypeScript + Vite

## Status
Accepted

## Context

The UI has a studio-style layout (transport bar, track list, timeline, mixer, effects rack, browser panel) with a meaningful number of elements that update at high frequency and in a fine-grained way: meters (per-channel, per-block), the playhead cursor, knob/fader positions during drag, live parameter values while automation plays. It also has a large surface of "normal" UI: forms, lists, panels, drag-and-drop, keyboard shortcuts — where developer ergonomics and component reuse matter more than raw update speed.

Three options were asked for by name in the brief: vanilla TypeScript + Web Components, Svelte 5, SolidJS.

## Options Considered

**A. Vanilla TypeScript + Web Components.**
Zero framework dependency, smallest possible bundle floor, full control. Rejected as the primary approach: hand-rolled reactivity (manually wiring updates for every derived value, every list) is a poor fit for a UI this size with this much interdependent state (mixer routing affects the timeline, track state affects the mixer, undo/redo affects everything). It would mean re-inventing a chunk of what Svelte/Solid give for free, badly, on a solo/small-team project — the DX cost isn't justified by the marginal bundle-size win. Individual complex widgets (e.g. a custom knob) can still be plain Web Components where it helps encapsulation, without adopting it as the whole app's model.

**B. SolidJS.**
Fine-grained signal-based reactivity with no virtual DOM and no component re-render — updates are surgical DOM writes. Current benchmarks (checked 2026) still give Solid a narrow raw-performance edge over Svelte 5 in synthetic update-heavy tests, and JSX will be familiar to anyone coming from React. Runner-up.

**C. Svelte 5 + TypeScript + Vite.**
Chosen — matches the user's stated default.

## Decision

Svelte 5, using runes (`$state`, `$derived`, `$effect`) rather than Svelte 4's implicit reactivity, with TypeScript throughout and Vite as the dev server/bundler.

**Why Svelte 5 over Solid, given Solid's narrow raw-benchmark edge:**
- Svelte 5's runes moved its reactivity model to the same signals-under-the-hood family as Solid — the "Svelte is slow because virtual DOM" framing from the Svelte 3/4 era no longer applies. The remaining gap is small and shows up mainly in synthetic micro-benchmarks, not in an app like this where the actual hot path (meters, playhead) is deliberately taken *out* of framework reactivity entirely (see below).
- Smaller runtime for our use case (~2–3KB min+gz client-side-only, vs. Solid's runtime being somewhat larger), which matters for first-load bundle size in a project that's already shipping a WASM binary.
- Stronger built-in ergonomics for the parts of this app that are *not* the audio-rate hot path: transitions/animations for panel show/hide, scoped component CSS (useful for a dense, many-widget studio UI), a larger existing component/tooling ecosystem, and — since the user is learning Rust concurrently — a gentler, more template-like authoring model than JSX for the UI half of the stack.

**Critical design rule this ADR establishes:** meters, the playhead, and any value updating faster than ~20–30Hz **do not go through Svelte's reactivity system at all**, regardless of which framework had been chosen. They are read directly from the `SharedArrayBuffer` telemetry ring (ADR-0002) inside a `requestAnimationFrame` loop and written straight to a `<canvas>` (ADR-0004) or to a raw DOM element via direct property/style mutation, bypassing component re-render/diffing entirely. This is the standard pattern for high-frequency web audio/video UIs regardless of framework choice, and it's *why* the Svelte-vs-Solid raw-benchmark gap is not actually decision-relevant here — neither framework's reactivity system is in the critical path for the values that update fastest.

## Consequences

**Positive:** faster UI development velocity for the large "normal" surface of the app (forms, panels, lists, routing between mixer/effects-rack/editor views), smaller bundle, good TypeScript support, scoped CSS suits a dense multi-panel layout.

**Negative / costs:**
- Foregoes Solid's narrow raw-reactivity edge — accepted because the hot-path values bypass both frameworks' reactivity anyway (see design rule above).
- Svelte 5 runes are a relatively recent API (stabilized 2024); some community libraries/examples still target Svelte 4 patterns — mitigated by keeping the runes-only style consistent from the start rather than mixing legacy reactive-statement (`$:`) syntax.
- Team (currently solo) must learn Svelte's compiler-driven mental model alongside Rust — acceptable since the user already leaned toward this stack.

## Links
Related: [ADR-0002](0002-main-thread-audio-thread-communication.md) (the data source meters/playhead bypass Svelte for), [ADR-0004](0004-timeline-waveform-meter-rendering.md) (where that bypass renders to).
