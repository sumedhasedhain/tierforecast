import {
  billedBytes,
  CLASSES,
  classIndex,
  DAY_MS,
  GIB,
  idleTier,
  LONGEST_MIN_DAYS,
  METERS,
  meterIndex,
  MIN_DAYS,
  OVERHEAD_STANDARD_BYTES,
  SMALL_OBJECT,
  type Meter,
  type S3Object,
  type StorageClass,
} from './model.ts';
import type { LifecycleEvent } from './lifecycle.ts';
import { tieredCost, type PriceTable } from './prices.ts';

const N_CLASS = CLASSES.length;
const N_METER = METERS.length;
const STANDARD_METER = meterIndex('STANDARD');

// Usage vector: byte-months per meter, early-delete byte-months per class,
// transition requests per destination class, monitored object-months.
const EARLY = N_METER;
const TRANSITIONS = EARLY + N_CLASS;
const MONITORED = TRANSITIONS + N_CLASS;
export const USAGE_LENGTH = MONITORED + 1;
export type Usage = Float64Array;
export const newUsage = (): Usage => new Float64Array(USAGE_LENGTH);

/** Converts day ranges to months, one day of a 31-day month being 1/31 (as the S3 FAQ does). */
export class Calendar {
  readonly start: number;
  readonly days: number;
  /** cumulative[d] = months elapsed after d simulated days. */
  readonly cumulative: Float64Array;
  /** Index of the calendar month each simulated day falls in. */
  readonly monthOf: Int32Array;
  readonly months: string[] = [];

  constructor(start: number, days: number) {
    this.start = start;
    this.days = days;
    const n = days + LONGEST_MIN_DAYS + 1;
    this.cumulative = new Float64Array(n + 1);
    this.monthOf = new Int32Array(n);
    for (let d = 0; d < n; d++) {
      const date = new Date((start + d) * DAY_MS);
      const label = date.toISOString().slice(0, 7);
      if (this.months.at(-1) !== label) this.months.push(label);
      this.monthOf[d] = this.months.length - 1;
      const length = new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
      ).getUTCDate();
      this.cumulative[d + 1] = this.cumulative[d]! + 1 / length;
    }
  }
  between(from: number, to: number): number {
    return this.cumulative[to]! - this.cumulative[from]!;
  }
  date(day: number): string {
    return new Date((this.start + day) * DAY_MS).toISOString().slice(0, 10);
  }
}

/**
 * Bounded-size accumulator for one scenario: a few numbers per simulated day, whatever the
 * number of objects. Byte columns hold exact integers as day-to-day differences.
 */
export class Ledger {
  readonly cal: Calendar;
  readonly width: number;
  /** Object bytes per class, one row per class plus a last row for deleted bytes. */
  readonly raw: Float64Array;
  /** Billed bytes per meter. */
  readonly billed: Float64Array;
  readonly early: Float64Array;
  readonly transitions: Float64Array;
  readonly monitored: Float64Array;
  objectsTransitioned = 0;
  objectsDeleted = 0;
  objectsLeftEarly = 0;

  constructor(cal: Calendar) {
    this.cal = cal;
    this.width = cal.days + 1;
    this.raw = new Float64Array(this.width * (N_CLASS + 1));
    this.billed = new Float64Array(this.width * N_METER);
    this.early = new Float64Array(this.width * N_CLASS);
    this.transitions = new Float64Array(this.width * N_CLASS);
    this.monitored = new Float64Array(this.width);
  }

  /** Bill one object version over the window, adding the same usage to every group in `into`. */
  add(o: S3Object, events: LifecycleEvent[], into: Usage[]): void {
    const end = this.cal.days;
    let cls = o.cls;
    let from = 0;
    // Class-entry date is unknown for objects already tiered; last-modified is the only clue.
    let entered = Math.floor(o.modified / DAY_MS) - this.cal.start;
    let reference = Math.floor((o.intReference ?? o.modified) / DAY_MS) - this.cal.start;
    let fixed = o.intFixedTier;
    let moved = false;
    for (const e of events) {
      if (e.kind === 'marker') continue;
      this.stay(o, cls, from, e.day, reference, fixed, into);
      this.leave(o, cls, entered, e.day, into);
      from = e.day;
      if (e.kind === 'delete') {
        this.span(this.raw, N_CLASS, e.day, end, o.size);
        this.objectsDeleted++;
        if (moved) this.objectsTransitioned++;
        return;
      }
      cls = e.to;
      entered = reference = e.day;
      fixed = undefined;
      moved = true;
      const c = classIndex(cls);
      this.transitions[c * this.width + e.day]! += 1;
      for (const u of into) u[TRANSITIONS + c]! += 1;
    }
    if (moved) this.objectsTransitioned++;
    this.stay(o, cls, from, end, reference, fixed, into);
  }

