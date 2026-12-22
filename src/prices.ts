import { readFileSync } from 'node:fs';
import { DAY_MS, METERS, TARGETS, UserError, type Meter, type TargetClass } from './model.ts';

export interface PriceTier {
  upToGB: number | null;
  price: number;
}
export interface PriceTable {
  schemaVersion: 1;
  region: string;
  currency: string;
  /** Date (YYYY-MM-DD) on which the prices were checked against the source. */
  asOf: string;
  sources: string[];
  storagePerGBMonth: Record<Meter, PriceTier[]>;
  transitionPer1000: Record<TargetClass, number>;
  monitoringPer1000ObjectMonths: number;
}

export const STALE_AFTER_DAYS = 90;
const MAX_BYTES = 1_000_000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function readJson(path: string, what: string, maxBytes: number): unknown {
  let text: string;
  try {
    const buf = readFileSync(path);
    if (buf.length > maxBytes)
      throw new UserError(`${what} ${path} is larger than ${maxBytes} bytes.`);
    text = buf.toString('utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(`Cannot read ${what} ${path}: ${(e as NodeJS.ErrnoException).code ?? e}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new UserError(`${what} ${path} is not valid JSON: ${(e as Error).message}`);
  }
}

/** Parse YYYY-MM-DD strictly as midnight UTC. */
export function parseDate(s: string, what: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s)
    throw new UserError(`${what} must be a calendar date written YYYY-MM-DD, got "${s}".`);
  return ms;
}

export function validatePrices(raw: unknown, path: string): PriceTable {
  const fail = (msg: string): never => {
    throw new UserError(`Price table ${path}: ${msg} See docs/price-table.md for the format.`);
  };
  if (!isObject(raw)) return fail('expected a JSON object.');
  if (raw['schemaVersion'] !== 1) fail('schemaVersion must be 1.');
  for (const k of ['region', 'currency', 'asOf'])
    if (typeof raw[k] !== 'string' || !raw[k]) fail(`"${k}" must be a non-empty string.`);
  if (!/^[A-Z]{3}$/.test(raw['currency'] as string)) fail('"currency" must be a code like USD.');
  parseDate(raw['asOf'] as string, `Price table ${path}: "asOf"`);
  const sources = raw['sources'];
  if (!Array.isArray(sources) || !sources.length || !sources.every((s) => typeof s === 'string'))
    fail('"sources" must list at least one source.');
  const price = (v: unknown, name: string): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0
      ? v
      : fail(`${name} must be a number of zero or more.`);
  const storage = isObject(raw['storagePerGBMonth']) ? raw['storagePerGBMonth'] : {};
  for (const m of METERS) {
    const tiers = storage[m];
    if (!Array.isArray(tiers) || !tiers.length)
      return fail(`storagePerGBMonth.${m} must be a non-empty list of tiers.`);
    let previous = 0;
    tiers.forEach((t: unknown, i) => {
      if (!isObject(t)) return fail(`storagePerGBMonth.${m}[${i}] must be an object.`);
      price(t['price'], `storagePerGBMonth.${m}[${i}].price`);
      const last = i === tiers.length - 1;
      if (last !== (t['upToGB'] === null))
        fail(`storagePerGBMonth.${m}: the last tier, and only it, needs "upToGB": null.`);
      if (!last) {
        if (price(t['upToGB'], `storagePerGBMonth.${m}[${i}].upToGB`) <= previous)
          fail(`storagePerGBMonth.${m}: tiers must have increasing "upToGB".`);
        previous = t['upToGB'] as number;
      }
    });
  }
  const transitions = isObject(raw['transitionPer1000']) ? raw['transitionPer1000'] : {};
  for (const t of TARGETS) price(transitions[t], `transitionPer1000.${t}`);
  price(raw['monitoringPer1000ObjectMonths'], 'monitoringPer1000ObjectMonths');
  return raw as unknown as PriceTable;
}

export const loadPrices = (path: string): PriceTable =>
  validatePrices(readJson(path, 'price table', MAX_BYTES), path);

/** A warning when the table is more than 90 days old (or dated in the future), else null. */
export function priceAgeWarning(prices: PriceTable, now: number): string | null {
  const age = Math.floor((now - Date.parse(`${prices.asOf}T00:00:00Z`)) / DAY_MS);
  if (age > STALE_AFTER_DAYS)
    return `Prices are ${age} days old (checked ${prices.asOf}). Compare them with the AWS price list and pass an updated table with --prices.`;
  if (age < -1) return `The price table is dated in the future (${prices.asOf}). Check "asOf".`;
  return null;
}

/** Cost of a month's usage under graduated tiers. */
export function tieredCost(tiers: PriceTier[], gbMonths: number): number {
  let cost = 0;
  let floor = 0;
  for (const t of tiers) {
    const ceil = t.upToGB ?? Infinity;
    if (gbMonths > floor) cost += (Math.min(gbMonths, ceil) - floor) * t.price;
    floor = ceil;
  }
  return cost;
}
