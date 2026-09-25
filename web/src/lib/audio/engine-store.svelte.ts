// engine-store.svelte.ts — shared reactive engine state (Svelte 5 runes as
// class fields, a `.svelte.ts`-only feature: https://svelte.dev/docs/svelte/$state
// under "Classes"). A single module-level instance (`engineStore`, exported
// at the bottom) is the one engine-lifecycle object for the whole app, so
// TopToolbar's transport buttons, the docked AudioPanel, and MixerPanel's
// live channel strip can all read/drive the same real `TransportChannel`
// without prop-drilling it through DawShell.
//
// This is a straight extraction of what used to be local `$state` inside
// AudioPanel.svelte (M1's original, self-contained debug panel) — same
// fields, same startup/telemetry-polling logic, just hoisted so more than
// one component can see it. See docs/MILESTONES.md's M1 section for the
// scope this covers (single test-tone voice, play/stop, frequency/gain).

import { dbToLinear } from './layout';
import { loadEngine } from './engine-loader';
import { SILENT_TELEMETRY, type TransportChannel, type TransportKind } from './transport';
import type { TelemetrySnapshot } from './telemetry';

export type EngineState = 'idle' | 'loading' | 'ready' | 'error';

/** Give up on a latency probe that hasn't resolved by now (engine stalled/suspended) rather than polling forever. */
const LATENCY_PROBE_TIMEOUT_MS = 1000;

class EngineStore {
  engineState = $state<EngineState>('idle');
  errorMessage = $state<string | null>(null);
  transport = $state<TransportChannel | null>(null);
  audioContextState = $state<AudioContextState | null>(null);

  frequencyHz = $state(440);
  gainDb = $state(-12);
  playing = $state(false);

  telemetry = $state<TelemetrySnapshot>(SILENT_TELEMETRY);

  // --- Latency instrumentation -----------------------------------------
  //
  // Measures the round trip from "UI publishes a command" to "the engine
  // has definitely applied it": timestamp at publish (`performance.now()`)
  // plus the block counter at that moment, then poll telemetry until a
  // later block shows the command applied.
  //
  // POLLED ON A MessageChannel LOOP, NOT on rAF (an earlier version of
  // this code checked from `tick()`). rAF quantized every reading to the
  // display's frame interval (~16.67ms at 60Hz) — coarser than the
  // SAB-path latency being measured — and stops entirely in a hidden or
  // occluded tab, so a probe could sit pending until the tab was next
  // shown and then report that wait as "latency". A self-re-posting
  // MessageChannel message runs as a macrotask with no 4ms nested-timer
  // clamp and isn't subject to background-timer throttling, so it samples
  // well under a block's duration (128 frames @ 48kHz ≈ 2.7ms). It only
  // runs while a probe is pending and gives up after
  // LATENCY_PROBE_TIMEOUT_MS, so it's not a standing busy loop.
  //
  // RESOLVES ON the first block after publish that reports
  // `appliedCommandCount > 0` — at this sampling rate every block's
  // telemetry is observed, so the per-block (resets-to-0) nature of that
  // field is no longer a problem. Falls back to "block counter advanced by
  // >= 2" if that block was somehow missed (e.g. the MessagePort path,
  // whose telemetry relay is throttled to ~20-30ms and skips blocks): a
  // block already mid-`process()` at publish time drained the ring before
  // the command landed, so +1 alone could under-report; +2 guarantees a
  // whole block started after publish, at the cost of over-reporting by up
  // to one block. This measures "UI write -> engine has applied it", an
  // upper bound on (and close proxy for) "UI write -> audible change",
  // since the block that applies the command is the block whose smoothed
  // frequency/gain first differs from the previous target. It does NOT
  // include output latency (AudioContext.baseLatency/outputLatency, i.e.
  // device buffering after the worklet) — those are reported separately.
  //
  // Running this across Chrome/Firefox/Safari (manual, not automated —
  // there is no cross-browser CI runner for this repo yet):
  //   1. Serve the production build (`npm run preview`) so COOP/COEP headers
  //      are present, open it in each browser.
  //   2. Click "Start Audio", note which transport kind the status line
  //      reports (Safari as of 2026 still ships SharedArrayBuffer behind
  //      COOP/COEP same as Chrome/Firefox, but verify — if it reports
  //      "message-port" there, that browser fell back).
  //   3. Click "Measure latency" a handful of times (it re-arms itself
  //      after each measurement) and record the reported values — do not
  //      average across browsers into one number, they are different
  //      engines/schedulers and should be reported per-browser.
  //   4. Note the transport kind alongside each browser's numbers — the SAB
  //      and MessagePort paths have structurally different latency
  //      profiles (direct memory write vs. postMessage + microtask
  //      coalescing) and that difference is itself a useful thing to
  //      report, not noise to average away.
  lastLatencyMs = $state<number | null>(null);
  private pendingLatencyProbe: { publishedAt: number; blockCounterBefore: number } | null = null;
  private latencyPollChannel: MessageChannel | null = null;

  private rafHandle: number | null = null;

