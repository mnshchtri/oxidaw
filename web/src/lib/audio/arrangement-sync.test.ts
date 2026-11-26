import { describe, expect, it } from 'vitest';
import {
  CLIP_GAIN_RANGE_DB,
  CLIP_LEVEL_DEFAULTS,
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  framesToBeatAt,
  type Project,
} from '../project/model';
import { createEffect, effectType } from '../effects/catalog';
import { ArrangementSync, effectiveGain, type ArrangementTarget } from './arrangement-sync';
import { EffectArena } from './effect-sync';
import {
  arrangementTableOffset,
  ARRANGEMENT_HEADER_SIZE,
  BUFFER_TABLE_OFFSET,
  clickTableOffset,
  effectTableOffset,
  noteTableOffset,
  OXIDAW_SHM_BYTES,
  tempoTableOffset,
} from './layout';
import { SampleBank } from './sample-bank';
import { SharedEngineView } from './shared-engine';

function fakeEngine() {
  const block = new ArrayBuffer(OXIDAW_SHM_BYTES);
  const log: string[] = [];
  /** Set to make the next effect commands fail, as a full ring would. */
  const ring = { full: false };
  const target: ArrangementTarget = {
    shared: new SharedEngineView(block),
    setTrackGain: (slot, gain) => log.push(`gain ${slot} ${gain.toFixed(3)}`),
    setTrackPan: (slot, pan) => log.push(`pan ${slot} ${pan}`),
    swapArrangement: (generation) => log.push(`swap ${generation}`),
    setEffectParam: (slot, param, value) => {
      if (ring.full) return false;
      log.push(`fx ${slot} param ${param} ${value}`);
      return true;
    },
    setEffectEnabled: (slot, enabled) => {
      if (ring.full) return false;
      log.push(`fx ${slot} ${enabled ? 'on' : 'off'}`);
      return true;
    },
    setTrackMonitor: (slot, mode) => {
      if (ring.full) return false;
      log.push(`monitor ${slot} ${mode}`);
      return true;
    },
  };
  const u32 = new Uint32Array(block);
  const f32 = new Float32Array(block);
  /** Effect records as `[slot, typeId, epoch, chain, position, enabled, arenaOffset, arenaLen]`. */
  const effects = (t: number) => {
    const base = effectTableOffset(t) / 4;
    return Array.from({ length: u32[base] }, (_, i) => {
      const w = base + (0x40 + i * 128) / 4;
      return Array.from(u32.subarray(w, w + 8));
    });
  };
  const effectParams = (t: number, i: number) => {
    const w = (effectTableOffset(t) + 0x40 + i * 128 + 32) / 4;
    return Array.from(f32.subarray(w, w + 16));
  };
  const tempo = (t: number) => {
    const base = tempoTableOffset(t) / 4;
    return Array.from({ length: u32[base] }, (_, i) => [
      u32[base + 16 + i * 2],
      f32[base + 16 + i * 2 + 1],
    ]);
  };
  /** Click segments as `[startFrame, clicksPerBar, firstClickInBar, framesPerClick]`. */
  const clicks = (t: number) => {
    const base = clickTableOffset(t);
    const f64 = new Float64Array(block);
    return Array.from({ length: u32[base / 4] }, (_, i) => {
      const at = base + 0x40 + i * 16;
      const packed = u32[at / 4 + 1];
      return [u32[at / 4], packed & 0xffff, packed >>> 16, f64[at / 8 + 1]];
    });
  };
  const table = (t: number) => {
    const base = arrangementTableOffset(t) / 4;
    const count = u32[base];
    return Array.from({ length: count }, (_, i) => {
      const w = base + (ARRANGEMENT_HEADER_SIZE + i * 32) / 4;
      return Array.from(u32.subarray(w, w + 5));
    });
  };
  /** Each record's `[gain, fadeInFrames, fadeOutFrames]` (v7). */
  const levels = (t: number) =>
    Array.from({ length: u32[arrangementTableOffset(t) / 4] }, (_, i) => {
      const w = (arrangementTableOffset(t) + ARRANGEMENT_HEADER_SIZE + i * 32) / 4;
      return [f32[w + 5], u32[w + 6], u32[w + 7]];
    });
  /** Note records as `[trackSlot, noteId, pitch, velocity, startFrame, lengthFrames]`. */
  const notes = (t: number) => {
    const base = noteTableOffset(t);
    return Array.from({ length: u32[base / 4] }, (_, i) => {
      const w = (base + 0x40 + i * 24) / 4;
      return [u32[w], u32[w + 1], u32[w + 2], f32[w + 3], u32[w + 4], u32[w + 5]];
    });
  };
  /** The loop words of table `t`'s header, `[start, end]`. */
  const loop = (t: number) =>
    Array.from(u32.subarray(arrangementTableOffset(t) / 4 + 1, arrangementTableOffset(t) / 4 + 3));
  return {
    target,
    log,
    table,
    notes,
    levels,
    u32,
    effects,
    effectParams,
    tempo,
    clicks,
    ring,
    loop,
  };
}

