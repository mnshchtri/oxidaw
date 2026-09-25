// Project document model, schema v1 — the TypeScript mirror of
// crates/oxidaw-project/src/lib.rs (docs/adr/0008). The Rust crate owns the
// format; this file must stay in step with it. model.test.ts loads the same
// golden fixture (crates/oxidaw-project/tests/fixtures/project-v1.json) the
// Rust tests do, so a change on one side only fails CI.

export const SCHEMA_VERSION = 1;
export const TEMPO_RANGE_BPM = [20, 999] as const;
/** The bottom of the range means silence (−∞ dB), not literally −60 dB. */
export const VOLUME_RANGE_DB = [-60, 6] as const;
export const MAX_NAME_CHARS = 100;
export const TIME_SIGNATURE_DENOMINATORS = [1, 2, 4, 8, 16, 32] as const;

export type TrackKind = 'audio' | 'instrument' | 'drumMachine';

export interface TimeSignature {
  numerator: number;
  denominator: number;
}

export interface Track {
  id: string;
  name: string;
  kind: TrackKind;
  /** `#rrggbb` */
  color: string;
  volumeDb: number;
  /** −1 (left) … +1 (right). */
  pan: number;
  muted: boolean;
  soloed: boolean;
}

export interface Project {
  schemaVersion: number;
  id: string;
  name: string;
  createdAtMs: number;
  updatedAtMs: number;
  tempoBpm: number;
  timeSignature: TimeSignature;
  sampleRate: number;
  /** Display order, top to bottom. Always address tracks by `id`, never by index (ADR-0007). */
  tracks: Track[];
}

export interface TrackKindInfo {
  label: string;
  description: string;
  defaultName: string;
}

export const TRACK_KINDS: Record<TrackKind, TrackKindInfo> = {
  audio: {
    label: 'Voice / Audio',
    description: 'Record a microphone or instrument, or import audio files.',
    defaultName: 'Audio',
  },
  instrument: {
    label: 'Instrument',
    description: 'Play a virtual instrument from a MIDI keyboard or the piano roll.',
    defaultName: 'Instrument',
  },
  drumMachine: {
    label: 'Drum Machine',
    description: 'Program beats on a step sequencer.',
    defaultName: 'Drums',
  },
};

/** Track colors, cycled in creation order. */
export const TRACK_COLORS = [
  '#ffb020',
  '#4f8cff',
  '#2fd9c4',
  '#ff4f9a',
  '#a78bfa',
  '#4ade80',
  '#f97316',
  '#38bdf8',
] as const;

export interface NewProjectOptions {
  name: string;
  tempoBpm: number;
  timeSignature: TimeSignature;
  sampleRate: number;
}

export const DEFAULT_PROJECT_OPTIONS: NewProjectOptions = {
  name: 'Untitled project',
  tempoBpm: 120,
  timeSignature: { numerator: 4, denominator: 4 },
  sampleRate: 48_000,
};

export function createProject(options: NewProjectOptions, now = Date.now()): Project {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: crypto.randomUUID(),
    name: options.name.trim(),
    createdAtMs: now,
    updatedAtMs: now,
    tempoBpm: options.tempoBpm,
    timeSignature: { ...options.timeSignature },
    sampleRate: options.sampleRate,
    tracks: [],
  };
}

/** A new track of `kind`, named and colored so it's distinguishable from the project's existing tracks. */
export function createTrack(project: Project, kind: TrackKind): Track {
  const base = TRACK_KINDS[kind].defaultName;
  const sameKind = project.tracks.filter((t) => t.kind === kind).length;
  return {
    id: crypto.randomUUID(),
    name: sameKind === 0 ? base : `${base} ${sameKind + 1}`,
    kind,
    color: TRACK_COLORS[project.tracks.length % TRACK_COLORS.length],
    volumeDb: 0,
    pan: 0,
    muted: false,
    soloed: false,
  };
}

/** Mirrors `Project::validate` in Rust. Returns the first problem found, or `null` if valid. */
export function validateProject(p: Project): string | null {
  if (p.schemaVersion !== SCHEMA_VERSION) return `schemaVersion must be ${SCHEMA_VERSION}`;
  const nameError = validateName('project name', p.name);
  if (nameError) return nameError;
  if (!inRange(p.tempoBpm, TEMPO_RANGE_BPM)) return `tempo ${p.tempoBpm} out of range`;
  const { numerator, denominator } = p.timeSignature;
  if (!Number.isInteger(numerator) || numerator < 1 || numerator > 32) {
    return `time signature numerator ${numerator} outside 1..32`;
  }
  if (!(TIME_SIGNATURE_DENOMINATORS as readonly number[]).includes(denominator)) {
    return `time signature denominator ${denominator} is not a power of two ≤ 32`;
  }
  if (!Number.isInteger(p.sampleRate) || p.sampleRate < 8_000 || p.sampleRate > 384_000) {
    return `sample rate ${p.sampleRate} out of range`;
  }
  if (p.updatedAtMs < p.createdAtMs) return 'updatedAtMs is earlier than createdAtMs';

  const seen = new Set<string>();
  for (const t of p.tracks) {
    if (seen.has(t.id)) return `duplicate track id ${t.id}`;
    seen.add(t.id);
    const trackNameError = validateName('track name', t.name);
    if (trackNameError) return trackNameError;
    if (!(t.kind in TRACK_KINDS)) return `track ${t.id} has unknown kind ${t.kind}`;
    if (!/^#[0-9a-fA-F]{6}$/.test(t.color)) return `track ${t.id} color is not #rrggbb`;
    if (!inRange(t.volumeDb, VOLUME_RANGE_DB)) return `track ${t.id} volume out of range`;
    if (!inRange(t.pan, [-1, 1])) return `track ${t.id} pan out of range`;
  }
  return null;
}

export function validateName(what: string, name: string): string | null {
  if (name.trim() === '') return `${what} is empty`;
  // Spread counts code points, matching Rust's `chars().count()`; `.length`
  // would count UTF-16 units and disagree for emoji and some scripts.
  if ([...name].length > MAX_NAME_CHARS)
    return `${what} is longer than ${MAX_NAME_CHARS} characters`;
  return null;
}

function inRange(v: number, [lo, hi]: readonly [number, number]): boolean {
  // Comparisons with NaN are false, so NaN is rejected here too.
  return v >= lo && v <= hi;
}

/** Seconds per bar at the project tempo, treating the tempo as quarter-note BPM. */
export function secondsPerBar(p: Pick<Project, 'tempoBpm' | 'timeSignature'>): number {
  const quarterNotesPerBar = (p.timeSignature.numerator * 4) / p.timeSignature.denominator;
  return (quarterNotesPerBar * 60) / p.tempoBpm;
}
