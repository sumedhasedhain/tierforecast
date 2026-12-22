import {
  canTransition,
  DAY_MS,
  idleTier,
  PREFERENCE,
  type S3Object,
  type StorageClass,
  type TargetClass,
} from './model.ts';
import {
  belowDefaultMinimum,
  ruleMatches,
  type Policy,
  type TagAssumption,
  type When,
} from './policy.ts';

/** Days are counted from the first simulated day (0). */
export type LifecycleEvent =
  | { day: number; kind: 'transition'; to: TargetClass }
  | { day: number; kind: 'delete' }
  /** The current version becomes noncurrent under a new delete marker. */
  | { day: number; kind: 'marker' };

export interface Window {
  /** Day number since the epoch of simulated day 0. */
  start: number;
  days: number;
  versioned: boolean;
  tags: TagAssumption;
}

export interface Noncurrent {
  /** When the successor was created, epoch ms. */
  since: number;
  /** Newer noncurrent versions of the same key at the start. */
  newer: number;
  /** Day on which the current version becomes one more newer noncurrent version. */
  markerDay: number | null;
}

/** S3 adds the days, then rounds up to the next midnight UTC. */
export const eligibleDay = (fromMs: number, days: number): number =>
  Math.ceil((fromMs + days * DAY_MS) / DAY_MS);

const PERMANENT_DELETE = 100;
const DELETE_MARKER = 0;

/**
 * Everything the policy does to one object version inside the window, in order.
 * At most one action per day; on the same day a permanent deletion beats a transition,
 * and a transition beats a delete marker.
 */
export function simulateVersion(
  o: S3Object,
  policy: Policy,
  w: Window,
  noncurrent: Noncurrent | null,
): LifecycleEvent[] {
  const events: LifecycleEvent[] = [];
  if (o.frozen || o.isDeleteMarker || !policy.rules.length) return events;
  const rules = policy.rules.filter((r) => ruleMatches(r, o, w.tags));
  if (!rules.length) return events;

  let state = noncurrent;
  let cls: StorageClass = o.cls;
  let intReference = o.intReference ?? o.modified;
  let fixedTier = o.intFixedTier;
  let day = 0;
  let lastTransition = -Infinity;
  const lockedUntil = Math.ceil(o.lockedUntil / DAY_MS) - w.start;

  const due = (a: When, since: number): number =>
    (a.date ?? eligibleDay(since, a.days!)) - w.start;

  while (day < w.days) {
    let bestDay = w.days;
    let bestRank = -1;
    let best: LifecycleEvent | null = null;
    const offer = (at: number, rank: number, make: () => LifecycleEvent): void => {
      if (at < bestDay || (at === bestDay && at < w.days && rank > bestRank)) {
        bestDay = at;
        bestRank = rank;
        best = make();
      }
    };
    /** First day the "keep N newer noncurrent versions" condition holds. */
    const retained = (newer: number): number => {
      if (!state || state.newer >= newer) return 0;
      return state.newer + 1 >= newer && state.markerDay !== null ? state.markerDay : Infinity;
    };

    for (const r of rules) {
      const since = state ? state.since : o.modified;
      for (const t of state ? r.noncurrentTransitions : r.transitions) {
        const eligible = Math.max(due(t, since), retained(t.newer));
        // An action already eligible when an earlier transition ran has lost that conflict.
        if (eligible <= lastTransition) continue;
        const at = Math.max(eligible, day);
        if (at > bestDay || at >= w.days) continue;
        const tier = idleTier(o.size, at + w.start - Math.floor(intReference / DAY_MS), fixedTier);
        if (!canTransition(cls, t.to, tier)) continue;
        if (belowDefaultMinimum(policy, r, o.size, t.to)) continue;
        offer(at, PREFERENCE[t.to], () => ({ day: at, kind: 'transition', to: t.to }));
      }
      const e = state ? r.noncurrentExpiration : r.expiration;
      if (e) {
        const at = Math.max(due(e, since), retained(e.newer), day);
        if (w.versioned && !state)
          offer(at, DELETE_MARKER, () => ({ day: at, kind: 'marker' }));
        else {
          const free = Math.max(at, lockedUntil);
          offer(free, PERMANENT_DELETE, () => ({ day: free, kind: 'delete' }));
        }
      }
    }
    // TypeScript cannot see the assignment made inside offer().
    const chosen = best as LifecycleEvent | null;
    if (!chosen) break;
    events.push(chosen);
    if (chosen.kind === 'delete') break;
    if (chosen.kind === 'transition') {
      cls = chosen.to;
      lastTransition = chosen.day;
      intReference = (chosen.day + w.start) * DAY_MS;
      fixedTier = undefined;
    } else {
      state = { since: (chosen.day + w.start) * DAY_MS, newer: 0, markerDay: null };
    }
    day = chosen.day + 1;
  }
  return events;
}

/**
 * Simulate all versions of one key. `versions` must be ordered newest first, the current
 * version (if any) in front. Returns the events of each version, in the same order.
 */
export function simulateKey(versions: S3Object[], policy: Policy, w: Window): LifecycleEvent[][] {
  const out: LifecycleEvent[][] = [];
  const first = versions[0]!;
  let markerDay: number | null = null;
  let newer = 0;
  versions.forEach((v, i) => {
    if (i === 0 && first.isLatest) {
      const events = simulateVersion(v, policy, w, null);
      markerDay = events.find((e) => e.kind === 'marker')?.day ?? null;
      out.push(events);
      return;
    }
    // A noncurrent version whose successor is missing from the inventory: count from day 0.
    const since = i === 0 ? w.start * DAY_MS : versions[i - 1]!.modified;
    out.push(simulateVersion(v, policy, w, { since, newer, markerDay }));
    newer++;
  });
  return out;
}
