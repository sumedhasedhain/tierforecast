import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePolicy } from '../src/policy.ts';
import { priceAgeWarning, tieredCost, validatePrices } from '../src/prices.ts';
import { PRICES } from './helpers.ts';

const base = { ID: 'r', Status: 'Enabled', Filter: {}, Expiration: { Days: 1 } };
const parse = (...rules: object[]): unknown => parsePolicy({ Rules: rules }, 'p');

test('reads the AWS CLI skeleton, bare or wrapped', () => {
  const config = {
    Rules: [
      {
        ID: 'all',
        Status: 'Enabled',
        Filter: { And: { Prefix: 'a/', Tags: [{ Key: 'k', Value: 'v' }], ObjectSizeLessThan: 9 } },
        Transitions: [{ Days: 0, StorageClass: 'GLACIER' }],
        NoncurrentVersionTransitions: [{ NoncurrentDays: 1, StorageClass: 'STANDARD_IA' }],
        NoncurrentVersionExpiration: { NoncurrentDays: 40, NewerNoncurrentVersions: 3 },
        Expiration: { Date: '2027-01-01T00:00:00+00:00' },
      },
      { ID: 'off', Status: 'Disabled', Prefix: '', Expiration: { Days: 3 } },
      {
        Status: 'Enabled',
        Prefix: 'mpu/',
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
      },
    ],
  };
  const p = parsePolicy(config, 'p');
  assert.equal(p.rules.length, 2);
  assert.equal(p.rules[0]!.expiration!.date, Date.parse('2027-01-01') / 86400000);
  assert.equal(p.rules[0]!.noncurrentExpiration!.newer, 3);
  assert.equal(p.notes.length, 2);
  const wrapped = parsePolicy(
    {
      LifecycleConfiguration: config,
      TransitionDefaultMinimumObjectSize: 'varies_by_storage_class',
    },
    'p',
  );
  assert.equal(wrapped.smallObjects, 'varies_by_storage_class');
});

test('configurations S3 would reject are rejected with a reason', () => {
  const bad: [object, RegExp][] = [
    [{ ...base, Status: 'on' }, /Status must be/],
    [{ ...base, Prefix: 'x' }, /exactly one of Filter/],
    [{ ...base, Filter: { Prefix: 'a', ObjectSizeLessThan: 3 } }, /inside "And"/],
    [{ ...base, Filter: { Size: 3 } }, /unknown field "Size"/],
    [{ ...base, Expiration: { Days: 0 } }, /from 1 to/],
    [{ ...base, Expiration: { Days: 1, Date: '2027-01-01' } }, /exactly one of Days or Date/],
    [{ ...base, Expiration: { Date: '2027-01-01T10:00:00Z' } }, /midnight UTC/],
    [{ ...base, Transitions: [{ Days: 1, StorageClass: 'STANDARD' }] }, /StorageClass must be/],
    [{ ID: 'r', Status: 'Enabled', Filter: {} }, /has no action/],
    [
      { ...base, Filter: { And: { ObjectSizeGreaterThan: 5, ObjectSizeLessThan: 5 } } },
      /must be less than/,
    ],
    [
      {
        ID: 'r',
        Status: 'Enabled',
        Prefix: '',
        NoncurrentVersionExpiration: { NoncurrentDays: 1, NewerNoncurrentVersions: 2 },
      },
      /requires a Filter/,
    ],
    [
      {
        ...base,
        Transitions: [
          { Days: 4, StorageClass: 'GLACIER_IR' },
          { Days: 20, StorageClass: 'DEEP_ARCHIVE' },
        ],
      },
      /use day 94 or later/,
    ],
  ];
  for (const [r, message] of bad) assert.throws(() => parse(r), message);
  assert.throws(() => parse(base, base), /appears twice/);
  assert.throws(() => parsePolicy({ Rule: [] }, 'p'), /unknown field "Rule"/);
  assert.throws(() => parsePolicy(null, 'p'), /must be an object/);
  assert.throws(() => parsePolicy({ Rules: Array(1001).fill(base) }, 'p'), /1,000/);
});

