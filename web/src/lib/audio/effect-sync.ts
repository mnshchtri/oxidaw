// Keeps the engine's effect chains in step with the project (ADR-0011 §5).
// ArrangementSync drives it: chain layouts go out in the effect table with
// each arrangement swap, and parameter and bypass changes go out as
// commands in between.
//
// Each effect UUID gets an instance slot (0..255), an epoch and, if its
// type needs one, a region of effect memory. The engine tells instances
// apart by `(slot, epoch)`, so a slot can go to a new effect without the
// new one inheriting the old one's state. Slots and regions of removed
// effects are only reused once the engine has acknowledged a table
// without them: until then the engine may still be running them.

import {
  clampParam,
  effectType,
  memoryLength,
  type EffectInstance,
  type EffectType,
} from '../effects/catalog';
import type { Project } from '../project/model';
import { OXIDAW_MAX_EFFECTS, OXIDAW_MAX_INSERTS } from './layout';
import { SampleMemoryFullError } from './sample-bank';
import type { EffectEntry } from './shared-engine';
import type { TransportChannel } from './transport';

const PAGE_BYTES = 65_536;

export type EffectCommandTarget = Pick<TransportChannel, 'setEffectParam' | 'setEffectEnabled'>;

/** A region of effect memory: byte offset and length in f32s. Length 0 is "none" and costs nothing. */
export interface Region {
  byteOffset: number;
  length: number;
}

const NO_REGION: Region = { byteOffset: 0, length: 0 };

/**
 * Effect memory in the engine's linear memory, grown with `memory.grow`
 * like the sample bank's. Wasm memory can't shrink, so a released region
 * goes on a free list for its exact length and is zeroed when it's handed
 * out again (a fresh page is already zero).
 */
export class EffectArena {
  private readonly free = new Map<number, number[]>();
  /** The unused tail of the pages grown last. */
  private next = 0;
  private end = 0;

  constructor(private readonly memory: WebAssembly.Memory | null) {}

  /** Throws `SampleMemoryFullError` when memory can't grow. */
  alloc(length: number): Region {
    if (length === 0) return NO_REGION;
    if (!this.memory) throw new Error('no shared memory: effects are unavailable');
    const reused = this.free.get(length)?.pop();
    if (reused !== undefined) {
      this.zero({ byteOffset: reused, length });
      return { byteOffset: reused, length };
    }
    const bytes = length * 4;
    if (this.end - this.next < bytes) {
      const pages = Math.ceil(bytes / PAGE_BYTES);
      let oldPages: number;
      try {
        oldPages = this.memory.grow(pages);
      } catch {
        throw new SampleMemoryFullError('the 1 GiB limit is reached');
      }
      this.next = oldPages * PAGE_BYTES;
      this.end = this.next + pages * PAGE_BYTES;
    }
    const region = { byteOffset: this.next, length };
    // 16-byte aligned, which is more than the engine's f32 check needs.
    this.next += Math.ceil(bytes / 16) * 16;
    return region;
  }

  release(region: Region): void {
    if (region.length === 0) return;
    const list = this.free.get(region.length) ?? [];
    list.push(region.byteOffset);
    this.free.set(region.length, list);
  }

  zero(region: Region): void {
    if (region.length === 0 || !this.memory) return;
    // Re-read `buffer`: it may have grown since the last call.
    new Float32Array(this.memory.buffer, region.byteOffset, region.length).fill(0);
  }
}

interface Assignment {
  slot: number;
  epoch: number;
  typeId: number;
  region: Region;
}

interface Sent {
  enabled: boolean;
  params: number[];
}

/** One frame's chain layout: the table to publish if it differs from the last one. */
export interface EffectLayout {
  entries: EffectEntry[];
  /** Effects that got no slot or no memory; they don't play. */
  dropped: number;
}

export class EffectSync {
  private readonly assigned = new Map<string, Assignment>();
  /** Removed effects the engine may still run: released once `generation` is acknowledged. */
  private pending: { assignment: Assignment; generation?: number }[] = [];
  private nextEpoch = 1;
  /** Effects in the last published table, with the values the engine has for them. */
  private sent = new Map<string, Sent>();
  private publishedKey = '';

  constructor(private readonly arena: EffectArena) {}

  /**
   * The chains to publish: the master's (chain 0) and those of tracks
   * with an engine slot (chain `1 + slot`). Assigns resources to new
   * effects and retires those no longer in the project.
   */
  layout(
    project: Project,
    trackSlotOf: (trackId: string) => number | undefined,
    sampleRate: number,
  ): EffectLayout {
    const chains: [number, EffectInstance[]][] = [[0, project.masterEffects]];
    for (const track of project.tracks) {
      const slot = trackSlotOf(track.id);
      if (slot !== undefined) chains.push([1 + slot, track.effects]);
    }

    const live = new Set(chains.flatMap(([, chain]) => chain.map((e) => e.id)));
    for (const [id, assignment] of [...this.assigned]) {
      if (live.has(id)) continue;
      this.assigned.delete(id);
      // Never published: the engine hasn't seen it, so it's free now.
      if (this.sent.delete(id)) this.pending.push({ assignment });
      else this.releaseAssignment(assignment);
    }

    const entries: EffectEntry[] = [];
    let dropped = 0;
    for (const [chain, effects] of chains) {
      effects.slice(0, OXIDAW_MAX_INSERTS).forEach((effect, position) => {
        const type = effectType(effect.type);
        const assignment = type && this.assign(effect.id, type, sampleRate);
        if (!type || !assignment) {
          dropped += 1;
          return;
        }
        entries.push({
          instanceSlot: assignment.slot,
          typeId: assignment.typeId,
          epoch: assignment.epoch,
          chain,
          position,
          enabled: effect.enabled,
          arenaOffset: assignment.region.byteOffset,
          arenaLen: assignment.region.length,
          params: paramValues(type, effect),
        });
      });
      dropped += Math.max(0, effects.length - OXIDAW_MAX_INSERTS);
    }
    return { entries, dropped };
  }

