import { readInstalledDeviceApk } from './device-apk-install.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { runProofCleanup } from './proof-cleanup.mjs';
import { sharedApi35Avd } from './isolated-proof-avd.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
const proofNamespace = JSON.parse(
  readFileSync(new URL('../dev/reader-storage-proof/namespace.json', import.meta.url), 'utf8')
);

const databaseFiles = (file) => [file, `${file}-wal`, `${file}-shm`];
const version2Files = [
  'files/SQLite/reader-data.db',
  'databases/AsyncStorage',
  'files/SQLite/composer-journal.db'
].flatMap(databaseFiles);
const PROOF_DATABASE_FILES = [...version2Files, ...databaseFiles('files/SQLite/topic-drafts.db')];
const privateReader = `files/SQLite/${proofNamespace.directory}/reader-data.db`;
const privateSidecar = `databases/${proofNamespace.sidecar}`;
export const PRIVATE_PROOF_DATABASE_FILES = [
  privateReader,
  privateSidecar,
  `files/SQLite/${proofNamespace.directory}/composer-journal.db`,
  `files/SQLite/${proofNamespace.directory}/topic-drafts.db`
].flatMap(databaseFiles);

const hash = (bytes) => (bytes === null ? null : createHash('sha256').update(bytes).digest('hex'));
const storageAvds = new Map([
  [29, ['WZ_ReaderRecovery_API29_20261119']],
  [30, ['WZ_ReaderStorage_API30_20260910']],
  [35, ['WZ_ReaderStorage_API35_20260910', sharedApi35Avd]]
]);
const manifestPath = (directory) => path.join(directory, 'checkpoint.json');
const readManifest = (directory) => JSON.parse(readFileSync(manifestPath(directory), 'utf8'));
function saveManifest(directory, manifest) {
  const target = manifestPath(directory);
  writeFileSync(`${target}.tmp`, JSON.stringify(manifest, null, 2));
  renameSync(`${target}.tmp`, target);
}
function readFiles(device, paths = PROOF_DATABASE_FILES) {
  return Object.fromEntries(paths.map((file) => [file, device.read(file)]));
}
function hashes(files) {
  return Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, hash(bytes)]));
}
const validMode = (mode) => typeof mode === 'string' && /^(?:0|[1-7][0-7]{0,3})$/u.test(mode);
function validFileModes(paths, fileHashes, modes) {
  const keys = [...paths].sort();
  return (
    isDeepStrictEqual(Object.keys(fileHashes || {}).sort(), keys) &&
    isDeepStrictEqual(Object.keys(modes || {}).sort(), keys) &&
    paths.every((file) =>
      fileHashes[file] === null
        ? modes[file] === null
        : /^[a-f0-9]{64}$/u.test(fileHashes[file]) && validMode(modes[file])
    )
  );
}
function readModes(device, fileHashes) {
  const paths = Object.keys(fileHashes);
  const modes = Object.fromEntries(paths.map((file) => [file, device.mode(file)]));
  if (!validFileModes(paths, fileHashes, modes)) throw new Error('Checkpoint file modes are missing or invalid');
  return modes;
}
function assertIdentity(actual, expected) {
  if (
    ![...storageAvds.values()].some((names) => names.includes(actual.avd)) ||
    actual.package !== 'com.wz.reader' ||
    !actual.uid ||
    !actual.firstInstallTime ||
    !actual.apkSha256 ||
    (expected && !isDeepStrictEqual(actual, expected))
  )
    throw new Error('Proof installation identity changed or is not isolated');
}

const DEFAULT_LEASE_PORT = 42187;

async function acquireLease(directory, leasePort = DEFAULT_LEASE_PORT) {
  mkdirSync(directory, { recursive: true });
  // One dedicated AVD: an OS-owned lease also releases after a killed runner.
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', (cause) =>
      reject(new Error(`Checkpoint runner is locked (local port ${leasePort})`, { cause }))
    );
    server.listen({ host: '127.0.0.1', port: leasePort, exclusive: true }, resolve);
  });
  return () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

/** @template T @typedef {{ kind: 'passed', value: T } | { kind: 'failed', error: unknown }} ProofOutcome */

/** @template T @param {() => T | Promise<T>} operation @returns {Promise<ProofOutcome<T>>} */
async function captureProofOutcome(operation) {
  try {
    return { kind: 'passed', value: await operation() };
  } catch (error) {
    return { kind: 'failed', error };
  }
}

function checkpointFailure(error, checkpoint) {
  const failure = error instanceof Error ? error : new Error('Device proof failed', { cause: error });
  if (checkpoint === undefined) return failure;
  try {
    failure.checkpoint = checkpoint;
    return failure;
  } catch {
    const wrapped = new Error(failure.message, { cause: error });
    wrapped.checkpoint = checkpoint;
    return wrapped;
  }
}

