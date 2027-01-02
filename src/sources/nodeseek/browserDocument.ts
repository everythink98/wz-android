import { ACCOUNT_READ_OWNERS, type BrowserFetchOwner } from '@/platform/network/browserFetchIntent';
import { ACCESS_REQUIREMENT_NOTICE_PATTERN_SOURCE } from '@/domain/forum/accessRequirements';
import { NODESEEK_BROWSER_GUEST_CONTROLS } from '@/sources/nodeSeekGuestControls';
import { NODESEEK_SEARCH_REJECTION_SELECTOR, nodeSeekEmbeddedPatterns } from './protocol';
import { NODESEEK_BROWSER_FETCH_TIMEOUT_MS, NODESEEK_BROWSER_POLL_INTERVAL_MS } from '@/sources/browserFetchTiming';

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
    const hasChallengeConfig = Object.getOwnPropertyNames(window).some((name) => /^(?:_cf_chl_opt$|__cf_chl|cf_chl_)/i.test(name));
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
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 8192));
      }
      return btoa(binary);
    }
    return btoa(unescape(encodeURIComponent(json)));
  };
  const decodeBase64Utf8 = (candidate) => {
    try {
      if (typeof atob === "function" && typeof Uint8Array.fromBase64 === "function" && typeof TextDecoder === "function") {
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        if (decoder.fatal && decoder.ignoreBOM) return decoder.decode(Uint8Array.fromBase64(candidate));
      }
    } catch {}
    // atob returns one byte per character. Only literal % and non-ASCII bytes need escaping.
    return decodeURIComponent(atob(candidate).replace(/[%\\x80-\\xff]/g, (char) => "%" + char.charCodeAt(0).toString(16)));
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
    const commentIdentity = (comment) => {
      const value = comment.floorIndex ?? comment.floor;
      return {
        comment,
        commentId: String(comment.commentId || "").trim(),
        floorIndex: value !== null && value !== undefined && /^\\d+$/.test(String(value)) ? Number(value) : null
      };
    };
    // A missing key permits a match on the other key. An ambiguous key never does.
    const uniqueMatchIn = (items) => {
      const ids = new Map();
      const floors = new Map();
      for (const item of items) {
        const { commentId, floorIndex } = item;
        if (commentId) ids.set(commentId, ids.has(commentId) ? null : item);
        if (floorIndex !== null) floors.set(floorIndex, floors.has(floorIndex) ? null : item);
      }
      return ({ commentId, floorIndex }) => {
        const byId = ids.get(commentId);
        const byFloor = floors.get(floorIndex);
        if (byId === null || byFloor === null || (byId && byFloor && byId !== byFloor)) return null;
        const match = byId || byFloor;
        if (!match || (commentId && match.commentId && commentId !== match.commentId)
          || (floorIndex !== null && match.floorIndex !== null && floorIndex !== match.floorIndex)) return null;
        return match;
      };
    };
    const postData = clonePostData(config.postData);
    if (postData && typeof postData === "object" && Array.isArray(postData.comments)) {
      const comments = postData.comments.filter((item) => item && typeof item === "object").map(commentIdentity);
      const findRow = uniqueMatchIn(renderedRows());
      const findOwner = uniqueMatchIn(comments);
      for (const owner of comments) {
        const row = findRow(owner);
        // Check both row keys even if the payload supplied only one of them.
        if (!row || findRow(row) !== row || findOwner(row) !== owner) continue;
        const { comment } = owner;
        if (row.content) comment.content = row.content;
        if (row.signature && !comment.signature) comment.signature = row.signature;
      }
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
    function* embeddedCandidates() {
      for (const source of [${nodeSeekEmbeddedPatterns.sources.join(', ')}]) {
        for (const [, content] of html.matchAll(source)) {
          if (content === undefined) break;
          for (const [candidate] of content.matchAll(${nodeSeekEmbeddedPatterns.candidate})) yield candidate;
        }
      }
    }
    let embedded = {};
    for (const candidate of embeddedCandidates()) {
      // Candidate tokens contain no whitespace. Skip impossible Base64 tails before both decoders throw.
      if (candidate.length % 4 === 1) continue;
      const padding = candidate.indexOf("=");
      if (padding >= 0 && (candidate.length % 4 !== 0 || padding < candidate.length - 2 || !candidate.endsWith("="))) continue;
      try {
        const json = decodeBase64Utf8(candidate);
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
          && ${JSON.stringify(nodeSeekEmbeddedPatterns.keys)}.some((key) => parsed[key])) {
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
  const hasReadablePage = () => hasReadableContent() || hasRestrictedNotice() || hasSearchPageContent();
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
  const postResult = ({ json = "", postHtml = json ? "" : embeddedPostDataHtml() } = {}) => {
    const hasRequestedContent = () => requestOwner === "account-overview"
      ? hasRuntimeAccountUser()
      : postHtml || hasReadablePage();
    const challenge = !json && (isChallengePage() || (!hasRequestedContent() && isChallengePage(true)));
    const anonymousAccountHtml = !challenge
      && ${JSON.stringify(ACCOUNT_READ_OWNERS)}.includes(requestOwner)
      && window.__config__
      && typeof window.__config__ === "object"
      && Object.prototype.hasOwnProperty.call(window.__config__, "user")
      && window.__config__.user === null
      ? '<html><head><meta name="nodeseekAccountState" content="anonymous"></head><body></body></html>'
      : "";
    postBridgeMessage({
      type: 'nodeseek-browser-fetch',
      id: requestId,
      url: location.href,
      title: document.title || "",
      challenge,
      documentStatus: performance.getEntriesByType?.("navigation")?.[0]?.responseStatus,
      html: challenge ? "" : (json || anonymousAccountHtml || postHtml || windowConfigUserHtml()),
      userAgent: navigator.userAgent || ""
    });
    try {
      window.stop();
    } catch {}
  };
  const deadline = performance.now() + ${NODESEEK_BROWSER_FETCH_TIMEOUT_MS};
  const waitForReadablePage = () => {
    if (!isCurrentDocument()) return;
    const json = jsonText();
    if (json) {
      postResult({ json });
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
    const postHtml = embeddedPostDataHtml();
    const ready = postHtml || (hasReadablePage() && !hasPendingVotePanel());
    if (ready || isChallengePage()) {
      postResult({ postHtml });
      return;
    }
    if (performance.now() >= deadline) {
      if (isNodeSeekSearchPage() && !hasSearchPageContent()) {
        postError('NodeSeek 搜索页结果没有加载完成，请重试');
        return;
      }
      postResult({ postHtml });
      return;
    }
    scheduleNextRead();
  };
  waitForReadablePage();
})();
true;
`;

export function nodeSeekBrowserDocument(id: number, owner?: BrowserFetchOwner) {
  return NODESEEK_BROWSER_FETCH_SCRIPT.replace('__NODESEEK_BROWSER_FETCH_ID__', String(id)).replace(
    '__NODESEEK_BROWSER_FETCH_OWNER__',
    JSON.stringify(owner ?? null)
  );
}
