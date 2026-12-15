import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARALLEL_LINT_MAX_WORKERS = 6;

export const VERIFY_WAVES = Object.freeze([
  Object.freeze({
    name: 'prepare',
    steps: Object.freeze([Object.freeze({ name: 'build:composer', script: 'build:composer' })])
  }),
  Object.freeze({
    name: 'static-and-unit',
    steps: Object.freeze([
      Object.freeze({ name: 'lint', script: 'lint', gateCommand: 'npm run lint' }),
      Object.freeze({ name: 'format:check', script: 'format:check', gateCommand: 'npm run format:check' }),
      Object.freeze({
        name: 'check:architecture',
        script: 'check:architecture',
        gateCommand: 'npm run check:architecture'
      }),
      Object.freeze({
        name: 'test:architecture',
        script: 'test:architecture',
        gateCommand: 'npm run test:architecture'
      }),
      Object.freeze({ name: 'test:docs', script: 'test:docs', gateCommand: 'npm run test:docs' }),
      Object.freeze({ name: 'check:docs', script: 'check:docs', gateCommand: 'npm run check:docs' }),
      Object.freeze({ name: 'typecheck', script: 'typecheck', gateCommand: 'npm run typecheck' }),
      Object.freeze({
        name: 'check-version',
        command: 'node scripts/check-version.mjs',
        gateCommand: 'node scripts/check-version.mjs'
      }),
      Object.freeze({ name: 'test', script: 'test', gateCommand: 'npm test' })
    ])
  }),
  Object.freeze({
    name: 'ui-tests',
    steps: Object.freeze([
      Object.freeze({ name: 'test:ui', script: 'test:ui', gateCommand: 'npm run test:ui', stream: true })
    ])
  })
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
  return { ok: !failed, totalMs, results };
}

if (import.meta.main) {
  const sequential = process.argv.includes('--sequential');
  const outcome = await runVerify({ sequential });
  if (!outcome.ok) process.exitCode = 1;
}