  private span(table: Float64Array, row: number, from: number, to: number, amount: number): void {
    table[row * this.width + from]! += amount;
    table[row * this.width + to]! -= amount;
  }

  private store(meter: number, from: number, to: number, bytes: number, into: Usage[]): void {
    this.span(this.billed, meter, from, to, bytes);
    const months = this.cal.between(from, to) * bytes;
    for (const u of into) u[meter]! += months;
  }

  private stay(
    o: S3Object,
    cls: StorageClass,
    from: number,
    to: number,
    reference: number,
    fixed: S3Object['intFixedTier'],
    into: Usage[],
  ): void {
    if (to <= from) return;
    this.span(this.raw, classIndex(cls), from, to, o.size);
    const bytes = billedBytes(cls, o.size);
    if (cls !== 'INTELLIGENT_TIERING') {
      this.store(meterIndex(cls), from, to, bytes, into);
      if (cls === 'GLACIER' || cls === 'DEEP_ARCHIVE')
        this.store(STANDARD_METER, from, to, OVERHEAD_STANDARD_BYTES, into);
      return;
    }
    // Split at day 30 and day 90 without access.
    let at = from;
    while (at < to) {
      const tier = idleTier(o.size, at - reference, fixed);
      const boundary = [30, 90].map((d) => reference + d).find((d) => d > at) ?? to;
      const next = Math.min(boundary, to);
      if (tier === 'INT_ARCHIVE' || tier === 'INT_DEEP_ARCHIVE') {
        this.store(meterIndex(tier), at, next, billedBytes('GLACIER', o.size), into);
        this.store(STANDARD_METER, at, next, OVERHEAD_STANDARD_BYTES, into);
      } else this.store(meterIndex(tier), at, next, bytes, into);
      at = next;
    }
    if (o.size >= SMALL_OBJECT) {
      this.span(this.monitored, 0, from, to, 1);
      const months = this.cal.between(from, to);
      for (const u of into) u[MONITORED]! += months;
    }
  }

  /** Leaving a class before its minimum duration is billed as if the object had stayed. */
  private leave(o: S3Object, cls: StorageClass, entered: number, day: number, into: Usage[]): void {
    const remaining = MIN_DAYS[cls] - (day - entered);
    if (remaining <= 0 || MIN_DAYS[cls] === 0) return;
    // An object modified after day 0 cannot owe more than the full minimum.
    const owed = Math.min(remaining, MIN_DAYS[cls]);
    const months = this.cal.between(day, day + owed) * billedBytes(cls, o.size);
    const c = classIndex(cls);
    this.early[c * this.width + day]! += months;
    this.objectsLeftEarly++;
    for (const u of into) u[EARLY + c]! += months;
  }

  /** Object bytes per class for each day, last row deleted bytes. */
  rawByDay(): number[][] {
    return running(this.raw, this.width, N_CLASS + 1);
  }
  billedByDay(): number[][] {
    return running(this.billed, this.width, N_METER);
  }
}

function running(table: Float64Array, width: number, rows: number): number[][] {
  return Array.from({ length: rows }, (_, r) => {
    let sum = 0;
    return Array.from({ length: width - 1 }, (_, d) => (sum += table[r * width + d]!));
  });
}

/** Throws if any day's bytes do not add up to the bytes that came in. */
export function assertConserved(rawByDay: number[][], totalBytes: number): void {
  for (let d = 0; d < rawByDay[0]!.length; d++) {
    let sum = 0;
    for (const row of rawByDay) sum += row[d]!;
    if (sum !== totalBytes || rawByDay.some((row) => row[d]! < 0))
      throw new Error(
        `Internal error: ${sum} bytes on day ${d}, expected ${totalBytes}. Please report this.`,
      );
  }
}

