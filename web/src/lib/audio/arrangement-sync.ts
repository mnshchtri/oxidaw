// Keeps the engine's arrangement in step with the project (ADR-0009 §3).
// Called every animation frame: it rebuilds the clip table from the
// project, and publishes only when it changed *and* the engine has
// acknowledged the previous publish — so the table being written is never
// the one being read. Until then the change simply waits for a later frame.
//
// One swap switches five tables together (ADR-0011 §3, ADR-0014 §1,
// ADR-0019 §2): clips, effect chains (built by EffectSync), the tempo
// table, the click grid and the notes. The engine reads all five from
// table `generation & 1`, so every publish writes all five. The loop region (ADR-0015 §2) lives in
// the arrangement header, so it's published the same way.

import {
  CLIP_GAIN_RANGE_DB,
  VOLUME_RANGE_DB,
  isAudioClip,
  type Project,
  type Track,
} from '../project/model';
import { TempoMap, type ClickSegment } from '../project/tempo';
import { EffectArena, EffectSync } from './effect-sync';
import {
  dbToLinear,
  OXIDAW_MAX_CLICK_SEGMENTS,
  OXIDAW_MAX_CLIPS,
  OXIDAW_MAX_NOTES,
  OXIDAW_MAX_TEMPO_SEGMENTS,
  OXIDAW_MAX_TRACKS,
} from './layout';
import type { SampleBank } from './sample-bank';
import { playbackSpans, type FadedClip } from './visible-spans';
import type { ClipEntry, LoopFrames, NoteEntry, TempoEntry } from './shared-engine';
import type { MonitorMode, TransportChannel } from './transport';

const U32_MAX = 0xffff_ffff;

/** What the sync needs from the engine; a `TransportChannel` with shared memory satisfies it. */
export type ArrangementTarget = Pick<
  TransportChannel,
  | 'setTrackGain'
  | 'setTrackPan'
  | 'swapArrangement'
  | 'setEffectParam'
  | 'setEffectEnabled'
  | 'setTrackMonitor'
> & {
  shared: NonNullable<TransportChannel['shared']>;
};

export interface SyncStatus {
  /** Audio and instrument tracks beyond the engine's 64 slots; they don't play. */
  tracksWithoutSlot: number;
  /** Clips that didn't fit the 1024-clip table or the u32 frame range; they don't play. */
  clipsDropped: number;
  /** Notes that didn't fit the 1024-note table or the u32 frame range; they don't play. */
  notesDropped: number;
  /** Effects beyond the 256-instance pool, or without effect memory; they don't play. */
  effectsDropped: number;
}

/** The automatic crossfade where clips meet (ADR-0016 §3): 10 ms. */
export function autoCrossfadeFrames(sampleRate: number): number {
  return Math.round(0.01 * sampleRate);
}

/** A clip's linear gain; the bottom of the range means −∞ dB. */
export function clipGain(gainDb: number): number {
  return gainDb > CLIP_GAIN_RANGE_DB[0] ? dbToLinear(gainDb) : 0;
}

/** A track's effective linear gain: volume, with mute and solo folded in (the engine only knows gain). */
export function effectiveGain(project: Project, trackId: string): number {
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track) return 0;
  const anySolo = project.tracks.some((t) => t.soloed);
  const audible = !track.muted && (!anySolo || track.soloed);
  // The bottom of the volume range means −∞ dB (model.ts).
  return audible && track.volumeDb > VOLUME_RANGE_DB[0] ? dbToLinear(track.volumeDb) : 0;
}

export class ArrangementSync {
  /** Track id → engine slot, for the session's lifetime (slots of deleted tracks are reused). */
  private readonly slots = new Map<string, number>();

  private target: ArrangementTarget | null = null;
  private sentGain: number[] = [];
  private sentPan: number[] = [];
  /** Per slot; a missing entry is 0 (off), which is what a new engine starts with. */
  private sentMonitor: MonitorMode[] = [];
  private buffersWritten = 0;
  private published = 0;
  private publishedClips: ClipEntry[] = [];
  private publishedNotes: NoteEntry[] = [];
  private publishedTempo: TempoEntry[] = [];
  private publishedClicks: ClickSegment[] = [];
  private publishedLoop: LoopFrames | null = null;
  private readonly effects: EffectSync;

