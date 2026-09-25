<script lang="ts">
  // M1 "hello audio" engine panel, docked into DawShell below TopToolbar
  // (see DawShell.svelte). All engine-lifecycle state/logic lives in
  // engine-store.svelte.ts (a shared singleton) — this component is now
  // just a view over it, so TopToolbar's Play/Stop buttons and
  // MixerPanel/ChannelStrip's live meter can drive/read the same
  // `TransportChannel` (docs/MILESTONES.md's M1 scope: single test-tone
  // voice, play/stop, frequency/gain — not the eventual mixer UI).
  //
  // Browser autoplay policy requires `AudioContext` creation (inside
  // `engineStore.start()` -> `loadEngine()`) to happen synchronously within
  // a user-gesture handler, which is why engine loading is wired to this
  // button's `onclick` rather than an `$effect` that runs on mount.
  import { onDestroy } from 'svelte';
  import { FREQUENCY_RANGE_HZ } from './layout';
  import { engineStore } from './engine-store.svelte';

  onDestroy(() => {
    void engineStore.dispose();
  });

  // Honesty requirement (M1 scope decision, see docs/MILESTONES.md): the
  // real oxidaw-wasm engine needs shared memory to instantiate at all, so
  // when cross-origin isolation isn't available the transport falls back to
  // MessagePortTransport talking to a hand-rolled WASM *stub*
  // (engine-loader.ts's `fallbackWasmUrl`) that proves the command/telemetry
  // protocol but does not run the real DSP graph. Never let the UI imply
  // this fallback produces live synthesis.
  const isReducedMode = $derived(engineStore.transportKind === 'message-port');
</script>

<section class="audio-panel" data-testid="audio-panel">
  <div class="row">
    <button
      type="button"
      onclick={() => engineStore.start()}
      disabled={engineStore.engineState === 'loading' || engineStore.engineState === 'ready'}
      data-testid="start-audio-button"
    >
      {engineStore.engineState === 'ready'
        ? 'Audio running'
        : engineStore.engineState === 'loading'
          ? 'Starting…'
          : 'Start Audio'}
    </button>
    <span class="status" data-testid="engine-status" data-engine-state={engineStore.engineState}>
      {#if engineStore.engineState === 'ready' && engineStore.transport}
        transport: <strong data-testid="transport-kind">{engineStore.transport.kind}</strong>
        · AudioContext:
        <strong data-testid="audio-context-state">{engineStore.audioContextState}</strong>
      {:else if engineStore.engineState === 'error'}
        error: {engineStore.errorMessage}
      {:else if engineStore.engineState === 'loading'}
        compiling engine…
      {:else}
        not started
      {/if}
    </span>
  </div>

  {#if isReducedMode}
    <p class="reduced-mode-banner" data-testid="reduced-mode-banner">
      Reduced mode: transport verified, no live synthesis (needs cross-origin isolation)
    </p>
  {/if}

  {#if engineStore.engineState === 'ready'}
    <div class="row controls">
      <label>
        Frequency: {engineStore.frequencyHz.toFixed(0)} Hz
        <input
          type="range"
          min={FREQUENCY_RANGE_HZ.min}
          max={FREQUENCY_RANGE_HZ.max}
          value={engineStore.frequencyHz}
          oninput={(e) => engineStore.setFrequency(Number(e.currentTarget.value))}
          data-testid="frequency-slider"
        />
      </label>
      <label>
        Gain: {engineStore.gainDb.toFixed(1)} dB
        <input
          type="range"
          min="-60"
          max="0"
          step="0.5"
          value={engineStore.gainDb}
          oninput={(e) => engineStore.setGain(Number(e.currentTarget.value))}
          data-testid="gain-slider"
        />
      </label>
      <button
        type="button"
        onclick={() => engineStore.play()}
        disabled={engineStore.playing}
        data-testid="play-button">Play</button
      >
      <button
        type="button"
        onclick={() => engineStore.stop()}
        disabled={!engineStore.playing}
        data-testid="stop-button">Stop</button
      >
      <button
        type="button"
        onclick={() => engineStore.measureLatency()}
        data-testid="measure-latency-button">Measure latency</button
      >
      {#if engineStore.lastLatencyMs !== null}
        <span data-testid="latency-readout">{engineStore.lastLatencyMs.toFixed(2)} ms</span>
      {/if}
    </div>

    <dl class="telemetry" data-testid="telemetry">
      <dt>engine ready</dt>
      <dd data-testid="telemetry-engine-ready">{engineStore.telemetry.engineReady}</dd>
      <dt>playing</dt>
      <dd data-testid="telemetry-playing">{engineStore.telemetry.playing}</dd>
      <dt>block counter</dt>
      <dd data-testid="telemetry-block-counter">{engineStore.telemetry.blockCounter}</dd>
      <dt>applied commands</dt>
      <dd data-testid="telemetry-applied-command-count">
        {engineStore.telemetry.appliedCommandCount}
      </dd>
      <dt>overflow observed</dt>
      <dd data-testid="telemetry-overflow-observed-count">
        {engineStore.telemetry.overflowObservedCount}
      </dd>
      <dt>peak</dt>
      <dd data-testid="telemetry-peak">
        {engineStore.telemetry.peak[0].toFixed(4)} / {engineStore.telemetry.peak[1].toFixed(4)}
      </dd>
      <dt>rms</dt>
      <dd data-testid="telemetry-rms">
        {engineStore.telemetry.rms[0].toFixed(4)} / {engineStore.telemetry.rms[1].toFixed(4)}
      </dd>
      <dt>playhead (frames)</dt>
      <dd data-testid="telemetry-playhead">{engineStore.telemetry.playheadFrames}</dd>
      <dt>fresh read</dt>
      <dd data-testid="telemetry-fresh">{engineStore.telemetry.fresh}</dd>
    </dl>
  {/if}
</section>

<style>
  /* Restyled to sit naturally inside DawShell, below TopToolbar — uses the
     --dw-* custom properties DawShell.svelte defines rather than this
     panel's original standalone dark theme. */
  .audio-panel {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 0.6rem 1rem;
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
    font-size: 0.78rem;
    color: var(--dw-text);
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
    min-width: 11rem;
    color: var(--dw-text-dim);
    font-size: 0.72rem;
  }

  .status {
    color: var(--dw-text-dim);
  }

  .reduced-mode-banner {
    margin: 0;
    padding: 0.3rem 0.6rem;
    border-radius: 4px;
    background: color-mix(in srgb, var(--dw-accent-vocals) 16%, transparent);
    border: 1px solid var(--dw-accent-vocals);
    color: var(--dw-accent-vocals);
    font-size: 0.72rem;
    width: fit-content;
  }

  .telemetry {
    display: grid;
    grid-template-columns: repeat(4, max-content 1fr);
    gap: 0.2rem 0.75rem;
    margin: 0;
    font-family: var(--dw-mono);
    font-variant-numeric: tabular-nums;
    font-size: 0.7rem;
  }

  .telemetry dt {
    color: var(--dw-text-dim);
  }

  .telemetry dd {
    margin: 0;
    color: var(--dw-text);
  }

  button {
    background: var(--dw-panel-alt);
    color: var(--dw-text);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
    padding: 0.3rem 0.7rem;
    font-size: 0.75rem;
    cursor: pointer;
  }

  button:hover:not(:disabled) {
    border-color: var(--dw-border-strong);
  }

  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
