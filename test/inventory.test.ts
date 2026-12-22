import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  openInventory,
  parseCsvLine,
  readObjects,
  readVersions,
  type Inventory,
  type ReadStats,
} from '../src/inventory.ts';
import type { S3Object } from '../src/model.ts';
import { SCHEMA, tempDir, VERSION_SCHEMA } from './helpers.ts';

const stats = (): ReadStats => ({ rows: 0, deleteMarkers: 0, excluded: new Map() });
async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}
function file(text: string | Buffer, schema = SCHEMA): Inventory {
  const path = join(tempDir(), 'x.csv');
  writeFileSync(path, text);
  return openInventory([path], schema);
}
const read = (text: string | Buffer, schema?: string): Promise<S3Object[]> =>
  all(readObjects(file(text, schema), stats()));
const T = '2026-01-01T00:00:00.000Z';

test('CSV quoting', () => {
  assert.deepEqual(parseCsvLine('"a","b ""q"", c",,d'), ['a', 'b "q", c', '', 'd']);
  assert.deepEqual(parseCsvLine('"a",'), ['a', '']);
  assert.equal(parseCsvLine('"a'), null);
  assert.equal(parseCsvLine('"a"b,c'), null);
});

test('keys are URL-decoded; plain, CRLF and multi-member gzip files read the same', async () => {
  const row = `"b","logs/a%2Cb+c%2B%C3%A9","5","${T}","STANDARD"`;
  for (const body of [
    `${row}\n${row}`,
    `${row}\r\n${row}\r\n`,
    Buffer.concat([gzipSync(row + '\n'), gzipSync(row)]),
  ]) {
    const rows = await read(body);
    assert.deepEqual(
      rows.map((r) => r.key),
      ['logs/a,b c+é', 'logs/a,b c+é'],
    );
  }
});

test('broken rows stop the run and say where', async () => {
  const bad: [string, RegExp][] = [
    [`"b","k","5","${T}"`, /x\.csv line 1: 4 fields but the schema has 5/],
    [`"b","k","-5","${T}","STANDARD"`, /size "-5" is not valid/],
    [`"b","k","5","yesterday","STANDARD"`, /LastModifiedDate "yesterday"/],
    [`"b","%E0%A4","5","${T}","STANDARD"`, /URL encoding/],
    [`"b","k","5","${T}","<script>"`, /storage class/],
    [`"b","k","5","${T}","STANDARD`, /broken CSV quoting/],
    ['x'.repeat(3 << 20), /longer than 1 MiB/],
  ];
  for (const [text, message] of bad) await assert.rejects(read(text), message);
});

test('a truncated gzip file is an error, not a smaller bucket', async () => {
  const gz = gzipSync(`"b","k","5","${T}","STANDARD"\n`.repeat(5000));
  await assert.rejects(read(gz.subarray(0, gz.length - 20)), /could not be read/);
});

test('unmodelled classes are counted, Intelligent-Tiering and lock columns are used', async () => {
  const s = stats();
  const schema = `${SCHEMA}, IntelligentTieringAccessTier, ObjectLockRetainUntilDate, ObjectLockLegalHoldStatus, ReplicationStatus, Tags`;
  const rows = await all(
    readObjects(
      file(
        [
          `"b","a","7","${T}","EXPRESS_ONEZONE","","","","",""`,
          `"b","b","7","${T}","INTELLIGENT_TIERING","ARCHIVE","","On","FAILED","team=web&x=a%26b"`,
          `"b","c","7","${T}","STANDARD","","${T}","Off","COMPLETED",""`,
        ].join('\n'),
        schema,
      ),
      s,
    ),
  );
  assert.deepEqual(s.excluded.get('EXPRESS_ONEZONE'), { objects: 1, bytes: 7 });
  assert.equal(rows[0]!.intTier, 'INT_ARCHIVE');
  assert.equal(rows[0]!.lockedUntil, Infinity);
  assert.equal(rows[0]!.frozen, true);
  assert.deepEqual(rows[0]!.tags, { team: 'web', x: 'a&b' });
  assert.equal(rows[1]!.lockedUntil, Date.parse(T));
  assert.equal(rows[1]!.frozen, false);
});

