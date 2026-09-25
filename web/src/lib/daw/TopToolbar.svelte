<script lang="ts">
  // Transport is purely cosmetic here: play/stop/record/loop toggle local UI
  // state and drive a mock timecode clock. No audio engine is wired up — that
  // starts at M1 (hello audio) and grows through M2 (real transport clock).
  import Icon from './Icon.svelte';

  const FPS = 30;
  // Arbitrary non-zero starting point so the readout looks "mid-session" —
  // matches the reference spec's example timecode (01:06:32:39).
  const START_FRAMES = ((1 * 3600 + 6 * 60 + 32) * FPS + 39) | 0;

  let isPlaying = $state(false);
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

  function togglePlay() {
    isPlaying = !isPlaying;
    if (isPlaying) {
      startClock();
    } else {
      stopClock();
    }
  }

  function stopTransport() {
    isPlaying = false;
    isRecording = false;
    stopClock();
  }

  function toggleRecord() {
    isRecording = !isRecording;
    if (isRecording) {
      isPlaying = true;
      startClock();
    }
  }

  function toggleLoop() {
    isLooping = !isLooping;
  }

  $effect(() => {
    return () => stopClock();
  });

  const timecode = $derived(formatTimecode(frames));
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
