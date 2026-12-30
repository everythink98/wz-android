import { checkAndroidArtifact, checkReplayInputs, recordReplayInput } from './android-artifact.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { resolveNewScratchOutput } from './scratch-output.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { projectRootFromScript } from './adb-runtime.mjs';
import { installCheckedDeviceApk } from './device-apk-install.mjs';
import { buildDeviceProof } from './device-proof-build.mjs';
import { pollDeviceProofReceipt, readAndroidSdkVersion, readDeviceProofReceipt } from './device-proof-runtime.mjs';
import { assertCompleteDeviceReplay, runAgentDevice } from './agent-device-runtime.mjs';
import { createStagedProofFiles } from './staged-proof-files.mjs';
import { withProofNotificationPermission } from './review-proof-notification-permission.mjs';
import { proofDeviceForSerial, resumeProofCheckpoint, withProofCheckpoint } from './review-proof-checkpoint.mjs';
import {
  completeContentChainMetrics,
  completeDeepContentMetrics,
  completePendingPollMetrics,
  completeReviewProofResults,
  completeReadingEntryMetrics
} from './review-content-chain-metrics.mjs';

// Same dedicated storage AVD and ownership marker as the existing storage proof.
const root = projectRootFromScript(import.meta.url);
const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    output: { type: 'string' },
    apk: { type: 'string' },
    build: { type: 'boolean' },
    acceptance: { type: 'string' },
    'resume-restore': { type: 'boolean' },
    'exercise-failure': { type: 'string' }
  }
});
if (!values.serial || !values.output || (!values['resume-restore'] && Boolean(values.apk) === Boolean(values.build)))
  throw new Error('Use --serial --output and exactly one of --apk / --build');
const coldRecovery = values.acceptance === 'cold-recovery';
const recovery = coldRecovery || values.acceptance === 'recovery';
if (values.acceptance && !['boundaries', 'recovery', 'cold-recovery', 'notification'].includes(values.acceptance))
  throw new Error('Unknown acceptance mode');
if (
  values['exercise-failure'] &&
  (!values.acceptance || !['after-replay', 'app-stop', 'cancel-import'].includes(values['exercise-failure']))
)
  throw new Error('Use --exercise-failure after-replay, app-stop or cancel-import with --acceptance');
if (values['exercise-failure'] === 'cancel-import' && !recovery)
  throw new Error('cancel-import requires recovery acceptance');
if (values['resume-restore'] && (values.apk || values.build || values.acceptance || values['exercise-failure']))
  throw new Error('Resume cannot install or run new acceptance');
const entry = 'dev/review-remediation-proof/index.tsx';
const replays = {};
let artifact = values.apk && checkAndroidArtifact(root, path.resolve(values.apk), { entry });
const output = resolveNewScratchOutput(
  path.join(root, '.codex-tmp'),
  values.output,
  'Use a new receipt file under .codex-tmp'
);
const sdk = coldRecovery || values['resume-restore'] ? readAndroidSdkVersion(values.serial) : undefined;
const checkpointDevice = proofDeviceForSerial(values.serial, sdk);
const { adb, avd, package: pkg } = checkpointDevice;
const before = checkpointDevice.identity();
const checkpointDirectory = path.join(root, '.codex-tmp', 'review-remediation-checkpoints', avd);
if (values['resume-restore']) {
  const checkpoint = await resumeProofCheckpoint({ directory: checkpointDirectory, device: checkpointDevice });
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify({ checkpoint, ...checkpointDevice.identity() }, null, 2));
  console.log(`Checkpoint restored: ${output}`);
  process.exit(0);
}
if (values.build) {
  const built = buildDeviceProof(root, {
    name: 'review-remediation-proof',
    entryFile: entry,
    scheme: 'wzreviewproofv2'
  });
  values.apk = built.apk;
  artifact = built.artifact;
  console.log(`Proof APK: ${values.apk}`);
}
const install = () =>
  installCheckedDeviceApk(root, artifact, { adb, pkg, apk: path.resolve(values.apk), expected: before });
let context;
let businessResult;

function assertReceiptIdentity(receipt) {
  if (
    !artifact.buildId ||
    receipt.buildId !== artifact.buildId ||
    receipt.isHermes !== true ||
    receipt.isDev !== false ||
    (values.acceptance && receipt.mode !== values.acceptance)
  )
    throw new Error('Review proof receipt identity mismatch');
}

