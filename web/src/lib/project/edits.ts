// Edit constructors — the only way the UI changes a project (see
// history.svelte.ts). Each edit is granular and addresses tracks by id, per
// ADR-0007, so it can later be re-targeted to CRDT operations (M8).

import type { Edit } from './history.svelte';
import type { Asset, Clip, Project, TimeSignature, Track } from './model';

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

export function setTempo(project: Project, bpm: number): Edit {
  const before = project.tempoBpm;
  return {
    label: 'Change tempo',
    mergeKey: 'project:tempo',
    apply: (p) => {
      p.tempoBpm = bpm;
    },
    revert: (p) => {
      p.tempoBpm = before;
    },
  };
}

export function setTimeSignature(project: Project, ts: TimeSignature): Edit {
  const before = { ...project.timeSignature };
  return {
    label: 'Change time signature',
    apply: (p) => {
      p.timeSignature = { ...ts };
    },
    revert: (p) => {
      p.timeSignature = { ...before };
    },
  };
}
