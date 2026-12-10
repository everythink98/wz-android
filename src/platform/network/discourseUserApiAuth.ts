import { requireOptionalNativeModule } from 'expo';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { InitialAuthBaseline, RevokeStatus } from '@/domain/session/customLoginMachine';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import {
  claimPendingLinuxDoOtpAuth,
  clearPendingLinuxDoOtpAuthIfMatch,
  isPendingLinuxDoOtpAuthExpired,
  loadPendingLinuxDoOtpAuth,
  PENDING_LINUXDO_OTP_AUTH_TTL_MS,
  savePendingLinuxDoOtpAuth,
  type PendingLinuxDoOtpAuth
} from '@/platform/storage/accountSessionStore';
import type { Fetcher } from './request';

export const USER_API_KEY_CRYPTO_MODULE_NAME = 'UserApiKeyCrypto';
export const DISCOURSE_AUTH_REDIRECT_URL = 'discourse://auth_redirect';
export const LINUXDO_USER_API_CLIENT_ID = 'wz-reader-android-linuxdo';
export const LINUXDO_USER_API_APPLICATION_NAME = '阅坛';
export const LINUXDO_USER_API_SCOPES = 'one_time_password';
export const LINUXDO_OTP_KEY_ALIAS_PREFIX = 'wz_linuxdo_otp_rsa_';

const MAX_ENCRYPTED_PARAM_LENGTH = 8192;
const ENCRYPTED_BASE64_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/;
const HEX_OTP_PATTERN = /^[0-9a-f]{16,128}$/i;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const DEFAULT_REVOKE_TIMEOUT_MS = 10_000;

export type UserApiKeyCryptoDecryptedCallback = {
  payloadJson: string;
  otp: string;
};

export type UserApiKeyCryptoAdapter = {
  generateKeyPair(keyAlias: string): Promise<string>;
  decryptCallback(keyAlias: string, payloadB64: string, otpB64: string): Promise<UserApiKeyCryptoDecryptedCallback>;
  deleteKeyAlias(keyAlias: string): Promise<void>;
  cleanupExpiredKeyAliases?(maxAgeMs?: number): Promise<number | void>;
};

export type BuildLinuxDoUserApiAuthUrlParams = {
  publicKeyPem: string;
  nonce: string;
  clientId?: string;
  applicationName?: string;
  authRedirect?: string;
  scopes?: string;
  padding?: 'pkcs1' | 'oaep';
  baseUrl?: string;
};

export type StartedLinuxDoBrowserOtpAuth = {
  attemptId: string;
  keyAlias: string;
  nonce: string;
  clientId: string;
  authUrl: string;
  pending: PendingLinuxDoOtpAuth;
};

export type ParsedDiscourseAuthRedirect = {
  payloadB64: string;
  otpB64: string;
};

export type ClaimLinuxDoOtpCallbackResult =
  | {
      status: 'claimed';
      attemptId: string;
      otp: string;
      apiKey: string;
      claimedAt: number;
      initialBaseline: InitialAuthBaseline;
    }
  | {
      status: 'ignored';
      reason: 'invalid-url' | 'no-pending' | 'expired' | 'decrypt-failed' | 'invalid-payload' | 'claim-lost';
    };

type NativeUserApiKeyCryptoModule = {
  generateKeyPair(keyAlias: string): Promise<string>;
  decryptCallback(keyAlias: string, payloadB64: string, otpB64: string): Promise<UserApiKeyCryptoDecryptedCallback>;
  deleteKeyAlias(keyAlias: string): Promise<void>;
  cleanupExpiredKeyAliases(maxAgeMs?: number): Promise<number>;
};

function readNativeUserApiKeyCryptoModule() {
  return requireOptionalNativeModule<NativeUserApiKeyCryptoModule>(USER_API_KEY_CRYPTO_MODULE_NAME);
}

export function isUserApiKeyCryptoAvailable() {
  return Boolean(readNativeUserApiKeyCryptoModule());
}

