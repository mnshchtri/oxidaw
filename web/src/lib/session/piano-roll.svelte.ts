// The piano roll's session state (ADR-0019 §3): which note clip is open,
// the view settings, and auditioning, which plays a note through the real
// engine with `CMD_NOTE_ON`/`CMD_NOTE_OFF` rather than a path of its own, so
// a key you press sounds exactly like the note will when it's played.

import { engineStore } from '../audio/engine-store.svelte';
import { sessionAudio } from '../audio/session-audio.svelte';
import { GRIDS, MAX_OCTAVE, MIN_OCTAVE, clamp } from './piano-roll-math';

/** How long a first key press waits for the engine to start and give the track a slot. */
const SLOT_WAIT_FRAMES = 120;

class PianoRoll {
  /** The note clip the panel shows, or null when it's closed. */
  clipId = $state<string | null>(null);
  /** Snap grid in quarter-note beats; 0 is off. */
  gridBeats = $state<number>(GRIDS[2].beats);
  /** Pixels per beat; zoom changes it. */
  pxPerBeat = $state(96);
  /** The octave the computer keyboard plays; 4 puts A on middle C. */
  octave = $state(4);
  /** Pitches sounding now, for the on-screen keys. */
  readonly sounding = $state<Record<number, true>>({});

  /** Notes held on the engine: `pitch` → the track playing it, so the release finds it. */
  private readonly held = new Map<number, string>();
  /** Presses that are still waiting for the engine, so a quick release doesn't leave a note stuck on. */
  private readonly waiting = new Set<number>();

  open(clipId: string): void {
    this.clipId = clipId;
  }

  close(): void {
    this.releaseAll();
    this.clipId = null;
  }

  zoom(factor: number): void {
    this.pxPerBeat = clamp(this.pxPerBeat * factor, 24, 480);
  }

  shiftOctave(by: number): void {
    this.octave = clamp(this.octave + by, MIN_OCTAVE, MAX_OCTAVE);
  }

  /** Starts a note on `trackId`'s voices; the first press also starts the engine. */
  async noteOn(trackId: string, pitch: number, velocity = 0.8): Promise<void> {
    if (this.held.has(pitch) || this.waiting.has(pitch)) return;
    this.waiting.add(pitch);
    this.sounding[pitch] = true;
    if (engineStore.engineState === 'idle' || engineStore.engineState === 'error') {
      await engineStore.start();
    }
    // The track gets its engine slot on the next sync tick, which is a frame after the engine is up.
    let slot = sessionAudio.slotOf(trackId);
    for (let i = 0; slot === undefined && i < SLOT_WAIT_FRAMES && this.waiting.has(pitch); i++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      slot = sessionAudio.slotOf(trackId);
    }
    // Released while we waited: nothing to start.
    if (!this.waiting.delete(pitch)) return;
    if (slot === undefined || !engineStore.transport) {
      delete this.sounding[pitch];
      return;
    }
    engineStore.transport.noteOn(slot, pitch, velocity);
    this.held.set(pitch, trackId);
  }

  noteOff(pitch: number): void {
    this.waiting.delete(pitch);
    delete this.sounding[pitch];
    const trackId = this.held.get(pitch);
    if (trackId === undefined) return;
    this.held.delete(pitch);
    const slot = sessionAudio.slotOf(trackId);
    if (slot !== undefined) engineStore.transport?.noteOff(slot, pitch);
  }

  releaseAll(): void {
    for (const pitch of [...this.held.keys(), ...this.waiting]) this.noteOff(pitch);
  }
}

export const pianoRoll = new PianoRoll();
