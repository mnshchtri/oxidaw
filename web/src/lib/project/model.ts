// Project document model, schema v9 — the TypeScript mirror of
// crates/oxidaw-project/src/lib.rs (docs/adr/0008–0019). The Rust crate
// owns the format; this file must stay in step with it. model.test.ts loads
// the same golden fixtures (crates/oxidaw-project/tests/fixtures/) the Rust
// tests do, so a change on one side only fails CI.

import { fillDefaults, validateChain, type EffectInstance } from '../effects/catalog';

export type { EffectInstance } from '../effects/catalog';

export const SCHEMA_VERSION = 9;
export const TEMPO_RANGE_BPM = [20, 999] as const;
/** Maximum entries in each of `tempoMap` and `meterMap`. */
export const MAX_MAP_ENTRIES = 1024;
/** The bottom of the range means silence (−∞ dB), not literally −60 dB. */
export const VOLUME_RANGE_DB = [-60, 6] as const;
/** Clip gain (ADR-0016 §1); as with volume, the bottom means silence. */
export const CLIP_GAIN_RANGE_DB = [-60, 12] as const;
/** A new clip's fades and gain: none, and 0 dB. */
export const CLIP_LEVEL_DEFAULTS = { fadeInFrames: 0, fadeOutFrames: 0, gainDb: 0 } as const;
export const MAX_NAME_CHARS = 100;
export const TIME_SIGNATURE_DENOMINATORS = [1, 2, 4, 8, 16, 32] as const;

export type TrackKind = 'audio' | 'instrument' | 'drumMachine';

/** Which interface inputs an audio track records and monitors (ADR-0012 §5). */
export type TrackInput = 'in1' | 'in2' | 'stereo';
export const TRACK_INPUTS: Record<TrackInput, string> = {
  in1: 'In 1',
  in2: 'In 2',
  stereo: 'In 1+2',
};

export interface TimeSignature {
  numerator: number;
  denominator: number;
}

/** A tempo that holds from `beat` (quarter notes from the start) until the next point. */
export interface TempoPoint {
  beat: number;
  /** Quarter-note beats per minute. */
  bpm: number;
}

/** A time signature that holds from the start of `bar` (0-based) until the next change. */
export interface MeterChange extends TimeSignature {
  bar: number;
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
  /** Clips on this track, in no particular order. Only audio tracks have any. */
  clips: Clip[];
  /** Insert effects, pre-fader, in processing order (ADR-0011). */
  effects: EffectInstance[];
  /** The input this track records (ADR-0012). */
  input: TrackInput;
  /** Whether the input is heard through this track, with its effects, while it's armed. */
  monitor: boolean;
}

/** One imported audio file. Its original bytes live in OPFS (ADR-0009), not in the document. */
export interface Asset {
  id: string;
  name: string;
  /** Kept for its extension, a decoder hint. */
  fileName: string;
  /** As the browser reported it; may be empty. */
  mimeType: string;
  sizeBytes: number;
  /** The file's own rate, before resampling to the project rate. */
  sourceSampleRate: number;
  /** 1 or 2 after decoding (extra channels are dropped). */
  channels: number;
  /** Length in frames at the *project* sample rate. */
  frames: number;
}

/**
 * A region of an asset on an audio track's timeline. Its start is musical
 * (quarter-note beats — it stays on its beat when the tempo changes); its
 * content is in frames at the project rate, since audio isn't stretched.
 */
/** One played note, inside a note clip (ADR-0019 §1). */
export interface Note {
  id: string;
  /** MIDI pitch, 0 (C−1) to 127 (G9). */
  pitch: number;
  /** Where the note starts on its track's timeline, in quarter-note beats. */
  startBeat: number;
  /** How long it is held, in quarter-note beats; never 0. */
  lengthBeats: number;
  /** Loudness in 0.0 to 1.0, mapped to gain on the way to the audio path. */
  velocity: number;
}

/**
 * A region on a track's timeline: either a piece of an asset on an audio
 * track, or a group of notes on a MIDI track (ADR-0019 §1); never both, and
 * never neither. `assetId` is absent on a note clip, and `notes` is absent on
 * an audio clip, so the document doesn't carry empty arrays or nulls.
 */
