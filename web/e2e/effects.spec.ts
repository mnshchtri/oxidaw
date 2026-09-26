import { test, expect, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// M3a effects (docs/adr/0011): the rack edits a chain, the engine hears
// it through the meters, bypass and undo work, and the chain survives a
// reload. The tone is generated here: a 440 Hz sine at half scale.

const RATE = 48_000;

function toneWav(): Buffer {
  const pcm = Float32Array.from(
    { length: RATE * 8 },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / RATE),
  );
  return Buffer.from(encodeWav(pcm, 1, RATE));
}

async function masterDb(page: Page): Promise<number> {
  const meter = page.getByTestId('master-strip').getByTestId('level-meter');
  return Number(await meter.getAttribute('data-level-db'));
}

async function expectMasterLevel(page: Page, check: (db: number) => boolean): Promise<void> {
  await expect(async () => {
    const db = await masterDb(page);
    expect(check(db), `master level ${db} dB`).toBe(true);
  }).toPass({ timeout: 10_000 });
}

async function typeValue(page: Page, param: string, value: string): Promise<void> {
  const control = page.locator(`[data-testid="effect-param"][data-param="${param}"]`);
  await control.getByTestId('effect-param-value').click();
  await control.getByTestId('effect-param-entry').fill(value);
  await control.getByTestId('effect-param-entry').press('Enter');
  await expect(control.getByTestId('effect-param-value')).toBeVisible();
}

test('a master EQ changes what the engine plays; bypass and undo restore it', async ({ page }) => {
  await createProject(page, 'Master EQ');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'tone.wav',
    mimeType: 'audio/wav',
    buffer: toneWav(),
  });
  await expect(page.getByTestId('clip')).toHaveAttribute('data-asset-status', 'ready');

  await page.getByTestId('master-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  await expect(rack).toContainText('Master');
  await rack.getByTestId('add-effect-button').click();
  await rack.getByTestId('add-effect-eq3').click();
  await expect(rack.getByTestId('effect-slot')).toHaveCount(1);
  await rack.getByTestId('effect-expand-button').click();

  await page.getByTestId('session-play-button').click();
  // A −6 dBFS sine: about −6 dB on the meter, and the EQ starts flat.
  await expectMasterLevel(page, (db) => db > -10);

  // Output −24 dB: the meter falls by about that much (it decays at 20 dB/s).
  await typeValue(page, 'output', '-24');
  await expect(page.locator('[data-param="output"]').getByTestId('effect-param-value')).toHaveText(
    '-24.0 dB',
  );
  await expectMasterLevel(page, (db) => db < -26 && db > -36);

  // Bypassed, the dry signal is back.
  await rack.getByTestId('effect-bypass-button').click();
  await expect(rack.getByTestId('effect-bypass-button')).toHaveAttribute('aria-pressed', 'false');
  await expectMasterLevel(page, (db) => db > -10);

  // Undo the bypass: attenuated again.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(rack.getByTestId('effect-bypass-button')).toHaveAttribute('aria-pressed', 'true');
  await expectMasterLevel(page, (db) => db < -26);

  await page.getByTestId('session-play-button').click();
});

test('a master limiter holds the tone at its ceiling', async ({ page }) => {
  // The limiter is the one effect with arena memory (its lookahead lines),
  // so this also checks the worklet hands that memory over.
  await createProject(page, 'Master limiter');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'tone.wav',
    mimeType: 'audio/wav',
    buffer: toneWav(),
  });
  await expect(page.getByTestId('clip')).toHaveAttribute('data-asset-status', 'ready');

  await page.getByTestId('master-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  await rack.getByTestId('add-effect-button').click();
  await rack.getByTestId('add-effect-limiter').click();
  await rack.getByTestId('effect-expand-button').click();
  await typeValue(page, 'input', '12');
  await typeValue(page, 'ceiling', '-12');

  // +12 dB on a −6 dBFS sine would be +6 dB; the limiter holds it at −12.
  await page.getByTestId('session-play-button').click();
  await expectMasterLevel(page, (db) => db < -11.5 && db > -16);
  await page.getByTestId('session-play-button').click();
});

test('a master reverb keeps sounding after the clip ends', async ({ page }) => {
  await createProject(page, 'Master reverb');
  await page.getByTestId('empty-add-audio').click();
  // Half a second of the tone.
  const pcm = Float32Array.from(
    { length: RATE / 2 },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / RATE),
  );
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'short.wav',
    mimeType: 'audio/wav',
    buffer: Buffer.from(encodeWav(pcm, 1, RATE)),
  });
  await expect(page.getByTestId('clip')).toHaveAttribute('data-asset-status', 'ready');

  await page.getByTestId('master-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  await rack.getByTestId('add-effect-button').click();
  await rack.getByTestId('add-effect-reverb').click();
  await rack.getByTestId('effect-expand-button').click();
  await typeValue(page, 'decay', '10000');
  await typeValue(page, 'mix', '100');

  // Three seconds in, the meter alone would have fallen to silence (it
  // drops 20 dB/s from about −6 dB); a 10 s tail is still well above that.
  await page.getByTestId('session-play-button').click();
  await expect(page.getByTestId('session-timecode')).toContainText('0:03', { timeout: 10_000 });
  await expectMasterLevel(page, (db) => db > -50);
  await page.getByTestId('session-play-button').click();
});

