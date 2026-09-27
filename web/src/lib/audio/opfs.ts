// Where imported audio lives: the Origin Private File System, one
// write-once file per asset at projects/<projectId>/audio/<assetId>
// (docs/adr/0009-audio-tracks.md §1). Shared by the decode Worker (reads,
// writes, cleanup) and project storage (deleting a whole project).

/** OPFS is missing in some embedded/private-mode browsers and in unit tests. */
export function opfsAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

async function projectsDir(create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('projects', { create });
}

export async function projectAudioDir(projectId: string): Promise<FileSystemDirectoryHandle> {
  const project = await (await projectsDir(true)).getDirectoryHandle(projectId, { create: true });
  return project.getDirectoryHandle('audio', { create: true });
}

/** An asset's stored file, or null if this browser doesn't have it. */
export async function assetFile(projectId: string, assetId: string): Promise<File | null> {
  if (!opfsAvailable()) return null;
  try {
    return await (await (await projectAudioDir(projectId)).getFileHandle(assetId)).getFile();
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return null;
    throw error;
  }
}

/** Deletes everything stored for a project. A project that never imported audio has nothing to delete. */
export async function deleteProjectFiles(projectId: string): Promise<void> {
  if (!opfsAvailable()) return;
  try {
    await (await projectsDir(false)).removeEntry(projectId, { recursive: true });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return;
    throw error;
  }
}
