import type { Report } from './forecast.ts';
import { breakEven, clean, count, money, size, thresholdAdvice, verdict } from './format.ts';

const MAX_PREFIX_ROWS = 10;

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map(
    (r) =>
      '  ' +
      r
        .map((cell, c) => (c ? cell.padStart(widths[c]!) : cell.padEnd(widths[c]!)))
        .join('  ')
        .trimEnd(),
  );
}

export function renderText(r: Report): string {
  const m = (v: number, signed = false): string => money(v, r.prices.currency, signed);
  const out: string[] = [
    `tierforecast ${r.version}: ${count(r.inventory.objects)} objects, ${size(r.inventory.bytes)}${r.bucket ? `, bucket ${clean(r.bucket)}` : ''}`,
    `${r.start} to ${r.end} (${r.days} days), ${r.prices.region} list prices checked ${r.prices.asOf}`,
    '',
    ...table([
      ['', 'Total', 'Difference', 'Storage', 'Transitions', 'Min. duration', 'Monitoring'],
      ...[{ ...r.baseline, delta: null }, ...r.policies].map((p) => [
        clean(p.name),
        m(p.total),
        p.delta === null ? '' : m(p.delta, true),
        m(p.breakdown.storage),
        m(p.breakdown.transitions),
        m(p.breakdown.minimumDuration),
        m(p.breakdown.monitoring),
      ]),
    ]),
  ];
  for (const p of r.policies) {
    out.push('', `${clean(p.name)}: ${verdict(p, r)}`, `  Break-even: ${breakEven(p, r)}`);
    out.push(
      `  ${count(p.objectsTransitioned)} objects transitioned, ${count(p.objectsDeleted)} permanently deleted, ${count(p.objectsLeftEarly)} early-departure charges`,
    );
    const advice = thresholdAdvice(p, r);
    if (advice) out.push(`  ${advice}`);
    for (const n of p.notes) out.push(`  Note: ${clean(n)}`);
    const losing = p.prefixes.filter((x) => x.delta > 0.005);
    out.push(
      losing.length
        ? `  Prefixes that lose money (${losing.length} of ${p.prefixes.length}):`
        : '  No prefix loses money.',
    );
    if (losing.length)
      out.push(
        ...table([
          ['  Prefix', 'Objects', 'Size', 'Baseline', 'Policy', 'Difference'],
          ...losing
            .slice(0, MAX_PREFIX_ROWS)
            .map((x) => [
              `  ${clean(x.prefix)}`,
              count(x.objects),
              size(x.bytes),
              m(x.baseline),
              m(x.policy),
              m(x.delta, true),
            ]),
        ]),
      );
    if (losing.length > MAX_PREFIX_ROWS)
      out.push(`    and ${losing.length - MAX_PREFIX_ROWS} more; see the JSON or HTML report`);
  }
  if (r.warnings.length) out.push('', 'Warnings', ...r.warnings.map((w) => `  ! ${clean(w)}`));
  out.push('', 'Assumptions', ...r.assumptions.map((a) => `  - ${a}`));
  out.push(`  - Prices: ${r.prices.sources.map(clean).join('; ')}`);
  return out.join('\n') + '\n';
}
