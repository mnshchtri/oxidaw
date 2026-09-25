// Edit constructors — the only way the UI changes a project (see
// history.svelte.ts). Each edit is granular and addresses tracks by id, per
// ADR-0007, so it can later be re-targeted to CRDT operations (M8).

import type { Edit } from './history.svelte';
import type { Asset, Clip, MeterChange, Project, TempoPoint, TimeSignature, Track } from './model';

function trackById(project: Project, id: string): Track {
  const track = project.tracks.find((t) => t.id === id);
  // A missing track here means the undo stack and the project disagree,
  // which is a bug, not a user error — fail loudly.
  if (!track) throw new Error(`no track ${id}`);
  return track;
}

export function addTrack(track: Track): Edit {
  return {
    label: `Add ${track.name}`,
    apply: (p) => {
      p.tracks.push({ ...track });
    },
    revert: (p) => {
      p.tracks = p.tracks.filter((t) => t.id !== track.id);
    },
  };
}

/** A deep, plain copy — tracks hold arrays (clips), and the live project is a Svelte proxy. */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function removeTrack(project: Project, id: string): Edit {
  const snapshot = copy(trackById(project, id));
  let index = -1;
  return {
    label: `Delete ${snapshot.name}`,
    apply: (p) => {
      index = p.tracks.findIndex((t) => t.id === id);
      p.tracks = p.tracks.filter((t) => t.id !== id);
    },
    revert: (p) => {
      p.tracks.splice(index, 0, copy(snapshot));
    },
  };
}

/**
 * Adds an imported file and its first clip in one undo step. Undo leaves
 * the asset's bytes in OPFS; they're cleaned up the next time the session
 * opens without a clip that uses them (ADR-0009 §1).
 */
export function importClip(asset: Asset, trackId: string, clip: Clip): Edit {
  return {
    label: `Import ${asset.name}`,
    apply: (p) => {
      if (!p.assets.some((a) => a.id === asset.id)) p.assets.push({ ...asset });
      trackById(p, trackId).clips.push({ ...clip });
    },
    revert: (p) => {
      const track = trackById(p, trackId);
      track.clips = track.clips.filter((c) => c.id !== clip.id);
      p.assets = p.assets.filter((a) => a.id !== asset.id);
    },
  };
}

/** Deletes a clip. Its asset stays in the project, so undo can bring the clip back. */
export function removeClip(project: Project, trackId: string, clipId: string): Edit {
  const track = trackById(project, trackId);
  const index = track.clips.findIndex((c) => c.id === clipId);
  if (index < 0) throw new Error(`no clip ${clipId} on track ${trackId}`);
  const snapshot = copy(track.clips[index]);
  return {
    label: 'Delete clip',
    apply: (p) => {
      const t = trackById(p, trackId);
      t.clips = t.clips.filter((c) => c.id !== clipId);
    },
    revert: (p) => {
      trackById(p, trackId).clips.splice(index, 0, copy(snapshot));
    },
  };
}

/** Fields a track edit may change. `id` and `kind` are fixed for a track's lifetime; clips have their own edits. */
export type EditableTrackField = Exclude<keyof Track, 'id' | 'kind' | 'clips'>;

const TRACK_FIELD_LABELS: Record<EditableTrackField, string> = {
  name: 'Rename track',
  color: 'Change track color',
  volumeDb: 'Change volume',
  pan: 'Change pan',
  muted: 'Toggle mute',
  soloed: 'Toggle solo',
};

// `K extends EditableTrackField` plus `Track[K]` ties the value's type to
// the field: setTrackField(p, id, 'pan', true) is a compile error.
export function setTrackField<K extends EditableTrackField>(
  project: Project,
  id: string,
  field: K,
  value: Track[K],
): Edit {
  const before = trackById(project, id)[field];
  return {
    label: TRACK_FIELD_LABELS[field],
    mergeKey: `track:${id}:${field}`,
    apply: (p) => {
      trackById(p, id)[field] = value;
    },
    revert: (p) => {
      trackById(p, id)[field] = before;
    },
  };
}

