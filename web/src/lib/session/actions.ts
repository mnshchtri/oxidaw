// Thin wrappers that turn UI intents into edits on the open session, so
// components don't each repeat "get the project, build the edit, apply it".

import {
  addMeterChange,
  addTempoPoint,
  addTrack,
  duplicateClips,
  removeClips,
  renameClip,
  setClipsMuted,
  splitClips,
  type ClipTiming,
  removeMeterChange,
  removeTempoPoint,
  removeTrack,
  setTrackField,
  addEffect,
  chainOf,
  moveEffect,
  removeEffect,
  replaceChain,
  setEffectEnabled,
  setEffectSettings,
  setEffectParam,
  type EditableTrackField,
  setLoop,
  type LoopChange,
  bringToTop,
  compRange,
  moveToNewLane,
  removeUnusedTakes,
  removeClipFades,
  resetClipsGain,
  copyClips,
  cutClips,
  pasteClips,
  addNoteClip,
  newNoteClip,
  pianoRollEdit,
} from '../project/edits';
import { createEffect, MAX_CHAIN_EFFECTS, type EffectType } from '../effects/catalog';
import { chainFromPreset, completePreset, type Preset } from '../effects/presets';
import {
  createTrack,
  MAX_MAP_ENTRIES,
  type LoopRegion,
  type MeterChange,
  type Note,
  type Project,
  type TempoPoint,
  type Track,
  type TrackKind,
} from '../project/model';
import { TempoMap } from '../project/tempo';
import type { Edit } from '../project/history.svelte';
import { sessionStore } from '../project/session-store.svelte';
import { engineStore } from '../audio/engine-store.svelte';
import { recording } from '../audio/recording.svelte';
import { clipboard } from './clipboard.svelte';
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

/** Replaces a chain with `preset`'s effects, as one undo step. */
export function applyChainPreset(trackId: string | null, preset: Preset): void {
  const project = sessionStore.project;
  if (!project) return;
  sessionStore.apply(
    replaceChain(project, trackId, chainFromPreset(preset), `Apply preset "${preset.name}"`),
  );
}

/** Loads a single-effect preset into an existing slot of the same type. */
export function applySlotPreset(id: string, preset: Preset): void {
  const project = sessionStore.project;
  const [effect] = completePreset(preset).effects;
  if (!project || !effect) return;
  sessionStore.apply(setEffectSettings(project, id, effect, `Apply preset "${preset.name}"`));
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

// Clip editing (ADR-0013). Disabled while recording: the take's clips
// are added when it stops, against the project as it was.

/** Beats ↔ frames for clip edits, through the project's tempo map. */
export function clipTiming(project: Project): ClipTiming {
  const map = TempoMap.of(project);
  return {
    beatToFrame: (beat) => map.beatToFrame(beat, project.sampleRate),
    frameToBeat: (frame) => map.frameToBeat(frame, project.sampleRate),
  };
}

/** The open project, when clips may be edited. */
function editableProject(): Project | null {
  return recording.active ? null : sessionStore.project;
}

/** Applies a clip edit; `null` (nothing to change) does nothing. Returns whether it applied. */
export function applyClipEdit(edit: Edit | null): boolean {
  if (!edit || !editableProject()) return false;
  sessionStore.apply(edit);
  return true;
}

/** The selected clips that still exist (undo may have removed some). */
function selectedClips(project: Project): string[] {
  const all = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.id)));
  return selection.clipIds.filter((id) => all.has(id));
}

/** Splits the selected clips at `beat` (the playhead's by default); both halves stay selected. */
export function splitSelection(beat?: number): boolean {
  const project = editableProject();
  if (!project) return false;
  const ids = selectedClips(project);
  const timing = clipTiming(project);
  const at = beat ?? timing.frameToBeat(engineStore.telemetry.playheadFrames);
  const result = splitClips(project, ids, at, timing);
  if (!result) return false;
  sessionStore.apply(result.edit);
  selection.selectClips([...ids, ...result.newIds]);
  return true;
}

