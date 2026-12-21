import { evidence, offlineIdentity, saveOfflineResult } from './verification-evidence.mjs';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARALLEL_LINT_MAX_WORKERS = 6;

function verifyWave(name, ...names) {
  const steps = names.map((script) => {
    if (script === 'check-version') {
      const command = 'node scripts/check-version.mjs';
      return Object.freeze({ name: script, command, gateCommand: command });
    }
    return Object.freeze({
      name: script,
      script,
      stream: script === 'test:ui',
      gateCommand: script === 'build:composer' ? undefined : script === 'test' ? 'npm test' : `npm run ${script}`
    });
  });
  return Object.freeze({ name, steps: Object.freeze(steps) });
}

export const VERIFY_WAVES = Object.freeze([
  verifyWave('prepare', 'build:composer'),
  verifyWave(
    'static-and-unit',
    'lint',
    'format:check',
    'check:architecture',
    'test:tooling:node',
    'test:scripts',
    'check:docs',
    'typecheck',
    'check-version',
    'test'
  ),
  verifyWave('ui-tests', 'test:ui')
]);

export const VERIFY_GATE_COMMANDS = Object.freeze(
  VERIFY_WAVES.flatMap((wave) => wave.steps.flatMap((step) => (step.gateCommand ? [step.gateCommand] : [])))
);

export function buildVerifyChildEnv(rootDir, baseEnv = process.env) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const prefix = [path.join(rootDir, 'node_modules', '.bin'), path.dirname(process.execPath)].join(path.delimiter);
  env[pathKey] = env[pathKey] ? `${prefix}${path.delimiter}${env[pathKey]}` : prefix;
  return env;
}

export function resolveStepCommand(
  step,
  packageScripts,
  { parallel = false, parallelism = os.availableParallelism() } = {}
) {
  let command;
  if (step.script) {
    command = packageScripts?.[step.script];
    if (typeof command !== 'string' || !command.trim()) {
      throw new Error(`package.json is missing required verify script "${step.script}"`);
    }
  } else if (typeof step.command === 'string' && step.command.trim()) {
    command = step.command;
  } else {
    throw new Error(`Verify step "${step.name}" has no executable command`);
  }
  // Cap ESLint worker fan-out on >12-thread CPUs when sharing Wave 2 with Vitest/tsc to avoid per-worker ExportMap duplication.
  if (parallel && step.name === 'lint' && parallelism >> 1 > PARALLEL_LINT_MAX_WORKERS) {
    command = command.replace(/--concurrency=auto\b/, `--concurrency=${PARALLEL_LINT_MAX_WORKERS}`);
  }
  return command;
}

function defaultSpawnStep({ command, cwd, env, stream }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: stream ? 'inherit' : ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    if (!stream) {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk;
      });
    }
    child.on('error', (error) => {
      resolve({
        exitCode: 1,
        durationMs: performance.now() - startedAt,
        stdout,
        stderr: `${stderr}${stderr ? '\n' : ''}${error.message}`
      });
    });
    child.on('close', (code, signal) => {
      resolve({
        exitCode: code ?? (signal ? 1 : 0),
        durationMs: performance.now() - startedAt,
        stdout,
        stderr
      });
    });
  });
}

export async function runVerify({
  rootDir = defaultRootDir,
  waves = VERIFY_WAVES,
  sequential = false,
  parallelism = os.availableParallelism(),
  packageScripts,
  executeStep = defaultSpawnStep,
  writeStdout = (text) => process.stdout.write(text),
  writeStderr = (text) => process.stderr.write(text)
} = {}) {
  if (!waves.length || waves.some((wave) => !wave.steps.length)) throw new Error('verify NO_TESTS: empty wave');
  const scripts = packageScripts ?? JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).scripts ?? {};
  const env = buildVerifyChildEnv(rootDir);
  const startedAt = performance.now();
  const results = [];
  let failed = false;

  const executionWaves = sequential
    ? waves.flatMap((wave) => wave.steps.map((step) => ({ name: step.name, steps: [step] })))
    : waves;

  for (const wave of executionWaves) {
    const parallel = !sequential && wave.steps.length > 1;
    const runOne = async (step) => {
      const command = resolveStepCommand(step, scripts, { parallel, parallelism });
      const stream = Boolean(step.stream || sequential);
      if (stream) {
        writeStdout(`\n[verify] >>> ${step.name}: ${command}\n`);
      }
      const outcome = await executeStep({ name: step.name, command, cwd: rootDir, env, stream });
      const record = { name: step.name, command, ...outcome };
      if (!stream) {
        const statusLabel = record.exitCode === 0 ? 'PASS' : `FAIL (exit ${record.exitCode})`;
        writeStdout(`[verify] ${statusLabel} ${step.name} (${(record.durationMs / 1000).toFixed(2)}s)\n`);
        if (record.exitCode !== 0) {
          if (record.stdout.trim()) writeStdout(`${record.stdout.trimEnd()}\n`);
          if (record.stderr.trim()) writeStderr(`${record.stderr.trimEnd()}\n`);
        }
      }
      return record;
    };

    const waveResults = parallel ? await Promise.all(wave.steps.map(runOne)) : [await runOne(wave.steps[0])];
    results.push(...waveResults);
    if (waveResults.some((record) => record.exitCode !== 0)) {
      failed = true;
      break;
    }
  }

  const totalMs = performance.now() - startedAt;
  writeStdout('\n[verify] Summary:\n');
  for (const record of results) {
    const status = record.exitCode === 0 ? 'PASS' : 'FAIL';
    writeStdout(`  ${status}  ${record.name.padEnd(20)} ${(record.durationMs / 1000).toFixed(2)}s\n`);
  }
  writeStdout(`  TOTAL ${''.padEnd(19)} ${(totalMs / 1000).toFixed(2)}s\n`);
  const skipped = executionWaves
    .flatMap((wave) => wave.steps)
    .slice(results.length)
    .map((step) => step.name);
  if (skipped.length) writeStdout(`[verify] SKIPPED ${skipped.join(', ')}\n`);
  writeStdout(`[verify] offline ${failed ? 'FAIL' : 'PASS'} executed=${results.length} skipped=${skipped.length}\n`);
  return { ok: !failed, totalMs, results, skipped };
}

if (import.meta.main) {
  const {
    values: { sequential }
  } = parseArgs({ options: { sequential: { type: 'boolean' } } });
  const startedAt = Date.now();
  const inputs = offlineIdentity(defaultRootDir);
  const outcome = await runVerify({ sequential });
  const changed = inputs.source !== offlineIdentity(defaultRootDir).source;
  const report = evidence({
    scope: 'offline',
    status: outcome.ok ? 'PASS' : 'FAIL',
    historical: changed,
    inputs,
    startedAt,
    checks: outcome.results.map((item) => item.name),
    skipped: outcome.skipped,
    failed: outcome.results.filter((item) => item.exitCode !== 0).map((item) => item.name)
  });
  saveOfflineResult(defaultRootDir, report);
  if (changed) console.warn('[verify] 执行期间工作区发生变化，结果仅作历史参考');
  if (!outcome.ok) process.exitCode = 1;
}