function completeDeletionBoundaries({ restored, results }) {
  return (
    restored === true &&
    Array.isArray(results) &&
    results.length === 27 &&
    [999, 1000, 1001].every((count) =>
      [1, 2, 3].every((day) =>
        ['favorites', 'history', 'followedUsers'].every((collection) =>
          results.some(
            (row) =>
              row?.count === count && row.day === day && row.collection === collection && row.present === (day === 3)
          )
        )
      )
    )
  );
}

function runReplay(file, session, environment, timeout) {
  recordReplayInput(root, replays, file);
  const destination = path.join(path.dirname(output), session);
  const junit = destination + '.junit.xml';
  runAgentDevice(
    [
      'test',
      file,
      '--retries',
      '0',
      '--fail-fast',
      '--artifacts-dir',
      destination,
      '--platform',
      'android',
      '--serial',
      values.serial,
      '--device',
      avd.replaceAll('_', ' '),
      '--session',
      session,
      '--reporter',
      'default',
      '--reporter',
      `junit:${junit}`,
      ...environment
    ],
    { timeout, cwd: root }
  );
  assertCompleteDeviceReplay(readFileSync(junit, 'utf8'), file, session);
}

function cancellationReplay(source) {
  const lines = source.split(/\r?\n/u);
  const selectsInvalid = (line) => line.trim() === 'press text="${INVALID_FILE}"';
  if (lines.filter(selectsInvalid).length !== 1)
    throw new Error('cancel-import requires exactly one invalid file selection');
  return [
    ...lines.slice(0, lines.findIndex(selectsInvalid)),
    'back',
    'wait 1000',
    'wait label="核对保护" 10000',
    'press label="核对保护"',
    ''
  ].join('\n');
}

function writeSuccessfulProof(outcome) {
  try {
    const after = checkpointDevice.identity();
    if (after.uid !== before.uid || after.firstInstallTime !== before.firstInstallTime)
      throw new Error('Installation identity changed');
    if (after.apkSha256 !== artifact.sha256) throw new Error('Installed review proof APK changed');
    checkReplayInputs(root, replays);
    writeFileSync(
      output,
      JSON.stringify(
        { ...context, replays, business: outcome.result, restoration: outcome.checkpoint, passed: true },
        null,
        2
      )
    );
  } catch (cause) {
    throw Object.assign(cause instanceof Error ? cause : new Error(String(cause)), { checkpoint: outcome.checkpoint });
  }
}

function writeFailedProof(error, unconfirmedFiles = []) {
  try {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(
      output,
      JSON.stringify(
        {
          ...context,
          business: businessResult,
          restoration: error.checkpoint,
          passed: false,
          error: String(error),
          causes: error.errors?.map(String),
          ...(unconfirmedFiles.length ? { unconfirmedFiles } : {})
        },
        null,
        2
      )
    );
  } catch (reportError) {
    throw Object.assign(new AggregateError([error, reportError], 'Review proof and failure report both failed'), {
      checkpoint: error.checkpoint
    });
  }
}

