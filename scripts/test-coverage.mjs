// Compare like-for-like runs on unchanged product sources. Keep the two engines separate.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { evidenceKey, offlineIdentity } from './verification-evidence.mjs';

const root = path.resolve(import.meta.dirname, '..');
const metrics = { s: 'statementMap', f: 'fnMap', b: 'branchMap' };
const loc = ({ start, end }) => [start.line, start.column, end.line, end.column].join(':');

export function hits(record) {
  const out = new Map();
  const add = (key, count) => out.set(key, (out.get(key) || 0) + count);
  for (const [metric, field] of Object.entries(metrics)) {
    for (const [id, count] of Object.entries(record[metric])) {
      const point = record[field][id];
      if (metric === 'b') {
        count.forEach((n, i) => add(`b:${loc(point.loc)}:${i}:${loc(point.locations[i])}`, n));
      } else {
        add(metric + ':' + loc(point.loc ?? point), count);
        if (metric === 's') add('l:' + point.start.line, count);
      }
    }
  }
  return out;
}

function sources() {
  const files = readdirSync(path.join(root, 'src'), { recursive: true })
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !/\.(test|d)\.[^.]+$/.test(f) && !/(^|[\\/])generated[\\/]/u.test(f))
    .map((f) => 'src/' + f.replaceAll('\\', '/'));
  return ['App.tsx', 'index.ts', ...files.sort()];
}

function fingerprint(files, directory = root) {
  const sha = createHash('sha256');
  for (const file of files)
    sha
      .update(file)
      .update('\0')
      .update(readFileSync(path.join(directory, file)))
      .update('\0');
  return sha.digest('hex');
}

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
export function coverageInputs() {
  return {
    source: fingerprint(sources()),
    config: fingerprint(['jest.config.cjs', 'vitest.config.mts', 'babel.config.js', 'tsconfig.json']),
    environment: [process.version, process.platform, process.arch],
    engines: ['vitest', '@vitest/coverage-v8', 'jest', 'babel-jest', 'jest-expo'].map((name) => [
      name,
      read(path.join(root, 'node_modules', name, 'package.json')).version
    ]),
    providers: { vitest: 'v8', jest: 'babel' },
    seed: 21319
  };
}

const runners = ['vitest', 'jest'];
export function reportDigest(directory) {
  return fingerprint(
    runners.flatMap((name) => [name + '-results.json', name + '/coverage-final.json']),
    directory
  );
}

export function assertCompleteRun(runner, results) {
  if (
    !results.success ||
    !results.numTotalTests ||
    results.numPassedTests !== results.numTotalTests ||
    results.testResults.reduce((count, suite) => count + suite.assertionResults.length, 0) !== results.numTotalTests ||
    results.testResults.some(
      (suite) =>
        suite.status !== 'passed' ||
        !suite.assertionResults.length ||
        suite.assertionResults.some((test) => test.status !== 'passed' || (test.invocations ?? 1) !== 1)
    )
  )
    throw new Error(runner + ' did not complete all tests');
}

function report(directory, runner) {
  assertCompleteRun(runner, read(path.join(directory, runner + '-results.json')));
  const records = read(path.join(directory, runner, 'coverage-final.json'));
  const app = Object.values(records).find(
    (file) => path.basename(file.path) === 'App.tsx' && !file.path.includes('node_modules')
  );
  const checkout = app ? path.dirname(app.path) : root;
  return new Map(
    Object.values(records).map((file) => [path.relative(checkout, file.path).replaceAll('\\', '/'), file])
  );
}

export function compareCoverage(files, before, after) {
  const losses = [];
  const summary = {};
  const missing = [];
  for (const file of files) {
    const prior = before?.get(file);
    const current = after.get(file);
    if (!current) missing.push(file);
    if (!current && prior) losses.push([file, 'missing report']);
    const old = prior ? hits(prior) : new Map();
    const next = current ? hits(current) : new Map();
    for (const [position, count] of old) {
      if (count > 0 && !next.get(position)) losses.push([file, position]);
    }
    const group = file.startsWith('src/') ? file.split('/')[1] : 'entry';
    for (const key of [group, 'total']) {
      const row = (summary[key] ??= {});
      for (const [index, values] of [old, next].entries()) {
        for (const [point, n] of values) {
          const counts = (row[point[0]] ??= [
            [0, 0],
            [0, 0]
          ]);
          counts[index][0] += +(n > 0);
          counts[index][1]++;
        }
      }
    }
  }
  if (!summary.total?.s?.[1][0] || (before !== null && !summary.total.s[0][0]))
    throw new Error('Empty product coverage');
  for (const [group, row] of Object.entries(summary))
    for (const [metric, [[a, b], [c, d]]] of Object.entries(row))
      if (a * d > c * b) losses.push([group, metric + ' rate']);
  return { summary, missing, losses };
}

if (import.meta.main) {
  const [, , name, baseline] = process.argv;
  if (!name || process.argv.length > 4 || ![name, baseline ?? 'base'].every((id) => /^[a-z0-9][a-z0-9_-]*$/i.test(id)))
    throw new Error('test:coverage <new-run> [baseline-run]');
  const dir = path.join(root, 'coverage', name);
  const base = baseline && path.join(root, 'coverage', baseline);
  const files = sources();
  const inputs = coverageInputs();
  if (base) {
    const prior = read(path.join(base, 'identity.json'));
    if (evidenceKey(prior.inputs ?? null) !== evidenceKey(inputs))
      throw new Error('Different product sources or coverage environment');
    if (prior.reports !== reportDigest(base)) throw new Error('Baseline reports changed since measurement');
  }
  mkdirSync(path.dirname(dir), { recursive: true });
  mkdirSync(dir); // A rerun must never overwrite a baseline or reuse a stale result.
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  run('scripts/build-composer-editor.mjs');
  const checkout = offlineIdentity(root);
  const engines = {
    vitest: [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--sequence.shuffle',
      '--sequence.seed=' + inputs.seed,
      '--maxWorkers=4',
      '--coverage.enabled',
      '--coverage.provider=' + inputs.providers.vitest,
      '--coverage.reporter=json',
      '--coverage.reportsDirectory=' + path.join(dir, 'vitest'),
      '--reporter=json'
    ],
    jest: [
      'node_modules/jest/bin/jest.js',
      '--config',
      'jest.config.cjs',
      '--maxWorkers=4',
      '--workerIdleMemoryLimit=800MB',
      '--randomize',
      '--seed=' + inputs.seed,
      '--coverage',
      '--coverageProvider=' + inputs.providers.jest,
      '--coverageReporters=json',
      '--coverageDirectory=' + path.join(dir, 'jest'),
      '--json'
    ]
  };
  for (const [runner, args] of Object.entries(engines)) {
    run(...args, '--outputFile=' + path.join(dir, runner + '-results.json'));
    const result = compareCoverage(files, base ? report(base, runner) : null, report(dir, runner));
    writeFileSync(path.join(dir, runner + '-comparison.json'), JSON.stringify(result, null, 2));
    console.log(runner, base ? 'comparison' : 'baseline only', result.summary.total, {
      unreported: result.missing.length,
      losses: result.losses.length
    });
    if (result.losses.length) process.exitCode = 1;
  }
  if (offlineIdentity(root).source !== checkout.source) throw new Error('Workspace changed while measuring');
  if (!process.exitCode)
    writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({ inputs, reports: reportDigest(dir) }));
}
