// Thin wrappers that turn UI intents into edits on the open session, so
// components don't each repeat "get the project, build the edit, apply it".

import {
  addMeterChange,
  addTempoPoint,
  addTrack,
  removeClip,
  removeMeterChange,
  removeTempoPoint,
  removeTrack,
  setTrackField,
  addEffect,
  chainOf,
  moveEffect,
  removeEffect,
  setEffectEnabled,
  setEffectParam,
  type EditableTrackField,
} from '../project/edits';
import { createEffect, MAX_CHAIN_EFFECTS, type EffectType } from '../effects/catalog';
import {
  createTrack,
  MAX_MAP_ENTRIES,
  type MeterChange,
  type Project,
  type TempoPoint,
  type Track,
  type TrackKind,
} from '../project/model';
import { TempoMap } from '../project/tempo';
import { sessionStore } from '../project/session-store.svelte';
import { selection } from './selection.svelte';

// Effects: `trackId` null means the master chain.

export function addEffectOfType(trackId: string | null, type: EffectType): void {
  const project = sessionStore.project;
  if (!project || chainOf(project, trackId).length >= MAX_CHAIN_EFFECTS) return;
  sessionStore.apply(addEffect(trackId, createEffect(type)));
}

export function deleteEffect(id: string): void {
  const project = sessionStore.project;
  if (project) sessionStore.apply(removeEffect(project, id));
}

/** Moves an effect to `to` in its chain; out-of-range targets do nothing. */
export function moveEffectTo(trackId: string | null, id: string, to: number): void {
  const project = sessionStore.project;
  if (!project) return;
  const chain = chainOf(project, trackId);
  const from = chain.findIndex((e) => e.id === id);
  if (from < 0 || to < 0 || to >= chain.length || to === from) return;
  sessionStore.apply(moveEffect(project, id, to));
}

export function updateEffectParam(id: string, param: string, value: number): void {
  const project = sessionStore.project;
  if (project) sessionStore.apply(setEffectParam(project, id, param, value));
}

export function toggleEffect(id: string, enabled: boolean): void {
  const project = sessionStore.project;
  if (project) sessionStore.apply(setEffectEnabled(project, id, enabled));
}

export function addTrackOfKind(kind: TrackKind): void {
  const project = sessionStore.project;
  if (project) sessionStore.apply(addTrack(createTrack(project, kind)));
}

export function deleteTrack(id: string): void {
  const project = sessionStore.project;
  if (project) sessionStore.apply(removeTrack(project, id));
}

export function updateTrack<K extends EditableTrackField>(
  id: string,
  field: K,
  value: Track[K],
): void {
  const project = sessionStore.project;
  if (project) sessionStore.apply(setTrackField(project, id, field, value));
}

/** Deletes the selected clip, tempo point or meter change, if any. Returns whether there was one. */
export function deleteSelection(): boolean {
  const project = sessionStore.project;
  const selected = selection.current;
  selection.current = null;
  if (!project || !selected) return false;
  // Undo may have removed the selected item since it was selected.
  switch (selected.kind) {
    case 'clip': {
      const track = project.tracks.find((t) => t.id === selected.trackId);
      if (!track?.clips.some((c) => c.id === selected.clipId)) return false;
      sessionStore.apply(removeClip(project, selected.trackId, selected.clipId));
      return true;
    }
    case 'tempo':
      // The first entry of each map can't be removed (the map would have no start).
      if (selected.beat === 0 || !project.tempoMap.some((t) => t.beat === selected.beat)) {
        return false;
      }
      sessionStore.apply(removeTempoPoint(project, selected.beat));
      return true;
    case 'meter':
      if (selected.bar === 0 || !project.meterMap.some((m) => m.bar === selected.bar)) {
        return false;
      }
      sessionStore.apply(removeMeterChange(project, selected.bar));
      return true;
  }
}

// The playhead is a whole frame, and seeking to a marker rounds the
// marker's beat to one, possibly landing up to half a frame before it. So
// "in effect at the playhead" compares frames, not beats: a marker counts
// as reached once its own frame is.

/** The tempo point in effect at `frame`: the selected one, if a tempo point is selected. */
export function tempoPointAt(project: Project, frame: number): TempoPoint {
  const selected = selection.current;
  if (selected?.kind === 'tempo') {
    const point = project.tempoMap.find((t) => t.beat === selected.beat);
    if (point) return point;
  }
  const map = TempoMap.of(project);
  return project.tempoMap.findLast(
    (t, i) => i === 0 || map.beatToFrame(t.beat, project.sampleRate) <= frame,
  )!;
}

/** The time signature in effect at `frame`: the selected one, if a meter change is selected. */
export function meterChangeAt(project: Project, frame: number): MeterChange {
  const selected = selection.current;
  if (selected?.kind === 'meter') {
    const change = project.meterMap.find((m) => m.bar === selected.bar);
    if (change) return change;
  }
  const map = TempoMap.of(project);
  return project.meterMap.findLast(
    (m, i) => i === 0 || map.beatToFrame(map.barToBeat(m.bar), project.sampleRate) <= frame,
  )!;
}

/**
 * Adds a tempo change at the grid beat nearest `frame`, copying the tempo
 * in effect there, and selects it. An existing point there is selected
 * instead. Does nothing when the map is full.
 */
export function addTempoAt(frame: number): void {
  const project = sessionStore.project;
  if (!project) return;
  const map = TempoMap.of(project);
  const beat = map.snapBeat(map.frameToBeat(frame, project.sampleRate));
  if (!project.tempoMap.some((t) => t.beat === beat)) {
    if (project.tempoMap.length >= MAX_MAP_ENTRIES) return;
    const { bpm } = project.tempoMap.findLast((t) => t.beat <= beat)!;
    sessionStore.apply(addTempoPoint({ beat, bpm }));
  }
  selection.current = { kind: 'tempo', beat };
}

/**
 * Adds a time-signature change on the bar line at or after `frame`,
 * copying the signature in effect there, and selects it. An existing
 * change there is selected instead. Does nothing when the map is full.
 */
export function addMeterAt(frame: number): void {
  const project = sessionStore.project;
  if (!project) return;
  const map = TempoMap.of(project);
  let bar = map.barAtOrAfter(map.frameToBeat(frame, project.sampleRate));
  // A playhead rounded just past a bar line is still on it.
  if (bar > 0 && map.beatToFrame(map.barToBeat(bar - 1), project.sampleRate) === frame) bar -= 1;
  if (!project.meterMap.some((m) => m.bar === bar)) {
    if (project.meterMap.length >= MAX_MAP_ENTRIES) return;
    const { numerator, denominator } = project.meterMap.findLast((m) => m.bar <= bar)!;
    sessionStore.apply(addMeterChange({ bar, numerator, denominator }));
  }
  selection.current = { kind: 'meter', bar };
}

/**
 * Standard mixer solo rule: when any track is soloed, only soloed tracks
 * are heard; a muted track is never heard, soloed or not.
 */
export function isAudible(track: Track, tracks: readonly Track[]): boolean {
  if (track.muted) return false;
  return track.soloed || !tracks.some((t) => t.soloed);
}

/** Pan as a mixer label: `L40`, `C`, `R100`. */
export function formatPan(pan: number): string {
  const percent = Math.round(Math.abs(pan) * 100);
  if (percent === 0) return 'C';
  return `${pan < 0 ? 'L' : 'R'}${percent}`;
}

/** Volume as a mixer label; the bottom of the fader is silence. */
export function formatVolume(db: number): string {
  if (db <= -60) return '−∞ dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}
