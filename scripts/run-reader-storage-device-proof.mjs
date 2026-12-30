import { proofActivity } from './isolated-proof-avd.mjs';
import { checkAndroidArtifact } from './android-artifact.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { projectRootFromScript } from './adb-runtime.mjs';
import { installCheckedDeviceApk } from './device-apk-install.mjs';
import { buildDeviceProof } from './device-proof-build.mjs';
import { pollDeviceProofReceipt, readAndroidSdkVersion } from './device-proof-runtime.mjs';
import { proofDeviceForSerial, withProofStorage } from './review-proof-checkpoint.mjs';
import { resolveNewScratchOutput } from './scratch-output.mjs';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    output: { type: 'string' },
    apk: { type: 'string' },
    build: { type: 'boolean' },
    'first-install': { type: 'boolean' },
    'journal-only': { type: 'boolean' },
    'sidecar-only': { type: 'boolean' },
    'seed-only': { type: 'string' }
  }
});
const { serial } = values;
if (!serial || !values.output) throw new Error('--serial and --output are required');
const root = projectRootFromScript(import.meta.url);
const output = resolveNewScratchOutput(
  path.join(root, '.codex-tmp'),
  values.output,
  'Use a new output file under .codex-tmp'
);
if (values.build && values.apk) throw new Error('Choose --build or --apk');
if ([values['journal-only'], values['sidecar-only'], values['seed-only']].filter(Boolean).length > 1)
  throw new Error('Choose --journal-only, --sidecar-only or --seed-only');
if (values['seed-only'] && !['ordinary', 'supported', 'large', 'overbytes'].includes(values['seed-only']))
  throw new Error('Unsupported fixture profile');
