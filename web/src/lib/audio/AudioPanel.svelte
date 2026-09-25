<script lang="ts">
  // M1 "hello audio" panel: a single test-tone voice (frequency + gain),
  // play/stop, and a telemetry readout — intentionally minimal (not the
  // eventual mixer UI, see docs/MILESTONES.md's M1 scope).
  //
  // Browser autoplay policy requires `AudioContext` creation (inside
  // `loadEngine()`) to happen synchronously within a user-gesture handler,
  // which is why engine loading is wired to this button's `onclick` rather
  // than an `$effect` that runs on mount.

  import { dbToLinear, FREQUENCY_RANGE_HZ } from './layout';
  import { loadEngine } from './engine-loader';
  import { SILENT_TELEMETRY, type TransportChannel } from './transport';

  type EngineState = 'idle' | 'loading' | 'ready' | 'error';

  let engineState = $state<EngineState>('idle');
  let errorMessage = $state<string | null>(null);
  let transport = $state<TransportChannel | null>(null);
  let audioContextState = $state<AudioContextState | null>(null);

  let frequencyHz = $state(440);
  let gainDb = $state(-12);
  let playing = $state(false);

  let telemetry = $state(SILENT_TELEMETRY);

  // --- Latency instrumentation -----------------------------------------
  //
  // Measures the round trip from "UI publishes a command" to "engine
  // telemetry reflects a command having been applied": timestamp at
  // publish (`performance.now()`), then on every rAF tick compare
  // `telemetry.appliedCommandCount` against the count captured at publish
  // time — once it has advanced, the engine has drained and applied that
  // command (and at least one full `process()` block has run since), so
  // `performance.now() - publishedAt` is the UI-thread-observable latency.
  // This measures "UI write -> telemetry reflects it", which is an upper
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
  let pendingLatencyProbe: { publishedAt: number; appliedCommandCountBefore: number } | null = null;
  let lastLatencyMs = $state<number | null>(null);

  let rafHandle: number | null = null;

  function tick(): void {
    if (transport) {
      telemetry = transport.getTelemetry();
      if (pendingLatencyProbe && telemetry.appliedCommandCount > pendingLatencyProbe.appliedCommandCountBefore) {
        lastLatencyMs = performance.now() - pendingLatencyProbe.publishedAt;
        pendingLatencyProbe = null;
      }
    }
    rafHandle = requestAnimationFrame(tick);
  }

  async function startAudio(): Promise<void> {
    if (engineState === 'loading' || engineState === 'ready') return;
    engineState = 'loading';
    errorMessage = null;
    try {
      const result = await loadEngine();
      transport = result.transport;
      audioContextState = result.audioContext.state;
      // AudioContext.state has no change *event* exposed the same way on
      // every browser; poll it alongside telemetry rather than wiring a
      // second listener path.
      result.audioContext.addEventListener('statechange', () => {
        audioContextState = result.audioContext.state;
      });
      engineState = 'ready';
      rafHandle = requestAnimationFrame(tick);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      engineState = 'error';
    }
  }

  function setFrequency(hz: number): void {
    frequencyHz = hz;
    transport?.setFrequency(0, hz);
  }

  function setGain(db: number): void {
    gainDb = db;
    transport?.setGain(0, dbToLinear(db));
  }

  function play(): void {
    if (!transport) return;
    transport.play();
    transport.setGain(0, dbToLinear(gainDb));
    playing = true;
  }

  function stop(): void {
    if (!transport) return;
    transport.stop();
    transport.setGain(0, dbToLinear(-Infinity));
    playing = false;
  }

  function measureLatency(): void {
    if (!transport) return;
    const publishedAt = performance.now();
    pendingLatencyProbe = { publishedAt, appliedCommandCountBefore: telemetry.appliedCommandCount };
    // The probe itself is a real, audible command (a 1Hz nudge), not a
    // no-op — CMD_NOOP would round-trip through the ring without ever
    // touching `applied_command_count`'s consumer-visible effects the same
    // way, and more importantly wouldn't exercise the actual UI-facing
    // path being measured.
    transport.setFrequency(0, frequencyHz + 1);
    frequencyHz += 1;
  }

  $effect(() => {
    return () => {
      if (rafHandle !== null) cancelAnimationFrame(rafHandle);
      void transport?.close();
    };
  });
