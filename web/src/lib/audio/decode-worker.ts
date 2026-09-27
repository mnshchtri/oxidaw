// The decode Worker (ADR-0009 §1): owns OPFS reads/writes of original
// audio files and runs the Rust decoder, off the main thread. One request
// at a time — `onmessage` handlers are queued, and each awaits the last so
// two large decodes never hold their memory at once.

import decoderUrl from './wasm-decoder/oxidaw-decoder.wasm?url';
import { decodeAudio } from './decoder';
import type { DecodeRequest, DecodeResponse } from './decode-protocol';
import { projectAudioDir } from './opfs';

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
type ListableDirectory = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };

let decoder: Promise<WebAssembly.Module> | null = null;

function decoderModule(): Promise<WebAssembly.Module> {
  decoder ??= fetch(decoderUrl)
    .then((response) => response.arrayBuffer())
    .then((bytes) => WebAssembly.compile(bytes));
  return decoder;
}

async function store(projectId: string, assetId: string, bytes: Uint8Array): Promise<void> {
  const dir = await projectAudioDir(projectId);
  const handle = (await dir.getFileHandle(assetId, { create: true })) as WritableFileHandle;
  // SyncAccessHandle is the one OPFS write API every engine supports
  // (Safari has no `createWritable`), and it only exists in Workers.
  const access = await handle.createSyncAccessHandle();
  try {
    access.truncate(0);
    access.write(bytes, { at: 0 });
    access.flush();
  } finally {
    access.close();
  }
}

async function read(projectId: string, assetId: string): Promise<Uint8Array> {
  const dir = await projectAudioDir(projectId);
  const file = await (await dir.getFileHandle(assetId)).getFile();
  return new Uint8Array(await file.arrayBuffer());
}

async function download(url: string): Promise<Uint8Array> {
  // A presigned storage URL: no credentials, and it expires on its own.
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new Error(`downloading the audio failed (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

async function handle(request: DecodeRequest): Promise<DecodeResponse> {
  const { id } = request;
  switch (request.type) {
    case 'import': {
      const bytes = new Uint8Array(await request.file.arrayBuffer());
      const audio = await decodeAudio(
        await decoderModule(),
        bytes,
        request.extension,
        request.targetRate,
      );
      // Only files that decode are kept.
      await store(request.projectId, request.assetId, bytes);
      return { id, ok: true, audio };
    }
    case 'load': {
      const bytes = request.url
        ? await download(request.url)
        : await read(request.projectId, request.assetId);
      if (request.url) await store(request.projectId, request.assetId, bytes);
      const audio = await decodeAudio(
        await decoderModule(),
        bytes,
        request.extension,
        request.targetRate,
      );
      return { id, ok: true, audio };
    }
    case 'gc': {
      const dir = (await projectAudioDir(request.projectId)) as ListableDirectory;
      const keep = new Set(request.keep);
      const doomed: string[] = [];
      for await (const name of dir.keys()) if (!keep.has(name)) doomed.push(name);
      for (const name of doomed) await dir.removeEntry(name);
      return { id, ok: true };
    }
  }
}

let queue: Promise<unknown> = Promise.resolve();

self.onmessage = (event: MessageEvent<DecodeRequest>) => {
  const request = event.data;
  queue = queue.then(async () => {
    let response: DecodeResponse;
    try {
      response = await handle(request);
    } catch (error) {
      const missing = error instanceof DOMException && error.name === 'NotFoundError';
      const message = missing
        ? 'the stored audio file is missing'
        : error instanceof Error
          ? error.message
          : String(error);
      response = { id: request.id, ok: false, error: message, missing };
    }
    // Transfer the arrays instead of copying them: after this the Worker's
    // copies are detached (unusable), which is fine — it's done with them.
    const transfer =
      response.ok && response.audio ? [response.audio.pcm.buffer, response.audio.peaks.buffer] : [];
    self.postMessage(response, { transfer });
  });
};
