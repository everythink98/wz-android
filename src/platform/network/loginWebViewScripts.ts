import { safeInjectedJson } from '@/domain/network/scriptEncoding';
import { NODESEEK_BROWSER_GUEST_CONTROLS } from './nodeSeekGuestControls';
import { LINUXDO_URL, NODEIMAGE_AUTH_URL, NODEIMAGE_URL } from '@/domain/forum/sourceUrls';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';

function throttledReportScheduleJs(inactiveGuard: string, activeObserverCheck: string) {
  return `  const THROTTLE_MS = 120;
  let throttleTimer = null;
  let lastReportAt = 0;
  const cancelScheduled = () => {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };
  const scheduleReport = () => {
    if (${inactiveGuard}) return;
    const elapsed = Date.now() - lastReportAt;
    if (elapsed >= THROTTLE_MS) {
      report();
      return;
    }
    if (throttleTimer === null) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (${activeObserverCheck}) report();
      }, THROTTLE_MS - elapsed);
    }
  };`;
}

export const NODESEEK_LOGIN_PROBE_SCRIPT = `
(() => {
  if (window.top !== window || !window.ReactNativeWebView || !document.documentElement) return;
  const type = 'nodeseek-login';
  const documentKey = String(location.href || "") + ":" + String(performance.timeOrigin || 0);
  const current = window.__WZ_ACCOUNT_PAGE_OBSERVER__;
  if (current && current.documentKey === documentKey && current.type === type) {
    current.report();
    return;
  }
  if (current) {
    if (typeof current.disconnect === 'function') current.disconnect();
    else current.observer.disconnect();
  }
  let previousState = '';
  let disconnected = false;
  ${NODESEEK_BROWSER_GUEST_CONTROLS}
  const report = () => {
    if (disconnected) return;
    cancelScheduled();
    lastReportAt = Date.now();
    if (String(location.href || "") + ":" + String(performance.timeOrigin || 0) !== documentKey) return;
    const configUser = window.__config__ && typeof window.__config__ === 'object'
      && window.__config__.user && typeof window.__config__.user === 'object'
      ? window.__config__.user : null;
    const configId = Number(configUser && (configUser.member_id || configUser.uid || configUser.id || configUser.userId || configUser.user_id));
    const configName = String(configUser && (configUser.member_name || configUser.username || configUser.name || configUser.displayName) || '').trim();
    const hasConfigUser = Number.isInteger(configId) && configId > 0 && Boolean(configName);
    const usernameLink = document.querySelector('a.Username[href*="/space/"], .Username a[href*="/space/"]');
    const hasAccountMarker = /\\/space\\/\\d+/i.test(String(usernameLink?.getAttribute('href') || ''))
      || Boolean(document.querySelector('a[href*="/api/account/signOut"]'));
    const pageStatus = hasConfigUser ? 'logged-in' : hasVisibleNodeSeekGuestControls() ? 'logged-out' : hasAccountMarker ? 'logged-in' : 'unknown';
    const hasChallengeMarker = Boolean(document.querySelector('#challenge-form, #cf-challenge-running, .cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]'));
    const status = hasChallengeMarker ? 'unknown' : pageStatus;
    const state = status + ':' + hasChallengeMarker;
    if (state === previousState) return;
    previousState = state;
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type,
      documentKey,
      status,
      hasChallengeMarker,
      userAgent: navigator.userAgent || ''
    }));
  };
${throttledReportScheduleJs('disconnected', '!disconnected && window.__WZ_ACCOUNT_PAGE_OBSERVER__?.observer === observer')}
  const observer = new MutationObserver(scheduleReport);
  const disconnect = () => {
    disconnected = true;
    cancelScheduled();
    observer.disconnect();
  };
  window.__WZ_ACCOUNT_PAGE_OBSERVER__ = { documentKey, type, observer, report, disconnect };
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'id', 'src', 'href', 'name', 'method', 'hidden', 'inert', 'aria-hidden', 'style'] });
  report();
})();
true;
`;

