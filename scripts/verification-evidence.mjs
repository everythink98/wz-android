import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

export const evidenceKey = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function* workspaceDigests(root) {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
    .split('\0')
    .filter(Boolean)
    .sort();
  for (const file of files) {
    const location = path.join(root, file);
    if (!statSync(location, { throwIfNoEntry: false })?.isFile()) continue;
    yield [file, createHash('sha256').update(readFileSync(location)).digest()];
  }
}

export function offlineIdentity(root) {
  const hash = createHash('sha256');
  for (const [file, bytes] of workspaceDigests(root)) hash.update(file).update('\0').update(bytes);
  return { source: hash.digest('hex'), node: process.version, platform: process.platform, arch: process.arch };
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
        suite.assertionResults.some(
          (test) => test.status !== 'passed' || (test.invocations ?? 1) !== 1 || test.failureMessages?.length
        )
    )
  )
    throw new Error(runner + ' did not complete all tests');
}

// Only a complete execution can be compared for reuse. No raw command output or credentials in this summary.
export function evidence({ scope, status, checks, inputs, startedAt, skipped = [], failed = [], historical = false }) {
  if (status === 'PASS' && (!checks.length || skipped.length || failed.length))
    throw new Error('Incomplete acceptance evidence');
  return {
    version: 1,
    scope,
    status,
    checks,
    skipped,
    failed,
    historical,
    inputs,
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt
  };
}

export function reusable(record, { scope, checks, inputs }) {
  return (
    record?.version === 1 &&
    record.scope === scope &&
    record.status === 'PASS' &&
    record.historical === false &&
    record.skipped?.length === 0 &&
    record.failed?.length === 0 &&
    checks.length > 0 &&
    evidenceKey(record.checks) === evidenceKey(checks) &&
    !!inputs &&
    evidenceKey(record.inputs) === evidenceKey(inputs)
  );
}

const lastFile = (root) => path.join(root, '.codex-tmp', 'verification', 'offline.json');
export function saveOfflineResult(root, result) {
  const file = lastFile(root);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(result, null, 2));
  renameSync(temporary, file);
}

export function previousOfflineResult(root, checks) {
  const file = lastFile(root);
  if (!existsSync(file)) return { status: 'NOT_VERIFIED' };
  try {
    const result = JSON.parse(readFileSync(file, 'utf8'));
    const same = reusable(result, { scope: 'offline', checks, inputs: offlineIdentity(root) });
    return {
      status: same ? 'MATCHED' : 'NOT_REUSABLE',
      finishedAt: result.finishedAt,
      previousStatus: result.status,
      elapsedMs: result.elapsedMs
    };
  } catch {
    return { status: 'NOT_VERIFIED' };
  }
}
