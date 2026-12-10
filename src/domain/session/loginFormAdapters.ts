import type { CredentialSite } from './sessionContracts';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';

type LoginCredentials = {
  account: string;
  password: string;
};

export type LoginFormMessage = {
  type: 'login-form-probe' | 'login-form-fill';
  site: CredentialSite;
  attempt: number;
  ok: boolean;
  url: string;
  reason?: LoginFormFailureReason;
};

type LoginFormFailureReason =
  'untrusted-page' | 'missing-fields' | 'invalid-form' | 'native-setter-unavailable' | 'fill-failed';

export type LoginFormAdapter = {
  site: CredentialSite;
  loginUrl: string;
  matchesUrl: (url: string) => boolean;
  probeScript: (attempt: number) => string;
  fillScript: (credentials: LoginCredentials, attempt: number) => string;
};

type LoginFormConfig = {
  site: CredentialSite;
  loginUrl: string;
  accountSelector: string;
  passwordSelector: string;
  formName?: string;
  formMethod?: string;
  acceptQueryless?: boolean;
  waitForMountMs?: number;
};

const LOGIN_FORM_FAILURE_REASONS = new Set<LoginFormFailureReason>([
  'untrusted-page',
  'missing-fields',
  'invalid-form',
  'native-setter-unavailable',
  'fill-failed'
]);

const LOGIN_FORM_CONFIGS = {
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
    loginUrl: `${sourceCatalog.yaohuo.baseUrl}/waplogin.aspx?siteid=1000`,
    accountSelector: '#logname[name="logname"]',
    passwordSelector: '#password[name="logpass"]',
    formName: 'login',
    formMethod: 'post',
    acceptQueryless: true
  }
} as const satisfies Record<CredentialSite, LoginFormConfig>;

function allowedLoginFormSearches(config: LoginFormConfig, expected: URL) {
  return config.acceptQueryless ? [expected.search, ''] : [expected.search];
}