function getDefaultUserApiKeyCryptoAdapter(): UserApiKeyCryptoAdapter {
  const nativeModule = readNativeUserApiKeyCryptoModule();
  return {
    async generateKeyPair(keyAlias: string) {
      if (!nativeModule?.generateKeyPair) {
        throw new Error('当前安装包不支持浏览器授权密钥生成。');
      }
      const pem = await nativeModule.generateKeyPair(keyAlias);
      if (typeof pem !== 'string' || !pem.includes('BEGIN PUBLIC KEY')) {
        throw new Error('无法导出浏览器授权公钥。');
      }
      return pem;
    },
    async decryptCallback(keyAlias: string, payloadB64: string, otpB64: string) {
      if (!nativeModule?.decryptCallback) {
        throw new Error('当前安装包不支持浏览器授权回调解密。');
      }
      const decrypted = await nativeModule.decryptCallback(keyAlias, payloadB64, otpB64);
      const payloadJson = typeof decrypted?.payloadJson === 'string' ? decrypted.payloadJson : '';
      const otp = typeof decrypted?.otp === 'string' ? decrypted.otp : '';
      if (!payloadJson || !otp) {
        throw new Error('浏览器授权回调解密结果不完整。');
      }
      return { payloadJson, otp };
    },
    async deleteKeyAlias(keyAlias: string) {
      await nativeModule?.deleteKeyAlias?.(keyAlias);
    },
    async cleanupExpiredKeyAliases(maxAgeMs = PENDING_LINUXDO_OTP_AUTH_TTL_MS) {
      return nativeModule?.cleanupExpiredKeyAliases?.(maxAgeMs);
    }
  };
}

export function buildLinuxDoOtpKeyAlias(attemptId: string) {
  const clean = typeof attemptId === 'string' ? attemptId.trim() : '';
  if (!ATTEMPT_ID_PATTERN.test(clean)) {
    throw new Error('浏览器授权 attemptId 无效。');
  }
  return `${LINUXDO_OTP_KEY_ALIAS_PREFIX}${clean}`;
}

export function buildLinuxDoUserApiAuthUrl({
  publicKeyPem,
  nonce,
  clientId = LINUXDO_USER_API_CLIENT_ID,
  applicationName = LINUXDO_USER_API_APPLICATION_NAME,
  authRedirect = DISCOURSE_AUTH_REDIRECT_URL,
  scopes = LINUXDO_USER_API_SCOPES,
  padding,
  baseUrl = LINUXDO_URL
}: BuildLinuxDoUserApiAuthUrlParams) {
  const cleanPublicKey = typeof publicKeyPem === 'string' ? publicKeyPem.trim() : '';
  const cleanNonce = typeof nonce === 'string' ? nonce.trim() : '';
  const cleanClientId = typeof clientId === 'string' ? clientId.trim() : '';
  const cleanApplicationName = typeof applicationName === 'string' ? applicationName.trim() : '';
  const cleanAuthRedirect = typeof authRedirect === 'string' ? authRedirect.trim() : '';
  const cleanScopes = typeof scopes === 'string' ? scopes.trim() : '';

  if (!cleanPublicKey || !cleanNonce || !cleanClientId || !cleanApplicationName || !cleanAuthRedirect || !cleanScopes) {
    throw new Error('构造 linux.do 浏览器授权链接缺少必要参数。');
  }

  const url = new URL('/user-api-key/new', baseUrl);
  url.searchParams.set('application_name', cleanApplicationName);
  url.searchParams.set('client_id', cleanClientId);
  url.searchParams.set('scopes', cleanScopes);
  url.searchParams.set('public_key', cleanPublicKey);
  url.searchParams.set('nonce', cleanNonce);
  url.searchParams.set('auth_redirect', cleanAuthRedirect);
  if (padding) {
    url.searchParams.set('padding', padding);
  }
  return url.toString();
}

