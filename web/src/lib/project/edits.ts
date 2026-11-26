// Edit constructors — the only way the UI changes a project (see
// history.svelte.ts). Each edit is granular and addresses tracks by id, per
// ADR-0007, so it can later be re-targeted to CRDT operations (M8).

import { freeLane, type LaneSpan } from '../audio/take-window';
import { visibleSpans } from '../audio/visible-spans';
import { effectType } from '../effects/catalog';
import type { Edit } from './history.svelte';
import {
  CLIP_GAIN_RANGE_DB,
  isAudioClip,
  type Asset,
  type Clip,
  type EffectInstance,
  type LoopRegion,
  type MeterChange,
  type Note,
  type Project,
  type TempoPoint,
  type TimeSignature,
  type Track,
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

/** One recorded take: its new asset and the clips that place it, one per loop pass. */
export interface Take {
  asset: Asset;
  trackId: string;
  clips: Clip[];
}

/**
 * Adds the takes of one recording — an asset per armed track, with a clip
 * per loop pass (ADR-0015 §3) — in one undo step (ADR-0012 §4). Like an import, undo leaves the files in
 * OPFS until the next session open cleans them up.
 */
export function recordTakes(takes: Take[]): Edit {
  return {
    label: takes.length === 1 ? `Record ${takes[0].asset.name}` : `Record ${takes.length} takes`,
    apply: (p) => {
      for (const { asset, trackId, clips } of takes) {
        p.assets.push({ ...asset });
        trackById(p, trackId).clips.push(...clips.map((c) => ({ ...c })));
      }
    },
    revert: (p) => {
      const assets = new Set(takes.map((t) => t.asset.id));
      for (const { trackId, clips } of takes) {
        const ids = new Set(clips.map((c) => c.id));
        const track = trackById(p, trackId);
        track.clips = track.clips.filter((c) => !ids.has(c.id));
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

// Clip editing (ADR-0013 §1). Each edit snapshots the clip lists of the
// tracks it changes, before and after, so undo restores clips *and* their
// stacking order exactly: a track's clips are in stacking order, the last
// on top. Moved, trimmed and duplicated clips go to the end, on top.

/** The shortest clip a trim or split may leave, in frames. */
export const MIN_CLIP_FRAMES = 64;

/** Converts between a clip's beats and frames (a `TempoMap` at the project rate). */
export interface ClipTiming {
  beatToFrame(beat: number): number;
  frameToBeat(frame: number): number;
}

/** Where a clip is: its track and index there. */
function findClip(project: Project, clipId: string): { track: Track; index: number } | null {
  for (const track of project.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index >= 0) return { track, index };
  }
  return null;
}

/**
 * Builds an edit from `change`, which rewrites copies of the audio tracks'
 * clip lists (keyed by track id). Only the tracks whose lists changed are
 * stored. `null` when nothing changed.
 */
function clipEdit(
  project: Project,
  label: string,
  change: (clips: Map<string, Clip[]>) => void,
  /**
   * Which tracks the change may touch: audio ones, the ones that play clips
   * (audio and instrument: move, trim, split, duplicate and paste work on
   * note clips too), or every kind (delete and mute).
   */
  scope: 'audio' | 'clips' | 'all' = 'audio',
): Edit | null {
  const audio = project.tracks.filter(
    (t) => scope === 'all' || t.kind === 'audio' || (scope === 'clips' && t.kind === 'instrument'),
  );
  const before = new Map(audio.map((t) => [t.id, copy(t.clips)]));
  const after = new Map(audio.map((t) => [t.id, copy(t.clips)]));
  change(after);
  const changed = [...after.keys()].filter(
    (id) => JSON.stringify(after.get(id)) !== JSON.stringify(before.get(id)),
  );
  if (changed.length === 0) return null;
  const set = (p: Project, lists: Map<string, Clip[]>) => {
    for (const id of changed) trackById(p, id).clips = copy(lists.get(id)!);
  };
  return { label, apply: (p) => set(p, after), revert: (p) => set(p, before) };
}

/**
 * Builds an edit from `change`, which rewrites a copy of one clip's notes
 * (ADR-0019). Only that list is stored, so undoing a piano-roll edit
 * doesn't hold a copy of a whole track's clips. `null` when nothing
 * changed, or when the clip is gone or isn't a note clip.
 *
 * `change` must leave at least one note: a clip with neither an asset nor
 * notes is invalid (ADR-0019 §1), so deleting a note clip's last note is
 * the caller's job, and it removes the clip itself.
 */
export function noteEdit(
  project: Project,
  clipId: string,
  label: string,
  change: (notes: Note[]) => void,
): Edit | null {
  const at = findClip(project, clipId);
  if (!at) return null;
  const before = copy(at.track.clips[at.index].notes ?? []);
  const after = copy(before);
  change(after);
  if (after.length === 0 || JSON.stringify(after) === JSON.stringify(before)) return null;
  const set = (p: Project, notes: Note[]) => {
    const where = findClip(p, clipId);
    if (!where || notes.length === 0) return;
    where.track.clips[where.index].notes = copy(notes);
  };
  return { label, apply: (p) => set(p, after), revert: (p) => set(p, before) };
}

/** The note-clip edits' timing: the same conversion clip edits use. */
export type NoteTiming = ClipTiming;

/** The default length of a new note clip, in beats of the track's own bar (4/4 assumed for a first clip). */
export const NEW_NOTE_CLIP_BEATS = 4;

/**
 * Adds a note clip to an instrument track (ADR-0019 §1). The clip must
 * carry at least one note: a clip with neither an asset nor notes is
 * invalid, so creating an empty one isn't a thing the document can hold.
 */
export function addNoteClip(trackId: string, clip: Clip): Edit {
  return {
    label: 'Add note clip',
    apply: (p) => {
      trackById(p, trackId).clips.push(copy(clip));
    },
    revert: (p) => {
      const track = trackById(p, trackId);
      track.clips = track.clips.filter((c) => c.id !== clip.id);
    },
  };
}

/**
 * A new note clip: a bar-sized region at `startBeat` with one note in it.
 * Its length comes from `timing`, so it follows the tempo map.
 */
export function newNoteClip(startBeat: number, note: Omit<Note, 'id'>, timing: NoteTiming): Clip {
  const id = crypto.randomUUID();
  const endBeat = Math.max(
    startBeat + NEW_NOTE_CLIP_BEATS,
    Math.ceil(note.startBeat + note.lengthBeats),
  );
  return {
    id,
    startBeat,
    offsetFrames: 0,
    lengthFrames: Math.max(1, timing.beatToFrame(endBeat) - timing.beatToFrame(startBeat)),
    muted: false,
    lane: 0,
    fadeInFrames: 0,
    fadeOutFrames: 0,
    gainDb: 0,
    notes: [{ ...note, id: crypto.randomUUID() }],
  };
}

/**
 * The piano roll's edit (ADR-0019 §3): rewrites a copy of one note clip's
 * notes with `change`, and widens the clip to the whole beats that hold
 * them, so a note dragged past the clip's end takes the clip with it (a
 * clip only ever grows from here, so a deleted note doesn't shrink what
 * you laid out). One undo step per `mergeKey` gesture.
 *
 * `change` leaving no notes deletes the clip instead, because an empty
 * note clip is invalid; undo brings it back with its notes. `null` when
 * nothing changed or the clip isn't a note clip.
 */
export function pianoRollEdit(
  project: Project,
  clipId: string,
  label: string,
  mergeKey: string | undefined,
  timing: NoteTiming,
  change: (notes: Note[]) => void,
): Edit | null {
  const at = findClip(project, clipId);
  if (!at) return null;
  const clip = at.track.clips[at.index];
  if (isAudioClip(clip)) return null;
  const trackId = at.track.id;
  const before = copy(clip);
  const notes = copy(before.notes ?? []);
  change(notes);
  if (notes.length === 0) {
    const index = at.index;
    return {
      label,
      mergeKey,
      apply: (p) => {
        const track = trackById(p, trackId);
        track.clips = track.clips.filter((c) => c.id !== clipId);
      },
      revert: (p) => {
        trackById(p, trackId).clips.splice(index, 0, copy(before));
      },
    };
  }
  const after = copy(before);
  after.notes = notes;
  const first = Math.min(...notes.map((n) => n.startBeat));
  const last = Math.max(...notes.map((n) => n.startBeat + n.lengthBeats));
  const clipEnd = timing.frameToBeat(timing.beatToFrame(before.startBeat) + before.lengthFrames);
  const startBeat = Math.min(before.startBeat, Math.floor(first));
  const endBeat = Math.max(clipEnd, Math.ceil(last));
  after.startBeat = startBeat;
  after.lengthFrames = Math.max(1, timing.beatToFrame(endBeat) - timing.beatToFrame(startBeat));
  if (JSON.stringify(after) === JSON.stringify(before)) return null;
  const set = (p: Project, to: Clip) => {
    const where = findClip(p, clipId);
    if (where) where.track.clips[where.index] = copy(to);
  };
  return { label, mergeKey, apply: (p) => set(p, after), revert: (p) => set(p, before) };
}

/** Takes the clip out of whichever list holds it. */
function takeClip(lists: Map<string, Clip[]>, clipId: string): [string, Clip] | null {
  for (const [trackId, clips] of lists) {
    const index = clips.findIndex((c) => c.id === clipId);
    if (index >= 0) return [trackId, clips.splice(index, 1)[0]];
  }
  return null;
}

function plural(n: number, one: string): string {
  return n === 1 ? one : `${one}s`;
}

// Note clips in the timeline (ADR-0019 §3). A note's `startBeat` is on the
// track's timeline, not relative to its clip, so every clip edit that
// changes where a clip is or what part of the song it covers has to carry
// its notes with it. The clip's own region is what's drawn and edited; the
// notes are what plays.

/** The shortest stretch of notes a trim may leave, in beats. */
export const MIN_NOTE_CROP_BEATS = 1 / 16;

/**
 * Which tracks a clip may move or be pasted between: audio clips between
 * audio tracks, note clips between instrument tracks. A drum machine track
 * has no note path yet, so it takes neither.
 */
function clipRows(project: Project, clip: Clip): string[] {
  const kind = isAudioClip(clip) ? 'audio' : 'instrument';
  return project.tracks.filter((t) => t.kind === kind).map((t) => t.id);
}

/** `clip` placed at `startBeat` with its length kept in beats: notes move with it. */
function relocateNoteClip(clip: Clip, startBeat: number, timing?: ClipTiming): Clip {
  const delta = startBeat - clip.startBeat;
  const lengthFrames = timing
    ? Math.max(
        1,
        timing.beatToFrame(startBeat + beatsOf(clip, timing)) - timing.beatToFrame(startBeat),
      )
    : clip.lengthFrames;
  return {
    ...clip,
    startBeat,
    lengthFrames,
    notes: (clip.notes ?? []).map((n) => ({ ...n, startBeat: n.startBeat + delta })),
  };
}

/** A clip's length in beats, through the tempo map. */
function beatsOf(clip: Clip, timing: ClipTiming): number {
  return (
    timing.frameToBeat(timing.beatToFrame(clip.startBeat) + clip.lengthFrames) - clip.startBeat
  );
}

/** The same notes under new ids, so a copy doesn't collide with its original. */
function freshNotes(notes: readonly Note[]): Note[] {
  return notes.map((n) => ({ ...n, id: crypto.randomUUID() }));
}

/** The earliest a note clip may start: its own start, or an earlier note's. */
function earliestBeat(clip: Clip): number {
  return Math.min(clip.startBeat, ...(clip.notes ?? []).map((n) => n.startBeat));
}

/**
 * Moves clips by `deltaBeats` and `trackDelta` tracks (0 stays on the same
 * track), and `laneDelta` take lanes (ADR-0015 §4). An audio clip moves
 * among the audio tracks and a note clip among the instrument tracks, taking
 * its notes with it (ADR-0019 §3). All are clamped so that no clip starts
 * before beat 0, leaves its kind of track or goes below lane 0; the clips
 * keep their spacing. Lanes are an audio clip's only.
 */
export function moveClips(
  project: Project,
  clipIds: readonly string[],
  deltaBeats: number,
  trackDelta: number,
  laneDelta = 0,
  /** Given, a note clip keeps its length in beats across tempo changes. */
  timing?: ClipTiming,
): Edit | null {
  const found = clipIds.flatMap((id) => {
    const at = findClip(project, id);
    if (!at) return [];
    const clip = at.track.clips[at.index];
    const rows = clipRows(project, clip);
    return [{ clip, rows, row: rows.indexOf(at.track.id) }];
  });
  if (found.length === 0) return null;
  const earliest = Math.min(...found.map((f) => earliestBeat(f.clip)));
  const beats = Math.max(deltaBeats, -earliest);
  // Each clip moves among the tracks of its own kind, so the delta is
  // clamped by the kind with the least room.
  const tracks = found.reduce(
    (d, f) => Math.min(Math.max(d, -f.row), f.rows.length - 1 - f.row),
    trackDelta,
  );
  const audioLanes = found.filter((f) => isAudioClip(f.clip)).map((f) => f.clip.lane);
  const lanes = audioLanes.length ? Math.max(laneDelta, -Math.min(...audioLanes)) : 0;
  const moved = new Map(found.map((f) => [f.clip.id, f]));
  return clipEdit(
    project,
    `Move ${plural(found.length, 'clip')}`,
    (lists) => {
      // Take them all out first, then add them in their current stacking
      // order, so they stay in that order, on top.
      const taken: [string, Clip][] = [];
      for (const [trackId, clips] of lists) {
        for (const clip of clips) if (moved.has(clip.id)) taken.push([trackId, clip]);
        lists.set(
          trackId,
          clips.filter((c) => !moved.has(c.id)),
        );
      }
      for (const [trackId, clip] of taken) {
        const { rows } = moved.get(clip.id)!;
        const to = rows[rows.indexOf(trackId) + tracks];
        const startBeat = clip.startBeat + beats;
        const placed = isAudioClip(clip)
          ? { ...clip, startBeat, lane: clip.lane + lanes }
          : relocateNoteClip(clip, startBeat, timing);
        lists.get(to)!.push(placed);
      }
    },
    'clips',
  );
}

/**
 * Moves a clip's start to `beat`, keeping its audio where it is on the
 * timeline: offset and length change with it. Clamped to the asset's
 * start and a minimum length.
 */
export function trimClipStart(
  project: Project,
  clipId: string,
  beat: number,
  timing: ClipTiming,
): Edit | null {
  const at = findClip(project, clipId);
  if (!at) return null;
  const clip = at.track.clips[at.index];
  if (!isAudioClip(clip)) return trimNoteClip(project, clip, 'start', beat, timing);
  const start = timing.beatToFrame(clip.startBeat);
  const end = start + clip.lengthFrames;
  let frame = timing.beatToFrame(Math.max(0, beat));
  let newBeat = Math.max(0, beat);
  const earliest = start - clip.offsetFrames;
  const latest = end - MIN_CLIP_FRAMES;
  if (frame < earliest || frame > latest) {
    frame = Math.min(Math.max(frame, earliest), latest);
    newBeat = timing.frameToBeat(frame);
  }
  const delta = frame - start;
  return clipEdit(project, 'Trim clip', (lists) => {
    const [trackId, c] = takeClip(lists, clipId)!;
    lists.get(trackId)!.push(
      fitFades({
        ...c,
        startBeat: newBeat,
        offsetFrames: c.offsetFrames + delta,
        lengthFrames: c.lengthFrames - delta,
      }),
    );
  });
}

/** Moves a clip's end to `beat`. Clamped to the asset's end and a minimum length. */
export function trimClipEnd(
  project: Project,
  clipId: string,
  beat: number,
  timing: ClipTiming,
): Edit | null {
  const at = findClip(project, clipId);
  if (!at) return null;
  const clip = at.track.clips[at.index];
  if (!isAudioClip(clip)) return trimNoteClip(project, clip, 'end', beat, timing);
  const asset = project.assets.find((a) => a.id === clip.assetId);
  if (!asset) return null;
  const start = timing.beatToFrame(clip.startBeat);
  const length = Math.min(
    Math.max(timing.beatToFrame(beat) - start, MIN_CLIP_FRAMES),
    asset.frames - clip.offsetFrames,
  );
  return clipEdit(project, 'Trim clip', (lists) => {
    const [trackId, c] = takeClip(lists, clipId)!;
    lists.get(trackId)!.push(fitFades({ ...c, lengthFrames: length }));
  });
}

/**
 * Trims a note clip's start or end to `beat`, cropping its notes to what's
 * left (ADR-0019 §3): a note that ends before the new start, or starts after
 * the new end, is removed; one that crosses it is shortened and keeps its
 * pitch, velocity and beat on the other side. Growing the clip only widens
 * the region, since there's nothing past the notes to reveal. A trim stops
 * `MIN_NOTE_CROP_BEATS` short of the last note it would leave, so a clip
 * never loses all its notes, and `MIN_CLIP_FRAMES` short of its other edge.
 */
function trimNoteClip(
  project: Project,
  clip: Clip,
  edge: 'start' | 'end',
  beat: number,
  timing: ClipTiming,
): Edit | null {
  const notes = clip.notes ?? [];
  if (notes.length === 0) return null;
  const startFrame = timing.beatToFrame(clip.startBeat);
  const endFrame = startFrame + clip.lengthFrames;
  const startBeat = clip.startBeat;
  const endBeat = timing.frameToBeat(endFrame);
  let newStart = startBeat;
  let newEnd = endBeat;
  if (edge === 'start') {
    const limit = Math.max(...notes.map((n) => n.startBeat + n.lengthBeats)) - MIN_NOTE_CROP_BEATS;
    const room = timing.frameToBeat(endFrame - MIN_CLIP_FRAMES);
    newStart = Math.max(0, Math.min(beat, limit, room));
  } else {
    const limit = Math.min(...notes.map((n) => n.startBeat)) + MIN_NOTE_CROP_BEATS;
    const room = timing.frameToBeat(startFrame + MIN_CLIP_FRAMES);
    newEnd = Math.max(beat, limit, room);
  }
  const cropped: Note[] = [];
  for (const note of notes) {
    const from = Math.max(note.startBeat, newStart);
    const to = Math.min(note.startBeat + note.lengthBeats, newEnd);
    if (to - from <= 1e-9) continue;
    cropped.push(
      from === note.startBeat && to === note.startBeat + note.lengthBeats
        ? note
        : { ...note, startBeat: from, lengthBeats: to - from },
    );
  }
  if (cropped.length === 0) return null;
  const lengthFrames = Math.max(1, timing.beatToFrame(newEnd) - timing.beatToFrame(newStart));
  return clipEdit(
    project,
    'Trim clip',
    (lists) => {
      const [trackId, c] = takeClip(lists, clip.id)!;
      lists.get(trackId)!.push({ ...c, startBeat: newStart, lengthFrames, notes: copy(cropped) });
    },
    'clips',
  );
}

/**
 * Splits a note clip at `beat` (ADR-0019 §3): a note that crosses it becomes
 * two, the first keeping the note's id. `null` when either side would be
 * left without a note, or too short to be a clip.
 */
function splitNoteClip(
  clip: Clip,
  beat: number,
  timing: ClipTiming,
): [left: Clip, right: Clip] | null {
  const startFrame = timing.beatToFrame(clip.startBeat);
  const cut = timing.beatToFrame(beat) - startFrame;
  if (cut < MIN_CLIP_FRAMES || cut > clip.lengthFrames - MIN_CLIP_FRAMES) return null;
  const left: Note[] = [];
  const right: Note[] = [];
  for (const note of clip.notes ?? []) {
    const end = note.startBeat + note.lengthBeats;
    if (note.startBeat < beat) {
      left.push(end > beat ? { ...note, lengthBeats: beat - note.startBeat } : note);
    }
    if (end > beat) {
      right.push(
        note.startBeat < beat
          ? { ...note, id: crypto.randomUUID(), startBeat: beat, lengthBeats: end - beat }
          : note,
      );
    }
  }
  if (left.length === 0 || right.length === 0) return null;
  return [
    { ...clip, lengthFrames: cut, notes: left },
    {
      ...clip,
      id: crypto.randomUUID(),
      startBeat: beat,
      lengthFrames: clip.lengthFrames - cut,
      notes: right,
    },
  ];
}

/**
 * Splits each of the clips that `beat` falls inside into two. The left
 * part keeps the clip's id; the right part is a new clip starting exactly
 * at `beat`. Clips it would leave shorter than `MIN_CLIP_FRAMES` are
 * skipped. Returns the edit and the right parts' ids.
 */
export function splitClips(
  project: Project,
  clipIds: readonly string[],
  beat: number,
  timing: ClipTiming,
): { edit: Edit; newIds: string[] } | null {
  const at = timing.beatToFrame(beat);
  const newIds: string[] = [];
  const edit = clipEdit(
    project,
    'Split clip',
    (lists) => {
      for (const clips of lists.values()) {
        for (let i = 0; i < clips.length; i++) {
          const clip = clips[i];
          if (!clipIds.includes(clip.id)) continue;
          if (!isAudioClip(clip)) {
            const halves = splitNoteClip(clip, beat, timing);
            if (!halves) continue;
            clips[i] = halves[0];
            clips.splice(i + 1, 0, halves[1]);
            newIds.push(halves[1].id);
            i += 1;
            continue;
          }
          const cut = at - timing.beatToFrame(clip.startBeat);
          if (cut < MIN_CLIP_FRAMES || cut > clip.lengthFrames - MIN_CLIP_FRAMES) continue;
          // The fade-in stays with the left part, the fade-out with the right.
          const right: Clip = fitFades({
            ...clip,
            id: crypto.randomUUID(),
            startBeat: beat,
            offsetFrames: clip.offsetFrames + cut,
            lengthFrames: clip.lengthFrames - cut,
            fadeInFrames: 0,
          });
          clips[i] = fitFades({ ...clip, lengthFrames: cut, fadeOutFrames: 0 });
          clips.splice(i + 1, 0, right);
          newIds.push(right.id);
          i += 1;
        }
      }
    },
    'clips',
  );
  if (!edit) return null;
  if (newIds.length > 1) edit.label = `Split ${newIds.length} clips`;
  return { edit, newIds };
}

/**
 * Copies the clips to just after the selection, on the same tracks: the
 * copies move by the selection's length in beats, so they keep their
 * place in the bar. Returns the edit and the copies' ids.
 */
export function duplicateClips(
  project: Project,
  clipIds: readonly string[],
  timing: ClipTiming,
): { edit: Edit; newIds: string[] } | null {
  const found = clipIds.flatMap((id) => {
    const at = findClip(project, id);
    return at ? [{ clip: at.track.clips[at.index], trackId: at.track.id }] : [];
  });
  if (found.length === 0) return null;
  const first = Math.min(...found.map((f) => f.clip.startBeat));
  const last = Math.max(
    ...found.map((f) =>
      timing.frameToBeat(timing.beatToFrame(f.clip.startBeat) + f.clip.lengthFrames),
    ),
  );
  const shift = last - first;
  const copies = found.map((f) => {
    const clip = { ...copy(f.clip), id: crypto.randomUUID() };
    const startBeat = f.clip.startBeat + shift;
    if (isAudioClip(clip)) return { trackId: f.trackId, clip: { ...clip, startBeat } };
    const moved = relocateNoteClip(clip, startBeat, timing);
    return { trackId: f.trackId, clip: { ...moved, notes: freshNotes(moved.notes ?? []) } };
  });
  const edit = clipEdit(
    project,
    `Duplicate ${plural(found.length, 'clip')}`,
    (lists) => {
      for (const { trackId, clip } of copies) lists.get(trackId)!.push(clip);
    },
    'clips',
  );
  return edit && { edit, newIds: copies.map((c) => c.clip.id) };
}

/** Deletes clips. Their assets stay in the project, so undo can bring them back. */
export function removeClips(project: Project, clipIds: readonly string[]): Edit | null {
  const ids = new Set(clipIds);
  const count = clipIds.filter((id) => findClip(project, id)).length;
  return clipEdit(
    project,
    `Delete ${plural(count, 'clip')}`,
    (lists) => {
      for (const [trackId, clips] of lists)
        lists.set(
          trackId,
          clips.filter((c) => !ids.has(c.id)),
        );
    },
    'all',
  );
}

/** Renames a clip; `undefined` (or the asset's own name) goes back to showing the asset's name. */
export function renameClip(
  project: Project,
  clipId: string,
  name: string | undefined,
): Edit | null {
  const at = findClip(project, clipId);
  if (!at) return null;
  const assetName = project.assets.find((a) => a.id === at.track.clips[at.index].assetId)?.name;
  const label = name === assetName ? undefined : name;
  return clipEdit(project, 'Rename clip', (lists) => {
    const clip = lists.get(at.track.id)![at.index];
    if (label === undefined) delete clip.name;
    else clip.name = label;
  });
}

/** Mutes or unmutes clips. */
export function setClipsMuted(
  project: Project,
  clipIds: readonly string[],
  muted: boolean,
): Edit | null {
  const ids = new Set(clipIds);
  return clipEdit(
    project,
    `${muted ? 'Mute' : 'Unmute'} ${plural(ids.size, 'clip')}`,
    (lists) => {
      for (const clips of lists.values()) {
        for (const clip of clips) if (ids.has(clip.id)) clip.muted = muted;
      }
    },
    'all',
  );
}

// Fades and gain (ADR-0016 §1).

/** `clip` with its fades shortened to fit its length, the fade-out first. */
function fitFades(clip: Clip): Clip {
  const fadeInFrames = Math.min(clip.fadeInFrames, clip.lengthFrames);
  const fadeOutFrames = Math.min(clip.fadeOutFrames, clip.lengthFrames - fadeInFrames);
  return { ...clip, fadeInFrames, fadeOutFrames };
}

/**
 * Sets one fade of a clip, in frames, clamped so the two fades fit the
 * clip. One undo step per handle drag.
 */
export function setClipFade(
  project: Project,
  clipId: string,
  edge: 'in' | 'out',
  frames: number,
): Edit | null {
  return clipEdit(project, edge === 'in' ? 'Fade in' : 'Fade out', (lists) => {
    for (const clips of lists.values()) {
      const clip = clips.find((c) => c.id === clipId);
      if (!clip) continue;
      const other = edge === 'in' ? clip.fadeOutFrames : clip.fadeInFrames;
      const fade = Math.min(Math.max(0, Math.round(frames)), clip.lengthFrames - other);
      if (edge === 'in') clip.fadeInFrames = fade;
      else clip.fadeOutFrames = fade;
    }
  });
}

/** Removes both fades from the clips. */
export function removeClipFades(project: Project, clipIds: readonly string[]): Edit | null {
  const ids = new Set(clipIds);
  return clipEdit(project, 'Remove fades', (lists) => {
    for (const clips of lists.values()) {
      for (const clip of clips) {
        if (ids.has(clip.id)) Object.assign(clip, { fadeInFrames: 0, fadeOutFrames: 0 });
      }
    }
  });
}

/** `gainDb` clamped to the clip gain range and rounded to 0.01 dB. */
export function clampClipGain(gainDb: number): number {
  const [lo, hi] = CLIP_GAIN_RANGE_DB;
  return Math.round(Math.min(Math.max(gainDb, lo), hi) * 100) / 100;
}

/**
 * Changes each clip's gain by `deltaDb` (clamped to the range per clip,
 * so they keep their differences until one hits an end). One undo step
 * per gain-handle drag.
 */
export function changeClipsGain(
  project: Project,
  clipIds: readonly string[],
  deltaDb: number,
): Edit | null {
  const ids = new Set(clipIds);
  return clipEdit(project, 'Clip gain', (lists) => {
    for (const clips of lists.values()) {
      for (const clip of clips)
        if (ids.has(clip.id)) clip.gainDb = clampClipGain(clip.gainDb + deltaDb);
    }
  });
}

/** Sets the clips' gain back to 0 dB. */
export function resetClipsGain(project: Project, clipIds: readonly string[]): Edit | null {
  const ids = new Set(clipIds);
  return clipEdit(project, 'Reset gain', (lists) => {
    for (const clips of lists.values()) {
      for (const clip of clips) if (ids.has(clip.id)) clip.gainDb = 0;
    }
  });
}

// Copy, cut and paste (ADR-0016 §5). The clipboard itself lives in the
// session (clipboard.svelte.ts); these build what it holds and the edits.

/** A copied clip: its track, and its start in beats after the earliest copied clip's. */
export interface CopiedClip {
  trackId: string;
  beat: number;
  clip: Clip;
}

/** Copies of the clips, in track order and each track's stacking order. */
export function copyClips(project: Project, clipIds: readonly string[]): CopiedClip[] {
  const ids = new Set(clipIds);
  const found = project.tracks.flatMap((t) =>
    t.clips.filter((c) => ids.has(c.id)).map((c) => ({ trackId: t.id, clip: copy(c) })),
  );
  const first = Math.min(...found.map((f) => f.clip.startBeat));
  return found.map((f) => ({ ...f, beat: f.clip.startBeat - first }));
}

/** Deletes clips for a cut: `removeClips` with its own label. */
export function cutClips(project: Project, clipIds: readonly string[]): Edit | null {
  const edit = removeClips(project, clipIds);
  const count = clipIds.filter((id) => findClip(project, id)).length;
  return edit && { ...edit, label: `Cut ${plural(count, 'clip')}` };
}

/**
 * Pastes copied clips with the earliest at `beat`. With `ontoTrackId`
 * null each goes back to its own track; otherwise the first copied track
 * goes onto that track and the others follow onto the audio tracks below
 * it, in order. The copies get new ids, go on top of their tracks, each on
 * the lowest lane with room. Clips with nowhere to go (their track is gone,
 * or there are too few tracks below) are skipped and counted.
 */
export function pasteClips(
  project: Project,
  copied: readonly CopiedClip[],
  beat: number,
  ontoTrackId: string | null,
  timing: ClipTiming,
): { edit: Edit | null; newIds: string[]; skipped: number } {
  const audio = project.tracks.filter((t) => t.kind === 'audio');
  const instruments = project.tracks.filter((t) => t.kind === 'instrument');
  const targetKind = project.tracks.find((t) => t.id === ontoTrackId)?.kind;
  // Where each copied track's clips go, by the kind of clip they hold. With
  // a target track, the copied tracks of the target's kind stack down from
  // it; clips of the other kind keep their own tracks.
  const destination = new Map<string, string | undefined>();
  for (const [kind, tracks] of [
    ['audio', audio],
    ['instrument', instruments],
  ] as const) {
    const sources = [
      ...new Set(
        copied
          .filter((c) => (isAudioClip(c.clip) ? 'audio' : 'instrument') === kind)
          .map((c) => c.trackId),
      ),
    ];
    const from = kind === targetKind ? tracks.findIndex((t) => t.id === ontoTrackId) : -1;
    sources.forEach((source, i) =>
      destination.set(
        `${kind}:${source}`,
        ontoTrackId !== null && kind === targetKind
          ? from < 0
            ? undefined
            : tracks[from + i]?.id
          : tracks.find((t) => t.id === source)?.id,
      ),
    );
  }
  const assets = new Set(project.assets.map((a) => a.id));
  const lanes = new Map<string, LaneSpan[]>();
  const lanesOf = (trackId: string) => {
    if (!lanes.has(trackId)) {
      const clips = audio.find((t) => t.id === trackId)!.clips;
      lanes.set(
        trackId,
        clips.map((c) => {
          const start = timing.beatToFrame(c.startBeat);
          return { lane: c.lane, start, end: start + c.lengthFrames };
        }),
      );
    }
    return lanes.get(trackId)!;
  };
  const placed: { trackId: string; clip: Clip }[] = [];
  for (const { trackId, beat: after, clip } of copied) {
    const isAudio = isAudioClip(clip);
    const onto = destination.get(`${isAudio ? 'audio' : 'instrument'}:${trackId}`);
    if (!onto) continue;
    if (!isAudio) {
      // Notes move with the clip, to the same place relative to it, under
      // new ids. Nothing starts before beat 0, notes included.
      const target = Math.max(beat + after, clip.startBeat - earliestBeat(clip));
      const moved = relocateNoteClip(
        { ...copy(clip), id: crypto.randomUUID() },
        Math.max(0, target),
        timing,
      );
      placed.push({ trackId: onto, clip: { ...moved, notes: freshNotes(moved.notes ?? []) } });
      continue;
    }
    if (!assets.has(clip.assetId)) continue;
    const startBeat = Math.max(0, beat + after);
    const start = timing.beatToFrame(startBeat);
    const taken = lanesOf(onto);
    const lane = freeLane(taken, start, start + clip.lengthFrames);
    taken.push({ lane, start, end: start + clip.lengthFrames });
    placed.push({
      trackId: onto,
      clip: { ...copy(clip), id: crypto.randomUUID(), startBeat, lane },
    });
  }
  const edit = clipEdit(
    project,
    `Paste ${plural(placed.length, 'clip')}`,
    (lists) => {
      for (const { trackId, clip } of placed) lists.get(trackId)!.push(clip);
    },
    'clips',
  );
  return { edit, newIds: placed.map((p) => p.clip.id), skipped: copied.length - placed.length };
}

// Take lanes and comping (ADR-0015 §4). A clip's lane is only where it's
// drawn; what plays is still the stacking order, so comping is E1's split
// and reorder.

/** Brings the clips to the top of their tracks' stacks, keeping their order. */
export function bringToTop(project: Project, clipIds: readonly string[]): Edit | null {
  const ids = new Set(clipIds);
  return clipEdit(project, 'Bring take to top', (lists) => {
    for (const [trackId, clips] of lists) {
      lists.set(trackId, [
        ...clips.filter((c) => !ids.has(c.id)),
        ...clips.filter((c) => ids.has(c.id)),
      ]);
    }
  });
}

/**
 * Comps `[startBeat, endBeat)` from one lane of a track: each of the
 * lane's clips there is split at the range's edges, and the pieces inside
 * go to the top, so they're what plays. An edge closer than
 * `MIN_CLIP_FRAMES` to a clip's own edge isn't cut.
 */
export function compRange(
  project: Project,
  trackId: string,
  lane: number,
  startBeat: number,
  endBeat: number,
  timing: ClipTiming,
): Edit | null {
  const from = timing.beatToFrame(startBeat);
  const to = timing.beatToFrame(endBeat);
  if (to - from < MIN_CLIP_FRAMES) return null;
  return clipEdit(project, 'Comp take', (lists) => {
    const kept: Clip[] = [];
    const top: Clip[] = [];
    for (const clip of lists.get(trackId) ?? []) {
      const start = timing.beatToFrame(clip.startBeat);
      const end = start + clip.lengthFrames;
      if (clip.lane !== lane || end <= from || start >= to) {
        kept.push(clip);
        continue;
      }
      // Cut like a split: each piece keeps only the fades at the clip's own edges.
      let middle = clip;
      if (from - start >= MIN_CLIP_FRAMES) {
        kept.push(fitFades({ ...clip, lengthFrames: from - start, fadeOutFrames: 0 }));
        middle = {
          ...clip,
          id: crypto.randomUUID(),
          startBeat,
          offsetFrames: clip.offsetFrames + (from - start),
          lengthFrames: end - from,
          fadeInFrames: 0,
        };
      }
      if (end - to >= MIN_CLIP_FRAMES) {
        const cut = to - timing.beatToFrame(middle.startBeat);
        kept.push(
          fitFades({
            ...clip,
            id: crypto.randomUUID(),
            startBeat: endBeat,
            offsetFrames: middle.offsetFrames + cut,
            lengthFrames: middle.lengthFrames - cut,
            fadeInFrames: 0,
          }),
        );
        middle = { ...middle, lengthFrames: cut, fadeOutFrames: 0 };
      }
      top.push(fitFades(middle));
    }
    lists.set(trackId, [...kept, ...top]);
  });
}

/** Moves each track's selected clips to a lane of their own, below its others. */
export function moveToNewLane(project: Project, clipIds: readonly string[]): Edit | null {
  const ids = new Set(clipIds);
  return clipEdit(project, 'Move to new lane', (lists) => {
    for (const clips of lists.values()) {
      if (!clips.some((c) => ids.has(c.id))) continue;
      const lane = Math.max(...clips.map((c) => c.lane)) + 1;
      for (const clip of clips) if (ids.has(clip.id)) clip.lane = lane;
    }
  });
}

/**
 * Deletes the clips on these tracks that can't be heard because others
 * cover them entirely. Muted clips are left alone: muting was a choice.
 */
export function removeUnusedTakes(
  project: Project,
  trackIds: readonly string[],
  timing: ClipTiming,
): Edit | null {
  let removed = 0;
  const edit = clipEdit(project, 'Remove unused takes', (lists) => {
    for (const trackId of trackIds) {
      const clips = lists.get(trackId);
      if (!clips) continue;
      const spans = visibleSpans(
        clips.map((c) => ({
          start: timing.beatToFrame(c.startBeat),
          length: c.lengthFrames,
          muted: c.muted,
        })),
      );
      const kept = clips.filter((c, i) => c.muted || spans[i].length > 0);
      removed += clips.length - kept.length;
      lists.set(trackId, kept);
    }
  });
  if (edit) edit.label = `Remove ${removed} unused ${plural(removed, 'take')}`;
  return edit;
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

// The loop region and its two switches (ADR-0015 §1). Drawing, moving or
// resizing the region ends in one edit; "Loop selection" sets the region
// and turns Loop on in the same one.

export interface LoopChange {
  loop?: LoopRegion | null;
  loopEnabled?: boolean;
  punchEnabled?: boolean;
}

function loopState(p: Project): Required<LoopChange> {
  return {
    loop: p.loop && { ...p.loop },
    loopEnabled: p.loopEnabled,
    punchEnabled: p.punchEnabled,
  };
}

function loopLabel(change: LoopChange): string {
  if (change.loop !== undefined) return change.loop ? 'Set loop region' : 'Clear loop region';
  if (change.loopEnabled !== undefined)
    return change.loopEnabled ? 'Turn loop on' : 'Turn loop off';
  return change.punchEnabled ? 'Turn punch on' : 'Turn punch off';
}

export function setLoop(project: Project, change: LoopChange): Edit {
  const before = loopState(project);
  const after = { ...before, ...change };
  const assign = (p: Project, state: Required<LoopChange>) => {
    p.loop = state.loop && { ...state.loop };
    p.loopEnabled = state.loopEnabled;
    p.punchEnabled = state.punchEnabled;
  };
  return {
    label: loopLabel(change),
    apply: (p) => assign(p, after),
    revert: (p) => assign(p, before),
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

/** Replaces a whole chain, e.g. with a preset's, as one undo step. */
export function replaceChain(
  project: Project,
  trackId: string | null,
  chain: readonly EffectInstance[],
  label: string,
): Edit {
  const before = copy(chainOf(project, trackId));
  const after = copy(chain) as EffectInstance[];
  const set = (p: Project, effects: EffectInstance[]) => {
    chainOf(p, trackId).splice(0, Infinity, ...copy(effects));
  };
  return {
    label,
    apply: (p) => set(p, after),
    revert: (p) => set(p, before),
  };
}

/** Sets an effect's bypass and all its parameters at once (a slot preset); the id stays. */
export function setEffectSettings(
  project: Project,
  id: string,
  settings: { enabled: boolean; params: Record<string, number> },
  label: string,
): Edit {
  const { chain, index } = locateEffect(project, id);
  const before = { enabled: chain[index].enabled, params: copy(chain[index].params) };
  const after = { enabled: settings.enabled, params: copy(settings.params) };
  const set = (p: Project, v: typeof before) => {
    const found = locateEffect(p, id);
    found.chain[found.index].enabled = v.enabled;
    found.chain[found.index].params = copy(v.params);
  };
  return {
    label,
    apply: (p) => set(p, after),
    revert: (p) => set(p, before),
  };
}
