import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { buildReport } from './demo.ts';

let url = '';
test.beforeAll(() => {
  url = buildReport();
});

for (const [scheme, width] of [
  ['light', 1100],
  ['dark', 1100],
  ['light', 390],
] as const)
  test(`the report has no accessibility violations (${scheme}, ${width} px)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(url);
    for (const s of await page.locator('summary').all()) await s.click();
    await page.setViewportSize({ width, height: 900 });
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

for (const width of [320, 390, 600, 768, 901, 1100])
  test(`every table cell is visible at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url);
    for (const s of await page.locator('summary').all()) await s.click();
    const hidden = await page.evaluate(() => {
      const right = document.documentElement.clientWidth;
      const outside = [...document.querySelectorAll('td, tbody th, .bar')]
        .filter((e) => e.getBoundingClientRect().right > right + 0.5)
        .map((e) => e.outerHTML);
      const scrolling = [...document.querySelectorAll('.scroll')]
        .filter((e) => e.scrollWidth > e.clientWidth)
        .map((e) => e.getAttribute('aria-label'));
      return { outside, scrolling, page: document.documentElement.scrollWidth - right };
    });
    expect(hidden).toEqual({ outside: [], scrolling: [], page: 0 });
  });

test('stacked tables keep their structure and name every value', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const costs = page.getByRole('table', { name: 'Total and its parts, by policy' });
  await expect(costs.getByRole('row')).toHaveCount(4);
  await expect(costs.getByRole('columnheader')).toHaveCount(7);
  await expect(costs.getByRole('rowheader', { name: 'size-aware' })).toBeVisible();
  const label = await costs
    .locator('tbody td')
    .nth(3)
    .evaluate((e) => getComputedStyle(e, '::before').content);
  expect(label).toContain('Transition requests');
});
