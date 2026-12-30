import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildComposerEditor } from './build-composer-editor.mjs';
import {
  buildVerifyChildEnv,
  resolveStepCommand,
  runVerify,
  runVerifyStep,
  verificationOutcome,
  VERIFY_CHECKS
} from './run-verify.mjs';

test('release requires complete checks against current inputs while local historical evidence remains available (RELEASE-01)', () => {
  const before = { source: 'with-original-tests' };
  const after = { source: 'with-edited-tests' };
  const verified = (current, requireCurrent, checks = VERIFY_CHECKS) =>
    verificationOutcome({
      inputs: before,
      current,
      requireCurrent,
      startedAt: Date.now(),
      outcome: { ok: true, skipped: [], results: checks.map((name) => ({ name, exitCode: 0 })) }
    });
  assert.equal(verified(before, true).accepted, true);
  assert.equal(verified(before, true, VERIFY_CHECKS.slice(1)).accepted, false);
  assert.equal(verified(after, false).accepted, true);
  const historical = verified(after, true);
  assert.equal(historical.report.historical, true);
  assert.equal(historical.accepted, false);
});

function composerFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wz-composer-build-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const composerDir = path.join(root, 'src', 'ui', 'composer');
  mkdirSync(composerDir, { recursive: true });
  const output = path.join(composerDir, 'generated', 'editorDocument.js');
  return { root, composerDir, output };
}

test('verify requires all suites, while a fast run must include every selected file', async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'wz-verify-'));
  t.after(() => rmSync(rootDir, { force: true, recursive: true }));
  for (const file of ['src/a.test.ts', 'src/b.test.ts', 'tests/ui/c.test.tsx']) {
    mkdirSync(path.dirname(path.join(rootDir, file)), { recursive: true });
    writeFileSync(path.join(rootDir, file), '');
  }
  writeFileSync(
    path.join(rootDir, 'runner.cjs'),
    `
    const output = process.argv.find(arg => arg.startsWith('--outputFile'));
    const omitted = process.argv.includes('omit');
    if (output) require('node:fs').writeFileSync(output.split('=')[1], JSON.stringify({
      success: true, numTotalTests: 1, numPassedTests: omitted ? 1 : 0,
      testResults: [{name: require('node:path').resolve('src/a.test.ts'), status: 'passed',
        assertionResults: [{ status: omitted ? 'passed' : 'pending' }] }]
    }));
  `
  );
  for (const [name, mode, reason] of [
    ['test', 'omit', /b\.test\.ts/],
    ['test:ui', 'skip', /did not complete/]
  ]) {
    const result = await runVerify({
      rootDir,
      waves: [{ steps: [{ name, script: name }] }],
      packageScripts: { [name]: 'node runner.cjs ' + mode },
      writeStdout: () => {},
      writeStderr: () => {}
    });
    assert.equal(result.ok, false, name);
    assert.match(result.results[0].stderr, reason);
  }
  const selected = (files) => runVerifyStep({ name: 'test', cwd: rootDir, args: ['runner.cjs', 'omit'], files });
  assert.equal((await selected(['src/a.test.ts'])).exitCode, 0);
  const missing = await selected(['src/a.test.ts', 'src/b.test.ts']);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /b\.test\.ts/);
});

