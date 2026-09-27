// Effect presets (ADR-0011 §7): a named chain without instance ids.
// Mirrors crates/oxidaw-project/src/presets.rs. The factory presets in
// ./presets/ are byte-identical copies of crates/oxidaw-project/presets/,
// checked by that crate's tests.

import bigRoomReverb from './presets/big-room-reverb.json';
import loFi from './presets/lo-fi.json';
import punchyDrums from './presets/punchy-drums.json';
import vocalWarmth from './presets/vocal-warmth.json';
import {
  effectType,
  fillDefaults,
  MAX_CHAIN_EFFECTS,
  validateChain,
  type EffectInstance,
} from './catalog';
import { validateName } from '../project/model';

export const PRESET_SCHEMA_VERSION = 1;

export interface PresetEffect {
  type: string;
  enabled: boolean;
  params: Record<string, number>;
}

export interface Preset {
  schemaVersion: number;
  name: string;
  effects: PresetEffect[];
}

/** A user's preset, in this browser (`id` is its IndexedDB key) or the account. */
export interface UserPreset extends Preset {
  id: string;
  updatedAtMs: number;
}

/** Mirrors `Preset::validate` in Rust. */
export function validatePreset(preset: Preset): string | null {
  if (preset.schemaVersion !== PRESET_SCHEMA_VERSION) {
    return `preset schemaVersion must be ${PRESET_SCHEMA_VERSION}`;
  }
  if (typeof preset.name !== 'string') return 'preset name is empty';
  const badName = validateName('preset name', preset.name);
  if (badName) return badName;
  if (
    !Array.isArray(preset.effects) ||
    preset.effects.length === 0 ||
    preset.effects.length > MAX_CHAIN_EFFECTS
  ) {
    return `preset "${preset.name}" must have 1 to ${MAX_CHAIN_EFFECTS} effects`;
  }
  // The chain check wants ids: give each effect a placeholder one.
  const chain = preset.effects.map((e, i) => ({ ...e, id: `${i + 1}` }));
  const problem = validateChain(`preset "${preset.name}"`, chain, new Set());
  return problem && `preset "${preset.name}": ${problem}`;
}

/** Copies `preset` with every missing parameter at its default, as `load_preset` does. */
export function completePreset(preset: Preset): Preset {
  const effects = preset.effects.map((e) => ({ ...e, params: { ...e.params } }));
  fillDefaults(effects as EffectInstance[]);
  return { ...preset, effects };
}

// Each JSON import has its own inferred type; the Rust tests guarantee
// the shape, so they are widened to `Preset` here.
export const FACTORY_PRESETS: readonly Preset[] = (
  [vocalWarmth, punchyDrums, loFi, bigRoomReverb] as Preset[]
).map((p) => completePreset(p));

/** A new chain from `preset`, each effect with a fresh id. */
export function chainFromPreset(preset: Preset): EffectInstance[] {
  return completePreset(preset).effects.map((e) => ({
    id: crypto.randomUUID(),
    type: e.type,
    enabled: e.enabled,
    params: { ...e.params },
  }));
}

/** A preset named `name` holding `chain` (ids dropped). */
export function presetFromChain(name: string, chain: readonly EffectInstance[]): Preset {
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    name: name.trim(),
    effects: chain.map((e) => ({ type: e.type, enabled: e.enabled, params: { ...e.params } })),
  };
}

/** Whether `preset` is a single effect of type `type`, so it belongs in that slot's menu. */
export function isSlotPreset(preset: Preset, type: string): boolean {
  return preset.effects.length === 1 && preset.effects[0].type === type;
}

/** What a preset holds, for its tooltip: `EQ → Compressor → Reverb`. */
export function describePreset(preset: Preset): string {
  return preset.effects.map((e) => effectType(e.type)?.name ?? e.type).join(' → ');
}
