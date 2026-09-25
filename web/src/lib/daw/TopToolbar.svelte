<script lang="ts">
  // Play/Stop are wired to the real engine as of M1 (see
  // engine-store.svelte.ts): the first Play click loads the engine
  // (AudioContext + AudioWorkletNode graph, via engine-loader.ts's
  // loadEngine() — same user-gesture requirement as AudioPanel's "Start
  // Audio" button, satisfied here because togglePlay's synchronous prefix
  // runs inside this onclick handler before any `await`), subsequent clicks
  // just toggle play/stop on the already-loaded transport. Record/Loop stay
  // honest mock UI state — M1 scope is a single test-tone voice with no
  // recording path. The timecode clock now runs off `engineStore.playing`
  // (real) instead of its own local toggle; it is still a plain frame
  // counter, not driven by `telemetry.playheadFrames` — a real transport
  // clock is M2 scope.
  import Icon from './Icon.svelte';
  import { engineStore } from '../audio/engine-store.svelte';

  const FPS = 30;
  // Arbitrary non-zero starting point so the readout looks "mid-session" —
  // matches the reference spec's example timecode (01:06:32:39).
  const START_FRAMES = ((1 * 3600 + 6 * 60 + 32) * FPS + 39) | 0;

  let isRecording = $state(false);
  let isLooping = $state(false);
  let frames = $state(START_FRAMES);

  let timer: ReturnType<typeof setInterval> | undefined;

  function formatTimecode(totalFrames: number): string {
    const totalSeconds = Math.floor(totalFrames / FPS);
    const ff = totalFrames % FPS;
    const hh = Math.floor(totalSeconds / 3600);
    const mm = Math.floor((totalSeconds % 3600) / 60);
    const ss = totalSeconds % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
  }

  function startClock() {
    if (timer) return;
    timer = setInterval(() => {
      frames += 1;
    }, 1000 / FPS);
  }

  function stopClock() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  async function togglePlay() {
    if (engineStore.engineState === 'idle' || engineStore.engineState === 'error') {
      await engineStore.start();
    }
    if (engineStore.engineState !== 'ready') return; // still loading, or start() failed
    engineStore.togglePlay();
  }

  function stopTransport() {
    isRecording = false;
    if (engineStore.engineState === 'ready') engineStore.stop();
  }

  function toggleRecord() {
    // Cosmetic only — see header comment. Deliberately does not touch
    // engineStore: there is no record command in the M1 ABI.
    isRecording = !isRecording;
  }

  function toggleLoop() {
    isLooping = !isLooping;
  }

  // Timecode clock now follows the real transport instead of local toggle
  // state — starts/stops whenever engineStore.playing flips.
  $effect(() => {
    if (engineStore.playing) {
      startClock();
    } else {
      stopClock();
    }
  });

  $effect(() => {
    return () => stopClock();
  });

  const timecode = $derived(formatTimecode(frames));
  const isPlaying = $derived(engineStore.playing);
</script>

<header class="toolbar">
  <div class="brand">
    <span class="logo" style="color: var(--dw-accent-vocals)"
      ><Icon name="logo-mark" size={22} /></span
    >
    <span class="wordmark">oxidaw</span>
  </div>

  <div class="transport" role="group" aria-label="Transport controls">
    <button type="button" class="tbtn" aria-label="Previous">
      <Icon name="skip-back" size={16} />
    </button>
    <button type="button" class="tbtn" aria-label="Rewind">
      <Icon name="rewind" size={16} />
    </button>
    <button
      type="button"
      class="tbtn play"
      class:active={isPlaying}
      aria-pressed={isPlaying}
      aria-label={isPlaying ? 'Pause' : 'Play'}
      onclick={togglePlay}
    >
      <Icon name="play" size={18} />
    </button>
    <button type="button" class="tbtn" aria-label="Stop" onclick={stopTransport}>
      <Icon name="stop" size={16} />
    </button>
    <button
      type="button"
      class="tbtn record"
      class:active={isRecording}
      aria-pressed={isRecording}
      aria-label={isRecording ? 'Stop recording' : 'Record'}
      onclick={toggleRecord}
    >
      <Icon name="record" size={16} />
    </button>
    <button
      type="button"
      class="tbtn"
      class:active={isLooping}
      aria-pressed={isLooping}
      aria-label="Toggle loop"
      onclick={toggleLoop}
    >
      <Icon name="loop" size={16} />
    </button>
  </div>

  <div class="right">
    <span class="timecode" data-testid="timecode">{timecode}</span>
    <div class="utility" role="group" aria-label="View options">
      <button type="button" class="tbtn ghost" aria-label="Toggle grid layout">
        <Icon name="grid" size={15} />
      </button>
      <button type="button" class="tbtn ghost" aria-label="Take snapshot">
        <Icon name="camera" size={15} />
      </button>
      <button type="button" class="tbtn ghost" aria-label="Settings">
        <Icon name="settings" size={15} />
      </button>
    </div>
  </div>
</header>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.5rem 1rem;
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 120px;
  }

  .wordmark {
    font-weight: 700;
    font-size: 1.05rem;
    letter-spacing: 0.02em;
    color: var(--dw-text);
  }

  .transport {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .tbtn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    border: 1px solid var(--dw-border);
    background: var(--dw-panel-alt);
    color: var(--dw-text-dim);
    cursor: pointer;
  }

  .tbtn:hover {
    color: var(--dw-text);
    border-color: var(--dw-border-strong);
  }

  .tbtn:focus-visible {
    outline: 2px solid var(--dw-accent-vocals);
    outline-offset: 2px;
  }

  .tbtn.ghost {
    border-color: transparent;
    background: transparent;
  }

  .tbtn.play {
    width: 44px;
    height: 44px;
    background: var(--dw-accent-vocals);
    border-color: var(--dw-accent-vocals);
    color: #201203;
  }

  .tbtn.play.active {
    background: #ffcb6b;
  }

  .tbtn.record {
    color: #ff5c5c;
  }

  .tbtn.record.active {
    background: #ff5c5c;
    color: #2a0000;
  }

  .tbtn.active {
    color: var(--dw-text);
    border-color: var(--dw-accent-vocals);
  }

  .right {
    display: flex;
    align-items: center;
    gap: 1rem;
    min-width: 120px;
    justify-content: flex-end;
  }

  .timecode {
    font-family: var(--dw-mono);
    font-size: 1.1rem;
    letter-spacing: 0.05em;
    color: var(--dw-text);
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 6px;
    padding: 0.25rem 0.6rem;
  }

  .utility {
    display: flex;
    gap: 0.2rem;
  }
</style>
