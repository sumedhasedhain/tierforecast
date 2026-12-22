import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderHtml } from '../src/report-html.ts';
import { renderText } from '../src/report-text.ts';
import { prefixOf } from '../src/forecast.ts';
import { csv, repeat, run, SCHEMA, tempDir, VERSION_SCHEMA, type Row } from './helpers.ts';

const JAN1 = '2026-01-01T00:00:00Z';
const KIB = 1024;
const deep = (greaterThan: number): object => ({
  Rules: [
    {
      Status: 'Enabled',
      Filter: { ObjectSizeGreaterThan: greaterThan },
      Transitions: [{ Days: 0, StorageClass: 'DEEP_ARCHIVE' }],
    },
  ],
});
const mixed: Row[] = [
  ...repeat(500, 20 * KIB, JAN1).map((r) => ({ ...r, key: `small/${r.key}` })),
  ...repeat(300, 150 * KIB, JAN1).map((r) => ({ ...r, key: `middle/${r.key}` })),
  ...repeat(200, 5000 * KIB, JAN1).map((r) => ({ ...r, key: `large/${r.key}` })),
];

test('the suggested size threshold saves what it says when applied', async () => {
  const dir = tempDir();
  const first = (await run(dir, csv(mixed), [deep(0)])).policies[0]!;
  const t = first.threshold!;
  assert.ok(t.objectSizeGreaterThan! >= 150 * KIB && t.objectSizeGreaterThan! < 5000 * KIB);
  const again = (await run(dir, csv(mixed), [deep(t.objectSizeGreaterThan!)])).policies[0]!;
  assert.ok(Math.abs(first.total - t.saves - again.total) < 1e-9);
  assert.equal(again.threshold, null);
});

test('when no size pays, the advice is to leave the transitions out', async () => {
  const r = await run(tempDir(), csv(mixed.slice(0, 500)), [deep(0)]);
  assert.equal(r.policies[0]!.threshold!.objectSizeGreaterThan, null);
  assert.match(renderText(r), /Costs \$0\.02 more.*[\s\S]*No size cut-off makes/);
});

test('prefixes that lose money come first, untouched ones show no difference', async () => {
  const r = await run(tempDir(), csv(mixed), [deep(100 * KIB)]);
  const by = r.policies[0]!.prefixes;
  assert.deepEqual(
    by.map((p) => p.prefix),
    ['middle/', 'small/', 'large/'],
  );
  assert.ok(by[0]!.delta > 0);
  assert.equal(by[1]!.delta, 0);
  assert.ok(by[2]!.delta < 0);
  assert.equal(prefixOf('a/b/c', 2), 'a/b/');
  assert.equal(prefixOf('a/b', 5), 'a/');
  assert.equal(prefixOf('file', 1), '(top level)');
});

test('moving data out of Standard changes the volume price of what stays, shown apart', async () => {
  const rows = [
    ...repeat(60, 2 ** 40, JAN1),
    ...repeat(60, 2 ** 40, JAN1).map((r) => ({ ...r, key: `stay/${r.key}` })),
  ];
  const r = await run(tempDir(), csv(rows), [
    {
      Rules: [
        {
          Status: 'Enabled',
          Filter: { Prefix: 'data/' },
          Transitions: [{ Days: 0, StorageClass: 'GLACIER' }],
        },
      ],
    },
  ]);
  const p = r.policies[0]!;
  assert.equal(p.prefixes.find((x) => x.prefix === 'stay/')!.delta, 0);
  // Standard: 50 TB at 0.023 either way; the 10 TB left above it costs 0.022 in both cases.
  // The baseline's average over 120 TB is lower than the policy's average over 60 TB.
  const baseAverage = (51200 * 0.023 + 71680 * 0.022) / 122880;
  const policyAverage = (51200 * 0.023 + 10240 * 0.022) / 61440;
  const overheadGB = (60 * 8) / KIB / KIB;
  const expected = 12 * 61440 * (policyAverage - baseAverage);
  assert.ok(Math.abs(p.volumeTierEffect - expected) < 12 * overheadGB, `${p.volumeTierEffect}`);
});

test('versioned buckets: expiry keeps paying until noncurrent versions are deleted', async () => {
  const v = (key: string, latest: boolean, size: number, date: string): string =>
    `"b","${key}","v","${latest}","false","${size}","${date}","STANDARD"\n`;
  const text = v('a', true, 1000, JAN1) + v('a', false, 500, '2025-06-01T00:00:00Z');
  const expire = { Status: 'Enabled', Filter: {}, Expiration: { Days: 10 } };
  const only = await run(tempDir(), text, [{ Rules: [expire] }], { schema: VERSION_SCHEMA });
  assert.equal(only.policies[0]!.objectsDeleted, 0);
  assert.equal(only.policies[0]!.delta, 0);
  const both = await run(
    tempDir(),
    text,
    [{ Rules: [{ ...expire, NoncurrentVersionExpiration: { NoncurrentDays: 20 } }] }],
    { schema: VERSION_SCHEMA },
  );
  // Old version: noncurrent since 1 Jan, gone 21 Jan. Current: marker 11 Jan, gone 31 Jan.
  const total = both.policies[0]!.total;
  const expected = ((500 * 20 + 1000 * 30) / 31 / 2 ** 30) * 0.023;
  assert.ok(Math.abs(total - expected) < 1e-15, `${total}`);
});

