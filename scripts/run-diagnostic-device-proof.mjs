import ts from 'typescript';
import { checkoutIdentity, finishAndroidBuild } from './android-artifact.mjs';
import { readDeviceProofReceipt } from './device-proof-runtime.mjs';
import { runProofCleanup } from './proof-cleanup.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { installDeviceApk, readIsolatedDeviceApk } from './device-apk-install.mjs';
import { readProofAvd, selectConnectedProofDevice } from './isolated-proof-avd.mjs';
import { deviceProofFixture, prepareProofInputs } from './device-proof-build.mjs';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  archiveDiagnosticSymbols,
  retraceNativeDiagnosticEvent,
  symbolicateDiagnosticEvent
} from './diagnostic-symbols.mjs';

const expectedAvd = 'WZ_ImageRuntime_Test_API35';
const packageName = 'com.wz.reader';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} [requestedSerial] */
export function selectDiagnosticProofSerial(devices, avdName, requestedSerial) {
  return selectConnectedProofDevice(devices, avdName, expectedAvd, requestedSerial).serial;
}

function resolvesFault(mode, stack) {
  if (mode === 'java')
    return /DiagnosticsProofFaultActivity\.onCreate\(DiagnosticsProofFaultActivity\.java:[1-9][0-9]*\)/u.test(stack);
  const name = {
    js: 'diagnosticProofJsFault',
    renderer: 'DiagnosticProofRenderer',
    promise: 'diagnosticProofPromiseFault'
  }[mode];
  // Hermes mappings may omit the function name. Bind the first proof frame to the actual trigger body.
  const frame = /dev[/\\]diagnostics-proof[/\\]index\.tsx:(\d+):\d+\)/u.exec(stack);
  if (!frame || !name) return false;
  const filename = path.join(root, 'dev/diagnostics-proof/index.tsx');
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest);
  const trigger = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!trigger || !ts.isFunctionDeclaration(trigger) || !trigger.body) return false;
  const line = Number(frame[1]) - 1;
  return (
    line >= source.getLineAndCharacterOfPosition(trigger.body.getStart(source)).line &&
    line <= source.getLineAndCharacterOfPosition(trigger.body.getEnd()).line
  );
}

