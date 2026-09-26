<script lang="ts">
  // The loop region's strip above the ruler (ADR-0015 §1). Dragging on
  // empty strip draws a region, dragging the region moves it, dragging an
  // edge resizes it, and clicking it switches Loop. Positions snap to the
  // beat grid while Snap is on; Alt ignores it. Like a clip drag, the
  // region is previewed while dragging and changes the project once, on
  // release; Escape cancels. Locked while recording.
  //
  // Orange while Loop is on, red while Punch is on, grey with both off.
  import ContextMenu, { type MenuItem } from '../ui/ContextMenu.svelte';
  import { recording } from '../audio/recording.svelte';
  import type { LoopRegion, Project } from '../project/model';
  import type { TempoMap } from '../project/tempo';
  import { setLoopRegionTo, toggleLoop, togglePunch } from './actions';
  import { snap } from './snap.svelte';

  let { project, tempo, pxPerSecond }: { project: Project; tempo: TempoMap; pxPerSecond: number } =
    $props();

  /** Pointer travel before a press becomes a drag, as for clips. */
  const DRAG_THRESHOLD_PX = 4;
  /** How far inside the region an edge can be grabbed. */
  const EDGE_PX = 6;
  /** The shortest region the strip makes (validation only needs `end > start`). */
  const MIN_BEATS = 1;

  type Mode = 'draw' | 'move' | 'start' | 'end';

  interface Drag {
    mode: Mode;
    x: number;
    /** The beat under the press, and the region when it started. */
    beat: number;
    from: LoopRegion | null;
    started: boolean;
  }

  let drag: Drag | null = null;
  let preview = $state<LoopRegion | null>(null);
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  let strip = $state<HTMLDivElement>();
  /** What a press would do here, for the cursor. */
  let hoverMode = $state<Mode>('draw');

  const region = $derived(preview ?? project.loop);
  const pxAt = (beat: number) => tempo.beatToSeconds(beat) * pxPerSecond;
  const locked = $derived(recording.active);

  function beatAt(clientX: number): number {
    const x = clientX - strip!.getBoundingClientRect().left;
    return tempo.secondsToBeat(Math.max(0, x) / pxPerSecond);
  }

  function snapped(beat: number, event: PointerEvent): number {
    return snap.enabled && !event.altKey ? tempo.snapBeat(beat) : Math.max(0, beat);
  }

  function modeAt(clientX: number): Mode {
    const loop = project.loop;
    if (!loop) return 'draw';
    const left = strip!.getBoundingClientRect().left;
    const [start, end] = [left + pxAt(loop.startBeat), left + pxAt(loop.endBeat)];
    if (clientX < start || clientX > end) return 'draw';
    // A narrow region is all edge; its middle still moves it.
    const edge = Math.min(EDGE_PX, (end - start) / 3);
    if (clientX <= start + edge) return 'start';
    if (clientX >= end - edge) return 'end';
    return 'move';
  }

  function onPress(event: PointerEvent): void {
    if (event.button !== 0 || locked) return;
    menu = null;
    const mode = modeAt(event.clientX);
    drag = {
      mode,
      x: event.clientX,
      beat: beatAt(event.clientX),
      from: project.loop && { ...project.loop },
      started: false,
    };
    addEventListener('pointermove', onMove);
    addEventListener('pointerup', onRelease);
    addEventListener('pointercancel', stop);
    addEventListener('keydown', onKey, true);
  }

  function onMove(event: PointerEvent): void {
    if (!drag) return;
    if (!drag.started && Math.abs(event.clientX - drag.x) < DRAG_THRESHOLD_PX) return;
    drag.started = true;
    const beat = beatAt(event.clientX);
    const { from } = drag;
    switch (drag.mode) {
      case 'draw': {
        const [a, b] = [snapped(drag.beat, event), snapped(beat, event)];
        preview = { startBeat: Math.min(a, b), endBeat: Math.max(a, b) };
        break;
      }
      case 'move': {
        const length = from!.endBeat - from!.startBeat;
        const startBeat = snapped(Math.max(0, from!.startBeat + beat - drag.beat), event);
        preview = { startBeat, endBeat: startBeat + length };
        break;
      }
      case 'start':
        preview = {
          startBeat: Math.min(snapped(beat, event), from!.endBeat - MIN_BEATS),
          endBeat: from!.endBeat,
        };
        break;
      case 'end':
        preview = {
          startBeat: from!.startBeat,
          endBeat: Math.max(snapped(beat, event), from!.startBeat + MIN_BEATS),
        };
        break;
    }
    if (preview.startBeat < 0) preview = null; // a short region near 0; keep the old one
  }

  function onRelease(): void {
    const ended = drag;
    const result = preview;
    stop();
    if (!ended) return;
    if (!ended.started) {
      // A click on the region switches Loop; on empty strip it does nothing.
      if (ended.mode !== 'draw') toggleLoop();
      return;
    }
    if (result && result.endBeat - result.startBeat >= MIN_BEATS - 1e-9) setLoopRegionTo(result);
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !drag) return;
    event.stopPropagation();
    event.preventDefault();
    stop();
  }

  function stop(): void {
    drag = null;
    preview = null;
    removeEventListener('pointermove', onMove);
    removeEventListener('pointerup', onRelease);
    removeEventListener('pointercancel', stop);
    removeEventListener('keydown', onKey, true);
  }

  $effect(() => stop); // on unmount

  function onMenu(event: MouseEvent): void {
    event.preventDefault();
    if (!project.loop) return;
    menu = {
      x: event.clientX,
      y: event.clientY,
      items: [
        {
          label: project.loopEnabled ? 'Loop off' : 'Loop on',
          shortcut: 'L',
          disabled: locked,
          run: toggleLoop,
        },
        {
          label: project.punchEnabled ? 'Punch off' : 'Punch on',
          shortcut: 'P',
          disabled: locked,
          run: togglePunch,
        },
        {
          label: 'Clear loop region',
          disabled: locked,
          danger: true,
          run: () => setLoopRegionTo(null),
        },
      ],
    };
  }