</script>

<section class="audio-panel" data-testid="audio-panel">
  <div class="row">
    <button
      type="button"
      onclick={startAudio}
      disabled={engineState === 'loading' || engineState === 'ready'}
      data-testid="start-audio-button"
    >
      {engineState === 'ready' ? 'Audio running' : engineState === 'loading' ? 'Starting…' : 'Start Audio'}
    </button>
    <span class="status" data-testid="engine-status" data-engine-state={engineState}>
      {#if engineState === 'ready' && transport}
        transport: <strong data-testid="transport-kind">{transport.kind}</strong>
        · AudioContext: <strong data-testid="audio-context-state">{audioContextState}</strong>
      {:else if engineState === 'error'}
        error: {errorMessage}
      {:else if engineState === 'loading'}
        compiling engine…
      {:else}
        not started
      {/if}
    </span>
  </div>

  {#if engineState === 'ready'}
    <div class="row controls">
      <label>
        Frequency: {frequencyHz.toFixed(0)} Hz
        <input
          type="range"
          min={FREQUENCY_RANGE_HZ.min}
          max={FREQUENCY_RANGE_HZ.max}
          value={frequencyHz}
          oninput={(e) => setFrequency(Number(e.currentTarget.value))}
          data-testid="frequency-slider"
        />
      </label>
      <label>
        Gain: {gainDb.toFixed(1)} dB
        <input
          type="range"
          min="-60"
          max="0"
          step="0.5"
          value={gainDb}
          oninput={(e) => setGain(Number(e.currentTarget.value))}
          data-testid="gain-slider"
        />
      </label>
      <button type="button" onclick={play} disabled={playing} data-testid="play-button">Play</button>
      <button type="button" onclick={stop} disabled={!playing} data-testid="stop-button">Stop</button>
      <button type="button" onclick={measureLatency} data-testid="measure-latency-button">Measure latency</button>
      {#if lastLatencyMs !== null}
        <span data-testid="latency-readout">{lastLatencyMs.toFixed(2)} ms</span>
      {/if}
    </div>

    <dl class="telemetry" data-testid="telemetry">
      <dt>engine ready</dt>
      <dd data-testid="telemetry-engine-ready">{telemetry.engineReady}</dd>
      <dt>playing</dt>
      <dd data-testid="telemetry-playing">{telemetry.playing}</dd>
      <dt>block counter</dt>
      <dd data-testid="telemetry-block-counter">{telemetry.blockCounter}</dd>
      <dt>applied commands</dt>
      <dd data-testid="telemetry-applied-command-count">{telemetry.appliedCommandCount}</dd>
      <dt>overflow observed</dt>
      <dd data-testid="telemetry-overflow-observed-count">{telemetry.overflowObservedCount}</dd>
      <dt>peak</dt>
      <dd data-testid="telemetry-peak">{telemetry.peak[0].toFixed(4)} / {telemetry.peak[1].toFixed(4)}</dd>
      <dt>rms</dt>
      <dd data-testid="telemetry-rms">{telemetry.rms[0].toFixed(4)} / {telemetry.rms[1].toFixed(4)}</dd>
      <dt>playhead (frames)</dt>
      <dd data-testid="telemetry-playhead">{telemetry.playheadFrames}</dd>
      <dt>fresh read</dt>
      <dd data-testid="telemetry-fresh">{telemetry.fresh}</dd>
    </dl>
  {/if}
</section>

<style>
  .audio-panel {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid #333338;
    font-size: 0.85rem;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .controls label {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 12rem;
  }

  .status {
    color: #a0a0a8;
  }

  .telemetry {
    display: grid;
    grid-template-columns: repeat(4, max-content 1fr);
    gap: 0.25rem 0.75rem;
    margin: 0;
    font-variant-numeric: tabular-nums;
  }

  .telemetry dt {
    color: #8a8a92;
  }

  .telemetry dd {
    margin: 0;
  }

  button {
    background: #2c2c32;
    color: #e6e6e6;
    border: 1px solid #444450;
    border-radius: 4px;
    padding: 0.35rem 0.8rem;
    cursor: pointer;
  }

  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