/** Duplicates the selected clips and selects the copies. */
export function duplicateSelection(): boolean {
  const project = editableProject();
  if (!project) return false;
  const result = duplicateClips(project, selectedClips(project), clipTiming(project));
  if (!result) return false;
  sessionStore.apply(result.edit);
  selection.selectClips(result.newIds);
  return true;
}

/** Mutes the selected clips, or unmutes them when they're all muted already. */
export function toggleMuteSelection(): boolean {
  const project = editableProject();
  if (!project) return false;
  const ids = new Set(selectedClips(project));
  const clips = project.tracks.flatMap((t) => t.clips).filter((c) => ids.has(c.id));
  if (clips.length === 0) return false;
  return applyClipEdit(
    setClipsMuted(
      project,
      [...ids],
      clips.some((c) => !c.muted),
    ),
  );
}

export function renameClipTo(clipId: string, name: string | undefined): void {
  const project = editableProject();
  if (project) applyClipEdit(renameClip(project, clipId, name));
}

/** Deletes the selected clips, tempo point or meter change, if any. Returns whether there was one. */
export function deleteSelection(): boolean {
  const project = sessionStore.project;
  const selected = selection.current;
  selection.current = null;
  if (!project || !selected) return false;
  // Undo may have removed the selected item since it was selected.
  switch (selected.kind) {
    case 'clips':
      if (recording.active) return false;
      return applyClipEdit(removeClips(project, selected.ids));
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

// Copy, cut and paste (ADR-0016 §5). Disabled while recording, like the
// other clip edits.

/** Copies the selected clips to the clipboard. Returns whether there were any. */
export function copySelection(): boolean {
  const project = editableProject();
  if (!project) return false;
  const copied = copyClips(project, selectedClips(project));
  if (copied.length === 0) return false;
  clipboard.set(project.id, copied);
  return true;
}

/** Copies the selected clips, then deletes them in one undo step. */
export function cutSelection(): boolean {
  const project = editableProject();
  if (!project || !copySelection()) return false;
  const cut = applyClipEdit(cutClips(project, selectedClips(project)));
  if (cut) selection.current = null;
  return cut;
}

/**
 * Pastes the clipboard with its earliest clip at `beat` (the playhead's by
 * default), onto the copied clips' own tracks or, with `ontoTrackId`, from
 * that track down. The pasted clips become the selection.
 */
export function pasteClipboard(beat?: number, ontoTrackId: string | null = null): boolean {
  const project = editableProject();
  if (!project) return false;
  const copied = clipboard.get(project.id);
  if (copied.length === 0) return false;
  const timing = clipTiming(project);
  const at = beat ?? timing.frameToBeat(engineStore.telemetry.playheadFrames);
  const result = pasteClips(project, copied, at, ontoTrackId, timing);
  clipboard.skipped = result.skipped;
  if (!result.edit) return false;
  sessionStore.apply(result.edit);
  selection.selectClips(result.newIds);
  return true;
}

// Fades and gain (ADR-0016 §4). The handles drag through clip-drag.ts.

export function removeFadesOfSelection(): boolean {
  const project = editableProject();
  return !!project && applyClipEdit(removeClipFades(project, selectedClips(project)));
}

export function resetGainOfSelection(): boolean {
  const project = editableProject();
  return !!project && applyClipEdit(resetClipsGain(project, selectedClips(project)));
}

// Take lanes (ADR-0015 §4).

/** Comps `[startBeat, endBeat)` from a lane of a track; the comped pieces are selected. */
export function compLane(
  trackId: string,
  lane: number,
  startBeat: number,
  endBeat: number,
): boolean {
  const project = editableProject();
  if (!project) return false;
  const [from, to] = [Math.min(startBeat, endBeat), Math.max(startBeat, endBeat)];
  return applyClipEdit(compRange(project, trackId, lane, from, to, clipTiming(project)));
}

/** Brings a take to the top: the clip and the other pieces of its pass on the same lane. */
export function bringTakeToTop(clipId: string): boolean {
  const project = editableProject();
  if (!project) return false;
  for (const track of project.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (!clip) continue;
    const pieces = track.clips.filter((c) => c.lane === clip.lane && c.assetId === clip.assetId);
    return applyClipEdit(
      bringToTop(
        project,
        pieces.map((c) => c.id),
      ),
    );
  }
  return false;
}

export function moveSelectionToNewLane(): boolean {
  const project = editableProject();
  return !!project && applyClipEdit(moveToNewLane(project, selectedClips(project)));
}

/** Removes the covered clips on the tracks that hold the selection. */
export function removeUnusedTakesOfSelection(): boolean {
  const project = editableProject();
  if (!project) return false;
  const ids = new Set(selectedClips(project));
  const tracks = project.tracks.filter((t) => t.clips.some((c) => ids.has(c.id)));
  return applyClipEdit(
    removeUnusedTakes(
      project,
      tracks.map((t) => t.id),
      clipTiming(project),
    ),
  );
}

// The loop region (ADR-0015 §1). Locked while recording: the recording's
// region is fixed when it starts.

/** Why the loop region and its switches can't change now, or `null`. */
export function loopLockedReason(project: Project): string | null {
  if (recording.active) return 'Can’t change the loop while recording';
  if (!project.loop) return 'Drag in the strip above the ruler to set a loop region';
  return null;
}

/** Applies a loop change unless recording. Loop and Punch switch only with a region to act on. */
function applyLoop(change: LoopChange): boolean {
  const project = sessionStore.project;
  if (!project || recording.active) return false;
  if (change.loop === undefined && !project.loop) return false;
  sessionStore.apply(setLoop(project, change));
  return true;
}

export function toggleLoop(): boolean {
  const project = sessionStore.project;
  return !!project && applyLoop({ loopEnabled: !project.loopEnabled });
}

export function togglePunch(): boolean {
  const project = sessionStore.project;
  return !!project && applyLoop({ punchEnabled: !project.punchEnabled });
}

export function setLoopRegionTo(region: LoopRegion | null): boolean {
  return applyLoop({ loop: region });
}

/** "Loop selection": the region spans the selected clips, and Loop turns on. */
export function loopSelection(): boolean {
  const project = sessionStore.project;
  if (!project) return false;
  const ids = new Set(selectedClips(project));
  const clips = project.tracks.flatMap((t) => t.clips).filter((c) => ids.has(c.id));
  if (clips.length === 0) return false;
  const map = TempoMap.of(project);
  const startBeat = Math.min(...clips.map((c) => c.startBeat));
  const endBeat = Math.max(
    ...clips.map((c) =>
      map.frameToBeat(
        map.beatToFrame(c.startBeat, project.sampleRate) + c.lengthFrames,
        project.sampleRate,
      ),
    ),
  );
  return applyLoop({ loop: { startBeat, endBeat }, loopEnabled: true });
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

// Note clips and the piano roll (ADR-0019 §3). Like the other clip edits,
// disabled while recording.

/** The default first note of a new note clip: middle C, a beat long. */
const FIRST_NOTE = { pitch: 60, lengthBeats: 1, velocity: 0.8 };

/**
 * Adds a note clip on an instrument track at the bar `beat` falls in,
 * holding one note, and returns its id; `null` when the track can't take
 * one. The piano roll opens on it from the caller, so the note is the
 * first thing to move.
 */
export function createNoteClip(trackId: string, beat: number): string | null {
  const project = editableProject();
  const track = project?.tracks.find((t) => t.id === trackId);
  if (!project || track?.kind !== 'instrument') return null;
  const map = TempoMap.of(project);
  const start = map.barToBeat(map.barBeat(Math.max(0, beat)).bar);
  const clip = newNoteClip(start, { ...FIRST_NOTE, startBeat: start }, clipTiming(project));
  sessionStore.apply(addNoteClip(trackId, clip));
  selection.selectClips([clip.id]);
  return clip.id;
}

/**
 * Edits the notes of one note clip as one undo step. `change` rewrites a
 * copy of them; leaving none deletes the clip. Returns whether anything
 * changed.
 */
export function editNotes(clipId: string, label: string, change: (notes: Note[]) => void): boolean {
  const project = editableProject();
  if (!project) return false;
  return applyClipEdit(
    pianoRollEdit(project, clipId, label, undefined, clipTiming(project), change),
  );
}
