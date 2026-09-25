import { test, expect, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// M2 tempo map (docs/adr/0010): clips stay on their beat through tempo
// edits, the playhead keeps its bar, and tempo and meter changes are added,
// edited, deleted and persisted. The timeline is 60 px/s.

const RATE = 48_000;

function silenceWav(): Buffer {
  return Buffer.from(encodeWav(new Float32Array(RATE), 1, RATE));
}

async function setField(page: Page, testId: string, value: string): Promise<void> {
  const field = page.getByTestId(testId);
  await field.fill(value);
  await field.press('Tab'); // commits on change
}

test('clips and the playhead keep their bar through tempo and meter edits', async ({ page }) => {
  await createProject(page, 'Tempo map');
  await page.getByTestId('empty-add-audio').click();
  // The engine starts on the first Play; seeking needs it running.
  await page.getByTestId('session-play-button').click();
  await page.getByTestId('session-play-button').click();

  const timecode = page.getByTestId('session-timecode');
  // Bar 3 at 120 BPM 4/4: beat 8, 4 s, 240 px.
  await page.getByTestId('ruler').click({ position: { x: 240, y: 10 } });
  await expect(timecode).toContainText('3.1.1');
  await expect(timecode).toContainText('0:04.000');

  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'silence.wav',
    mimeType: 'audio/wav',
    buffer: silenceWav(),
  });
  const clip = page.getByTestId('clip');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveCSS('left', '240px');

  // Half the tempo: beat 8 is now 8 s in. The clip and the playhead follow.
  await setField(page, 'session-tempo', '60');
  await expect(clip).toHaveCSS('left', '480px');
  await expect(timecode).toContainText('3.1.1');
  await expect(timecode).toContainText('0:08.000');

  // The buttons: focus is in a text field, which keeps Ctrl+Z to itself.
  await page.getByTestId('undo-button').click();
  await expect(clip).toHaveCSS('left', '240px');
  await expect(timecode).toContainText('0:04.000');
  await page.getByTestId('redo-button').click();
  await expect(clip).toHaveCSS('left', '480px');

  // A tempo change at the playhead copies the tempo there and is selected,
  // so the toolbar field edits it, not the first point.
  const tempoMarkers = page.getByTestId('tempo-marker');
  await page.getByTestId('add-tempo').click();
  await expect(tempoMarkers).toHaveText(['60', '60']);
  await expect(tempoMarkers.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await setField(page, 'session-tempo', '120');
  await expect(tempoMarkers).toHaveText(['60', '120']);
  await expect(clip).toHaveCSS('left', '480px'); // it starts on the change

  // A meter change on the playhead's bar line (bar 3).
  const meterMarkers = page.getByTestId('meter-marker');
  await page.getByTestId('add-meter').click();
  await expect(meterMarkers).toHaveText(['4/4', '4/4']);
  await page.getByLabel('Beats per bar').fill('3');
  await page.getByLabel('Beats per bar').press('Tab');
  await expect(meterMarkers).toHaveText(['4/4', '3/4']);

  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();
  await expect(tempoMarkers).toHaveText(['60', '120']);
  await expect(meterMarkers).toHaveText(['4/4', '3/4']);
  await expect(clip).toHaveCSS('left', '480px');

  // Delete removes a selected change; the first point can't be deleted.
  await tempoMarkers.first().click();
  await page.keyboard.press('Delete');
  await expect(tempoMarkers).toHaveCount(2);
  await tempoMarkers.nth(1).click();
  await page.keyboard.press('Delete');
  await expect(tempoMarkers).toHaveText(['60']);
  // Beat 8 at 60 BPM throughout is still 8 s.
  await expect(clip).toHaveCSS('left', '480px');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(tempoMarkers).toHaveText(['60', '120']);
});
