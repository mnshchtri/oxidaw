// MessagePortTransport — the ADR-0002 fallback for contexts without
// SharedArrayBuffer/cross-origin isolation. Built and tested end-to-end per
// M1 scope ("not deferred"), not just a stub.
//
// Wire protocol (main thread <-> worklet). This is *not* specified by
// ADR-0002/§10 (those sections only pin down the SAB layout) — it is this
// transport's own design, documented here as the source of truth:
//
//   main -> worklet: { type: 'commands', commands: Array<{ tag, targetId, value, sampleOffset }> }
//     Batched: multiple `setFrequency`/`setGain`/`play`/`stop` calls made
//     within the same microtask are coalesced into a single message
//     (ADR-0002: "batched, best-effort"). Coalescing keeps only the latest
//     value per (tag, targetId) pair for parameter commands — a rapid knob
//     drag should not flood the port with every intermediate value.
//
//   worklet -> main: { type: 'ready' }
//     Sent once, after the worklet's local (non-shared, private) WASM
//     instance has finished `oxidaw_init` — mirrors §10.1 step 4, minus the
//     `shmPtr` (meaningless here: there is no shared memory for the main
//     thread to build views over in this mode).
//
//   worklet -> main: { type: 'telemetry', ...fields }
//     Sent on a throttled cadence from inside the worklet (~20-30ms, i.e.
//     not every block) per ADR-0002's "throttled meter/playhead updates
//     (~20-30ms cadence via postMessage, not per-block)". `...fields` is a
//     full TelemetrySnapshot (see telemetry.ts) minus the `type` tag — the
//     worklet computes the derived booleans (engineReady/playing/etc.) and
//     the recombined `playheadFrames` itself from its local (non-shared)
//     engine state before posting, since there is no seqlock block here for
//     a reader to reconstruct them from. This lets MessagePortTransport hand
//     `event.data` straight to UI code with no reshaping.

import { CommandTag, type CommandTagValue, dbToLinear as _dbToLinear } from './layout';
import { SILENT_TELEMETRY, type TransportChannel } from './transport';
import type { TelemetrySnapshot } from './telemetry';

// Re-exported only to keep TS from flagging the unused import above away
// from its natural home in layout.ts; callers should import dbToLinear from
// layout.ts directly. (Left out of the public API of this module.)
void _dbToLinear;

/**
 * The subset of `MessagePort`/`AudioWorkletNode.port` this transport
 * needs — narrowed so it's mockable in unit tests without a real worklet.
 * The setter's parameter is typed as the real DOM `MessageEvent` (rather
 * than a narrower `{ data: unknown }`) purely so a genuine `MessagePort` is
 * structurally assignable here — this code only ever reads `.data` off it.
 */
export interface PortLike {
  postMessage(message: unknown): void;
  set onmessage(handler: ((event: MessageEvent) => void) | null);
}

interface PendingCommand {
  tag: CommandTagValue;
  targetId: number;
  value: number;
  sampleOffset: number;
}

export interface MessagePortTransportDeps {
  port: PortLike;
  node?: AudioWorkletNode;
  audioContext?: AudioContext;
  /**
   * How pending commands get flushed. Defaults to `queueMicrotask`, which
   * coalesces every synchronous call in the current tick (e.g. all the
   * `input` events a single slider drag produces before the next paint)
   * into one message. Overridable for tests.
   */
  scheduleFlush?: (flush: () => void) => void;
}

function isTelemetryMessage(data: unknown): data is { type: 'telemetry' } & TelemetrySnapshot {
  return (
    typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'telemetry'
  );
}

function isReadyMessage(data: unknown): data is { type: 'ready' } {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'ready';
}

export class MessagePortTransport implements TransportChannel {
  readonly kind = 'message-port' as const;
  /** No shared memory here, so no sample buffers or arrangement (ADR-0009 §2). */
  readonly shared = null;
  readonly input = null;

  private readonly port: PortLike;
  private readonly node?: AudioWorkletNode;
  private readonly audioContext?: AudioContext;
  private readonly scheduleFlush: (flush: () => void) => void;

  // Coalescing state: at most one pending value per (tag, targetId).
  private readonly pending = new Map<string, PendingCommand>();
  private flushScheduled = false;

  private latestTelemetry: TelemetrySnapshot = SILENT_TELEMETRY;
  private readyResolve!: () => void;
  /** Resolves once the worklet's `{ type: 'ready' }` message has arrived. */
  readonly ready: Promise<void>;