/** `frame` as a beat in the default project (120 BPM, 48 kHz): 24 000 frames per beat. */
const beatOf = (frame: number) => framesToBeatAt(frame, 120, 48_000);

function project(): Project {
  const p = createProject(DEFAULT_PROJECT_OPTIONS);
  // The instrument track is last, so the audio tracks keep slots 0 and 1.
  p.tracks.push(createTrack(p, 'audio'), createTrack(p, 'audio'), createTrack(p, 'instrument'));
  const clip = (assetId: string, startFrame: number) => ({
    id: crypto.randomUUID(),
    assetId,
    startBeat: beatOf(startFrame),
    offsetFrames: 10,
    lengthFrames: 100,
    muted: false,
    lane: 0,
    ...CLIP_LEVEL_DEFAULTS,
  });
  p.tracks[1].clips.push(clip('asset-b', 500));
  p.tracks[0].clips.push(clip('asset-a', 0));
  return p;
}

function bankWith(n: number): SampleBank {
  const bank = new SampleBank(new WebAssembly.Memory({ initial: 1, maximum: 16 }));
  for (let i = 0; i < n; i++) bank.upload(new Float32Array(200), 1);
  return bank;
}

const buffers: Record<string, number> = { 'asset-a': 0, 'asset-b': 1 };

describe('ArrangementSync', () => {
  it('sends levels, then writes buffers and table 1, then swaps', () => {
    const p = project();
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);

    expect(engine.log).toEqual([
      'gain 0 1.000',
      'pan 0 0',
      'gain 1 1.000',
      'pan 1 0',
      'gain 2 1.000',
      'pan 2 0',
      'swap 1',
    ]);
    // Sorted by slot; the instrument track has a slot but no notes.
    expect(engine.table(1)).toEqual([
      [0, 0, 0, 100, 10],
      [1, 1, 500, 100, 10],
    ]);
    expect(engine.u32[BUFFER_TABLE_OFFSET / 4 + 4]).toBe(2 * 65_536); // buffer 1's byte offset
  });

  it('plays only the uncovered parts of a clip under a later one, and skips muted clips', () => {
    const p = project();
    const [under] = p.tracks[0].clips;
    // A second clip on top, over frames 40..140 of the first (0..100).
    p.tracks[0].clips.push({ ...under, id: crypto.randomUUID(), startBeat: beatOf(40) });
    p.tracks[1].clips[0].muted = true;
    const engine = fakeEngine();
    new ArrangementSync(bankWith(2)).sync(p, engine.target, 0, (id) => buffers[id]);
    // The first carries on under the second for a crossfade, which the
    // 10 ms default would make 480 frames, clamped to half the upper span.
    expect(engine.table(1)).toEqual([
      [0, 0, 0, 90, 10],
      [0, 0, 40, 100, 10],
    ]);
    expect(engine.levels(1)).toEqual([
      [1, 0, 50],
      [1, 50, 0],
    ]);
  });

  it('publishes clip gain and fades, and republishes when they change', () => {
    const p = project();
    Object.assign(p.tracks[0].clips[0], { fadeInFrames: 20, fadeOutFrames: 30, gainDb: -6 });
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    const [gain, fadeIn, fadeOut] = engine.levels(1)[0];
    expect(gain).toBeCloseTo(0.501, 3);
    expect([fadeIn, fadeOut]).toEqual([20, 30]);
    expect(engine.levels(1)[1]).toEqual([1, 0, 0]);

    // The bottom of the range is silence.
    p.tracks[0].clips[0].gainDb = CLIP_GAIN_RANGE_DB[0];
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.levels(0)[0][0]).toBe(0);
  });

  it('waits for the ack before writing the other table', () => {
    const p = project();
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    p.tracks[0].clips[0].startBeat = beatOf(48);

    sync.sync(p, engine.target, 0, (id) => buffers[id]); // engine hasn't switched yet
    expect(engine.log.filter((l) => l.startsWith('swap'))).toEqual(['swap 1']);
    expect(engine.table(0)).toEqual([]);

    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.table(0)[0]).toEqual([0, 0, 48, 100, 10]);
  });

  it('resolves clip starts through the tempo map, so a tempo edit moves them', () => {
    const p = project();
    p.tracks[1].clips[0].startBeat = 2;
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    expect(engine.table(1)[1][2]).toBe(48_000); // beat 2 at 120 BPM: 1 s

    p.tempoMap[0].bpm = 60;
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.table(0)[1][2]).toBe(96_000); // same beat, now 2 s in
  });

  it('publishes nothing when nothing changed', () => {
    const p = project();
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    const before = engine.log.length;
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.length).toBe(before);
  });

  it('skips clips whose audio is still loading', () => {
    const p = project();
    const engine = fakeEngine();
    new ArrangementSync(bankWith(1)).sync(p, engine.target, 0, (id) =>
      id === 'asset-a' ? 0 : undefined,
    );
    expect(engine.table(1)).toHaveLength(1);
  });

  it('starts over for a new engine', () => {
    const p = project();
    const first = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, first.target, 0, (id) => buffers[id]);
    const second = fakeEngine();
    sync.sync(p, second.target, 0, (id) => buffers[id]);
    expect(second.log.at(-1)).toBe('swap 1');
    expect(second.table(1)).toHaveLength(2);
  });

  it('reuses the slot of a deleted track', () => {
    const p = project();
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    const removed = p.tracks.shift()!;
    const added = createTrack(p, 'audio');
    p.tracks.push(added);
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(sync.slotOf(removed.id)).toBeUndefined();
    expect(sync.slotOf(added.id)).toBe(0);
  });
});