test('prices older than 90 days raise a warning', () => {
  const at = (iso: string): string | null => priceAgeWarning(PRICES, Date.parse(iso));
  assert.equal(PRICES.asOf, '2026-12-22');
  assert.equal(at('2027-03-22T00:00:00Z'), null);
  assert.match(at('2027-03-23T00:00:00Z')!, /91 days old/);
  assert.match(at('2026-01-01T00:00:00Z')!, /in the future/);
});

test('price tables are checked before use', () => {
  const change = (edit: (p: typeof PRICES) => void): (() => unknown) => {
    const copy = structuredClone(PRICES);
    edit(copy);
    return () => validatePrices(copy, 'x.json');
  };
  assert.doesNotThrow(change(() => undefined));
  assert.throws(
    change((p) => (p.storagePerGBMonth.GLACIER[0]!.price = -1)),
    /zero or more/,
  );
  assert.throws(
    change((p) => (p.storagePerGBMonth.STANDARD[1]!.upToGB = 5)),
    /increasing/,
  );
  assert.throws(
    change((p) => p.storagePerGBMonth.STANDARD.pop()),
    /last tier/,
  );
  assert.throws(
    change((p) => (p.asOf = '2026-02-30')),
    /calendar date/,
  );
  assert.throws(
    change((p) => (p.sources = [])),
    /at least one source/,
  );
  assert.throws(
    change((p) => (p.currency = '<b>')),
    /code like USD/,
  );
  // 51,200 x 0.023 + 460,800 x 0.022 + 88,000 x 0.021
  assert.equal(tieredCost(PRICES.storagePerGBMonth.STANDARD, 600_000).toFixed(2), '13163.20');
});

test('the included prices are the AWS list prices read on 2026-12-22', () => {
  // Typed in from the AWS Price List files named in prices/us-east-1.json.
  const standard = [0.023, 0.022, 0.021];
  const expected = {
    STANDARD: standard,
    REDUCED_REDUNDANCY: [0.024, 0.0236, 0.0232, 0.0228, 0.0224, 0.022],
    STANDARD_IA: [0.0125],
    ONEZONE_IA: [0.01],
    INT_FREQUENT: standard,
    INT_INFREQUENT: [0.0125],
    INT_ARCHIVE_INSTANT: [0.004],
    INT_ARCHIVE: [0.0036],
    INT_DEEP_ARCHIVE: [0.00099],
    GLACIER_IR: [0.004],
    GLACIER: [0.0036],
    DEEP_ARCHIVE: [0.00099],
  };
  const prices = Object.entries(PRICES.storagePerGBMonth);
  assert.deepEqual(
    Object.fromEntries(prices.map(([m, t]) => [m, t.map((x) => x.price)])),
    expected,
  );
  const steps = (m: 'STANDARD' | 'INT_FREQUENT' | 'REDUCED_REDUNDANCY'): (number | null)[] =>
    PRICES.storagePerGBMonth[m].map((t) => t.upToGB);
  assert.deepEqual(steps('STANDARD'), [51200, 512000, null]);
  assert.deepEqual(steps('INT_FREQUENT'), [51200, 512000, null]);
  assert.deepEqual(steps('REDUCED_REDUNDANCY'), [1024, 51200, 512000, 1024000, 5120000, null]);
  assert.deepEqual(PRICES.transitionPer1000, {
    STANDARD_IA: 0.01,
    ONEZONE_IA: 0.01,
    INTELLIGENT_TIERING: 0.01,
    GLACIER_IR: 0.02,
    GLACIER: 0.03,
    DEEP_ARCHIVE: 0.05,
  });
  assert.equal(PRICES.monitoringPer1000ObjectMonths, 0.0025);
});
