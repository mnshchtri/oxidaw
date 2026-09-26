// The effect catalog (ADR-0011 §1): every effect type and its parameters,
// generated from the Rust descriptors by crates/oxidaw-dsp/tests/catalog.rs.
// effect-catalog.json here is a byte-identical copy of
// crates/oxidaw-project/effect-catalog.json, checked by that test; the copy
// exists because the web Docker build only sees web/. Validation mirrors
// crates/oxidaw-project/src/effects.rs.

import catalogJson from './effect-catalog.json';

export type ParamUnit = 'dB' | 'Hz' | 'ms' | '%' | 'ratio' | 'none';
export type ParamScale = 'linear' | 'log' | 'choice';

export interface ParamType {
  id: string;
  name: string;
  unit: ParamUnit;
  min: number;
  max: number;
  default: number;
  scale: ParamScale;
  /** Labels of a `choice` parameter, indexed by value. */
  options?: string[];
}

export interface EffectType {
  /** The engine's type number (effect table `type_id`). */
  typeId: number;
  /** Stable id, stored in projects. */
  id: string;
  name: string;
  /** In engine index order. */
  params: ParamType[];
  /** Effect memory: `lines` buffers of `seconds` each. */
  memory: { lines: number; seconds: number };
}

/** Every effect type, in menu order. */
export const EFFECT_TYPES: readonly EffectType[] = (catalogJson as { effects: EffectType[] })
  .effects;

/** Effects per chain (a track's inserts, or the master's). */
export const MAX_CHAIN_EFFECTS = 8;

/** One effect in a chain; `params` holds every parameter by id, in its unit. */
export interface EffectInstance {
  id: string;
  type: string;
  /** `false` = bypassed. */
  enabled: boolean;
  params: Record<string, number>;
}

export function effectType(id: string): EffectType | undefined {
  return EFFECT_TYPES.find((t) => t.id === id);
}

/** A new, enabled instance of `type` with every parameter at its default. */
export function createEffect(type: EffectType): EffectInstance {
  return {
    id: crypto.randomUUID(),
    type: type.id,
    enabled: true,
    params: Object.fromEntries(type.params.map((p) => [p.id, p.default])),
  };
}

/**
 * f32s of effect memory an instance needs at `sampleRate`:
 * `lines × ceil(seconds × rate)`, as `MemorySpec::len` in Rust.
 */
export function memoryLength(type: EffectType, sampleRate: number): number {
  return type.memory.lines * Math.ceil(type.memory.seconds * sampleRate);
}

/** Mirrors `validate_chain` in Rust. `seen` is the project's shared id space. */
export function validateChain(
  owner: string,
  chain: readonly EffectInstance[],
  seen: Set<string>,
): string | null {
  if (chain.length > MAX_CHAIN_EFFECTS) {
    return `${owner} has more than ${MAX_CHAIN_EFFECTS} effects`;
  }
  for (const effect of chain) {
    if (seen.has(effect.id)) return `duplicate id ${effect.id}`;
    seen.add(effect.id);
    const type = effectType(effect.type);
    if (!type) return `effect ${effect.id} has unknown type ${effect.type}`;
    for (const [id, value] of Object.entries(effect.params)) {
      const param = type.params.find((p) => p.id === id);
      if (!param) return `effect ${effect.id} has unknown parameter ${id}`;
      // Comparisons with NaN are false, so NaN is rejected here too.
      if (!(value >= param.min && value <= param.max)) {
        return `effect ${effect.id} parameter ${id} = ${value} outside ${param.min}..=${param.max}`;
      }
      if (param.scale === 'choice' && !Number.isInteger(value)) {
        return `effect ${effect.id} parameter ${id} = ${value} is not a whole number`;
      }
    }
  }
  return null;
}

/** Adds every parameter missing from a known effect at its default, as `fill_defaults` in Rust. */
export function fillDefaults(chain: EffectInstance[]): void {
  for (const effect of chain) {
    const type = effectType(effect.type);
    if (!type) continue; // validation reports it
    for (const param of type.params) {
      if (!(param.id in effect.params)) effect.params[param.id] = param.default;
    }
  }
}

/** `value` made valid for `param`: clamped, rounded for a choice, the default for NaN. */
export function clampParam(param: ParamType, value: number): number {
  if (Number.isNaN(value)) return param.default;
  const clamped = Math.min(param.max, Math.max(param.min, value));
  return param.scale === 'choice' ? Math.round(clamped) : clamped;
}

/** Slider position `0..1` for `value`: even in `ln(value)` on a log scale. */
export function paramToPosition(param: ParamType, value: number): number {
  const v = clampParam(param, value);
  if (param.max === param.min) return 0;
  if (param.scale === 'log') {
    return Math.log(v / param.min) / Math.log(param.max / param.min);
  }
  return (v - param.min) / (param.max - param.min);
}

/** The inverse of `paramToPosition`. */
export function positionToParam(param: ParamType, position: number): number {
  const t = Math.min(1, Math.max(0, position));
  const value =
    param.scale === 'log'
      ? param.min * Math.pow(param.max / param.min, t)
      : param.min + t * (param.max - param.min);
  return clampParam(param, value);
}

/** `value` as the rack shows it: `-6.0 dB`, `1.20 kHz`, `250 ms`, `0.5 ms`, `4.0:1`, `Bell`. */
export function formatParam(param: ParamType, value: number): string {
  switch (param.unit) {
    case 'dB':
      return `${value.toFixed(1)} dB`;
    case 'Hz':
      return value >= 1000 ? `${(value / 1000).toFixed(2)} kHz` : `${value.toFixed(0)} Hz`;
    case 'ms':
      if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
      // Dynamics times go down to 0.05 ms.
      return `${value.toFixed(value < 1 ? 2 : value < 10 ? 1 : 0)} ms`;
    case '%':
      return `${value.toFixed(0)} %`;
    case 'ratio':
      return `${value.toFixed(1)}:1`;
    case 'none':
      return param.options?.[Math.round(value)] ?? value.toFixed(2);
  }
}

/**
 * A typed-in value for `param`, or `null` if it isn't a number. Accepts
 * the unit and a `k` suffix (`1.2k`, `1.2 kHz`); the result is clamped.
 */
export function parseParam(param: ParamType, text: string): number | null {
  const match = /^\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)\s*(k)?/i.exec(text);
  if (!match) return null;
  let value = Number(match[1]);
  if (match[2]) value *= 1000;
  // `1.5 s` for a millisecond parameter.
  else if (param.unit === 'ms' && /^[^a-z]*s\s*$/i.test(text)) value *= 1000;
  return clampParam(param, value);
}
