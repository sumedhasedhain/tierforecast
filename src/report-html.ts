import type { PolicyResult, Report } from './forecast.ts';
import { breakEven, clean, count, money, size, thresholdAdvice, verdict } from './format.ts';
import { DAY_MS } from './model.ts';

const MAX_PREFIX_ROWS = 50;
const MAX_LINE_POINTS = 240;

/** Layers of the storage chart from the surface down; similar classes share one layer. */
const LAYERS = [
  { name: 'Deleted', css: 'gone', classes: ['EXPIRED'] },
  { name: 'Standard', css: 'd1', classes: ['STANDARD', 'REDUCED_REDUNDANCY'] },
  { name: 'Infrequent Access', css: 'd2', classes: ['STANDARD_IA', 'ONEZONE_IA'] },
  { name: 'Intelligent-Tiering', css: 'd3', classes: ['INTELLIGENT_TIERING'] },
  { name: 'Glacier Instant Retrieval', css: 'd4', classes: ['GLACIER_IR'] },
  { name: 'Glacier Flexible Retrieval', css: 'd5', classes: ['GLACIER'] },
  { name: 'Glacier Deep Archive', css: 'd6', classes: ['DEEP_ARCHIVE'] },
];

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const esc = (s: string): string => clean(s).replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/** Round tick values covering [lo, hi]. */
export function ticks(lo: number, hi: number): number[] {
  if (hi <= lo) hi = lo + 1;
  const raw = (hi - lo) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw)!;
  const first = Math.floor(lo / step + 1e-9);
  const last = Math.ceil(hi / step - 1e-9);
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
}

const dateOf = (r: Report, day: number): string =>
  new Date(Date.parse(r.start) + (day - 1) * DAY_MS).toISOString().slice(0, 10);

const pct = (v: number): string => `${Math.round(v * 1e4) / 1e2}%`;
const xy = (n: number): number => Math.round(n * 1000) / 1000;

interface Frame {
  r: Report;
  label: string;
  yTicks: number[];
  yText: (v: number) => string;
  body: (x: (day: number) => number, y: (v: number) => number) => string;
  tips: { day: number; text: string }[];
}

/** Plot area as a stretchable SVG; tick labels are HTML, so they keep their size on phones. */
function frame({ r, label, yTicks, yText, body, tips }: Frame): string {
  const lo = yTicks[0]!;
  const hi = yTicks.at(-1)!;
  const x = (day: number): number => (r.days > 1 ? ((day - 1) / (r.days - 1)) * 1000 : 500);
  const y = (v: number): number => ((hi - v) / (hi - lo)) * 300;
  const grid = yTicks
    .map((t) => `<path class="${t === 0 ? 'axis' : 'grid'}" d="M0 ${xy(y(t))}H1000"/>`)
    .join('');
  const hits = tips
    .map((t, i) => {
      const from = i ? (x(tips[i - 1]!.day) + x(t.day)) / 2 : 0;
      const to = i < tips.length - 1 ? (x(t.day) + x(tips[i + 1]!.day)) / 2 : 1000;
      return `<rect class="hit" x="${xy(from)}" y="0" width="${xy(to - from)}" height="300"><title>${esc(t.text)}</title></rect>`;
    })
    .join('');
  const marks =
    r.days < 5 ? [1, r.days] : [0, 0.25, 0.5, 0.75, 1].map((f) => 1 + Math.round(f * (r.days - 1)));
  return `<div class="plot">
<div class="ys" aria-hidden="true">${yTicks.map((t) => `<span style="top:${pct(y(t) / 300)}">${esc(yText(t))}</span>`).join('')}</div>
<svg viewBox="0 0 1000 300" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">${grid}${body(x, y)}${hits}</svg>
<div class="xs" aria-hidden="true">${[...new Set(marks)].map((d) => `<span style="left:${pct(x(d) / 1000)}">${dateOf(r, d)}</span>`).join('')}</div>
</div>`;
}

/**
 * Tables stack when their box is narrower than 88 digits of the font in use (`ch`), so a wider
 * font stacks sooner. Roles are written out because the stacked layout changes `display`, which
 * can drop them.
 */
