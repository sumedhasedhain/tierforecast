import assert from 'node:assert/strict';
import { test } from 'node:test';
import { simulateKey, type Window } from '../src/lifecycle.ts';
import { DAY_MS, type S3Object } from '../src/model.ts';
import type { Policy } from '../src/policy.ts';
import { day, object, policy, rule } from './helpers.ts';

const window = (start: string, extra: Partial<Window> = {}): Window => ({
  start: day(start),
  days: 1000,
  versioned: false,
  tags: undefined,
  ...extra,
});
/** Events as "date kind[ class]" strings. */
function events(objs: S3Object[], p: Policy, w: Window): string[][] {
  return simulateKey(objs, p, w).map((list) =>
    list.map((e) => {
      const date = new Date((w.start + e.day) * DAY_MS).toISOString().slice(0, 10);
      return `${date} ${e.kind === 'transition' ? e.to : e.kind}`;
    }),
  );
}
const one = (o: S3Object, p: Policy, w: Window): string[] => events([o], p, w)[0]!;
const to = (Days: number, StorageClass: string): object => ({
  Transitions: [{ Days, StorageClass }],
});
const at = (iso: string): number => Date.parse(iso);

test('AWS example: 15 Jan 10:30 plus 3 days acts on 19 Jan', () => {
  const o = object({ modified: at('2014-01-15T10:30:00Z') });
  assert.deepEqual(one(o, policy(rule('r', {}, to(3, 'GLACIER'))), window('2014-01-15')), [
    '2014-01-19 GLACIER',
  ]);
});

test('AWS example: noncurrent on 2 Jan 11:30 with 5 days is deleted on 8 Jan', () => {
  const p = policy(rule('r', {}, { NoncurrentVersionExpiration: { NoncurrentDays: 5 } }));
  const versions = [
    object({ modified: at('2014-01-02T11:30:00Z'), isDeleteMarker: true, size: 0 }),
    object({ modified: at('2014-01-01T10:30:00Z'), isLatest: false }),
  ];
  assert.deepEqual(events(versions, p, window('2014-01-02', { versioned: true })), [
    [],
    ['2014-01-08 delete'],
  ]);
});

test('AWS conflict examples 1 to 4', () => {
  const w = window('2026-01-01');
  const logs = { Prefix: 'logs/' };
  const expire = (Days: number): object => ({ Expiration: { Days } });
  assert.deepEqual(
    one(object(), policy(rule('1', {}, expire(365)), rule('2', logs, to(30, 'STANDARD_IA'))), w),
    ['2026-01-31 STANDARD_IA', '2027-01-01 delete'],
  );
  assert.deepEqual(
    one(object(), policy(rule('1', logs, expire(365)), rule('2', logs, to(365, 'STANDARD_IA'))), w),
    ['2027-01-01 delete'],
  );
  assert.deepEqual(
    one(
      object(),
      policy(rule('1', {}, to(10, 'STANDARD_IA')), rule('2', logs, to(365, 'STANDARD_IA'))),
      w,
    ),
    ['2026-01-11 STANDARD_IA'],
  );
  const tag = (n: number): object => ({ Tag: { Key: `tag${n}`, Value: `value${n}` } });
  assert.deepEqual(
    one(
      object({ tags: { tag1: 'value1', tag2: 'value2' } }),
      policy(rule('1', tag(1), to(365, 'GLACIER')), rule('2', tag(2), expire(14))),
      w,
    ),
    ['2026-01-15 delete'],
  );
});

test('an old object takes only the cheapest eligible transition on the first day', () => {
  const p = policy(
    rule(
      'r',
      {},
      {
        Transitions: [
          { Days: 30, StorageClass: 'STANDARD_IA' },
          { Days: 90, StorageClass: 'GLACIER' },
        ],
      },
    ),
  );
  const old = object({ modified: at('2024-01-01T00:00:00Z') });
  assert.deepEqual(one(old, p, window('2026-01-01')), ['2026-01-01 GLACIER']);
});

test('Intelligent-Tiering beats IA and Glacier Instant, and the loser does not run later', () => {
  const p = policy(
    rule('a', {}, to(10, 'GLACIER_IR')),
    rule('b', {}, to(10, 'INTELLIGENT_TIERING')),
  );
  assert.deepEqual(one(object(), p, window('2026-01-01')), ['2026-01-11 INTELLIGENT_TIERING']);
  const deep = policy(
    rule('a', {}, to(10, 'DEEP_ARCHIVE')),
    rule('b', {}, to(10, 'INTELLIGENT_TIERING')),
  );
  assert.deepEqual(one(object(), deep, window('2026-01-01')), ['2026-01-11 DEEP_ARCHIVE']);
});

test('the waterfall never moves objects back up', () => {
  const p = policy(rule('a', {}, to(10, 'STANDARD_IA')));
  for (const cls of ['GLACIER', 'DEEP_ARCHIVE', 'GLACIER_IR', 'ONEZONE_IA'] as const)
    assert.deepEqual(one(object({ cls }), p, window('2026-01-01')), []);
});

