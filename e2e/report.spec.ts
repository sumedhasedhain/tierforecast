import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { buildReport } from './demo.ts';

let url = '';
test.beforeAll(() => {
  url = buildReport();
});

for (const scheme of ['light', 'dark'] as const)
  test(`the report has no accessibility violations (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(url);
    for (const s of await page.locator('summary').all()) await s.click();
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
  });

test('shows verdicts, both charts and the losing prefixes, with no outside request', async ({
  page,
}) => {
  const requests: string[] = [];
  const problems: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => problems.push(m.text()));
  await page.goto(url);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Lifecycle forecast for synthetic-example-bucket',
  );
  await expect(page.locator('.verdict')).toHaveText([/^Saves \$/, /^Saves \$/]);
  await expect(page.getByRole('img', { name: /^Cumulative cost difference/ })).toBeVisible();
  await expect(page.getByRole('img', { name: /^Share of today's bytes/ })).toHaveCount(2);
  await expect(page.getByRole('heading', { name: '2 of 5 prefixes lose money' })).toBeVisible();
  await expect(page.getByText('ObjectSizeGreaterThan')).toBeVisible();
  expect(requests).toEqual([url]);
  expect(problems).toEqual([]);
});

test('chart tables open from the keyboard', async ({ page }) => {
  await page.goto(url);
  const summary = page.locator('summary').first();
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('table', { name: 'Cumulative difference by date' })).toBeVisible();
});

test('fits a 390 px screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});
