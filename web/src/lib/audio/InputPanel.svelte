<script lang="ts">
  // The Input drawer (ADR-0012 §1, §5): which device records, whether it
  // opened cleanly, its level, and the latency estimate takes are moved
  // by, part by part, with the manual offset for what the browser doesn't
  // report.
  import Meter from '../session/Meter.svelte';
  import { audioInput } from './audio-input.svelte';
  import { engineStore } from './engine-store.svelte';
  import { recording } from './recording.svelte';
  import { sessionAudio } from './session-audio.svelte';

  // Re-read with the telemetry (every frame while the engine runs): the
  // output latency settles a moment after the context starts.
  const latency = $derived.by(() => {
    void engineStore.telemetry;
    return audioInput.isOpen ? audioInput.latency() : null;
  });

  function ms(seconds: number | null): string {
    return seconds === null ? 'not reported' : `${(seconds * 1000).toFixed(1)} ms`;
  }

  function open(): void {
    void engineStore.start(); // inside the click, for the autoplay policy
    void audioInput.open();
  }
</script>

<section class="input-panel" data-testid="input-panel">
  <h2>Audio input</h2>

  {#if !sessionAudio.canPlay}
    <p class="note error">
      Recording needs cross-origin isolation (SharedArrayBuffer), which this browser session doesn't
      have. See the Engine panel.
    </p>
  {:else if !audioInput.supported}
    <p class="note error">This browser can't open audio inputs on this page.</p>
  {:else}
    <div class="row">
      <label>
        Device
        <select
          value={audioInput.deviceId}
          disabled={recording.active}
          onchange={(e) => void audioInput.selectDevice(e.currentTarget.value)}
          data-testid="input-device-select"
        >
          <option value="">System default</option>
          {#each audioInput.devices as device (device.deviceId)}
            {#if device.deviceId !== 'default'}
              <option value={device.deviceId}>{device.label || 'Unnamed input'}</option>
            {/if}
          {/each}
        </select>
      </label>
      {#if audioInput.isOpen}
        <button type="button" disabled={recording.active} onclick={() => audioInput.close()}>
          Close input
        </button>
      {:else}
        <button
          type="button"
          disabled={audioInput.status === 'opening'}
          onclick={open}
          data-testid="input-open-button"
        >
          {audioInput.status === 'opening' ? 'Opening…' : 'Open input'}
        </button>
      {/if}
    </div>

    {#if audioInput.error}
      <p class="note error" role="alert" data-testid="input-error">{audioInput.error}</p>
    {/if}

    {#if audioInput.isOpen}
      <p class="status" data-testid="input-status">
        {audioInput.label || 'Input'} · {audioInput.channelCount}
        channel{audioInput.channelCount === 1 ? '' : 's'}
        {#if audioInput.channelCount === 1}(In 2 and In 1+2 repeat In 1){/if}
      </p>
      <div class="meter">
        <Meter trackId="input" orientation="horizontal" label="Input level" />
      </div>
      {#if audioInput.warning}
        <p class="note warn">{audioInput.warning}</p>
      {/if}
      {#if audioInput.bridged}
        <p class="note">
          The interface runs at a different sample rate from the project, so its audio is resampled
          on the way in (Firefox). Setting both to the same rate avoids that.
        </p>
      {/if}

      {#if latency}
        <table class="latency" data-testid="input-latency">
          <tbody>
            <tr><th>Engine output</th><td>{ms(latency.base)}</td></tr>
            <tr><th>Device output</th><td>{ms(latency.output)}</td></tr>
            <tr><th>Device input</th><td>{ms(latency.input)}</td></tr>
            {#if audioInput.bridged}
              <tr><th>Resampling buffer</th><td>{ms(latency.bridge)}</td></tr>
            {/if}
            <tr>
              <th>Manual offset</th>
              <td>
                <input
                  type="number"
                  step="0.5"
                  value={audioInput.manualOffsetMs}
                  aria-label="Manual latency offset (ms)"
                  onchange={(e) => audioInput.setManualOffset(Number(e.currentTarget.value))}
                /> ms
              </td>
            </tr>
            <tr class="total"><th>Takes move earlier by</th><td>{ms(latency.total)}</td></tr>
          </tbody>
        </table>
        <p class="note">
          If a take lands late, raise the manual offset; early, lower it. Parts the browser doesn't
          report count as 0.
        </p>
      {/if}
    {/if}

    <p class="note">
      Tip: to hear yourself without delay, use your interface's direct monitoring and leave the
      track's I (monitor) button off.
    </p>
  {/if}
</section>

<style>
  .input-panel {
    padding: 0.75rem 1rem;
    font-size: 0.8rem;
  }

  h2 {
    margin: 0 0 0.6rem;
    font-size: 0.9rem;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .row label {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .row select {
    max-width: 22rem;
  }

  .status {
    color: var(--dw-text-dim);
  }

  .meter {
    width: 16rem;
  }

  .note {
    color: var(--dw-text-dim);
    max-width: 40rem;
  }

  .note.warn {
    color: var(--dw-warn);
  }

  .note.error {
    color: var(--dw-danger);
  }

  .latency th {
    text-align: left;
    font-weight: normal;
    color: var(--dw-text-dim);
    padding-right: 1.5rem;
  }

  .latency td {
    font-family: var(--dw-mono);
  }

  .latency input {
    width: 4.5rem;
  }

  .latency .total th,
  .latency .total td {
    color: var(--dw-text);
    font-weight: 600;
  }
</style>
