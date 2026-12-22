import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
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

/** Everything a reader would have to scroll sideways for. */
const hiddenCells = (page: Page): Promise<object> =>
  page.evaluate(() => {
    const right = document.documentElement.clientWidth;
    const outside = [...document.querySelectorAll('td, tbody th, .bar')]
      .filter((e) => e.getBoundingClientRect().right > right + 0.5)
      .map((e) => e.outerHTML);
    const scrolling = [...document.querySelectorAll('.scroll')]
      .filter((e) => e.scrollWidth > e.clientWidth)
      .map((e) => e.getAttribute('aria-label'));
    return { outside, scrolling, page: document.documentElement.scrollWidth - right };
  });
const NOTHING = { outside: [], scrolling: [], page: 0 };

/** Fonts differ by system. Letter spacing widens the text even where neither font exists. */
async function openTables(page: Page, font: string): Promise<void> {
  await page.goto(url);
  for (const s of await page.locator('summary').all()) await s.click();
  if (font === 'default') return;
  const cell = page.getByRole('columnheader', { name: 'Transition requests' });
  const textWidth = (): Promise<number> =>
    cell.evaluate((e) => {
      const copy = document.createElement('span');
      copy.style.cssText = `position:absolute;white-space:nowrap;font:${getComputedStyle(e).font}`;
      copy.textContent = e.textContent;
      document.body.append(copy);
      const { width } = copy.getBoundingClientRect();
      copy.remove();
      return width;
    });
  const before = await textWidth();
  await page.addStyleTag({
    content:
      '*{font-family:Verdana,"DejaVu Sans",sans-serif!important;letter-spacing:.08em!important}',
  });
  expect(await textWidth()).toBeGreaterThan(before * 1.1);
}

for (const font of ['default', 'wide']) {
  for (const width of [320, 390, 600, 768, 901, 920, 960, 1100])
    test(`every table cell is visible at ${width} px (${font} font)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await openTables(page, font);
      expect(await hiddenCells(page)).toEqual(NOTHING);
    });

  test(`every table cell is visible around the breakpoint (${font} font)`, async ({ page }) => {
    await openTables(page, font);
    const isTable = async (width: number): Promise<boolean> => {
      await page.setViewportSize({ width, height: 844 });
      return page.evaluate(
        () => getComputedStyle(document.querySelector('table')!).display === 'table',
      );
    };
    let [stacked, side] = [320, 1100];
    expect([await isTable(stacked), await isTable(side)]).toEqual([false, true]);
    while (side - stacked > 1) {
      const middle = (side + stacked) >> 1;
      if (await isTable(middle)) side = middle;
      else stacked = middle;
    }
    test.info().annotations.push({ type: 'breakpoint', description: `${font}: ${side} px` });
    for (const width of [stacked, side, side + 1, side + 10, side + 40]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await hiddenCells(page), `${width} px`).toEqual(NOTHING);
    }
  });
}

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
