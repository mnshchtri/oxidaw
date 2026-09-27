// engine-loader.ts — main-thread orchestration for ADR-0001's startup
// sequence (§10.1) and ADR-0002's transport selection.
//
// Call `loadEngine()` from inside a user-gesture handler (a "Start Audio"
// button click) — `AudioContext` construction/`resume()` must happen
// synchronously within that gesture for browser autoplay policies (notably
// Safari) to allow audio to start at all.
//
// NOT covered by vitest: `AudioContext`/`AudioWorkletNode`/`audioWorklet`
// don't exist in happy-dom (this repo's vitest environment — see
// vite.config.ts), so there is nothing meaningful to unit-test here beyond
// what TypeScript already checks structurally. The full startup sequence
// (module compile → worklet instantiate → ready handshake → layout verify →
// first audible block) is covered end-to-end by e2e/hello-audio.spec.ts
// instead, which runs against a real browser.

import { currentIsolationStatus } from '../cross-origin-isolation';
import { MessagePortTransport } from './message-port-transport';
import { SabTransport } from './sab-transport';
import type { TransportChannel, TransportKind } from './transport';

// `?worker&url` is Vite's Web Worker import suffix, repurposed here for the
// AudioWorklet script: `audioWorklet.addModule()` and `new Worker(url)` load
// a script into a dedicated global scope the same way (fetch + evaluate as
// its own realm), so the Worker pipeline — which actually transpiles TS,
// resolves this file's `import`s, and bundles it into one self-contained JS
// file, unlike a plain `new URL(...)` reference (which just copies the file
// verbatim, leaving untranspiled TypeScript that the browser can't run) —
// does exactly what's needed here. `&url` returns the built file's URL as a
// string instead of constructing a `Worker`. See vite.config.ts: no
// `worker.format` override, so this bundles as a self-contained IIFE, which
// is what we want — no runtime `import` resolution inside
// AudioWorkletGlobalScope to worry about.
import workletUrl from './worklet/oxidaw-processor.ts?worker&url';
// `?url` gives back the built asset's URL as a string, for `fetch()`.
//
// M1 integration decision (see docs/MILESTONES.md's M1 "Known limitation"
// note): the two transport modes do NOT load the same engine. The real
// `oxidaw-wasm` engine (built via `npm run build:wasm-engine`, see
// scripts/build-wasm-engine.mjs) requires shared linear memory to
// instantiate at all, which requires cross-origin isolation — so it's only
// used on the `shared-array-buffer` path below, where that's guaranteed.
// The `message-port` fallback (non-isolated contexts) keeps using the
// hand-rolled WASM stub: it proves the transport/protocol end-to-end but is
// NOT the real DSP engine and produces no live synthesis — see
// AudioPanel.svelte's "Reduced mode" banner and oxidaw-processor.ts's
// header comment for how that's kept honest in the UI.
import sharedWasmUrl from './wasm-engine/oxidaw-engine.wasm?url';
import fallbackWasmUrl from './wasm-stub/oxidaw-stub-fallback.wasm?url';

const PROCESSOR_NAME = 'oxidaw-engine';

/** How long to wait for the worklet's one-time `{ type: 'ready' }` message (§10.1 step 4) before giving up. Generous — this is compile+instantiate latency, not per-block. */
const READY_TIMEOUT_MS = 10_000;

/**
 * §10.1's shared memory: 16 MiB initially, growable to 1 GiB for decoded
 * clip audio (ADR-0009 §2; must match `--max-memory` in .cargo/config.toml).
 * `maximum` is mandatory for shared memory.
 */
export const MEMORY_INITIAL_PAGES = 256;
export const MEMORY_MAXIMUM_PAGES = 16_384;

/** A fresh engine memory, or `null` when the page can't use shared memory (MessagePort fallback). */
export function createEngineMemory(): WebAssembly.Memory | null {
  if (!currentIsolationStatus().usable) return null;
  return new WebAssembly.Memory({
    initial: MEMORY_INITIAL_PAGES,
    maximum: MEMORY_MAXIMUM_PAGES,
    shared: true,
  });
}

let engineModule: Promise<WebAssembly.Module> | null = null;

/** The real engine, compiled once per page: the render Worker instantiates it in its own memory. */
export function compileEngine(): Promise<WebAssembly.Module> {
  engineModule ??= fetch(sharedWasmUrl)
    .then((response) => response.arrayBuffer())
    .then((bytes) => WebAssembly.compile(bytes));
  engineModule.catch(() => (engineModule = null)); // let a later export retry
  return engineModule;
}

