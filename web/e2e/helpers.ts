import { expect, type Page } from '@playwright/test';

/** From the hub, creates a project with default settings and waits for its empty session. */
export async function createProject(page: Page, name = 'E2E project'): Promise<void> {
  await page.goto('/app/');
  await page.getByTestId('new-project-button').click();
  await page.getByTestId('project-name-input').fill(name);
  await page.getByTestId('create-project-button').click();
  await expect(page).toHaveURL(/#\/project\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('empty-session')).toBeVisible();
}

/** Creates a project and opens the session's Engine diagnostics drawer (the M1 panel). */
export async function openEngineDrawer(page: Page): Promise<void> {
  await createProject(page, 'Engine diagnostics');
  await page.getByTestId('engine-drawer-toggle').click();
  await expect(page.getByTestId('audio-panel')).toBeVisible();
}
