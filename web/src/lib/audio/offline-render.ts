// The browser half of the offline render (ADR-0018 §1, §5): a fresh engine
// in a fresh shared memory, driven through the unchanged `ArrangementSync`
// exactly as `oxidaw_render::render` drives the native one, and run as
// fast as it goes rather than at the audio clock. Runs in the render
// Worker; nothing here touches the session's engine.

import type { Project } from '../project/model';
import { ArrangementSync, type ArrangementTarget } from './arrangement-sync';
import { CommandRingProducer } from './command-ring';
import { OXIDAW_MAX_CHANNELS, OXIDAW_RENDER_QUANTUM } from './layout';
import type { RenderAsset } from './render-protocol';
import { verifyLayout } from './sab-transport';
import { SampleBank } from './sample-bank';
import { SharedEngineView } from './shared-engine';

/** The default tail after the last clip, for reverb and delay to ring out. */
export const DEFAULT_TAIL_SECONDS = 2;
/** The longest tail allowed. */
export const MAX_TAIL_SECONDS = 30;
/** The longest export: 60 minutes. */
export const MAX_SECONDS = 60 * 60;
/** Output channels: the engine always renders stereo. */
export const CHANNELS = OXIDAW_MAX_CHANNELS;
/** Progress is reported this often. */
const PROGRESS_EVERY_BLOCKS = 64;

export class RenderError extends Error {}

interface EngineExports {
  oxidaw_shm_ptr(): number;
  oxidaw_shm_len(): number;
  oxidaw_init(sampleRate: number, ptr: number, len: number): number;
  oxidaw_process(ptrIn: number, ptrOut: number, numFrames: number): void;
  oxidaw_audio_in_ptr(): number;
  oxidaw_audio_out_ptr(): number;
}

/**
 * Frames in a render whose clips end at `endFrame`, with `tailSeconds` of
 * tail. The same checks, in the same order, as `render_length` in
 * `oxidaw-render`.
 */
export function renderLength(endFrame: number, sampleRate: number, tailSeconds: number): number {
  if (!(tailSeconds >= 0 && tailSeconds <= MAX_TAIL_SECONDS)) {
    throw new RenderError(`The tail must be 0 to ${MAX_TAIL_SECONDS} seconds.`);
  }
  if (endFrame === 0) throw new RenderError('Nothing to export: no clip or note plays.');
  // The tail is never negative, so `Math.round` agrees with Rust's.
  const frames = endFrame + Math.round(tailSeconds * sampleRate);
  if (frames > MAX_SECONDS * sampleRate) {
    throw new RenderError(`The export would be over ${MAX_SECONDS / 60} minutes long.`);
  }
  return frames;
}

/**
 * Renders `project` and returns its interleaved stereo samples.
 * `onProgress` is called every few blocks with the frames done so far.
 */
export async function renderProject(
  module: WebAssembly.Module,
  memory: WebAssembly.Memory,
  project: Project,
  assets: readonly RenderAsset[],
  tailSeconds: number,
  onProgress: (frames: number, totalFrames: number) => void = () => {},
): Promise<Float32Array<ArrayBuffer>> {
  const instance = await WebAssembly.instantiate(module, { env: { memory } });
  const engine = instance.exports as unknown as EngineExports;
  const shmPtr = engine.oxidaw_shm_ptr();
  if (engine.oxidaw_init(project.sampleRate, shmPtr, engine.oxidaw_shm_len()) !== 0) {
    throw new RenderError('The audio engine failed to start.');
  }
  // A shared memory's buffer is a SharedArrayBuffer at runtime; see
  // engine-loader.ts for the cast.
  const control = memory.buffer as unknown as SharedArrayBuffer;
  verifyLayout(control, shmPtr);

  // 1. The assets' PCM, into the new memory.
  const bank = new SampleBank(memory);
  const bufferIds = new Map(assets.map((a) => [a.id, bank.upload(a.pcm, a.channels)]));

  // 2–4. The tables and commands, in the order `oxidaw-render` sends them:
  // the test tone off, then the sync's levels and swap, then settle and play.
  const commands = new CommandRingProducer(control, shmPtr);
  const shared = new SharedEngineView(control, shmPtr);
  const target: ArrangementTarget = {
    shared,
    setTrackGain: (slot, gain) => void commands.setTrackGain(slot, gain),
    setTrackPan: (slot, pan) => void commands.setTrackPan(slot, pan),
    swapArrangement: (generation) => void commands.arrangementSwap(generation),
    setEffectParam: (slot, param, value) => commands.setEffectParam(slot, param, value),
    setEffectEnabled: (slot, enabled) => commands.setEffectEnabled(slot, enabled),
    setTrackMonitor: (slot, mode) => commands.setTrackMonitor(slot, mode),
  };
  commands.setGain(0, 0);
  // A fresh engine has acknowledged generation 0, so this publishes
  // generation 1 into table 1. A render plays straight through, so the
  // loop region is left out, as on the native side.
  const straight = { ...project, loopEnabled: false };
  new ArrangementSync(bank).sync(straight, target, 0, (id) => bufferIds.get(id));
  const totalFrames = renderLength(shared.arrangementEnd(1), project.sampleRate, tailSeconds);
  commands.settle();
  commands.play();

  // 5. Whole blocks, cut to length.
  const inPtr = engine.oxidaw_audio_in_ptr();
  const outPtr = engine.oxidaw_audio_out_ptr();
  // Built after every `memory.grow`: an older buffer keeps its old length.
  const block = new Float32Array(memory.buffer, outPtr, OXIDAW_RENDER_QUANTUM * CHANNELS);
  const out = new Float32Array(totalFrames * CHANNELS);
  for (let frame = 0, blocks = 0; frame < totalFrames; frame += OXIDAW_RENDER_QUANTUM) {
    engine.oxidaw_process(inPtr, outPtr, OXIDAW_RENDER_QUANTUM);
    const frames = Math.min(OXIDAW_RENDER_QUANTUM, totalFrames - frame);
    out.set(block.subarray(0, frames * CHANNELS), frame * CHANNELS);
    if (++blocks % PROGRESS_EVERY_BLOCKS === 0) onProgress(frame + frames, totalFrames);
  }
  onProgress(totalFrames, totalFrames);
  return out;
}