  constructor(deps: MessagePortTransportDeps) {
    this.port = deps.port;
    this.node = deps.node;
    this.audioContext = deps.audioContext;
    this.scheduleFlush = deps.scheduleFlush ?? ((flush) => queueMicrotask(flush));

    this.ready = new Promise((resolve) => {
      this.readyResolve = resolve;
    });

    this.port.onmessage = (event) => this.handleMessage(event.data);
  }

  private handleMessage(data: unknown): void {
    if (isReadyMessage(data)) {
      this.readyResolve();
      return;
    }
    if (isTelemetryMessage(data)) {
      const { type: _type, ...snapshot } = data;
      void _type;
      this.latestTelemetry = snapshot;
    }
  }

  private enqueue(command: PendingCommand): void {
    // Transport-level commands (play/stop) don't have a meaningful "latest
    // value wins" semantic — key them by tag alone with a synthetic bump so
    // two of the same transport command in one tick still collapse to one
    // message (harmless: applying Play twice is idempotent), while a
    // Play-then-Stop pair in the same tick both need to survive. We key by
    // tag+targetId+a monotonically-increasing tiebreaker for transport
    // commands so they never coalesce into each other.
    const isParameterCommand =
      command.tag === CommandTag.SET_FREQUENCY || command.tag === CommandTag.SET_GAIN;
    const key = isParameterCommand
      ? `${command.tag}:${command.targetId}`
      : `${command.tag}:${command.targetId}:${this.pending.size}:${Math.random()}`;
    this.pending.set(key, command);

    if (!this.flushScheduled) {
      this.flushScheduled = true;
      this.scheduleFlush(() => this.flush());
    }
  }

  private flush(): void {
    this.flushScheduled = false;
    if (this.pending.size === 0) return;
    const commands = Array.from(this.pending.values());
    this.pending.clear();
    this.port.postMessage({ type: 'commands', commands });
  }

  setFrequency(voiceId: number, hz: number): void {
    this.enqueue({ tag: CommandTag.SET_FREQUENCY, targetId: voiceId, value: hz, sampleOffset: 0 });
  }

  setGain(voiceId: number, linearGain: number): void {
    this.enqueue({
      tag: CommandTag.SET_GAIN,
      targetId: voiceId,
      value: linearGain,
      sampleOffset: 0,
    });
  }

  play(): void {
    this.enqueue({ tag: CommandTag.TRANSPORT_PLAY, targetId: 0, value: 0, sampleOffset: 0 });
  }

  stop(): void {
    this.enqueue({ tag: CommandTag.TRANSPORT_STOP, targetId: 0, value: 0, sampleOffset: 0 });
  }

  seek(frame: number): void {
    this.enqueue({
      tag: CommandTag.TRANSPORT_SEEK,
      targetId: Math.max(0, Math.floor(frame)) >>> 0,
      value: 0,
      sampleOffset: 0,
    });
  }

  // Track gain/pan and arrangement swaps are harmless no-ops for the
  // fallback engine (unknown tags are consumed and ignored, §10.5), but
  // there are no clips to hear, so they aren't sent at all.
  setTrackGain(): void {}
  setTrackPan(): void {}
  swapArrangement(): void {}
  // No clips, so no effects either; reporting success keeps the sync from retrying forever.
  setEffectParam(): boolean {
    return true;
  }
  setEffectEnabled(): boolean {
    return true;
  }
  // Recording needs shared memory for the capture ring (ADR-0012 §1), so
  // there's no input to capture or monitor here.
  setCapture(): boolean {
    return true;
  }
  setTrackMonitor(): boolean {
    return true;
  }
  // The fallback engine has no voices (ADR-0019 §3): nothing to audition.
  noteOn(): boolean {
    return true;
  }
  noteOff(): boolean {
    return true;
  }
  // The v1 fallback engine has no metronome, and Record (the only
  // count-in) needs the shared path, so `play` ignores a count-in too.
  setMetronome(): boolean {
    return true;
  }
  setMetronomeGain(): boolean {
    return true;
  }

  getTelemetry(): TelemetrySnapshot {
    return this.latestTelemetry;
  }

  async close(): Promise<void> {
    this.node?.disconnect();
    if (this.audioContext) await this.audioContext.close();
  }
}
