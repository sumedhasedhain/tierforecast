import {
  DAY_MS,
  MAX_OBJECT_BYTES,
  MIN_DAYS,
  SMALL_OBJECT,
  TARGETS,
  UserError,
  type S3Object,
  type TargetClass,
} from './model.ts';
import { readJson } from './prices.ts';

export interface When {
  /** Days after creation (or after becoming noncurrent). */
  days?: number;
  /** Absolute day number since the epoch, UTC. */
  date?: number;
}
export interface TransitionAction extends When {
  to: TargetClass;
  newer: number;
}
export interface ExpireAction extends When {
  newer: number;
}
export interface Rule {
  id: string;
  prefix: string;
  tags: { key: string; value: string }[];
  greaterThan: number;
  lessThan: number;
  hasSizeFilter: boolean;
  transitions: TransitionAction[];
  expiration?: ExpireAction;
  noncurrentTransitions: TransitionAction[];
  noncurrentExpiration?: ExpireAction;
}
export interface Policy {
  name: string;
  /** Enabled rules only. */
  rules: Rule[];
  /** Before September 2024, and by choice since, small objects may go to the two archives. */
  smallObjects: 'all_storage_classes_128K' | 'varies_by_storage_class';
  notes: string[];
}

export type TagAssumption = 'all' | 'none' | undefined;

const MAX_POLICY_BYTES = 5_000_000;
type Json = Record<string, unknown>;

export const emptyPolicy = (name: string): Policy => ({
  name,
  rules: [],
  smallObjects: 'all_storage_classes_128K',
  notes: [],
});

export const loadPolicy = (path: string, name: string): Policy =>
  parsePolicy(readJson(path, 'lifecycle configuration', MAX_POLICY_BYTES), name);

