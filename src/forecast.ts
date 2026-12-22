import {
  assertConserved,
  Calendar,
  comparisonRates,
  Ledger,
  newUsage,
  priceLedger,
  priceUsage,
  type Breakdown,
  type Priced,
  type Usage,
} from './billing.ts';
import { readObjects, readVersions, type Inventory, type ReadStats } from './inventory.ts';
import { simulateKey, type Window } from './lifecycle.ts';
import {
  CLASSES,
  DAY_MS,
  KIB,
  LONGEST_MIN_DAYS,
  placeInTier,
  UserError,
  type S3Object,
} from './model.ts';
import {
  actsOnNoncurrent,
  usesTags,
  withoutTransitions,
  type Policy,
  type TagAssumption,
} from './policy.ts';
import { priceAgeWarning, type PriceTable } from './prices.ts';

export const VERSION = '0.1.0';
const MAX_PREFIXES = 10_000;
const OTHER = '(other prefixes)';

/** Candidate size cut-offs, four per doubling from 1 KiB to 1 TiB, in whole KiB. */
export const SIZE_EDGES: number[] = [
  0,
  ...new Set(Array.from({ length: 121 }, (_, k) => Math.round(2 ** (k / 4)) * KIB)),
];

export interface Options {
  inventory: Inventory;
  policies: Policy[];
  baseline: Policy;
  prices: PriceTable;
  /** Day number since the epoch. */
  start: number;
  days: number;
  prefixDepth: number;
  versioned: boolean;
  tags: TagAssumption;
  now: number;
}

export interface PrefixResult {
  prefix: string;
  objects: number;
  bytes: number;
  baseline: number;
  policy: number;
  delta: number;
}
export interface Threshold {
  /** null when leaving the transitions out altogether is cheapest. */
  objectSizeGreaterThan: number | null;
  /** Saving over the policy as written, at comparison rates. */
  saves: number;
}
export interface PolicyResult {
  name: string;
  notes: string[];
  total: number;
  delta: number;
  breakdown: Breakdown;
  /** First day (1-based) from which cumulative cost stays at or below the baseline. */
  breakEvenDay: number | null;
  breakEvenDate: string | null;
  peakOverspend: { amount: number; day: number | null };
  objectsTransitioned: number;
  objectsDeleted: number;
  objectsLeftEarly: number;
  transitionsByClass: Record<string, number>;
  cumulative: number[];
  bytesByClass: { day: number; bytes: Record<string, number> }[];
  prefixes: PrefixResult[];
  volumeTierEffect: number;
  threshold: Threshold | null;
}
export interface Report {
  tool: string;
  version: string;
  generatedAt: string;
  bucket: string;
  start: string;
  end: string;
  days: number;
  prices: { region: string; currency: string; asOf: string; sources: string[] };
  inventory: {
    objects: number;
    bytes: number;
    deleteMarkers: number;
    versioned: boolean;
    excluded: { storageClass: string; objects: number; bytes: number }[];
  };
  warnings: string[];
  assumptions: string[];
  baseline: { name: string; total: number; breakdown: Breakdown; cumulative: number[] };
  policies: PolicyResult[];
}

export function prefixOf(key: string, depth: number): string {
  let end = 0;
  for (let i = 0; i < depth; i++) {
    const next = key.indexOf('/', end);
    if (next < 0) break;
    end = next + 1;
  }
  return end ? key.slice(0, end) : '(top level)';
}

