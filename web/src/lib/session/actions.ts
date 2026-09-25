// Thin wrappers that turn UI intents into edits on the open session, so
// components don't each repeat "get the project, build the edit, apply it".

import {
  addTrack,
  removeClip,
  removeTrack,
  setTrackField,
  type EditableTrackField,
} from '../project/edits';
import {
  createTrack,
  secondsPerBar,
  type Project,
  type Track,
  type TrackKind,
} from '../project/model';
import { sessionStore } from '../project/session-store.svelte';
import { selection } from './selection.svelte';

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

/** Deletes the selected clip, if any. Returns whether there was one. */
export function deleteSelectedClip(): boolean {
  const project = sessionStore.project;
  const selected = selection.clip;
  selection.clip = null;
  if (!project || !selected) return false;
  const track = project.tracks.find((t) => t.id === selected.trackId);
  // Undo may have removed the clip since it was selected.
  if (!track?.clips.some((c) => c.id === selected.clipId)) return false;
  sessionStore.apply(removeClip(project, selected.trackId, selected.clipId));
  return true;
}

/** Project frames per beat (clip positions are frames at the project rate). */
export function framesPerBeat(project: Project): number {
  return (secondsPerBar(project) / project.timeSignature.numerator) * project.sampleRate;
}

/** `frame` moved to the nearest beat, as a whole frame. */
export function snapToBeat(frame: number, project: Project): number {
  const beat = framesPerBeat(project);
  return Math.max(0, Math.round(Math.round(frame / beat) * beat));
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