export interface Clip {
  id: string;
  /** The asset this clip plays; absent for a note clip. */
  assetId?: string;
  startBeat: number;
  offsetFrames: number;
  lengthFrames: number;
  /** Label shown on the clip; absent shows the asset's name (ADR-0013 §3). */
  name?: string;
  /** A muted clip doesn't play, and doesn't hide the clips under it. */
  muted: boolean;
  /** The take lane it's drawn in when its track is expanded (ADR-0015 §4); display only. */
  lane: number;
  /** Fade lengths from the start and before the end (ADR-0016 §1); together at most `lengthFrames`. */
  fadeInFrames: number;
  fadeOutFrames: number;
  /** Clip gain in dB, within `CLIP_GAIN_RANGE_DB`. */
  gainDb: number;
  /** The notes this clip plays, or absent for an audio clip. */
  notes?: Note[];
}

/**
 * Whether the clip plays an asset, which every audio-track reader needs to
 * narrow before it can touch `assetId` (ADR-0019 §1). A note clip is the
 * other kind, and has no asset to look up.
 */
export function isAudioClip(clip: Clip): clip is Clip & { assetId: string } {
  return clip.assetId !== undefined;
}

/** A stretch of the song in quarter-note beats (ADR-0015 §1). */
export interface LoopRegion {
  startBeat: number;
  endBeat: number;
}

export interface Project {
  schemaVersion: number;
  id: string;
  name: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** Tempo changes from beat 0 onwards, sorted (ADR-0010). */
  tempoMap: TempoPoint[];
  /** Time signature changes from bar 0 onwards, sorted (ADR-0010). */
  meterMap: MeterChange[];
  sampleRate: number;
  /** Display order, top to bottom. Always address tracks by `id`, never by index (ADR-0007). */
  tracks: Track[];
  assets: Asset[];
  /** The master chain, in processing order (ADR-0011). */
  masterEffects: EffectInstance[];
  /** The region Loop and Punch use; `null` until one is drawn (ADR-0015). */
  loop: LoopRegion | null;
  /** Playback repeats the loop region. */
  loopEnabled: boolean;
  /** Recording keeps only what's inside the loop region. */
  punchEnabled: boolean;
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
    tempoMap: [{ beat: 0, bpm: options.tempoBpm }],
    meterMap: [{ bar: 0, ...options.timeSignature }],
    sampleRate: options.sampleRate,
    tracks: [],
    assets: [],
    masterEffects: [],
    loop: null,
    loopEnabled: false,
    punchEnabled: false,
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
    clips: [],
    effects: [],
    input: 'in1',
    monitor: false,
  };
}

/**
 * Upgrades an older stored document to the current schema and fills in
 * effect parameters it lacks, mirroring `load()` in Rust. Returns the
 * input otherwise unchanged when it's already current (or unrecognisable —
 * `validateProject` reports that).
 */
