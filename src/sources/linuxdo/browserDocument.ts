import type { BrowserFetchOwner } from '@/platform/network/browserFetchIntent';

const LINUXDO_BROWSER_FETCH_SCRIPT = `
(() => {
  const requestId = __LINUXDO_BROWSER_FETCH_ID__;
  const previousDocument = window.__wzLinuxDoBrowserFetchDocument;
  if (previousDocument && previousDocument.id === requestId) return;
  if (previousDocument) previousDocument.cancel();
  const requestDocument = {
    id: requestId, phase: "polling", timer: null,
    cancel() {
      this.phase = "settled";
      clearTimeout(this.timer);
      this.timer = null;
    }
  };
  window.__wzLinuxDoBrowserFetchDocument = requestDocument;
  const isCurrentDocument = () => requestDocument.phase === "polling"
    && window.__wzLinuxDoBrowserFetchDocument === requestDocument;
  const bridgeMessageLimit = 900000;
  const challengeTitlePattern = /^\\s*(?:just a moment|checking your browser|attention required|verify you are human|请稍候|正在检查|正在进行安全验证|请完成验证)[.!…\\s]*$/i;
  const challengeHeadingPattern = challengeTitlePattern;
  const pageText = (limit) => {
    const text = (document.body?.innerText || document.documentElement?.innerText || "").trim();
    return typeof limit === "number" ? text.slice(0, limit) : text;
  };
  const pageHtml = () => document.documentElement ? document.documentElement.outerHTML : "";
  const isChallengePage = () => {
    const hasChallengeElement = Boolean(document.querySelector(".cf-turnstile, [name='cf-turnstile-response'], #cf-challenge-running, #challenge-running, #challenge-stage, form#challenge-form, form[action*='/cdn-cgi/challenge'], iframe[src*='challenges.cloudflare.com']"));
    const hasChallengeHeading = Array.from(document.querySelectorAll("h1, h2")).some((heading) => challengeHeadingPattern.test((heading.textContent || "").trim()));
    const hasChallengeConfig = Array.from(document.scripts || []).some((script) => /window\._cf_chl_opt|__cf_chl|cf_chl_/i.test(script.textContent || ""));
    const challengeMessage = /^(?:challenge|verify you are human)[.!…\\s]*$|needs to review the security of your connection|本网站使用安全服务|正在进行安全验证/i.test(pageText(1500));
    return hasChallengeElement || hasChallengeConfig || (challengeTitlePattern.test(document.title || "") && (hasChallengeHeading || challengeMessage));
  };
  const jsonText = () => {
    const text = pageText();
    return /^\\s*[{[]/.test(text) ? text : "";
  };
  const preloadedRulesHtml = () => {
    if (location.pathname !== "/latest") return "";
    try {
      const script = document.querySelector('script#data-preloaded[type="application/json"]');
      const legacy = document.querySelector('[data-preloaded]');
      const preload = JSON.parse(script ? (script.textContent || "") : (legacy?.getAttribute('data-preloaded') || ""));
      const raw = preload.siteSettings ?? preload.site_settings;
      const settings = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!settings || typeof settings !== "object" || Array.isArray(settings) || !Object.keys(settings).length) return "";
      const result = { siteSettings: settings };
      let head = "";
      if (__LINUXDO_FEED__ && location.origin === "https://linux.do") {
        const key = document.querySelector('meta[name="shared_session_key"]')?.getAttribute("content");
        if (key) {
          const meta = document.createElement("meta");
          meta.name = "shared_session_key";
          meta.content = key;
          head = meta.outerHTML;
          let user = preload.currentUser;
          if (typeof user === "string") {
            try { user = JSON.parse(user); } catch { user = undefined; }
          }
          if (user && typeof user === "object") {
            const ids = value => Array.isArray(value) ? value.filter(Number.isSafeInteger) : undefined;
            result.currentUser = { muted_category_ids: ids(user.muted_category_ids), indirectly_muted_category_ids: ids(user.indirectly_muted_category_ids) };
          }
        }
      }
      const json = JSON.stringify(result).replace(/</g, "\\\\u003c");
      return '<html><head>' + head + '</head><body><script id="data-preloaded" type="application/json">' + json + '</script></body></html>';
    } catch {
      return "";
    }
  };
  const expectsHtml = location.pathname !== '/latest' && !/\\.json\\/?$/i.test(location.pathname);
  const hasReadablePage = () => Boolean(preloadedRulesHtml() || jsonText() || (expectsHtml && document.readyState !== 'loading' && pageText(1)));
  const postBridgeMessage = (payload) => {
    if (!isCurrentDocument()) return;
    requestDocument.cancel();
    const message = JSON.stringify(payload);
    if (message.length <= bridgeMessageLimit) {
      window.ReactNativeWebView.postMessage(message);
      return;
    }
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'linuxdo-browser-fetch',
      id: requestId,
      url: location.href,
      title: document.title || "",
      challenge: false,
      failureReason: 'content-too-large',
      error: 'linux.do 页面内容过大，已停止读取',
      userAgent: navigator.userAgent || ""
    }));
  };
  const postResult = () => {
    const rules = preloadedRulesHtml();
    const json = jsonText();
    const challenge = !(rules || json) && isChallengePage();
    postBridgeMessage({
      type: 'linuxdo-browser-fetch',
      id: requestId,
      url: location.href,
      title: document.title || "",
      challenge,
      body: challenge ? "" : (rules || json || pageHtml()),
      userAgent: navigator.userAgent || ""
    });
  };
  const deadline = performance.now() + 8000;
  const waitForReadablePage = () => {
    if (!isCurrentDocument()) return;
    // The current-session endpoint is a finished HTTP document and never hydrates into JSON.
    const sessionDocumentComplete = location.pathname === '/session/current.json' && document.readyState === 'complete';
    if (sessionDocumentComplete || hasReadablePage() || isChallengePage() || performance.now() >= deadline) {
      postResult();
      return;
    }
    requestDocument.timer = setTimeout(waitForReadablePage, 500);
  };
  waitForReadablePage();
})();
true;
`;

export function linuxDoBrowserDocument(id: number, owner?: BrowserFetchOwner) {
  return LINUXDO_BROWSER_FETCH_SCRIPT.replace('__LINUXDO_BROWSER_FETCH_ID__', String(id)).replace(
    '__LINUXDO_FEED__',
    String(owner === 'feed')
  );
}
