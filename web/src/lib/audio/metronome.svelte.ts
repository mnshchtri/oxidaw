// The metronome's settings (ADR-0014 §1–§2): the grid click, the one-bar
// count-in before a take, and the click volume. They're about how the user
// works, not the song, so they're remembered per browser, not in the
// project. Each engine that starts gets them on its first frame, and again
// whenever one changes.

import { dbToLinear } from './layout';
import { store, stored } from './local-settings';
import { engineStore } from './engine-store.svelte';
import type { TransportChannel } from './transport';

const ENABLED_KEY = 'oxidaw.metronome.enabled';
const COUNT_IN_KEY = 'oxidaw.metronome.countIn';
const VOLUME_KEY = 'oxidaw.metronome.volumeDb';

/** The click volume slider's range; the bottom is silent. */
export const CLICK_VOLUME_RANGE_DB = [-40, 0] as const;
/** -6 dB, the engine's own default. */
const DEFAULT_VOLUME_DB = -6;

class Metronome {
  /** The grid click while the transport runs. */
  enabled = $state(stored(ENABLED_KEY) === '1');
  /** A bar of clicks before recording starts. */
  countIn = $state(stored(COUNT_IN_KEY) === '1');
  volumeDb = $state(Number(stored(VOLUME_KEY) ?? DEFAULT_VOLUME_DB) || DEFAULT_VOLUME_DB);
  /**
   * A loopback measurement is running (ADR-0014 §3): the click plays
   * whatever the toggle says, at an audible level, monitoring is off, and
   * Record and Play wait.
   */
  calibrating = $state(false);

  private sentTo: TransportChannel | null = null;
  private sentEnabled: boolean | null = null;
  private sentGain: number | null = null;

  constructor() {
    engineStore.onTick(this.tick);
  }

  toggle(): void {
    this.enabled = !this.enabled;
    store(ENABLED_KEY, this.enabled ? '1' : '0');
  }

  toggleCountIn(): void {
    this.countIn = !this.countIn;
    store(COUNT_IN_KEY, this.countIn ? '1' : '0');
  }

  setVolume(db: number): void {
    const [min, max] = CLICK_VOLUME_RANGE_DB;
    this.volumeDb = Number.isFinite(db) ? Math.min(max, Math.max(min, db)) : DEFAULT_VOLUME_DB;
    store(VOLUME_KEY, String(this.volumeDb));
  }

  /** Linear click gain; the bottom of the range is silence. */
  get gain(): number {
    return this.volumeDb <= CLICK_VOLUME_RANGE_DB[0] ? 0 : dbToLinear(this.volumeDb);
  }

  // Arrow function: handed to `onTick` as a bare callback.
  private tick = (transport: TransportChannel): void => {
    if (transport !== this.sentTo) {
      this.sentTo = transport;
      this.sentEnabled = null;
      this.sentGain = null;
    }
    // A command dropped by a full ring isn't recorded as sent, so the next frame retries it.
    const enabled = this.enabled || this.calibrating;
    if (enabled !== this.sentEnabled && transport.setMetronome(enabled)) {
      this.sentEnabled = enabled;
    }
    const gain = this.calibrating && this.gain === 0 ? dbToLinear(DEFAULT_VOLUME_DB) : this.gain;
    if (gain !== this.sentGain && transport.setMetronomeGain(gain)) this.sentGain = gain;
  };
}

export const metronome = new Metronome();
