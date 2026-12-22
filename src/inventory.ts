import {
  closeSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createGunzip } from 'node:zlib';
import {
  DAY_MS,
  isStorageClass,
  MAX_OBJECT_BYTES,
  UserError,
  type IntTier,
  type S3Object,
} from './model.ts';
import { readJson } from './prices.ts';

export interface Inventory {
  files: string[];
  /** Column names, lower-cased. */
  schema: string[];
  bucket: string;
  /** When S3 started the report, epoch ms, if known. */
  created: number | null;
}
export interface ReadStats {
  rows: number;
  deleteMarkers: number;
  /** Bytes and rows in classes this tool does not model, by class name. */
  excluded: Map<string, { objects: number; bytes: number }>;
}

const MAX_MANIFEST_BYTES = 20_000_000;
const MAX_LINE = 1 << 20;
const PARTITIONS = 64;
const LAST_MS = Date.parse('9999-12-31T00:00:00Z');
const INT_TIERS: Record<string, IntTier> = {
  FREQUENT: 'INT_FREQUENT',
  INFREQUENT: 'INT_INFREQUENT',
  ARCHIVE_INSTANT_ACCESS: 'INT_ARCHIVE_INSTANT',
  ARCHIVE: 'INT_ARCHIVE',
  DEEP_ARCHIVE: 'INT_DEEP_ARCHIVE',
};

export function openInventory(paths: string[], schema: string | undefined): Inventory {
  if (!paths.length) throw new UserError('Pass --inventory with a manifest.json or CSV files.');
  const manifest = paths.find((p) => p.toLowerCase().endsWith('.json'));
  if (!manifest) {
    if (!schema)
      throw new UserError(
        'CSV inventories have no header row. Pass the manifest.json, or copy its "fileSchema" into --schema "Bucket, Key, Size, ...".',
      );
    for (const p of paths)
      if (!existsSync(p)) throw new UserError(`Inventory file ${p} not found.`);
    return { files: paths, schema: parseSchema(schema), bucket: '', created: null };
  }
  if (paths.length > 1) throw new UserError('Pass one manifest.json, or only CSV files.');
  if (schema) throw new UserError('--schema is only for CSV files; the manifest has its own.');
  const m = readJson(manifest, 'inventory manifest', MAX_MANIFEST_BYTES) as Record<string, unknown>;
  if (m?.['fileFormat'] !== 'CSV')
    throw new UserError(
      `Only CSV inventories are supported; this manifest says ${JSON.stringify(m?.['fileFormat'])}. Set the inventory's output format to CSV.`,
    );
  if (typeof m['fileSchema'] !== 'string' || !Array.isArray(m['files']) || !m['files'].length)
    throw new UserError(`Manifest ${manifest} has no "fileSchema" or lists no files.`);
  const dir = dirname(manifest);
  const files = m['files'].map((f: unknown) => {
    const key = (f as { key?: unknown } | null)?.key;
    if (typeof key !== 'string')
      throw new UserError(`Manifest ${manifest} has a file without a key.`);
    // Only the last path segment is used, so a manifest cannot point outside these folders.
    const name = basename(key.replaceAll('\\', '/'));
    const tried = [join(dir, name), join(dir, 'data', name), join(dir, '..', 'data', name)];
    const found = tried.find((p) => existsSync(p));
    if (!found)
      throw new UserError(
        `The manifest lists ${name}, which is not beside it or in a "data" folder. Download every file it lists.`,
      );
    return found;
  });
  const stamp = m['creationTimestamp'];
  const created = stamp === undefined ? null : Number(stamp);
  if (created !== null && !(created > 0 && created <= LAST_MS))
    throw new UserError(
      `Manifest ${manifest}: creationTimestamp must be milliseconds since 1970, got ${JSON.stringify(stamp)?.slice(0, 40)}.`,
    );
  return {
    files,
    schema: parseSchema(m['fileSchema']),
    bucket: typeof m['sourceBucket'] === 'string' ? m['sourceBucket'] : '',
    created,
  };
}

function parseSchema(s: string): string[] {
  const cols = s.split(',').map((c) => c.trim().toLowerCase());
  const missing = ['key', 'size', 'lastmodifieddate', 'storageclass'].filter(
    (c) => !cols.includes(c),
  );
  if (missing.length)
    throw new UserError(
      `The inventory lacks ${missing.join(', ')}. Add those optional fields to the S3 Inventory configuration.`,
    );
  if (new Set(cols).size !== cols.length) throw new UserError('The schema repeats a column name.');
  return cols;
}

