<script lang="ts">
  // Arrangement view: bar ruler, one row per track (header + lane), and the
  // playhead. Audio lanes hold clips (dropping files on one imports them);
  // MIDI clips come in M7. Clicking the ruler moves the playhead. The
  // bar/beat grid is drawn with CSS gradients, not one element per line.
  import Icon from '../ui/Icon.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import {
    secondsPerBar,
    TRACK_KINDS,
    type Project,
    type Track,
    type TrackKind,
  } from '../project/model';
  import AddTrackMenu from './AddTrackMenu.svelte';
  import Clip from './Clip.svelte';
  import TrackHeader from './TrackHeader.svelte';
  import { addTrackOfKind, isAudible, snapToBeat } from './actions';
  import { selection } from './selection.svelte';
  import { TRACK_KIND_ICONS } from './track-kind-icons';

  let { project, playheadSec }: { project: Project; playheadSec: number } = $props();

  const PX_PER_BAR = 120;
  const MIN_BARS = 32;

  const barSeconds = $derived(secondsPerBar(project));
  const playheadPx = $derived((playheadSec / barSeconds) * PX_PER_BAR);
  const pxPerFrame = $derived(PX_PER_BAR / (barSeconds * project.sampleRate));
  const lastClipEndSec = $derived(
    Math.max(
      0,
      ...project.tracks.flatMap((t) =>
        t.clips.map((c) => (c.startFrame + c.lengthFrames) / project.sampleRate),
      ),
    ),
  );
  // Keep a few bars of room past the playhead and the last clip so neither
  // runs off the grid.
  const barCount = $derived(
    Math.max(MIN_BARS, Math.ceil(Math.max(playheadSec, lastClipEndSec) / barSeconds) + 8),
  );
  const assetsById = $derived(new Map(project.assets.map((a) => [a.id, a])));
  let dropTarget = $state<string | null>(null);

  /** The project frame under `clientX` in an element whose left edge is frame 0. */
  function frameAt(element: HTMLElement, clientX: number): number {
    const x = clientX - element.getBoundingClientRect().left;
    return Math.max(0, x / pxPerFrame);
  }

  function seekTo(event: MouseEvent): void {
    engineStore.seek(frameAt(event.currentTarget as HTMLElement, event.clientX));
  }

  function hasFiles(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes('Files') ?? false;
  }

  function onDragOver(event: DragEvent, track: Track): void {
    if (track.kind !== 'audio' || !hasFiles(event)) return;
    event.preventDefault(); // allows the drop
    dropTarget = track.id;
  }

  function onDrop(event: DragEvent, track: Track): void {
    dropTarget = null;
    if (track.kind !== 'audio' || !event.dataTransfer) return;
    event.preventDefault();
    const start = snapToBeat(frameAt(event.currentTarget as HTMLElement, event.clientX), project);
    for (const file of event.dataTransfer.files) {
      void sessionAudio.importFile(file, track.id, start);
    }
  }
  const beatPx = $derived(PX_PER_BAR / project.timeSignature.numerator);
  const kinds = Object.keys(TRACK_KINDS) as TrackKind[];
</script>

<div
  class="timeline"
  style:--bar-px="{PX_PER_BAR}px"
  style:--beat-px="{beatPx}px"
  style:--lane-width="{barCount * PX_PER_BAR}px"
  data-testid="timeline"