function binOf(size: number): number {
  let lo = 0;
  let hi = SIZE_EDGES.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (SIZE_EDGES[mid]! <= size) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface Group {
  objects: number;
  bytes: number;
  usage: Usage[];
}

export async function forecast(opt: Options): Promise<Report> {
  const { baseline, policies, prices } = opt;
  const last = Date.parse('9999-12-31T00:00:00Z') / DAY_MS;
  if (!(opt.start >= 0 && opt.start + opt.days + LONGEST_MIN_DAYS <= last))
    throw new UserError(
      'The simulated period must lie between 1970 and 9999. Pass a realistic --start date.',
    );
  const cal = new Calendar(opt.start, opt.days);
  const window: Window = {
    start: opt.start,
    days: opt.days,
    versioned: opt.versioned,
    tags: opt.tags,
  };
  const scenarios = [baseline, ...policies];
  if (scenarios.some(usesTags) && !opt.inventory.schema.includes('tags') && !opt.tags)
    throw new UserError(
      'A rule filters by tag, but S3 Inventory does not report tags. Choose --assume-tags none (tagged rules match nothing) or --assume-tags all (they match every object under their other filters), run both for the range, or add a Tags column to the CSV.',
    );

  const ledgers = scenarios.map(() => new Ledger(cal));
  const scratch = new Ledger(cal);
  const stripped = scenarios.map((p) =>
    p.rules.some((r) => r.transitions.length || r.noncurrentTransitions.length)
      ? withoutTransitions(p)
      : null,
  );
  const bins = scenarios.map((_, i) =>
    i && stripped[i] ? SIZE_EDGES.map(() => ({ kept: newUsage(), dropped: newUsage() })) : null,
  );
  const groups = new Map<string, Group>();
  const stats: ReadStats = { rows: 0, deleteMarkers: 0, excluded: new Map() };
  let objects = 0;
  let bytes = 0;
  let newest = -Infinity;
  let alreadyTiered = 0;
  let locked = 0;
  let frozen = 0;
  let orphans = 0;
  // The access tier is as old as the report; idle days go on until the policy starts.
  const reported = Math.min(opt.start, Math.ceil((opt.inventory.created ?? Infinity) / DAY_MS));
  const tiers = { known: 0, 'position assumed': 0, 'date overruled': 0, 'tier unknown': 0 };

  const process = (versions: S3Object[]): void => {
    const name = prefixOf(versions[0]!.key, opt.prefixDepth);
    let group = groups.get(name);
    if (!group && groups.size >= MAX_PREFIXES) group = groups.get(OTHER);
    if (!group) {
      group = { objects: 0, bytes: 0, usage: scenarios.map(newUsage) };
      groups.set(groups.size >= MAX_PREFIXES ? OTHER : name, group);
    }
    if (!versions[0]!.isLatest) orphans++;
    for (const v of versions) {
      if (v.modified > newest) newest = v.modified;
      if (v.isDeleteMarker) continue;
      tiers[placeInTier(v, reported)]++;
      objects++;
      bytes += v.size;
      group.objects++;
      group.bytes += v.size;
      if (v.cls !== 'STANDARD') alreadyTiered++;
      if (v.lockedUntil > opt.start * DAY_MS) locked++;
      if (v.frozen) frozen++;
    }
    scenarios.forEach((policy, s) => {
      const events = simulateKey(versions, policy, window);
      versions.forEach((v, i) => {
        if (!v.isDeleteMarker) ledgers[s]!.add(v, events[i]!, [group.usage[s]!]);
      });
      const bin = bins[s];
      if (!bin || !events.some((list) => list.some((e) => e.kind === 'transition'))) return;
      const without = simulateKey(versions, stripped[s]!, window);
      versions.forEach((v, i) => {
        if (v.isDeleteMarker) return;
        const b = bin[binOf(v.size)]!;
        scratch.add(v, events[i]!, [b.kept]);
        scratch.add(v, without[i]!, [b.dropped]);
      });
    });
  };

  if (opt.versioned && opt.inventory.schema.includes('islatest'))
    for await (const versions of readVersions(opt.inventory, stats)) process(versions);
  else for await (const o of readObjects(opt.inventory, stats)) if (o.isLatest) process([o]);

  if (!objects) throw new UserError('The inventory contains no objects to simulate.');
  if (bytes > Number.MAX_SAFE_INTEGER)
    throw new UserError('Inventories above 9 PB are not supported: byte counts would be rounded.');

  const raw = ledgers.map((l) => l.rawByDay());
  raw.forEach((r) => assertConserved(r, bytes));
  const priced = ledgers.map((l) => priceLedger(l, prices));
  const base = priced[0]!;

  const warnings: string[] = [];
  const age = priceAgeWarning(prices, opt.now);
  if (age) warnings.push(age);
  if (scenarios.some(actsOnNoncurrent) && !opt.inventory.schema.includes('islatest'))
    warnings.push(
      'The policy acts on noncurrent versions, but this inventory lists current versions only. Those actions were not simulated; configure the inventory to include all versions.',
    );
  if (!opt.versioned && scenarios.some((p) => p.rules.some((r) => r.expiration)))
    warnings.push(
      'Expiration was simulated as permanent deletion. If the bucket has versioning, expired objects stay billable as noncurrent versions: use an all-versions inventory or --versioned.',
    );
  for (const [cls, e] of stats.excluded)
    warnings.push(
      `${e.objects} objects (${e.bytes} bytes) in ${cls} were left out: this class is not modelled.`,
    );
  if (alreadyTiered && policies.length)
    warnings.push(
      `${alreadyTiered} objects are already outside S3 Standard. The inventory does not say when they moved, so their minimum storage duration is counted from their last-modified date and early charges may be understated.`,
    );
  if (tiers['position assumed'])
    warnings.push(
      `${tiers['position assumed']} Intelligent-Tiering objects have an access tier but no reference date, so how soon they step down is unknown. See the assumptions, or add the IntelligentTieringReferenceDate field to the inventory.`,
    );
  if (tiers['tier unknown'])
    warnings.push(
      `${tiers['tier unknown']} Intelligent-Tiering objects have no access tier in the inventory. They were treated as unread since their last-modified date; if they are read, the baseline is too low. Add the IntelligentTieringAccessTier and IntelligentTieringReferenceDate fields.`,
    );
  if (tiers['date overruled'])
    warnings.push(
      `${tiers['date overruled']} Intelligent-Tiering objects have a reference date that does not fit their access tier. The tier was used.`,
    );
  if (Math.floor(newest / DAY_MS) > opt.start)
    warnings.push(
      'Some objects are newer than the start date; they are billed from the start date.',
    );
  if (orphans)
    warnings.push(
      `${orphans} keys have no current version in the inventory; their newest version is treated as noncurrent from the start date.`,
    );
  if (locked)
    warnings.push(
      `${locked} object versions are under Object Lock and are not deleted before it ends.`,
    );
  if (frozen)
    warnings.push(`${frozen} objects have PENDING or FAILED replication, so lifecycle skips them.`);
  if (opt.tags && scenarios.some(usesTags) && !opt.inventory.schema.includes('tags'))
    warnings.push(
      `Tag filters were assumed to match ${opt.tags === 'all' ? 'every object' : 'no object'} (--assume-tags ${opt.tags}).`,
    );

  const assumptions = [
    'Estimate at public list prices, before discounts, free tier and tax.',
    'Only objects in the inventory are simulated. New uploads, overwrites and deletions by users are not.',
    'Requests, retrievals, restores and data transfer are excluded, because an inventory does not show access. Reading data back from IA and Glacier classes costs extra.',
    'Every lifecycle action takes effect, and changes the bill, at midnight UTC on the day it becomes eligible.',
    'Volume price tiers are applied to this inventory alone. AWS adds up the whole account.',
  ];
  if (tiers['position assumed'])
    assumptions.push(
      'Intelligent-Tiering objects with a tier but no reference date are assumed to have just entered that tier. This gives the highest baseline cost, and so the largest saving from moving them: up to 30 days at the Frequent Access rate, or 60 at the Infrequent Access rate, may already have passed.',
    );
  if (
    ledgers.some((l) => l.monitored.some((n) => n !== 0)) ||
    scenarios.some((p) =>
      p.rules.some((r) =>
        [...r.transitions, ...r.noncurrentTransitions].some((t) => t.to === 'INTELLIGENT_TIERING'),
      ),
    )
  )
    assumptions.push(
      'Objects in Intelligent-Tiering are assumed never to be read after the start date, so they reach the cheaper tiers after 30 and 90 days. This is the best case.',
    );

  const results = policies.map((policy, i) => {
    const p = priced[i + 1]!;
    const l = ledgers[i + 1]!;
    const rates = comparisonRates(base, p, prices);
    const prefixes: PrefixResult[] = Array.from(groups, ([prefix, g]) => {
      const b = priceUsage(g.usage[0]!, rates, prices);
      const c = priceUsage(g.usage[i + 1]!, rates, prices);
      return { prefix, objects: g.objects, bytes: g.bytes, baseline: b, policy: c, delta: c - b };
    }).sort((a, b) => b.delta - a.delta || (a.prefix < b.prefix ? -1 : 1));
    const delta = p.total - base.total;
    return {
      name: policy.name,
      notes: policy.notes,
      total: p.total,
      delta,
      breakdown: p.breakdown,
      ...compareCumulative(base, p, cal),
      objectsTransitioned: l.objectsTransitioned,
      objectsDeleted: l.objectsDeleted,
      objectsLeftEarly: l.objectsLeftEarly,
      transitionsByClass: Object.fromEntries(
        CLASSES.map((c, k): [string, number] => [
          c,
          l.transitions.subarray(k * l.width, (k + 1) * l.width).reduce((a, n) => a + n, 0),
        ]).filter(([, n]) => n > 0),
      ),
      cumulative: running(p.daily),
      bytesByClass: samples(raw[i + 1]!, opt.days),
      prefixes,
      volumeTierEffect: delta - prefixes.reduce((a, x) => a + x.delta, 0),
      threshold: bins[i + 1] ? suggestThreshold(bins[i + 1]!, rates, prices) : null,
    } satisfies PolicyResult;
  });

  return {
    tool: 'tierforecast',
    version: VERSION,
    generatedAt: new Date(opt.now).toISOString(),
    bucket: opt.inventory.bucket,
    start: cal.date(0),
    end: cal.date(opt.days - 1),
    days: opt.days,
    prices: {
      region: prices.region,
      currency: prices.currency,
      asOf: prices.asOf,
      sources: prices.sources,
    },
    inventory: {
      objects,
      bytes,
      deleteMarkers: stats.deleteMarkers,
      versioned: opt.versioned,
      excluded: Array.from(stats.excluded, ([storageClass, e]) => ({ storageClass, ...e })),
    },
    warnings,
    assumptions,
    baseline: {
      name: baseline.name,
      total: base.total,
      breakdown: base.breakdown,
      cumulative: running(base.daily),
    },
    policies: results,
  };
}

function running(daily: Float64Array): number[] {
  let sum = 0;
  return Array.from(daily, (d) => (sum += d));
}

/** Differences below this fraction of the bill are floating-point noise. */
const NOISE = 1e-9;

export function compareCumulative(
  base: Pick<Priced, 'daily'>,
  policy: Pick<Priced, 'daily'>,
  cal: Pick<Calendar, 'date'>,
): Pick<PolicyResult, 'breakEvenDay' | 'breakEvenDate' | 'peakOverspend'> {
  const b = running(base.daily);
  const p = running(policy.daily);
  const noise = NOISE * Math.max(1e-6, b.at(-1)!, p.at(-1)!);
  let from = 0;
  let peak = 0;
  let peakDay: number | null = null;
  for (let d = 0; d < b.length; d++) {
    const over = p[d]! - b[d]!;
    if (over > noise) {
      from = d + 1;
      if (over > peak) {
        peak = over;
        peakDay = d + 1;
      }
    }
  }
  // Nothing to break even on when the two bills are identical.
  const same = b.every((x, d) => Math.abs(x - p[d]!) <= noise);
  const day = from < b.length && !same ? from + 1 : null;
  return {
    breakEvenDay: day,
    breakEvenDate: day === null ? null : cal.date(day - 1),
    peakOverspend: { amount: peak, day: peakDay },
  };
}

/**
 * The size below which transitions should be skipped: compare, per size band, the bill with
 * the transitions and without them, and keep the cut-off with the lowest total.
 */
export function suggestThreshold(
  bins: { kept: Usage; dropped: Usage }[],
  rates: number[],
  prices: PriceTable,
): Threshold | null {
  let suffix = 0;
  let best = 0;
  let bestBin = bins.length;
  for (let b = bins.length - 1; b >= 0; b--) {
    suffix +=
      priceUsage(bins[b]!.kept, rates, prices) - priceUsage(bins[b]!.dropped, rates, prices);
    if (suffix < best - 1e-9) {
      best = suffix;
      bestBin = b;
    }
  }
  const saves = suffix - best;
  if (saves < 0.01) return null;
  return {
    objectSizeGreaterThan: bestBin === bins.length ? null : SIZE_EDGES[bestBin]! - 1,
    saves,
  };
}

/** Bytes per class about 60 times across the window, always including the first and last day. */
function samples(raw: number[][], days: number): PolicyResult['bytesByClass'] {
  const step = Math.max(1, Math.floor(days / 60));
  const at = new Set<number>([days - 1]);
  for (let d = 0; d < days; d += step) at.add(d);
  return [...at]
    .sort((a, b) => a - b)
    .map((d) => ({
      day: d + 1,
      bytes: Object.fromEntries(
        raw
          .map((row, i): [string, number] => [CLASSES[i] ?? 'EXPIRED', row[d]!])
          .filter(([, n]) => n > 0),
      ),
    }));
}