export function migrateProject(doc: unknown): unknown {
  if (typeof doc !== 'object' || doc === null) return doc;
  let p = doc as Record<string, unknown>;
  // Each step upgrades by one version, as in Rust.
  if (p.schemaVersion === 1 && Array.isArray(p.tracks)) {
    p = {
      ...p,
      schemaVersion: 2,
      assets: [],
      tracks: p.tracks.map((t: object) => ({ ...t, clips: [] })),
    };
  }
  if (p.schemaVersion === 2 && Array.isArray(p.tracks)) {
    // v3 (ADR-0010): one-entry maps from the single tempo and signature,
    // and clip starts in beats at that tempo.
    const { tempoBpm, timeSignature, ...rest } = p as {
      tempoBpm: number;
      timeSignature: TimeSignature;
      sampleRate: number;
    } & Record<string, unknown>;
    const sampleRate = rest.sampleRate as number;
    p = {
      ...rest,
      schemaVersion: 3,
      tempoMap: [{ beat: 0, bpm: tempoBpm }],
      meterMap: [{ bar: 0, ...timeSignature }],
      tracks: (rest.tracks as { clips?: unknown[] }[]).map((t) => ({
        ...t,
        clips: (t.clips ?? []).map((c) => {
          const { startFrame, ...clip } = c as { startFrame: number } & Record<string, unknown>;
          return { ...clip, startBeat: framesToBeatAt(startFrame, tempoBpm, sampleRate) };
        }),
      })),
    };
  }
  if (p.schemaVersion === 3 && Array.isArray(p.tracks)) {
    // v4 (ADR-0011): empty effect chains.
    p = {
      ...p,
      schemaVersion: 4,
      masterEffects: [],
      tracks: p.tracks.map((t: object) => ({ ...t, effects: [] })),
    };
  }
  if (p.schemaVersion === 4 && Array.isArray(p.tracks)) {
    // v5 (ADR-0012): every track records input 1, unmonitored.
    p = {
      ...p,
      schemaVersion: 5,
      tracks: p.tracks.map((t: object) => ({ ...t, input: 'in1', monitor: false })),
    };
  }
  if (p.schemaVersion === 5 && Array.isArray(p.tracks)) {
    // v6 (ADR-0013): every clip plays; `name` is optional.
    p = {
      ...p,
      schemaVersion: 6,
      tracks: (p.tracks as { clips?: object[] }[]).map((t) => ({
        ...t,
        clips: (t.clips ?? []).map((c) => ({ ...c, muted: false })),
      })),
    };
  }
  if (p.schemaVersion === 6 && Array.isArray(p.tracks)) {
    // v7 (ADR-0015): no loop region, Loop and Punch off, every clip on lane 0.
    p = {
      ...p,
      schemaVersion: 7,
      loop: null,
      loopEnabled: false,
      punchEnabled: false,
      tracks: (p.tracks as { clips?: object[] }[]).map((t) => ({
        ...t,
        clips: (t.clips ?? []).map((c) => ({ ...c, lane: 0 })),
      })),
    };
  }
  if (p.schemaVersion === 7 && Array.isArray(p.tracks)) {
    // v8 (ADR-0016): no fades, 0 dB.
    p = {
      ...p,
      schemaVersion: 8,
      tracks: (p.tracks as { clips?: object[] }[]).map((t) => ({
        ...t,
        clips: (t.clips ?? []).map((c) => ({ ...c, fadeInFrames: 0, fadeOutFrames: 0, gainDb: 0 })),
      })),
    };
  }
  if (p.schemaVersion === 8 && Array.isArray(p.tracks)) {
    // v9 (ADR-0019): every v8 clip is an audio clip, and `notes` is absent
    // rather than empty, so nothing needs adding — same shape as Rust's
    // `migrate_v8_to_v9`, which only bumps the version.
    p = { ...p, schemaVersion: 9 };
  }
  // A parameter added to an effect since the document was saved takes its
  // default, without a schema bump (ADR-0011 §4).
  if (p.schemaVersion === SCHEMA_VERSION && Array.isArray(p.tracks)) {
    if (Array.isArray(p.masterEffects)) fillDefaults(p.masterEffects as EffectInstance[]);
    for (const t of p.tracks as { effects?: unknown }[]) {
      if (Array.isArray(t.effects)) fillDefaults(t.effects as EffectInstance[]);
    }
  }
  return p;
}

/**
 * The beat `frame` falls on at a constant tempo — the v2 → v3 migration.
 * Same expression, same order as `frames_to_beat_at` in Rust.
 */
export function framesToBeatAt(frame: number, bpm: number, sampleRate: number): number {
  return (frame * bpm) / (60 * sampleRate);
}

