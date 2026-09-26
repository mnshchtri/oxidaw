// engine-store.svelte.ts — shared reactive engine state (Svelte 5 runes as
// class fields, a `.svelte.ts`-only feature: https://svelte.dev/docs/svelte/$state
// under "Classes"). A single module-level instance (`engineStore`, exported
// at the bottom) is the one engine-lifecycle object for the whole app, so
// the session toolbar and the engine diagnostics panel drive/read the same
// real `TransportChannel` without prop-drilling it.
//
// Two users today: the session transport (`playSession`/`pauseSession`,
// `seek`) and the M1 diagnostics panel (`play`/`stop`, frequency/gain of
// the single test-tone voice, and latency measurement). See
// docs/MILESTONES.md.

import { dbToLinear } from './layout';
import { loadEngine, type LoadEngineOptions } from './engine-loader';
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
  /** The AudioContext's rate, needed to turn `telemetry.playheadFrames` into time. `null` until started. */
  sampleRate = $state<number | null>(null);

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
  private options: LoadEngineOptions = {};
  private readonly tickListeners = new Set<(transport: TransportChannel) => void>();

  /** `null` until `start()` succeeds — convenience derived-ish getter for display (e.g. the isolation/fallback banner). */
  get transportKind(): TransportKind | null {
    return this.transport?.kind ?? null;
  }

  /**
   * Sets the memory and sample rate the next `start()` uses — an open
   * session's, so its uploaded clip audio is in the engine's memory and
   * clip frames match the AudioContext rate. A running engine with
   * different options is stopped; the next Play starts the right one.
   */
  configure(options: LoadEngineOptions): void {
    if (options.memory === this.options.memory && options.sampleRate === this.options.sampleRate) {
      return;
    }
    this.options = options;
    if (this.engineState !== 'idle') void this.dispose();
  }

  /** Runs `listener` on every animation frame while the engine runs, after telemetry is read. Returns the unsubscribe function. */
  onTick(listener: (transport: TransportChannel) => void): () => void {
    this.tickListeners.add(listener);
    return () => this.tickListeners.delete(listener);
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
      const result = await loadEngine(this.options);
      this.transport = result.transport;
      this.audioContextState = result.audioContext.state;
      this.sampleRate = result.audioContext.sampleRate;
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
      for (const listener of this.tickListeners) listener(this.transport);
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

  /**
   * The session's Play button: plays the arrangement, with the M1
   * test-tone voice muted. Starts the engine on first use, so call it from
   * a click handler (autoplay policy — see `start()`). `countInFrames`
   * plays that many frames of clicks first, with the playhead held
   * (Record's count-in, ADR-0014 §2).
   */
  async playSession(countInFrames = 0): Promise<void> {
    if (this.engineState === 'idle' || this.engineState === 'error') await this.start();
    if (!this.transport) return;
    this.transport.setGain(0, 0);
    this.transport.play(countInFrames);
    this.playing = true;
  }

  pauseSession(): void {
    if (!this.transport) return;
    this.transport.stop();
    this.playing = false;
  }

  /** Moves the playhead to `frame`. Before the engine starts, the playhead is 0 anyway. */
  seek(frame: number): void {
    if (!this.transport) return;
    this.transport.seek(Math.max(0, Math.round(frame)));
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
    this.sampleRate = null;
    this.telemetry = SILENT_TELEMETRY;
    await transport?.close();
  }
}

// One instance for the whole app (module-singleton, not per-component) —
// this is the Svelte 5 pattern for shared reactive state outside a
// component: https://svelte.dev/docs/svelte/state-management#Avoid-passing-state-into-functions
export const engineStore = new EngineStore();
