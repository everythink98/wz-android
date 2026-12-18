import { beforeEach, describe, expect, it, vi } from 'vitest';

const nativeCryptoState = vi.hoisted(() => ({
  module: null as null | {
    generateKeyPair: ReturnType<typeof vi.fn>;
    decryptCallback: ReturnType<typeof vi.fn>;
    deleteKeyAlias: ReturnType<typeof vi.fn>;
    cleanupExpiredKeyAliases: ReturnType<typeof vi.fn>;
  }
}));

vi.mock('expo', () => ({
  requireOptionalNativeModule: vi.fn((name: string) => (name === 'UserApiKeyCrypto' ? nativeCryptoState.module : null))
}));

vi.mock('expo-crypto', () => ({
  getRandomBytesAsync: vi.fn(async (count: number) => new Uint8Array(count).fill(0xab))
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { InitialAuthBaseline } from '@/domain/session/customLoginMachine';
import { loadPendingLinuxDoOtpAuth, PENDING_LINUXDO_OTP_AUTH_TTL_MS } from '@/platform/storage/accountSessionStore';
import {
  buildLinuxDoOtpKeyAlias,
  buildLinuxDoUserApiAuthUrl,
  cancelLinuxDoBrowserOtpAuth,
  claimDiscourseAuthRedirectCallback,
  DISCOURSE_AUTH_REDIRECT_URL,
  isDiscourseAuthRedirectUrl,
  LINUXDO_USER_API_APPLICATION_NAME,
  LINUXDO_USER_API_CLIENT_ID,
  LINUXDO_USER_API_SCOPES,
  parseDiscourseAuthRedirectUrl,
  revokeDiscourseUserApiKey,
  startLinuxDoBrowserOtpAuth,
  USER_API_KEY_CRYPTO_MODULE_NAME,
  type UserApiKeyCryptoAdapter
} from './discourseUserApiAuth';

const { memoryAsyncStorage } = await vi.hoisted(() => import('../../../tests/helpers/storageMocks'));
vi.mock('@react-native-async-storage/async-storage', memoryAsyncStorage);

const asyncStorage = AsyncStorage as typeof AsyncStorage & { __store: Map<string, string> };

const SAMPLE_PEM = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----';
const VALID_OTP = '0123456789abcdef0123456789abcdef';
const VALID_API_KEY = 'fedcba9876543210fedcba9876543210';

const BASELINE_A: InitialAuthBaseline = {
  site: 'linuxdo',
  status: 'logged-in',
  identityTrust: 'confirmed',
  identityKey: 'linuxdo:101',
  userId: '101',
  username: 'alice'
};

function createFakeCryptoAdapter(overrides: Partial<UserApiKeyCryptoAdapter> = {}) {
  const keys = new Set<string>();
  const adapter: UserApiKeyCryptoAdapter = {
    generateKeyPair: vi.fn(async (keyAlias: string) => {
      keys.add(keyAlias);
      return SAMPLE_PEM;
    }),
    decryptCallback: vi.fn(async (keyAlias: string, payloadB64: string, otpB64: string) => {
      if (!keys.has(keyAlias)) {
        throw new Error(`Missing key alias: ${keyAlias}`);
      }
      return {
        payloadJson: Buffer.from(payloadB64, 'base64').toString('utf8'),
        otp: Buffer.from(otpB64, 'base64').toString('utf8')
      };
    }),
    deleteKeyAlias: vi.fn(async (keyAlias: string) => {
      keys.delete(keyAlias);
    }),
    cleanupExpiredKeyAliases: vi.fn(async () => undefined),
    ...overrides
  };
  return { adapter, keys };
}

function makeCallbackUrl(
  payloadObj: unknown,
  otpText: string,
  paramName: 'oneTimePassword' | 'otp' = 'oneTimePassword'
) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
  const otpB64 = Buffer.from(otpText, 'utf8').toString('base64');
  // Simulate Discourse Ruby Base64.encode64 line wrapping + CGI.escape.
  const wrappedPayload = `${payloadB64.slice(0, 12)}\n${payloadB64.slice(12)}\n`;
  const wrappedOtp = `${otpB64.slice(0, 12)}\n${otpB64.slice(12)}\n`;
  return `${DISCOURSE_AUTH_REDIRECT_URL}?payload=${encodeURIComponent(wrappedPayload)}&${paramName}=${encodeURIComponent(wrappedOtp)}`;
}

describe('Discourse User-API-Key OTP auth orchestration', () => {
  beforeEach(() => {
    asyncStorage.__store.clear();
    nativeCryptoState.module = null;
    vi.clearAllMocks();
  });

  it('delegates to the default native UserApiKeyCrypto Expo module and fails closed when unavailable', async () => {
    expect(USER_API_KEY_CRYPTO_MODULE_NAME).toBe('UserApiKeyCrypto');

    await expect(
      startLinuxDoBrowserOtpAuth({
        initialBaseline: BASELINE_A,
        attemptId: 'attempt-native-missing',
        now: () => 1_700_000_000_000
      })
    ).rejects.toThrow('当前安装包不支持浏览器授权密钥生成。');

    nativeCryptoState.module = {
      generateKeyPair: vi.fn(async () => SAMPLE_PEM),
      decryptCallback: vi.fn(async (_alias: string, payloadB64: string, otpB64: string) => ({
        payloadJson: Buffer.from(payloadB64, 'base64').toString('utf8'),
        otp: Buffer.from(otpB64, 'base64').toString('utf8')
      })),
      deleteKeyAlias: vi.fn(async () => undefined),
      cleanupExpiredKeyAliases: vi.fn(async () => 1)
    };

    const started = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-native-ok',
      now: () => 1_700_000_000_000,
      generateRandomHex: async () => 'nonce-native-ok-0123456789abcdef'
    });
    expect(nativeCryptoState.module.cleanupExpiredKeyAliases).toHaveBeenCalledWith(PENDING_LINUXDO_OTP_AUTH_TTL_MS);
    expect(nativeCryptoState.module.generateKeyPair).toHaveBeenCalledWith('wz_linuxdo_otp_rsa_attempt-native-ok');

    const callbackUrl = makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, VALID_OTP);
    const claimed = await claimDiscourseAuthRedirectCallback(callbackUrl, { now: () => 1_700_000_001_000 });
    expect(claimed).toEqual({
      status: 'claimed',
      attemptId: 'attempt-native-ok',
      otp: VALID_OTP,
      apiKey: VALID_API_KEY,
      claimedAt: 1_700_000_001_000,
      initialBaseline: BASELINE_A
    });
    expect(nativeCryptoState.module.deleteKeyAlias).toHaveBeenCalledWith('wz_linuxdo_otp_rsa_attempt-native-ok');
  });

  it('builds the linux.do /user-api-key/new URL with scopes=one_time_password, fixed client_id, fresh nonce, and public key', async () => {
    const { adapter, keys } = createFakeCryptoAdapter();
    let seq = 0;
    const generateRandomHex = vi.fn(async () => {
      seq += 1;
      return seq === 1 ? 'aaaa1111bbbb2222cccc3333dddd4444' : '1111aaaa2222bbbb3333cccc4444dddd';
    });

    const started = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex
    });

    expect(started.attemptId).toBe('aaaa1111bbbb2222cccc3333dddd4444');
    expect(started.keyAlias).toBe(buildLinuxDoOtpKeyAlias(started.attemptId));
    expect(started.nonce).toBe('1111aaaa2222bbbb3333cccc4444dddd');
    expect(started.clientId).toBe(LINUXDO_USER_API_CLIENT_ID);
    expect(keys.has(started.keyAlias)).toBe(true);
    expect(adapter.cleanupExpiredKeyAliases).toHaveBeenCalledWith(PENDING_LINUXDO_OTP_AUTH_TTL_MS);

    const parsed = new URL(started.authUrl);
    expect(parsed.origin).toBe('https://linux.do');
    expect(parsed.pathname).toBe('/user-api-key/new');
    expect(parsed.searchParams.get('scopes')).toBe(LINUXDO_USER_API_SCOPES);
    expect(parsed.searchParams.get('auth_redirect')).toBe(DISCOURSE_AUTH_REDIRECT_URL);
    expect(parsed.searchParams.get('client_id')).toBe(LINUXDO_USER_API_CLIENT_ID);
    expect(parsed.searchParams.get('application_name')).toBe(LINUXDO_USER_API_APPLICATION_NAME);
    expect(parsed.searchParams.get('nonce')).toBe(started.nonce);
    expect(parsed.searchParams.get('public_key')).toBe(SAMPLE_PEM);

    await expect(loadPendingLinuxDoOtpAuth(1_700_000_000_000 + 1_000)).resolves.toEqual(started.pending);
  });

  it.each(['read', 'remove', 'key', 'both'] as const)(
    'retires the browser attempt even when cancel cleanup fails (%s)',
    async (failure) => {
      const { adapter, keys } = createFakeCryptoAdapter();
      const { attemptId, keyAlias, nonce } = await startLinuxDoBrowserOtpAuth({
        initialBaseline: BASELINE_A,
        crypto: adapter,
        attemptId: 'cancel-' + failure,
        generateRandomHex: async () => 'nonce-cancel-1234567890abcdef'
      });
      const callback = makeCallbackUrl({ nonce, key: VALID_API_KEY }, VALID_OTP);
      if (failure === 'read') vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('read failed'));
      if (failure === 'remove' || failure === 'both') {
        vi.mocked(AsyncStorage.removeItem).mockRejectedValueOnce(new Error('remove failed'));
      }
      if (failure === 'key' || failure === 'both') {
        vi.mocked(adapter.deleteKeyAlias).mockRejectedValueOnce(new Error('delete failed'));
      }
      const canceled = cancelLinuxDoBrowserOtpAuth(attemptId, { crypto: adapter });
      if (failure === 'both') await expect(canceled).rejects.toThrow('浏览器授权');
      else await canceled;
      expect(adapter.deleteKeyAlias).toHaveBeenCalledWith(keyAlias);
      if (failure === 'read' || failure === 'remove') expect(keys.has(keyAlias)).toBe(false);
      await expect(claimDiscourseAuthRedirectCallback(callback, { crypto: adapter })).resolves.toMatchObject({
        status: 'ignored'
      });
      expect(adapter.decryptCallback).not.toHaveBeenCalled();
    }
  );

  it('does not claim a canceled authorization if storage fails while the callback is being decrypted', async () => {
    const { adapter } = createFakeCryptoAdapter();
    const { attemptId, nonce } = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      crypto: adapter,
      attemptId: 'cancel-during-decryption',
      generateRandomHex: async () => 'nonce-cancel-1234567890abcdef'
    });
    const decrypted = Promise.withResolvers<{ payloadJson: string; otp: string }>();
    vi.mocked(adapter.decryptCallback).mockReturnValueOnce(decrypted.promise);
    const claim = claimDiscourseAuthRedirectCallback(makeCallbackUrl({ nonce, key: VALID_API_KEY }, VALID_OTP), {
      crypto: adapter
    });
    await vi.waitFor(() => expect(adapter.decryptCallback).toHaveBeenCalledTimes(1));
    vi.mocked(AsyncStorage.removeItem).mockRejectedValueOnce(new Error('remove failed'));
    await cancelLinuxDoBrowserOtpAuth(attemptId, { crypto: adapter });
    decrypted.resolve({ payloadJson: JSON.stringify({ key: VALID_API_KEY, nonce }), otp: VALID_OTP });
    await expect(claim).resolves.toEqual({ status: 'ignored', reason: 'claim-lost' });
  });

  it('cleans up the newly generated keyAlias when persisting pending auth fails', async () => {
    const { adapter, keys } = createFakeCryptoAdapter();
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));

    await expect(
      startLinuxDoBrowserOtpAuth({
        initialBaseline: BASELINE_A,
        attemptId: 'attempt-save-fail',
        now: () => 1_700_000_000_000,
        crypto: adapter,
        generateRandomHex: async () => 'nonce-save-fail-1234567890abcdef'
      })
    ).rejects.toThrow('disk full');

    expect(adapter.deleteKeyAlias).toHaveBeenCalledWith('wz_linuxdo_otp_rsa_attempt-save-fail');
    expect(keys.size).toBe(0);
  });

  it('parses discourse://auth_redirect callbacks with oneTimePassword or otp and rejects malformed URLs', () => {
    expect(isDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=abc&oneTimePassword=def')).toBe(true);
    expect(isDiscourseAuthRedirectUrl('discourse://auth_redirect/?payload=abc&otp=def')).toBe(true);
    expect(isDiscourseAuthRedirectUrl('https://linux.do/auth_redirect?payload=abc&otp=def')).toBe(false);
    expect(isDiscourseAuthRedirectUrl('discourse://other?payload=abc&otp=def')).toBe(false);
    expect(isDiscourseAuthRedirectUrl('discourse://auth_redirect/extra?payload=abc&otp=def')).toBe(false);
    expect(isDiscourseAuthRedirectUrl('discourse://user:pass@auth_redirect?payload=abc&otp=def')).toBe(false);

    const withOneTimePassword = parseDiscourseAuthRedirectUrl(
      makeCallbackUrl({ key: VALID_API_KEY, nonce: 'n1' }, VALID_OTP, 'oneTimePassword')
    );
    expect(withOneTimePassword).not.toBeNull();

    const withOtpAlias = parseDiscourseAuthRedirectUrl(
      makeCallbackUrl({ key: VALID_API_KEY, nonce: 'n1' }, VALID_OTP, 'otp')
    );
    expect(withOtpAlias).toEqual(withOneTimePassword);

    // Restores unescaped '+' that URLSearchParams turns into space.
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=ab+cd==&otp=ef+gh==')).toEqual({
      payloadB64: 'ab+cd==',
      otpB64: 'ef+gh=='
    });

    // Rejects conflicting oneTimePassword and otp, missing params, malformed encoding, or illegal characters.
    expect(
      parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=YWJj&oneTimePassword=YWJj&otp=ZGVm')
    ).toBeNull();
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=YWJj&payload=ZGVm&otp=YWJj')).toBeNull();
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=%ZZ&otp=YWJj')).toBeNull();
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=YWJj')).toBeNull();
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect?otp=YWJj')).toBeNull();
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=<script>&otp=YWJj')).toBeNull();
    expect(parseDiscourseAuthRedirectUrl('discourse://auth_redirect:8080?payload=YWJj&otp=ZGVm')).toBeNull();

    // Must not depend on React Native's http(s)-only URL polyfill for custom scheme parsing.
    const originalUrl = globalThis.URL;
    vi.stubGlobal(
      'URL',
      class RnLikeUrl {
        // Simulate React Native's URL polyfill where non-http(s) hostname/origin are empty.
        hostname = '';
        origin = '';
        pathname = '/';
        protocol = 'discourse:';
      }
    );
    try {
      expect(isDiscourseAuthRedirectUrl('DISCOURSE://AUTH_REDIRECT/?payload=ab+cd==&oneTimePassword=ef+gh==')).toBe(
        true
      );
      expect(
        parseDiscourseAuthRedirectUrl('discourse://auth_redirect?payload=ab+cd==&oneTimePassword=ef+gh==')
      ).toEqual({
        payloadB64: 'ab+cd==',
        otpB64: 'ef+gh=='
      });
    } finally {
      vi.stubGlobal('URL', originalUrl);
    }
  });

  it('allows only one concurrent double callback to win the serial CAS claim and deletes keyAlias once', async () => {
    const decryptGate = Promise.withResolvers<void>();
    let decryptCount = 0;
    const { adapter } = createFakeCryptoAdapter();
    const baseDecrypt = adapter.decryptCallback;
    adapter.decryptCallback = vi.fn(async (keyAlias, payloadB64, otpB64) => {
      decryptCount += 1;
      await decryptGate.promise;
      return baseDecrypt(keyAlias, payloadB64, otpB64);
    });

    const started = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-double-cb',
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-double-cb-0123456789abcdef'
    });
    const callbackUrl = makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, VALID_OTP);

    const first = claimDiscourseAuthRedirectCallback(callbackUrl, {
      now: () => 1_700_000_005_000,
      crypto: adapter
    });
    const second = claimDiscourseAuthRedirectCallback(callbackUrl, {
      now: () => 1_700_000_005_000,
      crypto: adapter
    });

    await vi.waitFor(() => expect(decryptCount).toBe(2));
    decryptGate.resolve();

    const results = await Promise.all([first, second]);
    const winners = results.filter((result) => result.status === 'claimed');
    const losers = results.filter((result) => result.status === 'ignored');

    expect(winners).toEqual([
      {
        status: 'claimed',
        attemptId: 'attempt-double-cb',
        otp: VALID_OTP,
        apiKey: VALID_API_KEY,
        claimedAt: 1_700_000_005_000,
        initialBaseline: BASELINE_A
      }
    ]);
    expect(losers).toEqual([{ status: 'ignored', reason: 'claim-lost' }]);
    expect(adapter.deleteKeyAlias).toHaveBeenCalledTimes(1);
    expect(adapter.deleteKeyAlias).toHaveBeenCalledWith(started.keyAlias);
  });

  it('prevents an in-flight canceled attempt A from claiming or deleting a newer attempt B or B.keyAlias', async () => {
    const decryptGateA = Promise.withResolvers<void>();
    const decryptEnteredA = Promise.withResolvers<void>();
    const { adapter, keys } = createFakeCryptoAdapter();
    const baseDecrypt = adapter.decryptCallback;
    adapter.decryptCallback = vi.fn(async (keyAlias, payloadB64, otpB64) => {
      if (keyAlias === 'wz_linuxdo_otp_rsa_attempt-alpha') {
        decryptEnteredA.resolve();
        await decryptGateA.promise;
        // Simulate decrypt finishing with already-decrypted bytes before A was canceled.
        return {
          payloadJson: Buffer.from(payloadB64, 'base64').toString('utf8'),
          otp: Buffer.from(otpB64, 'base64').toString('utf8')
        };
      }
      return baseDecrypt(keyAlias, payloadB64, otpB64);
    });

    const attemptA = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-alpha',
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-alpha-0123456789abcdef0123'
    });
    const callbackAUrl = makeCallbackUrl({ key: VALID_API_KEY, nonce: attemptA.nonce }, VALID_OTP);

    // Callback A starts decrypting outside the serial queue.
    const claimA = claimDiscourseAuthRedirectCallback(callbackAUrl, {
      now: () => 1_700_000_002_000,
      crypto: adapter
    });
    await decryptEnteredA.promise;

    // User cancels A and immediately starts attempt B.
    await expect(cancelLinuxDoBrowserOtpAuth(attemptA.attemptId, { crypto: adapter })).resolves.toBe(true);
    const attemptB = await startLinuxDoBrowserOtpAuth({
      initialBaseline: {
        site: 'linuxdo',
        status: 'anonymous',
        identityTrust: 'none',
        identityKey: 'linuxdo:anonymous'
      },
      attemptId: 'attempt-bravo',
      now: () => 1_700_000_003_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-bravo-fedcba9876543210fedc'
    });
    vi.mocked(adapter.deleteKeyAlias).mockClear();

    // Now A's decryption finishes — A must lose CAS and NEVER delete B's pending or B's keyAlias.
    decryptGateA.resolve();
    await expect(claimA).resolves.toEqual({ status: 'ignored', reason: 'claim-lost' });

    expect(adapter.deleteKeyAlias).not.toHaveBeenCalled();
    expect(keys.has(attemptB.keyAlias)).toBe(true);
    await expect(loadPendingLinuxDoOtpAuth(1_700_000_004_000)).resolves.toEqual(attemptB.pending);

    // Late redundant cancel of A also must never touch B.
    await expect(cancelLinuxDoBrowserOtpAuth(attemptA.attemptId, { crypto: adapter })).resolves.toBe(false);
    expect(adapter.deleteKeyAlias).toHaveBeenCalledWith(attemptA.keyAlias);
    expect(adapter.deleteKeyAlias).not.toHaveBeenCalledWith(attemptB.keyAlias);
    expect(keys.has(attemptB.keyAlias)).toBe(true);

    // Attempt B's own callback succeeds cleanly.
    const otpB = 'abcdef0123456789abcdef0123456789';
    const keyB = '11223344556677889900aabbccddeeff';
    const callbackBUrl = makeCallbackUrl({ key: keyB, nonce: attemptB.nonce }, otpB);
    await expect(
      claimDiscourseAuthRedirectCallback(callbackBUrl, {
        now: () => 1_700_000_005_000,
        crypto: adapter
      })
    ).resolves.toEqual({
      status: 'claimed',
      attemptId: 'attempt-bravo',
      otp: otpB,
      apiKey: keyB,
      claimedAt: 1_700_000_005_000,
      initialBaseline: attemptB.pending.initialBaseline
    });
    expect(keys.has(attemptB.keyAlias)).toBe(false);
  });

  it('rejects expired TTL both before load and when expiring during decryption', async () => {
    const { adapter, keys } = createFakeCryptoAdapter();
    const started = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-expired-pre',
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-expired-pre-0123456789abcd'
    });
    const url = makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, VALID_OTP);

    await expect(
      claimDiscourseAuthRedirectCallback(url, {
        now: () => 1_700_000_000_000 + PENDING_LINUXDO_OTP_AUTH_TTL_MS,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'no-pending' });
    expect(adapter.decryptCallback).not.toHaveBeenCalled();

    // Now test expiring between snapshot load and CAS claim.
    const started2 = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-expired-mid',
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-expired-mid-0123456789abcd'
    });
    const url2 = makeCallbackUrl({ key: VALID_API_KEY, nonce: started2.nonce }, VALID_OTP);
    let clockCall = 0;
    const advancingClock = () => {
      clockCall += 1;
      return clockCall === 1
        ? 1_700_000_000_000 + PENDING_LINUXDO_OTP_AUTH_TTL_MS - 1_000
        : 1_700_000_000_000 + PENDING_LINUXDO_OTP_AUTH_TTL_MS + 1_000;
    };

    vi.mocked(adapter.deleteKeyAlias).mockClear();
    await expect(
      claimDiscourseAuthRedirectCallback(url2, {
        now: advancingClock,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'expired' });
    expect(adapter.deleteKeyAlias).not.toHaveBeenCalled();
    expect(keys.has(started2.keyAlias)).toBe(true);
  });

  it('rejects invalid nonce, non-hex OTP, missing API key, or decrypt errors without destroying pending state', async () => {
    const { adapter, keys } = createFakeCryptoAdapter();
    const started = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-validation',
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-expected-0123456789abcdef0'
    });

    // Wrong nonce.
    await expect(
      claimDiscourseAuthRedirectCallback(makeCallbackUrl({ key: VALID_API_KEY, nonce: 'wrong-nonce' }, VALID_OTP), {
        now: () => 1_700_000_001_000,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'invalid-payload' });

    // Non-hex OTP (path traversal / injection attempt).
    await expect(
      claimDiscourseAuthRedirectCallback(makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, '../evil?x=1'), {
        now: () => 1_700_000_001_000,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'invalid-payload' });

    // Too-short hex OTP.
    await expect(
      claimDiscourseAuthRedirectCallback(makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, 'abcd1234'), {
        now: () => 1_700_000_001_000,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'invalid-payload' });

    // Empty API key.
    await expect(
      claimDiscourseAuthRedirectCallback(makeCallbackUrl({ key: '', nonce: started.nonce }, VALID_OTP), {
        now: () => 1_700_000_001_000,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'invalid-payload' });

    // Decrypt failure (e.g., forged ciphertext).
    vi.mocked(adapter.decryptCallback).mockRejectedValueOnce(new Error('bad padding'));
    await expect(
      claimDiscourseAuthRedirectCallback(makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, VALID_OTP), {
        now: () => 1_700_000_001_000,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'decrypt-failed' });

    // Pending record and keyAlias remain intact for the genuine callback.
    expect(adapter.deleteKeyAlias).not.toHaveBeenCalled();
    expect(keys.has(started.keyAlias)).toBe(true);
    await expect(loadPendingLinuxDoOtpAuth(1_700_000_002_000)).resolves.toEqual(started.pending);
  });

  it('fails closed after process kill between claim and redemption with zero plaintext OTP or API key on disk', async () => {
    const { adapter, keys } = createFakeCryptoAdapter();
    const started = await startLinuxDoBrowserOtpAuth({
      initialBaseline: BASELINE_A,
      attemptId: 'attempt-kill-after-claim',
      now: () => 1_700_000_000_000,
      crypto: adapter,
      generateRandomHex: async () => 'nonce-kill-0123456789abcdef01234'
    });
    const callbackUrl = makeCallbackUrl({ key: VALID_API_KEY, nonce: started.nonce }, VALID_OTP);

    const claimed = await claimDiscourseAuthRedirectCallback(callbackUrl, {
      now: () => 1_700_000_005_000,
      crypto: adapter
    });
    expect(claimed.status).toBe('claimed');

    // Simulate process death immediately after claim, before Stage 2 redemption.
    // Nothing in AsyncStorage may contain plaintext OTP, API key, or pending record; keyAlias is gone.
    const serializedDisk = [...asyncStorage.__store.entries()].map(([k, v]) => `${k}=${v}`).join('\n');
    expect(serializedDisk).not.toContain(VALID_OTP);
    expect(serializedDisk).not.toContain(VALID_API_KEY);
    expect(asyncStorage.__store.size).toBe(0);
    expect(keys.has(started.keyAlias)).toBe(false);

    // Cold-start replay of the same deep link fails closed (read-only reconcile takes over at startup).
    await expect(
      claimDiscourseAuthRedirectCallback(callbackUrl, {
        now: () => 1_700_000_010_000,
        crypto: adapter
      })
    ).resolves.toEqual({ status: 'ignored', reason: 'no-pending' });
  });

  it('best-effort revokes User-Api-Key via POST /user-api-key/revoke without ever throwing', async () => {
    const okFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://linux.do/user-api-key/revoke');
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBe('omit');
      expect(new Headers(init?.headers).get('User-Api-Key')).toBe(VALID_API_KEY);
      return new Response(JSON.stringify({ success: 'OK' }), { status: 200 });
    });

    await expect(revokeDiscourseUserApiKey(VALID_API_KEY, okFetch as unknown as typeof fetch)).resolves.toBe('revoked');
    expect(okFetch).toHaveBeenCalledTimes(1);

    const failFetch = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    await expect(revokeDiscourseUserApiKey(VALID_API_KEY, failFetch as unknown as typeof fetch)).resolves.toBe(
      'failed'
    );

    const throwFetch = vi.fn(async () => {
      throw new Error('network down');
    });
    await expect(revokeDiscourseUserApiKey(VALID_API_KEY, throwFetch as unknown as typeof fetch)).resolves.toBe(
      'failed'
    );

    const skippedFetch = vi.fn();
    await expect(revokeDiscourseUserApiKey('', skippedFetch as unknown as typeof fetch)).resolves.toBe('skipped');
    await expect(revokeDiscourseUserApiKey('   ', skippedFetch as unknown as typeof fetch)).resolves.toBe('skipped');
    await expect(revokeDiscourseUserApiKey(null, skippedFetch as unknown as typeof fetch)).resolves.toBe('skipped');
    expect(skippedFetch).not.toHaveBeenCalled();
  });

  it('rejects buildLinuxDoUserApiAuthUrl when required parameters are missing', () => {
    expect(() => buildLinuxDoUserApiAuthUrl({ publicKeyPem: '', nonce: 'abc' })).toThrow();
    expect(() => buildLinuxDoUserApiAuthUrl({ publicKeyPem: SAMPLE_PEM, nonce: '   ' })).toThrow();
  });
});