describe('ArrangementSync effects and tempo (ADR-0011)', () => {
  const eq3 = () => createEffect(effectType('eq3')!);
  const peq = () => createEffect(effectType('parametric_eq')!);
  const fxLog = (log: string[]) => log.filter((l) => l.startsWith('fx') || l.startsWith('swap'));

  it('publishes chains and tempo in the same table as the clips', () => {
    const p = project();
    const [a, b, m, i] = [eq3(), peq(), eq3(), eq3()];
    a.params.low_gain = 6;
    b.enabled = false;
    p.tracks[1].effects.push(a, b); // audio track in slot 1
    p.tracks[2].effects.push(i); // instrument track in slot 2
    p.masterEffects.push(m);
    const engine = fakeEngine();
    const status = new ArrangementSync(bankWith(2)).sync(p, engine.target, 0, (id) => buffers[id]);

    expect(status.effectsDropped).toBe(0);
    // Master first (chain 0), then chain 1 + slot; slots in first-seen order.
    expect(engine.effects(1)).toEqual([
      [0, 1, 1, 0, 0, 1, 0, 0],
      [1, 1, 2, 2, 0, 1, 0, 0],
      [2, 2, 3, 2, 1, 0, 0, 0],
      [3, 1, 4, 3, 0, 1, 0, 0],
    ]);
    expect(engine.effectParams(1, 1).slice(0, 8)).toEqual([
      6,
      120,
      0,
      1000,
      Math.fround(0.7),
      0,
      8000,
      0,
    ]);
    expect(engine.effects(0)).toEqual([]);
    expect(engine.tempo(1)).toEqual([[0, 0.5]]);
    // No commands: new instances start from the table's values.
    expect(fxLog(engine.log)).toEqual(['swap 1']);
  });

  it('sends parameter and bypass changes as commands, retrying dropped ones', () => {
    const p = project();
    const effect = eq3();
    p.tracks[0].effects.push(effect);
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);

    p.tracks[0].effects[0].params.mid_gain = -3;
    p.tracks[0].effects[0].enabled = false;
    engine.ring.full = true;
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    engine.ring.full = false;
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    // Sent once, after the retry; no republish for a value change.
    expect(fxLog(engine.log)).toEqual(['swap 1', 'fx 0 off', 'fx 0 param 2 -3']);
  });

  it("keeps an effect's slot and epoch when it moves, so the engine keeps its state", () => {
    const p = project();
    const [a, b] = [eq3(), eq3()];
    p.masterEffects.push(a, b);
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    p.masterEffects.reverse();
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.effects(0).map((e) => e.slice(0, 5))).toEqual([
      [1, 1, 2, 0, 0],
      [0, 1, 1, 0, 1],
    ]);
  });

  it("reuses a removed effect's slot only after the engine acknowledges the table without it", () => {
    const p = project();
    const [a, b] = [eq3(), eq3()];
    p.masterEffects.push(a);
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);

    p.masterEffects = [b];
    sync.sync(p, engine.target, 1, (id) => buffers[id]); // publishes 2: b in slot 1
    expect(engine.effects(0)).toEqual([[1, 1, 2, 0, 0, 1, 0, 0]]);

    // Generation 2 isn't acknowledged yet, so the engine may still run
    // `a` in slot 0: a new effect gets another slot.
    p.masterEffects.push(eq3());
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    sync.sync(p, engine.target, 2, (id) => buffers[id]);
    expect(engine.effects(1).map((e) => e[0])).toEqual([1, 2]);

    // Acknowledged: slot 0 is free, and the next effect gets it with a new epoch.
    p.masterEffects.push(eq3());
    sync.sync(p, engine.target, 3, (id) => buffers[id]);
    expect(engine.effects(0).at(-1)).toEqual([0, 1, 4, 0, 2, 1, 0, 0]);
  });

  it('republishes when the tempo changes, even with no clips', () => {
    const p = project();
    for (const t of p.tracks) t.clips = [];
    p.tempoMap.push({ beat: 4, bpm: 60 });
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(0));
    sync.sync(p, engine.target, 0, () => undefined);
    expect(engine.tempo(1)).toEqual([
      [0, 0.5],
      [96_000, 1],
    ]);
    p.tempoMap[1].bpm = 120;
    sync.sync(p, engine.target, 1, () => undefined);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.tempo(0)[1]).toEqual([96_000, 0.5]);
  });

  it('publishes the click grid with the tempo, and republishes on a meter change', () => {
    const p = project();
    for (const t of p.tracks) t.clips = [];
    p.tempoMap.push({ beat: 4, bpm: 60 });
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(0));
    sync.sync(p, engine.target, 0, () => undefined);
    expect(engine.clicks(1)).toEqual([
      [0, 4, 0, 24_000],
      [96_000, 4, 0, 48_000],
    ]);
    p.meterMap.push({ bar: 1, numerator: 6, denominator: 8 });
    sync.sync(p, engine.target, 1, () => undefined);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.clicks(0)).toEqual([
      [0, 4, 0, 24_000],
      [96_000, 6, 0, 24_000],
    ]);
  });

  it('republishes every effect for a new engine', () => {
    const p = project();
    p.masterEffects.push(eq3());
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, fakeEngine().target, 0, (id) => buffers[id]);
    const second = fakeEngine();
    sync.sync(p, second.target, 0, (id) => buffers[id]);
    expect(second.effects(1)).toHaveLength(1);
  });

  it('drops effects past the pool size and reports them', () => {
    const p = createProject(DEFAULT_PROJECT_OPTIONS);
    for (let i = 0; i < 33; i++) {
      const track = createTrack(p, 'audio');
      track.effects = Array.from({ length: 8 }, eq3);
      p.tracks.push(track);
    }
    const engine = fakeEngine();
    const status = new ArrangementSync(bankWith(0)).sync(p, engine.target, 0, () => undefined);
    expect(status.effectsDropped).toBe(33 * 8 - 256);
    expect(engine.effects(1)).toHaveLength(256);
  });
});

