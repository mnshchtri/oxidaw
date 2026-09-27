// The render Worker (ADR-0018 §5): renders one export and exits. The page
// terminates it to cancel, so it never has to check for that itself.

import { encodeExport } from './export-encode';
import { CHANNELS, renderProject } from './offline-render';
import type { RenderRequest, RenderResponse } from './render-protocol';

function reply(message: RenderResponse, transfer: Transferable[] = []): void {
  postMessage(message, { transfer });
}

onmessage = async (event: MessageEvent<RenderRequest>) => {
  const { module, memory, project, assets, format, tailSeconds } = event.data;
  try {
    const samples = await renderProject(
      module,
      memory,
      project,
      assets,
      tailSeconds,
      (frames, totalFrames) => reply({ type: 'progress', frames, totalFrames }),
    );
    const bytes = encodeExport(format, samples, CHANNELS, project.sampleRate);
    reply({ type: 'done', bytes }, [bytes.buffer]);
  } catch (error) {
    reply({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
