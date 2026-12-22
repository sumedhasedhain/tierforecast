// Expected values come from docs/worked-examples.md, computed without this code.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Calendar } from '../src/billing.ts';
import { csv, day, repeat, run, SCHEMA, tempDir } from './helpers.ts';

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

const tierRows = (tier: string, reference?: string): string =>
  Array.from(
    { length: 1000 },
    (_, i) =>
      `"b","a/${i}","${2 ** 30}","2024-01-01T00:00:00.000Z","INTELLIGENT_TIERING","${tier}"${reference === undefined ? '' : `,"${reference}"`}`,
  ).join('\n');
const TIER_SCHEMA = `${SCHEMA}, IntelligentTieringAccessTier`;
const REF_SCHEMA = `${TIER_SCHEMA}, IntelligentTieringReferenceDate`;
const move = (StorageClass: string): object => rules({ Transitions: [{ Days: 30, StorageClass }] });

test('H: objects already in Intelligent-Tiering start in the tier the inventory reports', async () => {
  const expected = {
    FREQUENT: { baseline: 47.668790322581, oneZone: 1000 },
    INFREQUENT: { baseline: 29.281693548387, oneZone: 1000 },
    ARCHIVE_INSTANT_ACCESS: { baseline: 12.0075, oneZone: 0 },
  };
  for (const [tier, want] of Object.entries(expected)) {
    const r = await run(tempDir(), tierRows(tier), [move('ONEZONE_IA'), move('GLACIER_IR')], {
      days: 90,
      schema: TIER_SCHEMA,
    });
    assert.ok(Math.abs(r.baseline.total - want.baseline) < 1e-8, `${tier}: ${r.baseline.total}`);
    assert.equal(r.policies[0]!.objectsTransitioned, want.oneZone, tier);
    // In the last tier the position does not matter, so there is nothing to warn about.
    const unsure = tier !== 'ARCHIVE_INSTANT_ACCESS';
    assert.equal(/1000 .*IntelligentTieringReferenceDate/.test(r.warnings.join()), unsure);
    assert.equal(/just entered/.test(r.assumptions.join()), unsure);
  }
});

test('H: a reference date sets the position in the tier, but never contradicts the tier', async () => {
  const baseline = async (tier: string, reference: string, opt = {}): Promise<number> =>
    (
      await run(tempDir(), tierRows(tier, reference), [move('GLACIER')], {
        days: 90,
        schema: REF_SCHEMA,
        ...opt,
      })
    ).baseline.total;
  const same = async (a: Promise<number>, b: number): Promise<void> => {
    const got = await a;
    assert.ok(Math.abs(got - b) < 1e-8, `${got} is not ${b}`);
  };
  await same(baseline('FREQUENT', JAN1), 47.668790322581);
  // Twenty idle days already passed: ten more at the Frequent rate, then sixty, then twenty.
  const day20 =
    1000 * (0.023 * (10 / 31) + 0.0125 * (21 / 31 + 1 + 11 / 31) + 0.004 * (20 / 31)) + 0.0075;
  await same(baseline('FREQUENT', '2025-12-12T00:00:00Z'), day20);
  // SELECT renews the reference date without moving the object back up: the tier wins.
  await same(baseline('ARCHIVE_INSTANT_ACCESS', '2025-12-31T00:00:00Z'), 12.0075);
  // The same for Infrequent: one more day there, then Archive Instant Access.
  const lateInfrequent = 1000 * (0.0125 / 31 + 0.004 * (30 / 31 + 2)) + 0.0075;
  await same(baseline('INFREQUENT', '2025-01-01T00:00:00Z'), lateInfrequent);
  // Idle for a year yet still reported Frequent: it leaves that tier at the next step.
  const late = 1000 * (0.023 / 31 + 0.0125 * (30 / 31 + 1 + 2 / 31) + 0.004 * (29 / 31)) + 0.0075;
  await same(baseline('FREQUENT', '2025-01-01T00:00:00Z'), late);
});

test('H: without tier or reference date the report says which fields to add', async () => {
  const r = await run(tempDir(), csv(repeat(2, 2 ** 30, JAN1, 'INTELLIGENT_TIERING')), [
    move('GLACIER'),
  ]);
  assert.match(
    r.warnings.join(),
    /2 .*IntelligentTieringAccessTier.*IntelligentTieringReferenceDate/,
  );
});

test('I: every minimum duration, by the charge for leaving ten days in', async () => {
  const owed = {
    STANDARD_IA: 0.008064516129,
    ONEZONE_IA: 0.006451612903,
    GLACIER_IR: 0.010709677419,
    GLACIER: 0.009639003827,
    DEEP_ARCHIVE: 0.005587815683,
  };
  for (const [StorageClass, usd] of Object.entries(owed)) {
    const r = await run(tempDir(), csv(repeat(1, 2 ** 30, JAN1)), [
      rules({ Transitions: [{ Days: 0, StorageClass }] }, { Expiration: { Days: 10 } }),
    ]);
    near(r.policies[0]!.breakdown.minimumDuration, usd);
  }
});

test('J: the archive access tiers carry 40 KB of overhead and are monitored', async () => {
  const cost = async (tier: string): Promise<number> => {
    const row = tierRows(tier).split('\n')[0]!;
    return (await run(tempDir(), row, [move('DEEP_ARCHIVE')], { days: 31, schema: TIER_SCHEMA }))
      .baseline.total;
  };
  near(await cost('ARCHIVE'), 0.003602785339);
  near(await cost('DEEP_ARCHIVE'), 0.000992705688);
});