const entry = 'dev/reader-storage-proof/index.tsx';
let artifact = values.apk && checkAndroidArtifact(root, path.resolve(values.apk), { entry });
const api = readAndroidSdkVersion(serial, { timeout: 60000 });
const device = proofDeviceForSerial(serial, api);
const { adb, package: pkg } = device;
const firstInstall = Boolean(values['first-install']);
if (firstInstall && !values.build && !values.apk) throw new Error('First install requires --build or --apk');
if (values.build) {
  const build = buildDeviceProof(root, {
    name: 'reader-storage-proof',
    entryFile: entry,
    scheme: 'wzreaderproofv2'
  });
  values.apk = build.apk;
  artifact = build.artifact;
  console.log(`Proof APK: ${values.apk}`);
}
await withProofStorage({ device }, async () => {
  const before = firstInstall ? null : device.identity();
  let expectedBuildId = artifact?.buildId;
  const installation =
    values.apk &&
    installCheckedDeviceApk(root, artifact, {
      adb,
      pkg,
      apk: path.resolve(values.apk),
      expected: before,
      allowNew: firstInstall
    });
  const installedIdentity = device.identity();
  if (before && !isDeepStrictEqual({ ...installedIdentity, apkSha256: before.apkSha256 }, before))
    throw new Error('Installation identity changed; device changes frozen');
  if (installation && installedIdentity.apkSha256 !== installation.apkSha256)
    throw new Error('Installed proof APK checksum mismatch');
  const results = [];
  mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  const context = {
    ...installedIdentity,
    serial,
    api: String(api)
  };
  const receiptPollMs = 500;
  const readerPid = () => adb('shell', 'pidof', pkg).trim();
  async function initialReaderPid() {
    try {
      return readerPid();
    } catch (error) {
      // On Android 10, am start -W can finish before pidof sees the process. Retry the lookup only.
      if (error.status !== 1 || error.stdout !== '' || error.stderr !== '') throw error;
      await delay(receiptPollMs);
      return readerPid();
    }
  }

  async function launch(mode, profile, checkpoint = 'passed') {
    adb('shell', 'am', 'force-stop', pkg);
    const token = randomUUID().replaceAll('-', '');
    adb(
      'shell',
      'am',
      'start',
      '-W',
      '-n',
      proofActivity,
      '-a',
      'android.intent.action.VIEW',
      '-d',
      `wzreaderproofv2://${mode}/${profile}/${token}`
    );
    const pid = await initialReaderPid();
    if (!/^[1-9]\d*$/u.test(pid)) throw new Error(`Expected one live Reader process for ${mode}/${profile}`);
    return pollDeviceProofReceipt(
      adb,
      pkg,
      'cache/reader-storage-proof.json',
      token,
      180000,
      receiptPollMs,
      `Proof ${mode}/${profile} timed out`,
      (receipt) => {
        if (receipt.mode !== mode || receipt.profile !== profile)
          throw new Error(`Receipt does not belong to ${mode}/${profile}`);
        if (!/^[a-f0-9]{32}$/u.test(receipt.buildId) || (expectedBuildId && receipt.buildId !== expectedBuildId))
          throw new Error(`Invalid receipt build identity for ${mode}/${profile}`);
        if (
          !/^process-[a-f0-9]{32}$/u.test(receipt.processSessionId) ||
          results.some((previous) => previous.processSessionId === receipt.processSessionId) ||
          readerPid() !== pid
        )
          throw new Error(`Invalid or reused process identity for ${mode}/${profile}`);
        if (receipt.checkpoint !== checkpoint || receipt.isDev !== false || receipt.isHermes !== true)
          throw new Error(`Proof ${mode}/${profile} failed: ${JSON.stringify(receipt)}`);
        const transport = receipt.actionTransport;
        if (
          mode === 'poll-journal-exercise' &&
          (transport?.transportAttempts !== 4 ||
            transport.durableClaimObservedBeforeSend !== true ||
            transport.pendingAtCheckpoint !== true)
        )
          throw new Error(
            `Incomplete ${mode} receipt: expected four transport attempts, a durable claim before dispatch and a request still in flight`
          );
        if (
          mode === 'poll-journal-reopen' &&
          (transport?.retryTransports !== 0 ||
            transport.pendingTransportRetained !== true ||
            receipt.ownFixtureRemoved !== true)
        )
          throw new Error(
            `Incomplete ${mode} receipt: expected a recovered pending request, zero retry transports and the fixture removed`
          );
        expectedBuildId = receipt.buildId;
        results.push({ ...receipt, pid });
        writeFileSync(output, JSON.stringify({ ...context, results }, null, 2));
        console.log(
          `${context.api} ${mode}/${profile}: ${checkpoint} (${Math.round(receipt.elapsedMs)} ms), PID ${pid}`
        );
        return receipt;
      }
    );
  }
  if (values['journal-only']) {
    await launch('poll-journal-exercise', 'ordinary');
    await launch('poll-journal-reopen', 'ordinary');
  } else if (values['sidecar-only']) {
    for (const mode of ['settings-hang', 'cleanup-remove-hang', 'cleanup-keys-hang']) {
      await launch('seed', 'ordinary');
      await launch(mode, 'ordinary');
      await launch(mode === 'settings-hang' ? 'verify-updated' : 'verify', 'ordinary');
    }
  } else if (values['seed-only']) {
    await launch('seed', values['seed-only']);
  } else {
    for (const profile of ['ordinary', 'supported', 'large', 'overbytes']) {
      await launch('seed', profile);
      await launch('migrate', profile);
      await launch('verify', profile);
    }
    for (const phase of ['before-commit', 'after-commit', 'after-first-delete', 'after-delete']) {
      await launch('seed', 'large');
      await launch(phase, 'large', 'paused');
      await launch('verify', 'large');
    }
    await launch('seed', 'ordinary');
    await launch('cleanup-failure', 'ordinary');
    await launch('verify-updated', 'ordinary');
    for (const profile of ['ordinary', 'large']) {
      await launch('seed', profile);
      await launch('exercise', profile);
    }
  }
  adb('shell', 'am', 'force-stop', pkg);
  if (!isDeepStrictEqual(device.identity(), installedIdentity)) throw new Error('Installation identity changed');
  console.log(`Saved ${results.length} real Android receipts to ${output}`);
});