test('a track chain reorders by button and keyboard, and survives a reload', async ({ page }) => {
  await createProject(page, 'Track chain');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('track-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  await expect(rack).toContainText('No effects');

  for (const type of ['eq3', 'parametric_eq']) {
    await rack.getByTestId('add-effect-button').click();
    await rack.getByTestId(`add-effect-${type}`).click();
  }
  const names = rack.getByTestId('effect-expand-button');
  await expect(names).toHaveText(['▸ 3-Band EQ', '▸ Parametric EQ']);

  await rack.getByTestId('effect-move-up').nth(1).click();
  await expect(names).toHaveText(['▸ Parametric EQ', '▸ 3-Band EQ']);

  // Alt+↓ on the focused slot moves it back, and focus follows it.
  await names.first().focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(names).toHaveText(['▸ 3-Band EQ', '▸ Parametric EQ']);
  await expect(names.nth(1)).toBeFocused();

  // A choice parameter is a <select>.
  await names.nth(1).click();
  const shape = rack.locator('[data-param="band1_shape"]').getByTestId('effect-param-select');
  await shape.selectOption({ label: 'Bell' });
  await expect(page.getByTestId('strip-fx-button')).toHaveText('FX 2');

  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();
  await page.getByTestId('track-fx-button').click();
  await expect(page.getByTestId('effect-expand-button')).toHaveText([
    '▸ 3-Band EQ',
    '▸ Parametric EQ',
  ]);
  await page.getByTestId('effect-expand-button').nth(1).click();
  await expect(
    page.locator('[data-param="band1_shape"]').getByTestId('effect-param-select'),
  ).toHaveValue('1');

  await page.getByTestId('effect-remove-button').first().click();
  await expect(page.getByTestId('effect-slot')).toHaveCount(1);
  await page.getByTestId('close-rack-button').click();
  await expect(page.getByTestId('effect-rack')).toHaveCount(0);
});

// M3d presets (ADR-0011 §7).
test('presets replace a chain in one undo step, save, rename, delete and load into a slot', async ({
  page,
}) => {
  await createProject(page, 'Presets');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('track-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  const names = rack.getByTestId('effect-expand-button');
  await rack.getByTestId('add-effect-button').click();
  await rack.getByTestId('add-effect-eq3').click();

  await rack.getByTestId('preset-menu-button').click();
  await rack.getByTestId('apply-preset').filter({ hasText: 'Lo-Fi' }).click();
  await expect(names).toHaveText(['▸ Distortion', '▸ Parametric EQ', '▸ Chorus / Flanger']);
  await page.getByTestId('undo-button').click();
  await expect(names).toHaveText(['▸ 3-Band EQ']);
  await page.getByTestId('redo-button').click();
  await expect(names).toHaveText(['▸ Distortion', '▸ Parametric EQ', '▸ Chorus / Flanger']);

  // Save the chain; it survives a reload.
  await rack.getByTestId('preset-menu-button').click();
  const popover = rack.getByTestId('preset-popover');
  await expect(popover).toContainText('None saved yet.');
  await popover.getByTestId('preset-name-input').fill('My Lo-Fi');
  await popover.getByTestId('save-preset-button').click();
  await expect(popover.getByTestId('user-preset')).toHaveText(/My Lo-Fi/);
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();
  await page.getByTestId('track-fx-button').click();
  await expect(names).toHaveCount(3);
  await rack.getByTestId('preset-menu-button').click();
  await expect(popover.getByTestId('user-preset')).toHaveText(/My Lo-Fi/);
  await popover.getByTestId('rename-preset-button').click();
  await popover.getByTestId('rename-preset-input').fill('Crunch');
  await popover.getByTestId('rename-preset-input').press('Enter');
  await expect(popover.getByTestId('user-preset')).toHaveText(/Crunch/);
  await popover.getByTestId('delete-preset-button').click();
  await expect(popover.getByTestId('user-preset')).toHaveCount(0);
  await rack.getByTestId('preset-menu-button').click();

  // A single-effect preset loads into a slot of its type.
  await rack.getByTestId('add-effect-button').click();
  await rack.getByTestId('add-effect-reverb').click();
  await names.nth(3).click();
  const slot = rack.getByTestId('effect-slot').nth(3);
  await slot.getByTestId('slot-preset-select').selectOption({ label: 'Big Room Reverb' });
  await expect(slot.locator('[data-param="decay"]').getByTestId('effect-param-value')).toHaveText(
    '4.50 s',
  );
});
