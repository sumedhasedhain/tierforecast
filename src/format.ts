import type { Report } from './forecast.ts';
import { SMALL_OBJECT } from './model.ts';
import type { PolicyResult } from './forecast.ts';

/** Keys come from the bucket: drop control and direction-changing characters before printing. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
export const clean = (s: string): string => s.replace(UNSAFE, '\uFFFD');

/** JSON with the same characters written as escapes, which leaves the data unchanged. */
export const safeJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(UNSAFE, (c) =>
    c === '\n' ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

const smallest = (currency: string): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 4 }).format(
    0.0001,
  );

export function money(v: number, currency: string, signed = false): string {
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  const text = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(abs);
  if (!/[1-9]/.test(text)) return abs > 0 ? `under ${smallest(currency)}` : text;
  return (v < 0 ? '-' : signed ? '+' : '') + text;
}

export function size(n: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u && n < 100 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

export const count = (n: number): string => n.toLocaleString('en-US');

export function verdict(p: PolicyResult, r: Report): string {
  const m = (v: number): string => money(v, r.prices.currency);
  if (p.peakOverspend.day === null && p.breakEvenDay === null)
    return `Changes nothing in ${r.days} days`;
  if (m(p.delta).startsWith('under'))
    return `Differs by less than ${m(p.delta).slice(6)} over ${r.days} days`;
  return p.delta <= 0
    ? `Saves ${m(-p.delta)} over ${r.days} days`
    : `Costs ${m(p.delta)} more over ${r.days} days`;
}

export function breakEven(p: PolicyResult, r: Report): string {
  if (p.peakOverspend.day === null)
    return p.breakEvenDay === null ? 'no difference from the baseline' : 'cheaper from day 1';
  const amount = money(p.peakOverspend.amount, r.prices.currency);
  const peak = `${amount.startsWith('under') ? '' : 'up to '}${amount} behind on day ${p.peakOverspend.day}`;
  return p.breakEvenDay === null
    ? `not within ${r.days} days; ${peak}`
    : `day ${p.breakEvenDay} (${p.breakEvenDate}); ${peak}`;
}

export function thresholdAdvice(p: PolicyResult, r: Report): string | null {
  const t = p.threshold;
  if (!t) return null;
  const saves = money(t.saves, r.prices.currency);
  if (t.objectSizeGreaterThan === null)
    return `No size cut-off makes these transitions pay within ${r.days} days. Leaving them out would be ${saves} cheaper.`;
  const note =
    t.objectSizeGreaterThan + 1 < SMALL_OBJECT
      ? ' This filter replaces the default 128 KB minimum.'
      : '';
  return `Transition only objects of ${size(t.objectSizeGreaterThan + 1)} or more: "ObjectSizeGreaterThan": ${t.objectSizeGreaterThan} would be about ${saves} cheaper.${note} Put it on transition rules only, so that expiration still covers small objects.`;
}
