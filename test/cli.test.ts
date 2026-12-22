import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Report } from '../src/forecast.ts';
import { SCHEMA, tempDir } from './helpers.ts';

const cli = (...args: string[]): { status: number | null; stdout: string; stderr: string } =>
  spawnSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8' });

test('generate then forecast to text, JSON and HTML', () => {
  const dir = tempDir();
  const inv = join(dir, 'inv');
  const make = cli(
    'generate',
    '--out',
    inv,
    '--objects',
    '2000',
    '--date',
    '2026-12-01',
    '--versions',
  );
  assert.equal(make.status, 0, make.stderr);
  assert.equal(cli('generate', '--out', inv).status, 1, 'does not overwrite');
  const manifest = join(inv, 'manifest.json');
  const [json, html] = [join(dir, 'r.json'), join(dir, 'r.html')];
  const args = ['forecast', '--inventory', manifest, '--days', '120'];
  const policy = 'examples/versions-cleanup.json';
  const r = cli(...args, '--policy', policy, '--policy', policy, '--json', json, '--html', html);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /versions-cleanup \(2\): Saves/);
  const report = JSON.parse(readFileSync(json, 'utf8')) as Report;
  assert.equal(report.days, 120);
  assert.equal(report.start, '2026-12-01');
  assert.ok(report.inventory.objects > 2000 && report.inventory.versioned);
  assert.match(readFileSync(html, 'utf8'), /^<!doctype html>/);
  // Compared with itself as the baseline, a policy changes nothing.
  const same = cli(...args, '--policy', policy, '--baseline', policy, '--json', '-');
  const self = JSON.parse(same.stdout) as Report;
  assert.equal(self.policies[0]!.delta, 0);
  assert.equal(self.policies[0]!.breakEvenDay, null);
});

test('the same seed gives the same inventory', () => {
  const bytes = [1, 2].map(() => {
    const dir = join(tempDir(), 'i');
    cli('generate', '--out', dir, '--objects', '500', '--seed', '7', '--date', '2026-12-01');
    return readFileSync(join(dir, 'synthetic-inventory.csv.gz')).toString('base64');
  });
  assert.equal(bytes[0], bytes[1]);
});

test('mistakes exit with 1 and one clear line', () => {
  const dir = tempDir();
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{');
  const p = 'examples/size-aware.json';
  const cases: [string[], RegExp][] = [
    [['nope'], /Unknown command/],
    [['forecast'], /--policy/],
    [['forecast', '--policy', p], /--inventory/],
    [['forecast', '--bogus'], /bogus/],
    [['forecast', '--policy', p, '--inventory', broken], /not valid JSON/],
    [['forecast', '--policy', p, '--inventory', join(dir, 'gone.json')], /ENOENT/],
    [['forecast', '--policy', p, '--inventory', broken, '--html', broken], /input file/],
    [['forecast', '--policy', p, '--inventory', dir, '--schema', SCHEMA], /could not be read/],
    [['generate', '--out', dir, '--objects', '0'], /from 1 to/],
    [['generate', '--out', dir, '--date', '2026-13-01'], /YYYY-MM-DD/],
  ];
  for (const [args, message] of cases) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, message);
    assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  }
  assert.equal(cli('--help').status, 0);
  assert.equal(cli('--version').stdout, '0.1.0\n');
});
