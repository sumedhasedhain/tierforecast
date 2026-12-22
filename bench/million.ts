// One million synthetic objects: time and peak memory of the whole command.
// Usage: node bench/million.ts [objects] [--versions]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const objects = process.argv[2] ?? '1000000';
const dir = mkdtempSync(join(tmpdir(), 'tierforecast-bench-'));
const node = (code: string[]): string => {
  const r = spawnSync(process.execPath, code, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout + r.stderr;
};
try {
  const versions = process.argv.includes('--versions') ? ['--versions'] : [];
  node([
    'src/cli.ts',
    'generate',
    '--out',
    dir,
    '--objects',
    objects,
    '--date',
    '2026-12-01',
    ...versions,
  ]);
  const report = `process.on('exit',()=>process.stderr.write('\\nPeak memory: '+Math.round(process.resourceUsage().maxRSS/1024)+' MiB\\n'))`;
  const started = performance.now();
  const out = node([
    '--import',
    `data:text/javascript,${encodeURIComponent(report)}`,
    'src/cli.ts',
    'forecast',
    '--inventory',
    join(dir, 'manifest.json'),
    '--policy',
    'examples/archive-everything.json',
    '--policy',
    'examples/size-aware.json',
  ]);
  console.log(out.split('\n')[0]);
  console.log(`Time: ${((performance.now() - started) / 1000).toFixed(1)} s for two policies`);
  console.log(out.match(/Peak memory: .*/)?.[0]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
