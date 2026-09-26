# DSP notes

Math/design notes for each DSP primitive (biquad derivations, compressor detector curves, reverb topology, etc.), added alongside the corresponding `oxidaw-dsp` implementation starting at M3. See [`../MILESTONES.md`](../MILESTONES.md).

- [`biquad.md`](biquad.md) — RBJ cookbook designs, TDF-II, control-rate smoothing, denormals (M3 phase 3a).
- [`dynamics.md`](dynamics.md) — envelope followers, the compressor's static curve, the gate, the lookahead limiter (M3 phase 3b).
- [`reverb.md`](reverb.md) — delay lines and Hermite interpolation, tempo-synced delay, chorus/flanger, the FDN reverb and why not Freeverb (M3 phase 3c).
- [`distortion.md`](distortion.md) — 4× oversampling with polyphase IIR half-bands, the four shapes, measured aliasing (M3 phase 3d).
- [`wasm-abi.md`](wasm-abi.md) — the `oxidaw-wasm` export surface and shared-memory handoff.