  constructor(private readonly bank: SampleBank) {
    this.effects = new EffectSync(new EffectArena(bank.memory));
  }

  slotOf(trackId: string): number | undefined {
    return this.slots.get(trackId);
  }

  /**
   * `bufferIdOf` maps an asset id to its uploaded buffer (undefined while
   * it's still decoding); `ackedGeneration` is the engine's telemetry;
   * `monitorOf` says what each audio track should monitor right now (it
   * depends on arming, which isn't in the project). While a punch take
   * records, `recordingOn` holds the armed tracks: their clips inside the
   * loop region are left out, so an old take doesn't play under the new
   * one (ADR-0015 §3).
   */
  sync(
    project: Project,
    target: ArrangementTarget,
    ackedGeneration: number,
    bufferIdOf: (assetId: string) => number | undefined,
    monitorOf: (track: Track) => MonitorMode = () => 0,
    recordingOn: ReadonlySet<string> = new Set(),
  ): SyncStatus {
    if (target !== this.target) this.reset(target);
    const status: SyncStatus = {
      tracksWithoutSlot: 0,
      clipsDropped: 0,
      notesDropped: 0,
      effectsDropped: 0,
    };
    // `>>> 0` compares as u32, matching the engine's wrapping counter.
    const acked = ackedGeneration >>> 0 === this.published >>> 0;
    if (acked) this.effects.settled();
    // Audio tracks play clips and instrument tracks play notes (ADR-0019);
    // both take a slot, and slots are shared with `Layout::of` in Rust.
    const audioTracks = project.tracks.filter(hasSlot);
    this.assignSlots(audioTracks.map((t) => t.id));

    // Gain and pan go first: commands apply in order, so a newly
    // (re)assigned slot has its levels before its clips can sound.
    for (const track of audioTracks) {
      const slot = this.slots.get(track.id);
      if (slot === undefined) {
        status.tracksWithoutSlot += 1;
        continue;
      }
      const gain = effectiveGain(project, track.id);
      if (this.sentGain[slot] !== gain) {
        target.setTrackGain(slot, gain);
        this.sentGain[slot] = gain;
      }
      if (this.sentPan[slot] !== track.pan) {
        target.setTrackPan(slot, track.pan);
        this.sentPan[slot] = track.pan;
      }
    }
    this.syncMonitoring(audioTracks, target, monitorOf);

    // Clips are placed in beats (ADR-0010); the engine plays frames, so
    // each start is resolved through the current tempo map here. A tempo
    // edit changes the resolved frames, which republishes like any edit.
    const tempo = TempoMap.of(project);
    const region = loopFrames(project, tempo);
    const clips: ClipEntry[] = [];
    const notes: NoteEntry[] = [];
    for (const track of audioTracks) {
      const slot = this.slots.get(track.id);
      if (slot === undefined) continue;
      // A muted note clip plays nothing, like a muted audio clip.
      for (const clip of track.clips) {
        if (clip.muted) continue;
        for (const note of clip.notes ?? []) {
          const startFrame = tempo.beatToFrame(note.startBeat, project.sampleRate);
          const endFrame = tempo.beatToFrame(note.startBeat + note.lengthBeats, project.sampleRate);
          const lengthFrames = Math.max(1, endFrame - startFrame);
          if (startFrame + lengthFrames > U32_MAX) {
            status.notesDropped += 1;
            continue;
          }
          notes.push({
            trackSlot: slot,
            noteId: 0,
            pitch: note.pitch,
            velocity: Math.fround(note.velocity),
            startFrame,
            lengthFrames,
          });
        }
      }
      // The latest clip on top hides what's under it (ADR-0013 §2): each
      // clip becomes one entry per part of it that plays, crossfaded where
      // parts meet (ADR-0016 §3).
      const starts = track.clips.map((c) => tempo.beatToFrame(c.startBeat, project.sampleRate));
      const stacked: FadedClip[] = track.clips.map((c, i) => ({
        start: starts[i],
        length: c.lengthFrames,
        muted: c.muted,
        fadeIn: c.fadeInFrames,
        fadeOut: c.fadeOutFrames,
      }));
      // The hole is a silent clip on top of all the others.
      if (region && recordingOn.has(track.id)) {
        stacked.push({
          start: region.startFrame,
          length: region.endFrame - region.startFrame,
          muted: false,
          fadeIn: 0,
          fadeOut: 0,
          silent: true,
        });
      }
      const spans = playbackSpans(stacked, autoCrossfadeFrames(project.sampleRate));
      track.clips.forEach((clip, i) => {
        // A note clip has no asset (its notes were collected above).
        // Same shape as `Layout::of` in Rust.
        if (!isAudioClip(clip)) return;
        const bufferId = bufferIdOf(clip.assetId);
        if (bufferId === undefined) return; // still loading, or failed
        if (starts[i] + clip.lengthFrames > U32_MAX) {
          status.clipsDropped += 1;
          return;
        }
        const gain = clipGain(clip.gainDb);
        for (const span of spans[i]) {
          clips.push({
            bufferId,
            trackSlot: slot,
            startFrame: span.start,
            lengthFrames: span.end - span.start,
            sourceOffsetFrames: clip.offsetFrames + (span.start - starts[i]),
            gain,
            fadeInFrames: span.fadeIn,
            fadeOutFrames: span.fadeOut,
          });
        }
      });
    }
    // The engine indexes each slot's clips as one contiguous run.
    clips.sort((a, b) => a.trackSlot - b.trackSlot);
    if (clips.length > OXIDAW_MAX_CLIPS) {
      status.clipsDropped += clips.length - OXIDAW_MAX_CLIPS;
      clips.length = OXIDAW_MAX_CLIPS;
    }

    // The engine indexes each slot's notes as one run sorted by start, and
    // breaks ties in project order: `sort` is stable. Note ids are the
    // position in the table.
    notes.sort((a, b) => a.trackSlot - b.trackSlot || a.startFrame - b.startFrame);
    if (notes.length > OXIDAW_MAX_NOTES) {
      status.notesDropped += notes.length - OXIDAW_MAX_NOTES;
      notes.length = OXIDAW_MAX_NOTES;
    }
    notes.forEach((note, i) => (note.noteId = i));

    const effects = this.effects.layout(project, (id) => this.slots.get(id), project.sampleRate);
    status.effectsDropped = effects.dropped;
    const tempoSegments = tempo
      .engineSegments(project.sampleRate)
      .slice(0, OXIDAW_MAX_TEMPO_SEGMENTS);
    const clickSegments = tempo
      .clickSegments(project.sampleRate)
      .slice(0, OXIDAW_MAX_CLICK_SEGMENTS);

    const loop = project.loopEnabled ? region : null;
    const changed =
      !sameLoop(loop, this.publishedLoop) ||
      !sameClips(clips, this.publishedClips) ||
      !sameNotes(notes, this.publishedNotes) ||
      this.effects.changed(effects) ||
      !sameTempo(tempoSegments, this.publishedTempo) ||
      !sameClicks(clickSegments, this.publishedClicks);
    if (changed && acked) {
      for (; this.buffersWritten < this.bank.count; this.buffersWritten++) {
        target.shared.writeBuffer(this.buffersWritten, this.bank.entry(this.buffersWritten));
      }
      const generation = (this.published + 1) >>> 0;
      target.shared.writeArrangement(generation & 1, clips);
      target.shared.writeNotes(generation & 1, notes);
      target.shared.writeLoop(generation & 1, loop);
      target.shared.writeEffects(generation & 1, effects.entries);
      target.shared.writeTempo(generation & 1, tempoSegments);
      target.shared.writeClicks(generation & 1, clickSegments);
      target.swapArrangement(generation);
      this.published = generation;
      this.publishedClips = clips;
      this.publishedNotes = notes;
      this.publishedLoop = loop;
      this.publishedTempo = tempoSegments;
      this.publishedClicks = clickSegments;
      this.effects.published(effects, generation);
    }
    // After the swap: commands apply in order, so a change to an effect
    // published just now reaches the instance the swap creates.
    this.effects.sendChanges(project, target);
    return status;
  }