describe('ArrangementSync monitoring', () => {
  const monitors = (log: string[]) => log.filter((l) => l.startsWith('monitor'));

  it('sends monitor modes on change only, and switches off a deleted track’s slot', () => {
    const p = project();
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    const armed = new Set([p.tracks[1].id]);
    const monitorOf = (t: { id: string }) => (armed.has(t.id) ? 3 : 0);
    sync.sync(p, engine.target, 0, (id) => buffers[id], monitorOf);
    expect(monitors(engine.log)).toEqual(['monitor 1 3']);

    sync.sync(p, engine.target, 1, (id) => buffers[id], monitorOf);
    expect(monitors(engine.log)).toEqual(['monitor 1 3']);

    p.tracks.splice(1, 1);
    sync.sync(p, engine.target, 1, (id) => buffers[id], monitorOf);
    expect(monitors(engine.log)).toEqual(['monitor 1 3', 'monitor 1 0']);
  });

  it('retries a monitor command the full ring dropped', () => {
    const p = project();
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    engine.ring.full = true;
    sync.sync(
      p,
      engine.target,
      0,
      (id) => buffers[id],
      () => 1,
    );
    expect(monitors(engine.log)).toEqual([]);
    engine.ring.full = false;
    sync.sync(
      p,
      engine.target,
      0,
      (id) => buffers[id],
      () => 1,
    );
    expect(monitors(engine.log)).toEqual(['monitor 0 1', 'monitor 1 1']);
  });

  it('resends monitoring to a new engine', () => {
    const p = project();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(
      p,
      fakeEngine().target,
      0,
      (id) => buffers[id],
      () => 2,
    );
    const second = fakeEngine();
    sync.sync(
      p,
      second.target,
      0,
      (id) => buffers[id],
      () => 2,
    );
    expect(monitors(second.log)).toEqual(['monitor 0 2', 'monitor 1 2']);
  });
});

