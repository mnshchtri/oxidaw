// Connects an audio input (a MediaStream from getUserMedia) to the engine's
// worklet (ADR-0012 §2, §8). Directly where the browser allows it; through
// the input bridge on Firefox, which won't connect a stream whose device
// runs at another rate than the engine's AudioContext.
//
// Not covered by vitest (no AudioContext in happy-dom); the direct path is
// exercised by the recording e2e test with Chrome's fake input device.

import { bridgeLatencySeconds, createBridgeBuffer } from './input-bridge-ring';
import bridgeWorkletUrl from './worklet/input-bridge-processor.ts?worker&url';

export interface InputConnection {
  /** Whether the input goes through the bridge (Firefox, device at another rate). */
  readonly bridged: boolean;
  /** Seconds of delay the connection adds on top of the browser's own latencies. */
  readonly addedLatency: number;
  disconnect(): Promise<void>;
}

export interface InputPort {
  /** The engine context's rate. */
  readonly sampleRate: number;
  /** The engine context's `baseLatency` and `outputLatency` (missing on Safari), in seconds. */
  outputLatency(): { base: number; output: number | null };
  /** Feeds `stream`'s audio into the engine's input. One connection at a time. */
  connect(stream: MediaStream): Promise<InputConnection>;
}

export class EngineInputPort implements InputPort {
  constructor(
    private readonly context: AudioContext,
    private readonly node: AudioWorkletNode,
  ) {}

  get sampleRate(): number {
    return this.context.sampleRate;
  }

  outputLatency(): { base: number; output: number | null } {
    const output = (this.context as { outputLatency?: number }).outputLatency;
    return { base: this.context.baseLatency ?? 0, output: output ?? null };
  }

  async connect(stream: MediaStream): Promise<InputConnection> {
    let source: MediaStreamAudioSourceNode;
    try {
      source = this.context.createMediaStreamSource(stream);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotSupportedError') {
        return this.connectBridge(stream);
      }
      throw error;
    }
    source.connect(this.node);
    return {
      bridged: false,
      addedLatency: 0,
      disconnect: async () => source.disconnect(),
    };
  }

  /**
   * Opens `stream` in its own input-only context at the device's rate and
   * hands the samples to the engine's worklet through a shared ring.
   */
  private async connectBridge(stream: MediaStream): Promise<InputConnection> {
    const deviceRate = stream.getAudioTracks()[0]?.getSettings().sampleRate;
    // Without a reported rate, the context's default is the best guess;
    // if that's wrong too, createMediaStreamSource throws again below.
    const context = new AudioContext(deviceRate ? { sampleRate: deviceRate } : undefined);
    try {
      await context.audioWorklet.addModule(bridgeWorkletUrl);
      const buffer = createBridgeBuffer();
      const writer = new AudioWorkletNode(context, 'oxidaw-input-bridge', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCountMode: 'max',
        channelInterpretation: 'discrete',
        processorOptions: { buffer },
      });
      const source = context.createMediaStreamSource(stream);
      source.connect(writer);
      writer.connect(context.destination); // silent, but keeps the node pulled
      await context.resume();
      this.node.port.postMessage({ type: 'input-bridge', buffer, sampleRate: context.sampleRate });
      return {
        bridged: true,
        addedLatency: bridgeLatencySeconds(context.sampleRate),
        disconnect: async () => {
          this.node.port.postMessage({ type: 'input-bridge', buffer: null, sampleRate: 0 });
          source.disconnect();
          await context.close();
        },
      };
    } catch (error) {
      await context.close();
      throw error;
    }
  }
}