async function withCheckpointLease(directory, operation, leasePort = DEFAULT_LEASE_PORT) {
  const release = await acquireLease(directory, leasePort);
  const outcome = await captureProofOutcome(operation);
  const released = await captureProofOutcome(release);
  if (released.kind === 'failed') {
    const checkpoint =
      outcome.kind === 'passed'
        ? outcome.value.checkpoint
        : outcome.error instanceof Error
          ? outcome.error.checkpoint
          : undefined;
    const error =
      outcome.kind === 'failed'
        ? new AggregateError([outcome.error, released.error], 'Device proof and OS lease release both failed')
        : released.error;
    throw checkpointFailure(error, checkpoint);
  }
  if (outcome.kind === 'failed') throw checkpointFailure(outcome.error);
  return outcome.value;
}

function logicalSnapshot(directory, files, paths) {
  const scratch = mkdtempSync(path.join(directory, 'readback-'));
  try {
    for (const [file, bytes] of Object.entries(files)) {
      if (bytes === null) continue;
      const target = path.join(scratch, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    const [readerFile, , , storageFile, , , journalFile, , , draftFile] = paths;
    const privateFixture = readerFile === privateReader;
    if (files[draftFile]) {
      const drafts = new DatabaseSync(path.join(scratch, draftFile), { readOnly: true });
      try {
        if (drafts.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
          throw new Error('Checkpoint topic drafts failed the SQLite integrity check');
      } finally {
        drafts.close();
      }
    }
    const reader = new DatabaseSync(path.join(scratch, readerFile), { readOnly: true });
    let tables;
    try {
      if (
        privateFixture &&
        reader.prepare('PRAGMA application_id').get()?.application_id !== proofNamespace.applicationId
      )
        throw new Error('Refusing data without the private Reader database owner');
      // A newly staged private fixture has its owner and legacy sidecar before the first migration creates any tables.
      const fresh =
        privateFixture &&
        reader.prepare('PRAGMA user_version').get()?.user_version === 0 &&
        !reader.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get();
      tables = fresh
        ? []
        : [
            reader.prepare('SELECT * FROM reader_meta ORDER BY id').all(),
            reader.prepare('SELECT * FROM reader_counts ORDER BY kind').all(),
            reader.prepare('SELECT * FROM reader_records ORDER BY kind, key').all(),
            reader.prepare('SELECT * FROM reader_deleted ORDER BY kind, key').all()
          ];
    } finally {
      reader.close();
    }
    const storage = new DatabaseSync(path.join(scratch, storageFile), { readOnly: true });
    try {
      const entries = storage.prepare('SELECT key, value FROM Storage ORDER BY key').all();
      if (entries.find((entry) => entry.key === 'reader-storage-proof-owner')?.value !== 'isolated') {
        throw new Error('Refusing data without the isolated fixture owner');
      }
      let journal = null;
      if (files[journalFile] !== null) {
        const composer = new DatabaseSync(path.join(scratch, journalFile), { readOnly: true });
        try {
          journal = {
            version: composer.prepare('PRAGMA user_version').get(),
            polls: composer
              .prepare('SELECT * FROM nodeseek_poll_journal ORDER BY identity_key, local_id, fingerprint')
              .all(),
            migrations: composer.prepare('SELECT * FROM nodeseek_poll_migration ORDER BY identity_key').all()
          };
        } finally {
          composer.close();
        }
      }
      return hash(Buffer.from(JSON.stringify({ tables, entries, journal })));
    } finally {
      storage.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function restore(directory, device, manifest) {
  const paths =
    manifest.version === 4
      ? PRIVATE_PROOF_DATABASE_FILES
      : manifest.version === 2
        ? version2Files
        : PROOF_DATABASE_FILES;
  if (
    ![2, 3, 4].includes(manifest.version) ||
    manifest.phase !== 'restoring' ||
    !validFileModes(paths, manifest.baseline, manifest.baselineModes) ||
    !validFileModes(paths, manifest.restoreFrom, manifest.restoreFromModes)
  ) {
    throw new Error('Invalid or non-resumable checkpoint; recorded file modes are required');
  }
  assertIdentity(device.identity(), manifest.identity);
  device.stop();
  assertIdentity(device.identity(), manifest.identity);
  const current = hashes(readFiles(device, paths));
  const currentModes = readModes(device, current);
  const originals = {};
  for (const file of paths) {
    if (
      !(current[file] === manifest.baseline[file] && currentModes[file] === manifest.baselineModes[file]) &&
      !(current[file] === manifest.restoreFrom[file] && currentModes[file] === manifest.restoreFromModes[file])
    ) {
      throw new Error(`Checkpoint conflict; refusing to overwrite ${file}`);
    }
    originals[file] = manifest.baseline[file] === null ? null : readFileSync(path.join(directory, 'baseline', file));
    if (hash(originals[file]) !== manifest.baseline[file])
      throw new Error(`Checkpoint backup checksum failed: ${file}`);
  }
  for (const file of paths) {
    if (originals[file] === null) device.remove(file);
    else device.write(file, originals[file], manifest.baselineModes[file]);
  }
  const restored = readFiles(device, paths);
  const restoredHashes = hashes(restored);
  if (
    !isDeepStrictEqual(restoredHashes, manifest.baseline) ||
    !isDeepStrictEqual(readModes(device, restoredHashes), manifest.baselineModes) ||
    logicalSnapshot(directory, restored, paths) !== manifest.logicalHash
  )
    throw new Error('Checkpoint readback differs from baseline');
  manifest.phase = 'restored';
  saveManifest(directory, manifest);
  return { phase: 'restored', logicalHash: manifest.logicalHash, token: manifest.token, fileCount: paths.length };
}

export async function resumeProofCheckpoint({ directory, device, leasePort = DEFAULT_LEASE_PORT }) {
  const outcome = await withCheckpointLease(
    directory,
    async () => {
      const manifest = readManifest(directory);
      if (manifest.phase !== 'restoring') throw new Error('Only an interrupted restoring checkpoint can resume');
      const restored = await captureProofOutcome(() => restore(directory, device, manifest));
      if (restored.kind === 'failed') throw checkpointFailure(restored.error, { phase: manifest.phase });
      return { checkpoint: restored.value };
    },
    leasePort
  );
  return outcome.checkpoint;
}

export async function withProofCheckpoint({
  directory,
  device,
  privateStorage = false,
  prepare = () => {},
  run,
  leasePort = DEFAULT_LEASE_PORT
}) {
  return withCheckpointLease(
    directory,
    async () => {
      if (existsSync(manifestPath(directory)) && readManifest(directory).phase !== 'restored') {
        throw new Error('Pending checkpoint blocks new acceptance; preserve it for inspection');
      }
      const previousIdentity = device.identity();
      assertIdentity(previousIdentity);
      device.stop();
      assertIdentity(device.identity(), previousIdentity);
      const paths = privateStorage ? PRIVATE_PROOF_DATABASE_FILES : PROOF_DATABASE_FILES;
      const originals = readFiles(device, paths);
      const baseline = hashes(originals);
      const baselineModes = readModes(device, baseline);
      const logicalHash = logicalSnapshot(directory, originals, paths);
      const manifest = {
        version: privateStorage ? 4 : 3,
        token: randomUUID(),
        identity: previousIdentity,
        phase: 'running',
        baseline,
        baselineModes,
        logicalHash
      };
      for (const file of paths) {
        if (originals[file] === null) continue;
        const target = path.join(directory, 'baseline', file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, originals[file]);
        if (hash(readFileSync(target)) !== manifest.baseline[file])
          throw new Error('Checkpoint backup verification failed');
      }
      saveManifest(directory, manifest);
      const business = await captureProofOutcome(async () => {
        // An overlay install can start the app. Its writes belong to the proof, too.
        const prepared = await prepare();
        manifest.identity = { ...previousIdentity, apkSha256: prepared?.apkSha256 ?? previousIdentity.apkSha256 };
        assertIdentity(device.identity(), manifest.identity);
        saveManifest(directory, manifest);
        device.stop();
        assertIdentity(device.identity(), manifest.identity);
        return run();
      });
      const restoration = await captureProofOutcome(() => {
        assertIdentity(device.identity(), manifest.identity);
        device.stop();
        assertIdentity(device.identity(), manifest.identity);
        manifest.restoreFrom = hashes(readFiles(device, paths));
        manifest.restoreFromModes = readModes(device, manifest.restoreFrom);
        manifest.phase = 'restoring';
        saveManifest(directory, manifest);
        return restore(directory, device, manifest);
      });
      if (business.kind === 'failed' || restoration.kind === 'failed') {
        const error =
          business.kind === 'failed' && restoration.kind === 'failed'
            ? new AggregateError(
                [business.error, restoration.error],
                'Device proof and checkpoint restoration both failed'
              )
            : business.kind === 'failed'
              ? business.error
              : restoration.error;
        throw checkpointFailure(error, restoration.kind === 'passed' ? restoration.value : { phase: manifest.phase });
      }
      return { result: business.value, checkpoint: restoration.value };
    },
    leasePort
  );
}

// ADB transport is shared by storage acceptance and the deterministic Gallery runner.
export function proofDeviceForSerial(serial, api = 35) {
  const env = unsignedReleaseChildEnv(process.env, {});
  const adb = (...args) =>
    execFileSync('adb', ['-s', serial, ...args], {
      env,
      encoding: 'utf8',
      timeout: 60000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const pkg = 'com.wz.reader';
  const environment = () => {
    const avd = adb('emu', 'avd', 'name').split(/\r?\n/u)[0].trim();
    if (!storageAvds.get(api)?.includes(avd) || adb('shell', 'getprop', 'ro.build.version.sdk').trim() !== String(api))
      throw new Error(`Refusing non-isolated AVD or mismatched SDK: ${avd}`);
    return avd;
  };
  const avd = environment();
  const fixedFile = (file) => {
    if (!PROOF_DATABASE_FILES.includes(file) && !PRIVATE_PROOF_DATABASE_FILES.includes(file))
      throw new Error('Not a checkpoint database file');
    return file;
  };
  const fileExists = (file) => {
    fixedFile(file);
    const kind = adb(
      'exec-out',
      'run-as',
      pkg,
      'sh',
      '-c',
      `if test -L '${file}'; then echo symlink; elif test -f '${file}'; then echo regular; elif test -e '${file}'; then echo other; else echo missing; fi`
    ).trim();
    if (kind === 'symlink') throw new Error('Refusing a checkpoint symbolic link');
    if (kind === 'regular') return true;
    if (kind === 'missing') return false;
    throw new Error('Checkpoint file type could not be verified');
  };
  return {
    adb,
    avd,
    package: pkg,
    identity: () => {
      environment();
      const { uid, firstInstallTime, apkSha256 } = readInstalledDeviceApk(adb, pkg);
      const runAsUid = adb('shell', 'run-as', pkg, 'id', '-u').trim();
      const activity = adb(
        'shell',
        'cmd',
        'package',
        'resolve-activity',
        '--brief',
        '-a',
        'android.intent.action.MAIN',
        '-c',
        'android.intent.category.LAUNCHER',
        pkg
      );
      if (runAsUid !== uid || !/^com\.wz\.reader\/(?:\.|com\.wz\.reader\.)MainActivity\s*$/mu.test(activity))
        throw new Error('Incomplete installed proof identity or missing MainActivity; device changes frozen');
      return {
        avd,
        package: pkg,
        uid,
        firstInstallTime,
        apkSha256
      };
    },
    stop: () => {
      adb('shell', 'am', 'force-stop', pkg);
      if (
        adb('shell', 'ps', '-A', '-o', 'NAME')
          .split(/\r?\n/u)
          .some((name) => name.trim() === pkg || name.trim().startsWith(`${pkg}:`))
      )
        throw new Error('App is still running; checkpoint writes refused');
    },
    read: (file) => {
      if (!fileExists(file)) return null;
      return execFileSync('adb', ['-s', serial, 'exec-out', 'run-as', pkg, 'cat', file], {
        env,
        timeout: 60000,
        maxBuffer: 128 * 1024 * 1024
      });
    },
    mode: (file) => {
      if (!fileExists(file)) return null;
      const mode = adb('shell', 'run-as', pkg, 'stat', '-c', '%a', file).trim();
      if (!validMode(mode)) throw new Error('Invalid checkpoint file mode');
      return mode;
    },
    write: (file, bytes, mode) => {
      fixedFile(file);
      if (!validMode(mode)) throw new Error('Invalid checkpoint file mode');
      const scratch = mkdtempSync(path.join(os.tmpdir(), 'wz-checkpoint-write-'));
      const source = path.join(scratch, 'data');
      const remote = `/data/local/tmp/wz-checkpoint-${randomUUID()}`;
      const errors = [];
      try {
        writeFileSync(source, bytes);
        adb('push', source, remote);
        adb('shell', 'run-as', pkg, 'cp', remote, `${file}.wz-proof-restore`);
        adb('shell', 'run-as', pkg, 'chmod', mode, `${file}.wz-proof-restore`);
      } catch (error) {
        errors.push(error);
      }
      runProofCleanup(
        undefined,
        'Checkpoint transfer and cleanup failed',
        [() => adb('shell', 'rm', '-f', remote), () => rmSync(scratch, { recursive: true, force: true })],
        errors
      );
      const staged = execFileSync('adb', ['-s', serial, 'exec-out', 'run-as', pkg, 'cat', `${file}.wz-proof-restore`], {
        env,
        timeout: 60000,
        maxBuffer: 128 * 1024 * 1024
      });
      if (!staged.equals(bytes)) throw new Error('Checkpoint transport checksum failed');
      if (adb('shell', 'run-as', pkg, 'stat', '-c', '%a', `${file}.wz-proof-restore`).trim() !== mode)
        throw new Error('Checkpoint staged file mode differs from baseline');
      adb('shell', 'run-as', pkg, 'mv', `${file}.wz-proof-restore`, file);
    },
    remove: (file) => adb('shell', 'run-as', pkg, 'rm', '-f', fixedFile(file))
  };
}