test('runVerify runs waves in order, caps parallel lint workers on high-core CPUs, and stops before later waves on failure', async () => {
  const started = [];
  const scripts = {
    'build:composer': 'node scripts/build-composer-editor.mjs',
    lint: 'eslint . --max-warnings=0 --concurrency=auto',
    'format:check': 'prettier --check .',
    'check:architecture': 'node scripts/check-architecture.mjs',
    'test:scripts': 'node scripts/run-node-tests.mjs scripts/**/*.test.mjs tests/tooling/**/*.test.mjs',
    'check:docs': 'node scripts/check-docs.mjs',
    typecheck: 'tsc --noEmit',
    test: 'vitest run --sequence.shuffle',
    'test:ui': 'jest --randomize --showSeed'
  };

  const pass = await runVerify({
    packageScripts: scripts,
    parallelism: 24,
    writeStdout: () => {},
    writeStderr: () => {},
    executeStep: async ({ name, command }) => {
      started.push(`${name}:${command}`);
      return { exitCode: 0, durationMs: 12, stdout: '', stderr: '' };
    }
  });
  assert.equal(pass.ok, true);
  const expected = {
    ...scripts,
    lint: 'eslint . --max-warnings=0 --concurrency=6',
    'check-version': 'node scripts/check-version.mjs'
  };
  assert.equal(pass.results.length, Object.keys(expected).length);
  assert.deepEqual(
    started.toSorted(),
    Object.entries(expected)
      .map(([name, command]) => name + ':' + command)
      .sort()
  );
  assert.equal(started[0], 'build:composer:node scripts/build-composer-editor.mjs');
  assert.equal(started.at(-1), 'test:ui:jest --randomize --showSeed');

  for (const options of [
    { parallel: true, parallelism: 8 },
    { parallel: false, parallelism: 24 }
  ]) {
    assert.equal(
      resolveStepCommand({ name: 'lint', script: 'lint' }, scripts, options),
      'eslint . --max-warnings=0 --concurrency=auto'
    );
  }

  const failStarted = [];
  const failErr = [];
  const failed = await runVerify({
    packageScripts: scripts,
    parallelism: 24,
    writeStdout: () => {},
    writeStderr: (text) => failErr.push(text),
    executeStep: async ({ name }) => {
      failStarted.push(name);
      return name === 'typecheck'
        ? { exitCode: 2, durationMs: 10, stdout: '', stderr: 'TS2322 error' }
        : { exitCode: 0, durationMs: 5, stdout: '', stderr: '' };
    }
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.skipped, ['test:ui']);
  assert.deepEqual(pass.skipped, []);
  await assert.rejects(runVerify({ waves: [] }), /NO_TESTS/);
  assert.ok(!failStarted.includes('test:ui'));
  assert.match(failErr.join(''), /TS2322 error/);
});

test('resolveStepCommand rejects missing package scripts and buildVerifyChildEnv prepends node_modules/.bin', () => {
  assert.throws(() => resolveStepCommand({ name: 'lint', script: 'lint' }, {}), /missing required verify script/);
  const env = buildVerifyChildEnv('/repo', { PATH: '/usr/bin' });
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path');
  assert.ok(key);
  assert.ok(env[key].startsWith(`${path.join('/repo', 'node_modules', '.bin')}${path.delimiter}`));
  assert.equal(env.NODE_COMPILE_CACHE, path.join('/repo', 'node_modules', '.cache', 'verify-node'));
  assert.equal(buildVerifyChildEnv('/repo', { NODE_COMPILE_CACHE: '/custom' }).NODE_COMPILE_CACHE, '/custom');
  assert.equal(buildVerifyChildEnv('/repo', { NODE_V8_COVERAGE: '/coverage' }).NODE_COMPILE_CACHE, undefined);
  assert.equal(buildVerifyChildEnv('/repo', { NODE_DISABLE_COMPILE_CACHE: '1' }).NODE_COMPILE_CACHE, undefined);
});

test('buildComposerEditor skips rebuild when inputs and output are fresh, rebuilds on change or --force', async (t) => {
  const { root, composerDir, output } = composerFixture(t);
  const palette = path.join(composerDir, 'palette.less');
  writeFileSync(palette, '@ink: #111;');
  writeFileSync(path.join(composerDir, 'editorRuntime.less'), '@import "palette"; .editor { color: @ink; }');
  const writeEditor = (version) =>
    writeFileSync(
      path.join(composerDir, 'editorRuntime.tsx'),
      `import './editorRuntime.less';\nexport const version = '${version}';\nconsole.log(version);\n`
    );
  writeEditor('v1');
  const stampPath = path.join(root, 'cache', 'stamp.json');

  const first = await buildComposerEditor({ root, stampPath });
  assert.equal(first.rebuilt, true);
  assert.ok(first.compressedBytes > 0);
  assert.match(readFileSync(output, 'utf8'), /v1/);

  const second = await buildComposerEditor({ root, stampPath });
  assert.equal(second.rebuilt, false);
  assert.equal(second.compressedBytes, first.compressedBytes);

  const forced = await buildComposerEditor({ root, stampPath, force: true });
  assert.equal(forced.rebuilt, true);

  writeFileSync(palette, '@ink: #123456;');
  assert.equal((await buildComposerEditor({ root, stampPath })).rebuilt, true);
  assert.match(readFileSync(output, 'utf8'), /\.editor\{color:#123456\}/);

  writeEditor('v2-changed');
  const afterEdit = await buildComposerEditor({ root, stampPath });
  assert.equal(afterEdit.rebuilt, true);
  assert.match(readFileSync(output, 'utf8'), /v2-changed/);
});

test('buildComposerEditor detects a new file that takes precedence over a directory import', async (t) => {
  const { root, composerDir, output } = composerFixture(t);
  mkdirSync(path.join(composerDir, 'text'), { recursive: true });
  writeFileSync(path.join(composerDir, 'editorRuntime.less'), 'body { margin: 0; }');
  writeFileSync(path.join(composerDir, 'editorRuntime.tsx'), "import './editorRuntime.less'; import './text';");
  writeFileSync(path.join(composerDir, 'text', 'index.ts'), "console.log('from-directory');");
  await buildComposerEditor({ root });
  assert.match(readFileSync(output, 'utf8'), /from-directory/);

  writeFileSync(path.join(composerDir, 'text.ts'), "console.log('from-file');");
  await buildComposerEditor({ root });
  assert.match(readFileSync(output, 'utf8'), /from-file/);
});
