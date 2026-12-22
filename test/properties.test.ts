// A deliberately naive simulator that walks every object through every day, compared with the
// event-driven engine on random inventories and policies. It also checks byte conservation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertConserved, Calendar } from '../src/billing.ts';
import { MIN_DAYS, type StorageClass, type TargetClass } from '../src/model.ts';
import { csv, day, PRICES, run, tempDir, type Row } from './helpers.ts';

function lcg(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

const TARGETS: TargetClass[] = [
  'STANDARD_IA',
  'ONEZONE_IA',
  'GLACIER_IR',
  'GLACIER',
  'DEEP_ARCHIVE',
];
const DEPTH: Partial<Record<StorageClass, number>> = {
  STANDARD: 0,
  STANDARD_IA: 1,
  ONEZONE_IA: 2,
  GLACIER_IR: 3,
  GLACIER: 4,
  DEEP_ARCHIVE: 5,
};
const PADDED = ['STANDARD_IA', 'ONEZONE_IA', 'GLACIER_IR'];

interface SimpleRule {
  prefix: string;
  days: number;
  to: TargetClass | null;
}

function naive(rows: Row[], rules: SimpleRule[], start: number, days: number): number {
  const cal = new Calendar(start, days);
  const GB = 2 ** 30;
  let usd = 0;
  for (const r of rows) {
    let cls = r.cls as Exclude<StorageClass, 'INTELLIGENT_TIERING'>;
    let entered = Math.floor(Date.parse(r.modified) / 86400000) - start;
    const rate = (): number => PRICES.storagePerGBMonth[cls][0]!.price;
    const bytes = (): number =>
      PADDED.includes(cls)
        ? Math.max(r.size, 131072)
        : cls === 'GLACIER' || cls === 'DEEP_ARCHIVE'
          ? r.size + 32768
          : r.size;
    const depart = (d: number): void => {
      for (let k = d; k < entered + MIN_DAYS[cls]; k++)
        usd += (bytes() / GB) * rate() * cal.between(k, k + 1);
    };
    for (let d = 0; d < days; d++) {
      const midnight = (start + d) * 86400000;
      const ready = rules.filter(
        (x) => r.key.startsWith(x.prefix) && Date.parse(r.modified) + x.days * 86400000 <= midnight,
      );
      if (ready.some((x) => x.to === null)) {
        depart(d);
        break;
      }
      const legal = ready
        .map((x) => x.to!)
        .filter(
          (t) =>
            r.size >= 131072 &&
            DEPTH[t]! > DEPTH[cls]! &&
            !(cls === 'ONEZONE_IA' && t === 'GLACIER_IR'),
        )
        .sort((a, b) => DEPTH[b]! - DEPTH[a]!);
      if (legal.length) {
        depart(d);
        cls = legal[0] as typeof cls;
        entered = d;
        usd += PRICES.transitionPer1000[cls as TargetClass] / 1000;
      }
      const month = cal.between(d, d + 1);
      usd += (bytes() / GB) * rate() * month;
      if (cls === 'GLACIER' || cls === 'DEEP_ARCHIVE') usd += (8192 / GB) * 0.023 * month;
    }
  }
  return usd;
}

test('matches a naive day-by-day simulator on 60 random cases', async () => {
  const dir = tempDir();
  const start = day('2026-01-01');
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = lcg(seed);
    const rows: Row[] = Array.from({ length: 25 }, (_, i) => ({
      key: `${['a', 'b', 'c'][rnd(3)]}/${i}`,
      size: rnd(3) ? 1 + rnd(400_000) : rnd(2_000_000_000),
      modified: new Date((start - rnd(500)) * 86400000 + rnd(86400000) - 86400000).toISOString(),
      cls: rnd(4) ? 'STANDARD' : TARGETS[rnd(5)]!,
    }));
    const rules: SimpleRule[] = Array.from({ length: 1 + rnd(4) }, () => ({
      prefix: ['', 'a/', 'b/'][rnd(3)]!,
      days: 1 + rnd(400),
      to: rnd(4) ? TARGETS[rnd(5)]! : null,
    }));
    const days = 30 + rnd(500);
    const report = await run(
      dir,
      csv(rows),
      [
        {
          Rules: rules.map((x, i) => ({
            ID: `r${i}`,
            Status: 'Enabled',
            Filter: { Prefix: x.prefix },
            ...(x.to
              ? { Transitions: [{ Days: x.days, StorageClass: x.to }] }
              : { Expiration: { Days: x.days } }),
          })),
        },
      ],
      { days },
    );
    const p = report.policies[0]!;
    const expected = naive(rows, rules, start, days);
    assert.ok(Math.abs(p.total - expected) < 1e-9, `seed ${seed}: ${p.total} vs ${expected}`);
    const total = rows.reduce((a, r) => a + r.size, 0);
    for (const s of p.bytesByClass)
      assert.equal(
        Object.values(s.bytes).reduce((a, b) => a + b, 0),
        total,
        `seed ${seed}`,
      );
    const parts = Object.values(p.breakdown).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(parts - p.total) < 1e-9);
    const byPrefix = p.prefixes.reduce((a, x) => a + x.delta, p.volumeTierEffect);
    assert.ok(Math.abs(byPrefix - p.delta) < 1e-9);
    assert.ok(Math.abs(p.volumeTierEffect) < 1e-9, 'no volume effect below the first price step');
  }
});

test('the conservation check rejects a lost byte', () => {
  assertConserved(
    [
      [5, 3],
      [0, 2],
    ],
    5,
  );
  assert.throws(
    () =>
      assertConserved(
        [
          [5, 3],
          [0, 1],
        ],
        5,
      ),
    /4 bytes on day 1, expected 5/,
  );
  assert.throws(() => assertConserved([[6], [-1]], 5), /Internal error/);
});