export const LINUXDO_SESSION_INIT_OBSERVER_SCRIPT = String.raw`
(() => {
  if (window.top !== window || location.origin !== 'https://linux.do') return;
  if (window.__WZ_LINUXDO_SESSION_INIT_OBSERVER__) return;
  window.__WZ_LINUXDO_SESSION_INIT_OBSERVER__ = true;
  window.__WZ_LINUXDO_SESSION_INITIALIZED__ = false;
  let latestAttempt = 0;
  const setInitialized = (value) => {
    if (window.__WZ_LINUXDO_SESSION_INITIALIZED__ === value) return;
    window.__WZ_LINUXDO_SESSION_INITIALIZED__ = value;
    window.dispatchEvent(new Event('wz-linuxdo-session-initialization'));
  };
  const begin = () => {
    const attempt = ++latestAttempt;
    setInitialized(false);
    return attempt;
  };
  const complete = (attempt, status) => {
    if (attempt === latestAttempt && status >= 200 && status < 300) setInitialized(true);
  };
  const isSameOriginPost = (method, target) => {
    try {
      return typeof method === 'string' && method.toUpperCase() === 'POST'
        && (typeof target === 'string' || target instanceof URL)
        && new URL(target, location.href).origin === location.origin;
    } catch { return false; }
  };
  const hasVisitorId = (body) => {
    try {
      return typeof body === 'string'
        ? /(?:^|&)visitor_id=/.test(body)
        : body instanceof URLSearchParams && body.has('visitor_id');
    } catch { return false; }
  };
  const requests = new WeakMap();
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, target) {
    const result = originalOpen.apply(this, arguments);
    requests.set(this, isSameOriginPost(method, target));
    return result;
  };
  XMLHttpRequest.prototype.send = function(body) {
    if (!requests.get(this) || !hasVisitorId(body)) return originalSend.apply(this, arguments);
    const attempt = begin();
    const onComplete = () => complete(attempt, this.status);
    this.addEventListener('loadend', onComplete, { once: true });
    try {
      return originalSend.apply(this, arguments);
    } catch (error) {
      this.removeEventListener('loadend', onComplete);
      throw error;
    }
  };
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function(input, init) {
      let observed = false;
      try { observed = Boolean(init && isSameOriginPost(init.method, input) && hasVisitorId(init.body)); }
      catch { /* Observation must not change the transport's own error handling. */ }
      const attempt = observed ? begin() : 0;
      const result = originalFetch.apply(this, arguments);
      if (observed) result.then((response) => complete(attempt, response.status), () => {});
      return result;
    };
  }
})();
true;
`;