const table = (caption: string, head: string[], rows: string[][], cls = ''): string =>
  `<div class="scroll" tabindex="0" role="region" aria-label="${esc(caption)}"><table role="table" class="${cls}"><caption>${esc(caption)}</caption><thead role="rowgroup"><tr role="row">${head
    .map((h) => `<th role="columnheader" scope="col">${esc(h)}</th>`)
    .join('')}</tr></thead><tbody role="rowgroup">${rows
    .map(
      (row) =>
        `<tr role="row">${row
          .map((c, i) =>
            i
              ? `<td role="cell" data-label="${esc(head[i]!)}">${c}</td>`
              : `<th role="rowheader" scope="row">${c}</th>`,
          )
          .join('')}</tr>`,
    )
    .join('')}</tbody></table></div>`;

function differenceChart(r: Report): string {
  const m = (v: number): string => money(v, r.prices.currency, true);
  const step = Math.max(1, Math.ceil(r.days / MAX_LINE_POINTS));
  const days: number[] = [];
  for (let d = 1; d < r.days; d += step) days.push(d);
  days.push(r.days);
  const lines = r.policies.map((p) => ({
    p,
    diff: days.map((d) => p.cumulative[d - 1]! - r.baseline.cumulative[d - 1]!),
  }));
  const all = lines.flatMap((l) => l.diff).concat(0);
  const yTicks = ticks(Math.min(...all), Math.max(...all));
  const every = Math.max(1, Math.ceil(days.length / 60));
  const shown = days
    .map((d, i) => ({ d, i }))
    .filter(({ i }) => i % every === 0 || i === days.length - 1);
  const chart = frame({
    r,
    label: `Cumulative cost difference from ${r.baseline.name} over ${r.days} days. ${r.policies
      .map((p) => `${p.name} ends at ${m(p.delta)}`)
      .join('; ')}.`,
    yTicks,
    yText: (v) =>
      new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: r.prices.currency,
        notation: 'compact',
        maximumSignificantDigits: 3,
      }).format(v),
    body: (x, y) =>
      lines
        .map(
          ({ diff }, s) =>
            `<path class="line s${s + 1}" d="M${diff.map((v, i) => `${xy(x(days[i]!))} ${xy(y(v))}`).join('L')}"/>`,
        )
        .join(''),
    tips: shown.map(({ d, i }) => ({
      day: d,
      text: `${dateOf(r, d)} (day ${d})\n${lines.map((l) => `${l.p.name}: ${m(l.diff[i]!)}`).join('\n')}`,
    })),
  });
  const legend =
    lines.length > 1
      ? `<ul class="legend">${lines.map((l, s) => `<li><span class="key s${s + 1}"></span>${esc(l.p.name)}</li>`).join('')}</ul>`
      : '';
  const rows = shown
    .filter((_, i) => i % 5 === 0 || i === shown.length - 1)
    .map(({ d, i }) => [`${dateOf(r, d)}`, String(d), ...lines.map((l) => m(l.diff[i]!))]);
  return `<section><h2>Running difference from “${esc(r.baseline.name)}”</h2>
<p class="sub">Above zero the policy has cost more so far. Below zero it has saved money.</p>
${legend}${chart}
<details><summary>Show as a table</summary>${table('Cumulative difference by date', ['Date', 'Day', ...lines.map((l) => l.p.name)], rows)}</details></section>`;
}