test('objects under 128 KB stay put unless a size filter or the older default says otherwise', () => {
  const small = object({ size: 128 * 1024 - 1 });
  const w = window('2026-01-01');
  const both = [rule('a', {}, to(1, 'GLACIER_IR')), rule('b', {}, to(5, 'GLACIER'))];
  assert.deepEqual(one(small, policy(...both), w), []);
  assert.deepEqual(one(object({ size: 128 * 1024 }), policy(...both), w).length, 2);
  const older = { ...policy(...both), smallObjects: 'varies_by_storage_class' as const };
  assert.deepEqual(one(small, older, w), ['2026-01-06 GLACIER']);
  const filter = { ObjectSizeGreaterThan: 1 };
  assert.deepEqual(one(small, policy(rule('a', filter, to(1, 'GLACIER_IR'))), w), [
    '2026-01-02 GLACIER_IR',
  ]);
});

test('size filters exclude their own bounds', () => {
  const p = policy(
    rule(
      'a',
      { And: { ObjectSizeGreaterThan: 500, ObjectSizeLessThan: 64000 } },
      {
        Expiration: { Days: 1 },
      },
    ),
  );
  const hit = (size: number): number => one(object({ size }), p, window('2026-01-01')).length;
  assert.deepEqual([500, 501, 63999, 64000].map(hit), [0, 1, 1, 0]);
});

test('in a versioned bucket a transition comes first, the delete marker a day later', () => {
  const p = policy(
    rule(
      'a',
      {},
      {
        ...to(10, 'GLACIER'),
        Expiration: { Days: 10 },
        NoncurrentVersionExpiration: { NoncurrentDays: 7 },
      },
    ),
  );
  assert.deepEqual(one(object(), p, window('2026-01-01', { versioned: true })), [
    '2026-01-11 GLACIER',
    '2026-01-12 marker',
    '2026-01-19 delete',
  ]);
  assert.deepEqual(one(object(), p, window('2026-01-01')), ['2026-01-11 delete']);
});

test('NewerNoncurrentVersions keeps that many, and an expiring current version counts', () => {
  const p = policy(
    rule(
      'a',
      {},
      {
        Expiration: { Days: 100 },
        NoncurrentVersionExpiration: { NoncurrentDays: 1, NewerNoncurrentVersions: 1 },
      },
    ),
  );
  const v = (iso: string, isLatest = false): S3Object => object({ modified: at(iso), isLatest });
  const versions = [
    v('2026-01-01T00:00:00Z', true),
    v('2025-12-01T00:00:00Z'),
    v('2025-11-01T00:00:00Z'),
  ];
  assert.deepEqual(events(versions, p, window('2026-01-01', { versioned: true })), [
    ['2026-04-11 marker'],
    ['2026-04-11 delete'],
    ['2026-01-01 delete'],
  ]);
});

test('Object Lock delays permanent deletion only; a legal hold blocks it', () => {
  const p = policy(rule('a', {}, { ...to(1, 'GLACIER'), Expiration: { Days: 20 } }));
  const locked = object({ lockedUntil: at('2026-03-01T12:00:00Z') });
  assert.deepEqual(one(locked, p, window('2026-01-01')), [
    '2026-01-02 GLACIER',
    '2026-03-02 delete',
  ]);
  assert.deepEqual(one(object({ lockedUntil: Infinity }), p, window('2026-01-01')), [
    '2026-01-02 GLACIER',
  ]);
});

test('objects with unfinished replication are left alone', () => {
  const p = policy(rule('a', {}, { Expiration: { Days: 1 } }));
  assert.deepEqual(one(object({ frozen: true }), p, window('2026-01-01')), []);
});

test('date rules act on that date, or at once when it has passed', () => {
  const p = (Date: string): Policy =>
    policy(rule('a', {}, { Transitions: [{ Date, StorageClass: 'GLACIER' }] }));
  assert.deepEqual(one(object(), p('2026-02-01'), window('2026-01-01')), ['2026-02-01 GLACIER']);
  assert.deepEqual(one(object(), p('2020-02-01T00:00:00Z'), window('2026-01-01')), [
    '2026-01-01 GLACIER',
  ]);
});

test('archive access tiers can only move further down', () => {
  const o = object({ cls: 'INTELLIGENT_TIERING', intFixedTier: 'INT_DEEP_ARCHIVE' });
  assert.deepEqual(one(o, policy(rule('a', {}, to(1, 'GLACIER'))), window('2026-01-01')), []);
  const idle = object({ cls: 'INTELLIGENT_TIERING' });
  const zone = policy(rule('a', {}, to(100, 'ONEZONE_IA')));
  assert.deepEqual(one(idle, zone, window('2026-01-01')), []);
  assert.equal(
    one(idle, policy(rule('a', {}, to(50, 'ONEZONE_IA'))), window('2026-01-01')).length,
    1,
  );
});

test('One Zone-IA is reachable through idle day 89, not from day 90', () => {
  const o = object({ cls: 'INTELLIGENT_TIERING' });
  const w = window('2026-01-01');
  const p = (n: number): Policy => policy(rule('a', {}, to(n, 'ONEZONE_IA')));
  assert.deepEqual(one(o, p(89), w), ['2026-03-31 ONEZONE_IA']);
  assert.deepEqual(one(o, p(90), w), []);
});
