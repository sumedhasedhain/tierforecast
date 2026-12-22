// Storage class facts. Every number here is cited in docs/s3-billing-rules.md.

export const KIB = 1024;
export const GIB = 1024 ** 3;
export const SMALL_OBJECT = 128 * KIB;
/** Maximum S3 object size and maximum lifecycle size filter: 50 TB. */
export const MAX_OBJECT_BYTES = 50 * 1024 ** 4;
export const DAY_MS = 86_400_000;
export const OVERHEAD_ARCHIVE_BYTES = 32 * KIB;
export const OVERHEAD_STANDARD_BYTES = 8 * KIB;

export const CLASSES = [
  'STANDARD',
  'REDUCED_REDUNDANCY',
  'STANDARD_IA',
  'ONEZONE_IA',
  'INTELLIGENT_TIERING',
  'GLACIER_IR',
  'GLACIER',
  'DEEP_ARCHIVE',
] as const;
export type StorageClass = (typeof CLASSES)[number];

/** What AWS puts a separate storage price on. Intelligent-Tiering has one meter per access tier. */
export const METERS = [
  'STANDARD',
  'REDUCED_REDUNDANCY',
  'STANDARD_IA',
  'ONEZONE_IA',
  'INT_FREQUENT',
  'INT_INFREQUENT',
  'INT_ARCHIVE_INSTANT',
  'INT_ARCHIVE',
  'INT_DEEP_ARCHIVE',
  'GLACIER_IR',
  'GLACIER',
  'DEEP_ARCHIVE',
] as const;
export type Meter = (typeof METERS)[number];

export const classIndex = (c: StorageClass): number => CLASSES.indexOf(c);
export const meterIndex = (m: Meter): number => METERS.indexOf(m);

export const isStorageClass = (s: string): s is StorageClass =>
  (CLASSES as readonly string[]).includes(s);

export const MIN_DAYS: Record<StorageClass, number> = {
  STANDARD: 0,
  REDUCED_REDUNDANCY: 0,
  STANDARD_IA: 30,
  ONEZONE_IA: 30,
  INTELLIGENT_TIERING: 0,
  GLACIER_IR: 90,
  GLACIER: 90,
  DEEP_ARCHIVE: 180,
};
export const LONGEST_MIN_DAYS = 180;

export const TARGETS = [
  'STANDARD_IA',
  'ONEZONE_IA',
  'INTELLIGENT_TIERING',
  'GLACIER_IR',
  'GLACIER',
  'DEEP_ARCHIVE',
] as const;
export type TargetClass = (typeof TARGETS)[number];

/**
 * Which transition wins when several fall on the same day (higher wins). S3 picks the cheaper
 * class, except that Intelligent-Tiering beats everything but the two asynchronous archives.
 */
export const PREFERENCE: Record<TargetClass, number> = {
  STANDARD_IA: 1,
  ONEZONE_IA: 2,
  GLACIER_IR: 3,
  INTELLIGENT_TIERING: 4,
  GLACIER: 5,
  DEEP_ARCHIVE: 6,
};

export type IntTier =
  'INT_FREQUENT' | 'INT_INFREQUENT' | 'INT_ARCHIVE_INSTANT' | 'INT_ARCHIVE' | 'INT_DEEP_ARCHIVE';

/** Bytes billed at the class's own rate for one object. */
export function billedBytes(cls: StorageClass, size: number): number {
  switch (cls) {
    case 'STANDARD_IA':
    case 'ONEZONE_IA':
    case 'GLACIER_IR':
      return Math.max(size, SMALL_OBJECT);
    case 'GLACIER':
    case 'DEEP_ARCHIVE':
      return size + OVERHEAD_ARCHIVE_BYTES;
    default:
      return size;
  }
}

/** The documented lifecycle "waterfall". `tier` matters only when leaving Intelligent-Tiering. */
export function canTransition(from: StorageClass, to: TargetClass, tier?: IntTier): boolean {
  switch (from) {
    case 'STANDARD':
      return true;
    case 'STANDARD_IA':
      return to !== 'STANDARD_IA';
    case 'INTELLIGENT_TIERING':
      if (to === 'DEEP_ARCHIVE') return true;
      if (to === 'GLACIER') return tier !== 'INT_DEEP_ARCHIVE';
      if (to === 'GLACIER_IR') return tier !== 'INT_DEEP_ARCHIVE' && tier !== 'INT_ARCHIVE';
      return to === 'ONEZONE_IA' && (tier === 'INT_FREQUENT' || tier === 'INT_INFREQUENT');
    case 'ONEZONE_IA':
    case 'GLACIER_IR':
      return to === 'GLACIER' || to === 'DEEP_ARCHIVE';
    case 'GLACIER':
      return to === 'DEEP_ARCHIVE';
    default:
      return false;
  }
}

/** Access tier of an object nobody reads, `days` after its reference date. */
export function idleTier(size: number, days: number, fixed?: IntTier): IntTier {
  if (fixed) return fixed;
  if (size < SMALL_OBJECT || days < 30) return 'INT_FREQUENT';
  return days < 90 ? 'INT_INFREQUENT' : 'INT_ARCHIVE_INSTANT';
}

export interface S3Object {
  key: string;
  size: number;
  cls: StorageClass;
  /** Last-modified time, epoch milliseconds. */
  modified: number;
  isLatest: boolean;
  isDeleteMarker: boolean;
  /** Replication status PENDING or FAILED: lifecycle leaves the object alone. */
  frozen: boolean;
  /** Object Lock: earliest time a version may be permanently deleted (Infinity = legal hold). */
  lockedUntil: number;
  /** Intelligent-Tiering access tier as the inventory reports it. */
  intTier?: IntTier;
  /** Day from which idle days are counted, epoch ms. */
  intReference?: number;
  /** Set when the object sits in one of the two archive access tiers, which it never leaves idle. */
  intFixedTier?: IntTier;
  tags?: Record<string, string>;
}

const IDLE_RANGE: Partial<Record<IntTier, [number, number]>> = {
  INT_FREQUENT: [0, 29],
  INT_INFREQUENT: [30, 89],
  INT_ARCHIVE_INSTANT: [90, Infinity],
};

/**
 * Make the idle-day count agree with the reported access tier on day `asOf` (days since the
 * epoch). The tier is a fact; the reference date is optional and best-effort, so it only sets
 * the position within the tier. Without it the object is taken to have just entered the tier.
 */
export function placeInTier(
  o: S3Object,
  asOf: number,
): 'known' | 'position assumed' | 'date overruled' | 'tier unknown' {
  if (o.cls !== 'INTELLIGENT_TIERING' || o.size < SMALL_OBJECT) return 'known';
  if (!o.intTier) return o.intReference === undefined ? 'tier unknown' : 'known';
  const range = IDLE_RANGE[o.intTier];
  if (!range) {
    o.intFixedTier = o.intTier;
    return 'known';
  }
  const given = o.intReference;
  const idle = given === undefined ? range[0] : asOf - Math.floor(given / DAY_MS);
  const placed = Math.min(Math.max(idle, range[0]), range[1]);
  if (given !== undefined && placed === idle) return 'known';
  o.intReference = (asOf - placed) * DAY_MS;
  if (given !== undefined) return 'date overruled';
  // The last tier has no next step, so the position makes no difference there.
  return o.intTier === 'INT_ARCHIVE_INSTANT' ? 'known' : 'position assumed';
}

/** An error the user can act on; printed without a stack trace. */
export class UserError extends Error {}