function linuxDoWebViewProbeScript(dohVerification: boolean) {
  return `
(() => {
  if (window.top !== window || !window.ReactNativeWebView || !document.documentElement) return;
  const origin = String(location.origin || "");
  const isForumOrigin = origin === 'https://linux.do';
  const isChallengeOrigin = origin === 'https://cdk.linux.do';
  if (!isForumOrigin && !isChallengeOrigin) return;
  const probeId = Number(window.__WZ_LINUXDO_LOGIN_PROBE_ID__);
  delete window.__WZ_LINUXDO_LOGIN_PROBE_ID__;
  window.__WZ_LINUXDO_PAGE_OBSERVER_CANCEL__?.();
  window.__WZ_LINUXDO_PAGE_OBSERVER__?.disconnect();
  if (window.__WZ_LINUXDO_SESSION_INIT_LISTENER__) {
    window.removeEventListener('wz-linuxdo-session-initialization', window.__WZ_LINUXDO_SESSION_INIT_LISTENER__);
    window.removeEventListener('popstate', window.__WZ_LINUXDO_SESSION_INIT_LISTENER__);
    window.removeEventListener('hashchange', window.__WZ_LINUXDO_SESSION_INIT_LISTENER__);
  }
  let previousState = '';
  let stopped = false;
  const report = () => {
    if (stopped) return;
    cancelScheduled();
    lastReportAt = Date.now();
    const user = document.querySelector('.d-header .current-user, header .current-user, #current-user');
    const login = document.querySelector('.d-header .login-button, header .login-button, button.login-button');
    const status = user ? "logged-in" : login ? "logged-out" : "unknown";
    // A background check can leave its config on a rendered forum or CDK login page.
    // A challenge type, interstitial form or visible widget still takes precedence.
    const config = window._cf_chl_opt;
    const rendered = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      const visibility = getComputedStyle(node).visibility;
      if (rect.width <= 0 || rect.height <= 0 || visibility === 'hidden' || visibility === 'collapse') return false;
      for (let element = node; element; element = element.parentElement) {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
      }
      return true;
    };
    const branded = (node) => rendered(node) && /linux\\s*do/i.test(node.textContent || '');
    const backgroundCheck = ${dohVerification} && config && config.cType == null && (
      (isForumOrigin && rendered(user || login) && rendered(document.querySelector('#main-outlet .topic-list-item a.title'))) ||
      (isChallengeOrigin && location.pathname === '/login' && branded(document.querySelector('h1')) &&
        Array.from(document.querySelectorAll('button')).some(branded))
    );
    // Embedded Turnstile widgets can remain mounted after validation.
    const hasInterstitial = Boolean(config && typeof config === 'object' && !backgroundCheck)
      || Boolean(document.querySelector('#challenge-form, #cf-challenge-running, #challenge-stage'));
    const hasChallengeMarker = hasInterstitial ||
      Array.from(document.querySelectorAll('.cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]')).some(rendered);
    const hasSessionInitialization = isForumOrigin && window.__WZ_LINUXDO_SESSION_INITIALIZED__ === true;
    const href = String(location.href || "");
    const state = href + ':' + status + ':' + hasChallengeMarker + ':' + hasInterstitial + ':' + hasSessionInitialization;
    if (state === previousState) return;
    previousState = state;
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: "linuxdo-webview",
      probeId: Number.isInteger(probeId) && probeId > 0 ? probeId : undefined,
      documentKey: href + ":" + String(performance.timeOrigin || 0),
      status,
      hasChallengeMarker,
      hasInterstitial,
      hasSessionInitialization,
      loggedIn: status === "logged-in" ? true : status === "logged-out" ? false : undefined,
      userAgent: navigator.userAgent || ""
    }));
  };
${throttledReportScheduleJs('stopped || window.__WZ_LINUXDO_PAGE_OBSERVER__ !== observer', '!stopped && window.__WZ_LINUXDO_PAGE_OBSERVER__ === observer')}
  const observer = new MutationObserver(scheduleReport);
  window.__WZ_LINUXDO_PAGE_OBSERVER__ = observer;
  window.__WZ_LINUXDO_PAGE_OBSERVER_CANCEL__ = () => {
    stopped = true;
    cancelScheduled();
  };
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'id', 'src', 'style', 'hidden', 'width', 'height'] });
  if (isForumOrigin) {
    window.__WZ_LINUXDO_SESSION_INIT_LISTENER__ = report;
    window.__WZ_LINUXDO_REPORT_ROUTE__ = report;
    if (!window.__WZ_LINUXDO_HISTORY_PATCHED__ && window.history) {
      window.__WZ_LINUXDO_HISTORY_PATCHED__ = true;
      for (const method of ['pushState', 'replaceState']) {
        const original = window.history[method];
        if (typeof original !== 'function') continue;
        try {
          window.history[method] = function() {
            const result = original.apply(this, arguments);
            try { window.__WZ_LINUXDO_REPORT_ROUTE__?.(); } catch {}
            return result;
          };
        } catch {}
      }
    }
    window.addEventListener('wz-linuxdo-session-initialization', report);
    window.addEventListener('popstate', report);
    window.addEventListener('hashchange', report);
  }
  report();
})();
true;
`;
}

export const LINUXDO_WEBVIEW_PROBE_SCRIPT = linuxDoWebViewProbeScript(false);
export const LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT = linuxDoWebViewProbeScript(true);