function strata(r: Report, p: PolicyResult): string {
  const at = p.bytesByClass.map((s) => ({
    day: s.day,
    layers: LAYERS.map((l) => l.classes.reduce((a, c) => a + (s.bytes[c] ?? 0), 0)),
  }));
  const used = LAYERS.map((l, i) => ({ ...l, i })).filter(({ i }) => at.some((s) => s.layers[i]));
  const total = r.inventory.bytes || 1;
  const share = (v: number): string => `${((v / total) * 100).toFixed(1)}%`;
  const last = at.at(-1)!;
  const chart = frame({
    r,
    label: `Share of today's bytes by storage class under ${p.name}. On the last day: ${used
      .map((l) => `${l.name} ${share(last.layers[l.i]!)}`)
      .join(', ')}.`,
    yTicks: [0, 25, 50, 75, 100],
    yText: (v) => `${v}%`,
    body: (x, y) =>
      used
        .map(({ css, i }) => {
          // Depth grows downwards: everything below this layer has a higher index.
          const below = at.map((s) => s.layers.slice(i + 1).reduce((a, b) => a + b, 0) / total);
          const top = at.map((s, k) => below[k]! + s.layers[i]! / total);
          const pt = (v: number, k: number): string => `${xy(x(at[k]!.day))} ${xy(y(v * 100))}`;
          return `<path class="layer ${css}" d="M${top.map(pt).join('L')}L${below.map(pt).reverse().join('L')}Z"/>`;
        })
        .join(''),
    tips: at.map((s) => ({
      day: s.day,
      text: `${dateOf(r, s.day)} (day ${s.day})\n${used.map((l) => `${l.name}: ${size(s.layers[l.i]!)} (${share(s.layers[l.i]!)})`).join('\n')}`,
    })),
  });
  return `<h3>Where today’s ${size(r.inventory.bytes)} will be</h3>
<ul class="legend">${used.map((l) => `<li><span class="swatch ${l.css}"></span>${l.name} <b>${share(last.layers[l.i]!)}</b></li>`).join('')}</ul>
<p class="sub">Shares in the legend are for the last day, ${r.end}.</p>
${chart}
<details><summary>Show as a table</summary>${table(
    `Bytes by storage class, ${p.name}`,
    ['Date', ...used.map((l) => l.name)],
    at
      .filter((_, i) => i % 5 === 0 || i === at.length - 1)
      .map((s) => [dateOf(r, s.day), ...used.map((l) => size(s.layers[l.i]!))]),
  )}</details>`;
}

function prefixes(r: Report, p: PolicyResult): string {
  const m = (v: number, signed = false): string => money(v, r.prices.currency, signed);
  const rows = p.prefixes.filter((x, i) => i < MAX_PREFIX_ROWS || x.delta > 0).slice(0, 200);
  const max = Math.max(...rows.map((x) => Math.abs(x.delta)), Number.MIN_VALUE);
  const losing = p.prefixes.filter((x) => x.delta > 0.005).length;
  const body = rows.map((x) => {
    const w = pct((Math.abs(x.delta) / max) * 0.5);
    return [
      `<code>${esc(x.prefix)}</code>`,
      m(x.delta, true),
      count(x.objects),
      size(x.bytes),
      m(x.baseline),
      m(x.policy),
      Math.abs(x.delta) > 0.005
        ? `<span class="bar ${x.delta > 0 ? 'more' : 'less'}" style="--w:${w}"></span>`
        : '',
    ];
  });
  if (Math.abs(p.volumeTierEffect) > 0.005)
    body.push(['Volume price steps', m(p.volumeTierEffect, true), '', '', '', '', '']);
  const hidden = p.prefixes.length - rows.length;
  return `<h3>${losing ? `${losing} of ${p.prefixes.length} prefixes lose money` : 'No prefix loses money'}</h3>
${table(
  `Cost by prefix, ${p.name}`,
  ['Prefix', 'Difference', 'Objects', 'Size', r.baseline.name, 'Policy', 'Saves | costs'],
  body,
  'prefixes',
)}${hidden > 0 ? `<p class="sub">${count(hidden)} more prefixes are in the JSON output.</p>` : ''}`;
}

