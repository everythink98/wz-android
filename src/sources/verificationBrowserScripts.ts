export function throttledReportScheduleJs(inactiveGuard: string, activeObserverCheck: string) {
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

export const LINUXDO_SESSION_INIT_OBSERVER_SCRIPT = String.raw`
(() => {
  if (window.top !== window || location.origin !== 'https://linux.do') return;
  if (window.__WZ_LINUXDO_SESSION_INIT_OBSERVER__) return;
  window.__WZ_LINUXDO_SESSION_INITIALIZED__ = false;
  let sequence = 0, latestAttempt = 0;
  window.__WZ_LINUXDO_SESSION_INIT_OBSERVER__ = () => latestAttempt;
  const setInitialized = (value) => {
    if (window.__WZ_LINUXDO_SESSION_INITIALIZED__ === value) return;
    window.__WZ_LINUXDO_SESSION_INITIALIZED__ = value;
    window.dispatchEvent(new Event('wz-linuxdo-session-initialization'));
  };
  const begin = (attempt = ++sequence) => {
    if (attempt <= latestAttempt) return 0;
    const first = latestAttempt === 0;
    latestAttempt = attempt;
    setInitialized(false);
    if (first) window.__WZ_LINUXDO_SESSION_INIT_LISTENER__?.();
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
    // Reopening an XHR can supersede the old send without a loadend event.
    const previous = requests.get(this);
    if (previous?.onComplete) this.removeEventListener('loadend', previous.onComplete);
    if (isSameOriginPost(method, target)) requests.set(this, {});
    else requests.delete(this);
    return result;
  };
  XMLHttpRequest.prototype.send = function(body) {
    const request = requests.get(this);
    if (!request || request.onComplete || !hasVisitorId(body)) return originalSend.apply(this, arguments);
    const attempt = begin();
    const onComplete = () => complete(attempt, this.status);
    request.onComplete = onComplete;
    this.addEventListener('loadend', onComplete, { once: true });
    try {
      return originalSend.apply(this, arguments);
    } catch (error) {
      this.removeEventListener('loadend', onComplete);
      delete request.onComplete;
      throw error;
    }
  };
  // The document-start transport can see an encoded form even for fetch(Request).
  // It reports field presence and completion only. Reserve order before async encoding.
  window.__WZ_FORM_POST_OBSERVER__ = {
    field: 'visitor_id',
    reserve() {
      const order = ++sequence;
      return () => {
        const attempt = begin(order);
        return status => complete(attempt, status);
      };
    }
  };
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function' && !originalFetch.__wzTransfersBodies) {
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
  const bridge = window.ReactNativeWebView;
  if (window.top !== window || !bridge || !document.documentElement) return;
  const origin = String(location.origin || "");
  const isForumOrigin = origin === 'https://linux.do';
  const isMainChallenge = isForumOrigin && ['/challenge', '/challenge/'].includes(location.pathname);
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
  const report = (request) => {
    if (stopped) return;
    const verificationId = Number.isSafeInteger(request) && request > 0 ? request : undefined;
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
    const renderedForum = ${dohVerification} && isForumOrigin && rendered(user || login) &&
      rendered(document.querySelector('#main-outlet .topic-list-item a.title'));
    const renderedCdk = isChallengeOrigin && location.pathname === '/login' && branded(document.querySelector('h1')) &&
      Array.from(document.querySelectorAll('button')).some(branded);
    const backgroundCheck = config && config.cType == null && ${dohVerification} && (renderedForum || renderedCdk);
    // Embedded Turnstile widgets can remain mounted after validation.
    const hasInterstitial = Boolean(config && typeof config === 'object' && !backgroundCheck)
      || Boolean(document.querySelector('#challenge-form, #cf-challenge-running, #challenge-stage'));
    const hasChallengeMarker = hasInterstitial ||
      Array.from(document.querySelectorAll('.cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]')).some(rendered);
    // Load end can precede the CDK login UI. Keep observing until it actually renders.
    if (isChallengeOrigin && !renderedCdk && !hasChallengeMarker) return;
    if (isMainChallenge && !hasChallengeMarker && (document.readyState === 'loading' || !document.body?.innerText?.trim())) return;
    const hasSessionInitialization = isForumOrigin && window.__WZ_LINUXDO_SESSION_INITIALIZED__ === true;
    // A returning account can render the forum without starting a new login.
    // An attempted login must always finish successfully, even after a re-render.
    const hasRenderedSession = Boolean(renderedForum && user && !hasChallengeMarker &&
      window.__WZ_LINUXDO_SESSION_INIT_OBSERVER__?.() === 0);
    const href = String(location.href || "");
    const state = href + ':' + status + ':' + hasChallengeMarker + ':' + hasInterstitial + ':' +
      hasSessionInitialization + ':' + hasRenderedSession;
    if (state === previousState && !verificationId) return;
    previousState = state;
    bridge.postMessage(JSON.stringify({
      type: "linuxdo-webview",
      verificationId,
      probeId: Number.isInteger(probeId) && probeId > 0 ? probeId : undefined,
      documentKey: href + ":" + String(performance.timeOrigin || 0),
      status,
      hasChallengeMarker,
      hasInterstitial,
      hasSessionInitialization,
      hasRenderedSession,
      userAgent: navigator.userAgent || ""
    }));
  };
${throttledReportScheduleJs('stopped || window.__WZ_LINUXDO_PAGE_OBSERVER__ !== observer', '!stopped && window.__WZ_LINUXDO_PAGE_OBSERVER__ === observer')}
  const observer = new MutationObserver(scheduleReport);
  if (isChallengeOrigin || isMainChallenge) window.__WZ_LINUXDO_CONFIRM_PAGE__ = report;
  window.__WZ_LINUXDO_PAGE_OBSERVER__ = observer;
  window.__WZ_LINUXDO_PAGE_OBSERVER_CANCEL__ = () => {
    stopped = true;
    cancelScheduled();
  };
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: isChallengeOrigin, attributes: true, attributeFilter: ['class', 'id', 'src', 'style', 'hidden', 'width', 'height'] });
  if (isForumOrigin && !isMainChallenge) {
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

// The forum can render its account controls while images and third-party
// resources are still loading. Keep onLoadEnd as a fallback on Android.
export const SESSION_DOCUMENT_READY = 'linuxdo-session-document-ready';
export const LINUXDO_DOH_LOGIN_START_SCRIPT = `${LINUXDO_SESSION_INIT_OBSERVER_SCRIPT}
(() => {
  if (window.top !== window || location.origin !== 'https://linux.do') return;
  const ready = () => window.ReactNativeWebView?.postMessage('${SESSION_DOCUMENT_READY}');
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
})();
true;`;

function verificationStartScript(origin: string, probe: string) {
  return `${LINUXDO_SESSION_INIT_OBSERVER_SCRIPT}
(() => {
  if (window.top !== window || location.origin !== '${origin}') return;
  const observe = () => {
    if (window.__WZ_LINUXDO_PAGE_OBSERVER__) return;
    ${probe}
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe, { once: true });
  else observe();
})();
true;
`;
}
export const LINUXDO_DOH_FORUM_START_SCRIPT = verificationStartScript(
  'https://linux.do',
  LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT
);
export const LINUXDO_DOH_CHALLENGE_START_SCRIPT = verificationStartScript(
  'https://cdk.linux.do',
  LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT
);

export const TRACE_URL = 'https://linux.do/cdn-cgi/trace';
export const DEADLINE_MS = 5000;
export const BODY_LIMIT = 4096;
export const MESSAGE_TYPE = 'linuxdo-egress-probe';
export function probeScript(probeId: string | number, documentKey: string) {
  const clockSeparator = documentKey.lastIndexOf(':');
  const documentClock = clockSeparator > 0 ? documentKey.slice(clockSeparator + 1) : '';
  return `(function () {
    var id = ${JSON.stringify(probeId)}, documentKey = ${JSON.stringify(documentKey)}, documentClock = ${JSON.stringify(documentClock)};
    var previous = window.__WZ_EGRESS_PROBE__;
    if (previous && previous.id === id && previous.documentKey === documentKey) return;
    if (previous && previous.cancel) previous.cancel();
    var controller = new AbortController(), settled = false, timer;
    function finish(result, fields) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      window.ReactNativeWebView.postMessage(JSON.stringify(Object.assign({
        type: '${MESSAGE_TYPE}', id: id, documentKey: documentKey, result: result
      }, fields || {})));
    }
    window.__WZ_EGRESS_PROBE__ = { id: id, documentKey: documentKey, cancel: function () {
      settled = true; clearTimeout(timer); controller.abort();
    }};
    if (window.top !== window || location.origin !== 'https://linux.do' ||
      !documentClock || !(Number(documentClock) > 0) || String(performance.timeOrigin || 0) !== documentClock) {
      finish('invalid-response', { failure: 'document-mismatch' }); return;
    }
    timer = setTimeout(function () { finish('timeout', { failure: 'deadline' }); controller.abort(); }, ${DEADLINE_MS});
    Promise.resolve().then(function () {
      if (settled) return;
      return fetch('${TRACE_URL}', { method: 'GET', credentials: 'omit', cache: 'no-store',
        redirect: 'error', headers: { Accept: 'text/plain', 'Cache-Control': 'no-store' }, signal: controller.signal });
    }).then(function (response) {
      if (settled) return;
      if (response.url !== '${TRACE_URL}' || response.redirected) {
        finish('invalid-response', { failure: 'redirect', status: response.status }); return;
      }
      if (!response.ok) { finish('http-error', { failure: 'http-status', status: response.status }); return; }
      if (Number(response.headers.get('content-length')) > ${BODY_LIMIT}) {
        finish('invalid-response', { failure: 'oversize', status: response.status }); return;
      }
      return response.text().then(function (body) {
        if (settled) return;
        if (body.length > ${BODY_LIMIT}) {
          finish('invalid-response', { failure: 'oversize', status: response.status }); return;
        }
        var lines = body.split(/\\r?\\n/);
        var ips = lines.filter(function (line) { return line.indexOf('ip=') === 0; });
        var protocols = lines.filter(function (line) { return line.indexOf('http=') === 0; });
        var ip = ips.length === 1 ? ips[0].slice(3) : '', http = protocols.length === 1 ? protocols[0].slice(5) : '';
        var validIp = /^(?:0|[1-9]\\d{0,2})(?:\\.(?:0|[1-9]\\d{0,2})){3}$/.test(ip) &&
          ip.split('.').every(function (part) { return Number(part) <= 255; });
        if (!validIp && ip.length <= 45 && ip.indexOf(':') !== -1 && /^[\\da-fA-F:.]+$/.test(ip)) {
          try { new URL('http://[' + ip + ']/'); validIp = true; } catch (_) {}
        }
        if (!validIp || ['http/1.0', 'http/1.1', 'http/2', 'http/3', 'h2', 'h3'].indexOf(http) === -1) {
          finish('invalid-response', { failure: 'trace-format', status: response.status }); return;
        }
        finish('success', { failure: 'none', status: response.status, ip: ip, protocol: http });
      }).catch(function () { finish('network-error', { failure: 'body-read', status: response.status }); });
    }).catch(function () { finish('network-error', { failure: 'transport' }); });
  })(); true;`;
}