  /** `null` until `start()` succeeds — convenience derived-ish getter for display (e.g. the isolation/fallback banner). */
  get transportKind(): TransportKind | null {
    return this.transport?.kind ?? null;
  }

  /**
   * Runs ADR-0001's startup sequence via `loadEngine()`. Must be called
   * from inside a user-gesture handler (browser autoplay policy) — this
   * function is `async`, but `loadEngine()` itself does the
   * synchronous-part-before-first-`await` dance internally, so calling it
   * directly from an `onclick` still satisfies that requirement.
   */
  async start(): Promise<void> {
    if (this.engineState === 'loading' || this.engineState === 'ready') return;
    this.engineState = 'loading';
    this.errorMessage = null;
    try {
      const result = await loadEngine();
      this.transport = result.transport;
      this.audioContextState = result.audioContext.state;
      result.audioContext.addEventListener('statechange', () => {
        this.audioContextState = result.audioContext.state;
      });
      this.engineState = 'ready';
      this.rafHandle = requestAnimationFrame(this.tick);
    } catch (error) {
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.engineState = 'error';
    }
  }

  // Arrow function (not a method) so `requestAnimationFrame(this.tick)`
  // doesn't need a `.bind(this)` — `this` is captured lexically at
  // construction instead of depending on call-site.
  private tick = (): void => {
    if (this.transport) {
      this.telemetry = this.transport.getTelemetry();
    }
    this.rafHandle = requestAnimationFrame(this.tick);
  };

  setFrequency(hz: number): void {
    this.frequencyHz = hz;
    this.transport?.setFrequency(0, hz);
  }

  setGain(db: number): void {
    this.gainDb = db;
    this.transport?.setGain(0, dbToLinear(db));
  }

  play(): void {
    if (!this.transport) return;
    this.transport.play();
    this.transport.setGain(0, dbToLinear(this.gainDb));
    this.playing = true;
  }

  stop(): void {
    if (!this.transport) return;
    this.transport.stop();
    this.transport.setGain(0, dbToLinear(-Infinity));
    this.playing = false;
  }

  /** Convenience for a single toolbar Play/Pause button — no-op until the engine is ready. */
  togglePlay(): void {
    if (this.engineState !== 'ready') return;
    if (this.playing) {
      this.stop();
    } else {
      this.play();
    }
  }

  measureLatency(): void {
    if (!this.transport) return;
    // Read the block counter fresh, NOT from `this.telemetry` — that's the
    // rAF-cached snapshot, up to a frame (~16.67ms, several blocks) stale,
    // which would make `blocksSince >= 2` true on the very first poll.
    const blockCounterBefore = this.transport.getTelemetry().blockCounter;
    const publishedAt = performance.now();
    this.pendingLatencyProbe = { publishedAt, blockCounterBefore };
    // The probe itself is a real, audible command (a 1Hz nudge), not a
    // no-op — CMD_NOOP would round-trip through the ring without touching
    // `applied_command_count`'s consumer-visible effects the same way, and
    // more importantly wouldn't exercise the actual UI-facing path being
    // measured.
    this.transport.setFrequency(0, this.frequencyHz + 1);
    this.frequencyHz += 1;
    this.pollLatencyProbe();
  }

  // Arrow function for the same reason as `tick`: it's handed to
  // `port1.onmessage` as a bare callback.
  private pollLatencyProbe = (): void => {
    const probe = this.pendingLatencyProbe;
    if (!probe || !this.transport) return;
    const now = performance.now();
    const t = this.transport.getTelemetry();
    // `>>> 0` (unsigned right shift by 0) coerces to uint32, so the
    // subtraction wraps the same way the engine's `wrapping_add` counter
    // does instead of going negative at the 2^32 rollover.
    const blocksSince = (t.blockCounter - probe.blockCounterBefore) >>> 0;
    if ((blocksSince >= 1 && t.appliedCommandCount > 0) || blocksSince >= 2) {
      this.lastLatencyMs = now - probe.publishedAt;
      this.pendingLatencyProbe = null;
      return;
    }
    if (now - probe.publishedAt > LATENCY_PROBE_TIMEOUT_MS) {
      this.pendingLatencyProbe = null;
      return;
    }
    this.latencyPollChannel ??= new MessageChannel();
    this.latencyPollChannel.port1.onmessage = this.pollLatencyProbe;
    this.latencyPollChannel.port2.postMessage(null);
  };

  /** Tears down the rAF poll loop and the underlying transport/AudioContext. Call from the mounting component's `$effect` cleanup. */
  async dispose(): Promise<void> {
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    this.pendingLatencyProbe = null;
    this.latencyPollChannel?.port1.close();
    this.latencyPollChannel = null;
    const transport = this.transport;
    this.transport = null;
    this.engineState = 'idle';
    this.playing = false;
    await transport?.close();
  }
}

// One instance for the whole app (module-singleton, not per-component) —
// this is the Svelte 5 pattern for shared reactive state outside a
// component: https://svelte.dev/docs/svelte/state-management#Avoid-passing-state-into-functions
export const engineStore = new EngineStore();
