import { useCallback } from 'react';
import type { WebViewMessageEvent } from 'react-native-webview';
import { ACCESS_REQUIREMENT_NOTICE_PATTERN_SOURCE } from '@/domain/forum/accessRequirements';
import { NODESEEK_BROWSER_GUEST_CONTROLS } from '@/platform/network/nodeSeekGuestControls';
import { NODESEEK_SEARCH_REJECTION_SELECTOR } from '@/sources/nodeseek/protocol';
import { NODESEEK_BROWSER_FETCH_TIMEOUT_MS, NODESEEK_BROWSER_POLL_INTERVAL_MS } from './browserFetchQueue';

export const NODESEEK_BROWSER_FETCH_SCRIPT = `
(() => {
  const requestId = __NODESEEK_BROWSER_FETCH_ID__;
  const requestOwner = __NODESEEK_BROWSER_FETCH_OWNER__;
  if (window.__wzNodeSeekBrowserFetchRequestId === requestId) {
    return;
  }
  window.__wzNodeSeekBrowserFetchRequestId = requestId;
  const previousDocument = window.__wzNodeSeekBrowserFetchDocument;
  if (previousDocument) previousDocument.cancel();
  const requestDocument = {
    phase: "polling", timer: null,
    cancel() {
      this.phase = "settled";
      clearTimeout(this.timer);
      this.timer = null;
    }
  };
  window.__wzNodeSeekBrowserFetchDocument = requestDocument;
  const isCurrentDocument = () => requestDocument.phase === "polling"
    && window.__wzNodeSeekBrowserFetchDocument === requestDocument;
  const scheduleNextRead = () => {
    if (isCurrentDocument()) requestDocument.timer = setTimeout(waitForReadablePage, ${NODESEEK_BROWSER_POLL_INTERVAL_MS});
  };
  const bridgeMessageLimit = 900000;
  const challengeTitlePattern = /^\\s*(?:just a moment|checking your browser|attention required|verify you are human|请稍候|正在进行安全验证|请完成验证)[.!…\\s]*$/i;
  const challengeHeadingPattern = challengeTitlePattern;
  const pageText = (limit = 12000) => (document.body?.innerText || document.documentElement?.innerText || document.body?.textContent || document.documentElement?.textContent || "").trim().slice(0, limit);
  const jsonText = () => {
    const text = pageText(Infinity);
    return /^\\s*[{[]/.test(text) ? text : "";
  };
  const isChallengePage = (includeDetectionScript = false) => {
    const hasChallengeElement = Boolean(document.querySelector(".cf-turnstile, [name='cf-turnstile-response'], #cf-challenge-running, #challenge-running, #challenge-stage, form#challenge-form, form[action*='/cdn-cgi/challenge'], iframe[src*='challenges.cloudflare.com']"));
    const hasDetectionScript = includeDetectionScript && Boolean(document.querySelector("script[src*='challenge-platform'], script[src*='/cdn-cgi/challenge']"));
    const hasChallengeHeading = Array.from(document.querySelectorAll("h1, h2")).some((heading) => challengeHeadingPattern.test((heading.textContent || "").trim()));
    const hasChallengeConfig = Array.from(document.scripts || []).some((script) => /window\._cf_chl_opt|__cf_chl|cf_chl_/i.test(script.textContent || ""));
    return challengeTitlePattern.test(document.title || "") || hasChallengeElement || hasChallengeHeading || hasChallengeConfig || hasDetectionScript;
  };
  const restrictedNoticePattern = new RegExp(${JSON.stringify(ACCESS_REQUIREMENT_NOTICE_PATTERN_SOURCE)}, "i");
  const hasRestrictedNotice = () => restrictedNoticePattern.test(pageText());
  const isNodeSeekSearchPage = () => /\\/search\\/?$/i.test(location.pathname || "");
  const hasReadableContent = () => Boolean(document.querySelector(".post-list-item, .content-item .post-content, article.post-content, .post-detail .post-content, pre"))
    || /^\\s*[{[]/.test(pageText());
  const hasSearchPageContent = () => isNodeSeekSearchPage()
    && (Boolean(document.querySelector(".post-list-item"))
      || Boolean(document.querySelector(${JSON.stringify(NODESEEK_SEARCH_REJECTION_SELECTOR)})?.textContent?.trim())
      || /没有找到|没有结果|暂无|未找到|no results|nothing found/i.test(pageText()));
  const hasRuntimeAccountUser = () => {
    const config = window.__config__;
    return Boolean(config && typeof config === "object"
      && Object.prototype.hasOwnProperty.call(config, "user")
      && (config.user === null || (typeof config.user === "object" && !Array.isArray(config.user))));
  };
  ${NODESEEK_BROWSER_GUEST_CONTROLS}
  const hasAccountEvidence = () => {
    const config = window.__config__ && typeof window.__config__ === "object"
      ? window.__config__
      : null;
    const configUser = config
      && window.__config__.user && typeof window.__config__.user === "object"
      ? window.__config__.user
      : null;
    const configUserId = Number(configUser && (
      configUser.member_id || configUser.uid || configUser.id || configUser.userId || configUser.user_id
    ));
    const configUsername = String(configUser && (
      configUser.member_name || configUser.username || configUser.name || configUser.displayName
    ) || "").trim();
    if ((Number.isInteger(configUserId) && configUserId > 0 && configUsername)
      || document.querySelector('a.Username[href*="/space/"], .Username a[href*="/space/"], a[href*="/api/account/signOut"]')) {
      return true;
    }
    if (config && Object.prototype.hasOwnProperty.call(config, "user") && config.user === null) {
      return true;
    }
    return hasVisibleNodeSeekGuestControls();
  };
  const isNodeSeekPostPage = () => /\\/post-\\d+-\\d+\\/?$/i.test(location.pathname || "");
  const base64Json = (value) => {
    const json = JSON.stringify(value);
    if (typeof TextEncoder === "function") {
      const bytes = new TextEncoder().encode(json);
      let binary = "";
      for (let index = 0; index < bytes.length; index += 8192) {
        binary += String.fromCharCode(...bytes.slice(index, index + 8192));
      }
      return btoa(binary);
    }
    return btoa(unescape(encodeURIComponent(json)));
  };
  const windowConfigPostDataHtml = () => {
    const config = window.__config__;
    if (!config || typeof config !== "object" || !config.postData) {
      return "";
    }
    const clonePostData = (value) => {
      try {
        return JSON.parse(JSON.stringify(value));
      } catch {
        return value;
      }
    };
    const childMarkup = (element) => (element?.innerHTML || "").trim();
    const renderedRows = () => Array.from(document.querySelectorAll(".content-item, .comment-item, .comment-list > li, .comments > li, [id^='comment-']")).map((row) => {
      const content = row.querySelector(".post-content, .comment-content, .reply-content, .content");
      if (!content) {
        return null;
      }
      const rowId = row.getAttribute("data-comment-id") || (String(row.id || "").match(/comment[-_]?(\\d+)/i) || [])[1] || "";
      const floorText = /^\\d+$/.test(row.id || "") ? row.id : row.querySelector(".floor-link, .floor, .no")?.textContent || "";
      const floorMatch = String(floorText).match(/^\\s*#?(\\d+)\\s*$/);
      const floorIndex = floorMatch ? Number(floorMatch[1]) : null;
      const signature = row.querySelector(".signature, .post-signature, .content-signature");
      return {
        commentId: String(rowId).trim(),
        floorIndex,
        content: childMarkup(content),
        signature: signature ? childMarkup(signature) : ""
      };
    }).filter(Boolean);
    const commentFloor = (comment) => {
      const value = comment?.floorIndex ?? comment?.floor;
      return value !== null && value !== undefined && /^\\d+$/.test(String(value)) ? Number(value) : null;
    };
    const renderedRowForComment = (rows, comments, comment) => {
      const commentId = String(comment?.commentId || "").trim();
      const floorIndex = commentFloor(comment);
      const byId = commentId ? rows.filter((row) => row.commentId === commentId) : [];
      const byFloor = floorIndex !== null ? rows.filter((row) => row.floorIndex === floorIndex) : [];
      if (byId.length > 1 || byFloor.length > 1) return null;
      if (byId[0] && byFloor[0] && byId[0] !== byFloor[0]) return null;
      const row = byId[0] || byFloor[0];
      if (!row || (commentId && row.commentId && row.commentId !== commentId)
        || (floorIndex !== null && row.floorIndex !== null && row.floorIndex !== floorIndex)) return null;
      if ((row.commentId && rows.filter((candidate) => candidate.commentId === row.commentId).length !== 1)
        || (row.floorIndex !== null && rows.filter((candidate) => candidate.floorIndex === row.floorIndex).length !== 1)) return null;
      const owners = comments.filter((candidate) => candidate && typeof candidate === "object" && (
        (row.commentId && String(candidate.commentId || "").trim() === row.commentId)
        || (row.floorIndex !== null && commentFloor(candidate) === row.floorIndex)
      ));
      return owners.length === 1 && owners[0] === comment ? row : null;
    };
    const postData = clonePostData(config.postData);
    if (postData && typeof postData === "object" && Array.isArray(postData.comments)) {
      const rows = renderedRows();
      postData.comments.forEach((comment) => {
        if (!comment || typeof comment !== "object") {
          return;
        }
        const row = renderedRowForComment(rows, postData.comments, comment);
        if (row?.content) {
          comment.content = row.content;
        }
        if (row?.signature && !comment.signature) {
          comment.signature = row.signature;
        }
      });
    }
    const payload = {
      postData
    };
    if (config.user) {
      payload.user = config.user;
    }
    if (config.allCategory) {
      payload.allCategory = config.allCategory;
    }
    return '<html><body><script id="temp-script" type="application/json">' + base64Json(payload) + "</script></body></html>";
  };
  const embeddedPostDataHtml = () => {
    if (!isNodeSeekPostPage()) {
      return "";
    }
    const script = document.querySelector("#temp-script");
    if (script && (script.textContent || "").trim()) {
      return "<html><body>" + script.outerHTML + "</body></html>";
    }
    return windowConfigPostDataHtml();
  };
  const windowConfigUserHtml = () => {
    const html = document.documentElement ? document.documentElement.outerHTML : "";
    const user = window.__config__?.user;
    if (!user || typeof user !== "object" || Array.isArray(user) || !document.documentElement) {
      if (requestOwner !== "account") return html;
      const guestState = hasVisibleNodeSeekGuestControls() ? "anonymous" : "no-visible-guest-controls";
      return '<meta name="nodeseekAccountState" content="' + guestState + '">' + html;
    }
    const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)].map((match) => match[1]);
    const attributes = [...html.matchAll(/\\sdata-[\\w:-]+=["']([^"']*eyJ[A-Za-z0-9+/=]+[^"']*)["']/g)].map((match) => match[1]);
    let embedded = {};
    for (const candidate of [...scripts, ...attributes].flatMap((text) => text.match(/eyJ[A-Za-z0-9+/=]+/g) || [])) {
      try {
        const json = decodeURIComponent(Array.from(atob(candidate), (char) => "%" + char.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
          && ["user", "currentUser", "current_user", "account", "postData", "rotateTopics", "topicList", "allCategory", "posts"].some((key) => parsed[key])) {
          embedded = parsed;
          break;
        }
      } catch {}
    }
    // Keep the reader's first embedded payload and homepage DOM, replacing only its stale user.
    const page = document.documentElement.cloneNode(true);
    const script = document.createElement("script");
    script.type = "application/json";
    script.textContent = base64Json({ ...embedded, user });
    (page.querySelector("head") || page).prepend(script);
    return page.outerHTML;
  };
  const hasPendingVotePanel = () => {
    const visibleMasks = Array.from(document.querySelectorAll(".embed-vote .form-mask")).some((element) => {
      const style = window.getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") !== 0;
    });
    if (visibleMasks) {
      return true;
    }
    return Array.from(document.querySelectorAll('input[name="vote-item"]')).some((input) => {
      const label = input.labels?.[0];
      const labelText = (label?.querySelector(".vote-item-text")?.textContent || label?.textContent || "").trim();
      return !(input.getAttribute("value") || "").trim() || !labelText;
    });
  };
  const hasReadablePage = () => Boolean(
    jsonText()
    || embeddedPostDataHtml()
    || hasReadableContent()
    || hasRestrictedNotice()
    || hasSearchPageContent()
  );
  const postBridgeMessage = (payload) => {
    if (!isCurrentDocument()) return;
    requestDocument.cancel();
    const message = JSON.stringify(payload);
    if (message.length <= bridgeMessageLimit) {
      window.ReactNativeWebView.postMessage(message);
      return;
    }
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'nodeseek-browser-fetch',
      id: requestId,
      url: location.href,
      title: document.title || "",
      challenge: true,
      error: 'NodeSeek 页面内容过大，已停止读取',
      userAgent: navigator.userAgent || ""
    }));
  };
  const postError = (error) => {
    postBridgeMessage({
      type: 'nodeseek-browser-fetch',
      id: requestId,
      url: location.href,
      title: document.title || "",
      challenge: isChallengePage(),
      error,
      userAgent: navigator.userAgent || ""
    });
    try {
      window.stop();
    } catch {}
  };
  const postResult = () => {
    const json = jsonText();
    const challenge = !json && (isChallengePage()
      || (!(requestOwner === "account-overview" ? hasRuntimeAccountUser() : hasReadablePage()) && isChallengePage(true)));
    const anonymousAccountHtml = !challenge
      && (requestOwner === "account" || requestOwner === "account-overview")
      && window.__config__
      && typeof window.__config__ === "object"
      && Object.prototype.hasOwnProperty.call(window.__config__, "user")
      && window.__config__.user === null
      ? '<html><head><meta name="nodeseekAccountState" content="anonymous"></head><body></body></html>'
      : "";
    const compactHtml = challenge ? "" : (anonymousAccountHtml || embeddedPostDataHtml());
    postBridgeMessage({
      type: 'nodeseek-browser-fetch',
      id: requestId,
      url: location.href,
      title: document.title || "",
      challenge,
      html: challenge ? "" : (json || compactHtml || windowConfigUserHtml()),
      userAgent: navigator.userAgent || ""
    });
    try {
      window.stop();
    } catch {}
  };
  const deadline = performance.now() + ${NODESEEK_BROWSER_FETCH_TIMEOUT_MS};
  const waitForReadablePage = () => {
    if (!isCurrentDocument()) return;
    if (jsonText()) {
      postResult();
      return;
    }
    if (requestOwner === "account-overview") {
      if (hasRuntimeAccountUser() || isChallengePage()) {
        postResult();
        return;
      }
      if (performance.now() >= deadline) {
        postError('NodeSeek 账号资料没有加载完成，请重试');
        return;
      }
      scheduleNextRead();
      return;
    }
    if (requestOwner === "account") {
      if (hasAccountEvidence() || isChallengePage() || performance.now() >= deadline) {
        postResult();
        return;
      }
      scheduleNextRead();
      return;
    }
    if (embeddedPostDataHtml()) {
      postResult();
      return;
    }
    if ((hasReadableContent() || hasRestrictedNotice() || hasSearchPageContent()) && !hasPendingVotePanel()) {
      postResult();
      return;
    }
    if (isChallengePage()) {
      postResult();
      return;
    }
    if (performance.now() >= deadline) {
      if (!isChallengePage() && isNodeSeekSearchPage() && !hasSearchPageContent()) {
        postError('NodeSeek 搜索页结果没有加载完成，请重试');
        return;
      }
      postResult();
      return;
    }
    scheduleNextRead();
  };
  waitForReadablePage();
})();
true;
`;