>
  <div class="grid">
    <div class="corner">
      <AddTrackMenu onAdd={addTrackOfKind} />
    </div>
    <!-- Mouse-only by design: the keyboard's way to seek is Home (return to start). -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="ruler" onclick={seekTo} title="Click to move the playhead" data-testid="ruler">
      {#each { length: barCount }, i (i)}
        <span class="bar-number" style:left="{i * PX_PER_BAR}px">{i + 1}</span>
      {/each}
    </div>

    {#each project.tracks as track (track.id)}
      <div class="header-cell">
        <TrackHeader {track} {project} />
      </div>
      <!-- Clicking empty lane space only clears the clip selection. -->
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="lane"
        class:silenced={!isAudible(track, project.tracks)}
        class:drop-target={dropTarget === track.id}
        style:--track-color={track.color}
        onclick={() => (selection.clip = null)}
        ondragover={(e) => onDragOver(e, track)}
        ondragleave={() => (dropTarget = null)}
        ondrop={(e) => onDrop(e, track)}
        data-testid="track-lane"
      >
        {#each track.clips as clip (clip.id)}
          <Clip {clip} trackId={track.id} asset={assetsById.get(clip.assetId)} {pxPerFrame} />
        {/each}
      </div>
    {/each}

    <div class="playhead" style:translate="{playheadPx}px 0" data-testid="playhead"></div>
  </div>

  {#if project.tracks.length === 0}
    <div class="empty" data-testid="empty-session">
      <h2>This session is empty</h2>
      <p>Add a track to start. What do you want to make?</p>
      <div class="kind-cards">
        {#each kinds as kind (kind)}
          <button
            type="button"
            onclick={() => addTrackOfKind(kind)}
            data-testid={`empty-add-${kind}`}
          >
            <Icon name={TRACK_KIND_ICONS[kind]} size={26} />
            <strong>{TRACK_KINDS[kind].label}</strong>
            <small>{TRACK_KINDS[kind].description}</small>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .timeline {
    --header-width: 15rem;
    --ruler-height: 28px;
    --row-height: 76px;

    position: relative;
    overflow: auto;
    background: var(--dw-bg);
  }

  .grid {
    position: relative;
    display: grid;
    grid-template-columns: var(--header-width) var(--lane-width);
    grid-auto-rows: var(--row-height);
    grid-template-rows: var(--ruler-height);
    width: max-content;
  }

  /* The header column stays put while the lanes scroll sideways, and the
     ruler row stays put while the tracks scroll vertically. */
  .corner,
  .header-cell {
    position: sticky;
    left: 0;
    z-index: 3;
    border-right: 1px solid var(--dw-border);
    border-bottom: 1px solid var(--dw-border-soft);
  }

  .corner,
  .ruler {
    position: sticky;
    top: 0;
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .corner {
    z-index: 5;
    display: flex;
    align-items: center;
    padding: 0 0.4rem;
  }

  .ruler {
    z-index: 4;
    cursor: pointer;
    background-color: var(--dw-panel);
    background-image: linear-gradient(to right, var(--dw-border-strong) 1px, transparent 1px);
    background-size: var(--bar-px) 100%;
  }

  .bar-number {
    position: absolute;
    bottom: 4px;
    padding-left: 4px;
    font-family: var(--dw-mono);
    font-size: 0.68rem;
    color: var(--dw-text-dim);
  }

  .lane {
    position: relative;
    border-bottom: 1px solid var(--dw-border-soft);
    background-color: color-mix(in srgb, var(--track-color) 4%, var(--dw-bg));
    background-image:
      linear-gradient(to right, var(--dw-border) 1px, transparent 1px),
      linear-gradient(to right, var(--dw-border-soft) 1px, transparent 1px);
    background-size:
      var(--bar-px) 100%,
      var(--beat-px) 100%;
  }

  .lane.drop-target {
    outline: 2px dashed var(--dw-accent);
    outline-offset: -2px;
  }

  .lane.silenced {
    background-color: var(--dw-bg);
    opacity: 0.5;
  }

  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--header-width);
    z-index: 2;
    width: 2px;
    margin-left: -1px;
    background: var(--dw-accent);
    pointer-events: none;
  }

  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 3rem 1rem;
    text-align: center;
  }

  .empty h2 {
    margin: 0;
    font-size: 1.05rem;
  }

  .empty p {
    margin: 0 0 0.8rem;
    color: var(--dw-text-dim);
    font-size: 0.85rem;
  }

  .kind-cards {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    justify-content: center;
  }

  .kind-cards button {
    width: 12rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 1rem 0.8rem;
    background: var(--dw-panel);
    border-radius: 8px;
  }

  .kind-cards button:hover {
    border-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  .kind-cards small {
    color: var(--dw-text-dim);
    font-size: 0.72rem;
  }
</style>