/** Mirrors `Project::validate` in Rust. Returns the first problem found, or `null` if valid. */
export function validateProject(p: Project): string | null {
  if (p.schemaVersion !== SCHEMA_VERSION) return `schemaVersion must be ${SCHEMA_VERSION}`;
  const nameError = validateName('project name', p.name);
  if (nameError) return nameError;
  const mapError = validateMaps(p);
  if (mapError) return mapError;
  if (!Number.isInteger(p.sampleRate) || p.sampleRate < 8_000 || p.sampleRate > 384_000) {
    return `sample rate ${p.sampleRate} out of range`;
  }
  if (p.updatedAtMs < p.createdAtMs) return 'updatedAtMs is earlier than createdAtMs';
  if (typeof p.loopEnabled !== 'boolean') return 'loopEnabled is not a boolean';
  if (typeof p.punchEnabled !== 'boolean') return 'punchEnabled is not a boolean';
  if (p.loop !== null) {
    const { startBeat, endBeat } = p.loop;
    // Written so NaN fails, as in Rust.
    if (!(startBeat >= 0 && Number.isFinite(endBeat) && endBeat > startBeat)) {
      return `loop region ${startBeat}..${endBeat} is not a region`;
    }
  }

  // One id space for tracks, assets and clips, as in Rust.
  const seen = new Set<string>();
  const assets = new Map<string, Asset>();
  for (const a of p.assets) {
    if (seen.has(a.id)) return `duplicate id ${a.id}`;
    seen.add(a.id);
    const assetNameError = validateName('asset name', a.name);
    if (assetNameError) return assetNameError;
    if (a.channels !== 1 && a.channels !== 2) return `asset ${a.id} has ${a.channels} channels`;
    if (!isCount(a.frames) || a.frames === 0) return `asset ${a.id} is empty`;
    if (!isCount(a.sourceSampleRate) || a.sourceSampleRate === 0) {
      return `asset ${a.id} has no source sample rate`;
    }
    assets.set(a.id, a);
  }
  const masterError = validateChain('the master', p.masterEffects, seen);
  if (masterError) return masterError;
  for (const t of p.tracks) {
    if (seen.has(t.id)) return `duplicate id ${t.id}`;
    seen.add(t.id);
    const trackNameError = validateName('track name', t.name);
    if (trackNameError) return trackNameError;
    if (!(t.kind in TRACK_KINDS)) return `track ${t.id} has unknown kind ${t.kind}`;
    if (!/^#[0-9a-fA-F]{6}$/.test(t.color)) return `track ${t.id} color is not #rrggbb`;
    if (!inRange(t.volumeDb, VOLUME_RANGE_DB)) return `track ${t.id} volume out of range`;
    if (!inRange(t.pan, [-1, 1])) return `track ${t.id} pan out of range`;
    if (!Object.hasOwn(TRACK_INPUTS, t.input)) return `track ${t.id} has unknown input ${t.input}`;
    if (typeof t.monitor !== 'boolean') return `track ${t.id} monitor is not a boolean`;
    const chainError = validateChain(`track ${t.id}`, t.effects, seen);
    if (chainError) return chainError;
    for (const c of t.clips) {
      if (seen.has(c.id)) return `duplicate id ${c.id}`;
      seen.add(c.id);
      // A clip is either audio (an asset) or MIDI (notes), and only the track
      // kind that can play it holds it (ADR-0019 §1).
      const isAudio = c.assetId !== undefined;
      const hasNotes = c.notes !== undefined && c.notes.length > 0;
      if (isAudio === hasNotes) {
        return isAudio
          ? `clip ${c.id} has both an asset and notes`
          : `clip ${c.id} has neither an asset nor notes`;
      }
      if (isAudio !== (t.kind === 'audio')) {
        return `clip ${c.id} is not a ${isAudio ? 'audio' : 'note'} clip`;
      }
      if (c.name !== undefined) {
        const clipNameError = validateName('clip name', c.name);
        if (clipNameError) return clipNameError;
      }
      if (typeof c.muted !== 'boolean') return `clip ${c.id} muted is not a boolean`;
      // Rust's `lane` is a u32.
      if (!isCount(c.lane) || c.lane > 0xffff_ffff) return `clip ${c.id} lane is not a lane`;
      if (!Number.isFinite(c.startBeat) || c.startBeat < 0) {
        return `clip ${c.id} start ${c.startBeat} is not a position`;
      }
      if (isAudio) {
        // Only an audio clip is measured against its asset: a note clip has
        // no asset length, offset or fades to be inside of.
        const assetId = c.assetId as string;
        const asset = assets.get(assetId);
        if (!asset) return `clip ${c.id} references missing asset ${assetId}`;
        if (!isCount(c.offsetFrames) || !isCount(c.lengthFrames)) {
          return `clip ${c.id} has a non-integer or negative length`;
        }
        if (c.lengthFrames === 0 || c.offsetFrames + c.lengthFrames > asset.frames) {
          return `clip ${c.id} does not fit inside asset ${asset.id}`;
        }
        if (!isCount(c.fadeInFrames) || !isCount(c.fadeOutFrames)) {
          return `clip ${c.id} has a non-integer or negative fade`;
        }
        if (c.fadeInFrames + c.fadeOutFrames > c.lengthFrames) {
          return `clip ${c.id} fades are longer than it`;
        }
      }
      if (!inRange(c.gainDb, CLIP_GAIN_RANGE_DB)) return `clip ${c.id} gain out of range`;
      for (const n of c.notes ?? []) {
        // Note ids are unique across the whole document, so the id alone in a
        // message finds the note.
        if (seen.has(n.id)) return `duplicate id ${n.id}`;
        seen.add(n.id);
        if (!Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127) {
          return `note ${n.id} pitch ${n.pitch} is not a MIDI pitch`;
        }
        if (!Number.isFinite(n.startBeat) || n.startBeat < 0) {
          return `note ${n.id} start ${n.startBeat} is not a position`;
        }
        if (!Number.isFinite(n.lengthBeats) || n.lengthBeats <= 0) {
          return `note ${n.id} length ${n.lengthBeats} is not a duration`;
        }
        // A closed range, so NaN is rejected like any other out-of-range value.
        if (!(n.velocity >= 0 && n.velocity <= 1)) {
          return `note ${n.id} velocity ${n.velocity} is out of range`;
        }
      }
    }
  }
  return null;
}

function validateMaps(p: Project): string | null {
  const { tempoMap, meterMap } = p;
  if (tempoMap.length === 0 || tempoMap.length > MAX_MAP_ENTRIES) {
    return `tempo map needs 1..${MAX_MAP_ENTRIES} points`;
  }
  if (tempoMap[0].beat !== 0) return 'tempo map must start at beat 0';
  for (const [i, point] of tempoMap.entries()) {
    if (!inRange(point.bpm, TEMPO_RANGE_BPM)) return `tempo ${point.bpm} out of range`;
    if (!Number.isFinite(point.beat)) return `tempo point at ${point.beat} is not a position`;
    if (i > 0 && !(point.beat > tempoMap[i - 1].beat)) {
      return 'tempo map positions must be strictly increasing';
    }
  }
  if (meterMap.length === 0 || meterMap.length > MAX_MAP_ENTRIES) {
    return `meter map needs 1..${MAX_MAP_ENTRIES} changes`;
  }
  if (meterMap[0].bar !== 0) return 'meter map must start at bar 0';
  for (const [i, change] of meterMap.entries()) {
    // Rust's `bar` is a u32.
    if (!isCount(change.bar) || change.bar > 0xffff_ffff) {
      return `meter change at bar ${change.bar} is not a bar`;
    }
    const { numerator, denominator } = change;
    if (!Number.isInteger(numerator) || numerator < 1 || numerator > 32) {
      return `time signature numerator ${numerator} outside 1..32`;
    }
    if (!(TIME_SIGNATURE_DENOMINATORS as readonly number[]).includes(denominator)) {
      return `time signature denominator ${denominator} is not a power of two ≤ 32`;
    }
    if (i > 0 && !(change.bar > meterMap[i - 1].bar)) {
      return 'meter map bars must be strictly increasing';
    }
  }
  return null;
}

/**
 * Drops assets no clip uses — what deleting a clip leaves behind, kept
 * until now so undo could restore the clip. Done when a session opens,
 * since its fresh history can't undo back to those clips (ADR-0009 §1).
 * Returns whether anything was dropped.
 */
export function pruneUnusedAssets(p: Project): boolean {
  const used = new Set(
    p.tracks.flatMap((t) => t.clips.flatMap((c) => (c.assetId ? [c.assetId] : []))),
  );
  const kept = p.assets.filter((a) => used.has(a.id));
  if (kept.length === p.assets.length) return false;
  p.assets = kept;
  return true;
}

export function validateName(what: string, name: string): string | null {
  if (name.trim() === '') return `${what} is empty`;
  // Spread counts code points, matching Rust's `chars().count()`; `.length`
  // would count UTF-16 units and disagree for emoji and some scripts.
  if ([...name].length > MAX_NAME_CHARS)
    return `${what} is longer than ${MAX_NAME_CHARS} characters`;
  return null;
}

/** A non-negative integer small enough to be exact in a double (Rust's `u64` fields). */
function isCount(v: number): boolean {
  return Number.isSafeInteger(v) && v >= 0;
}

function inRange(v: number, [lo, hi]: readonly [number, number]): boolean {
  // Comparisons with NaN are false, so NaN is rejected here too.
  return v >= lo && v <= hi;
}