export const LINUXDO_BROWSER_FETCH_SCRIPT = `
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
      const json = JSON.stringify({ siteSettings: settings }).replace(/</g, "\\\\u003c");
      return '<html><body><script id="data-preloaded" type="application/json">' + json + '</script></body></html>';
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

function hasTrustedBrowserFetchMessageOrigin(sourceUrl: string | undefined, payloadUrl: string | undefined) {
  try {
    const source = new URL(String(sourceUrl || ''));
    const payload = new URL(String(payloadUrl || ''));
    return source.protocol === 'https:' && source.origin === payload.origin;
  } catch {
    return false;
  }
}

export function useHiddenBrowserFetchController({
  completeLinuxDoBrowserFetch,
  completeNodeSeekBrowserFetch
}: {
  completeLinuxDoBrowserFetch: (data: {
    type?: string;
    id?: number;
    url?: string;
    body?: string;
    userAgent?: string;
    challenge?: boolean;
    error?: string;
    failureReason?: 'content-too-large' | 'unreadable' | 'script-error' | 'network' | 'renderer' | 'canceled' | 'stale';
    httpErrorStatus?: number;
  }) => void;
  completeNodeSeekBrowserFetch: (data: {
    type?: string;
    id?: number;
    url?: string;
    html?: string;
    userAgent?: string;
    challenge?: boolean;
    error?: string;
  }) => void;
}) {
  const handleNodeSeekBrowserFetchMessage = useCallback(
    (event: WebViewMessageEvent) => {
      try {
        const data = JSON.parse(event.nativeEvent.data) as {
          type?: string;
          id?: number;
          url?: string;
          html?: string;
          userAgent?: string;
          challenge?: boolean;
          error?: string;
          failureReason?:
            'content-too-large' | 'unreadable' | 'script-error' | 'network' | 'renderer' | 'canceled' | 'stale';
          httpErrorStatus?: number;
        };
        if (
          data.type === 'nodeseek-browser-fetch' &&
          hasTrustedBrowserFetchMessageOrigin(event.nativeEvent.url, data.url)
        ) {
          completeNodeSeekBrowserFetch(data);
        }
      } catch {
        // Ignore unrelated messages from the page.
      }
    },
    [completeNodeSeekBrowserFetch]
  );

  const handleLinuxDoBrowserFetchMessage = useCallback(
    (event: WebViewMessageEvent) => {
      try {
        const data = JSON.parse(event.nativeEvent.data) as {
          type?: string;
          id?: number;
          url?: string;
          body?: string;
          userAgent?: string;
          challenge?: boolean;
          error?: string;
        };
        if (
          data.type === 'linuxdo-browser-fetch' &&
          hasTrustedBrowserFetchMessageOrigin(event.nativeEvent.url, data.url)
        ) {
          completeLinuxDoBrowserFetch(data);
        }
      } catch {
        // Ignore unrelated messages from the page.
      }
    },
    [completeLinuxDoBrowserFetch]
  );

  return {
    handleLinuxDoBrowserFetchMessage,
    handleNodeSeekBrowserFetchMessage
  };
}
