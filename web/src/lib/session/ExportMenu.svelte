<script lang="ts">
  // The Export dialog (ADR-0018 §5): a format and a tail, then the render
  // Worker renders the session in this browser and the file downloads. The
  // session keeps playing meanwhile. A popover under the toolbar button,
  // like the preset menu.
  import { exportStore } from '../audio/export.svelte';
  import { EXPORT_FORMATS, type ExportFormat } from '../audio/export-encode';
  import { DEFAULT_TAIL_SECONDS, MAX_TAIL_SECONDS } from '../audio/offline-render';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import type { Project } from '../project/model';

  let { project }: { project: Project } = $props();

  let open = $state(false);
  let format = $state<ExportFormat>('wav24');
  let tail = $state(DEFAULT_TAIL_SECONDS);

  const job = $derived(exportStore.state);
  const tailValid = $derived(Number.isFinite(tail) && tail >= 0 && tail <= MAX_TAIL_SECONDS);

  function toggle(): void {
    open = !open;
    if (open) exportStore.dismiss();
  }

  function start(event: SubmitEvent): void {
    event.preventDefault();
    if (tailValid) void exportStore.start(project, format, tail);
  }
</script>

<div class="export">
  <button
    type="button"
    class="panel-toggle"
    class:on={open}
    aria-expanded={open}
    aria-controls="export-popover"
    onclick={toggle}
    data-testid="export-button">Export</button
  >
  {#if open}
    <div
      id="export-popover"
      class="popover"
      role="group"
      aria-label="Export"
      data-testid="export-popover"
    >
      <form onsubmit={start}>
        <label>
          Format
          <select bind:value={format} disabled={exportStore.busy} data-testid="export-format">
            {#each EXPORT_FORMATS as f (f.id)}
              <option value={f.id}>{f.label}</option>
            {/each}
          </select>
        </label>
        <label>
          Tail (s)
          <input
            type="number"
            min="0"
            max={MAX_TAIL_SECONDS}
            step="0.5"
            bind:value={tail}
            disabled={exportStore.busy}
            title="Silence after the last clip, for reverb and delay to ring out"
            data-testid="export-tail"
          />
        </label>
        {#if job.status === 'rendering'}
          <div class="row">
            <progress max="1" value={job.progress} data-testid="export-progress"></progress>
            <button type="button" onclick={() => exportStore.cancel()} data-testid="export-cancel"
              >Cancel</button
            >
          </div>
        {:else}
          <button
            type="submit"
            disabled={!tailValid || !sessionAudio.canPlay}
            data-testid="export-start">Export in this browser</button
          >
        {/if}
      </form>
      {#if !sessionAudio.canPlay}
        <p class="dim">Exporting needs shared memory, which this page lacks.</p>
      {:else if job.status === 'done'}
        <p class="dim" data-testid="export-done">Downloaded {job.fileName}.</p>
      {:else if job.status === 'error'}
        <p class="error" role="alert" data-testid="export-error">{job.message}</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .export {
    position: relative;
  }

  .panel-toggle.on {
    border-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  .popover {
    position: absolute;
    right: 0;
    z-index: 10;
    width: 15rem;
    margin-top: 0.2rem;
    padding: 0.5rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    color: var(--dw-text-dim);
  }

  label input {
    width: 4.5rem;
  }

  .row {
    display: flex;
    gap: 0.4rem;
    align-items: center;
  }

  progress {
    flex: 1;
  }

  .dim,
  .error {
    margin: 0.4rem 0 0;
    font-size: 0.75rem;
  }

  .dim {
    color: var(--dw-text-dim);
  }

  .error {
    color: var(--dw-danger);
  }
</style>