  /** Whether `layout` differs from the published one. Values don't count: only a new instance reads them. */
  changed(layout: EffectLayout): boolean {
    return layoutKey(layout.entries) !== this.publishedKey;
  }

  /**
   * Records that `layout` went out as `generation`. New instances start
   * from the table's values, so those count as sent.
   */
  published(layout: EffectLayout, generation: number): void {
    this.publishedKey = layoutKey(layout.entries);
    for (const item of this.pending) item.generation ??= generation;
    const ids = new Map([...this.assigned].map(([id, a]) => [`${a.slot}:${a.epoch}`, id]));
    const sent = new Map<string, Sent>();
    for (const entry of layout.entries) {
      const id = ids.get(`${entry.instanceSlot}:${entry.epoch}`);
      if (id === undefined) continue;
      sent.set(id, this.sent.get(id) ?? { enabled: entry.enabled, params: [...entry.params] });
    }
    this.sent = sent;
  }

  /**
   * Called when the engine has acknowledged the last published table:
   * every effect removed before that publish is no longer running, so its
   * slot and memory are free.
   */
  settled(): void {
    this.pending = this.pending.filter((item) => {
      if (item.generation === undefined) return true;
      this.releaseAssignment(item.assignment);
      return false;
    });
  }

  /**
   * Sends bypass and parameter changes for published effects, compared
   * with what was last sent. A dropped command (ring full) isn't recorded,
   * so the next frame retries it.
   */
  sendChanges(project: Project, target: EffectCommandTarget): void {
    const chains = [project.masterEffects, ...project.tracks.map((t) => t.effects)];
    for (const effect of chains.flat()) {
      const sent = this.sent.get(effect.id);
      const assignment = this.assigned.get(effect.id);
      const type = effectType(effect.type);
      if (!sent || !assignment || !type) continue;
      if (
        sent.enabled !== effect.enabled &&
        target.setEffectEnabled(assignment.slot, effect.enabled)
      ) {
        sent.enabled = effect.enabled;
      }
      paramValues(type, effect).forEach((value, index) => {
        if (sent.params[index] !== value && target.setEffectParam(assignment.slot, index, value)) {
          sent.params[index] = value;
        }
      });
    }
  }

  /**
   * A new engine has an empty pool and knows no table: everything is
   * republished, and every region is zeroed again because the old
   * engine's instances left their state in it.
   */
  reset(): void {
    for (const { assignment } of this.pending) this.releaseAssignment(assignment);
    this.pending = [];
    for (const assignment of this.assigned.values()) this.arena.zero(assignment.region);
    this.sent = new Map();
    this.publishedKey = '';
  }

  private assign(id: string, type: EffectType, sampleRate: number): Assignment | null {
    const existing = this.assigned.get(id);
    if (existing) return existing;
    const used = new Set([
      ...[...this.assigned.values()].map((a) => a.slot),
      ...this.pending.map((p) => p.assignment.slot),
    ]);
    let slot = 0;
    while (used.has(slot)) slot++;
    if (slot >= OXIDAW_MAX_EFFECTS) return null;
    let region: Region;
    try {
      region = this.arena.alloc(memoryLength(type, sampleRate));
    } catch {
      return null; // out of memory: the effect doesn't play (reported as dropped)
    }
    const assignment = { slot, epoch: this.nextEpoch, typeId: type.typeId, region };
    this.nextEpoch = (this.nextEpoch + 1) >>> 0 || 1;
    this.assigned.set(id, assignment);
    return assignment;
  }

  private releaseAssignment(assignment: Assignment): void {
    this.arena.release(assignment.region);
  }
}

/** `effect`'s parameters in engine index order, each valid for its descriptor. */
function paramValues(type: EffectType, effect: EffectInstance): number[] {
  // `Math.fround`: the table and commands carry f32s, so comparing the
  // rounded values avoids resending a value the engine already has.
  return type.params.map((p) => Math.fround(clampParam(p, effect.params[p.id] ?? p.default)));
}

function layoutKey(entries: readonly EffectEntry[]): string {
  return entries
    .map(
      (e) => `${e.instanceSlot}:${e.epoch}:${e.chain}:${e.position}:${e.arenaOffset}:${e.arenaLen}`,
    )
    .join(',');
}
