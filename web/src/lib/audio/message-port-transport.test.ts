import { describe, expect, it, vi } from 'vitest';
import { CommandTag } from './layout';
import { MessagePortTransport, type PortLike } from './message-port-transport';
import { SILENT_TELEMETRY } from './transport';

/** A fake port that records every posted message and lets the test drive `onmessage` manually. */
function createFakePort(): PortLike & { posted: unknown[]; emit: (data: unknown) => void } {
  let handler: ((event: { data: unknown }) => void) | null = null;
  const posted: unknown[] = [];
  return {
    posted,
    postMessage(message: unknown) {
      posted.push(message);
    },
    set onmessage(h: ((event: { data: unknown }) => void) | null) {
      handler = h;
    },
    emit(data: unknown) {
      handler?.({ data });
    },
  };
}

/** A flush scheduler the test controls directly instead of waiting on real microtasks. */
function createManualScheduler() {
  let pendingFlush: (() => void) | null = null;
  return {
    schedule: (flush: () => void) => {
      pendingFlush = flush;
    },
    run: () => {
      const flush = pendingFlush;
      pendingFlush = null;
      flush?.();
    },
  };
}

describe('MessagePortTransport', () => {
  it('coalesces multiple setFrequency calls in the same tick into one message with only the latest value', () => {
    const port = createFakePort();
    const scheduler = createManualScheduler();
    const transport = new MessagePortTransport({ port, scheduleFlush: scheduler.schedule });

    transport.setFrequency(0, 440);
    transport.setFrequency(0, 550);
    transport.setFrequency(0, 660);
    expect(port.posted).toHaveLength(0); // not flushed yet

    scheduler.run();
    expect(port.posted).toHaveLength(1);
    expect(port.posted[0]).toEqual({
      type: 'commands',
      commands: [{ tag: CommandTag.SET_FREQUENCY, targetId: 0, value: 660, sampleOffset: 0 }],
    });
  });

  it('keeps setFrequency and setGain as separate coalesced entries', () => {
    const port = createFakePort();
    const scheduler = createManualScheduler();
    const transport = new MessagePortTransport({ port, scheduleFlush: scheduler.schedule });

    transport.setFrequency(0, 440);
    transport.setGain(0, 0.5);
    transport.setFrequency(0, 880);
    scheduler.run();

    expect(port.posted).toHaveLength(1);
    const message = port.posted[0] as { type: string; commands: unknown[] };
    expect(message.commands).toHaveLength(2);
    expect(message.commands).toContainEqual({
      tag: CommandTag.SET_FREQUENCY,
      targetId: 0,
      value: 880,
      sampleOffset: 0,
    });
    expect(message.commands).toContainEqual({
      tag: CommandTag.SET_GAIN,
      targetId: 0,
      value: 0.5,
      sampleOffset: 0,
    });
  });

  it('does not collapse play() and stop() called in the same tick into each other', () => {
    const port = createFakePort();
    const scheduler = createManualScheduler();
    const transport = new MessagePortTransport({ port, scheduleFlush: scheduler.schedule });

    transport.play();
    transport.stop();
    scheduler.run();

    const message = port.posted[0] as { commands: Array<{ tag: number }> };
    expect(message.commands).toHaveLength(2);
    expect(message.commands.map((c) => c.tag).sort()).toEqual(
      [CommandTag.TRANSPORT_PLAY, CommandTag.TRANSPORT_STOP].sort(),
    );
  });

  it('only schedules one flush per batch of synchronous calls', () => {
    const port = createFakePort();
    const schedule = vi.fn();
    const transport = new MessagePortTransport({ port, scheduleFlush: schedule });

    transport.setFrequency(0, 100);
    transport.setFrequency(0, 200);
    transport.setGain(0, 0.1);

    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it('resolves `ready` when the worklet posts a ready message, and not before', async () => {
    const port = createFakePort();
    const transport = new MessagePortTransport({ port });

    let resolved = false;
    void transport.ready.then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    port.emit({ type: 'ready' });
    await Promise.resolve();
    expect(resolved).toBe(true);
  });

  it('starts with silent telemetry and updates on each telemetry message', () => {
    const port = createFakePort();
    const transport = new MessagePortTransport({ port });

    const initial = transport.getTelemetry();
    expect(initial.blockCounter).toBe(0);
    expect(initial.statusFlags).toBe(0);

    port.emit({
      type: 'telemetry',
      statusFlags: 0b0011,
      engineReady: true,
      playing: true,
      overflowSeen: false,
      outputClipped: false,
      playheadFrames: 12345,
      peak: [0.5, 0.5],
      rms: [0.25, 0.25],
      blockCounter: 7,
      appliedCommandCount: 3,
      overflowObservedCount: 0,
      arrangementGeneration: 0,
      fresh: true,
    });

    const updated = transport.getTelemetry();
    expect(updated.blockCounter).toBe(7);
    expect(updated.appliedCommandCount).toBe(3);
    expect(updated.statusFlags).toBe(0b0011);
  });

  it('ignores messages of unknown type without throwing', () => {
    const port = createFakePort();
    const transport = new MessagePortTransport({ port });
    expect(() => port.emit({ type: 'something-else', foo: 'bar' })).not.toThrow();
    expect(() => port.emit(null)).not.toThrow();
    expect(() => port.emit(42)).not.toThrow();
    // An unrecognised message must not have mutated telemetry either.
    expect(transport.getTelemetry()).toBe(SILENT_TELEMETRY);
  });

  it('close() disconnects the node and closes the audio context when provided', async () => {
    const port = createFakePort();
    const disconnect = vi.fn();
    const close = vi.fn().mockResolvedValue(undefined);
    const node = { disconnect } as unknown as AudioWorkletNode;
    const audioContext = { close } as unknown as AudioContext;

    const transport = new MessagePortTransport({ port, node, audioContext });
    await transport.close();

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('close() is a no-op-safe when node/audioContext are absent', async () => {
    const port = createFakePort();
    const transport = new MessagePortTransport({ port });
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it('reports kind as "message-port"', () => {
    const port = createFakePort();
    const transport = new MessagePortTransport({ port });
    expect(transport.kind).toBe('message-port');
  });
});
