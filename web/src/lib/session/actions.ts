// Thin wrappers that turn UI intents into edits on the open session, so
// components don't each repeat "get the project, build the edit, apply it".

import { addTrack, removeTrack, setTrackField, type EditableTrackField } from '../project/edits';
import { createTrack, type Track, type TrackKind } from '../project/model';
import { sessionStore } from '../project/session-store.svelte';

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
