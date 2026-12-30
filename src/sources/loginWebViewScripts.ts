import { safeInjectedJson } from '@/domain/network/scriptEncoding';
import { NODESEEK_BROWSER_GUEST_CONTROLS } from './nodeSeekGuestControls';
import { LINUXDO_URL, NODEIMAGE_AUTH_URL, NODEIMAGE_URL } from '@/domain/forum/sourceUrls';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';

import { throttledReportScheduleJs } from './verificationBrowserScripts';
export {
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  LINUXDO_DOH_LOGIN_START_SCRIPT,
  SESSION_DOCUMENT_READY,
  LINUXDO_WEBVIEW_PROBE_SCRIPT,
  LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT,
  LINUXDO_DOH_CHALLENGE_START_SCRIPT,
  LINUXDO_DOH_FORUM_START_SCRIPT
} from './verificationBrowserScripts';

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
  current?.disconnect();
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
      hasSessionInitialization: data.hasSessionInitialization === true,
      hasRenderedSession: data.hasRenderedSession === true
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
