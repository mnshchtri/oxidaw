// The recorder Worker (ADR-0012 §4): while a recording runs, drains the
// engine's capture ring every ~20 ms into one float WAV per armed track,
// written straight to OPFS so memory stays flat however long the take.
//
// A loopback measurement (ADR-0014 §3) drains the same way into memory
// instead, and hands the input back when it stops.
//
// A timer rather than a loop blocked in `Atomics.wait`: a blocked Worker
// can't receive the `stop` message, and the ring holds seconds of audio,
// so polling at 20 ms is never the bottleneck.

import { CaptureRingReader } from './capture-ring';
import { CAPTURE_STOPPED } from './layout';
import { LevelCollector, type CapturedInput } from './onset';
import { projectAudioDir } from './opfs';
import type { RecorderRequest, RecorderResponse, TakeResult } from './recorder-protocol';
import { TakeRecorder } from './take-recorder';

const DRAIN_INTERVAL_MS = 20;

// Worker-only OPFS API; TypeScript's DOM lib (this project's lib) omits it.
interface SyncAccessHandle {
  write(buffer: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}
type WritableFileHandle = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
};

interface OpenTake {
  assetId: string;
  access: SyncAccessHandle;
  recorder: TakeRecorder;
}

interface Recording {
  projectId: string;
  reader: CaptureRingReader;
  takes: OpenTake[];
  dropped: number;
  timer: ReturnType<typeof setInterval>;
}

interface Calibration {
  reader: CaptureRingReader;
  collector: LevelCollector;
  timer: ReturnType<typeof setInterval>;
}

let recording: Recording | null = null;
let calibration: Calibration | null = null;

function post(response: RecorderResponse): void {
  self.postMessage(response);
}

function drain(r: Recording): void {
  r.reader.drain((timelineFrame, pcm, frames, pass) => {
    for (const take of r.takes) take.recorder.push(timelineFrame, pcm, frames, pass);
  });
  // A record dropped while the ring was full shows up as a gap in the
  // timeline, which marks the dropout; this catches one at a take's edge.
  const dropped = r.reader.dropped;
  if (dropped !== r.dropped) {
    r.dropped = dropped;
    for (const take of r.takes) if (take.recorder.startFrame !== null) take.recorder.dropout = true;
  }
  for (const take of r.takes) take.recorder.flush();
}

function drainCalibration(c: Calibration): void {
  c.reader.drain((timelineFrame, pcm, frames) =>
    c.collector.push(timelineFrame, pcm, frames, timelineFrame === CAPTURE_STOPPED),
  );
}

function calibrate(request: Extract<RecorderRequest, { type: 'calibrate' }>): void {
  if (recording || calibration) throw new Error('already recording');
  const reader = new CaptureRingReader(request.memory.buffer, request.shmPtr);
  reader.skipToEnd();
  const c: Calibration = {
    reader,
    collector: new LevelCollector(request.capacity),
    timer: setInterval(() => drainCalibration(c), DRAIN_INTERVAL_MS),
  };
  calibration = c;
}

function stopCalibration(c: Calibration): CapturedInput | null {
  calibration = null;
  clearInterval(c.timer);
  drainCalibration(c);
  return c.collector.result();
}

async function start(request: Extract<RecorderRequest, { type: 'start' }>): Promise<void> {
  if (recording || calibration) throw new Error('already recording');
  const reader = new CaptureRingReader(request.memory.buffer, request.shmPtr);
  const dir = await projectAudioDir(request.projectId);
  const takes: OpenTake[] = [];
  try {
    for (const { assetId, channels } of request.takes) {
      const handle = (await dir.getFileHandle(assetId, { create: true })) as WritableFileHandle;
      if (typeof handle.createSyncAccessHandle !== 'function') {
        throw new Error('this browser cannot write files from a Worker (OPFS sync access)');
      }
      const access = await handle.createSyncAccessHandle();
      access.truncate(0);
      takes.push({
        assetId,
        access,
        recorder: new TakeRecorder(access, channels, request.sampleRate),
      });
    }
  } catch (error) {
    for (const take of takes) take.access.close();
    throw error;
  }
  // Whatever the engine captured before now isn't part of this recording.
  reader.skipToEnd();
  const r: Recording = {
    projectId: request.projectId,
    reader,
    takes,
    dropped: reader.dropped,
    timer: setInterval(() => drain(r), DRAIN_INTERVAL_MS),
  };
  recording = r;
}

async function stop(): Promise<TakeResult[]> {
  const r = recording;
  if (!r) throw new Error('not recording');
  recording = null;
  clearInterval(r.timer);
  drain(r);
  const results: TakeResult[] = [];
  for (const { assetId, access, recorder } of r.takes) {
    const sizeBytes = recorder.finish();
    access.flush();
    access.close();
    results.push({
      assetId,
      startFrame: recorder.startFrame,
      frames: recorder.frames,
      channels: recorder.channels === 'stereo' ? 2 : 1,
      sizeBytes,
      dropout: recorder.dropout,
      passes: recorder.passes,
    });
  }
  // A take that never saw the transport play has nothing in it.
  const dir = await projectAudioDir(r.projectId);
  for (const take of results) {
    if (take.frames === 0) await dir.removeEntry(take.assetId).catch(() => {});
  }
  return results;
}

self.onmessage = async (event: MessageEvent<RecorderRequest>) => {
  try {
    if (event.data.type === 'start') {
      await start(event.data);
      post({ type: 'started' });
    } else if (event.data.type === 'calibrate') {
      calibrate(event.data);
      post({ type: 'started' });
    } else if (calibration) {
      const input = stopCalibration(calibration);
      // The levels' buffer moves to the page instead of being copied.
      self.postMessage({ type: 'calibrated', input } satisfies RecorderResponse, {
        transfer: input ? [input.levels.buffer] : [],
      });
    } else {
      post({ type: 'stopped', takes: await stop() });
    }
  } catch (error) {
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