const DISCOURSE_AUTH_REDIRECT_URL_PATTERN = /^discourse:\/\/auth_redirect(?:\/)?(?:\?([^#]*))?(?:#.*)?$/i;

function matchDiscourseRedirectQuery(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const match = DISCOURSE_AUTH_REDIRECT_URL_PATTERN.exec(trimmed);
  if (!match) return null;
  return match[1] ?? '';
}

function parseDiscourseRedirectQueryParams(query: string): Map<string, string[]> | null {
  const params = new Map<string, string[]>();
  if (!query) return params;
  for (const segment of query.split('&')) {
    if (!segment) continue;
    const eqIndex = segment.indexOf('=');
    const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
    const rawValue = eqIndex >= 0 ? segment.slice(eqIndex + 1) : '';
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return null;
    }
    const existing = params.get(key);
    if (existing) existing.push(value);
    else params.set(key, [value]);
  }
  return params;
}

export function isDiscourseAuthRedirectUrl(rawUrl: string) {
  return matchDiscourseRedirectQuery(rawUrl) !== null;
}

function normalizeEncryptedBase64Param(raw: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/[\r\n\t]+/g, '').replace(/ /g, '+');
  if (!normalized || normalized.length > MAX_ENCRYPTED_PARAM_LENGTH || !ENCRYPTED_BASE64_PATTERN.test(normalized)) {
    return null;
  }
  return normalized;
}

function readUniqueNormalizedEncryptedParam(values: string[] | undefined): string | null | undefined {
  if (!values || values.length === 0) return undefined;
  let resolved: string | null = null;
  for (const raw of values) {
    const normalized = normalizeEncryptedBase64Param(raw);
    if (!normalized) return null;
    if (resolved !== null && resolved !== normalized) return null;
    resolved = normalized;
  }
  return resolved;
}

export function parseDiscourseAuthRedirectUrl(rawUrl: string): ParsedDiscourseAuthRedirect | null {
  const query = matchDiscourseRedirectQuery(rawUrl);
  if (query === null) return null;
  const params = parseDiscourseRedirectQueryParams(query);
  if (!params) return null;

  const payloadB64 = readUniqueNormalizedEncryptedParam(params.get('payload'));
  if (!payloadB64) return null;

  const normalizedOneTimePassword = readUniqueNormalizedEncryptedParam(params.get('oneTimePassword'));
  const normalizedOtp = readUniqueNormalizedEncryptedParam(params.get('otp'));

  if (normalizedOneTimePassword === null || normalizedOtp === null) return null;
  if (normalizedOneTimePassword && normalizedOtp && normalizedOneTimePassword !== normalizedOtp) {
    return null;
  }

  const otpB64 = normalizedOneTimePassword ?? normalizedOtp;
  if (!otpB64) return null;

  return { payloadB64, otpB64 };
}

function validateDecryptedCallback(
  decrypted: UserApiKeyCryptoDecryptedCallback,
  expectedNonce: string
): { otp: string; apiKey: string } | null {
  if (typeof decrypted.otp !== 'string' || !HEX_OTP_PATTERN.test(decrypted.otp)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decrypted.payloadJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as { key?: unknown; nonce?: unknown };
  if (typeof record.nonce !== 'string' || record.nonce !== expectedNonce) {
    return null;
  }
  if (typeof record.key !== 'string' || !record.key || !/^\S+$/.test(record.key)) {
    return null;
  }
  return {
    otp: decrypted.otp,
    apiKey: record.key
  };
}

export async function startLinuxDoBrowserOtpAuth({
  initialBaseline,
  attemptId,
  clientId = LINUXDO_USER_API_CLIENT_ID,
  applicationName = LINUXDO_USER_API_APPLICATION_NAME,
  baseUrl = LINUXDO_URL,
  padding,
  now = Date.now,
  crypto = getDefaultUserApiKeyCryptoAdapter(),
  generateRandomHex = nativeSecureRandomHex,
  isCurrent
}: {
  initialBaseline: InitialAuthBaseline;
  attemptId?: string;
  clientId?: string;
  applicationName?: string;
  baseUrl?: string;
  padding?: 'pkcs1' | 'oaep';
  now?: () => number;
  crypto?: UserApiKeyCryptoAdapter;
  generateRandomHex?: (byteCount: number) => Promise<string>;
  isCurrent?: () => boolean;
}): Promise<StartedLinuxDoBrowserOtpAuth> {
  await crypto.cleanupExpiredKeyAliases?.(PENDING_LINUXDO_OTP_AUTH_TTL_MS).catch(() => undefined);

  const resolvedAttemptId = attemptId?.trim() || (await generateRandomHex(16));
  const keyAlias = buildLinuxDoOtpKeyAlias(resolvedAttemptId);
  const nonce = await generateRandomHex(16);
  const publicKeyPem = await crypto.generateKeyPair(keyAlias);

  const authUrl = buildLinuxDoUserApiAuthUrl({
    publicKeyPem,
    nonce,
    clientId,
    applicationName,
    authRedirect: DISCOURSE_AUTH_REDIRECT_URL,
    scopes: LINUXDO_USER_API_SCOPES,
    padding,
    baseUrl
  });

  const pending: PendingLinuxDoOtpAuth = {
    version: 1,
    attemptId: resolvedAttemptId,
    keyAlias,
    nonce,
    clientId,
    createdAt: now(),
    initialBaseline
  };

  try {
    const saved = await savePendingLinuxDoOtpAuth(pending, isCurrent);
    return {
      attemptId: saved.attemptId,
      keyAlias: saved.keyAlias,
      nonce: saved.nonce,
      clientId: saved.clientId,
      authUrl,
      pending: saved
    };
  } catch (error) {
    await crypto.deleteKeyAlias(keyAlias).catch(() => undefined);
    throw error;
  }
}

export async function claimDiscourseAuthRedirectCallback(
  rawUrl: string,
  {
    now = Date.now,
    crypto = getDefaultUserApiKeyCryptoAdapter()
  }: {
    now?: () => number;
    crypto?: UserApiKeyCryptoAdapter;
  } = {}
): Promise<ClaimLinuxDoOtpCallbackResult> {
  const parsed = parseDiscourseAuthRedirectUrl(rawUrl);
  if (!parsed) {
    return { status: 'ignored', reason: 'invalid-url' };
  }

  // Step 1: Serial read of the pending snapshot inside accountSessionStore's queue.
  const snapshot = await loadPendingLinuxDoOtpAuth(now());
  if (!snapshot) {
    return { status: 'ignored', reason: 'no-pending' };
  }

  // Step 2: Outside the serial queue, perform read-only RSA decryption + full validation.
  let decrypted: UserApiKeyCryptoDecryptedCallback;
  try {
    decrypted = await crypto.decryptCallback(snapshot.keyAlias, parsed.payloadB64, parsed.otpB64);
  } catch {
    return { status: 'ignored', reason: 'decrypt-failed' };
  }

  const validated = validateDecryptedCallback(decrypted, snapshot.nonce);
  if (!validated) {
    return { status: 'ignored', reason: 'invalid-payload' };
  }

  // Step 3: Inside the serial queue, atomically claim the matching unexpired attemptId.
  const claimTime = now();
  const claimed = await claimPendingLinuxDoOtpAuth(snapshot.attemptId, claimTime);
  if (!claimed) {
    return {
      status: 'ignored',
      reason: isPendingLinuxDoOtpAuthExpired(snapshot, claimTime) ? 'expired' : 'claim-lost'
    };
  }

  // Step 4: ONLY the CAS winner deletes its own key alias and hands off in-memory secrets.
  await crypto.deleteKeyAlias(snapshot.keyAlias).catch(() => undefined);

  return {
    status: 'claimed',
    attemptId: snapshot.attemptId,
    otp: validated.otp,
    apiKey: validated.apiKey,
    claimedAt: claimTime,
    initialBaseline: snapshot.initialBaseline
  };
}

export async function cancelLinuxDoBrowserOtpAuth(
  attemptId: string,
  {
    keyAlias,
    crypto = getDefaultUserApiKeyCryptoAdapter()
  }: {
    keyAlias?: string;
    crypto?: UserApiKeyCryptoAdapter;
  } = {}
) {
  const cleanAttemptId = typeof attemptId === 'string' ? attemptId.trim() : '';
  if (!cleanAttemptId) return false;
  const targetKeyAlias = keyAlias?.trim() || buildLinuxDoOtpKeyAlias(cleanAttemptId);
  const cleared = await clearPendingLinuxDoOtpAuthIfMatch(cleanAttemptId);
  await crypto.deleteKeyAlias(targetKeyAlias).catch(() => undefined);
  return cleared;
}

export async function revokeDiscourseUserApiKey(
  apiKey: string | null | undefined,
  fetchFn?: Fetcher | typeof fetch,
  options?: {
    baseUrl?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }
): Promise<RevokeStatus> {
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmedKey) {
    return 'skipped';
  }
  const transport = fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!transport) {
    return 'skipped';
  }

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REVOKE_TIMEOUT_MS;
  const parentSignal = options?.signal;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) return 'failed';
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const endpoint = new URL('/user-api-key/revoke', options?.baseUrl ?? LINUXDO_URL).toString();
    const response = await transport(endpoint, {
      method: 'POST',
      credentials: 'omit',
      headers: {
        Accept: 'application/json',
        'User-Api-Key': trimmedKey
      },
      signal: controller.signal
    });
    return response.ok ? 'revoked' : 'failed';
  } catch {
    return 'failed';
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}