describe('EffectArena', () => {
  it('hands out zeroed regions and reuses released ones by length, zeroing them again', () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 16 });
    const arena = new EffectArena(memory);
    expect(arena.alloc(0)).toEqual({ byteOffset: 0, length: 0 });
    const a = arena.alloc(100);
    const b = arena.alloc(100);
    expect(a.byteOffset).toBe(65_536); // the first grown page
    expect(b.byteOffset).toBe(65_536 + 400);
    new Float32Array(memory.buffer, a.byteOffset, 100).fill(1);
    arena.release(a);
    const c = arena.alloc(100);
    expect(c).toEqual(a);
    expect(new Float32Array(memory.buffer, c.byteOffset, 100).every((x) => x === 0)).toBe(true);
    const big = arena.alloc(20_000); // doesn't fit the page's tail: grows 2 more pages
    expect(big.byteOffset).toBe(2 * 65_536);
  });
});

describe('effectiveGain', () => {
  it('folds volume, mute and solo into one gain', () => {
    const p = project();
    const [a, , b] = p.tracks;
    a.volumeDb = -20;
    expect(effectiveGain(p, a.id)).toBeCloseTo(0.1);
    a.muted = true;
    expect(effectiveGain(p, a.id)).toBe(0);
    a.muted = false;
    b.soloed = true;
    expect(effectiveGain(p, a.id)).toBe(0);
    expect(effectiveGain(p, b.id)).toBe(1);
    b.volumeDb = -60;
    expect(effectiveGain(p, b.id)).toBe(0);
  });
});

describe('ArrangementSync loop and punch (ADR-0015)', () => {
  it('publishes the loop region in frames only while Loop is on', () => {
    const p = project();
    p.loop = { startBeat: 1, endBeat: 3 };
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    expect(engine.loop(1)).toEqual([0, 0]);

    p.loopEnabled = true;
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.loop(0)).toEqual([24_000, 72_000]);
    // Clips are written with it: the table is complete.
    expect(engine.table(0)).toHaveLength(2);

    // A tempo edit moves the region's frames.
    p.tempoMap[0].bpm = 60;
    sync.sync(p, engine.target, 2, (id) => buffers[id]);
    expect(engine.loop(1)).toEqual([48_000, 144_000]);

    p.loopEnabled = false;
    sync.sync(p, engine.target, 3, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 4');
    expect(engine.loop(0)).toEqual([0, 0]);
    const before = engine.log.length;
    sync.sync(p, engine.target, 4, (id) => buffers[id]);
    expect(engine.log.length).toBe(before);
  });

  it('leaves out clips inside the region on the tracks being recorded', () => {
    const p = project();
    // Track 0's clip covers frames 0..100; punch over 40..60 of it.
    p.loop = { startBeat: beatOf(40), endBeat: beatOf(60) };
    p.punchEnabled = true;
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    const recording = new Set([p.tracks[0].id]);
    sync.sync(p, engine.target, 0, (id) => buffers[id], undefined, recording);
    // The clip fades out into the hole and back in: 10 frames each side,
    // half the hole.
    expect(engine.table(1)).toEqual([
      [0, 0, 0, 50, 10],
      [0, 0, 50, 50, 60],
      [1, 1, 500, 100, 10],
    ]);
    expect(engine.levels(1).slice(0, 2)).toEqual([
      [1, 0, 10],
      [1, 10, 0],
    ]);
    // Punch alone doesn't loop.
    expect(engine.loop(1)).toEqual([0, 0]);

    // When the recording ends, the clip plays whole again.
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.table(0)).toEqual([
      [0, 0, 0, 100, 10],
      [1, 1, 500, 100, 10],
    ]);
  });
});

