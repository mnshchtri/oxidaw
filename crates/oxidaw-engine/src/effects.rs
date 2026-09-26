//! The effect pool and the chains that run it (ADR-0011 §2).
//!
//! Every effect instance lives by value in a fixed `[EffectSlot;
//! MAX_EFFECTS]`: no allocation and no trait objects on the audio thread.
//! Which instances run, and in what order, comes from the effect table the
//! main thread publishes with each `CMD_ARRANGEMENT_SWAP`; parameter and
//! bypass changes arrive in between as `CMD_EFFECT_PARAM` /
//! `CMD_EFFECT_ENABLED`.

use oxidaw_dsp::effect::{Effect, ProcessContext};
use oxidaw_dsp::effects::{
    self, Chorus, Compressor, Delay, Distortion, Eq3, Gate, Limiter, ParametricEq, Reverb,
};
use oxidaw_dsp::smoothing::OnePoleSmoother;

use crate::engine::SampleMemory;
use crate::shm::{EffectEntry, ShmView, MAX_EFFECTS, MAX_INSERTS, MAX_TRACKS, RENDER_QUANTUM};

/// Chains: 0 is the master, `1 + slot` each track (the table's numbering).
pub const CHAINS: usize = 1 + MAX_TRACKS as usize;
/// Bypass crossfade time (ADR-0011 §1).
pub const BYPASS_CROSSFADE_MS: f32 = 5.0;

const SLOTS: usize = MAX_EFFECTS as usize;
const INSERTS: usize = MAX_INSERTS as usize;
/// An unused chain position.
const NO_SLOT: u16 = u16::MAX;
const CHUNK: usize = RENDER_QUANTUM as usize;

/// Declares [`EffectKind`] with one variant per effect type, plus the
/// `match`es that dispatch to it. `macro_rules!` expands the `$(...)*`
/// groups once per listed type, so adding an effect is one word here
/// instead of an edit to every `match`.
macro_rules! effect_kinds {
    ($($kind:ident),* $(,)?) => {
        /// An effect instance: one variant per type in the catalog. An enum
        /// rather than `dyn Effect` so the pool is a plain array and every
        /// call is a `match` the compiler can inline.
        #[derive(Clone, Copy)]
        enum EffectKind {
            /// No instance (a free slot, or an unknown type id).
            Empty,
            $($kind($kind),)*
        }

        impl EffectKind {
            fn new(type_id: u32, sample_rate: f32) -> Self {
                $(
                    if type_id == $kind::DESCRIPTOR.type_id {
                        return Self::$kind($kind::new(sample_rate));
                    }
                )*
                Self::Empty
            }

            fn set_param(&mut self, index: usize, value: f32) {
                match self {
                    Self::Empty => {}
                    $(Self::$kind(effect) => effect.set_param(index, value),)*
                }
            }

            fn settle(&mut self) {
                match self {
                    Self::Empty => {}
                    $(Self::$kind(effect) => effect.settle(),)*
                }
            }

            fn process(&mut self, io: &mut [f32], memory: &mut [f32], ctx: &ProcessContext) {
                match self {
                    Self::Empty => {}
                    $(Self::$kind(effect) => effect.process(io, memory, ctx),)*
                }
            }
        }
    };
}

effect_kinds!(
    Eq3,
    ParametricEq,
    Compressor,
    Limiter,
    Gate,
    Delay,
    Chorus,
    Reverb,
    Distortion
);

/// One pool entry: the instance plus what the engine tracks about it.
#[derive(Clone, Copy)]
struct EffectSlot {
    kind: EffectKind,
    type_id: u32,
    /// The table's epoch when this instance was created: a record with
    /// another epoch for this slot is a different effect.
    epoch: u32,
    /// Wet amount: 1 = enabled, 0 = bypassed, ramped in between.
    mix: OnePoleSmoother,
    /// Effect memory, as published: byte offset and `f32` count.
    arena_offset: u32,
    arena_len: u32,
}

impl EffectSlot {
    fn empty(sample_rate: f32) -> Self {
        Self {
            kind: EffectKind::Empty,
            type_id: 0,
            epoch: 0,
            mix: OnePoleSmoother::new(sample_rate, BYPASS_CROSSFADE_MS, 0.0),
            arena_offset: 0,
            arena_len: 0,
        }
    }

    /// A new instance for `entry`, starting at the table's values without
    /// ramping from the defaults.
    fn create(entry: &EffectEntry, param_count: usize, sample_rate: f32) -> Self {
        let mut kind = EffectKind::new(entry.type_id, sample_rate);
        for (index, &value) in entry.params.iter().take(param_count).enumerate() {
            kind.set_param(index, value);
        }
        kind.settle();
        let wet = if entry.enabled { 1.0 } else { 0.0 };
        Self {
            kind,
            type_id: entry.type_id,
            epoch: entry.epoch,
            mix: OnePoleSmoother::new(sample_rate, BYPASS_CROSSFADE_MS, wet),
            arena_offset: entry.arena_offset,
            arena_len: entry.arena_len,
        }
    }