test('manifests resolve only file names beside them', () => {
  const dir = tempDir();
  const manifest = join(dir, 'manifest.json');
  const save = (m: object): void => writeFileSync(manifest, JSON.stringify(m));
  const good = { fileFormat: 'CSV', fileSchema: SCHEMA, creationTimestamp: '1514944800000' };
  save({ ...good, files: [{ key: '../../../elsewhere/secret.csv.gz' }] });
  assert.throws(() => openInventory([manifest], undefined), /lists secret\.csv\.gz, which is not/);
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'data', 'secret.csv.gz'), '');
  const inv = openInventory([manifest], undefined);
  assert.deepEqual(inv.files, [join(dir, 'data', 'secret.csv.gz')]);
  assert.equal(inv.created, 1514944800000);
  save({ ...good, fileFormat: 'Parquet', files: [{ key: 'a' }] });
  assert.throws(() => openInventory([manifest], undefined), /Only CSV inventories/);
  save({ ...good, fileSchema: 'Bucket, Key', files: [{ key: 'a' }] });
  assert.throws(() => openInventory([manifest], undefined), /lacks|not beside/);
  assert.throws(() => openInventory([join(dir, 'none.csv')], SCHEMA), /not found/);
  assert.throws(() => openInventory([join(dir, 'none.csv')], undefined), /--schema/);
});

test('versions are grouped newest first from any order, and temporary files are removed', async (t) => {
  const row = (key: string, latest: boolean, marker: boolean, date: string): string =>
    `"b","${key}","v","${latest}","${marker}","${marker ? '' : 9}","${date}T00:00:00Z","${marker ? '' : 'STANDARD'}"`;
  // A temporary folder of its own, so that other test processes cannot disturb the count.
  const tmp = tempDir();
  const inv = file(
    [
      row('a', false, false, '2025-01-01'),
      row('z', true, false, '2025-06-01'),
      row('a', true, true, '2025-03-01'),
      row('a', false, false, '2025-02-01'),
    ].join('\n'),
    VERSION_SCHEMA,
  );
  const { TEMP, TMPDIR } = process.env;
  t.after(() => {
    // Assigning undefined would store the text "undefined".
    if (TEMP === undefined) delete process.env['TEMP'];
    else process.env['TEMP'] = TEMP;
    if (TMPDIR === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = TMPDIR;
  });
  process.env['TEMP'] = process.env['TMPDIR'] = tmp;
  const groups = await all(readVersions(inv, stats()));
  const a = groups.find((g) => g[0]!.key === 'a')!;
  assert.deepEqual(
    a.map((o) => new Date(o.modified).toISOString().slice(0, 7)),
    ['2025-03', '2025-02', '2025-01'],
  );
  assert.equal(a[0]!.isDeleteMarker, true);
  assert.equal(a[1]!.lockedUntil, -Infinity);
  assert.equal(groups.length, 2);
  assert.deepEqual(readdirSync(tmp), []);
});

test('an active event hold blocks deletion like a legal hold', async () => {
  const schema = `${SCHEMA}, ObjectLockRetainUntilDate, ObjectLockEventHoldStatus`;
  const row = (hold: string): string => `"b","a","7","${T}","STANDARD","${T}","${hold}"`;
  const rows = await read([row('ON'), row('OFF'), row('')].join('\n'), schema);
  assert.deepEqual(
    rows.map((r) => r.lockedUntil),
    [Infinity, Date.parse(T), Date.parse(T)],
  );
});

test('an unknown access tier is an error, not a guess', async () => {
  const text = `"b","a","7","${T}","INTELLIGENT_TIERING","LUKEWARM"`;
  await assert.rejects(
    read(text, `${SCHEMA}, IntelligentTieringAccessTier`),
    /access tier "LUKEWARM"/,
  );
});

test('an unusable manifest timestamp is a clear error', () => {
  const dir = tempDir();
  const manifest = join(dir, 'manifest.json');
  writeFileSync(join(dir, 'a.csv'), '');
  for (const creationTimestamp of ['9999999999999999', 'soon', -5, '253402300800000']) {
    writeFileSync(
      manifest,
      JSON.stringify({
        fileFormat: 'CSV',
        fileSchema: SCHEMA,
        creationTimestamp,
        files: [{ key: 'a.csv' }],
      }),
    );
    assert.throws(() => openInventory([manifest], undefined), /creationTimestamp/);
  }
});
