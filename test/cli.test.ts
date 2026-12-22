import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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

test('no spelling of an input path, link or shared output is overwritten', () => {
  const dir = tempDir();
  const at = (name: string): string => join(dir, name);
  mkdirSync(at('data'));
  const inputs = {
    'policy.json': readFileSync('examples/size-aware.json', 'utf8'),
    'base.json': readFileSync('examples/size-aware.json', 'utf8'),
    'prices.json': readFileSync('prices/us-east-1.json', 'utf8'),
    'data/x.csv': `"b","k","5","2026-01-01T00:00:00Z","STANDARD"\n`,
    'manifest.json': JSON.stringify({
      fileFormat: 'CSV',
      fileSchema: SCHEMA,
      files: [{ key: 'data/x.csv' }],
    }),
  };
  for (const [name, text] of Object.entries(inputs)) writeFileSync(at(name), text);
  linkSync(at('policy.json'), at('hard.html'));
  // A junction needs no special rights on Windows; elsewhere this is a directory symlink.
  symlinkSync(at('data'), at('linked'), 'junction');
  const go = (...out: string[]): ReturnType<typeof cli> =>
    cli(
      'forecast',
      '--inventory',
      at('manifest.json'),
      '--policy',
      at('policy.json'),
      '--baseline',
      at('base.json'),
      '--prices',
      at('prices.json'),
      ...out,
    );
  const targets = [
    `${dir}/./policy.json`,
    `${dir}/data/../policy.json`,
    at('hard.html'),
    at('manifest.json'),
    at('data/x.csv'),
    at('linked/x.csv'),
    `${dir}/./prices.json`,
    `${dir}/./base.json`,
    ...(existsSync(at('POLICY.JSON')) ? [at('POLICY.JSON')] : []),
  ];
  for (const target of targets)
    for (const flag of ['--html', '--json']) {
      const r = go(flag, target);
      assert.equal(r.status, 1, `${flag} ${basename(target)}`);
      assert.match(r.stderr, /input file/);
    }
  for (const [name, text] of Object.entries(inputs))
    assert.equal(readFileSync(at(name), 'utf8'), text, name);

  const twice = go('--html', at('out'), '--json', `${dir}/./out`);
  assert.equal(twice.status, 1);
  assert.match(twice.stderr, /same file/);
  assert.equal(existsSync(at('out')), false);
  assert.equal(go('--html', at('data/new'), '--json', at('linked/new')).status, 1);
  const ok = go('--html', at('r.html'), '--json', at('r.json'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(
    go('--html', at('r.html'), '--json', at('r.json')).status,
    0,
    'reports can be replaced',
  );
});

test('control characters from input files never reach the terminal', () => {
  const dir = tempDir();
  const file = join(dir, 'x.csv');
  const policy = join(dir, 'p.json');
  // eslint-disable-next-line no-control-regex
  const unsafe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/;
  const run = (): ReturnType<typeof cli> =>
    cli('forecast', '--inventory', file, '--schema', SCHEMA, '--policy', policy, '--json', '-');
  writeFileSync(file, '"b","k","\u001b[31m5","2026-01-01T00:00:00Z","STANDARD"\n');
  writeFileSync(policy, readFileSync('examples/size-aware.json'));
  const size = run();
  assert.match(size.stderr, /is not valid/);
  assert.doesNotMatch(size.stderr, unsafe);
  writeFileSync(
    policy,
    JSON.stringify({ Rules: [{ ID: 'a\u001b[31m\u009b\u202e', Status: '?' }] }),
  );
  assert.doesNotMatch(run().stderr, unsafe);
  writeFileSync(file, '"b","%C2%9B31m%E2%80%AE/k","5","2026-01-01T00:00:00Z","STANDARD"\n');
  writeFileSync(policy, readFileSync('examples/size-aware.json'));
  const json = run().stdout;
  assert.doesNotMatch(json, unsafe);
  assert.equal((JSON.parse(json) as Report).policies[0]!.prefixes[0]!.prefix, '\u009b31m\u202e/');
});

test('impossible dates end with one clear line', () => {
  const dir = tempDir();
  const inv = join(dir, 'i');
  cli('generate', '--out', inv, '--objects', '5');
  const r = cli(
    'forecast',
    '--inventory',
    join(inv, 'manifest.json'),
    '--policy',
    'examples/size-aware.json',
    '--start',
    '9999-12-31',
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^tierforecast: .*--start.*\n$/);
});

test('a multi-line option error is printed as one readable line', () => {
  const r = cli('generate', '--objects', '--out');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^tierforecast: .*ambiguous.*\n$/);
  assert.doesNotMatch(r.stderr, /\ufffd/);
});