/** Parse the JSON used by `aws s3api put-/get-bucket-lifecycle-configuration`. */
export function parsePolicy(raw: unknown, name: string): Policy {
  const bad = (msg: string): never => {
    throw new UserError(`Lifecycle configuration "${name}": ${msg}`);
  };
  const obj = (v: unknown, at: string, allowed: string[]): Json => {
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      return bad(`${at} must be an object.`);
    for (const k of Object.keys(v))
      if (!allowed.includes(k))
        bad(`${at} has an unknown field "${k}". Allowed: ${allowed.join(', ')}.`);
    return v as Json;
  };
  const list = (v: unknown, at: string): unknown[] =>
    v === undefined ? [] : Array.isArray(v) ? v : bad(`${at} must be a list.`);
  const int = (v: unknown, at: string, min: number, max: number): number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
      ? v
      : bad(`${at} must be a whole number from ${min} to ${max}.`);
  const str = (v: unknown, at: string): string =>
    typeof v === 'string' ? v : bad(`${at} must be a string.`);

  // `aws ... put-bucket-lifecycle-configuration --cli-input-json` wraps the configuration.
  let top = raw as Json;
  if (typeof raw === 'object' && raw !== null && 'LifecycleConfiguration' in raw) {
    const outer = raw as Json;
    top = {
      ...(outer['LifecycleConfiguration'] as Json),
      TransitionDefaultMinimumObjectSize: outer['TransitionDefaultMinimumObjectSize'],
    };
  }
  top = obj(top, 'the file', ['Rules', 'TransitionDefaultMinimumObjectSize']);
  const small = top['TransitionDefaultMinimumObjectSize'] ?? 'all_storage_classes_128K';
  if (small !== 'all_storage_classes_128K' && small !== 'varies_by_storage_class')
    return bad(
      'TransitionDefaultMinimumObjectSize must be all_storage_classes_128K or varies_by_storage_class.',
    );
  if (!Array.isArray(top['Rules'])) bad('"Rules" must be a list (AWS CLI JSON format, not XML).');
  const rawRules = top['Rules'] as unknown[];
  if (rawRules.length > 1000) bad('S3 allows at most 1,000 rules.');

  const notes = new Set<string>();
  const ids = new Set<string>();
  const rules: Rule[] = [];

  const when = (o: Json, at: string, minDays: number): When => {
    if ((o['Days'] === undefined) === (o['Date'] === undefined))
      bad(`${at} needs exactly one of Days or Date.`);
    if (o['Days'] !== undefined)
      return { days: int(o['Days'], `${at}.Days`, minDays, 2 ** 31 - 1) };
    const s = str(o['Date'], `${at}.Date`);
    const ms = /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s) : NaN;
    if (Number.isNaN(ms)) bad(`${at}.Date must be an ISO 8601 date.`);
    if (ms % DAY_MS !== 0) bad(`${at}.Date must be midnight UTC.`);
    return { date: ms / DAY_MS };
  };
  const target = (v: unknown, at: string): TargetClass =>
    (TARGETS as readonly unknown[]).includes(v)
      ? (v as TargetClass)
      : bad(`${at}.StorageClass must be one of ${TARGETS.join(', ')}.`);

  rawRules.forEach((r, i) => {
    const o = obj(r, `Rules[${i}]`, [
      'ID',
      'Status',
      'Filter',
      'Prefix',
      'Transitions',
      'Expiration',
      'NoncurrentVersionTransitions',
      'NoncurrentVersionExpiration',
      'AbortIncompleteMultipartUpload',
    ]);
    const id = o['ID'] === undefined ? `rule-${i + 1}` : str(o['ID'], `Rules[${i}].ID`);
    const at = `rule "${id}"`;
    if (id.length > 255) bad(`Rules[${i}].ID is longer than 255 characters.`);
    if (ids.has(id)) bad(`${at} appears twice; IDs must be unique.`);
    ids.add(id);
    if (o['Status'] !== 'Enabled' && o['Status'] !== 'Disabled')
      bad(`${at}: Status must be Enabled or Disabled.`);
    if ((o['Filter'] === undefined) === (o['Prefix'] === undefined))
      bad(`${at} needs exactly one of Filter or the older Prefix.`);

    // Filter: exactly one predicate, or And with several.
    const fields = ['Prefix', 'Tag', 'ObjectSizeGreaterThan', 'ObjectSizeLessThan', 'And'];
    let f: Json =
      o['Filter'] === undefined ? { Prefix: o['Prefix'] } : obj(o['Filter'], at, fields);
    if (Object.keys(f).length > 1) bad(`${at}: put several filter conditions inside "And".`);
    if (f['And'] !== undefined)
      f = obj(f['And'], `${at} And`, [
        'Prefix',
        'Tags',
        'ObjectSizeGreaterThan',
        'ObjectSizeLessThan',
      ]);
    const tags = [
      ...(f['Tag'] === undefined ? [] : [f['Tag']]),
      ...list(f['Tags'], `${at} Tags`),
    ].map((t) => {
      const tag = obj(t, `${at} tag`, ['Key', 'Value']);
      return {
        key: str(tag['Key'], `${at} tag Key`),
        value: tag['Value'] === undefined ? '' : str(tag['Value'], `${at} tag Value`),
      };
    });
    if (new Set(tags.map((t) => t.key)).size !== tags.length)
      bad(`${at}: each tag key may appear once.`);
    const gt = f['ObjectSizeGreaterThan'];
    const lt = f['ObjectSizeLessThan'];
    const greaterThan =
      gt === undefined ? -1 : int(gt, `${at} ObjectSizeGreaterThan`, 0, MAX_OBJECT_BYTES);
    const lessThan =
      lt === undefined ? Infinity : int(lt, `${at} ObjectSizeLessThan`, 1, MAX_OBJECT_BYTES);
    if (greaterThan >= lessThan)
      bad(`${at}: ObjectSizeGreaterThan must be less than ObjectSizeLessThan.`);

    const newer = (a: Json, where: string): number => {
      if (a['NewerNoncurrentVersions'] === undefined) return 0;
      if (o['Filter'] === undefined) bad(`${where}: NewerNoncurrentVersions requires a Filter.`);
      return int(a['NewerNoncurrentVersions'], `${where}.NewerNoncurrentVersions`, 1, 100);
    };
    const transitions = list(o['Transitions'], `${at} Transitions`).map((t, j) => {
      const where = `${at} Transitions[${j}]`;
      const a = obj(t, where, ['Days', 'Date', 'StorageClass']);
      return { ...when(a, where, 0), to: target(a['StorageClass'], where), newer: 0 };
    });
    const noncurrentTransitions = list(
      o['NoncurrentVersionTransitions'],
      `${at} NoncurrentVersionTransitions`,
    ).map((t, j) => {
      const where = `${at} NoncurrentVersionTransitions[${j}]`;
      const a = obj(t, where, ['NoncurrentDays', 'StorageClass', 'NewerNoncurrentVersions']);
      return {
        days: int(a['NoncurrentDays'], `${where}.NoncurrentDays`, 0, 2 ** 31 - 1),
        to: target(a['StorageClass'], where),
        newer: newer(a, where),
      };
    });
    checkMinimumDurations(transitions, at, bad);
    checkMinimumDurations(noncurrentTransitions, at, bad);

    const rule: Rule = {
      id,
      prefix: f['Prefix'] === undefined ? '' : str(f['Prefix'], `${at} Prefix`),
      tags,
      greaterThan,
      lessThan,
      hasSizeFilter: gt !== undefined || lt !== undefined,
      transitions,
      noncurrentTransitions,
    };
    let actions = transitions.length + noncurrentTransitions.length;
    if (o['Expiration'] !== undefined) {
      actions++;
      const where = `${at} Expiration`;
      const e = obj(o['Expiration'], where, ['Days', 'Date', 'ExpiredObjectDeleteMarker']);
      if (e['ExpiredObjectDeleteMarker'] !== undefined) {
        if (e['Days'] !== undefined || e['Date'] !== undefined)
          bad(`${where}: ExpiredObjectDeleteMarker cannot be combined with Days or Date.`);
        notes.add('ExpiredObjectDeleteMarker is accepted but has no modelled cost effect.');
      } else rule.expiration = { ...when(e, where, 1), newer: 0 };
    }
    if (o['NoncurrentVersionExpiration'] !== undefined) {
      actions++;
      const where = `${at} NoncurrentVersionExpiration`;
      const e = obj(o['NoncurrentVersionExpiration'], where, [
        'NoncurrentDays',
        'NewerNoncurrentVersions',
      ]);
      rule.noncurrentExpiration = {
        days: int(e['NoncurrentDays'], `${where}.NoncurrentDays`, 1, 2 ** 31 - 1),
        newer: newer(e, where),
      };
    }
    if (o['AbortIncompleteMultipartUpload'] !== undefined) {
      actions++;
      notes.add(
        'AbortIncompleteMultipartUpload is ignored: S3 Inventory does not list incomplete uploads.',
      );
    }
    if (!actions) bad(`${at} has no action.`);
    if (o['Status'] === 'Enabled') rules.push(rule);
    else notes.add(`Rule "${id}" is Disabled and was skipped.`);
  });
  return { name, rules, smallObjects: small, notes: [...notes] };
}

