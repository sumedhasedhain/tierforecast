// A deliberately naive simulator that walks every object through every day, compared with the
// event-driven engine on random inventories and policies. It also checks byte conservation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertConserved } from '../src/billing.ts';
import type { StorageClass, TargetClass } from '../src/model.ts';
import { csv, day, run, tempDir, type Row } from './helpers.ts';

// Typed in from the AWS pages in docs/s3-billing-rules.md, not taken from src or prices/.
type Tiered = Exclude<StorageClass, 'INTELLIGENT_TIERING' | 'REDUCED_REDUNDANCY'>;
const AWS: Record<Tiered, { perGB: number; perRequest: number; minimumDays: number }> = {
  STANDARD: { perGB: 0.023, perRequest: 0, minimumDays: 0 },
  STANDARD_IA: { perGB: 0.0125, perRequest: 0.00001, minimumDays: 30 },
  ONEZONE_IA: { perGB: 0.01, perRequest: 0.00001, minimumDays: 30 },
  GLACIER_IR: { perGB: 0.004, perRequest: 0.00002, minimumDays: 90 },
  GLACIER: { perGB: 0.0036, perRequest: 0.00003, minimumDays: 90 },
  DEEP_ARCHIVE: { perGB: 0.00099, perRequest: 0.00005, minimumDays: 180 },
};
/** One day as a fraction of its calendar month. */
function oneDay(epochDay: number): number {
  const month = new Date(epochDay * 86400000).toISOString().slice(0, 7);
  let length = 31;
  while (
    Number.isNaN(Date.parse(`${month}-${length}`)) ||
    !new Date(`${month}-${length}`).toISOString().startsWith(month)
  )
    length--;
  return 1 / length;
}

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
  const GB = 2 ** 30;
  let usd = 0;
  for (const r of rows) {
    let cls = r.cls as Tiered;
    let entered = Math.floor(Date.parse(r.modified) / 86400000) - start;
    const rate = (): number => AWS[cls].perGB;
    const bytes = (): number =>
      PADDED.includes(cls)
        ? Math.max(r.size, 131072)
        : cls === 'GLACIER' || cls === 'DEEP_ARCHIVE'
          ? r.size + 32768
          : r.size;
    const depart = (d: number): void => {
      for (let k = d; k < entered + AWS[cls].minimumDays; k++)
        usd += (bytes() / GB) * rate() * oneDay(start + k);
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
        usd += AWS[cls].perRequest;
      }
      const month = oneDay(start + d);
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
