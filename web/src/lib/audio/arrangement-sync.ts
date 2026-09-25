// Keeps the engine's arrangement in step with the project (ADR-0009 §3).
// Called every animation frame: it rebuilds the clip table from the
// project, and publishes only when it changed *and* the engine has
// acknowledged the previous publish — so the table being written is never
// the one being read. Until then the change simply waits for a later frame.

import { VOLUME_RANGE_DB, type Project } from '../project/model';
import { TempoMap } from '../project/tempo';
import { dbToLinear, OXIDAW_MAX_CLIPS, OXIDAW_MAX_TRACKS } from './layout';
import type { SampleBank } from './sample-bank';
import type { ClipEntry } from './shared-engine';
import type { TransportChannel } from './transport';

const U32_MAX = 0xffff_ffff;

/** What the sync needs from the engine; a `TransportChannel` with shared memory satisfies it. */
export type ArrangementTarget = Pick<
  TransportChannel,
  'setTrackGain' | 'setTrackPan' | 'swapArrangement'
> & {
  shared: NonNullable<TransportChannel['shared']>;
};

export interface SyncStatus {
  /** Audio tracks beyond the engine's 64 slots; they don't play. */
  tracksWithoutSlot: number;
  /** Clips that didn't fit the 1024-clip table or the u32 frame range; they don't play. */
  clipsDropped: number;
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
  private buffersWritten = 0;
  private published = 0;
  private publishedClips: ClipEntry[] = [];

  constructor(private readonly bank: SampleBank) {}

  slotOf(trackId: string): number | undefined {
    return this.slots.get(trackId);
  }

  /**
   * `bufferIdOf` maps an asset id to its uploaded buffer (undefined while
   * it's still decoding); `ackedGeneration` is the engine's telemetry.
   */
  sync(
    project: Project,
    target: ArrangementTarget,
    ackedGeneration: number,
    bufferIdOf: (assetId: string) => number | undefined,
  ): SyncStatus {
    if (target !== this.target) this.reset(target);
    const status: SyncStatus = { tracksWithoutSlot: 0, clipsDropped: 0 };
    const audioTracks = project.tracks.filter((t) => t.kind === 'audio');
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

    // Clips are placed in beats (ADR-0010); the engine plays frames, so
    // each start is resolved through the current tempo map here. A tempo
    // edit changes the resolved frames, which republishes like any edit.
    const tempo = TempoMap.of(project);
    const clips: ClipEntry[] = [];
    for (const track of audioTracks) {
      const slot = this.slots.get(track.id);
      if (slot === undefined) continue;
      for (const clip of track.clips) {
        const bufferId = bufferIdOf(clip.assetId);
        if (bufferId === undefined) continue; // still loading, or failed
        const startFrame = tempo.beatToFrame(clip.startBeat, project.sampleRate);
        if (startFrame + clip.lengthFrames > U32_MAX) {
          status.clipsDropped += 1;
          continue;
        }
        clips.push({
          bufferId,
          trackSlot: slot,
          startFrame,
          lengthFrames: clip.lengthFrames,
          sourceOffsetFrames: clip.offsetFrames,
        });
      }
    }
    // The engine indexes each slot's clips as one contiguous run.
    clips.sort((a, b) => a.trackSlot - b.trackSlot);
    if (clips.length > OXIDAW_MAX_CLIPS) {
      status.clipsDropped += clips.length - OXIDAW_MAX_CLIPS;
      clips.length = OXIDAW_MAX_CLIPS;
    }

    const changed = !sameClips(clips, this.publishedClips);
    // `>>> 0` compares as u32, matching the engine's wrapping counter.
    if (changed && ackedGeneration >>> 0 === this.published >>> 0) {
      for (; this.buffersWritten < this.bank.count; this.buffersWritten++) {
        target.shared.writeBuffer(this.buffersWritten, this.bank.entry(this.buffersWritten));
      }
      const generation = (this.published + 1) >>> 0;
      target.shared.writeArrangement(generation & 1, clips);
      target.swapArrangement(generation);
      this.published = generation;
      this.publishedClips = clips;
    }
    return status;
  }

  /** A new engine starts at generation 0 with an empty arrangement and unit gains. */
  private reset(target: ArrangementTarget): void {
    this.target = target;
    this.sentGain = [];
    this.sentPan = [];
    this.buffersWritten = 0;
    this.published = 0;
    this.publishedClips = [];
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

function sameClips(a: ClipEntry[], b: ClipEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.bufferId === b[i].bufferId &&
        x.trackSlot === b[i].trackSlot &&
        x.startFrame === b[i].startFrame &&
        x.lengthFrames === b[i].lengthFrames &&
        x.sourceOffsetFrames === b[i].sourceOffsetFrames,
    )
  );
}
