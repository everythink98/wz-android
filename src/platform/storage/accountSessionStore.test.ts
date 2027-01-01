import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AccountSessionSnapshot } from '@/domain/session/siteSessionState';
import {
  claimPendingLinuxDoOtpAuth,
  clearPendingLinuxDoOtpAuthIfMatch,
  loadPendingAccountMigrations,
  loadAccountSessionSnapshot,
  loadPendingLinuxDoOtpAuth,
  savePendingAccountMigrations,
  markAccountSessionHandoffPending,
  PENDING_LINUXDO_OTP_AUTH_TTL_MS,
  saveAccountSessionSnapshot,
  savePendingLinuxDoOtpAuth,
  type PendingLinuxDoOtpAuth
} from './accountSessionStore';
import { expectExcludes } from '../../../tests/unit/checks';
import { testForumUser } from '../../../tests/helpers/topicFixtures';
import { testAccountSnapshot } from '../../../tests/helpers/accountSessions';

const { memoryAsyncStorage } = await vi.hoisted(() => import('../../../tests/helpers/storageMocks'));
vi.mock('@react-native-async-storage/async-storage', memoryAsyncStorage);

const asyncStorage = AsyncStorage as typeof AsyncStorage & { __store: Map<string, string> };

beforeEach(() => {
  asyncStorage.__store.clear();
  vi.clearAllMocks();
});

describe('account session store', () => {
  async function startHandoff(pending: Pick<AccountSessionSnapshot, 'logoutPending'> = {}) {
    const snapshot = testAccountSnapshot('linuxdo', 'confirmed', {
      status: 'logged-in',
      currentUser: testForumUser('linuxdo', '7', 'alice'),
      ...pending
    });
    await saveAccountSessionSnapshot(snapshot);
    await markAccountSessionHandoffPending('linuxdo');
    return snapshot;
  }

  it('retains the saved identity and pending handoff across ordinary account saves until current completion', async () => {
    const snapshot = await startHandoff();
    await saveAccountSessionSnapshot(snapshot);
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
      handoffPending: true,
      identityTrust: 'unknown',
      currentUser: { id: '7' }
    });
    await expect(saveAccountSessionSnapshot(snapshot, { isCurrent: () => false, completeHandoff: true })).resolves.toBe(
      false
    );
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({ handoffPending: true });
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage failure'));
    await expect(
      saveAccountSessionSnapshot(snapshot, { isCurrent: () => true, completeHandoff: true })
    ).rejects.toThrow('storage failure');
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({ handoffPending: true });
    await saveAccountSessionSnapshot(snapshot, { isCurrent: () => true, completeHandoff: true });
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toEqual({ ...snapshot, identityTrust: 'unknown' });
  });

  it('skips a queued completion if a new page takes ownership before the preceding site write settles', async () => {
    const snapshot = await startHandoff({ logoutPending: true });
    const stored = await AsyncStorage.getItem('account-session.v1.linuxdo');
    const entered = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async () => {
      entered.resolve();
      return write.promise;
    });
    const preceding = saveAccountSessionSnapshot(snapshot);
    await entered.promise;
    vi.mocked(AsyncStorage.setItem).mockClear();
    let current = true;
    const completion = saveAccountSessionSnapshot(snapshot, { isCurrent: () => current, completeHandoff: true });
    try {
      await expect(loadAccountSessionSnapshot('nodeseek')).resolves.toBeNull();
      current = false;
    } finally {
      write.resolve();
    }
    await expect(preceding).resolves.toBe(true);
    await expect(completion).resolves.toBe(false);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(asyncStorage.__store.get('account-session.v1.linuxdo')).toBe(stored);
    await expect(loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
      handoffPending: true,
      logoutPending: true,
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
        { isCurrent: () => true, completeHandoff: true }
      );
      await expect(loadAccountSessionSnapshot(site)).resolves.toMatchObject({
        status: 'anonymous',
        identityTrust: 'none'
      });
      expect((await loadAccountSessionSnapshot(site))?.handoffPending).toBeUndefined();
    }
  );

  it('restores the last display identity without transferring its prior confirmation', async () => {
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
      identityTrust: 'unknown',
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
    expectExcludes(stored, 'session=<REDACTED>', 'remote profile data');
  });

  it('isolates a damaged source record from healthy siblings', async () => {
    asyncStorage.__store.set('account-session.v1.nodeseek', '{bad json');
    await saveAccountSessionSnapshot(testAccountSnapshot('yaohuo', 'none'));

    await expect(loadAccountSessionSnapshot('nodeseek')).resolves.toBeNull();
    await expect(loadAccountSessionSnapshot('yaohuo')).resolves.toMatchObject({ identityTrust: 'none' });
    expect(asyncStorage.__store.get('account-session.v1.nodeseek')).toBe('{bad json');
  });

  it('keeps unfinished sites in a single marker and honors legacy completion', async () => {
    expect((await loadPendingAccountMigrations()).sort()).toEqual(['linuxdo', 'nodeseek', 'yaohuo']);
    await savePendingAccountMigrations(['yaohuo']);
    await expect(loadPendingAccountMigrations()).resolves.toEqual(['yaohuo']);
    await savePendingAccountMigrations([]);
    expect(asyncStorage.__store.get('account-session.migration.v1')).toBe('1');
    await expect(loadPendingAccountMigrations()).resolves.toEqual([]);
    expect([...asyncStorage.__store.keys()]).toEqual(['account-session.migration.v1']);
  });
});

describe('pending linux.do OTP auth store', () => {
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
        userId: '7'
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
    expectExcludes(storedRaw, 'deadbeef', 'secret-api-key', 'secret-payload');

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
