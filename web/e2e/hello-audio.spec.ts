import { test, expect } from '@playwright/test';
import { openEngineDrawer } from './helpers';

// M1 "hello audio" — docs/MILESTONES.md CI adjustment #4: asserts
// self.crossOriginIsolated, AudioContext.state === 'running', and a
// telemetry-derived non-silence check read out of the real (stub) WASM
// engine's §10.6 telemetry block via the seqlock reader (telemetry.ts) — not
// merely that the UI *reports* success, but that the engine is actually
// producing non-zero output after Play is pressed.
//
// Runs against the SharedArrayBuffer transport: this suite's preview server
// sets COOP/COEP (see app-shell.spec.ts), so `loadEngine()` always picks
// 'shared-array-buffer', exercising the real §10.5 command ring + §10.6
// telemetry seqlock end-to-end. The MessagePort fallback path is instead
// covered by message-port-transport.test.ts's Vitest unit tests — forcing a
// non-isolated browsing context inside this same Playwright suite would need
// a second, differently-headered preview server, which is out of scope for
// M1's smoke test.
//
// The M1 panel lives in a session's Engine drawer, so each test first
// creates a project and opens that drawer.
//
// See playwright.config.ts for why Chromium is launched with
// --autoplay-policy=no-user-gesture-required.

function firstNumber(text: string | null): number {
  const match = text?.match(/-?\d+(\.\d+)?/);
  if (!match) throw new Error(`no number found in "${text}"`);
  return Number(match[0]);
}

test('hello audio: engine starts, plays, and produces non-silent telemetry', async ({ page }) => {
  await openEngineDrawer(page);

  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);

  await page.getByTestId('start-audio-button').click();

  const engineStatus = page.getByTestId('engine-status');
  await expect(engineStatus).toHaveAttribute('data-engine-state', 'ready', { timeout: 15_000 });

  // AudioContext.state must actually reach 'running' — not just
  // 'suspended' — for the worklet to be processing at all (ADR-0001's whole
  // point; a suspended context never calls process()).
  await expect(page.getByTestId('audio-context-state')).toHaveText('running', { timeout: 10_000 });

  // This build always talks the SAB transport (COOP/COEP is set on preview —
  // see app-shell.spec.ts) — assert that explicitly rather than silently
  // accepting either transport, since an unnoticed fallback here would mean
  // cross-origin isolation broke without this suite catching it.
  await expect(page.getByTestId('transport-kind')).toHaveText('shared-array-buffer');

  await expect(page.getByTestId('telemetry-engine-ready')).toHaveText('true', { timeout: 10_000 });

  const blockCounterBefore = firstNumber(
    await page.getByTestId('telemetry-block-counter').textContent(),
  );

  await page.getByTestId('play-button').click();

  // The block counter must keep advancing after Play — proves process() is
  // actually being called by the real AudioWorklet render thread on a live
  // AudioContext, not just that the UI thinks it started.
  await expect
    .poll(
      async () => firstNumber(await page.getByTestId('telemetry-block-counter').textContent()),
      {
        timeout: 10_000,
      },
    )
    .toBeGreaterThan(blockCounterBefore);

  await expect(page.getByTestId('telemetry-playing')).toHaveText('true', { timeout: 10_000 });

  // Non-silence: the SAB telemetry block's RMS field (channel 0) must read
  // above zero once the test tone is actually playing — this is M1's "hello
  // audio" assertion, read straight out of shared memory via the §10.6
  // seqlock reader, not inferred from UI/engine-state alone.
  await expect
    .poll(async () => firstNumber(await page.getByTestId('telemetry-rms').textContent()), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);

  // Command-ring round trip (§10.5): the RMS check above is the reliable
  // proof of this (the engine cannot produce non-zero output unless the
  // SET_GAIN command Play sends was actually applied), so it isn't repeated
  // as a separate hard assertion here.
  //
  // `applied_command_count` (§10.6) is deliberately NOT asserted
  // `toBeGreaterThan(0)` here — a previous version of this test did that
  // and it was a bug (see docs/MILESTONES.md / M1 integration notes):
  // that field is per-block, resetting to 0 on the very next block with
  // nothing newly applied — a ~2.7ms-wide window at 128 frames/48kHz —
  // while this page's own telemetry readout is throttled to its rAF
  // polling cadence (~16.67ms, see engine-store.svelte.ts's `tick()`). A
  // read landing inside that window is rare by construction, so polling
  // for it as a persistent condition is either flaky or an outright
  // near-guaranteed timeout, not a meaningful gate. It's still worth
  // observing (not asserting) for diagnostics: log whatever this short,
  // best-effort sampling window happens to catch.
  const observedAppliedCounts = new Set<number>();
  for (let i = 0; i < 20; i++) {
    observedAppliedCounts.add(
      firstNumber(await page.getByTestId('telemetry-applied-command-count').textContent()),
    );
    await page.waitForTimeout(25);
  }
  console.log('applied_command_count values observed after Play (best-effort, not asserted):', [
    ...observedAppliedCounts,
  ]);

  await page.getByTestId('stop-button').click();
  await expect(page.getByTestId('telemetry-playing')).toHaveText('false', { timeout: 10_000 });
});

test('latency instrumentation reports a measured round-trip time', async ({ page }) => {
  await openEngineDrawer(page);

  await page.getByTestId('start-audio-button').click();
  await expect(page.getByTestId('engine-status')).toHaveAttribute('data-engine-state', 'ready', {
    timeout: 15_000,
  });
  await page.getByTestId('play-button').click();
  await expect(page.getByTestId('telemetry-playing')).toHaveText('true', { timeout: 10_000 });

  await page.getByTestId('measure-latency-button').click();

  const readout = page.getByTestId('latency-readout');
  await expect(readout).toBeVisible({ timeout: 10_000 });
  const latencyMs = firstNumber(await readout.textContent());
  // A real (non-negative, finite) measurement — the actual magnitude is a
  // per-browser/per-transport number to report manually (see the
  // instructions in AudioPanel.svelte's file-header comment), not something
  // to assert a bound on here.
  expect(latencyMs).toBeGreaterThanOrEqual(0);
});
