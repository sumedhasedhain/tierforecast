import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { forecast, type Options, type Report } from '../src/forecast.ts';
import { openInventory } from '../src/inventory.ts';
import { DAY_MS, type S3Object, type StorageClass } from '../src/model.ts';
import { emptyPolicy, parsePolicy, type Policy } from '../src/policy.ts';
import { loadPrices } from '../src/prices.ts';

export const PRICES = loadPrices(
  fileURLToPath(new URL('../prices/us-east-1.json', import.meta.url)),
);
export const SCHEMA = 'Bucket, Key, Size, LastModifiedDate, StorageClass';
export const VERSION_SCHEMA =
  'Bucket, Key, VersionId, IsLatest, IsDeleteMarker, Size, LastModifiedDate, StorageClass';

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tierforecast-test-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const day = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;

export interface Row {
  key: string;
  size: number;
  modified: string;
  cls?: StorageClass | string;
}
export const csv = (rows: Row[]): string =>
  rows
    .map((r) => `"b","${r.key}","${r.size}","${r.modified}","${r.cls ?? 'STANDARD'}"\n`)
    .join('');

export const repeat = (n: number, size: number, modified: string, cls?: string): Row[] =>
  Array.from({ length: n }, (_, i) => ({ key: `data/${i}`, size, modified, ...(cls && { cls }) }));

export async function run(
  dir: string,
  text: string,
  policies: (Policy | object)[],
  opt: Partial<Options> & { schema?: string } = {},
): Promise<Report> {
  const path = join(dir, 'inventory.csv');
  writeFileSync(path, text);
  const { schema = SCHEMA, ...rest } = opt;
  return forecast({
    inventory: openInventory([path], schema),
    policies: policies.map((p, i) =>
      'smallObjects' in p ? (p as Policy) : parsePolicy(p, `policy-${i + 1}`),
    ),
    baseline: emptyPolicy('none'),
    prices: PRICES,
    start: day('2026-01-01'),
    days: 365,
    prefixDepth: 1,
    versioned: schema.toLowerCase().includes('islatest'),
    tags: undefined,
    now: Date.parse('2026-12-22T00:00:00Z'),
    ...rest,
  });
}

export const object = (o: Partial<S3Object> = {}): S3Object => ({
  key: 'logs/a',
  size: 1 << 20,
  cls: 'STANDARD',
  modified: Date.parse('2026-01-01T00:00:00Z'),
  isLatest: true,
  isDeleteMarker: false,
  frozen: false,
  lockedUntil: -Infinity,
  ...o,
});

export const rule = (id: string, filter: object, actions: object): object => ({
  ID: id,
  Status: 'Enabled',
  Filter: filter,
  ...actions,
});
export const policy = (...rules: object[]): Policy => parsePolicy({ Rules: rules }, 'test');