export function parseTrustedLinuxDoPathname(url?: string) {
  if (typeof url !== 'string' || !/^https:\/\/linux\.do(?:\/|$|\?|#)/.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== LINUXDO_URL || parsed.username || parsed.password || parsed.port) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

function parseLinuxDoDocumentKey(documentKey: unknown, nativeUrl: string) {
  if (typeof documentKey !== 'string' || documentKey.length > 2048) return null;
  const clockSeparator = documentKey.lastIndexOf(':');
  if (clockSeparator <= 0) return null;
  const documentUrl = documentKey.slice(0, clockSeparator);
  const documentClock = documentKey.slice(clockSeparator + 1);
  if (!/^https:\/\/linux\.do\//.test(documentUrl)) return null;
  // Android's WebMessageListener reports the sender origin; the legacy bridge reports its full URL.
  if (nativeUrl !== LINUXDO_URL && nativeUrl !== `${LINUXDO_URL}/` && nativeUrl !== documentUrl) return null;
  if (!/^\d+(?:\.\d+)?$/.test(documentClock)) return null;
  const clockNum = Number(documentClock);
  if (!Number.isFinite(clockNum) || !(clockNum > 0)) return null;
  const pathname = parseTrustedLinuxDoPathname(documentUrl);
  if (!pathname) return null;
  return {
    documentKey,
    documentUrl,
    documentClock: clockNum,
    documentInstance: `${LINUXDO_URL}:${documentClock}`,
    pathname
  };
}

export function parseLinuxDoWebViewMessage(data: Record<string, unknown>, nativeUrl: string) {
  if (data?.type !== 'linuxdo-webview') return null;
  const pageStatus = data.status === 'logged-in' || data.status === 'logged-out' ? data.status : 'unknown';
  return {
    probeId: data.probeId,
    userAgent: typeof data.userAgent === 'string' ? sanitizeWebViewUserAgent(data.userAgent) : undefined,
    document: parseLinuxDoDocumentKey(data.documentKey, nativeUrl),
    state: {
      pageStatus,
      hasInterstitial: data.hasInterstitial === true,
      hasChallengeMarker: typeof data.hasChallengeMarker === 'boolean' ? data.hasChallengeMarker : undefined,
      hasSessionInitialization: data.hasSessionInitialization === true
    }
  } as const;
}

const NODEIMAGE_API_BASE_URL = 'https://api.nodeimage.com';
const NODEIMAGE_AUTH_NONCE_PATTERN = /^[0-9a-f]{32}$/;

export type NodeImageAuthPayload = {
  data: unknown;
  wtf: unknown;
  sign: unknown;
};

function nodeImageDocumentGuardScript(expectedUrl: string) {
  return `
  if (window.top !== window) {
    return;
  }
  let pageUrl;
  try {
    pageUrl = new URL(String(location.href || ""));
  } catch {
    return;
  }
  if (
    pageUrl.protocol !== "https:"
    || pageUrl.username
    || pageUrl.password
    || pageUrl.port
    || pageUrl.href !== ${safeInjectedJson(expectedUrl)}
  ) {
    return;
  }
  const post = (payload) => {
    const documentUrl = String(location.href || "");
    if (documentUrl !== pageUrl.href) {
      return;
    }
    window.ReactNativeWebView.postMessage(JSON.stringify({
      ...payload,
      documentUrl,
      nonce
    }));
  };
`;
}

const nodeImageKeyReaderScript = `
  const isProviderPayloadOk = (data) =>
    Boolean(data && typeof data === "object" && data.success !== false && !data.error &&
      data.data?.success !== false && !data.data?.error);
  const parseNodeSeekId = (owner) => {
    const id = typeof owner === "string" || Number.isSafeInteger(owner) ? String(owner).trim() : "";
    return /^[1-9][0-9]*$/.test(id) ? id : "";
  };
  const fetchNodeImageGet = (path) =>
    fetch("${NODEIMAGE_API_BASE_URL}" + path, {
      credentials: "include", redirect: "error",
      headers: { Accept: "application/json" }
    });
  const readProviderKey = (data) => {
    if (!isProviderPayloadOk(data)) return null;
    for (const entry of [data, data.data]) {
      const key = [entry?.api_key, entry?.apiKey].find(value => typeof value === "string" && value.trim());
      if (!key) continue;
      const nodeSeekUserId = parseNodeSeekId(entry.nodeseek_id);
      return nodeSeekUserId ? { apiKey: key.trim(), nodeSeekUserId } : { apiKey: key.trim() };
    }
    return null;
  };`;

const nodeImageVerifiedStatusBracketScript = `
  const readProviderStatus = (data) => {
    if (!isProviderPayloadOk(data)) return null;
    for (const entry of [data, data.data]) {
      if (!entry || typeof entry !== "object" || entry.isAuthenticated !== true) continue;
      const nodeSeekUserId = parseNodeSeekId(entry.nodeseek_id);
      const rawUserId = entry.userId;
      const providerUserId =
        typeof rawUserId === "number"
          ? (Number.isSafeInteger(rawUserId) && rawUserId > 0 ? String(rawUserId) : "")
          : typeof rawUserId === "string"
            ? rawUserId.trim()
            : "";
      const username = typeof entry.username === "string" ? entry.username.trim() : "";
      if (!nodeSeekUserId && (!username || !providerUserId)) continue;
      return { nodeSeekUserId, providerUserId, nodeSeekUsername: username };
    }
    return null;
  };
  const sameProviderStatus = (before, after) =>
    Boolean(before && after)
    && before.nodeSeekUserId === after.nodeSeekUserId
    && before.providerUserId === after.providerUserId
    && (Boolean(before.nodeSeekUserId) || (Boolean(before.providerUserId) && Boolean(before.nodeSeekUsername)))
    && before.nodeSeekUsername.toLowerCase() === after.nodeSeekUsername.toLowerCase();
  const fetchProviderStatus = async () => {
    if (String(location.href || "") !== pageUrl.href) return null;
    const statusResponse = await fetchNodeImageGet("/api/user/status");
    return statusResponse?.ok ? readProviderStatus(await statusResponse.json().catch(() => null)) : null;
  };
  const resolveVerifiedProviderOwner = async (initialKey) => {
    if (initialKey.nodeSeekUserId) return initialKey;
    if (String(location.href || "") !== pageUrl.href) return null;
    try {
      const before = await fetchProviderStatus();
      if (!before || String(location.href || "") !== pageUrl.href) return null;
      const confirmResponse = await fetchNodeImageGet("/api/user/api-key");
      if (!confirmResponse?.ok) return null;
      const confirmKey = readProviderKey(await confirmResponse.json().catch(() => null));
      if (!confirmKey || confirmKey.apiKey !== initialKey.apiKey) return null;
      if (confirmKey.nodeSeekUserId) return confirmKey;
      const after = await fetchProviderStatus();
      if (!sameProviderStatus(before, after)) return null;
      return {
        apiKey: confirmKey.apiKey,
        ...(after.nodeSeekUserId ? { nodeSeekUserId: after.nodeSeekUserId } : {}),
        ...(after.nodeSeekUsername ? { nodeSeekUsername: after.nodeSeekUsername } : {})
      };
    } catch {
      return null;
    }
  };`;

export function nodeImageSessionScript(nonce: string) {
  const safeNonce = requiredNodeImageAuthNonce(nonce);
  return `
(() => {
  const nonce = ${safeInjectedJson(safeNonce)};
${nodeImageDocumentGuardScript(NODEIMAGE_URL)}
${nodeImageKeyReaderScript}
  (async () => {
    try {
      const response = await fetchNodeImageGet("/api/user/api-key");
      const data = await response.json().catch(() => null);
      const key = readProviderKey(data);
      if (response.ok && key) {
        post(key.nodeSeekUserId ? { type: "nodeimage-session-key", ...key } : { type: "nodeimage-session-owner-unconfirmed" });
        return;
      }
      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      if (response.status === 401 && contentType.includes("application/json") && typeof data?.error === "string" && data.error.trim()) {
        post({ type: "nodeimage-session-expired", status: response.status });
        return;
      }
      post({ type: "nodeimage-session-error", status: response.status });
    } catch (error) {
      post({ type: "nodeimage-session-error", error: String(error && error.message || error || "unknown") });
    }
  })();
})();
true;
`;
}

export function nodeSeekNodeImageAuthScript(nonce: string) {
  const safeNonce = requiredNodeImageAuthNonce(nonce);
  return `
(() => {
  const nonce = ${safeInjectedJson(safeNonce)};
${nodeImageDocumentGuardScript(NODEIMAGE_AUTH_URL)}
  const requestAuthData = async () => {
    try {
      const response = await fetch("/api/cAuth?target=NodeImage", {
        credentials: "include",
        headers: { Accept: "application/json" }
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || data.success === false) {
        post({
          type: "nodeimage-auth-error",
          error: data && (data.message || data.error) || "NodeSeek 授权失败"
        });
        return;
      }
      post({
        type: "nodeimage-auth-data",
        data: data.data,
        wtf: data.wtf,
        sign: data.sign
      });
    } catch (error) {
      post({
        type: "nodeimage-auth-error",
        error: String(error && error.message || error || "unknown")
      });
    }
  };
  function handleStart(event) {
    let message = event && event.data;
    if (typeof message === "string") {
      try {
        message = JSON.parse(message);
      } catch {
        return;
      }
    }
    if (
      !message
      || message.type !== "nodeimage-connect-start"
      || message.nonce !== nonce
      || String(location.href || "") !== pageUrl.href
    ) {
      return;
    }
    window.removeEventListener("message", handleStart);
    document.removeEventListener("message", handleStart);
    clearInterval(readyTimer);
    void requestAuthData();
  }
  window.addEventListener("message", handleStart);
  document.addEventListener("message", handleStart);
  const readyTimer = setInterval(() => {
    post({ type: "nodeimage-connect-ready" });
  }, 500);
  post({ type: "nodeimage-connect-ready" });
})();
true;
`;
}

export function nodeImageAuthPayloadScript(nonce: string, authPayload: NodeImageAuthPayload) {
  const safeNonce = requiredNodeImageAuthNonce(nonce);
  return `
(() => {
  const nonce = ${safeInjectedJson(safeNonce)};
  const authPayload = ${safeInjectedJson(authPayload)};
  const nodeImageApiBaseUrl = "${NODEIMAGE_API_BASE_URL}";
${nodeImageDocumentGuardScript(NODEIMAGE_URL)}
${nodeImageKeyReaderScript}
${nodeImageVerifiedStatusBracketScript}
  const verifyNodeImageAuth = async () => {
    const response = await fetch(nodeImageApiBaseUrl + "/api/auth/verify", {
      method: "POST",
      credentials: "include", redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: authPayload.data,
        wtf: authPayload.wtf,
        sign: authPayload.sign
      })
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.success === true && !data.error) {
      return true;
    }
    post({
      type: "nodeimage-api-key",
      error: data && (data.message || data.error) || "NodeImage 授权验证失败",
      status: response.status
    });
    return false;
  };
  (async () => {
    try {
      const verified = await verifyNodeImageAuth();
      if (!verified) {
        return;
      }
      const response = await fetchNodeImageGet("/api/user/api-key");
      if (response.ok) {
        const key = readProviderKey(await response.json().catch(() => null));
        const resolved = key ? await resolveVerifiedProviderOwner(key) : null;
        if (resolved && (resolved.nodeSeekUserId || resolved.nodeSeekUsername)) {
          post({ type: "nodeimage-api-key", ...resolved });
        } else {
          post({ type: "nodeimage-api-key", error: "无法核对 NodeImage API Key 的账号归属。", status: response.status });
        }
        return;
      }
      post({ type: "nodeimage-api-key", error: "not-authorized", status: response.status });
    } catch (error) {
      post({ type: "nodeimage-api-key", error: String(error && error.message || error || "unknown") });
    }
  })();
})();
true;
`;
}

function requiredNodeImageAuthNonce(nonce: string) {
  const value = String(nonce || '').trim();
  if (!NODEIMAGE_AUTH_NONCE_PATTERN.test(value)) {
    throw new Error('NodeImage authorization nonce must contain 128 bits');
  }
  return value;
}
