import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AccountSessionSnapshot } from '@/domain/session/siteSessionState';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  claimPendingLinuxDoOtpAuth,
  clearPendingLinuxDoOtpAuthIfMatch,
  loadAccountSessionMigrationCompleted,
  loadAccountSessionSnapshot,
  loadPendingLinuxDoOtpAuth,
  markAccountSessionMigrationCompleted,
  markAccountSessionHandoffPending,
  PENDING_LINUXDO_OTP_AUTH_TTL_MS,
  saveAccountSessionSnapshot,
  savePendingLinuxDoOtpAuth,
  type PendingLinuxDoOtpAuth
} from './accountSessionStore';

vi.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => store.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      __store: store
    }
  };
});

const asyncStorage = AsyncStorage as typeof AsyncStorage & { __store: Map<string, string> };

describe('account session store', () => {
  it('retains a pending logout across a later handoff marker and restore', async () => {
    await saveAccountSessionSnapshot({
      site: 'linuxdo',
      status: 'logged-in',
      identityTrust: 'confirmed',
      cookieSummary: [],
      isVerifying: false,
      currentUser: { source: 'linuxdo', id: '7', username: 'alice', url: 'https://linux.do/u/alice' },
      logoutPending: true
    });
    await markAccountSessionHandoffPending('linuxdo');
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
      handoffPending: true,
      logoutPending: true
    });
  });

  it('retains the saved identity and pending handoff across ordinary account saves until current completion', async () => {
    const snapshot: AccountSessionSnapshot = {
      site: 'linuxdo',
      status: 'logged-in',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: 'confirmed',
      currentUser: { source: 'linuxdo', id: '7', username: 'alice', url: 'https://linux.do/u/alice' }
    };
    await saveAccountSessionSnapshot(snapshot);
    await markAccountSessionHandoffPending('linuxdo');
    await saveAccountSessionSnapshot(snapshot);
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
      handoffPending: true,
      identityTrust: 'unknown',
      currentUser: { id: '7' }
    });
    await expect(saveAccountSessionSnapshot(snapshot, () => false)).resolves.toBe(false);
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({ handoffPending: true });
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage failure'));
    await expect(saveAccountSessionSnapshot(snapshot, () => true)).rejects.toThrow('storage failure');
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({ handoffPending: true });
    await saveAccountSessionSnapshot(snapshot, () => true);
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toEqual(snapshot);
  });

  it('preserves a pending handoff when completion is superseded during its storage read', async () => {
    const snapshot: AccountSessionSnapshot = {
      site: 'linuxdo',
      status: 'logged-in',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: 'confirmed',
      currentUser: { source: 'linuxdo', id: '7', username: 'alice', url: 'https://linux.do/u/alice' }
    };
    await saveAccountSessionSnapshot(snapshot);
    await markAccountSessionHandoffPending('linuxdo');
    const stored = await AsyncStorage.getItem('account-session.v1.linuxdo');
    const entered = Promise.withResolvers<void>();
    const read = Promise.withResolvers<string | null>();
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(async () => {
      entered.resolve();
      return read.promise;
    });
    vi.mocked(AsyncStorage.setItem).mockClear();
    let current = true;
    const completion = saveAccountSessionSnapshot(snapshot, () => current);

    await entered.promise;
    current = false;
    read.resolve(stored);

    await expect(completion).resolves.toBe(false);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(asyncStorage.__store.get('account-session.v1.linuxdo')).toBe(stored);
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
      handoffPending: true,
      identityTrust: 'unknown',
      currentUser: { id: '7' }
    });
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'retains interrupted anonymous %s handoffs without inventing an identity',
    async (site) => {
      await markAccountSessionHandoffPending(site);
      await expect(loadAccountSessionSnapshot(site)).resolves.toMatchObject({
        status: 'anonymous',
        identityTrust: 'unknown',
        handoffPending: true
      });
      await saveAccountSessionSnapshot(
        { site, status: 'anonymous', identityTrust: 'none', cookieSummary: [], isVerifying: false },
        () => true
      );
      await expect(loadAccountSessionSnapshot(site)).resolves.toMatchObject({
        status: 'anonymous',
        identityTrust: 'none'
      });
      expect((await loadAccountSessionSnapshot(site))?.handoffPending).toBeUndefined();
    }
  );
  it('records snapshot restore and persistence failures without identity contents', async () => {
    const recordedEvents = captureDiagnosticEvents();
    try {
      vi.mocked(AsyncStorage.getItem)
        .mockRejectedValueOnce(new Error('private identity content'))
        .mockRejectedValueOnce(new Error('private identity content'));
      await expect(loadAccountSessionSnapshot('nodeseek')).rejects.toThrow('本机账号记录读取失败。');
      vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('private identity content'));
      await expect(
        saveAccountSessionSnapshot({
          site: 'linuxdo',
          status: 'anonymous',
          cookieSummary: [],
          isVerifying: false,
          identityTrust: 'none'
        })
      ).rejects.toThrow();
      expect(recordedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            area: 'session',
            operation: 'load',
            phase: 'finish',
            outcome: 'failure',
            source: 'nodeseek',
            reason: 'storage_error'
          }),
          expect.objectContaining({
            area: 'session',
            operation: 'save',
            phase: 'finish',
            outcome: 'failure',
            source: 'linuxdo',
            reason: 'storage_error'
          })
        ])
      );
      expect(JSON.stringify(recordedEvents)).not.toContain('private identity content');
    } finally {
      setDiagnosticWriter(null);
    }
  });
  beforeEach(() => {
    asyncStorage.__store.clear();
    vi.clearAllMocks();
  });

  it('restores only the non-sensitive identity from a confirmed session', async () => {
    // Fault injection: older callers may still carry a full profile; persistence must narrow it.
    const remoteUser = {
      source: 'nodeseek' as const,
      id: '42',
      username: 'alice',
      displayName: 'Alice',
      avatar: 'https://img.example/avatar.png',
      url: 'https://www.nodeseek.com/space/42',
      bio: 'remote profile data',
      topics: []
    };
    const snapshot: AccountSessionSnapshot = {
      site: 'nodeseek',
      status: 'logged-in',
      cookieSummary: ['session=<REDACTED>'],
      isVerifying: false,
      identityTrust: 'confirmed',
      currentUser: remoteUser
    };

    await saveAccountSessionSnapshot(snapshot);

    await expect(loadAccountSessionSnapshot('nodeseek')).resolves.toEqual({
      site: 'nodeseek',
      status: 'logged-in',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: 'confirmed',
      currentUser: {
        source: 'nodeseek',
        id: '42',
        username: 'alice',
        displayName: 'Alice',
        avatar: 'https://img.example/avatar.png',
        url: 'https://www.nodeseek.com/space/42'
      }
    });
    const stored = [...asyncStorage.__store.values()].join('');
    expect(stored).not.toContain('session=<REDACTED>');
    expect(stored).not.toContain('remote profile data');
  });

  it('stores confirmed anonymous but ignores unknown observations', async () => {
    const unknown: AccountSessionSnapshot = {
      site: 'linuxdo',
      status: 'anonymous',
      cookieSummary: ['candidate'],
      isVerifying: false,
      identityTrust: 'unknown'
    };

    await expect(saveAccountSessionSnapshot(unknown)).resolves.toBe(false);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();

    await saveAccountSessionSnapshot({ ...unknown, identityTrust: 'none' });
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
      site: 'linuxdo',
      status: 'anonymous',
      identityTrust: 'none'
    });
  });

  it('isolates a damaged source record from healthy siblings', async () => {
    asyncStorage.__store.set('account-session.v1.nodeseek', '{bad json');
    await saveAccountSessionSnapshot({
      site: 'yaohuo',
      status: 'anonymous',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: 'none'
    });

    await expect(loadAccountSessionSnapshot('nodeseek')).resolves.toBeNull();
    await expect(loadAccountSessionSnapshot('yaohuo')).resolves.toMatchObject({ identityTrust: 'none' });
    expect(asyncStorage.__store.get('account-session.v1.nodeseek')).toBe('{bad json');
  });

  it('exposes one global migration marker without per-source recovery state', async () => {
    await expect(loadAccountSessionMigrationCompleted()).resolves.toBe(false);

    await markAccountSessionMigrationCompleted();

    await expect(loadAccountSessionMigrationCompleted()).resolves.toBe(true);
    expect([...asyncStorage.__store.keys()]).toEqual(['account-session.migration.v1']);
  });
});