    fn process(&mut self, io: &mut [f32], memory: &mut SampleMemory<'_>, ctx: &ProcessContext) {
        if matches!(self.kind, EffectKind::Empty) {
            return;
        }
        // A bad region bypasses the effect rather than handing it memory
        // that isn't its own.
        let Some(memory) = memory.effect_memory(self.arena_offset, self.arena_len) else {
            return;
        };
        let target = self.mix.target();
        // Close enough to the target: stop ramping, so the common states
        // (fully on, fully off) take the cheap paths below.
        if (self.mix.current() - target).abs() < 1e-4 {
            self.mix.snap_to(target);
        }
        if self.mix.current() == target {
            if target == 1.0 {
                self.kind.process(io, memory, ctx);
            }
            // Fully bypassed: the effect doesn't run, so it costs nothing.
            return;
        }

        // Mid-crossfade: run the effect and blend with the dry signal.
        let mut dry = [0.0f32; CHUNK * 2];
        let Some(dry) = dry.get_mut(..io.len()) else {
            return;
        };
        dry.copy_from_slice(io);
        self.kind.process(io, memory, ctx);
        for (wet, dry) in io
            .as_chunks_mut::<2>()
            .0
            .iter_mut()
            .zip(dry.as_chunks::<2>().0)
        {
            let mix = self.mix.advance();
            for ch in 0..2 {
                wet[ch] = dry[ch] + (wet[ch] - dry[ch]) * mix;
            }
        }
    }
}

/// The effect instances and the chain order that runs them.
pub struct EffectPool {
    slots: [EffectSlot; SLOTS],
    /// Per chain, the instance slot at each position, or [`NO_SLOT`].
    chains: [[u16; INSERTS]; CHAINS],
    sample_rate: f32,
}

impl EffectPool {
    /// An empty pool: no instances, every chain empty.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        Self {
            slots: [EffectSlot::empty(sample_rate); SLOTS],
            chains: [[NO_SLOT; INSERTS]; CHAINS],
            sample_rate,
        }
    }

    /// Rebuilds every chain from effect table `table & 1`. A record whose
    /// `(instance_slot, epoch)` the pool hasn't seen creates the instance
    /// from the record's values; a known one keeps its state, so
    /// reordering never cuts a tail. Bad records (unknown type, slot,
    /// chain or position out of range, too little effect memory) are
    /// skipped. Bounded by `MAX_EFFECTS` records.
    pub fn rebuild(&mut self, shm: ShmView, table: u32) {
        for order in &mut self.chains {
            order.fill(NO_SLOT);
        }
        for index in 0..shm.effect_count(table) {
            let Some(entry) = shm.read_effect(table, index) else {
                break;
            };
            let Some(descriptor) = effects::descriptor(entry.type_id) else {
                continue;
            };
            let (Some(slot), Some(position)) = (
                self.slots.get_mut(entry.instance_slot as usize),
                self.chains
                    .get_mut(entry.chain as usize)
                    .and_then(|order| order.get_mut(entry.position as usize)),
            ) else {
                continue;
            };
            if (entry.arena_len as usize) < descriptor.memory.len(self.sample_rate) {
                continue;
            }
            if matches!(slot.kind, EffectKind::Empty)
                || slot.epoch != entry.epoch
                || slot.type_id != entry.type_id
            {
                *slot = EffectSlot::create(&entry, descriptor.params.len(), self.sample_rate);
            }
            // Fits: `instance_slot < MAX_EFFECTS = 256`, checked by `get_mut`.
            *position = entry.instance_slot as u16;
        }
    }

    /// `CMD_EFFECT_PARAM`: `target_id` is `instance_slot << 8 | param`.
    pub fn set_param(&mut self, target_id: u32, value: f32) {
        if let Some(slot) = self.slots.get_mut((target_id >> 8) as usize) {
            slot.kind.set_param((target_id & 0xFF) as usize, value);
        }
    }

    /// `CMD_EFFECT_ENABLED`: `value == 0` bypasses, anything else enables.
    pub fn set_enabled(&mut self, instance_slot: u32, value: f32) {
        if let Some(slot) = self.slots.get_mut(instance_slot as usize) {
            slot.mix.set_target(if value == 0.0 { 0.0 } else { 1.0 });
        }
    }

    /// Runs chain `chain` over `io` (interleaved stereo, at most one
    /// render quantum), in position order.
    pub fn process_chain(
        &mut self,
        chain: usize,
        io: &mut [f32],
        memory: &mut SampleMemory<'_>,
        ctx: &ProcessContext,
    ) {
        // Destructuring borrows the two fields separately, so reading
        // `chains` while mutating `slots` is fine.
        let Self { slots, chains, .. } = self;
        let Some(order) = chains.get(chain) else {
            return;
        };
        for &slot in order {
            if let Some(slot) = slots.get_mut(usize::from(slot)) {
                slot.process(io, memory, ctx);
            }
        }
    }

    /// Whether chain `chain` has any effect in it.
    #[must_use]
    pub fn chain_is_empty(&self, chain: usize) -> bool {
        self.chains
            .get(chain)
            .is_none_or(|order| order.iter().all(|&slot| slot == NO_SLOT))
    }

    /// Drops every instance: they were built for the old rate. The chains
    /// run dry until the next swap recreates them.
    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        *self = Self::new(sample_rate);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_catalog_type_has_an_engine_variant() {
        for descriptor in effects::CATALOG {
            assert!(
                !matches!(
                    EffectKind::new(descriptor.type_id, 48_000.0),
                    EffectKind::Empty
                ),
                "{} is missing from effect_kinds!",
                descriptor.id
            );
        }
        assert!(matches!(EffectKind::new(0, 48_000.0), EffectKind::Empty));
    }
}
