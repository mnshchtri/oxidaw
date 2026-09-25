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
  // plus the block counter at that moment, then on every rAF tick (`tick()`
  // below) check whether `telemetry.blockCounter` has moved past that
  // captured value — once it has, at least one full `process()` block has
  // run since publish, and since the command ring is drained at the start
  // of every block, the command is guaranteed applied by then.
  //
  // MEASURED AS block_counter advancing, NOT (an earlier version of this
  // code did this) by watching `appliedCommandCount` for a nonzero read.
  // `applied_command_count` is a per-block figure that resets to 0 on the
  // very next block with nothing newly applied (docs/dsp/wasm-abi.md) — a
  // ~2.7ms-wide window at 128 frames/48kHz — while this store's own
  // telemetry read is throttled to `tick()`'s rAF cadence (~16.67ms).
  // Watching for that field to be nonzero is watching for a read to land
  // inside a window usually much narrower than the gap between reads: most
  // of the time it never gets caught and the probe just sits pending
  // forever. `block_counter` doesn't have that problem — it's
  // `wrapping_add`-monotonic and never resets, so this is a very slight
  // over-estimate of true apply latency (up to one block's worth, ~2.7ms)
  // rather than an exact catch, which is a worthwhile trade for a
  // measurement that reliably resolves instead of one that usually
  // doesn't. This measures "UI write -> engine has applied it", an upper
  // bound on (and close proxy for) "UI write -> audible change", since the
  // same block that applies the command is the block whose smoothed
  // frequency/gain first differs from the previous target.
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
      if (
        this.pendingLatencyProbe &&
        this.telemetry.blockCounter !== this.pendingLatencyProbe.blockCounterBefore
      ) {
        this.lastLatencyMs = performance.now() - this.pendingLatencyProbe.publishedAt;
        this.pendingLatencyProbe = null;
      }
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
    const publishedAt = performance.now();
    this.pendingLatencyProbe = { publishedAt, blockCounterBefore: this.telemetry.blockCounter };
    // The probe itself is a real, audible command (a 1Hz nudge), not a
    // no-op — CMD_NOOP would round-trip through the ring without touching
    // `applied_command_count`'s consumer-visible effects the same way, and
    // more importantly wouldn't exercise the actual UI-facing path being
    // measured.
    this.transport.setFrequency(0, this.frequencyHz + 1);
    this.frequencyHz += 1;
  }

  /** Tears down the rAF poll loop and the underlying transport/AudioContext. Call from the mounting component's `$effect` cleanup. */
  async dispose(): Promise<void> {
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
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
