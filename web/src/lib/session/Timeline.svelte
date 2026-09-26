<script lang="ts">
  // Arrangement view: bar ruler, tempo lane, one row per track (header +
  // lane), and the playhead. The x-axis is time (ADR-0010 §5): bars narrow
  // as the tempo rises. Audio lanes hold clips (dropping files on one
  // imports them); MIDI clips come in M7. Clicking the ruler moves the
  // playhead. The grid is one element per stretch of constant tempo and
  // meter, each a repeating CSS gradient — not one element per line.
  import Icon from '../ui/Icon.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import {
    MAX_MAP_ENTRIES,
    TRACK_KINDS,
    type Project,
    type Track,
    type TrackKind,
  } from '../project/model';
  import { TempoMap } from '../project/tempo';
  import AddTrackMenu from './AddTrackMenu.svelte';
  import Clip from './Clip.svelte';
  import TrackHeader from './TrackHeader.svelte';
  import { addMeterAt, addTempoAt, addTrackOfKind, isAudible } from './actions';
  import { selection } from './selection.svelte';
  import { TRACK_KIND_ICONS } from './track-kind-icons';

  let { project, playheadSec }: { project: Project; playheadSec: number } = $props();

  /** Zoom: 120 px per bar at 120 BPM 4/4, as the bar-linear timeline had. */
  const PX_PER_SECOND = 60;
  const MIN_BARS = 32;
  /** Bar numbers closer than this to the previous shown one are skipped. */
  const MIN_LABEL_GAP_PX = 28;

  const tempo = $derived(TempoMap.of(project));
  const pxPerFrame = $derived(PX_PER_SECOND / project.sampleRate);
  const playheadPx = $derived(playheadSec * PX_PER_SECOND);
  const startFrames = $derived(
    new Map(
      project.tracks.flatMap((t) =>
        t.clips.map((c) => [c.id, tempo.beatToFrame(c.startBeat, project.sampleRate)] as const),
      ),
    ),
  );
  const lastClipEndSec = $derived(
    Math.max(
      0,
      ...project.tracks.flatMap((t) =>
        t.clips.map((c) => ((startFrames.get(c.id) ?? 0) + c.lengthFrames) / project.sampleRate),
      ),
    ),
  );
  // Keep a few bars of room past the playhead and the last clip so neither
  // runs off the grid.
  const barCount = $derived(
    Math.max(
      MIN_BARS,
      tempo.barBeat(tempo.secondsToBeat(Math.max(playheadSec, lastClipEndSec))).bar + 9,
    ),
  );
  const endBeat = $derived(tempo.barToBeat(barCount));
  const laneWidthPx = $derived(tempo.beatToSeconds(endBeat) * PX_PER_SECOND);

  const pxAtBeat = (beat: number) => tempo.beatToSeconds(beat) * PX_PER_SECOND;

  const barLabels = $derived.by(() => {
    const labels: { bar: number; px: number }[] = [];
    for (let bar = 0; bar < barCount; bar++) {
      const px = pxAtBeat(tempo.barToBeat(bar));
      const last = labels.at(-1);
      if (!last || px - last.px >= MIN_LABEL_GAP_PX) labels.push({ bar, px });
    }
    return labels;
  });

  // Each segment's gradient is phased to its last bar line, which may lie
  // before the segment (a tempo change mid-bar).
  const gridSegments = $derived(
    tempo
      .gridSegments()
      .filter((seg) => seg.startBeat < endBeat)
      .map((seg) => {
        const left = seg.startSeconds * PX_PER_SECOND;
        const beatPx = seg.secondsPerBeat * PX_PER_SECOND;
        return {
          left,
          width: pxAtBeat(Math.min(seg.endBeat, endBeat)) - left,
          barPx: seg.barBeats * beatPx,
          gridPx: seg.gridBeats * beatPx,
          phasePx: (seg.barLineBeat - seg.startBeat) * beatPx,
        };
      }),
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

  function selectTempo(beat: number): void {
    selection.current = { kind: 'tempo', beat };
    engineStore.seek(tempo.beatToFrame(beat, project.sampleRate));
  }

  function selectMeter(bar: number): void {
    selection.current = { kind: 'meter', bar };
    engineStore.seek(tempo.beatToFrame(tempo.barToBeat(bar), project.sampleRate));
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
    const frame = frameAt(event.currentTarget as HTMLElement, event.clientX);
    const start = tempo.snapBeat(tempo.frameToBeat(frame, project.sampleRate));
    for (const file of event.dataTransfer.files) {
      void sessionAudio.importFile(file, track.id, start);
    }
  }
  const kinds = Object.keys(TRACK_KINDS) as TrackKind[];
</script>

{#snippet gridLines()}
  {#each gridSegments as seg (seg.left)}
    <div
      class="grid-lines"
      style:left="{seg.left}px"
      style:width="{seg.width}px"
      style:--bar-px="{seg.barPx}px"
      style:--beat-px="{seg.gridPx}px"
      style:--phase-px="{seg.phasePx}px"
    ></div>
  {/each}
{/snippet}

<div class="timeline" style:--lane-width="{laneWidthPx}px" data-testid="timeline">
  <div class="grid">
    <div class="corner">
      <AddTrackMenu onAdd={addTrackOfKind} />
    </div>
    <!-- Mouse-only by design: the keyboard's way to seek is Home (return to start). -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="ruler" onclick={seekTo} title="Click to move the playhead" data-testid="ruler">
      {@render gridLines()}
      {#each barLabels as label (label.bar)}
        <span class="bar-number" style:left="{label.px}px">{label.bar + 1}</span>
      {/each}
    </div>

    <div class="tempo-header">
      <button
        type="button"
        disabled={project.tempoMap.length >= MAX_MAP_ENTRIES}
        onclick={() => addTempoAt(engineStore.telemetry.playheadFrames)}
        title="Add a tempo change at the playhead"
        data-testid="add-tempo"
      >
        + Tempo
      </button>
      <button
        type="button"
        disabled={project.meterMap.length >= MAX_MAP_ENTRIES}
        onclick={() => addMeterAt(engineStore.telemetry.playheadFrames)}
        title="Add a time signature change at the next bar line"
        data-testid="add-meter"
      >
        + Meter
      </button>
    </div>
    <div class="tempo-lane" data-testid="tempo-lane">
      {#each project.tempoMap as point (point.beat)}
        {@const selected =
          selection.current?.kind === 'tempo' && selection.current.beat === point.beat}
        <button
          type="button"
          class="marker tempo"
          class:selected
          style:left="{pxAtBeat(point.beat)}px"
          aria-pressed={selected}
          aria-label={`Tempo ${point.bpm} BPM`}
          onclick={() => selectTempo(point.beat)}
          data-testid="tempo-marker">{point.bpm}</button
        >
      {/each}
      {#each project.meterMap as change (change.bar)}
        {@const selected =
          selection.current?.kind === 'meter' && selection.current.bar === change.bar}
        <button
          type="button"
          class="marker meter"
          class:selected
          style:left="{pxAtBeat(tempo.barToBeat(change.bar))}px"
          aria-pressed={selected}
          aria-label={`Time signature ${change.numerator}/${change.denominator} from bar ${change.bar + 1}`}
          onclick={() => selectMeter(change.bar)}
          data-testid="meter-marker">{change.numerator}/{change.denominator}</button
        >
      {/each}
    </div>

    {#each project.tracks as track (track.id)}
      <div class="header-cell">
        <TrackHeader {track} {project} />
      </div>
      <!-- Clicking empty lane space only clears the selection. -->
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="lane"
        class:silenced={!isAudible(track, project.tracks)}
        class:drop-target={dropTarget === track.id}
        style:--track-color={track.color}
        onclick={() => (selection.current = null)}
        ondragover={(e) => onDragOver(e, track)}
        ondragleave={() => (dropTarget = null)}
        ondrop={(e) => onDrop(e, track)}
        data-testid="track-lane"
      >
        {@render gridLines()}
        {#each track.clips as clip (clip.id)}
          <Clip
            {clip}
            trackId={track.id}
            asset={assetsById.get(clip.assetId)}
            startFrame={startFrames.get(clip.id) ?? 0}
            {pxPerFrame}
          />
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
    --tempo-lane-height: 36px;
    --row-height: 84px;

    position: relative;
    overflow: auto;
    background: var(--dw-bg);
  }

  .grid {
    position: relative;
    display: grid;
    grid-template-columns: var(--header-width) var(--lane-width);
    grid-auto-rows: var(--row-height);
    grid-template-rows: var(--ruler-height) var(--tempo-lane-height);
    width: max-content;
  }

  /* The header column stays put while the lanes scroll sideways, and the
     ruler row stays put while the tracks scroll vertically. */
  .corner,
  .tempo-header,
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

  .tempo-header,
  .tempo-lane {
    position: sticky;
    top: var(--ruler-height);
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .tempo-header {
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0 0.4rem;
  }

  .tempo-header button {
    padding: 0.15rem 0.45rem;
    font-size: 0.72rem;
  }

  .tempo-lane {
    z-index: 4;
  }

  .marker {
    position: absolute;
    height: 16px;
    padding: 0 4px 0 5px;
    border: 0;
    border-left: 2px solid var(--dw-text-dim);
    border-radius: 0 3px 3px 0;
    background: var(--dw-bg);
    font-family: var(--dw-mono);
    font-size: 0.66rem;
    line-height: 16px;
    color: var(--dw-text-dim);
    white-space: nowrap;
  }

  .marker.tempo {
    top: 1px;
  }

  .marker.meter {
    bottom: 1px;
  }

  .marker:hover,
  .marker.selected {
    border-left-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  /* Above the tempo header too: the Add track menu opens down over it. */
  .corner {
    z-index: 6;
    display: flex;
    align-items: center;
    padding: 0 0.4rem;
  }

  .ruler {
    z-index: 4;
    cursor: pointer;
    background-color: var(--dw-panel);
  }

  /* One per constant tempo-and-meter stretch; the ruler shows bar lines only. */
  .grid-lines {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
    background-image:
      linear-gradient(to right, var(--dw-border) 1px, transparent 1px),
      linear-gradient(to right, var(--dw-border-soft) 1px, transparent 1px);
    background-size:
      var(--bar-px) 100%,
      var(--beat-px) 100%;
    background-position-x: var(--phase-px);
  }

  .ruler .grid-lines {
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
