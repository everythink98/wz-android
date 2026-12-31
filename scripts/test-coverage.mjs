// Compare like-for-like runs on unchanged product sources. Keep the two engines separate.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertCompleteRun, evidenceKey, offlineIdentity } from './verification-evidence.mjs';

const root = path.resolve(import.meta.dirname, '..');
const metrics = { s: 'statementMap', f: 'fnMap', b: 'branchMap' };
const loc = ({ start, end }) => [start.line, start.column, end.line, end.column].join(':');

function hits(record) {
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

function matching(directory, pattern) {
  return readdirSync(path.join(root, directory), { recursive: true })
    .map((f) => directory + '/' + f.replaceAll('\\', '/'))
    .filter((f) => pattern.test(f) && !/\.(test|d|generated)\.[^.]+$|\/generated\//.test(f))
    .sort();
}

function sources() {
  return ['App.tsx', 'index.ts', ...matching('src', /\.[cm]?[jt]sx?$/)];
}

function readHashed(directory, file, sha) {
  const bytes = readFileSync(path.join(directory, file));
  sha.update(file).update('\0').update(bytes).update('\0');
  return bytes;
}

function fingerprint(files, directory = root) {
  const sha = createHash('sha256');
  for (const file of files) readHashed(directory, file, sha);
  return sha.digest('hex');
}

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
function coverageInputs(files = sources()) {
  return {
    source: fingerprint([
      ...files,
      'app.json',
      'package.json',
      'package-lock.json',
      'scripts/build-composer-editor.mjs',
      ...matching('src', /\.(less|json)$/),
      ...matching('patches', /\.patch$/)
    ]),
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
function reportDigest(directory) {
  return fingerprint(
    runners.flatMap((name) => [name + '-results.json', name + '/coverage-final.json']),
    directory
  );
}

function report(directory, runner, sha, checkout = root) {
  const parse = (file) => JSON.parse(readHashed(directory, file, sha).toString('utf8'));
  assertCompleteRun(runner, parse(runner + '-results.json'));
  const records = parse(runner + '/coverage-final.json');
  return new Map(
    Object.values(records).map((file) => [path.relative(checkout, file.path).replaceAll('\\', '/'), file])
  );
}

export function compareCoverage(files, before, after) {
  const losses = [];
  const gains = [];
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
    if (before) {
      for (const [position, count] of next) {
        if (count > 0 && !old.get(position)) gains.push([file, position]);
      }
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
  return { summary, missing, losses, gains };
}

if (import.meta.main) {
  const [, , name, baseline] = process.argv;
  if (!name || process.argv.length > 4 || ![name, baseline ?? 'base'].every((id) => /^[a-z0-9][a-z0-9_-]*$/i.test(id)))
    throw new Error('test:coverage <new-run> [baseline-run]');
  const dir = path.join(root, 'coverage', name);
  const base = baseline && path.join(root, 'coverage', baseline);
  const checkout = offlineIdentity(root);
  const files = sources();
  const inputs = coverageInputs(files);
  const prior = base && read(path.join(base, 'identity.json'));
  if (base) {
    if (!prior?.generated || typeof prior.root !== 'string' || !path.isAbsolute(prior.root))
      throw new Error(
        'Missing checkout or generated asset identity. Create a new baseline with npm run test:coverage -- <name>'
      );
    if (evidenceKey(prior.inputs ?? null) !== evidenceKey(inputs))
      throw new Error('Different product sources or coverage environment');
    if (prior.reports !== reportDigest(base)) throw new Error('Baseline reports changed since measurement');
  }
  mkdirSync(path.dirname(dir), { recursive: true });
  mkdirSync(dir); // A rerun must never overwrite a baseline or reuse a stale result.
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  run('scripts/build-composer-editor.mjs');
  const assets = [
    'src/platform/web/styles.generated.json',
    'src/platform/web/nodeSeekIntegrity.generated.json',
    'src/ui/composer/generated/editorDocument.js'
  ];
  const generated = fingerprint(assets);
  if (base && prior.generated !== generated) throw new Error('Different generated assets');
  const assertUnchanged = () => {
    if (offlineIdentity(root).source !== checkout.source || evidenceKey(coverageInputs()) !== evidenceKey(inputs))
      throw new Error('Workspace changed while measuring');
    if (fingerprint(assets) !== generated) throw new Error('Generated assets changed while measuring');
  };
  const compared = base && createHash('sha256');
  const measured = createHash('sha256');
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
    assertUnchanged();
    run(...args, '--outputFile=' + path.join(dir, runner + '-results.json'));
    const result = compareCoverage(
      files,
      base ? report(base, runner, compared, prior.root) : null,
      report(dir, runner, measured)
    );
    writeFileSync(path.join(dir, runner + '-comparison.json'), JSON.stringify(result, null, 2));
    console.log(runner, base ? 'comparison' : 'baseline only', result.summary.total, {
      unreported: result.missing.length,
      gains: result.gains.length,
      losses: result.losses.length
    });
    // Instrumentation points belong to a runner, not to a product requirement.
    const affected = new Set(result.losses.map(([file]) => file));
    if (affected.size) console.warn(`REVIEW ${runner}: ${[...affected].join(', ')} (see ${runner}-comparison.json)`);
  }
  if (base && (compared.digest('hex') !== prior.reports || reportDigest(base) !== prior.reports))
    throw new Error('Baseline reports changed while measuring');
  const reports = measured.digest('hex');
  if (reports !== reportDigest(dir)) throw new Error('Coverage reports changed while measuring');
  assertUnchanged();
  writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({ root, inputs, generated, reports }));
}