export interface Breakdown {
  storage: number;
  transitions: number;
  minimumDuration: number;
  monitoring: number;
}
export interface Priced {
  total: number;
  breakdown: Breakdown;
  daily: Float64Array;
  /** Average price actually paid per GB-month on each meter; null when unused. */
  averageRate: (number | null)[];
  monthly: { month: string; cost: number }[];
}

export function priceLedger(l: Ledger, prices: PriceTable): Priced {
  const { cal } = l;
  const daily = new Float64Array(cal.days);
  const breakdown: Breakdown = { storage: 0, transitions: 0, minimumDuration: 0, monitoring: 0 };
  const add = (d: number, kind: keyof Breakdown, usd: number): void => {
    daily[d]! += usd;
    breakdown[kind] += usd;
  };
  const averageRate = l.billedByDay().map((bytes, m) => {
    const gb = bytes.map((b, d) => (b / GIB) * cal.between(d, d + 1));
    const perMonth = new Float64Array(cal.months.length);
    gb.forEach((g, d) => (perMonth[cal.monthOf[d]!]! += g));
    const tiers = prices.storagePerGBMonth[METERS[m]!];
    const rate = Array.from(perMonth, (g) => (g > 0 ? tieredCost(tiers, g) / g : 0));
    let usage = 0;
    let cost = 0;
    gb.forEach((g, d) => {
      if (!g) return;
      const usd = g * rate[cal.monthOf[d]!]!;
      usage += g;
      cost += usd;
      add(d, 'storage', usd);
    });
    return usage > 0 ? cost / usage : null;
  });
  let objects = 0;
  for (let d = 0; d < cal.days; d++) {
    CLASSES.forEach((c, i) => {
      const early = l.early[i * l.width + d]!;
      if (early) add(d, 'minimumDuration', (early / GIB) * flatRate(prices, c));
      const n = l.transitions[i * l.width + d]!;
      if (n) add(d, 'transitions', n * requestPrice(prices, c));
    });
    objects += l.monitored[d]!;
    if (objects)
      add(
        d,
        'monitoring',
        (objects / 1000) * prices.monitoringPer1000ObjectMonths * cal.between(d, d + 1),
      );
  }
  const monthly = new Map<string, number>();
  daily.forEach((usd, d) => {
    const month = cal.months[cal.monthOf[d]!]!;
    monthly.set(month, (monthly.get(month) ?? 0) + usd);
  });
  return {
    total: daily.reduce((a, b) => a + b, 0),
    breakdown,
    daily,
    averageRate,
    monthly: Array.from(monthly, ([month, cost]) => ({ month, cost })),
  };
}

// Only classes with a minimum duration get here, and those have a single price tier on AWS.
const flatRate = (p: PriceTable, c: StorageClass): number =>
  c === 'INTELLIGENT_TIERING' ? 0 : p.storagePerGBMonth[c][0]!.price;

const requestPrice = (p: PriceTable, c: StorageClass): number =>
  (p.transitionPer1000 as Partial<Record<StorageClass, number>>)[c]! / 1000;

/** Cost of a usage vector at fixed per-meter rates, used to compare prefixes and sizes. */
export function priceUsage(u: Usage, rates: number[], prices: PriceTable): number {
  let usd = 0;
  for (let m = 0; m < N_METER; m++) usd += (u[m]! / GIB) * rates[m]!;
  CLASSES.forEach((c, i) => {
    if (u[EARLY + i]) usd += (u[EARLY + i]! / GIB) * flatRate(prices, c);
    if (u[TRANSITIONS + i]) usd += u[TRANSITIONS + i]! * requestPrice(prices, c);
  });
  return usd + (u[MONITORED]! / 1000) * prices.monitoringPer1000ObjectMonths;
}

/** One rate per meter: what the baseline paid on average, else the policy, else the first tier. */
export function comparisonRates(base: Priced, policy: Priced, prices: PriceTable): number[] {
  return METERS.map(
    (m: Meter, i) =>
      base.averageRate[i] ?? policy.averageRate[i] ?? prices.storagePerGBMonth[m][0]!.price,
  );
}
