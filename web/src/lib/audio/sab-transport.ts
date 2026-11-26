// SabTransport — the primary transport (ADR-0002 option C's "chosen"
// default): SharedArrayBuffer command ring + seqlock telemetry, per §10.

import { CommandRingProducer } from './command-ring';
import { EngineInputPort } from './input-graph';
import { OXIDAW_LAYOUT_VERSION, OXIDAW_SHM_MAGIC } from './layout';
import { SharedEngineView } from './shared-engine';
import { TelemetryReader, type TelemetrySnapshot } from './telemetry';
import type { MonitorMode, TransportChannel } from './transport';

export class LayoutMismatchError extends Error {
  constructor(
    public readonly expectedMagic: number,
    public readonly actualMagic: number,
    public readonly expectedVersion: number,
    public readonly actualVersion: number,
  ) {
    super(
      `Shared-memory layout mismatch: expected magic=0x${expectedMagic.toString(16)} ` +
        `version=${expectedVersion}, got magic=0x${actualMagic.toString(16)} version=${actualVersion}. ` +
        'Refusing to start (ARCHITECTURE.md §10.1 step 5) — the engine and UI were built against ' +
        'different layout versions.',
    );
  }
}

/**
 * Verifies the control block's `magic`/`layout_version` against this
 * build's compiled-in constants (§10.1 step 5: "verify magic and
 * layout_version against its own compiled-in constants, and refuse to
 * start if either differs"). Call this once, right after the worklet
 * reports readiness and before constructing SabTransport.
 */
export function verifyLayout(controlBlock: SharedArrayBuffer, byteOffset = 0): void {
  const u32 = new Uint32Array(controlBlock, byteOffset, 2);
  const magic = u32[0];
  const version = u32[1];
  if (magic !== OXIDAW_SHM_MAGIC || version !== OXIDAW_LAYOUT_VERSION) {
    throw new LayoutMismatchError(OXIDAW_SHM_MAGIC, magic, OXIDAW_LAYOUT_VERSION, version);
  }
}

export interface SabTransportDeps {
  controlBlock: SharedArrayBuffer;
  byteOffset?: number;
  node: AudioWorkletNode;
  audioContext: AudioContext;
}

export class SabTransport implements TransportChannel {
  readonly kind = 'shared-array-buffer' as const;
  readonly shared: SharedEngineView;
  readonly input: EngineInputPort;

  private readonly producer: CommandRingProducer;
  private readonly telemetryReader: TelemetryReader;
  private readonly node: AudioWorkletNode;
  private readonly audioContext: AudioContext;

  constructor(deps: SabTransportDeps) {
    verifyLayout(deps.controlBlock, deps.byteOffset ?? 0);
    this.producer = new CommandRingProducer(deps.controlBlock, deps.byteOffset ?? 0);
    this.telemetryReader = new TelemetryReader(deps.controlBlock, deps.byteOffset ?? 0);
    this.shared = new SharedEngineView(deps.controlBlock, deps.byteOffset ?? 0);
    this.node = deps.node;
    this.audioContext = deps.audioContext;
    this.input = new EngineInputPort(deps.audioContext, deps.node);
  }

  setFrequency(voiceId: number, hz: number): void {
    this.producer.setFrequency(voiceId, hz);
  }

  setGain(voiceId: number, linearGain: number): void {
    this.producer.setGain(voiceId, linearGain);
  }

  play(countInFrames = 0): void {
    this.producer.play(0, countInFrames);
  }

  stop(): void {
    this.producer.stop();
  }

  seek(frame: number): void {
    this.producer.seek(frame);
  }

  setTrackGain(slot: number, linearGain: number): void {
    this.producer.setTrackGain(slot, linearGain);
  }

  setTrackPan(slot: number, pan: number): void {
    this.producer.setTrackPan(slot, pan);
  }

  swapArrangement(generation: number): void {
    this.producer.arrangementSwap(generation);
  }

  setEffectParam(slot: number, param: number, value: number): boolean {
    return this.producer.setEffectParam(slot, param, value);
  }

  setEffectEnabled(slot: number, enabled: boolean): boolean {
    return this.producer.setEffectEnabled(slot, enabled);
  }

  setCapture(on: boolean): boolean {
    return this.producer.setCapture(on);
  }

  setTrackMonitor(slot: number, mode: MonitorMode): boolean {
    return this.producer.setTrackMonitor(slot, mode);
  }

  noteOn(slot: number, pitch: number, velocity: number): boolean {
    return this.producer.noteOn(slot, pitch, velocity);
  }

  noteOff(slot: number, pitch: number): boolean {
    return this.producer.noteOff(slot, pitch);
  }

  setMetronome(on: boolean): boolean {
    return this.producer.setMetronome(on);
  }

  setMetronomeGain(linearGain: number): boolean {
    return this.producer.setMetronomeGain(linearGain);
  }

  getTelemetry(): TelemetrySnapshot {
    return this.telemetryReader.read();
  }

  async close(): Promise<void> {
    this.node.disconnect();
    await this.audioContext.close();
  }
}
