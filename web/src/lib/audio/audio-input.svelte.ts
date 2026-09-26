// The audio input a session records from (ADR-0012 §1–§2, §5): the chosen
// device, opened with the browser's voice processing off, connected to
// whichever engine is running, plus the latency estimate used to line
// takes up with what the player heard. A loopback measurement (ADR-0014
// §3), when there is one for the device and sample rate, replaces the
// estimate.
//
// Opened only from a user gesture (arming a track), never on page load, so
// the browser's permission prompt appears when the user asked for it. The
// device choice, the manual offset and the measurements are remembered per
// browser in localStorage; permission itself is the browser's to remember.

import { engineStore } from './engine-store.svelte';
import { store, stored } from './local-settings';
import type { InputConnection } from './input-graph';
import type { TransportChannel } from './transport';

export type InputStatus = 'closed' | 'opening' | 'open' | 'error';

const DEVICE_KEY = 'oxidaw.input.deviceId';
const OFFSET_KEY = 'oxidaw.input.manualOffsetMs';
const CALIBRATION_KEY = 'oxidaw.input.calibration';

/** A measured round trip, for one device at one sample rate. */
export interface Calibration {
  seconds: number;
  /** ISO date of the measurement. */
  measuredAt: string;
}

/** Where each part of the round-trip latency came from, in seconds; `null` when the browser didn't report it. */
export interface LatencyEstimate {
  base: number;
  output: number | null;
  input: number | null;
  bridge: number;
  /** The measured round trip; when set, it replaces the parts above. */
  measured: number | null;
  manual: number;
  total: number;
}

class AudioInput {
  status = $state<InputStatus>('closed');
  error = $state<string | null>(null);
  /** Set when the browser kept echo cancellation, noise suppression or gain control on. */
  warning = $state<string | null>(null);
  /** Audio input devices; labels are empty until permission is granted. */
  devices = $state.raw<MediaDeviceInfo[]>([]);
  /** The chosen device, `''` for the system default. */
  deviceId = $state(stored(DEVICE_KEY) ?? '');
  /** The open device's label and channel count, for display. */
  label = $state('');
  channelCount = $state(0);
  /** Whether the input goes through the Firefox rate bridge. */
  bridged = $state(false);
  /** Added to the estimate to line takes up exactly (R2 measures it). */
  manualOffsetMs = $state(Number(stored(OFFSET_KEY)) || 0);
  /** Bumped when a measurement is stored, so `calibration` is re-read. */
  private calibrationsChanged = $state(0);

  private stream: MediaStream | null = null;
  private connection: InputConnection | null = null;
  private connectedTo: TransportChannel | null = null;
  private connecting = false;
  private stopTicking: (() => void) | null = null;
  private readonly lostListeners = new Set<() => void>();

  get isOpen(): boolean {
    return this.status === 'open';
  }

  /** Whether the input feeds the running engine (connecting finishes a frame or two after it starts). */
  get connected(): boolean {
    return this.connection !== null;
  }