export function verifyDiagnosticProof({ mode, ready, after, symbolsDirectory }) {
  if (ready.mode !== (mode === 'java' ? 'export' : mode) || after.mode !== 'export')
    throw new Error('Diagnostic proof mode mismatch.');
  if (![ready, after].every((value) => value.isHermes === true && value.isDev === false))
    throw new Error('Proof did not run in Release Hermes.');
  if (!/^[a-f0-9]{32}$/u.test(ready.buildId) || after.buildId !== ready.buildId)
    throw new Error('Proof build identity mismatch.');
  if (
    !/^process-[a-f0-9]{32}$/u.test(ready.processSessionId) ||
    !/^process-[a-f0-9]{32}$/u.test(after.processSessionId) ||
    ready.processSessionId === after.processSessionId
  )
    throw new Error('Proof did not restart into a different process.');
  if (
    ![ready, after].every((value) => /^session-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/u.test(value.appSessionId)) ||
    ready.appSessionId === after.appSessionId ||
    !/^trace-[1-9][0-9]*$/u.test(ready.pendingTraceId)
  )
    throw new Error('Proof JS app session or pending operation identity is invalid.');
  if (after.health?.available !== true) throw new Error('Native diagnostic storage unavailable.');
  const channels = ['jsLines', 'nativeLines', 'crashLines'];
  const all = Object.fromEntries(
    channels.map((channel) => {
      if (typeof after[channel] !== 'string') throw new Error('Diagnostic snapshot channel missing.');
      if (after[channel].includes('PRIVATE_TEST_PAYLOAD')) throw new Error('Diagnostic private payload leaked.');
      return [
        channel,
        after[channel]
          .split(/\r?\n/u)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      ];
    })
  );
  const persistedByChannel = Object.values(all).map((events) =>
    events.filter((event) => event.buildId === ready.buildId && event.processSessionId === ready.processSessionId)
  );
  const persisted = persistedByChannel.flat();
  // A crash snapshot may repeat the pending tail of the JS journal. Preserve each channel's own order.
  const pendingByChannel = persistedByChannel.map((events) =>
    events.filter((event) => event.traceId === ready.pendingTraceId && event.operation === 'startup')
  );
  const pending = pendingByChannel.flat();
  if (
    pending[0]?.phase !== 'intent' ||
    pending.at(-1)?.phase !== 'apply' ||
    pendingByChannel.some((events) =>
      events.some(
        (event, index) =>
          event.appSessionId !== ready.appSessionId ||
          !['intent', 'apply'].includes(event.phase) ||
          (event.phase === 'intent' && events[index - 1]?.phase === 'apply')
      )
    )
  )
    throw new Error(`Missing, reordered or completed ${mode} pending operation before the fault.`);
  const operation = mode === 'java' ? 'native-crash' : mode === 'promise' ? 'unhandled-rejection' : 'js-error';
  const event = all[mode === 'promise' ? 'jsLines' : 'crashLines'].find(
    (event) =>
      event.buildId === ready.buildId &&
      event.processSessionId === ready.processSessionId &&
      event.operation === operation &&
      event.phase === 'finish' &&
      event.isFatal === (mode !== 'promise')
  );
  if (!event) throw new Error(`Missing retained ${mode} fault evidence.`);
  if (mode !== 'java' && event.appSessionId !== ready.appSessionId) throw new Error('Fault JS app session mismatch.');
  // Fatal events can be copied into both the crash snapshot and the regular journal.
  const faultEventCount = new Set(
    persisted
      .filter((event) => event.operation === operation)
      .map((event) => JSON.stringify(event, Object.keys(event).sort()))
  ).size;
  if (faultEventCount !== 1) throw new Error(`Expected exactly one distinct ${mode} exception record.`);
  const exits = all.nativeLines.filter(
    (event) => event.operation === 'previous-exit' && event.processSessionId === after.processSessionId
  );
  const [previousExit] = exits;
  const expectedReasons =
    mode === 'promise'
      ? ['user-stopped']
      : mode === 'java'
        ? ['crash']
        : [
            'crash',
            'native-crash',
            'anr',
            'low-memory',
            'resource-limit',
            'user-stopped',
            'self-exit',
            'signal',
            'other'
          ];
  if (
    exits.length !== 1 ||
    previousExit.buildId !== after.buildId ||
    previousExit.previousBuildId !== ready.buildId ||
    previousExit.previousProcessSessionId !== ready.processSessionId ||
    previousExit.state !== 'available' ||
    !expectedReasons.includes(previousExit.exitReason)
  )
    throw new Error(`Missing or ambiguous ${mode} previous-exit evidence.`);
  const symbolicatedStack =
    mode === 'java'
      ? retraceNativeDiagnosticEvent(event, symbolsDirectory)
      : symbolicateDiagnosticEvent(event, symbolsDirectory);
  if (!resolvesFault(mode, symbolicatedStack))
    throw new Error(`The ${mode} stack did not resolve to the proof source.`);
  return {
    mode,
    buildId: ready.buildId,
    appSessionId: ready.appSessionId,
    pendingTraceId: ready.pendingTraceId,
    lastPendingPhase: pending.at(-1).phase,
    faultEventCount,
    faultProcessSessionId: ready.processSessionId,
    restartProcessSessionId: after.processSessionId,
    previousExit: previousExit.exitReason,
    symbolicatedStack
  };
}

