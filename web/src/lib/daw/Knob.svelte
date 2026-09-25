<script lang="ts">
  // A real range input (keyboard-operable, labeled) styled as a rotary knob.
  // Stands in for M3's real effect-parameter controls (auto-generated from
  // the `Effect` trait's parameter descriptors, per docs/MILESTONES.md M3).
  let {
    label,
    value = $bindable(0),
    min = -12,
    max = 12,
    color = '#8890a4',
  }: { label: string; value?: number; min?: number; max?: number; color?: string } = $props();

  const angle = $derived(((value - min) / (max - min)) * 270 - 135);
</script>

<span class="knob" style={`--angle:${angle}deg; --knob-color:${color}`}>
  <input type="range" class="knob-input" {min} {max} step="1" bind:value aria-label={label} />
  <span class="dial" aria-hidden="true">
    <span class="indicator"></span>
  </span>
</span>

<style>
  .knob {
    position: relative;
    display: inline-flex;
    width: 24px;
    height: 24px;
  }

  .knob-input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .dial {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    background: radial-gradient(circle at 35% 30%, #2a2d38, #14151b);
    border: 1px solid rgba(255, 255, 255, 0.08);
    display: block;
    position: relative;
    pointer-events: none;
  }

  .indicator {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 2px;
    height: 38%;
    background: var(--knob-color);
    box-shadow: 0 0 4px var(--knob-color);
    transform-origin: 50% 100%;
    transform: translate(-50%, -100%) rotate(var(--angle));
    border-radius: 2px;
  }

  .knob-input:focus-visible ~ .dial {
    outline: 2px solid var(--knob-color);
    outline-offset: 2px;
  }
</style>
