import { test } from '@playwright/test';
import { buildReport } from './demo.ts';

const out = 'docs/screenshots';

test('screenshots', async ({ page }) => {
  const url = buildReport();
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(url);
  await page.screenshot({ path: `${out}/overview.png` });
  await page
    .locator('.policy')
    .first()
    .screenshot({ path: `${out}/policy.png` });
  await page
    .locator('.policy')
    .nth(1)
    .screenshot({ path: `${out}/size-aware-policy.png` });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page
    .locator('.policy')
    .nth(1)
    .screenshot({ path: `${out}/dark.png` });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${out}/mobile.png`, fullPage: true });
});
