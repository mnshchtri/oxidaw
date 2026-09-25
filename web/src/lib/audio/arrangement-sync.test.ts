import { describe, expect, it } from 'vitest';
import {
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  framesToBeatAt,
  type Project,
} from '../project/model';
import { ArrangementSync, effectiveGain, type ArrangementTarget } from './arrangement-sync';
import {
  arrangementTableOffset,
  ARRANGEMENT_HEADER_SIZE,
  BUFFER_TABLE_OFFSET,
  OXIDAW_SHM_BYTES,
} from './layout';
import { SampleBank } from './sample-bank';
import { SharedEngineView } from './shared-engine';

function fakeEngine() {
  const block = new ArrayBuffer(OXIDAW_SHM_BYTES);
  const log: string[] = [];
  const target: ArrangementTarget = {
    shared: new SharedEngineView(block),
    setTrackGain: (slot, gain) => log.push(`gain ${slot} ${gain.toFixed(3)}`),
    setTrackPan: (slot, pan) => log.push(`pan ${slot} ${pan}`),
    swapArrangement: (generation) => log.push(`swap ${generation}`),
  };
  const u32 = new Uint32Array(block);
  const table = (t: number) => {
    const base = arrangementTableOffset(t) / 4;
    const count = u32[base];
    return Array.from({ length: count }, (_, i) => {
      const w = base + (ARRANGEMENT_HEADER_SIZE + i * 32) / 4;
      return Array.from(u32.subarray(w, w + 5));
    });
  };
  return { target, log, table, u32 };
}

/** `frame` as a beat in the default project (120 BPM, 48 kHz): 24 000 frames per beat. */
const beatOf = (frame: number) => framesToBeatAt(frame, 120, 48_000);

function project(): Project {
  const p = createProject(DEFAULT_PROJECT_OPTIONS);
  p.tracks.push(createTrack(p, 'audio'), createTrack(p, 'instrument'), createTrack(p, 'audio'));
  const clip = (assetId: string, startFrame: number) => ({
    id: crypto.randomUUID(),
    assetId,
    startBeat: beatOf(startFrame),
    offsetFrames: 10,
    lengthFrames: 100,
  });
  p.tracks[2].clips.push(clip('asset-b', 500));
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

    expect(engine.log).toEqual(['gain 0 1.000', 'pan 0 0', 'gain 1 1.000', 'pan 1 0', 'swap 1']);
    // Sorted by slot; instrument tracks get no slot.
    expect(engine.table(1)).toEqual([
      [0, 0, 0, 100, 10],
      [1, 1, 500, 100, 10],
    ]);
    expect(engine.u32[BUFFER_TABLE_OFFSET / 4 + 4]).toBe(2 * 65_536); // buffer 1's byte offset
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
    p.tracks[2].clips[0].startBeat = 2;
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
