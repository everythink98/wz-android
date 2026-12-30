// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer, Server } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { expectCauses, thrownBy } from './proofErrors';
import {
  PRIVATE_PROOF_DATABASE_FILES,
  proofDeviceForSerial,
  resumeProofCheckpoint,
  withProofCheckpoint
} from '../../scripts/review-proof-checkpoint.mjs';
import proofNamespace from '../../dev/reader-storage-proof/namespace.json';
import { expectNoCalls } from '../unit/checks';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn()
}));

const directories: string[] = [];
let testLeasePort = 0;

beforeAll(async () => {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to allocate ephemeral test lease port'));
        return;
      }
      testLeasePort = address.port;
      probe.close((error) => (error ? reject(error) : resolve()));
    });
  });
});

afterEach(() => {
  vi.mocked(execFileSync).mockReset();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it.each([false, true])(
  'binds the final proof receipt to the installation after restoration (changed: %s)',
  async (changed) => {
    const scratch = path.resolve('.codex-tmp');
    mkdirSync(scratch, { recursive: true });
    const output = mkdtempSync(path.join(scratch, 'wz-final-checkpoint-identity-'));
    directories.push(output);
    const receipt = path.join(output, 'receipt.json');
    const first = { uid: '10001', firstInstallTime: 'original', apkSha256: 'proof' };
    const identity = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValue({ ...first, uid: changed ? '10002' : first.uid });
    vi.resetModules();
    vi.doMock('../../scripts/android-artifact.mjs', async (original) => ({
      ...(await original<typeof import('../../scripts/android-artifact.mjs')>()),
      checkAndroidArtifact: () => ({ sha256: 'proof' })
    }));
    vi.doMock('../../scripts/review-proof-checkpoint.mjs', () => ({
      proofDeviceForSerial: () => ({ avd: 'controlled', package: 'com.wz.reader', identity, adb: () => '{}' }),
      withProofCheckpoint: async () => ({ result: { checkpoint: 'passed' }, checkpoint: { phase: 'restored' } }),
      resumeProofCheckpoint: vi.fn()
    }));
    const argv = process.argv;
    process.argv = [
      process.execPath,
      'run-proof',
      '--serial',
      'controlled',
      '--apk',
      'controlled.apk',
      '--acceptance',
      'boundaries',
      '--output',
      receipt
    ];
    try {
      const run = import('../../scripts/run-review-remediation-device-proof.mjs');
      if (changed) await expect(run).rejects.toThrow('Installation identity changed');
      else await run;
      expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
        passed: !changed,
        restoration: { phase: 'restored' }
      });
    } finally {
      process.argv = argv;
      vi.doUnmock('../../scripts/android-artifact.mjs');
      vi.doUnmock('../../scripts/review-proof-checkpoint.mjs');
      vi.resetModules();
    }
  }
);

