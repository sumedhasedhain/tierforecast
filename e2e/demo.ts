import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const cli = (...args: string[]): string =>
  execFileSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8' });

/** Synthetic inventory and report, made by the real command. */
export function buildReport(): string {
  const dir = '.tmp/e2e';
  if (!existsSync(`${dir}/manifest.json`)) {
    rmSync(dir, { recursive: true, force: true });
    cli('generate', '--out', dir, '--objects', '60000', '--date', '2026-12-01');
  }
  cli(
    'forecast',
    ...['--inventory', `${dir}/manifest.json`, '--html', `${dir}/report.html`],
    ...['--policy', 'examples/archive-everything.json', '--policy', 'examples/size-aware.json'],
  );
  return pathToFileURL(resolve(`${dir}/report.html`)).href;
}