/** Lines of a plain or gzip file, without loading it. */
async function* lines(path: string): AsyncGenerator<string> {
  const unreadable = (e: unknown): UserError =>
    new UserError(`${path} could not be read (${(e as Error).message}). Download it again.`);
  const head = Buffer.alloc(2);
  try {
    const fd = openSync(path, 'r');
    try {
      readSync(fd, head, 0, 2, 0);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    throw unreadable(e);
  }
  const file = createReadStream(path);
  const gz = head[0] === 0x1f && head[1] === 0x8b;
  const source = gz ? createGunzip() : file;
  if (gz) {
    file.on('error', (e) => source.destroy(e));
    file.pipe(source as ReturnType<typeof createGunzip>);
  }
  const decoder = new TextDecoder();
  let rest = '';
  try {
    for await (const chunk of source as AsyncIterable<Buffer>) {
      rest += decoder.decode(chunk, { stream: true });
      let from = 0;
      let nl: number;
      while ((nl = rest.indexOf('\n', from)) >= 0) {
        yield rest.slice(from, rest.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
        from = nl + 1;
      }
      rest = rest.slice(from);
      if (rest.length > MAX_LINE) throw new UserError(`${path}: a line is longer than 1 MiB.`);
    }
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw unreadable(e);
  } finally {
    file.destroy();
  }
  if (rest) yield rest;
}

/** One CSV record, RFC 4180 quoting. Inventory keys are URL-encoded, so no field spans lines. */
export function parseCsvLine(line: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    if (line[i] === '"') {
      let value = '';
      let from = i + 1;
      for (;;) {
        const q = line.indexOf('"', from);
        if (q < 0) return null;
        value += line.slice(from, q);
        if (line[q + 1] !== '"') {
          i = q + 1;
          break;
        }
        value += '"';
        from = q + 2;
      }
      out.push(value);
      if (i === line.length) return out;
      if (line[i] !== ',') return null;
      i++;
    } else {
      const c = line.indexOf(',', i);
      out.push(line.slice(i, c < 0 ? undefined : c));
      if (c < 0) return out;
      i = c + 1;
    }
  }
}

const decodeKey = (s: string): string => decodeURIComponent(s.replaceAll('+', ' '));

export function rowParser(
  schema: string[],
  stats: ReadStats,
): (line: string, where: string) => S3Object | null {
  const col = (name: string): number => schema.indexOf(name);
  const [iKey, iSize, iMod, iCls] = [
    col('key'),
    col('size'),
    col('lastmodifieddate'),
    col('storageclass'),
  ];
  const iLatest = col('islatest');
  const iMarker = col('isdeletemarker');
  const iRepl = col('replicationstatus');
  const iLock = col('objectlockretainuntildate');
  const iHold = col('objectlocklegalholdstatus');
  const iEventHold = col('objectlockeventholdstatus');
  const iTier = col('intelligenttieringaccesstier');
  const iRef = col('intelligenttieringreferencedate');
  const iTags = col('tags');

  return (line, where) => {
    const bad = (msg: string): never => {
      throw new UserError(`${where}: ${msg}`);
    };
    const f = parseCsvLine(line) ?? bad('broken CSV quoting.');
    if (f.length !== schema.length)
      bad(`${f.length} fields but the schema has ${schema.length} columns.`);
    const time = (i: number, name: string): number => {
      const ms = Date.parse(f[i]!);
      return Number.isNaN(ms) ? bad(`${name} "${f[i]!.slice(0, 40)}" is not a date.`) : ms;
    };
    stats.rows++;
    let key = '';
    try {
      key = decodeKey(f[iKey]!);
    } catch {
      bad('the key is not valid URL encoding.');
    }
    const isDeleteMarker = iMarker >= 0 && f[iMarker]!.toLowerCase() === 'true';
    const isLatest = iLatest < 0 || f[iLatest]!.toLowerCase() === 'true';
    const modified = time(iMod, 'LastModifiedDate');
    const o: S3Object = {
      key,
      size: 0,
      cls: 'STANDARD',
      modified,
      isLatest,
      isDeleteMarker,
      frozen: iRepl >= 0 && /^(pending|failed)$/i.test(f[iRepl]!),
      lockedUntil: -Infinity,
    };
    if (isDeleteMarker) {
      stats.deleteMarkers++;
      return o;
    }
    const size = f[iSize]!;
    o.size = /^\d{1,15}$/.test(size) ? Number(size) : -1;
    if (o.size < 0 || o.size > MAX_OBJECT_BYTES) bad(`size "${size.slice(0, 40)}" is not valid.`);
    const cls = f[iCls]!;
    if (!isStorageClass(cls)) {
      if (!/^[A-Z_]{1,40}$/.test(cls)) bad(`storage class "${cls.slice(0, 40)}" is not valid.`);
      const e = stats.excluded.get(cls) ?? { objects: 0, bytes: 0 };
      e.objects++;
      e.bytes += o.size;
      stats.excluded.set(cls, e);
      return null;
    }
    o.cls = cls;
    if (iLock >= 0 && f[iLock]) o.lockedUntil = time(iLock, 'ObjectLockRetainUntilDate');
    // While an event hold is on, the reported date keeps moving, so it blocks like a legal hold.
    if ([iHold, iEventHold].some((i) => i >= 0 && f[i]!.toLowerCase() === 'on'))
      o.lockedUntil = Infinity;
    if (cls === 'INTELLIGENT_TIERING') {
      const tier = iTier >= 0 ? f[iTier]! : '';
      if (tier) {
        if (!Object.hasOwn(INT_TIERS, tier))
          bad(`Intelligent-Tiering access tier "${tier.slice(0, 40)}" is not valid.`);
        o.intTier = INT_TIERS[tier]!;
      }
      if (iRef >= 0 && f[iRef]) o.intReference = time(iRef, 'IntelligentTieringReferenceDate');
    }
    if (iTags >= 0) {
      try {
        o.tags = Object.fromEntries(
          f[iTags]!.split('&')
            .filter(Boolean)
            .map((p) => {
              const eq = p.indexOf('=');
              return eq < 0
                ? [decodeKey(p), '']
                : [decodeKey(p.slice(0, eq)), decodeKey(p.slice(eq + 1))];
            }),
        ) as Record<string, string>;
      } catch {
        bad('Tags must be URL-encoded pairs such as team=web&keep=1.');
      }
    }
    return o;
  };
}

/** Every modelled row, in file order. */
export async function* readObjects(inv: Inventory, stats: ReadStats): AsyncGenerator<S3Object> {
  const parse = rowParser(inv.schema, stats);
  for (const path of inv.files) {
    let n = 0;
    for await (const line of lines(path)) {
      n++;
      if (!line) continue;
      const o = parse(line, `${basename(path)} line ${n}`);
      if (o) yield o;
    }
  }
}

/**
 * Groups of all versions of one key, newest first. Inventory rows come in no particular
 * order, so rows are split by key hash into temporary files and grouped one file at a time:
 * memory follows the largest partition, not the bucket.
 */
export async function* readVersions(inv: Inventory, stats: ReadStats): AsyncGenerator<S3Object[]> {
  const dir = mkdtempSync(join(tmpdir(), 'tierforecast-'));
  const path = (p: number): string => join(dir, `${p}.jsonl`);
  const open = new Map<number, number>();
  try {
    const buffers: string[] = new Array<string>(PARTITIONS).fill('');
    for (let p = 0; p < PARTITIONS; p++) open.set(p, openSync(path(p), 'wx', 0o600));
    const flush = (p: number): void => {
      if (buffers[p]) writeSync(open.get(p)!, buffers[p]!);
      buffers[p] = '';
    };
    for await (const o of readObjects(inv, stats)) {
      let h = 0x811c9dc5;
      for (let i = 0; i < o.key.length; i++) h = Math.imul(h ^ o.key.charCodeAt(i), 0x01000193);
      const p = (h >>> 0) % PARTITIONS;
      // JSON has no Infinity: legal holds travel as null, "not locked" is left out.
      buffers[p] +=
        JSON.stringify(o.lockedUntil === -Infinity ? { ...o, lockedUntil: undefined } : o) + '\n';
      if (buffers[p]!.length > 1 << 16) flush(p);
    }
    for (let p = 0; p < PARTITIONS; p++) {
      flush(p);
      closeSync(open.get(p)!);
      open.delete(p);
    }
    for (let p = 0; p < PARTITIONS; p++) {
      const groups = new Map<string, S3Object[]>();
      for await (const line of lines(path(p))) {
        const o = JSON.parse(line) as S3Object & { lockedUntil?: number | null };
        o.lockedUntil =
          o.lockedUntil === undefined
            ? -Infinity
            : o.lockedUntil === null
              ? Infinity
              : o.lockedUntil;
        const g = groups.get(o.key);
        if (g) g.push(o);
        else groups.set(o.key, [o]);
      }
      for (const g of groups.values()) {
        if (g.length > 1)
          g.sort((a, b) => Number(b.isLatest) - Number(a.isLatest) || b.modified - a.modified);
        yield g;
      }
    }
  } finally {
    for (const fd of open.values()) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Midnight UTC on or after the report time, or after now when it is unknown. */
export const defaultStartDay = (inv: Inventory, now: number): number =>
  Math.ceil((inv.created ?? now) / DAY_MS);