const reader = 'files/SQLite/reader-data.db';
const storage = 'databases/AsyncStorage';

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wz-proof-checkpoint-'));
  directories.push(root);
  const remote = path.join(root, 'device');
  function sql(file: string, text: string) {
    const target = path.join(remote, file);
    mkdirSync(path.dirname(target), { recursive: true });
    const db = new DatabaseSync(target);
    try {
      db.exec(text);
    } finally {
      db.close();
    }
  }
  sql(
    reader,
    "CREATE TABLE reader_meta (id PRIMARY KEY, settings); INSERT INTO reader_meta VALUES(1, 'original'); CREATE TABLE reader_counts(kind); CREATE TABLE reader_records(kind, key, value); CREATE TABLE reader_deleted(kind, key, value);"
  );
  sql(
    storage,
    "CREATE TABLE Storage(key PRIMARY KEY, value); INSERT INTO Storage VALUES('reader-storage-proof-owner', 'isolated'), ('notifications', 'original'), ('unrelated-key', 'keep');"
  );
  const identity = {
    avd: 'WZ_ReaderStorage_API35_20260910',
    package: 'com.wz.reader',
    uid: '10123',
    firstInstallTime: '2026-09-10',
    apkSha256: 'fixture-apk'
  };
  let stopped = false;
  const modes = new Map([
    [reader, '600'],
    [storage, '660']
  ]);
  const device = {
    stop: () => {
      stopped = true;
    },
    identity: () => ({ ...identity }),
    read: (file: string) => (existsSync(path.join(remote, file)) ? readFileSync(path.join(remote, file)) : null),
    mode: (file: string) => (existsSync(path.join(remote, file)) ? modes.get(file) || '600' : null),
    write: (file: string, bytes: Buffer, mode?: string) => {
      expect(stopped).toBe(true);
      writeFileSync(path.join(remote, file), bytes);
      // A pushed staging file otherwise carries the transport's permissions.
      modes.set(file, mode ?? '666');
    },
    remove: (file: string) => {
      expect(stopped).toBe(true);
      rmSync(path.join(remote, file), { force: true });
      modes.delete(file);
    }
  };
  const directory = path.join(root, 'checkpoint');
  const manifest = path.join(directory, 'checkpoint.json');
  const target = { directory, leasePort: testLeasePort, device };
  return {
    ...target,
    remote,
    identity,
    modes,
    sql,
    start: () => {
      stopped = false;
    },
    write: (file: string, data: string) => writeFileSync(path.join(remote, file), data),
    run: (run: () => unknown = async () => undefined) => withProofCheckpoint({ ...target, run }),
    readManifest: () => JSON.parse(readFileSync(manifest, 'utf8')),
    saveManifest: (data: unknown) => writeFileSync(manifest, JSON.stringify(data))
  };
}

function failNextLeaseRelease() {
  const release = new Error('lease release failed');
  const close = Server.prototype.close;
  const spy = vi.spyOn(Server.prototype, 'close').mockImplementationOnce(function (this: Server, callback) {
    return close.call(this, () => callback?.(release));
  });
  onTestFinished(() => {
    spy.mockRestore();
  });
  return { release, close: spy };
}

