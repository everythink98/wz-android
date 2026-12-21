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
  VERIFY_GATE_COMMANDS,
  VERIFY_WAVES
} from './run-verify.mjs';

function composerFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wz-composer-build-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const composerDir = path.join(root, 'src', 'ui', 'composer');
  mkdirSync(composerDir, { recursive: true });
  const output = path.join(composerDir, 'generated', 'editorDocument.js');
  return { root, composerDir, output };
}

test('VERIFY_GATE_COMMANDS covers every required offline verification gate and prepares composer before test:ui', () => {
  const expected = [
    'npm run lint',
    'npm run format:check',
    'npm run check:architecture',
    'npm run test:tooling:node',
    'npm test',
    'npm run test:ui',
    'npm run test:scripts',
    'npm run check:docs',
    'npm run typecheck',
    'node scripts/check-version.mjs'
  ];
  for (const gate of expected) {
    assert.ok(VERIFY_GATE_COMMANDS.includes(gate), `Missing gate: ${gate}`);
  }
  const waveOf = (name) => VERIFY_WAVES.findIndex((wave) => wave.steps.some((step) => step.name === name));
  const composerWave = waveOf('build:composer');
  const unitWave = waveOf('test');
  const uiWave = waveOf('test:ui');
  assert.ok(composerWave === 0 && unitWave > composerWave && uiWave > unitWave);
});

test('runVerify runs waves in order, caps parallel lint workers on high-core CPUs, and stops before later waves on failure', async () => {
  const started = [];
  const stdout = [];
  const stderr = [];
  const scripts = {
    'build:composer': 'node scripts/build-composer-editor.mjs',
    lint: 'eslint . --max-warnings=0 --concurrency=auto',
    'format:check': 'prettier --check .',
    'check:architecture': 'node scripts/check-architecture.mjs',
    'test:tooling:node': 'node scripts/run-node-tests.mjs tests/tooling/**/*.test.mjs',
    'test:scripts': 'node scripts/run-node-tests.mjs scripts/**/*.test.mjs',
    'check:docs': 'node scripts/check-docs.mjs',
    typecheck: 'tsc --noEmit',
    test: 'vitest run --sequence.shuffle',
    'test:ui': 'jest --randomize --showSeed'
  };

  const pass = await runVerify({
    packageScripts: scripts,
    parallelism: 24,
    writeStdout: (text) => stdout.push(text),
    writeStderr: (text) => stderr.push(text),
    executeStep: async ({ name, command }) => {
      started.push(`${name}:${command}`);
      return { exitCode: 0, durationMs: 12, stdout: '', stderr: '' };
    }
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.results.length, 11);
  assert.equal(started[0], 'build:composer:node scripts/build-composer-editor.mjs');
  assert.ok(started.includes('lint:eslint . --max-warnings=0 --concurrency=6'));
  assert.ok(started.includes('check-version:node scripts/check-version.mjs'));
  assert.ok(started.includes('test:vitest run --sequence.shuffle'));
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