  /** Whether this browser can open inputs at all (insecure origins and some embeds can't). */
  get supported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  }

  /** Runs `listener` when an open input disappears (unplugged, or permission revoked). */
  onLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  /** Opens the chosen device. Call from a click handler; resolves once it's open or has failed. */
  async open(): Promise<boolean> {
    if (this.status === 'open' || this.status === 'opening') return this.status === 'open';
    if (!this.supported) {
      this.fail('This browser can’t open audio inputs here (it needs HTTPS or localhost).');
      return false;
    }
    this.status = 'opening';
    this.error = null;
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints(this.deviceId));
      } catch (error) {
        // The remembered device is unplugged: use the default rather than fail.
        if (!this.deviceId || !isMissingDevice(error)) throw error;
        stream = await navigator.mediaDevices.getUserMedia(constraints(''));
      }
      if (this.status !== 'opening') {
        // closed while the prompt was up
        stopStream(stream);
        return false;
      }
      this.adopt(stream);
      await this.refreshDevices();
      navigator.mediaDevices.addEventListener('devicechange', this.refreshDevices);
      this.stopTicking = engineStore.onTick(this.tick);
      return true;
    } catch (error) {
      this.fail(describeOpenError(error));
      return false;
    }
  }

  /** Releases the device (the browser's recording indicator goes away). */
  close(): void {
    this.stopTicking?.();
    this.stopTicking = null;
    if (this.supported) {
      navigator.mediaDevices.removeEventListener('devicechange', this.refreshDevices);
    }
    void this.connection?.disconnect().catch(() => {});
    this.connection = null;
    this.connectedTo = null;
    if (this.stream) stopStream(this.stream);
    this.stream = null;
    this.status = 'closed';
    this.warning = null;
    this.bridged = false;
    this.label = '';
    this.channelCount = 0;
  }

  /** Switches device; an open input reopens on the new one. */
  async selectDevice(deviceId: string): Promise<void> {
    this.deviceId = deviceId;
    store(DEVICE_KEY, deviceId);
    if (this.status !== 'open') return;
    this.close();
    await this.open();
  }

  /** The measurement for the chosen device at the engine's rate, or `null`. */
  get calibration(): Calibration | null {
    void this.calibrationsChanged;
    const key = this.calibrationKey();
    return key ? (readCalibrations()[key] ?? null) : null;
  }

  /** Stores a measured round trip (in seconds) for the chosen device and rate; `null` forgets it. */
  setCalibration(seconds: number | null): void {
    const key = this.calibrationKey();
    if (!key) return;
    const all = readCalibrations();
    if (seconds === null) delete all[key];
    else all[key] = { seconds, measuredAt: new Date().toISOString() };
    store(CALIBRATION_KEY, JSON.stringify(all));
    this.calibrationsChanged++;
  }

  private calibrationKey(): string | null {
    const rate = engineStore.sampleRate;
    return rate === null ? null : `${this.deviceId || 'default'}@${rate}`;
  }

  setManualOffset(ms: number): void {
    this.manualOffsetMs = Number.isFinite(ms) ? ms : 0;
    store(OFFSET_KEY, String(this.manualOffsetMs));
  }

  /**
   * How long after the engine rendered a frame the player's response to
   * it reaches the engine's input: output path, input path, the bridge's
   * buffer — or the measured round trip instead of those — plus the
   * manual offset. `null` until the engine runs.
   */
  latency(): LatencyEstimate | null {
    const port = engineStore.transport?.input;
    if (!port) return null;
    const { base, output } = port.outputLatency();
    const reported = this.stream?.getAudioTracks()[0]?.getSettings() as
      (MediaTrackSettings & { latency?: number }) | undefined;
    const input = typeof reported?.latency === 'number' ? reported.latency : null;
    const bridge = this.connection?.addedLatency ?? 0;
    const manual = this.manualOffsetMs / 1000;
    const measured = this.calibration?.seconds ?? null;
    const estimate = base + (output ?? 0) + (input ?? 0) + bridge;
    return {
      base,
      output,
      input,
      bridge,
      measured,
      manual,
      total: (measured ?? estimate) + manual,
    };
  }

  private adopt(stream: MediaStream): void {
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    const settings = track?.getSettings() ?? {};
    this.label = track?.label ?? '';
    this.channelCount = settings.channelCount ?? 1;
    const processing = [
      settings.echoCancellation && 'echo cancellation',
      settings.noiseSuppression && 'noise suppression',
      settings.autoGainControl && 'automatic gain',
    ].filter(Boolean);
    this.warning = processing.length
      ? `The browser kept ${processing.join(', ')} on, which colours the sound.`
      : null;
    track?.addEventListener('ended', this.lost);
    this.status = 'open';
  }

  // Arrow functions: handed to event listeners and onTick as bare callbacks.
  private lost = (): void => {
    this.close();
    this.fail('The audio input was disconnected.');
    for (const listener of this.lostListeners) listener();
  };

  private refreshDevices = async (): Promise<void> => {
    const all = await navigator.mediaDevices.enumerateDevices();
    this.devices = all.filter((d) => d.kind === 'audioinput');
  };

  /** Connects the input to each new engine (the engine restarts when a session opens). */
  private tick = (transport: TransportChannel): void => {
    if (this.connecting || transport === this.connectedTo || !this.stream) return;
    const port = transport.input;
    const previous = this.connection;
    this.connectedTo = transport;
    this.connection = null;
    this.bridged = false;
    void previous?.disconnect().catch(() => {}); // its engine may be gone already
    if (!port) return; // MessagePort fallback: no input path
    this.connecting = true;
    const stream = this.stream;
    port
      .connect(stream)
      .then((connection) => {
        if (this.stream !== stream || this.connectedTo !== transport) {
          void connection.disconnect();
          return;
        }
        this.connection = connection;
        this.bridged = connection.bridged;
      })
      .catch((error: unknown) => {
        if (this.stream !== stream) return;
        this.error = `Could not connect the input: ${error instanceof Error ? error.message : String(error)}`;
      })
      .finally(() => {
        this.connecting = false;
      });
  };

  private fail(message: string): void {
    this.status = 'error';
    this.error = message;
  }
}

/** Every stored measurement, keyed by `deviceId@sampleRate`; unreadable storage reads as none. */
function readCalibrations(): Record<string, Calibration> {
  try {
    const parsed: unknown = JSON.parse(stored(CALIBRATION_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, Calibration>) : {};
  } catch {
    return {};
  }
}

/**
 * Voice processing off (it's for calls: it gates, compresses and filters
 * an instrument), both channels of a stereo interface, lowest latency.
 */
function constraints(deviceId: string): MediaStreamConstraints {
  return {
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      channelCount: { ideal: 2 },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      // Not in TypeScript's DOM lib yet; Chrome honours it.
      ...{ latency: { ideal: 0 } },
    },
  };
}

function isMissingDevice(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'OverconstrainedError' || error.name === 'NotFoundError')
  );
}

function describeOpenError(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
        return 'Microphone access was blocked. Allow it in the browser’s site settings, then arm again.';
      case 'NotFoundError':
        return 'No audio input was found. Plug in the interface and try again.';
      case 'NotReadableError':
        return 'The audio input is busy or failed to start (another app may hold it exclusively).';
    }
  }
  return `Could not open the audio input: ${error instanceof Error ? error.message : String(error)}`;
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export const audioInput = new AudioInput();
