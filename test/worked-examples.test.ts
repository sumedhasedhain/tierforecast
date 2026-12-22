// Expected values come from docs/worked-examples.md, computed without this code.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Calendar } from '../src/billing.ts';
import { csv, day, repeat, run, tempDir } from './helpers.ts';

const JAN1 = '2026-01-01T00:00:00.000Z';
const near = (actual: number, expected: number): void =>
  assert.ok(Math.abs(actual - expected) < 1e-11, `${actual} is not ${expected}`);
const rules = (...r: object[]): object => ({
  Rules: r.map((x) => ({ Status: 'Enabled', Filter: {}, ...x })),
});

test('A: GB-months follow the S3 FAQ versioning example (6.581)', () => {
  const cal = new Calendar(day('2026-01-01'), 31);
  near(4 * cal.between(0, 31) + 5 * cal.between(15, 31), 6.58064516129);
});

test('B: Glacier Flexible Retrieval on day 30 with 40 KB of overhead per object', async () => {
  const r = await run(tempDir(), csv(repeat(1000, 2 ** 20, JAN1)), [
    rules({ Transitions: [{ Days: 30, StorageClass: 'GLACIER' }] }),
  ]);
  const p = r.policies[0]!;
  near(r.baseline.total, 0.26953125);
  near(p.breakdown.storage, 0.063669610793);
  near(p.breakdown.transitions, 0.03);
  assert.equal(p.breakdown.minimumDuration, 0);
  near(p.delta, 0.093669610793 - 0.26953125);
});

test('C: small objects in Standard-IA are billed as 128 KB for at least 30 days', async () => {
  const r = await run(tempDir(), csv(repeat(10, 64 * 1024, JAN1)), [
    rules({
      Filter: { ObjectSizeGreaterThan: 1 },
      Transitions: [{ Days: 0, StorageClass: 'STANDARD_IA' }],
      Expiration: { Days: 10 },
    }),
  ]);
  const p = r.policies[0]!;
  near(p.breakdown.storage, 0.00000492219);
  near(p.breakdown.minimumDuration, 0.00000984438);
  near(p.breakdown.transitions, 0.0001);
  assert.equal(p.objectsLeftEarly, 10);
});

test('D: break-even day of 128 KB objects in Deep Archive is 613', async () => {
  const deep = rules({ Transitions: [{ Days: 0, StorageClass: 'DEEP_ARCHIVE' }] });
  const text = csv(repeat(1000, 128 * 1024, JAN1));
  const long = (await run(tempDir(), text, [deep], { days: 800 })).policies[0]!;
  assert.equal(long.breakEvenDay, 613);
  assert.equal(long.breakEvenDate, '2027-09-05');
  assert.equal(long.objectsTransitioned, 1000);
  assert.equal(long.peakOverspend.day, 1);
  near(long.peakOverspend.amount, 0.04991996519);
  const year = (await run(tempDir(), text, [deep])).policies[0]!;
  assert.equal(year.breakEvenDay, null);
  near(year.delta, 0.020227050781);
});

test('E: Intelligent-Tiering steps down after 30 and 90 idle days', async () => {
  const r = await run(tempDir(), csv(repeat(1, 2 ** 30, JAN1)), [
    rules({ Transitions: [{ Days: 0, StorageClass: 'INTELLIGENT_TIERING' }] }),
  ]);
  const p = r.policies[0]!;
  near(p.breakdown.storage, 0.083661290323);
  near(p.breakdown.monitoring, 0.00003);
  near(p.breakdown.transitions, 0.00001);
});

test('F: volume price steps apply per month', async () => {
  const r = await run(
    tempDir(),
    csv(repeat(60, 2 ** 40, JAN1)),
    [rules({ Transitions: [{ Days: 900, StorageClass: 'GLACIER' }] })],
    { days: 31 },
  );
  assert.ok(Math.abs(r.baseline.total - 1402.88) < 1e-8);
  assert.equal(r.policies[0]!.breakEvenDay, null);
});

test('G: leaving Glacier Instant Retrieval after 40 days owes the other 50', async () => {
  const r = await run(tempDir(), csv(repeat(1, 2 ** 30, JAN1)), [
    rules(
      { Transitions: [{ Days: 0, StorageClass: 'GLACIER_IR' }] },
      { Transitions: [{ Days: 40, StorageClass: 'DEEP_ARCHIVE' }] },
    ),
  ]);
  const p = r.policies[0]!;
  near(p.breakdown.storage, 0.015859696459);
  near(p.breakdown.minimumDuration, 0.006714285714);
  near(p.breakdown.transitions, 0.00007);
});