function matchesConfigUrl(config: LoginFormConfig, url: string) {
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

function safeInjectedJson(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function createLoginFormScript(config: LoginFormConfig, attempt: number, credentials?: LoginCredentials) {
  const expectedUrl = new URL(config.loginUrl);
  const mode = credentials ? 'fill' : 'probe';
  const waitForMountMs = !credentials && config.waitForMountMs ? config.waitForMountMs : 0;
  const credentialsDeclaration = credentials ? `const credentials = ${safeInjectedJson(credentials)};` : '';
  return `
(() => {
  const site = ${safeInjectedJson(config.site)};
  const attempt = ${safeInjectedJson(attempt)};
  const type = ${safeInjectedJson(`login-form-${mode}`)};
  const probeMarker = Symbol.for("wz.reader.loginFormProbe");
  const formMarker = Symbol.for("wz.reader.loginForm");
  const post = (ok, reason) => window.ReactNativeWebView.postMessage(JSON.stringify({
    type,
    site,
    attempt,
    ok,
    url: String(location.href || ""),
    ...(reason ? { reason } : {})
  }));
  const isTrustedPage = () => {
    const pageUrl = new URL(String(location.href || ""));
    return !pageUrl.username
      && !pageUrl.password
      && pageUrl.origin === ${safeInjectedJson(expectedUrl.origin)}
      && pageUrl.pathname === ${safeInjectedJson(expectedUrl.pathname)}
      && ${safeInjectedJson(allowedLoginFormSearches(config, expectedUrl))}.includes(pageUrl.search);
  };
  const evaluate = () => {
    if (!isTrustedPage()) {
      return { done: true, ok: false, reason: "untrusted-page" };
    }
    const account = document.querySelector(${safeInjectedJson(config.accountSelector)});
    const password = document.querySelector(${safeInjectedJson(config.passwordSelector)});
    if (!(account instanceof HTMLInputElement) || !(password instanceof HTMLInputElement)) {
      return { done: false, ok: false, reason: "missing-fields" };
    }
    const form = account.form;
    const validForm = Boolean(form)
      && form === password.form
      && password.type.toLowerCase() === "password"
      ${config.formName ? `&& form.getAttribute("name") === ${safeInjectedJson(config.formName)}` : ''}
      ${config.formMethod ? `&& String(form.getAttribute("method") || "").toLowerCase() === ${safeInjectedJson(config.formMethod)}` : ''};
    if (!validForm) {
      return { done: true, ok: false, reason: "invalid-form" };
    }
    ${
      !credentials
        ? 'document[formMarker] = { attempt, account, password };'
        : `const verifiedForm = document[formMarker];
    if (verifiedForm?.attempt !== attempt || verifiedForm.account !== account || verifiedForm.password !== password) {
      return { done: true, ok: false, reason: "invalid-form" };
    }
    delete document[formMarker];`
    }
    ${credentialsDeclaration}
    ${
      credentials
        ? `const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!valueSetter) {
      return { done: true, ok: false, reason: "native-setter-unavailable" };
    }
    valueSetter.call(account, credentials.account);
    account.dispatchEvent(new Event("input", { bubbles: true }));
    account.dispatchEvent(new Event("change", { bubbles: true }));
    valueSetter.call(password, credentials.password);
    password.dispatchEvent(new Event("input", { bubbles: true }));
    password.dispatchEvent(new Event("change", { bubbles: true }));`
        : ''
    }
    return { done: true, ok: true };
  };
  try {
    ${
      !credentials
        ? `const previousCancel = document[probeMarker];
    delete document[probeMarker];
    if (typeof previousCancel === "function") previousCancel();`
        : ''
    }
    const initial = evaluate();
    if (initial.done || ${waitForMountMs} <= 0) {
      post(initial.ok, initial.reason);
      return;
    }
    let settled = false;
    let observer = null;
    let timer = null;
    const stop = () => {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof window.removeEventListener === "function") {
        window.removeEventListener("pagehide", cancel);
      }
      if (document[probeMarker] === cancel) {
        delete document[probeMarker];
      }
    };
    const cancel = () => {
      settled = true;
      stop();
    };
    const finish = (ok, reason) => {
      if (settled) return;
      settled = true;
      stop();
      post(ok, reason);
    };
    const recheck = () => {
      if (settled) return;
      try {
        const next = evaluate();
        if (next.done) finish(next.ok, next.reason);
      } catch {
        finish(false, "fill-failed");
      }
    };
    document[probeMarker] = cancel;
    if (typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", cancel, { once: true });
    }
    if (typeof MutationObserver === "function" && (document.documentElement || document.body)) {
      observer = new MutationObserver(recheck);
      observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
    }
    timer = setTimeout(() => {
      if (settled) return;
      try {
        const finalResult = evaluate();
        finish(finalResult.ok, finalResult.reason);
      } catch {
        finish(false, "fill-failed");
      }
    }, ${waitForMountMs});
  } catch {
    post(false, "fill-failed");
  }
})();
true;
`;
}

function createAdapter(config: LoginFormConfig): LoginFormAdapter {
  return {
    site: config.site,
    loginUrl: config.loginUrl,
    matchesUrl: (url) => matchesConfigUrl(config, url),
    probeScript: (attempt) => createLoginFormScript(config, attempt),
    fillScript: (credentials, attempt) => createLoginFormScript(config, attempt, credentials)
  };
}

export const LOGIN_FORM_ADAPTERS: Record<CredentialSite, LoginFormAdapter> = {
  nodeseek: createAdapter(LOGIN_FORM_CONFIGS.nodeseek),
  linuxdo: createAdapter(LOGIN_FORM_CONFIGS.linuxdo),
  yaohuo: createAdapter(LOGIN_FORM_CONFIGS.yaohuo)
};

export function isTrustedLoginFormMessageSource(message: LoginFormMessage, nativeUrl: string) {
  const adapter = LOGIN_FORM_ADAPTERS[message.site];
  if (!adapter.matchesUrl(message.url)) {
    return false;
  }
  if (adapter.matchesUrl(nativeUrl)) {
    return true;
  }
  try {
    // Android WebMessageListener reports only sourceOrigin, not the full page URL.
    const expected = new URL(adapter.loginUrl);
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
      if (message.reason !== undefined || !LOGIN_FORM_ADAPTERS[message.site].matchesUrl(message.url)) {
        return null;
      }
    } else if (
      typeof message.reason !== 'string' ||
      !LOGIN_FORM_FAILURE_REASONS.has(message.reason as LoginFormFailureReason)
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
