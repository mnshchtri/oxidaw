<script lang="ts">
  // The Export dialog (ADR-0018 §5): a format and a tail, then the render
  // Worker renders the session in this browser and the file downloads. The
  // session keeps playing meanwhile. A popover under the toolbar button,
  // like the preset menu.
  //
  // A project in the account can also be rendered by the server (ADR-0018 §6), which
  // offers FLAC and doesn't need this page's audio at all: the job is
  // queued, the dialog polls it, and the file comes back through a presigned
  // URL. The two are the same render — the parity test pins it.
  import { exportStore } from '../audio/export.svelte';
  import { browserFormat, EXPORT_FORMATS, type ExportFormat } from '../audio/export-encode';
  import { DEFAULT_TAIL_SECONDS, MAX_TAIL_SECONDS } from '../audio/offline-render';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import { account } from '../account/account.svelte';
  import { JOB_LABELS, SERVER_EXPORT_FORMATS, serverExports } from '../export/server-jobs.svelte';
  import type { Project } from '../project/model';
  import { sync } from '../sync/sync.svelte';

  let { project }: { project: Project } = $props();

  let open = $state(false);
  let where = $state<'browser' | 'server'>('browser');
  let format = $state<ExportFormat>('wav24');
  let tail = $state(DEFAULT_TAIL_SECONDS);

  const job = $derived(exportStore.state);
  const tailValid = $derived(Number.isFinite(tail) && tail >= 0 && tail <= MAX_TAIL_SECONDS);
  // The server can only render what's in the account, and only if it offers
  // exports at all. A project this browser has never synced is local, and
  // the dialog stays as it was.
  const serverSide = $derived(
    account.exports && account.user !== null && sync.status[project.id] !== undefined,
  );
  const formats = $derived(where === 'server' ? SERVER_EXPORT_FORMATS : EXPORT_FORMATS);
  const onServer = $derived(where === 'server');
  const busy = $derived(onServer ? serverExports.busy : exportStore.busy);
  const serverState = $derived(serverExports.state);

  function toggle(): void {
    open = !open;
    if (!open) return;
    exportStore.dismiss();
    if (serverSide) {
      serverExports.dismiss();
      void serverExports.load(project.id);
    }
  }

  function start(event: SubmitEvent): void {
    event.preventDefault();
    if (!tailValid) return;
    if (onServer) void serverExports.render(project.id, format, tail);
    else void exportStore.start(project, format, tail);
  }

  // The server renders FLAC, the browser doesn't, so a format chosen for the
  // server is given up when the dialog goes back to the browser. The other
  // way round is always safe: every browser format is a server one too.
  function choose(place: 'browser' | 'server'): void {
    where = place;
    if (place === 'browser') format = browserFormat(format);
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
      {#if serverSide}
        <div class="row where" role="radiogroup" aria-label="Where to render">
          <label class="where-option">
            <input
              type="radio"
              name="export-where"
              value="browser"
              checked={where === 'browser'}
              onclick={() => choose('browser')}
              data-testid="export-where-browser"
            />
            This browser
          </label>
          <label class="where-option">
            <input
              type="radio"
              name="export-where"
              value="server"
              checked={where === 'server'}
              onclick={() => choose('server')}
              data-testid="export-where-server"
            />
            The server
          </label>
        </div>
      {/if}
      <form onsubmit={start}>
        <label>
          Format
          <select bind:value={format} disabled={busy} data-testid="export-format">
            {#each formats as f (f.id)}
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
            disabled={busy}
            title="Silence after the last clip, for reverb and delay to ring out"
            data-testid="export-tail"
          />
        </label>
        {#if !onServer && job.status === 'rendering'}
          <div class="row">
            <progress max="1" value={job.progress} data-testid="export-progress"></progress>
            <button type="button" onclick={() => exportStore.cancel()} data-testid="export-cancel"
              >Cancel</button
            >
          </div>
        {:else if onServer && serverExports.busy}
          <div class="row">
            <span class="dim" data-testid="server-export-waiting">The server is rendering.</span>
            <button
              type="button"
              onclick={() => serverExports.stop()}
              data-testid="server-export-stop">Stop watching</button
            >
          </div>
        {:else}
          <button
            type="submit"
            disabled={!tailValid || (onServer ? false : !sessionAudio.canPlay)}
            data-testid="export-start"
            >{onServer ? 'Render on the server' : 'Export in this browser'}</button
          >
        {/if}
      </form>
      {#if onServer}
        {#if serverExports.jobs.length > 0}
          <ul class="jobs" data-testid="server-exports">
            {#each serverExports.jobs as render (render.id)}
              <li data-testid="server-export" data-status={render.status}>
                <span class="status" data-status={render.status}>{JOB_LABELS[render.status]}</span>
                <span class="dim">{render.format}</span>
                {#if render.status === 'done'}
                  <button
                    type="button"
                    onclick={() => void serverExports.download(render)}
                    data-testid="server-export-download">Download</button
                  >
                {/if}
                {#if render.status !== 'running'}
                  <button
                    type="button"
                    onclick={() => void serverExports.forget(render)}
                    title="Delete this export and its file"
                    data-testid="server-export-delete">×</button
                  >
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
        {#if serverExports.problem !== null}
          <p class="error" role="alert" data-testid="server-export-problem">
            {serverExports.problem}
          </p>
        {:else if serverState.status === 'error'}
          <p class="error" role="alert" data-testid="server-export-error">{serverState.message}</p>
        {:else if serverState.status === 'done'}
          <p class="dim" data-testid="server-export-done">
            {serverState.job.format} is ready to download.
          </p>
        {/if}
        <p class="dim">Server exports stay for a week, and don't use your storage.</p>
      {:else if !sessionAudio.canPlay}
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

  .where {
    display: flex;
    gap: 0.6rem;
  }

  /* The radio itself, not the row: the row is two labels. */
  .where-option {
    gap: 0.25rem;
    font-size: 0.75rem;
  }

  .where-option input {
    width: auto;
  }

  .jobs {
    margin: 0.4rem 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .jobs li {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.75rem;
  }

  .jobs button {
    padding: 0 0.3rem;
    font-size: 0.7rem;
  }

  .status {
    min-width: 4.2rem;
  }

  .status[data-status='failed'] {
    color: var(--dw-danger);
  }

  .status[data-status='done'] {
    color: var(--dw-accent);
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