export class EngineLoadTimeoutError extends Error {
  constructor(mode: TransportKind) {
    super(`Timed out waiting for the AudioWorkletProcessor to report readiness (mode: ${mode}).`);
  }
}

export interface LoadEngineOptions {
  /**
   * The shared memory to run the engine in. A session creates it up front
   * (`createEngineMemory`) so imported audio can be copied in before the
   * first Play. Omitted: a fresh one (the diagnostics panel).
   */
  memory?: WebAssembly.Memory | null;
  /** AudioContext rate — a session's project rate, since clips are resampled to it. Omitted: the device default. */
  sampleRate?: number;
}

export interface LoadEngineResult {
  transport: TransportChannel;
  audioContext: AudioContext;
}

interface ReadyMessage {
  type: 'ready';
  shmPtr?: number;
}

function isReadyMessage(data: unknown): data is ReadyMessage {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'ready';
}

function waitForReady(node: AudioWorkletNode, mode: TransportKind): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      node.port.onmessage = null;
      reject(new EngineLoadTimeoutError(mode));
    }, READY_TIMEOUT_MS);

    node.port.onmessage = (event: MessageEvent) => {
      if (!isReadyMessage(event.data)) return;
      clearTimeout(timeout);
      node.port.onmessage = null;
      resolve(event.data.shmPtr);
    };
  });
}

/**
 * Runs ADR-0001's full startup sequence and returns a ready-to-use
 * `TransportChannel` — `SabTransport` when cross-origin isolation makes
 * `SharedArrayBuffer` usable (§11), `MessagePortTransport` otherwise
 * (ADR-0002's fallback).
 */
export async function loadEngine(options: LoadEngineOptions = {}): Promise<LoadEngineResult> {
  const memory = options.memory ?? createEngineMemory();
  const mode: TransportKind = memory ? 'shared-array-buffer' : 'message-port';

  // Must be constructed (and resume() called) synchronously within the
  // caller's user-gesture handler — nothing awaited before this point.
  const audioContext = new AudioContext(
    options.sampleRate ? { sampleRate: options.sampleRate } : undefined,
  );
  const resumePromise = audioContext.resume();

  await audioContext.audioWorklet.addModule(workletUrl);

  const wasmUrl = mode === 'shared-array-buffer' ? sharedWasmUrl : fallbackWasmUrl;
  const wasmBytes = await fetch(wasmUrl).then((response) => response.arrayBuffer());
  // Compile only (not instantiate) on the main thread per ADR-0001 — the
  // resulting Module is structured-cloneable and handed to the worklet via
  // processorOptions; instantiation happens inside the worklet constructor.
  const module = await WebAssembly.compile(wasmBytes);

  if (memory) {
    const node = new AudioWorkletNode(audioContext, PROCESSOR_NAME, {
      outputChannelCount: [2],
      // The audio input (ADR-0012 §2): 'max' + 'discrete' deliver a mono
      // interface as one channel, which the worklet duplicates, and a
      // stereo one untouched rather than down/up-mixed.
      numberOfInputs: 1,
      channelCountMode: 'max',
      channelInterpretation: 'discrete',
      processorOptions: { module, mode: 'sab', memory, sampleRate: audioContext.sampleRate },
    });

    const readyPromise = waitForReady(node, mode);
    node.connect(audioContext.destination);
    const shmPtr = await readyPromise;
    await resumePromise;

    const transport = new SabTransport({
      // `WebAssembly.Memory.buffer`'s TS type is always `ArrayBuffer`, but a
      // memory constructed with `shared: true` genuinely returns a
      // `SharedArrayBuffer` at runtime (its own `[Symbol.toStringTag]` says
      // so) — TS just doesn't narrow this, hence the double cast.
      controlBlock: memory.buffer as unknown as SharedArrayBuffer,
      byteOffset: shmPtr ?? 0,
      node,
      audioContext,
    });
    return { transport, audioContext };
  }

  const node = new AudioWorkletNode(audioContext, PROCESSOR_NAME, {
    outputChannelCount: [2],
    processorOptions: { module, mode: 'message-port', sampleRate: audioContext.sampleRate },
  });
  node.connect(audioContext.destination);

  const transport = new MessagePortTransport({ port: node.port, node, audioContext });
  await transport.ready;
  await resumePromise;

  return { transport, audioContext };
}
