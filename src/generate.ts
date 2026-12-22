import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { DAY_MS, UserError } from './model.ts';

export interface GenerateOptions {
  out: string;
  objects: number;
  seed: number;
  /** Report date, epoch ms at midnight UTC. */
  date: number;
  versions: boolean;
}

/** mulberry32: small, seedable, and good enough for synthetic data. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Invented mix: share of objects, median size, spread (sigma of ln size), oldest age in days.
const PROFILES = [
  { prefix: 'thumbnails/', share: 0.34, median: 18_000, sigma: 0.7, age: 700, ext: 'jpg' },
  { prefix: 'events/', share: 0.3, median: 150_000, sigma: 0.5, age: 400, ext: 'json.gz' },
  { prefix: 'logs/', share: 0.24, median: 900_000, sigma: 1.1, age: 540, ext: 'log.gz' },
  { prefix: 'uploads/', share: 0.1, median: 4_000_000, sigma: 1.4, age: 1100, ext: 'bin' },
  { prefix: 'backups/', share: 0.02, median: 220_000_000, sigma: 1, age: 365, ext: 'tar.zst' },
] as const;

/** Write a synthetic all-CSV S3 Inventory (manifest.json plus one gzip file). */
export async function generate(o: GenerateOptions): Promise<string> {
  const manifest = join(o.out, 'manifest.json');
  const name = 'synthetic-inventory.csv.gz';
  const data = join(o.out, name);
  for (const p of [manifest, data])
    if (existsSync(p)) throw new UserError(`${p} already exists. Choose another --out folder.`);
  mkdirSync(o.out, { recursive: true });
  const rnd = random(o.seed);
  const normal = (): number =>
    Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const bucket = 'synthetic-example-bucket';

  function* rows(): Generator<string> {
    let batch = '';
    for (let i = 0; i < o.objects; i++) {
      let pick = rnd();
      const p = PROFILES.find((x) => (pick -= x.share) < 0) ?? PROFILES[0];
      const key = `${p.prefix}${String(i).padStart(9, '0')}.${p.ext}`;
      const row = (modified: number, latest: boolean, v: number): string => {
        const size = Math.max(1, Math.round(p.median * Math.exp(p.sigma * normal())));
        const version = o.versions ? `"v${v}","${latest}","false",` : '';
        return `"${bucket}","${key}",${version}"${size}","${new Date(modified).toISOString()}","STANDARD"\n`;
      };
      let modified = o.date - Math.floor(rnd() * p.age * DAY_MS);
      batch += row(modified, true, 0);
      if (o.versions)
        for (let v = 1; rnd() < 0.35 && v < 8; v++) {
          modified -= Math.floor((1 + rnd() * 60) * DAY_MS);
          batch += row(modified, false, v);
        }
      if (batch.length > 1 << 16) {
        yield batch;
        batch = '';
      }
    }
    if (batch) yield batch;
  }

  await pipeline(Readable.from(rows()), createGzip(), createWriteStream(data, { flags: 'wx' }));
  const md5 = createHash('md5');
  await pipeline(createReadStream(data), md5);
  const versionColumns = o.versions ? 'VersionId, IsLatest, IsDeleteMarker, ' : '';
  writeFileSync(
    manifest,
    JSON.stringify(
      {
        sourceBucket: bucket,
        destinationBucket: 'arn:aws:s3:::synthetic-example-inventory',
        version: '2016-11-30',
        creationTimestamp: String(o.date),
        fileFormat: 'CSV',
        fileSchema: `Bucket, Key, ${versionColumns}Size, LastModifiedDate, StorageClass`,
        files: [{ key: `data/${name}`, size: statSync(data).size, MD5checksum: md5.digest('hex') }],
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  return manifest;
}