function policySection(r: Report, p: PolicyResult): string {
  const advice = thresholdAdvice(p, r);
  const moves = Object.entries(p.transitionsByClass)
    .map(([c, n]) => `${count(n)} to ${c}`)
    .join(', ');
  return `<section class="policy"><h2>${esc(p.name)}</h2>
<p class="verdict">${esc(verdict(p, r))}</p>
<dl><div><dt>Break-even</dt><dd>${esc(breakEven(p, r))}</dd></div>
<div><dt>Transition requests</dt><dd>${esc(moves || 'none')}</dd></div>
<div><dt>Permanently deleted</dt><dd>${count(p.objectsDeleted)} objects</dd></div>
<div><dt>Left a class before its minimum duration</dt><dd>${count(p.objectsLeftEarly)} times, ${money(p.breakdown.minimumDuration, r.prices.currency)}</dd></div></dl>
${advice ? `<p class="advice"><b>Size threshold.</b> ${esc(advice)}</p>` : ''}
${p.notes.length ? `<ul>${p.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
${strata(r, p)}
${prefixes(r, p)}</section>`;
}

const CSS = `
:root{color-scheme:light;--page:#f6f8fa;--card:#fff;--ink:#17212b;--soft:#55616d;--line:#e1e6eb;--axis:#8b98a5;
--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--s5:#ee7fac;
--d1:#84b9f3;--d2:#519ced;--d3:#257de0;--d4:#1b64be;--d5:#0f4a96;--d6:#0b2f63;--gone:#d5dae0;--more:#c2410c;--less:#1b64be;--note:#fff6e5;--noteline:#b86e00}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--page:#0d1116;--card:#191919;--ink:#efefef;--soft:#a7b0b9;--line:#30363d;--axis:#76808a;
--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;
--d1:#cce3fd;--d2:#9dc8f7;--d3:#6aabf1;--d4:#338ced;--d5:#2370cd;--d6:#1757ac;--gone:#3b424a;--more:#f18a59;--less:#6aabf1;--note:#2b2214;--noteline:#fbb315}}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1040px;margin:0 auto;padding:24px 20px 48px}h1{font-size:1.6rem;line-height:1.2;margin:0 0 4px;overflow-wrap:anywhere}h2{font-size:1.2rem;margin:0 0 4px;overflow-wrap:anywhere}h3{font-size:1rem;margin:28px 0 8px}
section{background:var(--card);border-top:3px solid var(--d4);padding:20px;margin:20px 0}.sub,header p{color:var(--soft);margin:0 0 12px;font-size:.92rem}
.verdict{font-size:1.5rem;font-weight:650;margin:0 0 12px}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px 24px;margin:0 0 16px}dt{color:var(--soft);font-size:.85rem}dd{margin:0}
.advice,.warn{background:var(--note);border-left:4px solid var(--noteline);padding:10px 14px;margin:0 0 12px;overflow-wrap:anywhere}.warn ul{margin:4px 0;padding-left:20px}
.scroll{overflow-x:auto;container-type:inline-size}table{border-collapse:collapse;width:100%;font-size:.92rem;font-variant-numeric:tabular-nums}caption{text-align:left;color:var(--soft);font-size:.85rem;padding:0 0 6px}
th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}th:first-child{text-align:left;padding-left:0}thead th{color:var(--soft);font-weight:600;white-space:normal;vertical-align:bottom}tbody th{font-weight:500}
code{font:.92em ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;display:inline-block;min-width:7.5em;max-width:32em}
.prefixes td:last-child{min-width:140px}.prefixes th:last-child{text-align:center}.bar{display:block;position:relative;height:12px;background:linear-gradient(var(--axis),var(--axis)) 50%/1px 100% no-repeat}
.bar::before{content:"";position:absolute;top:0;height:12px;width:max(4px,var(--w))}.bar.more::before{left:50%;background:var(--more);border-radius:0 4px 4px 0}.bar.less::before{right:50%;background:var(--less);border-radius:4px 0 0 4px}
.plot{position:relative;margin:12px 0 34px 64px;height:260px}.plot svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.ys span{position:absolute;right:calc(100% + 8px);transform:translateY(-50%);font-size:.78rem;color:var(--soft);font-variant-numeric:tabular-nums;white-space:nowrap}
.xs span{position:absolute;top:calc(100% + 8px);transform:translateX(-50%);font-size:.78rem;color:var(--soft);white-space:nowrap}.xs span:first-child{transform:none}.xs span:last-child{transform:translateX(-100%)}
svg path{vector-effect:non-scaling-stroke}.grid{stroke:var(--line);stroke-width:1}.axis{stroke:var(--axis);stroke-width:1}
.line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.hit{fill:transparent}.hit:hover{fill:var(--ink);fill-opacity:.08}
.layer{stroke:var(--card);stroke-width:2}
${[1, 2, 3, 4, 5].map((i) => `.line.s${i}{stroke:var(--s${i})}.key.s${i}{background:var(--s${i})}`).join('')}
${LAYERS.map(({ css }) => `.layer.${css}{fill:var(--${css})}.swatch.${css}{background:var(--${css})}`).join('')}
.legend{list-style:none;display:flex;flex-wrap:wrap;gap:4px 18px;padding:0;margin:0 0 8px;font-size:.9rem}.legend span{display:inline-block;margin-right:7px;vertical-align:middle}.key{width:18px;height:3px}.swatch{width:12px;height:12px;border-radius:2px}
summary{cursor:pointer;color:var(--soft);padding:6px 0}:focus-visible{outline:3px solid var(--s1);outline-offset:2px}
footer{color:var(--soft);font-size:.9rem;overflow-wrap:anywhere}footer h2{color:var(--ink);font-size:1rem}
@container (max-width:88ch){table,caption,tbody,tr,tbody th,td{display:block}thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
tbody tr{border-bottom:1px solid var(--axis);padding:8px 0}tbody th{border:0;padding:2px 0;white-space:normal;overflow-wrap:anywhere;font-weight:650}
td{display:flex;justify-content:space-between;gap:16px;border:0;padding:2px 0;white-space:normal;overflow-wrap:anywhere}td::before{content:attr(data-label);color:var(--soft);text-align:left;white-space:nowrap}td:empty{display:none}
.bar{flex:1;max-width:240px;align-self:center}}
@media(max-width:600px){main{padding:16px 12px 40px}section{padding:16px 14px}.plot{margin-left:52px;height:220px}.xs span:nth-child(even){display:none}.verdict{font-size:1.25rem}}
@media print{body{background:#fff}section{break-inside:avoid-page}}
@media(forced-colors:active){.bar::before,.swatch,.key,.layer,.line{forced-color-adjust:none}}`;

/** One file, no scripts, no external requests (enforced by its own CSP). */
export function renderHtml(r: Report): string {
  const m = (v: number, signed = false): string => money(v, r.prices.currency, signed);
  const b = r.baseline;
  const title = `Lifecycle forecast${r.bucket ? ` for ${r.bucket}` : ''}`;
  const costs = [{ ...b, delta: null }, ...r.policies].map((p) => [
    esc(p.name),
    m(p.total),
    p.delta === null ? '' : m(p.delta, true),
    m(p.breakdown.storage),
    m(p.breakdown.transitions),
    m(p.breakdown.minimumDuration),
    m(p.breakdown.monitoring),
  ]);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(title)}</title><style>${CSS}</style></head><body><main>
<header><h1>${esc(title)}</h1>
<p>${count(r.inventory.objects)} objects, ${size(r.inventory.bytes)}. Simulated ${r.start} to ${r.end} (${r.days} days) at ${esc(r.prices.region)} list prices checked on ${esc(r.prices.asOf)}. An estimate, not a bill.</p></header>
${r.warnings.length ? `<div class="warn" role="note"><b>Check before relying on this</b><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
<section><h2>Cost over ${r.days} days</h2>
${table('Total and its parts, by policy', ['Policy', 'Total', 'Difference', 'Storage', 'Transition requests', 'Minimum duration', 'Monitoring'], costs)}</section>
${differenceChart(r)}
${r.policies.map((p) => policySection(r, p)).join('\n')}
<footer><h2>Assumptions</h2><ul>${r.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
<h2>Prices</h2><p>${esc(r.prices.region)}, ${esc(r.prices.currency)}, checked ${esc(r.prices.asOf)}. Source: ${r.prices.sources.map(esc).join('; ')}</p>
<p>Made by tierforecast ${esc(r.version)} on ${esc(r.generatedAt.slice(0, 10))}.</p></footer>
</main></body></html>
`;
}
