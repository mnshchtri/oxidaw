// Messages between the main thread (decode-client.ts) and the decode
// Worker (decode-worker.ts). Every request carries an `id`; the Worker
// answers each with exactly one response carrying the same `id`.

import type { DecodedAudio } from './decoder';

export type DecodeRequest =
  /** Decode a newly picked file and, if it decodes, store its bytes in OPFS. */
  | {
      id: number;
      type: 'import';
      projectId: string;
      assetId: string;
      file: File;
      extension: string | null;
      targetRate: number;
    }
  /**
   * Decode an asset stored in OPFS (session open). With `url`, the file
   * isn't stored yet: download it from the account, store it, then decode.
   */
  | {
      id: number;
      type: 'load';
      projectId: string;
      assetId: string;
      extension: string | null;
      targetRate: number;
      url?: string;
    }
  /** Delete the project's stored files whose asset id isn't in `keep`. */
  | { id: number; type: 'gc'; projectId: string; keep: string[] };

export type DecodeResponse =
  | { id: number; ok: true; audio?: DecodedAudio }
  /** `missing`: the asset's file isn't stored in this browser. */
  | { id: number; ok: false; error: string; missing?: boolean };

/** The extension of `fileName`, lowercased, as a decoder hint (`null` if none). */
export function extensionOf(fileName: string): string | null {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 && dot < fileName.length - 1 ? fileName.slice(dot + 1).toLowerCase() : null;
}