describe('isolated device proof checkpoint', () => {
  it.each([true, false])(
    'opens only the named fixture files and requires the SQLite owner (owned: %s)',
    async (owned) => {
      const context = fixture();
      const readerFile = PRIVATE_PROOF_DATABASE_FILES[0]!;
      const storageFile = PRIVATE_PROOF_DATABASE_FILES[3]!;
      context.sql(readerFile, `PRAGMA application_id = ${owned ? proofNamespace.applicationId : 1234}`);
      context.sql(
        storageFile,
        "CREATE TABLE Storage(key TEXT PRIMARY KEY, value TEXT); INSERT INTO Storage VALUES('reader-storage-proof-owner','isolated')"
      );
      const before = context.device.read(storageFile);
      const read = vi.spyOn(context.device, 'read');
      const write = vi.spyOn(context.device, 'write');
      const remove = vi.spyOn(context.device, 'remove');
      const run = vi.fn(() => context.sql(storageFile, "INSERT INTO Storage VALUES('temporary','value')"));
      const operation = withProofCheckpoint({ ...context, privateStorage: true, run });
      if (owned) {
        await expect(operation).resolves.toMatchObject({ checkpoint: { phase: 'restored' } });
        expect(run).toHaveBeenCalledOnce();
        expect(context.device.read(storageFile)).toEqual(before);
      } else {
        await expect(operation).rejects.toThrow('private Reader database owner');
        expectNoCalls({ run, write });
      }
      for (const [file] of [...read.mock.calls, ...write.mock.calls, ...remove.mock.calls]) {
        expect(PRIVATE_PROOF_DATABASE_FILES).toContain(file);
      }
    }
  );
  it.each([undefined, Object.freeze(new Error('frozen'))])(
    'restores the baseline and wraps non-extensible errors (%s)',
    async (failure) => {
      const context = fixture();
      const original = context.device.read(reader);
      const outcome = context.run(async () => {
        context.write(reader, 'changed reader');
        throw failure;
      });
      await expect(outcome).rejects.toMatchObject({ checkpoint: { phase: 'restored' } });
      await expect(outcome).rejects.toHaveProperty('cause', failure);
      expect(context.device.read(reader)).toEqual(original);
      expect(context.device.mode(reader)).toBe('600');
      expect(context.device.mode(storage)).toBe('660');
    }
  );

  it('rejects a falsy restoration failure and retains the pending checkpoint for explicit resume', async () => {
    const context = fixture();
    const original = context.device.read(reader);
    const write = vi.spyOn(context.device, 'write').mockImplementation(() => {
      throw false;
    });
    const outcome = context.run(async () => {
      context.write(reader, 'changed reader');
      return 'business passed';
    });
    await expect(outcome).rejects.toMatchObject({ cause: false, checkpoint: { phase: 'restoring' } });
    expect(context.readManifest().phase).toBe('restoring');
    expect(context.device.read(reader)).toEqual(Buffer.from('changed reader'));
    await expect(context.run()).rejects.toThrow('Pending checkpoint');
    write.mockRestore();
    await expect(resumeProofCheckpoint(context)).resolves.toMatchObject({ phase: 'restored' });
    expect(context.device.read(reader)).toEqual(original);
  });

  it('keeps business and restoration failures when OS lease release also fails', async () => {
    const context = fixture();
    const restoration = new Error('restore failed');
    vi.spyOn(context.device, 'write').mockImplementation(() => {
      throw restoration;
    });
    const { release, close } = failNextLeaseRelease();
    const outcome = context.run(async () => {
      throw 0;
    });
    await expect(outcome).rejects.toMatchObject({
      errors: [expect.objectContaining({ errors: [0, restoration] }), release],
      checkpoint: { phase: 'restoring' }
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps a resume failure when OS lease release also fails', async () => {
    const context = fixture();
    const restoration = new Error('restore failed');
    vi.spyOn(context.device, 'write').mockImplementation(() => {
      throw restoration;
    });
    await expect(context.run()).rejects.toBe(restoration);
    const { release, close } = failNextLeaseRelease();
    await expect(resumeProofCheckpoint(context)).rejects.toMatchObject({
      errors: [restoration, release],
      checkpoint: { phase: 'restoring' }
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('reports restored data but rejects a successful proof when OS lease release fails', async () => {
    const context = fixture();
    const { release, close } = failNextLeaseRelease();
    const outcome = context.run(async () => 'business passed');
    await expect(outcome).rejects.toBe(release);
    await expect(outcome).rejects.toMatchObject({ checkpoint: { phase: 'restored' } });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('accepts a successful undefined result and preserves an ordinary Error identity on failure', async () => {
    const context = fixture();
    await expect(context.run()).resolves.toMatchObject({
      result: undefined,
      checkpoint: { phase: 'restored' }
    });
    const failure = new Error('business failed');
    const outcome = context.run(async () => {
      throw failure;
    });
    await expect(outcome).rejects.toBe(failure);
    expect(failure).toHaveProperty('checkpoint.phase', 'restored');
  });

  for (const database of [
    {
      name: 'restores the poll journal and its sidecars, including an absent baseline: exists=%s',
      file: 'files/SQLite/composer-journal.db',
      sql: "CREATE TABLE nodeseek_poll_journal(identity_key, local_id, fingerprint, remote_id); CREATE TABLE nodeseek_poll_migration(identity_key, status); INSERT INTO nodeseek_poll_journal VALUES('nodeseek:original', 'original', 'original', '7'); INSERT INTO nodeseek_poll_migration VALUES('nodeseek:original', 'ready'); PRAGMA user_version=1;",
      content: ['fixture journal', 'fixture WAL', 'fixture SHM'],
      error: 'business failed'
    },
    {
      name: 'restores the topic draft database and sidecars after an interrupted edit: exists=%s',
      file: 'files/SQLite/topic-drafts.db',
      sql: "CREATE TABLE topic_drafts(payload); INSERT INTO topic_drafts VALUES ('previous draft')",
      content: ['fixture', 'fixture', 'fixture'],
      error: 'editor interrupted',
      mode: '660'
    }
  ]) {
    it.each([false, true])(database.name, async (exists) => {
      const context = fixture();
      const { file, mode, content } = database;
      if (exists) {
        context.sql(file, database.sql);
        if (mode) context.modes.set(file, mode);
      }
      const original = context.device.read(file);
      const outcome = context.run(async () => {
        context.start();
        context.write(file, content[0]);
        context.write(file + '-wal', content[1]);
        context.write(file + '-shm', content[2]);
        if (mode) context.modes.set(file, '600');
        throw new Error(database.error);
      });
      await expect(outcome).rejects.toMatchObject({
        message: database.error,
        checkpoint: { phase: 'restored', fileCount: 12 }
      });
      expect(context.device.read(file)).toEqual(original);
      expect(context.device.mode(file)).toEqual(exists ? (mode ?? '600') : null);
      expect(context.device.read(file + '-wal')).toBeNull();
      expect(context.device.read(file + '-shm')).toBeNull();
    });
  }

  it('resumes a version 2 checkpoint without touching drafts it never captured', async () => {
    const context = fixture();
    await context.run();
    const manifest = context.readManifest();
    const drafts = 'files/SQLite/topic-drafts.db';
    for (const entries of [
      manifest.baseline,
      manifest.baselineModes,
      manifest.restoreFrom,
      manifest.restoreFromModes
    ]) {
      for (const suffix of ['', '-wal', '-shm']) delete entries[drafts + suffix];
    }
    expect(Object.keys(manifest.baseline)).toHaveLength(9);
    context.saveManifest({ ...manifest, version: 2, phase: 'restoring' });
    context.write(drafts, 'draft created after legacy replay');
    await expect(resumeProofCheckpoint(context)).resolves.toMatchObject({ phase: 'restored', fileCount: 9 });
    expect(context.device.read(drafts)?.toString()).toBe('draft created after legacy replay');
  });

  it('passes only unsigned build settings and ordinary tooling options to adb', () => {
    vi.stubEnv('ENTRY_FILE', 'test-only-override');
    vi.stubEnv('GRADLE_OPTS', '-Xmx256m');
    vi.stubEnv('JAVA_TOOL_OPTIONS', '-DENTRY_FILE=test-only-override');
    try {
      vi.mocked(execFileSync).mockImplementation((_command, args) => {
        if (args?.includes('getprop')) return '35\n';
        if (args?.includes('emu')) return 'WZ_ReaderStorage_API35_20260910\n';
        if (args?.includes('sh')) return 'regular';
        return Buffer.from('synthetic');
      });
      const device = proofDeviceForSerial('emulator-fixture');
      expect(device.read('files/SQLite/reader-data.db')?.toString()).toBe('synthetic');
      for (const [, , options] of vi.mocked(execFileSync).mock.calls) {
        const env = options?.env;
        expect(env?.GRADLE_OPTS).toBe('-Xmx256m');
        expect(env?.EXPO_PUBLIC_USE_RN_FETCH).toBe('1');
        expect(env?.ENTRY_FILE).toBeUndefined();
        expect(env?.JAVA_TOOL_OPTIONS).toBeUndefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps transfer and remote cleanup failures while always removing local scratch', () => {
    const transfer = new Error('transfer failed');
    const cleanup = new Error('remote cleanup failed');
    let scratch = '';
    vi.mocked(execFileSync).mockImplementation((_command, args) => {
      if (args?.includes('push')) {
        scratch = path.dirname(args[3]);
        directories.push(scratch);
        throw transfer;
      }
      if (args?.includes('rm')) throw cleanup;
      return args?.includes('getprop') ? '35\n' : 'WZ_ReaderStorage_API35_20260910\n';
    });
    const device = proofDeviceForSerial('emulator-fixture');
    const failure = thrownBy(() => device.write('files/SQLite/reader-data.db', Buffer.from('original'), '600'));
    expectCauses(failure, transfer, cleanup);
    expect(scratch).not.toBe('');
    expect(existsSync(scratch)).toBe(false);
  });

  it.each(['matching', 'mode mismatch', 'checksum mismatch'])(
    'sets and verifies staged permissions before replacing the database: %s',
    (result) => {
      const bytes = Buffer.from('original');
      const file = 'files/SQLite/reader-data.db';
      const staged = file + '.wz-proof-restore';
      vi.mocked(execFileSync).mockImplementation((_command, args) => {
        if (args?.includes('getprop')) return '35\n';
        if (args?.includes('emu')) return 'WZ_ReaderStorage_API35_20260910\n';
        if (args?.includes('cat')) return result === 'checksum mismatch' ? Buffer.from('changed') : bytes;
        if (args?.includes('stat')) return result === 'mode mismatch' ? '666\n' : '600\n';
        return '';
      });
      const device = proofDeviceForSerial('emulator-fixture');
      const write = () => device.write(file, bytes, '600');
      if (result === 'mode mismatch') expect(write).toThrow('staged file mode');
      else if (result === 'checksum mismatch') expect(write).toThrow('transport checksum');
      else expect(write).not.toThrow();
      const operations = vi
        .mocked(execFileSync)
        .mock.calls.filter(([, args]) => args?.some((arg) => ['chmod', 'cat', 'stat', 'mv'].includes(arg)))
        .map(([, args]) => args?.slice(2).join(' '));
      const expected = [
        `shell run-as com.wz.reader chmod 600 ${staged}`,
        `exec-out run-as com.wz.reader cat ${staged}`
      ];
      if (result !== 'checksum mismatch') expected.push(`shell run-as com.wz.reader stat -c %a ${staged}`);
      if (result === 'matching') expected.push(`shell run-as com.wz.reader mv ${staged} ${file}`);
      expect(operations).toEqual(expected);
    }
  );

  it.each([
    'none',
    'missing',
    'symlink',
    'other',
    'invalid',
    'predicate-transport',
    'bad-predicate',
    'stat-transport'
  ] as const)('distinguishes an absent mode from unsafe or failed reads: %s', (failure) => {
    vi.mocked(execFileSync).mockImplementation((_command, args) => {
      if (args?.includes('getprop')) return '35\n';
      if (args?.includes('emu')) return 'WZ_ReaderStorage_API35_20260910\n';
      if (args?.includes('exec-out') && args.includes('sh')) {
        if (failure === 'predicate-transport') throw Object.assign(new Error('device offline'), { status: 1 });
        if (failure === 'bad-predicate') return 'run-as failed';
        return ['missing', 'symlink', 'other'].includes(failure) ? failure : 'regular';
      }
      if (args?.includes('stat')) {
        if (failure === 'stat-transport') throw Object.assign(new Error('stat transport failed'), { status: 1 });
        if (failure === 'none') return '600\n';
        return '0600\n';
      }
      return '';
    });
    const device = proofDeviceForSerial('emulator-fixture');
    if (failure === 'missing') expect(device.mode('files/SQLite/reader-data.db')).toBeNull();
    else if (failure === 'none') expect(device.mode('files/SQLite/reader-data.db')).toBe('600');
    else expect(() => device.mode('files/SQLite/reader-data.db')).toThrow();
    if (failure === 'symlink') expect(() => device.read('files/SQLite/reader-data.db')).toThrow('symbolic link');
  });

  it.each(['WZ_ReaderStorage_API30_20260910', 'WZ_ReaderStorage_API35_20260910', 'WZ_Performance_Isolated_20261201'])(
    'restores the original database bytes and modes after a business failure on %s',
    async (avd) => {
      const context = fixture();
      context.identity.avd = avd;
      const original = context.device.read(reader);
      const outcome = context.run(async () => {
        context.start();
        context.write(reader, 'broken fixture');
        throw new Error('business failed');
      });
      await expect(outcome).rejects.toThrow('business failed');
      expect(context.device.read(reader)?.equals(original!)).toBe(true);
      expect(context.device.mode(reader)).toBe('600');
      expect(context.device.mode(storage)).toBe('660');
      expect(context.device.mode(reader + '-wal')).toBeNull();
    }
  );

  it.each([
    { api: undefined, avd: 'WZ_ReaderStorage_API35_20260910', sdk: 35, accepted: true },
    { api: undefined, avd: 'WZ_Performance_Isolated_20261201', sdk: 35, accepted: true },
    { api: 30, avd: 'WZ_Performance_Isolated_20261201', sdk: 35, accepted: false },
    { api: 35, avd: 'WZ_Performance_Isolated_20261201', sdk: 30, accepted: false },
    { api: 30, avd: 'WZ_ReaderStorage_API30_20260910', sdk: 30, accepted: true },
    { api: 29, avd: 'WZ_ReaderRecovery_API29_20261119', sdk: 29, accepted: true },
    { api: 29, avd: 'WZ_ReaderStorage_API30_20260910', sdk: 29, accepted: false },
    { api: 29, avd: 'WZ_ReaderRecovery_API29_20261119', sdk: 30, accepted: false },
    { api: undefined, avd: 'WZ_ReaderStorage_API30_20260910', sdk: 30, accepted: false },
    { api: 30, avd: 'WZ_ReaderStorage_API30_20260910', sdk: 35, accepted: false },
    { api: 35, avd: 'WZ_Pixel_API_35', sdk: 35, accepted: false },
    { api: 31, avd: 'WZ_ReaderStorage_API31_20260910', sdk: 31, accepted: false }
  ])('requires the exact isolated AVD and actual SDK: $avd/$sdk (requested $api)', ({ api, avd, sdk, accepted }) => {
    vi.mocked(execFileSync).mockImplementation((_command, args) =>
      args?.includes('getprop') ? String(sdk) : `${avd}\nOK\n`
    );
    if (accepted) expect(proofDeviceForSerial('emulator-fixture', api).avd).toBe(avd);
    else expect(() => proofDeviceForSerial('emulator-fixture', api)).toThrow();
  });

  it('restores all storage keys and removes only sidecars created by this run', async () => {
    const context = fixture();
    const storageBefore = context.device.read(storage)!;
    context.write('unrelated', 'keep');
    const result = await context.run(async () => {
      context.start();
      context.sql(storage, "UPDATE Storage SET value='changed' WHERE key='notifications'");
      context.write(reader + '-wal', 'created during proof');
      return 'business passed';
    });
    expect(result.result).toBe('business passed');
    expect(result.checkpoint).toMatchObject({ phase: 'restored' });
    expect(context.device.read(storage)?.equals(storageBefore)).toBe(true);
    expect(context.device.read(reader + '-wal')).toBeNull();
    expect(readFileSync(path.join(context.remote, 'unrelated'), 'utf8')).toBe('keep');
  });

  it.each(['owner', 'identity', 'backup'] as const)(
    'refuses installation and business writes when %s validation fails',
    async (failure) => {
      const context = fixture();
      if (failure === 'owner') context.sql(storage, "DELETE FROM Storage WHERE key='reader-storage-proof-owner'");
      if (failure === 'identity') context.identity.avd = 'WZ_Pixel_API_35';
      if (failure === 'backup') {
        mkdirSync(context.directory, { recursive: true });
        writeFileSync(path.join(context.directory, 'baseline'), 'not a directory');
      }
      const prepare = vi.fn();
      const run = vi.fn(async () => undefined);
      await expect(withProofCheckpoint({ ...context, prepare, run })).rejects.toThrow();
      expectNoCalls({ prepare, run });
    }
  );

  it('rejects concurrent runners without disturbing the owner', async () => {
    const context = fixture();
    const pending = Promise.withResolvers<void>();
    const run = vi.fn(async () => pending.promise);
    const first = context.run(run);
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      const second = vi.fn(async () => {
        throw new Error('must not run');
      });
      await expect(context.run(second)).rejects.toThrow('locked');
      expect(second).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      await first;
    }
  });

  it.each(['none', 'bytes', 'mode'] as const)(
    'resumes a partial restore only without later byte or mode changes: conflict=%s',
    async (conflict) => {
      const context = fixture();
      const write = context.device.write;
      let count = 0;
      context.device.write = (file, bytes, mode) => {
        if (++count === 2) throw new Error('restore interrupted');
        write(file, bytes, mode);
      };
      const outcome = context.run(async () => {
        context.write(reader, 'changed reader');
        context.write(storage, 'changed storage');
        throw new Error('business failed');
      });
      await expect(outcome).rejects.toMatchObject({
        errors: [
          expect.objectContaining({ message: 'business failed' }),
          expect.objectContaining({ message: 'restore interrupted' })
        ]
      });
      await expect(context.run()).rejects.toThrow('Pending checkpoint');
      context.device.write = write;
      if (conflict !== 'none') {
        if (conflict === 'bytes') context.write(storage, 'later manual data');
        else context.modes.set(storage, '640');
        const before = context.device.read(storage);
        const mode = context.device.mode(storage);
        await expect(resumeProofCheckpoint(context)).rejects.toThrow('conflict');
        expect(context.device.read(storage)).toEqual(before);
        expect(context.device.mode(storage)).toBe(mode);
      } else {
        expect((await resumeProofCheckpoint(context)).phase).toBe('restored');
        expect(context.device.mode(reader)).toBe('600');
        expect(context.device.mode(storage)).toBe('660');
      }
    }
  );

  it('blocks a prior running checkpoint instead of overwriting later data', async () => {
    const context = fixture();
    await context.run();
    context.saveManifest({ ...context.readManifest(), phase: 'running' });
    await expect(context.run()).rejects.toThrow('Pending checkpoint');
    await expect(resumeProofCheckpoint(context)).rejects.toThrow('Only an interrupted restoring');
  });

  it.each(['legacy', 'missing-baseline', 'missing-current', 'absent-file', 'invalid-mode', 'mixed-state'] as const)(
    'refuses an unrecorded permission state before any restore writes: %s',
    async (failure) => {
      const context = fixture();
      const file = 'files/SQLite/reader-data.db';
      const write = vi.spyOn(context.device, 'write').mockImplementation(() => {
        throw new Error('restore interrupted');
      });
      const outcome = context.run(async () => {
        context.write(file, 'changed reader');
        context.modes.set(file, '660');
      });
      await expect(outcome).rejects.toThrow('restore interrupted');
      write.mockRestore();
      const manifest = context.readManifest();
      if (failure === 'legacy') {
        manifest.version = 1;
        delete manifest.baselineModes;
        delete manifest.restoreFromModes;
      }
      if (failure === 'missing-baseline') delete manifest.baselineModes[file];
      if (failure === 'missing-current') delete manifest.restoreFromModes[file];
      if (failure === 'absent-file') manifest.baselineModes[`${file}-wal`] = '600';
      if (failure === 'invalid-mode') manifest.baselineModes[file] = '0600';
      if (failure === 'mixed-state') context.modes.set(file, '600');
      context.saveManifest(manifest);
      const writes = vi.spyOn(context.device, 'write');
      const removals = vi.spyOn(context.device, 'remove');
      const stopped = vi.spyOn(context.device, 'stop');
      const originalBytes = context.device.read(file);
      const originalMode = context.device.mode(file);
      await expect(resumeProofCheckpoint(context)).rejects.toThrow(failure === 'mixed-state' ? 'conflict' : 'modes');
      expectNoCalls({ writes, removals });
      if (failure !== 'mixed-state') expect(stopped).not.toHaveBeenCalled();
      expect(context.device.read(file)).toEqual(originalBytes);
      expect(context.device.mode(file)).toBe(originalMode);
    }
  );

  it('starts a new checkpoint after an already restored legacy checkpoint', async () => {
    const context = fixture();
    await context.run();
    context.saveManifest({
      ...context.readManifest(),
      version: 1,
      baselineModes: undefined,
      restoreFromModes: undefined
    });
    await expect(context.run(async () => 'new acceptance')).resolves.toMatchObject({
      result: 'new acceptance',
      checkpoint: { phase: 'restored' }
    });
    expect(context.readManifest().version).toBe(3);
  });

  it('freezes restore writes if installation identity changes', async () => {
    const context = fixture();
    const write = vi.spyOn(context.device, 'write');
    const outcome = context.run(async () => {
      context.identity.uid = 'new-install';
    });
    await expect(outcome).rejects.toThrow('identity');
    expect(write).not.toHaveBeenCalled();
  });
  it('restores storage captured before installation can start the app', async () => {
    const context = fixture();
    const original = context.device.read(storage);
    const stop = vi.spyOn(context.device, 'stop');
    await withProofCheckpoint({
      ...context,
      prepare: async () => {
        context.start();
        context.identity.apkSha256 = 'new-build';
        context.sql(storage, "UPDATE Storage SET value='changed during install' WHERE key='notifications'");
        return { apkSha256: 'new-build' };
      },
      run: async () => {
        expect(stop).toHaveBeenCalledTimes(2);
      }
    });
    expect(context.device.read(storage)).toEqual(original);
  });

  it.each(['uid', 'apkSha256'] as const)(
    'freezes before running if preparation changes %s unexpectedly',
    async (key) => {
      const context = fixture();
      const stop = vi.spyOn(context.device, 'stop');
      const run = vi.fn();
      await expect(
        withProofCheckpoint({
          ...context,
          prepare: async () => {
            context.identity[key] = 'different-install';
            return { apkSha256: 'fixture-apk' };
          },
          run
        })
      ).rejects.toThrow();
      expect(run).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['corrupt-backup', 'false-write-acknowledgement', 'false-mode-acknowledgement'])(
    'rejects unsafe restore evidence: %s',
    async (failure) => {
      const context = fixture();
      let writes = 0;
      const write = context.device.write;
      context.device.write = (file, bytes, mode) => {
        writes++;
        if (failure !== 'false-write-acknowledgement')
          write(file, bytes, failure === 'false-mode-acknowledgement' ? undefined : mode);
      };
      const outcome = context.run(async () => {
        context.write(reader, 'business changes');
        if (failure === 'corrupt-backup')
          writeFileSync(path.join(context.directory, 'baseline', reader), 'corrupted backup');
      });
      await expect(outcome).rejects.toThrow(failure === 'corrupt-backup' ? 'checksum' : 'readback');
      if (failure === 'corrupt-backup') expect(writes).toBe(0);
      await expect(context.run()).rejects.toThrow('Pending checkpoint');
    }
  );
  it('releases the OS lease after the owner is killed', async () => {
    const context = fixture();
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { createServer } from 'node:net'; const server = createServer(); server.listen({host:'127.0.0.1', port:${context.leasePort}, exclusive:true}, () => process.send('ready'));`
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }
    );
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve());
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`Lease child exited before readiness: ${code}`)));
      });
      await expect(context.run()).rejects.toThrow('locked');
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
    await context.run();
  });
});
