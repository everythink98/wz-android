import { assertCompleteRun, evidence, offlineIdentity, reusable, saveOfflineResult } from './verification-evidence.mjs';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { globSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARALLEL_LINT_MAX_WORKERS = 6;

const defaultWaves = [
  ['build:composer'],
  ['lint', 'format:check', 'check:architecture', 'test:scripts', 'check:docs', 'typecheck', 'check-version', 'test'],
  ['test:ui']
];
export const VERIFY_CHECKS = Object.freeze(defaultWaves.flat());

export function buildVerifyChildEnv(rootDir, baseEnv = process.env) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const prefix = [path.join(rootDir, 'node_modules', '.bin'), path.dirname(process.execPath)].join(path.delimiter);
  env[pathKey] = env[pathKey] ? `${prefix}${path.delimiter}${env[pathKey]}` : prefix;
  // Share compiled modules between CLI processes and workers, never lint or test outcomes.
  if (!env.NODE_V8_COVERAGE && !env.NODE_DISABLE_COMPILE_CACHE) {
    env.NODE_COMPILE_CACHE ??= path.join(rootDir, 'node_modules', '.cache', 'verify-node');
  }
  return env;
}

function resolveStepCommand(name, scripts, parallel, parallelism) {
  if (name === 'check-version') return 'node scripts/check-version.mjs';
  const command = scripts[name];
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error(`package.json is missing required verify script "${name}"`);
  }
  // Cap ESLint worker fan-out on >12-thread CPUs when sharing Wave 2 with Vitest/tsc to avoid per-worker ExportMap duplication.
  if (parallel && name === 'lint' && parallelism >> 1 > PARALLEL_LINT_MAX_WORKERS) {
    return command.replace(/--concurrency=auto\b/, `--concurrency=${PARALLEL_LINT_MAX_WORKERS}`);
  }
  return command;
}

export async function runVerifyStep(step) {
  const ui = step.name === 'test:ui';
  if (!ui && step.name !== 'test') return spawnStep(step);
  const file = `.codex-tmp/verification/${randomUUID()}.json`;
  const output = path.join(step.cwd, file);
  const flags = ui
    ? ['--json', '--outputFile=' + file]
    : ['--reporter=default', '--reporter=json', '--outputFile.json=' + file];
  mkdirSync(path.dirname(output), { recursive: true });
  try {
    // Selected paths are individual Node arguments. Only trusted package scripts go through a shell.
    const result = await spawnStep(
      step.files
        ? { ...step, args: [...step.args, ...flags, ...step.files] }
        : { ...step, command: `${step.command} ${flags.join(' ')}` }
    );
    if (result.exitCode !== 0) return result;
    try {
      const report = JSON.parse(readFileSync(output, 'utf8'));
      assertCompleteRun(step.name, report);
      const expected =
        step.files ??
        globSync('{src,tests}/**/*.test.{ts,tsx}', { cwd: step.cwd }).filter(
          (test) => test.startsWith('tests' + path.sep + 'ui' + path.sep) === ui
        );
      const executed = new Set(report.testResults.map(({ name }) => path.resolve(step.cwd, name)));
      const missing = expected.filter((test) => !executed.has(path.resolve(step.cwd, test)));
      if (missing.length) throw new Error(`${step.name} did not run: ${missing.join(', ')}`);
      return step.files ? { ...result, numPassedTests: report.numPassedTests } : result;
    } catch (error) {
      if (step.stream) console.error(error.message);
      return { ...result, exitCode: 1, stderr: result.stderr + '\n' + error.message };
    }
  } finally {
    rmSync(output, { force: true });
  }
}

function spawnStep({ command, args, cwd, env, stream }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const options = { cwd, env, stdio: stream ? 'inherit' : ['ignore', 'pipe', 'pipe'] };
    const child = args
      ? spawn(process.execPath, args, { ...options, windowsHide: true })
      : spawn(command, { ...options, shell: true });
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
  waves = defaultWaves,
  sequential = false,
  parallelism = os.availableParallelism(),
  packageScripts,
  executeStep = runVerifyStep,
  writeStdout = (text) => process.stdout.write(text),
  writeStderr = (text) => process.stderr.write(text)
} = {}) {
  if (!waves.length || waves.some((group) => !group.length)) throw new Error('verify NO_TESTS: empty wave');
  const scripts = packageScripts ?? JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).scripts ?? {};
  const env = buildVerifyChildEnv(rootDir);
  const startedAt = performance.now();
  const results = [];
  let failed = false;

  const checks = waves.flat();
  for (const group of sequential ? checks.map((name) => [name]) : waves) {
    const runOne = async (name) => {
      const command = resolveStepCommand(name, scripts, group.length > 1, parallelism);
      const stream = sequential || name === 'test:ui';
      if (stream) {
        writeStdout(`\n[verify] >>> ${name}: ${command}\n`);
      }
      const outcome = await executeStep({ name, command, cwd: rootDir, env, stream });
      const record = { name, command, ...outcome };
      if (!stream) {
        const statusLabel = record.exitCode === 0 ? 'PASS' : `FAIL (exit ${record.exitCode})`;
        writeStdout(`[verify] ${statusLabel} ${name} (${(record.durationMs / 1000).toFixed(2)}s)\n`);
        if (record.exitCode !== 0) {
          if (record.stdout.trim()) writeStdout(`${record.stdout.trimEnd()}\n`);
          if (record.stderr.trim()) writeStderr(`${record.stderr.trimEnd()}\n`);
        }
      }
      return record;
    };

    const waveResults = await Promise.all(group.map(runOne));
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
  const skipped = checks.slice(results.length);
  if (skipped.length) writeStdout(`[verify] SKIPPED ${skipped.join(', ')}\n`);
  writeStdout(`[verify] offline ${failed ? 'FAIL' : 'PASS'} executed=${results.length} skipped=${skipped.length}\n`);
  return { ok: !failed, totalMs, results, skipped };
}

export function verificationOutcome({ inputs, current, outcome, startedAt, requireCurrent = false }) {
  const report = evidence({
    scope: 'offline',
    status: outcome.ok ? 'PASS' : 'FAIL',
    historical: inputs.source !== current.source,
    inputs,
    startedAt,
    checks: outcome.results.map((item) => item.name),
    skipped: outcome.skipped,
    failed: outcome.results.filter((item) => item.exitCode !== 0).map((item) => item.name)
  });
  const accepted =
    outcome.ok && (!requireCurrent || reusable(report, { scope: 'offline', checks: VERIFY_CHECKS, inputs: current }));
  return { report, accepted };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { sequential: { type: 'boolean' }, 'require-current': { type: 'boolean' } }
  });
  const startedAt = Date.now();
  const inputs = offlineIdentity(defaultRootDir);
  const outcome = await runVerify({ sequential: values.sequential });
  const { report, accepted } = verificationOutcome({
    inputs,
    current: offlineIdentity(defaultRootDir),
    outcome,
    startedAt,
    requireCurrent: values['require-current']
  });
  saveOfflineResult(defaultRootDir, report);
  if (report.historical) console.warn('[verify] 执行期间工作区发生变化，结果仅作历史参考');
  if (!accepted) process.exitCode = 1;
}