async function waitFor(label, read, accept, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (accept(value)) return value;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}.`);
}

export async function runDiagnosticDeviceProof() {
  const android = path.join(root, 'android');
  const env = unsignedReleaseChildEnv(process.env, {});
  const buildEnv = { ...env, NODE_ENV: 'production' };
  // Two channels of four 2 MiB segments plus crash metadata can expand sixfold in JSON.
  const execute = (args) =>
    execFileSync('adb', args, {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
      maxBuffer: 128 * 1024 * 1024
    });
  const serial = selectDiagnosticProofSerial(
    execute(['devices']),
    (device) => readProofAvd((...args) => execute(['-s', device, ...args])),
    process.env.ANDROID_SERIAL
  );
  const adb = (...args) => execute(['-s', serial, ...args]);
  const pid = () => {
    let output;
    try {
      output = adb('shell', 'pidof', packageName).trim();
    } catch (error) {
      if (error.status === 1 && error.stdout === '' && error.stderr === '') return '';
      throw error;
    }
    if (!/^[1-9]\d*(?:\s+[1-9]\d*)*$/u.test(output)) throw new Error('Invalid diagnostic proof pidof result.');
    return output;
  };
  if (pid()) throw new Error('Close the app on the isolated AVD before starting this proof.');
  const initialInstallation = readIsolatedDeviceApk(adb, packageName);
  if (!existsSync(path.join(android, 'diagnostic-build.json')))
    throw new Error('Fresh diagnostic prebuild is required.');
  const scratchRoot = path.join(root, '.codex-tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const fixture = mkdtempSync(path.join(scratchRoot, 'diagnostic-device-proof-'));
  const reportPath = path.join(scratchRoot, `diagnostic-device-proof-report-${randomUUID()}.json`);
  const proofDir = path.join(fixture, 'build');
  const ordinaryDir = path.join(fixture, 'ordinary', 'build');
  const productionApk = path.join(ordinaryDir, 'outputs/apk/release/app-release.apk');
  const isolatedArgs = (dir) => [
    process.platform === 'win32' ? `"-PwzProofBuildDir=${dir}"` : `-PwzProofBuildDir=${dir}`,
    '-I',
    '../scripts/android-test-build.gradle'
  ];
  const gradle = (args) => {
    const wrapper = path.join(android, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
    const result = spawnSync(
      wrapper,
      [...args, '-PreactNativeArchitectures=x86_64', '--max-workers=4', '--no-daemon'],
      {
        cwd: android,
        env: buildEnv,
        shell: process.platform === 'win32',
        stdio: 'inherit'
      }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Gradle failed: ${result.status}`);
  };
  let proofInstallation;
  /** @type {'unchanged' | 'rebuild-and-reinstall' | 'device-frozen'} */
  let restorePolicy = 'unchanged';
  let proofPassed = false;
  let restorePassed = false;
  let symbols;
  const results = [];
  let primaryFailure;
  try {
    const contents = deviceProofFixture(android, fixture, {
      entryFile: 'dev/diagnostics-proof/index.tsx',
      scheme: 'wzdiag',
      javaFault: true
    });
    mkdirSync(path.join(fixture, 'java'), { recursive: true });
    writeFileSync(path.join(fixture, 'java', 'DiagnosticsProofFaultActivity.java'), contents.java);
    writeFileSync(path.join(fixture, 'AndroidManifest.xml'), contents.manifest);
    const init = path.join(fixture, 'init.gradle');
    writeFileSync(init, contents.init);
    const inputs = prepareProofInputs(root, 'dev/diagnostics-proof/index.tsx', buildEnv);
    const checkout = checkoutIdentity(root);
    gradle([
      ...isolatedArgs(proofDir),
      '-I',
      process.platform === 'win32' ? `"${init}"` : init,
      ':app:assembleRelease'
    ]);
    const proofApk = path.join(fixture, 'diagnostic-proof-release.apk');
    copyFileSync(path.join(proofDir, 'outputs/apk/release/app-release.apk'), proofApk);
    finishAndroidBuild(root, proofApk, inputs, contents.buildId, 'proof', checkout);
    // Archive this proof APK's actual R8 mapping and Hermes map under its independent build identity.
    const { directory } = archiveDiagnosticSymbols({
      rootDir: fixture,
      appBuildDir: proofDir,
      buildId: contents.buildId,
      apkPaths: [proofApk],
      gitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', env }).trim()
    });
    symbols = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    proofInstallation = installDeviceApk({
      adb,
      pkg: packageName,
      apk: proofApk,
      allowNew: true,
      expected: initialInstallation,
      previousApk: path.join(fixture, 'previous.apk'),
      install: () => {
        restorePolicy = 'device-frozen';
        adb('install', '-r', proofApk);
      }
    });
    restorePolicy = 'rebuild-and-reinstall';
    // Installation can restart the process; this fixture reads its deep link only on mount.
    adb('shell', 'am', 'force-stop', packageName);
    const readSnapshot = () =>
      readDeviceProofReceipt(
        () => adb('shell', 'run-as', packageName, 'cat', 'cache/diagnostic-proof.json'),
        'Diagnostic snapshot exceeded the bounded subprocess output limit.'
      );
    const launch = async (mode, checkpoint = 'ready') => {
      const token = randomUUID().replaceAll('-', '');
      adb(
        'shell',
        'am',
        'start',
        '-n',
        `${packageName}/.MainActivity`,
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `wzdiag://${mode}/${token}`
      );
      const snapshot = await waitFor(
        `${mode} ${checkpoint} snapshot`,
        readSnapshot,
        (value) => value?.proofToken === token && value?.checkpoint === checkpoint
      );
      if (snapshot.mode !== mode) throw new Error('Diagnostic proof mode mismatch.');
      return snapshot;
    };
    for (const mode of ['java', 'js', 'renderer', 'promise']) {
      process.stdout.write(`Diagnostic proof: ${mode}\n`);
      const ready = await launch(mode === 'java' ? 'export' : mode, mode === 'promise' ? 'settled' : 'ready');
      if (mode === 'java') adb('shell', 'am', 'start', '-n', `${packageName}/.DiagnosticsProofFaultActivity`);
      if (mode === 'promise') adb('shell', 'am', 'force-stop', packageName);
      await waitFor(`${mode} process exit`, pid, (value) => value === '');
      // ActivityManager exit attribution is collected after the crashed process has gone away.
      const after = await launch('export');
      results.push(verifyDiagnosticProof({ mode, ready, after, symbolsDirectory: directory }));
      adb('shell', 'am', 'force-stop', packageName);
    }
    proofPassed = true;
  } catch (error) {
    primaryFailure = { error };
    throw error;
  } finally {
    const errors = [];
    const status = () => (proofPassed && restorePassed && errors.length === 0 ? 'PASS' : 'FAILED');
    runProofCleanup(
      primaryFailure,
      'Diagnostic proof cleanup failed',
      [
        () => {
          if (restorePolicy === 'rebuild-and-reinstall') adb('shell', 'am', 'force-stop', packageName);
        },
        () => {
          // Only a successful proof installation requires restoring the ordinary entry.
          if (restorePolicy === 'rebuild-and-reinstall') {
            const composer = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:composer'], {
              cwd: root,
              env: buildEnv,
              shell: process.platform === 'win32',
              stdio: 'inherit'
            });
            if (composer.error) throw composer.error;
            if (composer.status !== 0) throw new Error('Composer build failed while restoring the production entry.');
            gradle([...isolatedArgs(ordinaryDir), ':app:assembleRelease']);
            installDeviceApk({
              adb,
              pkg: packageName,
              apk: productionApk,
              expected: proofInstallation,
              previousApk: path.join(fixture, 'installed-proof.apk')
            });
          }
          restorePassed = restorePolicy !== 'device-frozen';
        },
        () => {
          if (path.dirname(path.resolve(fixture)) !== path.resolve(scratchRoot))
            throw new Error('Invalid proof cleanup path.');
          rmSync(fixture, { recursive: true, force: true });
        },
        () => {
          writeFileSync(
            reportPath,
            `${JSON.stringify({ status: status(), serial, symbols, scenarios: results, restorePassed }, null, 2)}\n`
          );
        },
        () => {
          process.stdout.write(
            `${JSON.stringify({
              status: status(),
              serial,
              reportPath,
              scenarios: results.map(({ mode, buildId, previousExit }) => ({ mode, buildId, previousExit }))
            })}\n`
          );
        }
      ],
      errors
    );
  }
  return { reportPath, scenarios: results };
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    process.stderr.write(
      'This runner takes no arguments. Set ANDROID_SERIAL to select a connected diagnostic proof AVD.\n'
    );
    process.exitCode = 1;
  } else
    runDiagnosticDeviceProof().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
