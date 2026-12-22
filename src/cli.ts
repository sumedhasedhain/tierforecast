#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { forecast, VERSION } from './forecast.ts';
import { generate } from './generate.ts';
import { defaultStartDay, openInventory } from './inventory.ts';
import { DAY_MS, UserError } from './model.ts';
import { emptyPolicy, loadPolicy } from './policy.ts';
import { loadPrices, parseDate } from './prices.ts';
import { renderHtml } from './report-html.ts';
import { renderText } from './report-text.ts';

const DEFAULT_PRICES = fileURLToPath(new URL('../prices/us-east-1.json', import.meta.url));

const HELP = `tierforecast ${VERSION}
Simulates an S3 lifecycle policy on your object inventory. No AWS credentials, no network.

Usage
  tierforecast forecast --inventory manifest.json --policy lifecycle.json [options]
  tierforecast generate --out folder [--objects 100000] [--seed 1] [--versions]

forecast options
  --inventory FILE     S3 Inventory manifest.json, or CSV / CSV.gz files (repeatable)
  --schema COLUMNS     column list for CSV files, copied from the manifest's fileSchema
  --policy FILE        lifecycle configuration JSON as used by the AWS CLI (repeatable, up to 5)
  --baseline FILE      compare against this lifecycle configuration instead of none
  --days N             days to simulate, 1 to 3650 (default 365)
  --start YYYY-MM-DD   day the policy is switched on (default: the inventory date)
  --prices FILE        price table (default: us-east-1, included)
  --prefix-depth N     key levels in the prefix table, 1 to 10 (default 1)
  --versioned          the bucket has versioning, though the inventory lists current versions
  --assume-tags WHICH  all or none: whether tag filters match, as inventories have no tags
  --html FILE          write a self-contained HTML report
  --json FILE          write the full result as JSON ("-" for standard output)

generate options
  --out FOLDER         where to write manifest.json and the CSV file
  --objects N          1 to 10000000 (default 100000)
  --seed N             same seed, same inventory (default 1)
  --date YYYY-MM-DD    report date (default today)
  --versions           include noncurrent versions
`;

function wholeNumber(v: string, flag: string, min: number, max: number): number {
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max))
    throw new UserError(`${flag} must be a whole number from ${min} to ${max}, got "${v}".`);
  return n;
}

function write(path: string, text: string): void {
  try {
    writeFileSync(path, text);
  } catch (e) {
    throw new UserError(`Cannot write ${path}: ${(e as NodeJS.ErrnoException).code}`);
  }
}

async function runForecast(args: string[]): Promise<void> {
  const { values: v } = parseArgs({
    args,
    options: {
      inventory: { type: 'string', multiple: true, default: [] },
      schema: { type: 'string' },
      policy: { type: 'string', multiple: true, default: [] },
      baseline: { type: 'string' },
      days: { type: 'string', default: '365' },
      start: { type: 'string' },
      prices: { type: 'string', default: DEFAULT_PRICES },
      'prefix-depth': { type: 'string', default: '1' },
      versioned: { type: 'boolean', default: false },
      'assume-tags': { type: 'string' },
      html: { type: 'string' },
      json: { type: 'string' },
    },
  });
  if (!v.policy.length || v.policy.length > 5)
    throw new UserError('Pass between one and five --policy files.');
  const tags = v['assume-tags'];
  if (tags !== undefined && tags !== 'all' && tags !== 'none')
    throw new UserError('--assume-tags must be all or none.');
  const inputs = [...v.inventory, ...v.policy, v.baseline, v.prices];
  for (const out of [v.html, v.json])
    if (out !== undefined && inputs.includes(out))
      throw new UserError(`${out} is an input file; write the report somewhere else.`);

  const now = Date.now();
  const inventory = openInventory(v.inventory, v.schema);
  const names = new Map<string, number>();
  const unique = (path: string): string => {
    const name = basename(path).replace(/\.json$/i, '');
    const n = (names.get(name) ?? 0) + 1;
    names.set(name, n);
    return n > 1 ? `${name} (${n})` : name;
  };
  const report = await forecast({
    inventory,
    baseline: v.baseline ? loadPolicy(v.baseline, unique(v.baseline)) : emptyPolicy('No policy'),
    policies: v.policy.map((p) => loadPolicy(p, unique(p))),
    prices: loadPrices(v.prices),
    start: v.start ? parseDate(v.start, '--start') / DAY_MS : defaultStartDay(inventory, now),
    days: wholeNumber(v.days, '--days', 1, 3650),
    prefixDepth: wholeNumber(v['prefix-depth'], '--prefix-depth', 1, 10),
    versioned: v.versioned || inventory.schema.includes('islatest'),
    tags,
    now,
  });
  if (v.html !== undefined) write(v.html, renderHtml(report));
  const json = JSON.stringify(report, null, 2) + '\n';
  if (v.json === '-') process.stdout.write(json);
  else {
    if (v.json !== undefined) write(v.json, json);
    process.stdout.write(renderText(report));
  }
}

async function runGenerate(args: string[]): Promise<void> {
  const { values: v } = parseArgs({
    args,
    options: {
      out: { type: 'string' },
      objects: { type: 'string', default: '100000' },
      seed: { type: 'string', default: '1' },
      date: { type: 'string' },
      versions: { type: 'boolean', default: false },
    },
  });
  if (!v.out) throw new UserError('Pass --out with a folder for the synthetic inventory.');
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const manifest = await generate({
    out: v.out,
    objects: wholeNumber(v.objects, '--objects', 1, 10_000_000),
    seed: wholeNumber(v.seed, '--seed', 0, 2 ** 32 - 1),
    date: v.date ? parseDate(v.date, '--date') : today,
    versions: v.versions,
  });
  process.stdout.write(`Wrote a synthetic inventory: ${manifest}\n`);
}

async function main([command, ...rest]: string[]): Promise<void> {
  if (command === 'forecast' && !rest.includes('--help')) return runForecast(rest);
  if (command === 'generate' && !rest.includes('--help')) return runGenerate(rest);
  if (command === '--version') return void process.stdout.write(`${VERSION}\n`);
  if (!command || rest.includes('--help') || ['help', '--help', '-h'].includes(command))
    return void process.stdout.write(HELP);
  throw new UserError(`Unknown command "${command}". Run tierforecast --help.`);
}

try {
  await main(process.argv.slice(2));
} catch (e) {
  const badFlag = String((e as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS');
  if (!(e instanceof UserError) && !badFlag) throw e;
  process.stderr.write(`tierforecast: ${(e as Error).message}\n`);
  process.exitCode = 1;
}
