import { safeInjectedJson } from '@/domain/network/scriptEncoding';
import type { CredentialSite } from '@/domain/session/sessionContracts';
import {
  allowedLoginFormSearches,
  LOGIN_FORM_CONFIGS,
  matchesLoginFormUrl,
  type LoginFormConfig
} from '@/domain/session/loginForm';

type LoginCredentials = {
  account: string;
  password: string;
};

export type LoginFormAdapter = {
  site: CredentialSite;
  loginUrl: string;
  matchesUrl: (url: string) => boolean;
  probeScript: (attempt: number) => string;
  fillScript: (credentials: LoginCredentials, attempt: number) => string;
};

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
    matchesUrl: (url) => matchesLoginFormUrl(config, url),
    probeScript: (attempt) => createLoginFormScript(config, attempt),
    fillScript: (credentials, attempt) => createLoginFormScript(config, attempt, credentials)
  };
}

export const LOGIN_FORM_ADAPTERS: Record<CredentialSite, LoginFormAdapter> = {
  nodeseek: createAdapter(LOGIN_FORM_CONFIGS.nodeseek),
  linuxdo: createAdapter(LOGIN_FORM_CONFIGS.linuxdo),
  yaohuo: createAdapter(LOGIN_FORM_CONFIGS.yaohuo)
};