  /**
   * Monitoring sounds without any clips, so a slot whose track was deleted
   * must be switched off explicitly. A dropped command (full ring) isn't
   * recorded as sent, so the next frame retries it.
   */
  private syncMonitoring(
    audioTracks: Track[],
    target: ArrangementTarget,
    monitorOf: (track: Track) => MonitorMode,
  ): void {
    const wanted: MonitorMode[] = [];
    for (const track of audioTracks) {
      const slot = this.slots.get(track.id);
      // Only audio tracks take the input; an instrument track plays notes.
      if (slot !== undefined && track.kind === 'audio') wanted[slot] = monitorOf(track);
    }
    for (let slot = 0; slot < OXIDAW_MAX_TRACKS; slot++) {
      const mode = wanted[slot] ?? 0;
      if ((this.sentMonitor[slot] ?? 0) !== mode && target.setTrackMonitor(slot, mode)) {
        this.sentMonitor[slot] = mode;
      }
    }
  }

  /** A new engine starts at generation 0 with an empty arrangement, unit gains and no monitoring. */
  private reset(target: ArrangementTarget): void {
    this.target = target;
    this.sentGain = [];
    this.sentPan = [];
    this.sentMonitor = [];
    this.buffersWritten = 0;
    this.published = 0;
    this.publishedClips = [];
    this.publishedNotes = [];
    this.publishedLoop = null;
    this.publishedTempo = [];
    this.publishedClicks = [];
    this.effects.reset();
  }