test('tag rules need tags or an explicit assumption', async () => {
  const p = {
    Rules: [
      {
        Status: 'Enabled',
        Filter: { Tag: { Key: 'temp', Value: '1' } },
        Expiration: { Days: 1 },
      },
    ],
  };
  const dir = tempDir();
  const rows = csv(repeat(3, 1000, JAN1));
  await assert.rejects(run(dir, rows, [p]), /does not report tags/);
  const deleted = async (tags: 'all' | 'none'): Promise<number> =>
    (await run(dir, rows, [p], { tags })).policies[0]!.objectsDeleted;
  assert.deepEqual([await deleted('all'), await deleted('none')], [3, 0]);
  const tagged = rows
    .trimEnd()
    .split('\n')
    .map((l, i) => `${l},"${i ? '' : 'temp=1'}"`)
    .join('\n');
  const r = await run(dir, tagged, [p], { schema: `${SCHEMA}, Tags` });
  assert.equal(r.policies[0]!.objectsDeleted, 1);
});

test('warnings: stale prices, current-only lists, tiered objects, unmodelled classes', async () => {
  const rows = [
    ...repeat(1, 1000, JAN1),
    { key: 'g', size: 1000, modified: JAN1, cls: 'GLACIER' },
    { key: 'x', size: 77, modified: JAN1, cls: 'SNOW' },
  ];
  const r = await run(
    tempDir(),
    csv(rows),
    [
      {
        Rules: [
          { Status: 'Enabled', Filter: {}, NoncurrentVersionExpiration: { NoncurrentDays: 1 } },
        ],
      },
    ],
    { now: Date.parse('2027-12-22') },
  );
  const text = r.warnings.join('\n');
  for (const w of [
    /365 days old/,
    /current versions only/,
    /already outside S3 Standard/,
    /77 bytes\) in SNOW/,
  ])
    assert.match(text, w);
  assert.equal(r.inventory.bytes, 2000);
  await assert.rejects(run(tempDir(), '', [deep(0)]), /no objects/);
});

test('reports escape bucket content and carry source and date of prices', async () => {
  const key = encodeURIComponent('<img src=x onerror=alert(1)>\u001b[31m\u202e/a');
  const r = await run(tempDir(), csv([{ key, size: 5000 * KIB, modified: JAN1 }]), [deep(0)]);
  const html = renderHtml(r);
  assert.ok(!html.includes('<img') && html.includes('&lt;img src=x'));
  assert.ok(!/<script/i.test(html));
  const text = renderText({
    ...r,
    policies: r.policies.map((p) => ({
      ...p,
      prefixes: p.prefixes.map((x) => ({ ...x, delta: 1 })),
    })),
  });
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u001b\u202e]/.test(html + text));
  for (const out of [html, text, JSON.stringify(r)]) {
    assert.match(out, /2026-12-22/);
    assert.match(out, /pricing\.us-east-1\.amazonaws\.com/);
  }
});

test('a one-day window and a policy without effect still give a report', async () => {
  const r = await run(tempDir(), csv(repeat(1, 0, JAN1)), [deep(5)], { days: 1 });
  assert.equal(r.policies[0]!.breakEvenDay, null);
  assert.deepEqual(
    (renderHtml(r) + renderText(r)).match(/.{60}(NaN|Infinity|undefined).{20}/g),
    null,
  );
  assert.match(renderText(r), /Changes nothing/);
});

test('differences too small to print are not called savings', async () => {
  const archive = (StorageClass: string): object => ({
    Rules: [{ Status: 'Enabled', Filter: {}, Transitions: [{ Days: 0, StorageClass }] }],
  });
  const r = await run(tempDir(), csv(repeat(1, 200 * KIB, JAN1)), [
    archive('GLACIER'),
    archive('STANDARD_IA'),
  ]);
  for (const out of [renderText(r), renderHtml(r)]) {
    assert.match(out, /Differs by less than \$0\.0001 over 365 days/);
    assert.doesNotMatch(out, /\$0\.0000(?!\d)/);
  }
});

test('the window must stay within calendar years 1970 to 9999', async () => {
  const text = csv(repeat(1, 5, JAN1));
  await assert.rejects(run(tempDir(), text, [deep(0)], { start: 2932896 }), /--start/);
  await assert.rejects(run(tempDir(), text, [deep(0)], { start: -1 }), /--start/);
  await assert.rejects(run(tempDir(), text, [deep(0)], { start: 1e9 }), /--start/);
});