if (values.acceptance) {
  const mode = values.acceptance;
  const token = randomUUID().replaceAll('-', '');
  const session = `remediation-${mode}-${token}`;
  const deviceFiles = createStagedProofFiles((file) => adb('shell', 'rm', '-f', file));
  /** @param {'first' | 'passed' | 'cancelled'} expectation */
  const waitForReceipt = (expectation = 'first') =>
    pollDeviceProofReceipt(
      adb,
      pkg,
      `cache/acceptance-${mode}.json`,
      token,
      90000,
      500,
      `Acceptance timed out: ${mode}`,
      (receipt) => {
        assertReceiptIdentity(receipt);
        businessResult = receipt;
        mkdirSync(path.dirname(output), { recursive: true });
        writeFileSync(output, JSON.stringify({ ...context, ...receipt }, null, 2));
        if (receipt.checkpoint === 'failed') throw new Error(`Acceptance failed: ${mode}; see ${output}`);
        if (expectation === 'cancelled') {
          if (
            receipt.checkpoint === 'checked' &&
            receipt.invalidImports === 0 &&
            receipt.notificationIntentChecks === 2 &&
            Array.isArray(receipt.stages) &&
            receipt.stages.length === 2 &&
            receipt.stages.every((stage) => stage === 'recovery-preserved')
          )
            return receipt;
          if (receipt.checkpoint === 'passed' || receipt.invalidImports > 0)
            throw new Error('cancel-import unexpectedly completed an import');
          return;
        }
        if (expectation === 'first' || receipt.checkpoint === 'passed') return receipt;
      }
    );
  try {
    const outcome = await withProofCheckpoint({
      privateStorage: true,
      directory: checkpointDirectory,
      device: checkpointDevice,
      prepare: install,
      run: async () => {
        context = { ...checkpointDevice.identity(), serial: values.serial, ...(sdk ? { api: sdk } : {}) };
        /** @type {{ kind: 'none' } | { kind: 'failed', error: unknown }} */
        let replayFailure = { kind: 'none' };
        try {
          adb('shell', 'am', 'force-stop', pkg);
          adb(
            'shell',
            'am',
            'start',
            '-n',
            `${pkg}/.MainActivity`,
            '-f',
            '0x10008000',
            '-a',
            'android.intent.action.VIEW',
            '-d',
            `wzreviewproofv2://${mode}/${token}`
          );
          await waitForReceipt();
          if (values['exercise-failure'] === 'app-stop') {
            checkpointDevice.stop();
            throw new Error('Controlled App interruption');
          }
          if (mode !== 'boundaries') {
            const environment = [];
            if (recovery) {
              for (const kind of ['valid', 'invalid']) {
                const name = `acc-${token.slice(0, 8)}-${kind}.json`;
                const file = path.join(path.dirname(output), name);
                writeFileSync(file, adb('shell', 'run-as', pkg, 'cat', `cache/acceptance-${kind}.json`), {
                  flag: 'wx'
                });
                const remote = deviceFiles.register(`/sdcard/Download/${name}`);
                adb('push', file, remote);
                environment.push('-e', `${kind.toUpperCase()}_FILE=${name}`);
              }
            }
            let replay = path.join(root, `dev/review-remediation-proof/${recovery ? 'recovery' : mode}.ad`);
            if (values['exercise-failure'] === 'cancel-import') {
              const canceled = cancellationReplay(readFileSync(replay, 'utf8'));
              replay = `${output}.ad`;
              writeFileSync(replay, canceled, { flag: 'wx' });
            }
            // Allow 30 seconds for runner startup and JUnit output beyond the replay's own budget.
            runReplay(replay, session, environment, recovery ? 210_000 : 150_000);
            if (values['exercise-failure'] === 'cancel-import') {
              await waitForReceipt('cancelled');
              throw new Error('Controlled import cancellation');
            }
          }
          const result = await waitForReceipt('passed');
          if (
            (recovery &&
              !(
                result.notificationIntentChecks >= 2 &&
                result.stages?.includes('recovery-preserved') &&
                result.stages.includes('invalid-import-preserved')
              )) ||
            (coldRecovery &&
              !(
                result.legacyReads >= 2 &&
                result.restoredHistoryCount === 5002 &&
                result.stages?.includes('cold-legacy-merged')
              )) ||
            (mode === 'boundaries' && !completeDeletionBoundaries(result))
          )
            throw new Error('Incomplete acceptance evidence');
          if (values['exercise-failure'] === 'after-replay')
            throw new Error('Controlled failure after business replay');
          return result;
        } catch (error) {
          replayFailure = { kind: 'failed', error };
          try {
            writeFileSync(
              `${output}.png`,
              execFileSync('adb', ['-s', values.serial, 'exec-out', 'screencap', '-p'], {
                env: unsignedReleaseChildEnv(process.env, {}),
                maxBuffer: 16 * 1024 * 1024
              })
            );
          } catch (captureError) {
            if (error instanceof Error) Object.assign(error, { captureError: String(captureError) });
          }
          throw error;
        } finally {
          deviceFiles.release(replayFailure);
        }
      }
    });
    writeSuccessfulProof(outcome);
    console.log(`Acceptance ${mode} and database restoration passed. Receipt: ${output}`);
  } catch (error) {
    try {
      const latest = readDeviceProofReceipt(() => adb('shell', 'run-as', pkg, 'cat', `cache/acceptance-${mode}.json`));
      if (latest?.token === token) {
        assertReceiptIdentity(latest);
        businessResult = latest;
      }
    } catch (refreshError) {
      if (error instanceof Error) Object.assign(error, { refreshError: String(refreshError) });
    }
    writeFailedProof(error, deviceFiles.unconfirmedFiles());
    throw error;
  }
} else {
  try {
    const outcome = await withProofCheckpoint({
      privateStorage: true,
      directory: checkpointDirectory,
      device: checkpointDevice,
      prepare: install,
      run: async () => {
        context = { ...checkpointDevice.identity(), serial: values.serial };
        const token = randomUUID().replaceAll('-', '');
        adb('shell', 'am', 'force-stop', pkg);
        await withProofNotificationPermission({ adb, pkg }, async (grantNotifications) => {
          adb(
            'shell',
            'am',
            'start',
            '-W',
            '-n',
            `${pkg}/.MainActivity`,
            '-a',
            'android.intent.action.VIEW',
            '-d',
            `wzreviewproofv2://run/${token}`
          );
          mkdirSync(path.dirname(output), { recursive: true });
          let count = -1;
          const readingActions = new Set();
          await pollDeviceProofReceipt(
            adb,
            pkg,
            'cache/review-remediation-proof.json',
            token,
            8 * 60000,
            1000,
            'Device proof timed out',
            (receipt) => {
              assertReceiptIdentity(receipt);
              businessResult = { ...context, ...receipt };
              writeFileSync(output, JSON.stringify(businessResult, null, 2));
              if (receipt.checkpoint === 'grant-notifications') grantNotifications();
              const action = receipt.readingAction;
              if (action && !readingActions.has(action.id)) {
                const known = /^(cold|cached)-(1|2)$/.exec(action.id || '');
                const next = known?.[2] === '1' ? 'newest' : 'oldest';
                if (!known || action.to !== next || action.from !== (next === 'newest' ? 'oldest' : 'newest'))
                  throw new Error('Unknown controlled reading action');
                readingActions.add(action.id);
                runReplay(
                  path.join(root, 'dev/review-remediation-proof/reading-order.ad'),
                  `remediation-reading-${token}-${action.id}`,
                  [
                    '-e',
                    `FROM=${action.from === 'newest' ? '倒序' : '正序'}`,
                    '-e',
                    `TO=${action.to === 'newest' ? '倒序' : '正序'}`,
                    '-e',
                    `FIRST_FLOOR=${action.to === 'newest' ? 40 : 2}`,
                    '-e',
                    `BEFORE=${path.join(path.dirname(output), `reading-${action.id}-before.png`)}`,
                    '-e',
                    `AFTER=${path.join(path.dirname(output), `reading-${action.id}-after.png`)}`
                  ],
                  60_000
                );
                const encoded = Buffer.from(JSON.stringify({ token, id: action.id, passed: true })).toString('base64');
                adb(
                  'shell',
                  'run-as',
                  pkg,
                  'sh',
                  '-c',
                  `'echo ${encoded} | base64 -d > cache/reading-proof-action-${token}.json.tmp && mv cache/reading-proof-action-${token}.json.tmp cache/reading-proof-action-${token}.json'`
                );
              }
              if (count !== receipt.results.length) {
                count = receipt.results.length;
                console.log(`${receipt.checkpoint}: ${count} device checks`);
              }
              if (receipt.checkpoint === 'failed')
                throw new Error(JSON.stringify(receipt.results.filter((result) => !result.passed)));
              if (receipt.checkpoint === 'passed') {
                if (
                  !completeReviewProofResults(receipt.results) ||
                  !completeReadingEntryMetrics(receipt.results) ||
                  !completeContentChainMetrics(receipt.results) ||
                  !completePendingPollMetrics(receipt.results) ||
                  !completeDeepContentMetrics(receipt.results)
                )
                  throw new Error('Incomplete Release Hermes proof');
                console.log(`All ${receipt.results.length} business checks passed; restoring checkpoint.`);
                return receipt;
              }
            }
          );
        });
        return businessResult;
      }
    });
    writeSuccessfulProof(outcome);
    console.log(`Device proof and database restoration passed. Receipt: ${output}`);
  } catch (error) {
    writeFailedProof(error);
    throw error;
  }
}
