import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

// The browser half of the parity test (ADR-0018 §7): the fixture project
// the native renderer checks is stored the way the app stores projects,
// exported as 32-bit float WAV through the Export dialog, and its samples
// must hash to the same committed `parity.json`.

const FIXTURE = new URL('../../crates/oxidaw-render/tests/fixtures/parity/', import.meta.url);

interface Parity {
  frames: number;
  sampleRate: number;
  sha256: string;
}

interface FixtureProject {
  id: string;
  assets: { id: string }[];
}

/** The `data` chunk of a RIFF/WAVE file. */
function dataChunk(wav: Buffer): Buffer {
  expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
  expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString('ascii', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === 'data') return wav.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

test('a browser export matches the native render bit for bit', async ({ page }) => {
  test.setTimeout(60_000);
  const projectText = await readFile(new URL('project.json', FIXTURE), 'utf8');
  const project = JSON.parse(projectText) as FixtureProject;
  const parity = JSON.parse(await readFile(new URL('parity.json', FIXTURE), 'utf8')) as Parity;
  const files = await Promise.all(
    project.assets.map(async (a) => ({
      id: a.id,
      bytes: [...(await readFile(new URL(`${a.id}.wav`, FIXTURE)))],
    })),
  );

  await page.goto('/app/');
  // IndexedDB and OPFS, as `storage.ts` and the decode Worker lay them out.
  await page.evaluate(
    async ({ projectText, files }) => {
      const document = JSON.parse(projectText) as { id: string };
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('oxidaw', 3);
        req.onupgradeneeded = () => {
          for (const name of ['projects', 'presets', 'sync']) {
            if (!req.result.objectStoreNames.contains(name)) {
              req.result.createObjectStore(name, { keyPath: 'id' });
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('projects', 'readwrite');
        tx.objectStore('projects').put(document);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      const root = await navigator.storage.getDirectory();
      const projects = await root.getDirectoryHandle('projects', { create: true });
      const dir = await (
        await projects.getDirectoryHandle(document.id, { create: true })
      ).getDirectoryHandle('audio', { create: true });
      for (const file of files) {
        const writable = await (
          await dir.getFileHandle(file.id, { create: true })
        ).createWritable();
        await writable.write(new Uint8Array(file.bytes));
        await writable.close();
      }
    },
    { projectText, files },
  );

  await page.goto(`/app/#/project/${project.id}`);
  // Audio clips only: a note clip has no asset to wait for.
  const clips = page.locator('[data-testid="clip"]:not([data-note-clip])');
  await expect(clips.first()).toBeVisible();
  for (const clip of await clips.all()) {
    await expect(clip).toHaveAttribute('data-asset-status', 'ready');
  }

  await page.getByTestId('export-button').click();
  await page.getByTestId('export-format').selectOption('wav32f');
  await expect(page.getByTestId('export-tail')).toHaveValue('2');
  const downloading = page.waitForEvent('download');
  await page.getByTestId('export-start').click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('Parity fixture.wav');
  await expect(page.getByTestId('export-done')).toBeVisible();

  const wav = await readFile(await download.path());
  expect(wav.readUInt16LE(20)).toBe(3); // IEEE float
  expect(wav.readUInt32LE(24)).toBe(parity.sampleRate);
  const data = dataChunk(wav);
  expect(data.length).toBe(parity.frames * 2 * 4);
  expect(createHash('sha256').update(data).digest('hex')).toBe(parity.sha256);
});