export function renameProject(project: Project, name: string): Edit {
  const before = project.name;
  return {
    label: 'Rename project',
    apply: (p) => {
      p.name = name;
    },
    revert: (p) => {
      p.name = before;
    },
  };
}

// Tempo and meter entries are keyed by position (ADR-0010 §1): a tempo
// point by its beat, a meter change by its bar. The first entry of each map
// (at 0) always exists and can be changed but not removed.

function tempoIndex(p: Project, beat: number): number {
  const index = p.tempoMap.findIndex((t) => t.beat === beat);
  if (index < 0) throw new Error(`no tempo point at beat ${beat}`);
  return index;
}

function meterIndex(p: Project, bar: number): number {
  const index = p.meterMap.findIndex((m) => m.bar === bar);
  if (index < 0) throw new Error(`no meter change at bar ${bar}`);
  return index;
}

/** Inserts keeping the map sorted by `key`. */
function insertSorted<T>(items: T[], item: T, key: (t: T) => number): void {
  const at = items.findIndex((t) => key(t) > key(item));
  items.splice(at < 0 ? items.length : at, 0, item);
}

/** Changes the tempo of the point at `beat`. */
export function setTempo(project: Project, beat: number, bpm: number): Edit {
  const before = project.tempoMap[tempoIndex(project, beat)].bpm;
  return {
    label: 'Change tempo',
    mergeKey: `tempo:${beat}`,
    apply: (p) => {
      p.tempoMap[tempoIndex(p, beat)].bpm = bpm;
    },
    revert: (p) => {
      p.tempoMap[tempoIndex(p, beat)].bpm = before;
    },
  };
}

export function addTempoPoint(point: TempoPoint): Edit {
  return {
    label: 'Add tempo change',
    apply: (p) => {
      insertSorted(p.tempoMap, { ...point }, (t) => t.beat);
    },
    revert: (p) => {
      p.tempoMap.splice(tempoIndex(p, point.beat), 1);
    },
  };
}

export function removeTempoPoint(project: Project, beat: number): Edit {
  if (beat === 0) throw new Error('the first tempo point cannot be removed');
  const snapshot = { ...project.tempoMap[tempoIndex(project, beat)] };
  return {
    label: 'Delete tempo change',
    apply: (p) => {
      p.tempoMap.splice(tempoIndex(p, beat), 1);
    },
    revert: (p) => {
      insertSorted(p.tempoMap, { ...snapshot }, (t) => t.beat);
    },
  };
}

/** Changes the time signature that starts at `bar`. */
export function setTimeSignature(project: Project, bar: number, ts: TimeSignature): Edit {
  const { numerator, denominator } = project.meterMap[meterIndex(project, bar)];
  return {
    label: 'Change time signature',
    apply: (p) => {
      Object.assign(p.meterMap[meterIndex(p, bar)], {
        numerator: ts.numerator,
        denominator: ts.denominator,
      });
    },
    revert: (p) => {
      Object.assign(p.meterMap[meterIndex(p, bar)], { numerator, denominator });
    },
  };
}

export function addMeterChange(change: MeterChange): Edit {
  return {
    label: 'Add time signature change',
    apply: (p) => {
      insertSorted(p.meterMap, { ...change }, (m) => m.bar);
    },
    revert: (p) => {
      p.meterMap.splice(meterIndex(p, change.bar), 1);
    },
  };
}

export function removeMeterChange(project: Project, bar: number): Edit {
  if (bar === 0) throw new Error('the first time signature cannot be removed');
  const snapshot = { ...project.meterMap[meterIndex(project, bar)] };
  return {
    label: 'Delete time signature change',
    apply: (p) => {
      p.meterMap.splice(meterIndex(p, bar), 1);
    },
    revert: (p) => {
      insertSorted(p.meterMap, { ...snapshot }, (m) => m.bar);
    },
  };
}
