import { NODESEEK_BROWSER_GUEST_CONTROLS } from './nodeSeekGuestControls';
import { NODEIMAGE_AUTH_URL, NODEIMAGE_URL } from '@/domain/forum/sourceUrls';

export const NODESEEK_LOGIN_PROBE_SCRIPT = String.raw`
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
  const THROTTLE_MS = 120;
  let throttleTimer = null;
  let lastReportAt = 0;
  let disconnected = false;
  const cancelScheduled = () => {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };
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
    const hasAccountMarker = /\/space\/\d+/i.test(String(usernameLink?.getAttribute('href') || ''))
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
  const scheduleReport = () => {
    if (disconnected) return;
    const elapsed = Date.now() - lastReportAt;
    if (elapsed >= THROTTLE_MS) {
      report();
      return;
    }
    if (throttleTimer === null) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!disconnected && window.__WZ_ACCOUNT_PAGE_OBSERVER__?.observer === observer) {
          report();
        }
      }, THROTTLE_MS - elapsed);
    }
  };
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

export const LINUXDO_WEBVIEW_PROBE_SCRIPT = `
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
  const THROTTLE_MS = 120;
  let throttleTimer = null;
  let lastReportAt = 0;
  let stopped = false;
  const cancelScheduled = () => {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };
  const report = () => {
    if (stopped) return;
    cancelScheduled();
    lastReportAt = Date.now();
    const hasLoggedInMarker = Boolean(document.querySelector('.d-header .current-user, header .current-user, #current-user'));
    const hasLoggedOutMarker = Boolean(document.querySelector('.d-header .login-button, header .login-button, button.login-button'));
    const status = hasLoggedInMarker ? "logged-in" : hasLoggedOutMarker ? "logged-out" : "unknown";
    // Embedded Turnstile widgets can remain mounted after validation.
    const hasInterstitial = Boolean(window._cf_chl_opt && typeof window._cf_chl_opt === 'object')
      || Boolean(document.querySelector('#challenge-form, #cf-challenge-running, #challenge-stage'));
    const hasChallengeMarker = hasInterstitial || Array.from(document.querySelectorAll('.cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]')).some((widget) => {
        const rect = widget.getBoundingClientRect();
        const visibility = getComputedStyle(widget).visibility;
        if (rect.width <= 0 || rect.height <= 0 || visibility === 'hidden' || visibility === 'collapse') return false;
        for (let element = widget; element; element = element.parentElement) {
          const style = getComputedStyle(element);
          if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
        }
        return true;
      });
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
  const scheduleReport = () => {
    if (stopped || window.__WZ_LINUXDO_PAGE_OBSERVER__ !== observer) return;
    const elapsed = Date.now() - lastReportAt;
    if (elapsed >= THROTTLE_MS) {
      report();
      return;
    }
    if (throttleTimer === null) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!stopped && window.__WZ_LINUXDO_PAGE_OBSERVER__ === observer) {
          report();
        }
      }, THROTTLE_MS - elapsed);
    }
  };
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
  const readProviderKey = (data) => {
    if (!data || typeof data !== "object" || data.success === false || data.error ||
        data.data?.success === false || data.data?.error) return null;
    for (const entry of [data, data.data]) {
      const key = [entry?.api_key, entry?.apiKey].find(value => typeof value === "string" && value.trim());
      if (!key) continue;
      const owner = entry.nodeseek_id;
      const id = typeof owner === "string" || Number.isSafeInteger(owner) ? String(owner).trim() : "";
      const nodeSeekUserId = /^[1-9][0-9]*$/.test(id) ? id : "";
      return nodeSeekUserId ? { apiKey: key.trim(), nodeSeekUserId } : { apiKey: key.trim() };
    }
    return null;
  };`;

const nodeImageVerifiedStatusBracketScript = `
  const readProviderStatus = (data) => {
    if (!data || typeof data !== "object" || data.success === false || data.error ||
        data.data?.success === false || data.data?.error) return null;
    for (const entry of [data, data.data]) {
      if (!entry || typeof entry !== "object" || entry.isAuthenticated !== true) continue;
      const owner = entry.nodeseek_id;
      const id = typeof owner === "string" || Number.isSafeInteger(owner) ? String(owner).trim() : "";
      const nodeSeekUserId = /^[1-9][0-9]*$/.test(id) ? id : "";
      const rawUserId = entry.userId;
      const providerUserId =
        typeof rawUserId === "number"
          ? (Number.isSafeInteger(rawUserId) && rawUserId > 0 ? String(rawUserId) : "")
          : typeof rawUserId === "string"
            ? rawUserId.trim()
            : "";
      const username = typeof entry.username === "string" ? entry.username.trim() : "";
      if (!nodeSeekUserId && (!username || !providerUserId)) continue;
      return {
        nodeSeekUserId,
        providerUserId,
        nodeSeekUsername: username
      };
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
    const statusResponse = await fetch("${NODEIMAGE_API_BASE_URL}/api/user/status", {
      credentials: "include", redirect: "error",
      headers: { Accept: "application/json" }
    });
    if (!statusResponse || !statusResponse.ok) return null;
    const statusData = await statusResponse.json().catch(() => null);
    return readProviderStatus(statusData);
  };
  const resolveVerifiedProviderOwner = async (initialKey) => {
    if (initialKey.nodeSeekUserId) return initialKey;
    if (String(location.href || "") !== pageUrl.href) return null;
    try {
      const before = await fetchProviderStatus();
      if (!before || String(location.href || "") !== pageUrl.href) return null;
      const confirmResponse = await fetch("${NODEIMAGE_API_BASE_URL}/api/user/api-key", {
        credentials: "include", redirect: "error",
        headers: { Accept: "application/json" }
      });
      if (!confirmResponse || !confirmResponse.ok) return null;
      const confirmData = await confirmResponse.json().catch(() => null);
      const confirmKey = readProviderKey(confirmData);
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
      const response = await fetch("${NODEIMAGE_API_BASE_URL}/api/user/api-key", {
        credentials: "include", redirect: "error",
        headers: { Accept: "application/json" }
      });
      const data = await response.json().catch(() => null);
      const key = readProviderKey(data);
      if (response.ok && key) {
        if (key.nodeSeekUserId) {
          post({ type: "nodeimage-session-key", ...key });
        } else {
          post({ type: "nodeimage-session-owner-unconfirmed" });
        }
        return;
      }
      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      if (
        response.status === 401
        && contentType.includes("application/json")
        && data
        && typeof data.error === "string"
        && data.error.trim()
      ) {
        post({ type: "nodeimage-session-expired", status: response.status });
        return;
      }
      post({ type: "nodeimage-session-error", status: response.status });
    } catch (error) {
      post({
        type: "nodeimage-session-error",
        error: String(error && error.message || error || "unknown")
      });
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
      const response = await fetch(nodeImageApiBaseUrl + "/api/user/api-key", {
        credentials: "include", redirect: "error",
        headers: { Accept: "application/json" }
      });
      if (response.ok) {
        const data = await response.json().catch(() => null);
        const key = readProviderKey(data);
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

function safeInjectedJson(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function requiredNodeImageAuthNonce(nonce: string) {
  const value = String(nonce || '').trim();
  if (!NODEIMAGE_AUTH_NONCE_PATTERN.test(value)) {
    throw new Error('NodeImage authorization nonce must contain 128 bits');
  }
  return value;
}
