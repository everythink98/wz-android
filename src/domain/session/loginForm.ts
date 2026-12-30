import type { CredentialSite } from './sessionContracts';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import { YAOHUO_LOGIN_FORM } from './yaohuoLogin';

export type LoginFormMessage = {
  type: 'login-form-probe' | 'login-form-fill';
  site: CredentialSite;
  attempt: number;
  ok: boolean;
  url: string;
  reason?: LoginFormFailureReason;
};

export type LoginFormConfig = {
  site: CredentialSite;
  loginUrl: string;
  accountSelector: string;
  passwordSelector: string;
  formName?: string;
  formMethod?: string;
  acceptQueryless?: boolean;
  waitForMountMs?: number;
};

const LOGIN_FORM_FAILURE_REASONS = [
  'untrusted-page',
  'missing-fields',
  'invalid-form',
  'native-setter-unavailable',
  'fill-failed'
] as const;
type LoginFormFailureReason = (typeof LOGIN_FORM_FAILURE_REASONS)[number];

export const LOGIN_FORM_CONFIGS = {
  nodeseek: {
    site: 'nodeseek',
    loginUrl: `${sourceCatalog.nodeseek.baseUrl}/signIn.html`,
    accountSelector: '#stacked-email',
    passwordSelector: '#stacked-password',
    waitForMountMs: 5000
  },
  linuxdo: {
    site: 'linuxdo',
    loginUrl: `${sourceCatalog.linuxdo.baseUrl}/login`,
    accountSelector: '#login-account-name',
    passwordSelector: '#login-account-password'
  },
  yaohuo: {
    site: 'yaohuo',
    ...YAOHUO_LOGIN_FORM
  }
} as const satisfies Record<CredentialSite, LoginFormConfig>;

export function allowedLoginFormSearches(config: LoginFormConfig, expected: URL) {
  return config.acceptQueryless ? [expected.search, ''] : [expected.search];
}

export function matchesLoginFormUrl(config: LoginFormConfig, url: string) {
  try {
    const expected = new URL(config.loginUrl);
    const actual = new URL(url);
    return (
      !actual.username &&
      !actual.password &&
      actual.origin === expected.origin &&
      actual.pathname === expected.pathname &&
      allowedLoginFormSearches(config, expected).includes(actual.search)
    );
  } catch {
    return false;
  }
}

export function isTrustedLoginFormMessageSource(message: LoginFormMessage, nativeUrl: string) {
  const config = LOGIN_FORM_CONFIGS[message.site];
  if (!matchesLoginFormUrl(config, message.url)) {
    return false;
  }
  if (matchesLoginFormUrl(config, nativeUrl)) {
    return true;
  }
  try {
    // Android WebMessageListener reports only sourceOrigin, not the full page URL.
    const expected = new URL(config.loginUrl);
    const actual = new URL(nativeUrl);
    return (
      !actual.username &&
      !actual.password &&
      actual.origin === expected.origin &&
      actual.pathname === '/' &&
      !actual.search &&
      !actual.hash
    );
  } catch {
    return false;
  }
}

export function parseLoginFormMessage(data: unknown): LoginFormMessage | null {
  try {
    const value = typeof data === 'string' ? JSON.parse(data) : data;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const message = value as Record<string, unknown>;
    if (
      (message.type !== 'login-form-probe' && message.type !== 'login-form-fill') ||
      (message.site !== 'nodeseek' && message.site !== 'linuxdo' && message.site !== 'yaohuo') ||
      !Number.isSafeInteger(message.attempt) ||
      Number(message.attempt) <= 0 ||
      typeof message.ok !== 'boolean' ||
      typeof message.url !== 'string'
    ) {
      return null;
    }
    if (message.ok) {
      if (message.reason !== undefined || !matchesLoginFormUrl(LOGIN_FORM_CONFIGS[message.site], message.url)) {
        return null;
      }
    } else if (
      typeof message.reason !== 'string' ||
      !LOGIN_FORM_FAILURE_REASONS.includes(message.reason as LoginFormFailureReason)
    ) {
      return null;
    }
    return {
      type: message.type,
      site: message.site,
      attempt: Number(message.attempt),
      ok: message.ok,
      url: message.url,
      ...(message.reason ? { reason: message.reason as LoginFormFailureReason } : {})
    };
  } catch {
    return null;
  }
}