/** S3 rejects one rule that leaves a class before that class's minimum duration. */
function checkMinimumDurations(
  transitions: TransitionAction[],
  at: string,
  bad: (m: string) => never,
): void {
  const byDays = transitions.filter((t) => t.days !== undefined);
  byDays.sort((a, b) => a.days! - b.days!);
  for (let i = 1; i < byDays.length; i++) {
    const [a, b] = [byDays[i - 1]!, byDays[i]!];
    const min = MIN_DAYS[a.to];
    if (b.days! - a.days! < min)
      bad(
        `${at} moves objects to ${a.to} at day ${a.days} and to ${b.to} at day ${b.days}. ${a.to} has a ${min}-day minimum, so S3 rejects this in one rule: use day ${a.days! + min} or later.`,
      );
  }
}

export const usesTags = (p: Policy): boolean => p.rules.some((r) => r.tags.length > 0);

export const actsOnNoncurrent = (p: Policy): boolean =>
  p.rules.some((r) => r.noncurrentTransitions.length || r.noncurrentExpiration);

/** Same policy with every transition removed: isolates what the transitions themselves cost. */
export const withoutTransitions = (p: Policy): Policy => ({
  ...p,
  rules: p.rules.map((r) => ({ ...r, transitions: [], noncurrentTransitions: [] })),
});

export function ruleMatches(rule: Rule, o: S3Object, assume: TagAssumption): boolean {
  if (o.size <= rule.greaterThan || o.size >= rule.lessThan) return false;
  if (!o.key.startsWith(rule.prefix)) return false;
  if (!rule.tags.length) return true;
  if (!o.tags) return assume === 'all';
  for (const t of rule.tags) if (o.tags[t.key] !== t.value) return false;
  return true;
}

/** The default 128 KB floor. Any size filter in the rule replaces it. */
export function belowDefaultMinimum(
  policy: Policy,
  rule: Rule,
  size: number,
  to: TargetClass,
): boolean {
  if (size >= SMALL_OBJECT || rule.hasSizeFilter) return false;
  return policy.smallObjects === 'varies_by_storage_class'
    ? to !== 'GLACIER' && to !== 'DEEP_ARCHIVE'
    : true;
}
