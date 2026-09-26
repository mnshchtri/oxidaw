import { describe, expect, it } from 'vitest';
import { addTrack, replaceChain, setEffectSettings } from '../project/edits';
import {
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  validateProject,
} from '../project/model';
import { createEffect, effectType, MAX_CHAIN_EFFECTS } from './catalog';
import {
  chainFromPreset,
  describePreset,
  FACTORY_PRESETS,
  isSlotPreset,
  presetFromChain,
  validatePreset,
  type Preset,
} from './presets';

const reverb = (params: Record<string, number> = {}): Preset => ({
  schemaVersion: 1,
  name: 'Room',
  effects: [{ type: 'reverb', enabled: true, params }],
});

describe('presets', () => {
  it('ships the four factory presets, valid and complete', () => {
    expect(FACTORY_PRESETS.map((p) => p.name)).toEqual([
      'Vocal Warmth',
      'Punchy Drums',
      'Lo-Fi',
      'Big Room Reverb',
    ]);
    for (const preset of FACTORY_PRESETS) {
      expect(validatePreset(preset)).toBeNull();
      for (const effect of preset.effects) {
        const ids = effectType(effect.type)!.params.map((p) => p.id);
        expect(Object.keys(effect.params).sort()).toEqual([...ids].sort());
      }
    }
    expect(describePreset(FACTORY_PRESETS[1])).toBe('Compressor → 3-Band EQ → Limiter');
  });

  it('rejects what the Rust loader rejects', () => {
    const nine = Array.from({ length: MAX_CHAIN_EFFECTS + 1 }, () => reverb().effects[0]);
    for (const preset of [
      { ...reverb(), schemaVersion: 2 },
      { ...reverb(), name: ' ' },
      { ...reverb(), name: 'x'.repeat(101) },
      { ...reverb(), effects: [] },
      { ...reverb(), effects: nine },
      { ...reverb(), effects: [{ type: 'flanger9000', enabled: true, params: {} }] },
      reverb({ nope: 1 }),
      reverb({ mix: 101 }),
      { ...reverb(), effects: [{ type: 'delay', enabled: true, params: { sync: 1.5 } }] },
    ]) {
      expect(validatePreset(preset), JSON.stringify(preset)).not.toBeNull();
    }
    expect(validatePreset(reverb({ mix: 40 }))).toBeNull();
  });

  it('a chain from a preset has fresh ids and every parameter; saving drops the ids', () => {
    const [a] = chainFromPreset(reverb({ mix: 40 }));
    const [b] = chainFromPreset(reverb({ mix: 40 }));
    expect(a.id).not.toBe(b.id);
    expect(a.params.mix).toBe(40);
    expect(a.params.decay).toBe(2000);
    const saved = presetFromChain('  Mine ', [a]);
    expect(saved.name).toBe('Mine');
    expect(saved.effects[0]).toEqual({ type: 'reverb', enabled: true, params: a.params });
    expect(isSlotPreset(saved, 'reverb')).toBe(true);
    expect(isSlotPreset(saved, 'delay')).toBe(false);
    expect(isSlotPreset(FACTORY_PRESETS[0], 'parametric_eq')).toBe(false);
  });

  it('applying a chain preset is one edit that reverts to the old chain', () => {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    addTrack(createTrack(project, 'audio')).apply(project);
    const trackId = project.tracks[0].id;
    const old = createEffect(effectType('eq3')!);
    project.tracks[0].effects.push(old);
    const edit = replaceChain(
      project,
      trackId,
      chainFromPreset(FACTORY_PRESETS[0]),
      'Apply preset "Vocal Warmth"',
    );
    edit.apply(project);
    expect(project.tracks[0].effects.map((e) => e.type)).toEqual([
      'parametric_eq',
      'compressor',
      'reverb',
    ]);
    expect(validateProject(project)).toBeNull();
    edit.revert(project);
    expect(project.tracks[0].effects).toEqual([old]);
    // Redo gives the same ids again, so the engine keeps the instances.
    edit.apply(project);
    const ids = project.tracks[0].effects.map((e) => e.id);
    edit.revert(project);
    edit.apply(project);
    expect(project.tracks[0].effects.map((e) => e.id)).toEqual(ids);
  });

  it('a slot preset sets the settings and keeps the id', () => {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    const effect = createEffect(effectType('reverb')!);
    project.masterEffects.push(effect);
    const room = FACTORY_PRESETS[3].effects[0];
    const edit = setEffectSettings(project, effect.id, { ...room, enabled: false }, 'Apply');
    edit.apply(project);
    expect(project.masterEffects[0]).toEqual({ ...effect, enabled: false, params: room.params });
    edit.revert(project);
    expect(project.masterEffects[0]).toEqual(effect);
  });
});
