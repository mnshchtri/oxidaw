import { test, expect } from '@playwright/test';

// Accounts against a real oxidaw-server (ADR-0017 §7). Skipped unless
// OXIDAW_E2E_API is set; see playwright.config.ts.
test.skip(!process.env.OXIDAW_E2E_API, 'needs oxidaw-server and Postgres (OXIDAW_E2E_API)');

const PASSWORD = 'correct horse battery';

function uniqueEmail(): string {
  return `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

test('create an account, stay signed in across a reload, sign out', async ({ page }) => {
  const email = uniqueEmail();
  await page.goto('/app/');
  await page.getByTestId('sign-in-button').click();
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByTestId('account-email-input').fill(email);
  await page.getByTestId('account-password-input').fill(PASSWORD);
  await page.getByTestId('account-submit').click();
  await expect(page.getByTestId('account-email')).toHaveText(email);

  // The access token was in memory; the refresh cookie brings it back.
  await page.reload();
  await expect(page.getByTestId('account-email')).toHaveText(email);

  await page.getByTestId('sign-out-button').click();
  await expect(page.getByTestId('sign-in-button')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('sign-in-button')).toBeVisible();
  await expect(page.getByTestId('account-email')).toHaveCount(0);
});

test('a wrong password is refused and says so', async ({ page, request }) => {
  const email = uniqueEmail();
  const created = await request.post('/api/v1/auth/register', {
    data: { email, password: PASSWORD },
  });
  expect(created.status()).toBe(201);

  await page.goto('/app/');
  await page.getByTestId('sign-in-button').click();
  await page.getByTestId('account-email-input').fill(email);
  await page.getByTestId('account-password-input').fill('not the password');
  await page.getByTestId('account-submit').click();
  await expect(page.getByTestId('account-error')).toHaveText('Wrong email or password.');

  await page.getByTestId('account-password-input').fill(PASSWORD);
  await page.getByTestId('account-submit').click();
  await expect(page.getByTestId('account-email')).toHaveText(email);
});

test('the served API is same-origin and cross-origin isolated', async ({ request }) => {
  const meta = await request.get('/api/v1/meta');
  expect(meta.ok()).toBe(true);
  expect(await meta.json()).toMatchObject({ accounts: true });
  expect(meta.headers()['cross-origin-resource-policy']).toBe('same-origin');
});