describe('pending linux.do OTP auth store', () => {
  beforeEach(() => {
    asyncStorage.__store.clear();
    vi.clearAllMocks();
  });

  function makePending(overrides: Partial<PendingLinuxDoOtpAuth> = {}): PendingLinuxDoOtpAuth {
    return {
      version: 1,
      attemptId: 'attempt-a',
      keyAlias: 'wz_linuxdo_otp_rsa_attempt-a',
      nonce: '0123456789abcdef0123456789abcdef',
      clientId: 'wz-reader-android-linuxdo',
      createdAt: 1_700_000_000_000,
      initialBaseline: {
        site: 'linuxdo',
        status: 'logged-in',
        identityTrust: 'confirmed',
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice'
      },
      ...overrides
    };
  }

  it('persists only whitelisted non-sensitive metadata and strips unexpected secret fields', async () => {
    const withUnexpectedSecrets = {
      ...makePending(),
      otp: 'deadbeef',
      apiKey: 'secret-api-key',
      decryptedPayload: 'secret-payload'
    } as PendingLinuxDoOtpAuth;

    const saved = await savePendingLinuxDoOtpAuth(withUnexpectedSecrets);
    expect(saved).toEqual(makePending());

    const storedRaw = [...asyncStorage.__store.values()].join('');
    expect(storedRaw).not.toContain('deadbeef');
    expect(storedRaw).not.toContain('secret-api-key');
    expect(storedRaw).not.toContain('secret-payload');

    await expect(loadPendingLinuxDoOtpAuth(1_700_000_000_000 + 60_000)).resolves.toEqual(makePending());
  });

  it('cleans up expired or invalid pending OTP records on load', async () => {
    const pending = makePending({ createdAt: 1_700_000_000_000 });
    await savePendingLinuxDoOtpAuth(pending);

    await expect(loadPendingLinuxDoOtpAuth(1_700_000_000_000 + PENDING_LINUXDO_OTP_AUTH_TTL_MS)).resolves.toBeNull();
    expect(AsyncStorage.removeItem).toHaveBeenCalledTimes(1);
    expect(asyncStorage.__store.size).toBe(0);

    asyncStorage.__store.set('account-session.linuxdo-otp-pending.v1', '{damaged json');
    await expect(loadPendingLinuxDoOtpAuth(1_700_000_000_000)).resolves.toBeNull();
    expect(asyncStorage.__store.size).toBe(0);
  });

  it('enforces atomic serial CAS claim so only one concurrent caller wins and stale claims never delete a newer attempt', async () => {
    const attemptA = makePending({ attemptId: 'attempt-a', keyAlias: 'wz_linuxdo_otp_rsa_attempt-a' });
    await savePendingLinuxDoOtpAuth(attemptA);

    const [firstClaim, secondClaim] = await Promise.all([
      claimPendingLinuxDoOtpAuth('attempt-a', attemptA.createdAt + 1_000),
      claimPendingLinuxDoOtpAuth('attempt-a', attemptA.createdAt + 1_000)
    ]);
    expect([firstClaim, secondClaim]).toEqual([true, false]);
    expect(asyncStorage.__store.size).toBe(0);

    // Attempt B replaces A: stale claim for A must return false WITHOUT deleting B.
    const attemptB = makePending({
      attemptId: 'attempt-b',
      keyAlias: 'wz_linuxdo_otp_rsa_attempt-b',
      createdAt: attemptA.createdAt + 2_000
    });
    await savePendingLinuxDoOtpAuth(attemptB);
    vi.mocked(AsyncStorage.removeItem).mockClear();

    await expect(claimPendingLinuxDoOtpAuth('attempt-a', attemptB.createdAt + 1_000)).resolves.toBe(false);
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    await expect(loadPendingLinuxDoOtpAuth(attemptB.createdAt + 1_000)).resolves.toEqual(attemptB);

    // Expired claim returns false without deleting.
    await expect(
      claimPendingLinuxDoOtpAuth('attempt-b', attemptB.createdAt + PENDING_LINUXDO_OTP_AUTH_TTL_MS)
    ).resolves.toBe(false);
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    await expect(clearPendingLinuxDoOtpAuthIfMatch('attempt-b')).resolves.toBe(true);
    expect(asyncStorage.__store.size).toBe(0);
  });

  it('leaves the matching attempt available when removing it fails', async () => {
    const pending = await savePendingLinuxDoOtpAuth(makePending());
    const failure = new Error('storage unavailable');
    vi.mocked(AsyncStorage.removeItem).mockRejectedValueOnce(failure);
    await expect(claimPendingLinuxDoOtpAuth(pending.attemptId, pending.createdAt)).rejects.toBe(failure);
    await expect(loadPendingLinuxDoOtpAuth(pending.createdAt)).resolves.toEqual(pending);
    await expect(claimPendingLinuxDoOtpAuth(pending.attemptId, pending.createdAt)).resolves.toBe(true);
  });

  it('conditionally clears only a matching attemptId and never deletes a newer attempt B', async () => {
    const attemptB = makePending({ attemptId: 'attempt-b', keyAlias: 'wz_linuxdo_otp_rsa_attempt-b' });
    await savePendingLinuxDoOtpAuth(attemptB);
    vi.mocked(AsyncStorage.removeItem).mockClear();

    await expect(clearPendingLinuxDoOtpAuthIfMatch('attempt-a')).resolves.toBe(false);
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    await expect(loadPendingLinuxDoOtpAuth(attemptB.createdAt + 1_000)).resolves.toEqual(attemptB);

    await expect(clearPendingLinuxDoOtpAuthIfMatch('attempt-b')).resolves.toBe(true);
    expect(AsyncStorage.removeItem).toHaveBeenCalledTimes(1);
    await expect(loadPendingLinuxDoOtpAuth(attemptB.createdAt + 1_000)).resolves.toBeNull();
  });
});
