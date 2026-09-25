<script lang="ts">
  // Composition root for the DAW shell. Most of what's below is laid out
  // with CSS grid and driven by src/lib/mock-data.ts — see that file's
  // header comment for what each section needs once real state lands
  // (M2/M3). `AudioPanel` is the exception: as of M1 it's real, docked
  // below the toolbar, and drives the shared `engineStore`
  // (engine-store.svelte.ts) that TopToolbar's transport buttons and
  // MixerPanel's ch-1 live meter also read from.
  import TopToolbar from './TopToolbar.svelte';
  import SoundLibrarySidebar from './SoundLibrarySidebar.svelte';
  import MultitrackTimeline from './MultitrackTimeline.svelte';
  import SpectralAnalyzer from './SpectralAnalyzer.svelte';
  import MixerPanel from './MixerPanel.svelte';
  import AudioPanel from '../audio/AudioPanel.svelte';
</script>

<div class="daw-shell">
  <TopToolbar />
  <AudioPanel />
  <div class="daw-main">
    <SoundLibrarySidebar />
    <MultitrackTimeline />
    <SpectralAnalyzer />
  </div>
  <MixerPanel />
</div>

<style>
  .daw-shell {
    --dw-bg: #0d0f14;
    --dw-panel: #14161d;
    --dw-panel-alt: #191c25;
    --dw-border: #262a35;
    --dw-border-soft: #1c1f28;
    --dw-border-strong: #34394a;
    --dw-text: #e7e9ee;
    --dw-text-dim: #8890a4;
    --dw-mono: ui-monospace, 'SFMono-Regular', 'Cascadia Code', Consolas, monospace;
    --dw-accent-drums: #ff4f9a;
    --dw-accent-bass: #4f8cff;
    --dw-accent-synth: #2fd9c4;
    --dw-accent-vocals: #ffb020;
    --dw-accent-active: #4ade80;

    display: grid;
    grid-template-rows: auto auto 1fr auto;
    height: 100%;
    min-height: 0;
    background: var(--dw-bg);
    color: var(--dw-text);
    font-family:
      system-ui,
      -apple-system,
      'Segoe UI',
      sans-serif;
  }

  .daw-main {
    display: grid;
    grid-template-columns: 220px 1fr 300px;
    min-height: 0;
  }

  @media (max-width: 1100px) {
    .daw-main {
      grid-template-columns: 180px 1fr 240px;
    }
  }

  @media (max-width: 860px) {
    .daw-main {
      grid-template-columns: 160px 1fr;
    }

    .daw-shell :global(.spectral) {
      display: none;
    }
  }
</style>
