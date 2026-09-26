// Edit constructors — the only way the UI changes a project (see
// history.svelte.ts). Each edit is granular and addresses tracks by id, per
// ADR-0007, so it can later be re-targeted to CRDT operations (M8).

import { effectType } from '../effects/catalog';
import type { Edit } from './history.svelte';
import type {
  Asset,
  Clip,
  EffectInstance,
  MeterChange,
  Project,
  TempoPoint,
  TimeSignature,
  Track,
} from './model';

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

/** One recorded take: its new asset and the clip that places it. */
export interface Take {
  asset: Asset;
  trackId: string;
  clip: Clip;
}

/**
 * Adds the takes of one recording — a clip and an asset per armed track —
 * in one undo step (ADR-0012 §4). Like an import, undo leaves the files in
 * OPFS until the next session open cleans them up.
 */
export function recordTakes(takes: Take[]): Edit {
  return {
    label: takes.length === 1 ? `Record ${takes[0].asset.name}` : `Record ${takes.length} takes`,
    apply: (p) => {
      for (const { asset, trackId, clip } of takes) {
        p.assets.push({ ...asset });
        trackById(p, trackId).clips.push({ ...clip });
      }
    },
    revert: (p) => {
      const assets = new Set(takes.map((t) => t.asset.id));
      for (const { trackId, clip } of takes) {
        const track = trackById(p, trackId);
        track.clips = track.clips.filter((c) => c.id !== clip.id);
      }
      p.assets = p.assets.filter((a) => !assets.has(a.id));
    },
  };
}

/** "Guitar take 3": one more than the highest take number already in the project. */
export function nextTakeName(project: Pick<Project, 'assets'>, trackName: string): string {
  const prefix = `${trackName} take `;
  let highest = 0;
  for (const asset of project.assets) {
    if (!asset.name.startsWith(prefix)) continue;
    const n = Number(asset.name.slice(prefix.length));
    if (Number.isInteger(n) && n > highest) highest = n;
  }
  return `${prefix}${highest + 1}`;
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

/** Fields a track edit may change. `id` and `kind` are fixed for a track's lifetime; clips and effects have their own edits. */
export type EditableTrackField = Exclude<keyof Track, 'id' | 'kind' | 'clips' | 'effects'>;

const TRACK_FIELD_LABELS: Record<EditableTrackField, string> = {
  name: 'Rename track',
  color: 'Change track color',
  volumeDb: 'Change volume',
  pan: 'Change pan',
  muted: 'Toggle mute',
  soloed: 'Toggle solo',
  input: 'Change track input',
  monitor: 'Toggle input monitoring',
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

// Effects (ADR-0011 §6). A chain belongs to a track, or to the master when
// `trackId` is `null`. After it is added, an effect is found by its id in
// whichever chain holds it, so the rack never has to pass the owner along.

/** The chain of track `trackId`, or the master chain for `null`. */
export function chainOf(project: Project, trackId: string | null): EffectInstance[] {
  return trackId === null ? project.masterEffects : trackById(project, trackId).effects;
}

function locateEffect(p: Project, id: string): { chain: EffectInstance[]; index: number } {
  for (const chain of [p.masterEffects, ...p.tracks.map((t) => t.effects)]) {
    const index = chain.findIndex((e) => e.id === id);
    if (index >= 0) return { chain, index };
  }
  throw new Error(`no effect ${id}`);
}

function effectName(effect: EffectInstance): string {
  return effectType(effect.type)?.name ?? effect.type;
}

/** Appends `effect` to a chain. */
export function addEffect(trackId: string | null, effect: EffectInstance): Edit {
  return {
    label: `Add ${effectName(effect)}`,
    apply: (p) => {
      chainOf(p, trackId).push(copy(effect));
    },
    revert: (p) => {
      const { chain, index } = locateEffect(p, effect.id);
      chain.splice(index, 1);
    },
  };
}

export function removeEffect(project: Project, id: string): Edit {
  const { chain, index } = locateEffect(project, id);
  const snapshot = copy(chain[index]);
  // Which chain it was in: the master, or the track whose chain it is.
  const owner = project.tracks.find((t) => t.effects === chain)?.id ?? null;
  return {
    label: `Remove ${effectName(snapshot)}`,
    apply: (p) => {
      const found = locateEffect(p, id);
      found.chain.splice(found.index, 1);
    },
    revert: (p) => {
      chainOf(p, owner).splice(index, 0, copy(snapshot));
    },
  };
}

/** Moves an effect to position `to` within its chain. */
export function moveEffect(project: Project, id: string, to: number): Edit {
  const from = locateEffect(project, id).index;
  const move = (p: Project, target: number) => {
    const { chain, index } = locateEffect(p, id);
    const [effect] = chain.splice(index, 1);
    chain.splice(target, 0, effect);
  };
  return {
    label: 'Move effect',
    apply: (p) => move(p, to),
    revert: (p) => move(p, from),
  };
}

/** Sets one parameter. A slider drag merges into one undo step per effect and parameter. */
export function setEffectParam(project: Project, id: string, param: string, value: number): Edit {
  const { chain, index } = locateEffect(project, id);
  const before = chain[index].params[param];
  const set = (p: Project, v: number) => {
    const found = locateEffect(p, id);
    found.chain[found.index].params[param] = v;
  };
  return {
    label: `Change ${effectName(chain[index])}`,
    mergeKey: `fx:${id}:${param}`,
    apply: (p) => set(p, value),
    revert: (p) => set(p, before),
  };
}

/** Enables or bypasses an effect. */
export function setEffectEnabled(project: Project, id: string, enabled: boolean): Edit {
  const { chain, index } = locateEffect(project, id);
  const before = chain[index].enabled;
  const set = (p: Project, v: boolean) => {
    const found = locateEffect(p, id);
    found.chain[found.index].enabled = v;
  };
  return {
    label: `${enabled ? 'Enable' : 'Bypass'} ${effectName(chain[index])}`,
    apply: (p) => set(p, enabled),
    revert: (p) => set(p, before),
  };
}