describe('ArrangementSync notes (ADR-0019 §2)', () => {
  const noteClip = (p: Project, notes: { start: number; length: number; pitch: number }[]) => ({
    id: crypto.randomUUID(),
    startBeat: 0,
    offsetFrames: 0,
    lengthFrames: 1,
    muted: false,
    lane: 0,
    ...CLIP_LEVEL_DEFAULTS,
    notes: notes.map((n) => ({
      id: crypto.randomUUID(),
      pitch: n.pitch,
      startBeat: n.start,
      lengthBeats: n.length,
      velocity: 0.5,
    })),
  });

  it('publishes an instrument track’s notes in frames, sorted by slot then start', () => {
    const p = project();
    // The instrument track is slot 2; its notes are given out of order.
    p.tracks[2].clips.push(
      noteClip(p, [
        { start: 2, length: 1, pitch: 64 },
        { start: 0, length: 0.5, pitch: 60 },
      ]),
    );
    const engine = fakeEngine();
    new ArrangementSync(bankWith(2)).sync(p, engine.target, 0, (id) => buffers[id]);
    // 120 BPM at 48 kHz: 24 000 frames a beat.
    expect(engine.notes(1)).toEqual([
      [2, 0, 60, 0.5, 0, 12_000],
      [2, 1, 64, 0.5, 48_000, 24_000],
    ]);
    expect(engine.notes(0)).toEqual([]);
  });

  it('leaves out the notes of a muted clip, and republishes when a note changes', () => {
    const p = project();
    const muted = noteClip(p, [{ start: 0, length: 1, pitch: 60 }]);
    muted.muted = true;
    p.tracks[2].clips.push(muted, noteClip(p, [{ start: 1, length: 1, pitch: 62 }]));
    const engine = fakeEngine();
    const sync = new ArrangementSync(bankWith(2));
    sync.sync(p, engine.target, 0, (id) => buffers[id]);
    expect(engine.notes(1).map((n) => n[2])).toEqual([62]);

    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 1'); // nothing changed

    p.tracks[2].clips[1].notes![0].pitch = 65;
    sync.sync(p, engine.target, 1, (id) => buffers[id]);
    expect(engine.log.at(-1)).toBe('swap 2');
    expect(engine.notes(0).map((n) => n[2])).toEqual([65]);
  });

  it('keeps project order among notes that start together', () => {
    const p = project();
    p.tracks[2].clips.push(
      noteClip(p, [
        { start: 1, length: 1, pitch: 67 },
        { start: 1, length: 1, pitch: 60 },
        { start: 1, length: 1, pitch: 64 },
      ]),
    );
    const engine = fakeEngine();
    new ArrangementSync(bankWith(2)).sync(p, engine.target, 0, (id) => buffers[id]);
    expect(engine.notes(1).map((n) => n[2])).toEqual([67, 60, 64]);
  });

  it('counts the notes past the table size as dropped', () => {
    const p = project();
    const many = Array.from({ length: 1030 }, (_, i) => ({ start: i, length: 1, pitch: 60 }));
    p.tracks[2].clips.push(noteClip(p, many));
    const engine = fakeEngine();
    const status = new ArrangementSync(bankWith(2)).sync(p, engine.target, 0, (id) => buffers[id]);
    expect(status.notesDropped).toBe(6);
    expect(engine.notes(1)).toHaveLength(1024);
  });

  it('ends the arrangement at the last note, so a notes-only project has a length', () => {
    const p = createProject(DEFAULT_PROJECT_OPTIONS);
    p.tracks.push(createTrack(p, 'instrument'));
    p.tracks[0].clips.push(noteClip(p, [{ start: 3, length: 2, pitch: 60 }]));
    const engine = fakeEngine();
    new ArrangementSync(bankWith(0)).sync(p, engine.target, 0, () => undefined);
    expect(engine.target.shared.arrangementEnd(1)).toBe(5 * 24_000);
    expect(engine.target.shared.arrangementEnd(0)).toBe(0);
  });
});