  private assignSlots(trackIds: string[]): void {
    const live = new Set(trackIds);
    for (const id of [...this.slots.keys()]) if (!live.has(id)) this.slots.delete(id);
    const used = new Set(this.slots.values());
    let next = 0;
    for (const id of trackIds) {
      if (this.slots.has(id)) continue;
      while (used.has(next)) next++;
      if (next >= OXIDAW_MAX_TRACKS) return;
      this.slots.set(id, next);
      used.add(next);
    }
  }
}

/** Whether a track plays through an engine slot: audio and instrument tracks do. */
function hasSlot(track: Track): boolean {
  return track.kind === 'audio' || track.kind === 'instrument';
}

/** The project's loop region in frames; `null` without one or past the u32 range. */
function loopFrames(project: Project, tempo: TempoMap): LoopFrames | null {
  if (!project.loop) return null;
  const startFrame = tempo.beatToFrame(project.loop.startBeat, project.sampleRate);
  const endFrame = tempo.beatToFrame(project.loop.endBeat, project.sampleRate);
  return endFrame <= U32_MAX ? { startFrame, endFrame } : null;
}

function sameLoop(a: LoopFrames | null, b: LoopFrames | null): boolean {
  return a === b || (!!a && !!b && a.startFrame === b.startFrame && a.endFrame === b.endFrame);
}

function sameClips(a: ClipEntry[], b: ClipEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.bufferId === b[i].bufferId &&
        x.trackSlot === b[i].trackSlot &&
        x.startFrame === b[i].startFrame &&
        x.lengthFrames === b[i].lengthFrames &&
        x.sourceOffsetFrames === b[i].sourceOffsetFrames &&
        x.gain === b[i].gain &&
        x.fadeInFrames === b[i].fadeInFrames &&
        x.fadeOutFrames === b[i].fadeOutFrames,
    )
  );
}

function sameNotes(a: NoteEntry[], b: NoteEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.trackSlot === b[i].trackSlot &&
        x.pitch === b[i].pitch &&
        x.velocity === b[i].velocity &&
        x.startFrame === b[i].startFrame &&
        x.lengthFrames === b[i].lengthFrames,
    )
  );
}

function sameTempo(a: TempoEntry[], b: TempoEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.startFrame === b[i].startFrame &&
        Math.fround(x.secondsPerBeat) === Math.fround(b[i].secondsPerBeat),
    )
  );
}

function sameClicks(a: ClickSegment[], b: ClickSegment[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.startFrame === b[i].startFrame &&
        x.clicksPerBar === b[i].clicksPerBar &&
        x.firstClickInBar === b[i].firstClickInBar &&
        x.framesPerClick === b[i].framesPerClick,
    )
  );
}