</script>

<!-- Mouse-only by design: the keyboard switches Loop and Punch with L and P. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={strip}
  class="loop-strip"
  class:locked
  data-cursor={hoverMode}
  onpointerdown={onPress}
  onpointermove={(e) => (hoverMode = drag ? hoverMode : modeAt(e.clientX))}
  oncontextmenu={onMenu}
  title={locked ? 'Can’t change the loop while recording' : 'Drag to set the loop region'}
  data-testid="loop-strip"
>
  {#if region}
    <div
      class="region"
      class:loop={project.loopEnabled}
      class:punch={project.punchEnabled}
      style:left="{pxAt(region.startBeat)}px"
      style:width="{pxAt(region.endBeat) - pxAt(region.startBeat)}px"
      title={locked
        ? 'Can’t change the loop while recording'
        : 'Click to switch Loop; drag to move, drag an edge to resize'}
      data-testid="loop-region"
      data-start-beat={region.startBeat}
      data-end-beat={region.endBeat}
    ></div>
  {/if}
</div>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menu.items}
    label="Loop region"
    onclose={() => (menu = null)}
  />
{/if}

<style>
  /* The timeline's top row: it stays put while the tracks scroll. */
  .loop-strip {
    position: sticky;
    top: 0;
    z-index: 4;
    height: 100%;
    background: var(--dw-panel);
    cursor: crosshair;
  }

  .loop-strip[data-cursor='move'] {
    cursor: grab;
  }

  .loop-strip[data-cursor='start'],
  .loop-strip[data-cursor='end'] {
    cursor: ew-resize;
  }

  .loop-strip.locked {
    cursor: not-allowed;
  }

  .region {
    position: absolute;
    top: 2px;
    bottom: 2px;
    border-radius: 2px;
    background: color-mix(in srgb, var(--dw-text-dim) 45%, transparent);
    pointer-events: none;
  }

  .region.loop {
    background: color-mix(in srgb, var(--dw-warn) 75%, transparent);
  }

  .region.punch {
    background: color-mix(in srgb, var(--dw-danger) 75%, transparent);
  }
</style>
