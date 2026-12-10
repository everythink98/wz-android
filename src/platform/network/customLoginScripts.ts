import { elementText, parseHtml, textContentFromHtml } from '@/domain/forum/html';
import { LINUXDO_URL, NODESEEK_URL, YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type {
  AliyunCaptchaPayload,
  CustomLoginSite,
  DiscourseSecondFactorMethod,
  EngageLabCaptchaPayload,
  Stage1CaptchaPayload,
  Stage1CaptchaProvider,
  TurnstileCaptchaPayload,
  YaohuoCaptchaEngine
} from '@/domain/session/customLoginMachine';

export type Stage1CaptchaTheme = 'light' | 'dark';

export type Stage1CaptchaHtmlOptions = {
  site: CustomLoginSite;
  provider: Stage1CaptchaProvider;
  nonce: string;
  siteKey?: string;
  theme?: Stage1CaptchaTheme;
  locale?: string;
  containerWidth?: number;
  action?: string;
};

export type Stage1BridgeMessage =
  | {
      type: 'stage1-status';
      site: CustomLoginSite;
      provider: Stage1CaptchaProvider;
      nonce: string;
      status: 'loading' | 'ready' | 'slow';
    }
  | {
      type: 'stage1-challenge';
      site: 'linuxdo';
      provider: 'hcaptcha';
      nonce: string;
      open: boolean;
    }
  | {
      type: 'stage1-token';
      site: CustomLoginSite;
      provider: Stage1CaptchaProvider;
      nonce: string;
      payload: Stage1CaptchaPayload;
    }
  | {
      type: 'stage1-expired';
      site: CustomLoginSite;
      provider: Stage1CaptchaProvider;
      nonce: string;
    }
  | {
      type: 'stage1-close';
      site: CustomLoginSite;
      provider: Stage1CaptchaProvider;
      nonce: string;
      reason: 'userDismiss';
    }
  | {
      type: 'stage1-error';
      site: CustomLoginSite;
      provider: Stage1CaptchaProvider;
      nonce: string;
      reason: 'load-timeout' | 'ready-timeout' | 'verify-timeout' | 'sdk-error' | 'verify-failed' | 'widget-error';
      message: string;
      code?: string;
    };

export type Stage2LegacyRedirectReason = 'nodeseek-email-signin' | 'nodeseek-risk-403' | 'yaohuo-risk' | 'cf-challenge';

export type Stage2ResultMessage =
  | {
      type: 'stage2-result';
      site: CustomLoginSite;
      attemptId: string;
      outcome: 'logout-submit';
      writeSent: true;
      status?: number;
      receipt?: 'discourse-logout' | 'nodeseek-response' | 'yaohuo-login-form';
    }
  | {
      type: 'stage2-result';
      site: 'linuxdo';
      attemptId: string;
      outcome: 'discourse-session';
      writeSent: true;
      userId: string;
      username: string;
    }
  | {
      type: 'stage2-result';
      site: 'linuxdo';
      attemptId: string;
      outcome: 'otp-redirected';
      writeSent: true;
    }
  | {
      type: 'stage2-result';
      site: CustomLoginSite;
      attemptId: string;
      outcome: 'credential-submit';
      writeSent: true;
      userId?: string;
      username?: string;
      status?: number;
    }
  | {
      type: 'stage2-result';
      site: 'nodeseek';
      attemptId: string;
      outcome: 'require-2fa';
      writeSent: true;
      otpSession: string;
    }
  | {
      type: 'stage2-result';
      site: 'linuxdo';
      attemptId: string;
      outcome: 'require-2fa';
      writeSent: true;
      reason: string;
      error?: string;
      totpEnabled?: boolean;
      backupEnabled?: boolean;
      securityKeyEnabled: boolean;
      hCaptchaTempExpiresAt?: number;
    }
  | {
      type: 'stage2-result';
      site: CustomLoginSite;
      attemptId: string;
      outcome: 'redirect-legacy';
      writeSent: boolean;
      reason: Stage2LegacyRedirectReason;
      targetUrl?: string;
      message?: string;
      status?: number;
    }
  | {
      type: 'stage2-result';
      site: CustomLoginSite;
      attemptId: string;
      outcome: 'rejected';
      writeSent: boolean;
      message: string;
      code?: string;
      reason?: string;
      status?: number;
    }
  | {
      type: 'stage2-result';
      site: CustomLoginSite;
      attemptId: string;
      outcome: 'uncertain';
      writeSent: boolean;
      reason: string;
      message?: string;
      status?: number;
    };

export type Stage2BridgeMessage =
  | {
      type: 'stage2-ready';
      site: CustomLoginSite;
      attemptId: string;
    }
  | Stage2ResultMessage;

export type YaohuoHtmlClassification =
  | { outcome: 'credential-submit'; userId?: string; username?: string }
  | { outcome: 'rejected'; message: string }
  | { outcome: 'redirect-legacy'; reason: 'yaohuo-risk'; message: string }
  | { outcome: 'uncertain'; reason: string };

export const STAGE1_CAPTCHA_DEFAULTS = {
  turnstile: {
    scriptUrl: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__wzTurnstileOnLoad',
    nodeseekSiteKey: '0x4AAAAAAAaNy7leGjewpVyR',
    yaohuoSiteKey: '0x4AAAAAAFY9M7b7I2kdbVEN',
    yaohuoAction: 'login',
    language: 'zh-cn',
    slowNoticeMs: 15_000,
    timeoutMs: 30_000,
    clientTtlMs: 270_000
  },
  hcaptcha: {
    scriptUrl: 'https://js.hcaptcha.com/1/api.js?render=explicit&hl=zh-CN&onload=__wzHCaptchaOnLoad',
    linuxdoSiteKey: 'a776b4ac-8c4c-441e-986a-c6ee9ed8cf08',
    timeoutMs: 45_000,
    clientTtlMs: 110_000
  },
  engagelab: {
    scriptUrl: 'https://captcha-stat.engagelab.com/www/gt4.js',
    captchaId: '5aaa1b52db8eae4291c4243aa0a6aefc',
    apiServers: ['https://captcha-api.engagelab.com'] as const,
    staticServers: ['https://captcha-stat.engagelab.com/www/js'] as const,
    product: 'bind' as const,
    language: 'zh' as const,
    sdkTimeoutMs: 15_000,
    readyTimeoutMs: 15_000,
    verifyTimeoutMs: 60_000,
    clientTtlMs: 230_000
  },
  aliyun: {
    scriptUrl: 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js',
    region: 'cn' as const,
    prefix: '1q58gv',
    sceneId: '1nbwpa1e',
    language: 'cn' as const,
    slideWidth: 320,
    slideHeight: 40,
    showDelayMs: 2_000,
    loadTimeoutMs: 15_000,
    clientTtlMs: 120_000
  }
} as const;

export const STAGE2_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-src 'none'; form-action 'none'; frame-ancestors 'none'";

const STAGE1_SUBFRAME_ORIGINS: Record<Stage1CaptchaProvider, readonly string[]> = {
  turnstile: ['https://challenges.cloudflare.com', 'about:blank', 'about:srcdoc'],
  hcaptcha: ['https://hcaptcha.com', 'https://*.hcaptcha.com', 'about:blank', 'about:srcdoc'],
  engagelab: ['https://*.engagelab.com', 'about:blank', 'about:srcdoc'],
  aliyun: ['https://*.alicdn.com', 'https://*.aliyuncs.com', 'https://*.aliyun.com', 'about:blank', 'about:srcdoc']
};

const STAGE1_FRAME_SRC_DIRECTIVES: Record<Stage1CaptchaProvider, string> = {
  turnstile: 'https://challenges.cloudflare.com',
  hcaptcha: 'https://hcaptcha.com https://*.hcaptcha.com',
  engagelab: 'https://*.engagelab.com',
  aliyun: 'https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com'
};

const STAGE1_CSPS: Record<Stage1CaptchaProvider, string> = {
  turnstile:
    "default-src 'none'; script-src 'unsafe-inline' https://challenges.cloudflare.com; style-src 'unsafe-inline' https://challenges.cloudflare.com; img-src https://challenges.cloudflare.com data: blob:; connect-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; form-action 'none'; frame-ancestors 'none'",
  hcaptcha:
    "default-src 'none'; script-src 'unsafe-inline' https://hcaptcha.com https://*.hcaptcha.com; style-src 'unsafe-inline' https://hcaptcha.com https://*.hcaptcha.com; img-src https://hcaptcha.com https://*.hcaptcha.com data: blob:; font-src https://hcaptcha.com https://*.hcaptcha.com data:; connect-src https://hcaptcha.com https://*.hcaptcha.com; frame-src https://hcaptcha.com https://*.hcaptcha.com; form-action 'none'; frame-ancestors 'none'",
  engagelab:
    "default-src 'none'; script-src 'unsafe-inline' https://*.engagelab.com; style-src 'unsafe-inline' https://*.engagelab.com; img-src https://*.engagelab.com data: blob:; font-src https://*.engagelab.com data:; connect-src https://*.engagelab.com; frame-src https://*.engagelab.com; form-action 'none'; frame-ancestors 'none'",
  aliyun:
    "default-src 'none'; script-src 'unsafe-inline' https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com; style-src 'unsafe-inline' https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com; img-src https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com data: blob:; font-src https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com data:; connect-src https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com; frame-src https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com; form-action 'none'; frame-ancestors 'none'"
};

const SITE_ORIGINS: Record<CustomLoginSite, string> = {
  linuxdo: new URL(LINUXDO_URL).origin,
  nodeseek: new URL(NODESEEK_URL).origin,
  yaohuo: new URL(YAOHUO_URL).origin
};

const STAGE2_FETCH_TIMEOUT_MS = 25_000;
const YAOHUO_TIP_EXCLUDED_ANCESTORS =
  '.bbscontent, .recontent, .post-content, .list-reply, .listdata, .modern-list-item, blockquote, article, .quote';

const SAFE_TOKEN_PATTERN = /^[0-9a-zA-Z_-]{6,128}$/;

function safeInjectedJson(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtmlAttribute(value: string) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function requireSafeIdentifier(value: string, label: string) {
  const trimmed = String(value || '').trim();
  if (!SAFE_TOKEN_PATTERN.test(trimmed)) {
    throw new Error(`Invalid custom login ${label}`);
  }
  return trimmed;
}

function hasCleanHttpsOrigin(parsed: URL) {
  if (parsed.protocol !== 'https:' || parsed.username || parsed.port) return false;
  const authorityMatch = parsed.href.match(/^https:\/\/([^/?#]+)/i);
  if (!authorityMatch) return false;
  const authority = authorityMatch[1];
  if (authority.includes('@') || authority.includes(':')) return false;
  return parsed.origin.toLowerCase() === `https://${authority.toLowerCase()}`;
}

export function getCustomLoginSiteOrigin(site: CustomLoginSite): string {
  return SITE_ORIGINS[site];
}

export function getStage1CspFrameSrc(provider: Stage1CaptchaProvider): string {
  return STAGE1_FRAME_SRC_DIRECTIVES[provider];
}

export function getStage1ContentSecurityPolicy(provider: Stage1CaptchaProvider): string {
  return STAGE1_CSPS[provider];
}

export function getStage1AllowedSubframeOrigins(provider: Stage1CaptchaProvider): readonly string[] {
  return STAGE1_SUBFRAME_ORIGINS[provider];
}

export function computeTurnstileScale(containerWidth?: number): number {
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return 1;
  }
  if (containerWidth >= 304) return 1;
  return Number(Math.max(0.72, Math.min(1, containerWidth / 304)).toFixed(4));
}

export function computeHCaptchaSize(containerWidth?: number): 'compact' | 'normal' {
  if (
    typeof containerWidth === 'number' &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0 &&
    containerWidth < 304
  ) {
    return 'compact';
  }
  return 'normal';
}

export function computeAliyunCaptchaRem(containerWidth?: number): number {
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return 1;
  }
  if (containerWidth >= 380) return 1;
  return Number(Math.max(0.8, Math.min(1, (containerWidth - 24) / 344)).toFixed(3));
}

export function isStage1CaptchaPayloadExpired(payload: Stage1CaptchaPayload, now = Date.now()): boolean {
  const ttlMs =
    payload.provider === 'engagelab'
      ? STAGE1_CAPTCHA_DEFAULTS.engagelab.clientTtlMs
      : payload.provider === 'aliyun'
        ? STAGE1_CAPTCHA_DEFAULTS.aliyun.clientTtlMs
        : payload.provider === 'hcaptcha'
          ? STAGE1_CAPTCHA_DEFAULTS.hcaptcha.clientTtlMs
          : STAGE1_CAPTCHA_DEFAULTS.turnstile.clientTtlMs;
  return now - payload.obtainedAt >= ttlMs;
}

export function isTrustedCustomLoginMessageOrigin(site: CustomLoginSite, nativeUrl: string): boolean {
  try {
    const parsed = new URL(nativeUrl);
    return hasCleanHttpsOrigin(parsed) && parsed.origin === getCustomLoginSiteOrigin(site);
  } catch {
    return false;
  }
}

export function validateSameOriginRedirectUrl(
  site: CustomLoginSite,
  rawUrl: string,
  expectedPathname?: string
): string | null {
  try {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) return null;
    const base = getCustomLoginSiteOrigin(site);
    const parsed = new URL(trimmed, `${base}/`);
    if (!hasCleanHttpsOrigin(parsed) || parsed.origin !== base) return null;
    if (expectedPathname && parsed.pathname.toLowerCase() !== expectedPathname.toLowerCase()) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function stage1HtmlDocument(csp: string, bodyStyles: string, bodyMarkup: string, scriptBody: string) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(csp)}" />
<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow-x: hidden; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
${bodyStyles}
</style>
</head>
<body>
${bodyMarkup}
<script>
${scriptBody}
</script>
</body>
</html>`;
}

function buildTurnstileStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const siteKey =
    options.siteKey?.trim() ||
    (options.site === 'yaohuo'
      ? STAGE1_CAPTCHA_DEFAULTS.turnstile.yaohuoSiteKey
      : STAGE1_CAPTCHA_DEFAULTS.turnstile.nodeseekSiteKey);
  const action =
    options.action?.trim() || (options.site === 'yaohuo' ? STAGE1_CAPTCHA_DEFAULTS.turnstile.yaohuoAction : undefined);
  const theme = options.theme ?? 'light';
  const language = options.locale?.trim() || STAGE1_CAPTCHA_DEFAULTS.turnstile.language;
  const scale = computeTurnstileScale(options.containerWidth);
  const csp = getStage1ContentSecurityPolicy('turnstile');

  const bodyStyles = `
body { display: flex; align-items: flex-start; justify-content: center; }
#turnstile-wrap { width: 100%; display: flex; justify-content: center; transform: scale(${scale}); transform-origin: top center; }
#turnstile-slot { min-width: 300px; min-height: 65px; display: flex; justify-content: center; align-items: center; }`;

  const scriptBody = `
(() => {
  if (window.top !== window || !window.ReactNativeWebView) return;
  const site = ${safeInjectedJson(options.site)};
  const provider = 'turnstile';
  const nonce = ${safeInjectedJson(safeNonce)};
  const sitekey = ${safeInjectedJson(siteKey)};
  const action = ${safeInjectedJson(action || null)};
  const theme = ${safeInjectedJson(theme)};
  const language = ${safeInjectedJson(language)};
  const slowMs = ${STAGE1_CAPTCHA_DEFAULTS.turnstile.slowNoticeMs};
  const timeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.turnstile.timeoutMs};
  let widgetId = null;
  let cleaned = false;
  let slowTimer = null;
  let timeoutTimer = null;

  const post = (payload) => {
    if (cleaned || !window.ReactNativeWebView) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({ site, provider, nonce, ...payload }));
  };
  const clearTimers = () => {
    if (slowTimer !== null) { clearTimeout(slowTimer); slowTimer = null; }
    if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
  };
  const armTimers = () => {
    clearTimers();
    slowTimer = setTimeout(() => {
      if (!cleaned) post({ type: 'stage1-status', status: 'slow' });
    }, slowMs);
    timeoutTimer = setTimeout(() => {
      if (!cleaned) {
        post({ type: 'stage1-error', reason: 'load-timeout', message: 'Cloudflare 人机验证超时，请重试或切换其他方式。' });
      }
    }, timeoutMs);
  };
  const renderWidget = () => {
    if (cleaned || !window.turnstile || typeof window.turnstile.render !== 'function') return;
    const slot = document.getElementById('turnstile-slot');
    if (!slot) return;
    try {
      slot.innerHTML = '';
      const params = {
        sitekey,
        theme,
        size: 'flexible',
        language,
        callback: (token) => {
          if (cleaned || typeof token !== 'string' || !token.trim()) return;
          clearTimers();
          post({ type: 'stage1-token', token: token.trim(), obtainedAt: Date.now() });
        },
        'expired-callback': () => {
          post({ type: 'stage1-expired' });
        },
        'timeout-callback': () => {
          clearTimers();
          post({ type: 'stage1-error', reason: 'verify-timeout', message: '人机验证已超时，请重试。' });
        },
        'error-callback': (code) => {
          clearTimers();
          post({
            type: 'stage1-error',
            reason: 'widget-error',
            code: code != null ? String(code) : undefined,
            message: '人机验证加载失败，请重试。'
          });
        }
      };
      if (action) params.action = action;
      widgetId = window.turnstile.render(slot, params);
      clearTimers();
      post({ type: 'stage1-status', status: 'ready' });
    } catch {
      clearTimers();
      post({ type: 'stage1-error', reason: 'sdk-error', message: '人机验证初始化失败，请重试。' });
    }
  };
  window.__wzTurnstileReset = () => {
    if (cleaned) return;
    if (window.turnstile && widgetId !== null && typeof window.turnstile.reset === 'function') {
      try {
        window.turnstile.reset(widgetId);
        return;
      } catch {}
    }
    armTimers();
    renderWidget();
  };
  window.__wzCaptchaCleanup = () => {
    cleaned = true;
    clearTimers();
    if (window.turnstile && widgetId !== null && typeof window.turnstile.remove === 'function') {
      try { window.turnstile.remove(widgetId); } catch {}
    }
    widgetId = null;
  };
  window.addEventListener('pagehide', window.__wzCaptchaCleanup, { once: true });
  window.__wzTurnstileOnLoad = () => renderWidget();
  post({ type: 'stage1-status', status: 'loading' });
  armTimers();
  if (window.turnstile && typeof window.turnstile.render === 'function') {
    renderWidget();
    return;
  }
  const script = document.createElement('script');
  script.src = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.turnstile.scriptUrl)};
  script.async = true;
  script.defer = true;
  script.onerror = () => {
    clearTimers();
    post({ type: 'stage1-error', reason: 'sdk-error', message: 'Cloudflare 验证脚本加载失败，请检查网络或切换验证方式。' });
  };
  document.head.appendChild(script);
})();`;

  return stage1HtmlDocument(
    csp,
    bodyStyles,
    '<div id="turnstile-wrap"><div id="turnstile-slot"></div></div>',
    scriptBody
  );
}

function buildHCaptchaStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const siteKey = options.siteKey?.trim() || STAGE1_CAPTCHA_DEFAULTS.hcaptcha.linuxdoSiteKey;
  const theme = options.theme ?? 'light';
  const size = computeHCaptchaSize(options.containerWidth);
  const csp = getStage1ContentSecurityPolicy('hcaptcha');

  const bodyStyles = `
body { display: flex; align-items: center; justify-content: center; padding: 16px 0; box-sizing: border-box; }
#hcaptcha-slot { display: flex; justify-content: center; align-items: center; }`;

  const scriptBody = `
(() => {
  if (window.top !== window || !window.ReactNativeWebView) return;
  const site = ${safeInjectedJson(options.site)};
  const provider = 'hcaptcha';
  const nonce = ${safeInjectedJson(safeNonce)};
  const sitekey = ${safeInjectedJson(siteKey)};
  const theme = ${safeInjectedJson(theme)};
  const size = ${safeInjectedJson(size)};
  const timeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.hcaptcha.timeoutMs};
  let widgetId = null;
  let settled = false;
  let timeoutTimer = null;

  const post = (payload) => {
    if (!window.ReactNativeWebView) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({ site, provider, nonce, ...payload }));
  };
  const clearTimers = () => {
    if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
  };
  const cleanup = () => {
    settled = true;
    clearTimers();
    if (window.hcaptcha && widgetId !== null && typeof window.hcaptcha.remove === 'function') {
      try { window.hcaptcha.remove(widgetId); } catch {}
    }
    widgetId = null;
  };
  window.__wzCaptchaCleanup = cleanup;
  window.addEventListener('pagehide', cleanup, { once: true });

  timeoutTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    post({ type: 'stage1-error', reason: 'verify-timeout', message: 'hCaptcha 人机验证超时，请重试。' });
  }, timeoutMs);

  window.__wzHCaptchaOnLoad = () => {
    if (settled || !window.hcaptcha || typeof window.hcaptcha.render !== 'function') return;
    const slot = document.getElementById('hcaptcha-slot');
    if (!slot) return;
    try {
      widgetId = window.hcaptcha.render(slot, {
        sitekey,
        theme,
        size,
        callback: (token) => {
          if (settled || typeof token !== 'string' || !token.trim()) return;
          settled = true;
          clearTimers();
          post({ type: 'stage1-token', token: token.trim(), obtainedAt: Date.now() });
        },
        'expired-callback': () => {
          if (settled) return;
          post({ type: 'stage1-expired' });
        },
        'open-callback': () => {
          if (!settled) post({ type: 'stage1-challenge', open: true });
        },
        'close-callback': () => {
          if (!settled) post({ type: 'stage1-challenge', open: false });
        },
        'error-callback': (code) => {
          if (settled) return;
          settled = true;
          clearTimers();
          post({
            type: 'stage1-error',
            reason: 'widget-error',
            code: code != null ? String(code) : undefined,
            message: 'hCaptcha 验证失败，请重试。'
          });
        }
      });
      post({ type: 'stage1-status', status: 'ready' });
    } catch {
      if (settled) return;
      settled = true;
      clearTimers();
      post({ type: 'stage1-error', reason: 'sdk-error', message: 'hCaptcha 初始化失败，请重试。' });
    }
  };

  post({ type: 'stage1-status', status: 'loading' });
  if (window.hcaptcha && typeof window.hcaptcha.render === 'function') {
    window.__wzHCaptchaOnLoad();
    return;
  }
  const script = document.createElement('script');
  script.src = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.hcaptcha.scriptUrl)};
  script.async = true;
  script.defer = true;
  script.onerror = () => {
    if (settled) return;
    settled = true;
    clearTimers();
    post({ type: 'stage1-error', reason: 'sdk-error', message: 'hCaptcha 脚本加载失败，请检查网络后重试。' });
  };
  document.head.appendChild(script);
})();`;

  return stage1HtmlDocument(csp, bodyStyles, '<div id="hcaptcha-slot"></div>', scriptBody);
}

function buildEngageLabStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const captchaId = options.siteKey?.trim() || STAGE1_CAPTCHA_DEFAULTS.engagelab.captchaId;
  const csp = getStage1ContentSecurityPolicy('engagelab');

  const bodyStyles = `
body { display: flex; align-items: center; justify-content: center; }
#engagelab-slot { width: 100%; min-height: 60px; }`;

  const scriptBody = `
(() => {
  if (window.top !== window || !window.ReactNativeWebView) return;
  const site = ${safeInjectedJson(options.site)};
  const provider = 'engagelab';
  const nonce = ${safeInjectedJson(safeNonce)};
  const captchaId = ${safeInjectedJson(captchaId)};
  const apiServers = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.engagelab.apiServers)};
  const staticServers = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.engagelab.staticServers)};
  const sdkTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.engagelab.sdkTimeoutMs};
  const readyTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.engagelab.readyTimeoutMs};
  const verifyTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.engagelab.verifyTimeoutMs};
  let captchaObj = null;
  let settled = false;
  let sdkTimer = null;
  let readyTimer = null;
  let verifyTimer = null;

  const post = (payload) => {
    if (!window.ReactNativeWebView) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({ site, provider, nonce, ...payload }));
  };
  const clearTimers = () => {
    if (sdkTimer !== null) { clearTimeout(sdkTimer); sdkTimer = null; }
    if (readyTimer !== null) { clearTimeout(readyTimer); readyTimer = null; }
    if (verifyTimer !== null) { clearTimeout(verifyTimer); verifyTimer = null; }
  };
  const destroyInstance = () => {
    clearTimers();
    if (captchaObj && typeof captchaObj.destroy === 'function') {
      try { captchaObj.destroy(); } catch {}
    }
    captchaObj = null;
  };
  window.__wzCaptchaCleanup = () => {
    settled = true;
    destroyInstance();
  };
  window.addEventListener('pagehide', window.__wzCaptchaCleanup, { once: true });

  const fail = (reason, message) => {
    if (settled) return;
    settled = true;
    destroyInstance();
    post({ type: 'stage1-error', reason, message });
  };

  const initEngageLab = () => {
    if (settled) return;
    if (sdkTimer !== null) { clearTimeout(sdkTimer); sdkTimer = null; }
    if (typeof window.initGeetest !== 'function') {
      fail('sdk-error', 'EngageLab 验证组件不可用，请切换其他验证方式。');
      return;
    }
    readyTimer = setTimeout(() => {
      fail('ready-timeout', 'EngageLab 验证初始化超时，请重试或切换其他验证方式。');
    }, readyTimeoutMs);
    try {
      window.initGeetest(
        {
          captchaId,
          apiServers,
          staticServers,
          product: 'bind',
          language: 'zh'
        },
        (instance) => {
          if (settled) {
            if (instance && typeof instance.destroy === 'function') {
              try { instance.destroy(); } catch {}
            }
            return;
          }
          captchaObj = instance;
          if (typeof instance.onReady === 'function') {
            instance.onReady(() => {
              if (settled) return;
              if (readyTimer !== null) { clearTimeout(readyTimer); readyTimer = null; }
              post({ type: 'stage1-status', status: 'ready' });
              verifyTimer = setTimeout(() => {
                fail('verify-timeout', 'EngageLab 人机验证超时，请重试。');
              }, verifyTimeoutMs);
              if (typeof instance.showCaptcha === 'function') {
                instance.showCaptcha();
              } else if (typeof instance.showBox === 'function') {
                instance.showBox();
              }
            });
          }
          if (typeof instance.onSuccess === 'function') {
            instance.onSuccess((result) => {
              if (settled) return;
              const hasResultFields = Boolean(
                result && typeof result === 'object' && typeof result.lot_number === 'string'
              );
              const validate = hasResultFields
                ? result
                : (typeof instance.getValidate === 'function' ? instance.getValidate() : null);
              if (
                validate &&
                typeof validate.lot_number === 'string' && validate.lot_number.trim() &&
                typeof validate.captcha_output === 'string' && validate.captcha_output.trim() &&
                typeof validate.pass_token === 'string' && validate.pass_token.trim() &&
                typeof validate.gen_time === 'string' && validate.gen_time.trim()
              ) {
                settled = true;
                destroyInstance();
                post({
                  type: 'stage1-token',
                  lotNumber: validate.lot_number.trim(),
                  captchaOutput: validate.captcha_output.trim(),
                  passToken: validate.pass_token.trim(),
                  genTime: validate.gen_time.trim(),
                  obtainedAt: Date.now()
                });
              } else {
                fail('verify-failed', 'EngageLab 验证结果无效，请重试。');
              }
            });
          }
          if (typeof instance.onClose === 'function') {
            instance.onClose(() => {
              if (settled) return;
              settled = true;
              destroyInstance();
              post({ type: 'stage1-close', reason: 'userDismiss' });
            });
          }
          if (typeof instance.onError === 'function') {
            instance.onError(() => {
              fail('widget-error', 'EngageLab 验证服务异常，请重试或切换其他验证方式。');
            });
          }
        }
      );
    } catch {
      fail('sdk-error', 'EngageLab 验证初始化失败，请重试。');
    }
  };

  post({ type: 'stage1-status', status: 'loading' });
  sdkTimer = setTimeout(() => {
    fail('load-timeout', 'EngageLab 验证脚本加载超时，请检查网络或切换其他验证方式。');
  }, sdkTimeoutMs);

  if (typeof window.initGeetest === 'function') {
    initEngageLab();
    return;
  }
  const script = document.createElement('script');
  script.src = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.engagelab.scriptUrl)};
  script.async = true;
  script.onload = () => initEngageLab();
  script.onerror = () => {
    fail('sdk-error', 'EngageLab 验证脚本加载失败，请检查网络或切换其他验证方式。');
  };
  document.head.appendChild(script);
})();`;

  return stage1HtmlDocument(csp, bodyStyles, '<div id="engagelab-slot"></div>', scriptBody);
}

function buildAliyunStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const sceneId = options.siteKey?.trim() || STAGE1_CAPTCHA_DEFAULTS.aliyun.sceneId;
  const rem = computeAliyunCaptchaRem(options.containerWidth);
  const csp = getStage1ContentSecurityPolicy('aliyun');

  // Keep Aliyun Captcha 2.0 bitmap colors unmodified in dark mode (never apply filter: invert).
  const bodyStyles = `
body { display: flex; align-items: center; justify-content: center; color-scheme: light; }
#aliyun-captcha-element { color-scheme: light; filter: none !important; }
#aliyun-captcha-btn { display: none; }`;

  const scriptBody = `
(() => {
  if (window.top !== window || !window.ReactNativeWebView) return;
  const site = ${safeInjectedJson(options.site)};
  const provider = 'aliyun';
  const nonce = ${safeInjectedJson(safeNonce)};
  const sceneId = ${safeInjectedJson(sceneId)};
  const region = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.aliyun.region)};
  const prefix = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.aliyun.prefix)};
  const rem = ${safeInjectedJson(rem)};
  const showDelayMs = ${STAGE1_CAPTCHA_DEFAULTS.aliyun.showDelayMs};
  const loadTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.aliyun.loadTimeoutMs};
  let instance = null;
  let settled = false;
  let loadTimer = null;
  let showTimer = null;

  const post = (payload) => {
    if (!window.ReactNativeWebView) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({ site, provider, nonce, ...payload }));
  };
  const clearTimers = () => {
    if (loadTimer !== null) { clearTimeout(loadTimer); loadTimer = null; }
    if (showTimer !== null) { clearTimeout(showTimer); showTimer = null; }
  };
  const hideInstance = () => {
    if (instance && typeof instance.hide === 'function') {
      try { instance.hide(); } catch {}
    }
  };
  window.__wzCaptchaCleanup = () => {
    settled = true;
    clearTimers();
    hideInstance();
    instance = null;
  };
  window.addEventListener('pagehide', window.__wzCaptchaCleanup, { once: true });

  const initAliyun = () => {
    if (settled) return;
    if (typeof window.initAliyunCaptcha !== 'function') {
      settled = true;
      clearTimers();
      post({ type: 'stage1-error', reason: 'sdk-error', message: '阿里云验证组件不可用，请切换其他验证方式。' });
      return;
    }
    try {
      window.initAliyunCaptcha({
        SceneId: sceneId,
        mode: 'popup',
        element: '#aliyun-captcha-element',
        button: '#aliyun-captcha-btn',
        success: (param) => {
          if (settled) return;
          const normalized =
            param == null
              ? ''
              : typeof param === 'string'
                ? param
                : JSON.stringify(param);
          if (!normalized || !normalized.trim()) {
            post({ type: 'stage1-error', reason: 'verify-failed', message: '阿里云验证参数为空，请重试。' });
            return;
          }
          settled = true;
          clearTimers();
          hideInstance();
          post({
            type: 'stage1-token',
            captchaVerifyParam: normalized,
            obtainedAt: Date.now()
          });
        },
        fail: () => {
          if (settled) return;
          post({
            type: 'stage1-error',
            reason: 'verify-failed',
            message: '阿里云人机验证未通过，请重试或切换其他验证方式。'
          });
        },
        getInstance: (captchaInstance) => {
          if (settled) {
            if (captchaInstance && typeof captchaInstance.hide === 'function') {
              try { captchaInstance.hide(); } catch {}
            }
            return;
          }
          instance = captchaInstance;
          if (loadTimer !== null) { clearTimeout(loadTimer); loadTimer = null; }
          post({ type: 'stage1-status', status: 'ready' });
          showTimer = setTimeout(() => {
            showTimer = null;
            if (!settled && instance && typeof instance.show === 'function') {
              instance.show();
            }
          }, showDelayMs);
        },
        onError: () => {
          if (settled) return;
          settled = true;
          clearTimers();
          post({
            type: 'stage1-error',
            reason: 'sdk-error',
            message: '阿里云验证组件加载失败，请检查网络或切换其他验证方式。'
          });
        },
        onClose: (reason) => {
          if (settled) return;
          if (!reason || reason === 'userDismiss') {
            settled = true;
            clearTimers();
            post({ type: 'stage1-close', reason: 'userDismiss' });
          }
        },
        slideStyle: {
          width: ${STAGE1_CAPTCHA_DEFAULTS.aliyun.slideWidth},
          height: ${STAGE1_CAPTCHA_DEFAULTS.aliyun.slideHeight}
        },
        language: 'cn',
        rem
      });
    } catch {
      if (settled) return;
      settled = true;
      clearTimers();
      post({ type: 'stage1-error', reason: 'sdk-error', message: '阿里云验证初始化失败，请重试。' });
    }
  };

  window.AliyunCaptchaConfig = { region, prefix };
  post({ type: 'stage1-status', status: 'loading' });
  loadTimer = setTimeout(() => {
    if (settled || instance) return;
    settled = true;
    clearTimers();
    post({
      type: 'stage1-error',
      reason: 'load-timeout',
      message: '阿里云验证组件加载超时，请重试或切换其他验证方式。'
    });
  }, loadTimeoutMs);

  if (typeof window.initAliyunCaptcha === 'function') {
    initAliyun();
    return;
  }
  const script = document.createElement('script');
  script.src = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.aliyun.scriptUrl)};
  script.async = true;
  script.onload = () => initAliyun();
  script.onerror = () => {
    if (settled) return;
    settled = true;
    clearTimers();
    post({
      type: 'stage1-error',
      reason: 'sdk-error',
      message: '阿里云验证脚本加载失败，请检查网络或切换其他验证方式。'
    });
  };
  document.head.appendChild(script);
})();`;

  return stage1HtmlDocument(
    csp,
    bodyStyles,
    '<div id="aliyun-captcha-element"></div><button type="button" id="aliyun-captcha-btn"></button>',
    scriptBody
  );
}

export function buildStage1CaptchaHtml(options: Stage1CaptchaHtmlOptions): string {
  switch (options.provider) {
    case 'turnstile':
      return buildTurnstileStage1Html(options);
    case 'hcaptcha':
      return buildHCaptchaStage1Html(options);
    case 'engagelab':
      return buildEngageLabStage1Html(options);
    case 'aliyun':
      return buildAliyunStage1Html(options);
  }
}

export function buildStage1TurnstileResetScript(): string {
  return '(() => { if (typeof window.__wzTurnstileReset === "function") window.__wzTurnstileReset(); })(); true;';
}

export function buildStage1CleanupScript(): string {
  return '(() => { if (typeof window.__wzCaptchaCleanup === "function") window.__wzCaptchaCleanup(); })(); true;';
}

export function buildStage2ShellHtml(site: CustomLoginSite, attemptId: string): string {
  const safeAttemptId = requireSafeIdentifier(attemptId, 'attemptId');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(STAGE2_STRICT_CSP)}" />
</head>
<body>
<script>
(() => {
  if (window.top !== window || !window.ReactNativeWebView) return;
  window.ReactNativeWebView.postMessage(JSON.stringify({
    type: 'stage2-ready',
    site: ${safeInjectedJson(site)},
    attemptId: ${safeInjectedJson(safeAttemptId)}
  }));
})();
</script>
</body>
</html>`;
}

function stage2CommonPreamble(site: CustomLoginSite, attemptId: string) {
  const safeAttemptId = requireSafeIdentifier(attemptId, 'attemptId');
  const expectedOrigin = getCustomLoginSiteOrigin(site);
  return `
  if (window.top !== window || !window.ReactNativeWebView) return;
  const site = ${safeInjectedJson(site)};
  const attemptId = ${safeInjectedJson(safeAttemptId)};
  const expectedOrigin = ${safeInjectedJson(expectedOrigin)};
  if (window.__WZ_STAGE2_EXECUTED_ATTEMPT__ === attemptId) return;
  window.__WZ_STAGE2_EXECUTED_ATTEMPT__ = attemptId;
  let posted = false;
  const post = (payload) => {
    if (posted || !window.ReactNativeWebView) return;
    posted = true;
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'stage2-result', site, attemptId, ...payload }));
  };
  if (String(location.origin || '') !== expectedOrigin) {
    post({ outcome: 'uncertain', writeSent: false, reason: 'unexpected-origin', message: '登录提交来源不匹配。' });
    return;
  }
  const fetchWithTimeout = async (url, init) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), ${STAGE2_FETCH_TIMEOUT_MS}) : null;
    try {
      return await fetch(url, controller ? { ...init, signal: controller.signal } : init);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
  const isCloudflareChallengeBody = (response, text) => {
    if (String(response.headers?.get?.('cf-mitigated') || '').trim().toLowerCase() === 'challenge') return true;
    const mime = response.headers?.get?.('content-type') || '';
    if (mime && !/html/i.test(mime)) return false;
    const body = String(text || '').trimStart();
    return body.startsWith('<') && (/<(?:form|div)\\b[^>]*\\bid=["'](?:challenge-form|cf-challenge-running|challenge-stage)["']/i.test(body) ||
      /<script\\b[^>]*>[\\s\\S]*?window\\._cf_chl_opt\\s*=/i.test(body) ||
      (response.status >= 400 && /<title[^>]*>\\s*(?:just a moment|checking your browser|请稍候)[. …！!]*<\\/title>/i.test(body)));
  };`;
}

function discourseSessionResponseParserJs() {
  return `
  const handleDiscourseSessionResponse = async (res) => {
    const rawText = await res.text().catch(() => '');
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    if (res.status === 200 && data && typeof data === 'object') {
      if (data.user && data.user.id != null && typeof data.user.username === 'string' && data.user.username.trim()) {
        post({
          outcome: 'discourse-session',
          writeSent: true,
          userId: String(data.user.id).trim(),
          username: data.user.username.trim()
        });
        return;
      }
      if (typeof data.reason === 'string' && data.reason.startsWith('invalid_second_factor')) {
        post({
          outcome: 'require-2fa',
          writeSent: true,
          reason: data.reason,
          error: typeof data.error === 'string' ? data.error.trim() : undefined,
          totpEnabled: typeof data.totp_enabled === 'boolean' ? data.totp_enabled : undefined,
          backupEnabled: typeof data.backup_enabled === 'boolean' ? data.backup_enabled : undefined,
          securityKeyEnabled: Boolean(data.security_key_enabled),
          hCaptchaTempExpiresAt: Date.now() + 120000
        });
        return;
      }
      if (typeof data.error === 'string' && data.error.trim()) {
        post({
          outcome: 'rejected',
          writeSent: true,
          message: data.error.trim(),
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          status: res.status
        });
        return;
      }
      post({ outcome: 'uncertain', writeSent: true, reason: 'unexpected-json', status: res.status });
      return;
    }
    if (/bad csrf/i.test(rawText)) {
      post({ outcome: 'uncertain', writeSent: true, reason: 'bad-csrf', status: res.status });
      return;
    }
    if (isCloudflareChallengeBody(res, rawText)) {
      post({ outcome: 'uncertain', writeSent: true, reason: 'cf-challenge', status: res.status });
      return;
    }
    post({ outcome: 'uncertain', writeSent: true, reason: data ? 'http-error' : 'non-json', status: res.status });
  };`;
}

export function buildLinuxDoCredentialSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  hcaptchaToken: string
): string {
  return `(() => {
${stage2CommonPreamble('linuxdo', attemptId)}
${discourseSessionResponseParserJs()}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const hcaptchaToken = ${safeInjectedJson(hcaptchaToken)};
  (async () => {
    let writeSent = false;
    try {
      const csrfRes = await fetchWithTimeout('/session/csrf', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
      });
      const csrfText = await csrfRes.text().catch(() => '');
      let csrfJson = null;
      try { csrfJson = csrfText ? JSON.parse(csrfText) : null; } catch { csrfJson = null; }
      const csrfToken = csrfJson && typeof csrfJson.csrf === 'string' ? csrfJson.csrf.trim() : '';
      if (!csrfRes.ok || !csrfToken) {
        if (isCloudflareChallengeBody(csrfRes, csrfText)) {
          post({
            outcome: 'redirect-legacy',
            writeSent: false,
            reason: 'cf-challenge',
            status: csrfRes.status,
            message: '站点触发安全校验，请先完成验证后重新点击登录。'
          });
          return;
        }
        post({ outcome: 'uncertain', writeSent: false, reason: 'csrf-unavailable', status: csrfRes.status });
        return;
      }

      const captchaBody = new URLSearchParams({ token: hcaptchaToken }).toString();
      const captchaHeaders = {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
        'X-CSRF-Token': csrfToken,
        'X-Requested-With': 'XMLHttpRequest'
      };
      let captchaRes = await fetchWithTimeout('/captcha/hcaptcha/create.json', {
        method: 'POST',
        credentials: 'include',
        headers: captchaHeaders,
        body: captchaBody
      });
      if (captchaRes.status === 404) {
        captchaRes = await fetchWithTimeout('/hcaptcha/create.json', {
          method: 'POST',
          credentials: 'include',
          headers: captchaHeaders,
          body: captchaBody
        });
      }
      const captchaText = await captchaRes.text().catch(() => '');
      let captchaJson = null;
      try { captchaJson = captchaText ? JSON.parse(captchaText) : null; } catch { captchaJson = null; }
      const captchaSoftFailed =
        Boolean(captchaJson && typeof captchaJson === 'object' && (captchaJson.failed === 'FAILED' || typeof captchaJson.error === 'string' && captchaJson.error.trim()));
      if (!captchaRes.ok || captchaSoftFailed) {
        if (isCloudflareChallengeBody(captchaRes, captchaText)) {
          post({
            outcome: 'redirect-legacy',
            writeSent: false,
            reason: 'cf-challenge',
            status: captchaRes.status,
            message: '人机验证提交时触发安全校验，请完成后重试。'
          });
          return;
        }
        const captchaError =
          (captchaJson && typeof captchaJson.error === 'string' && captchaJson.error.trim()) ||
          (captchaJson && Array.isArray(captchaJson.errors) && typeof captchaJson.errors[0] === 'string' && captchaJson.errors[0].trim());
        if (captchaError) {
          post({ outcome: 'rejected', writeSent: false, message: captchaError, status: captchaRes.status });
          return;
        }
        post({ outcome: 'uncertain', writeSent: false, reason: 'hcaptcha-create-failed', status: captchaRes.status });
        return;
      }

      const bodyParams = new URLSearchParams();
      bodyParams.set('login', account);
      bodyParams.set('password', secret);
      writeSent = true;
      const sessionRes = await fetchWithTimeout('/session.json', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
          'X-CSRF-Token': csrfToken,
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: bodyParams.toString()
      });
      await handleDiscourseSessionResponse(sessionRes);
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error',
        message: String((error && error.message) || '')
      });
    }
  })();
})();
true;`;
}

export function buildLinuxDoTwoFactorSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  secondFactorToken: string,
  secondFactorMethod: DiscourseSecondFactorMethod
): string {
  return `(() => {
${stage2CommonPreamble('linuxdo', attemptId)}
${discourseSessionResponseParserJs()}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const secondFactorToken = ${safeInjectedJson(secondFactorToken)};
  const secondFactorMethod = ${safeInjectedJson(String(secondFactorMethod))};
  (async () => {
    let writeSent = false;
    try {
      const csrfRes = await fetchWithTimeout('/session/csrf', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
      });
      const csrfText = await csrfRes.text().catch(() => '');
      let csrfJson = null;
      try { csrfJson = csrfText ? JSON.parse(csrfText) : null; } catch { csrfJson = null; }
      const csrfToken = csrfJson && typeof csrfJson.csrf === 'string' ? csrfJson.csrf.trim() : '';
      if (!csrfRes.ok || !csrfToken) {
        if (isCloudflareChallengeBody(csrfRes, csrfText)) {
          post({
            outcome: 'redirect-legacy',
            writeSent: false,
            reason: 'cf-challenge',
            status: csrfRes.status,
            message: '站点触发安全校验，请先完成验证后重新提交二步验证。'
          });
          return;
        }
        post({ outcome: 'uncertain', writeSent: false, reason: 'csrf-unavailable', status: csrfRes.status });
        return;
      }

      const bodyParams = new URLSearchParams();
      bodyParams.set('login', account);
      bodyParams.set('password', secret);
      bodyParams.set('second_factor_token', secondFactorToken);
      bodyParams.set('second_factor_method', secondFactorMethod);
      writeSent = true;
      const sessionRes = await fetchWithTimeout('/session.json', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
          'X-CSRF-Token': csrfToken,
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: bodyParams.toString()
      });
      await handleDiscourseSessionResponse(sessionRes);
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error',
        message: String((error && error.message) || '')
      });
    }
  })();
})();
true;`;
}

export function buildLinuxDoOtpRedeemScript(attemptId: string, otp: string): string {
  const safeOtp = String(otp || '').trim();
  if (!/^[0-9a-f]{16,256}$/i.test(safeOtp)) {
    throw new Error('Invalid LinuxDo OTP token format');
  }
  return `(() => {
${stage2CommonPreamble('linuxdo', attemptId)}
  const otpPath = '/session/otp/' + encodeURIComponent(${safeInjectedJson(safeOtp)});
  (async () => {
    let writeSent = false;
    try {
      const csrfRes = await fetchWithTimeout('/session/csrf', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
      });
      const csrfText = await csrfRes.text().catch(() => '');
      let csrfJson = null;
      try { csrfJson = csrfText ? JSON.parse(csrfText) : null; } catch { csrfJson = null; }
      const csrfToken = csrfJson && typeof csrfJson.csrf === 'string' ? csrfJson.csrf.trim() : '';
      if (!csrfRes.ok || !csrfToken) {
        if (isCloudflareChallengeBody(csrfRes, csrfText)) {
          post({
            outcome: 'redirect-legacy',
            writeSent: false,
            reason: 'cf-challenge',
            status: csrfRes.status,
            message: '浏览器授权兑换前触发安全校验，请先完成验证。'
          });
          return;
        }
        post({ outcome: 'uncertain', writeSent: false, reason: 'csrf-unavailable', status: csrfRes.status });
        return;
      }

      writeSent = true;
      const otpRes = await fetchWithTimeout(otpPath, {
        method: 'POST',
        credentials: 'include',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-CSRF-Token': csrfToken,
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: ''
      });
      if (otpRes.type === 'opaqueredirect') {
        post({ outcome: 'otp-redirected', writeSent: true });
        return;
      }
      const rawText = await otpRes.text().catch(() => '');
      if (/bad csrf/i.test(rawText)) {
        post({ outcome: 'uncertain', writeSent: true, reason: 'bad-csrf', status: otpRes.status });
        return;
      }
      if (isCloudflareChallengeBody(otpRes, rawText)) {
        post({ outcome: 'uncertain', writeSent: true, reason: 'cf-challenge', status: otpRes.status });
        return;
      }
      if (otpRes.status === 200) {
        let alertText = '';
        try {
          const doc = new DOMParser().parseFromString(rawText, 'text/html');
          const alertNode = doc.querySelector('.alert-error, .alert.alert-error, .alert-danger');
          alertText = alertNode ? String(alertNode.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        } catch {}
        if (alertText || /alert-error|invalid_token|one_time_password|失效|无效|过期|expired|invalid/i.test(rawText)) {
          post({
            outcome: 'rejected',
            writeSent: true,
            message: alertText || '浏览器授权一次性凭证已失效，请重新发起授权。',
            status: otpRes.status
          });
          return;
        }
        post({ outcome: 'uncertain', writeSent: true, reason: 'unexpected-html', status: otpRes.status });
        return;
      }
      post({ outcome: 'uncertain', writeSent: true, reason: 'http-error', status: otpRes.status });
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error',
        message: String((error && error.message) || '')
      });
    }
  })();
})();
true;`;
}

function nodeSeekSignInResponseHandlerJs() {
  return `
  const persistSecurityToken = (res, data) => {
    try {
      const fromHeader = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-security-token') : null;
      const fromBody =
        data && typeof data === 'object'
          ? (typeof data.security_token === 'string' && data.security_token.trim()) ||
            (typeof data.securityToken === 'string' && data.securityToken.trim()) ||
            ''
          : '';
      const nextToken = (fromBody || (typeof fromHeader === 'string' ? fromHeader.trim() : '')).trim();
      if (nextToken && window.localStorage) {
        window.localStorage.setItem('security_token', nextToken);
      }
    } catch {}
  };
  const handleNodeSeekResponse = async (res) => {
    const rawText = await res.text().catch(() => '');
    let data = null;
    try { data = rawText ? JSON.parse(rawText) : null; } catch { data = null; }
    persistSecurityToken(res, data);
    const bodyMessage = data && typeof data.message === 'string' ? data.message.trim() : '';
    const isHighRisk = /high risk action/i.test(bodyMessage) || /high risk action/i.test(rawText);
    if (res.status === 403 || isHighRisk) {
      post({
        outcome: 'redirect-legacy',
        writeSent: true,
        reason: 'nodeseek-risk-403',
        status: res.status,
        message: bodyMessage || 'NodeSeek 触发风控限制，请改用原站网页登录。'
      });
      return;
    }
    if (res.ok && data && typeof data === 'object') {
      if (data.success === true) {
        if (typeof data.redirect === 'string' && data.redirect.trim()) {
          try {
            const resolved = new URL(data.redirect.trim(), expectedOrigin + '/');
            if (resolved.origin === expectedOrigin && resolved.pathname.toLowerCase() === '/emailsignin.html') {
              post({
                outcome: 'redirect-legacy',
                writeSent: true,
                reason: 'nodeseek-email-signin',
                targetUrl: resolved.href,
                message: '需要完成邮箱验证，正在跳转验证页面。'
              });
              return;
            }
          } catch {}
        }
        if (data.need2FA === true && typeof data.otpSession === 'string' && data.otpSession.trim()) {
          post({
            outcome: 'require-2fa',
            writeSent: true,
            otpSession: data.otpSession.trim()
          });
          return;
        }
        post({ outcome: 'credential-submit', writeSent: true });
        return;
      }
      if (data.success === false) {
        post({
          outcome: 'rejected',
          writeSent: true,
          message: bodyMessage || '登录失败，请检查账号或密码后重试。',
          code: typeof data.code === 'string' ? data.code : undefined,
          status: res.status
        });
        return;
      }
      post({ outcome: 'uncertain', writeSent: true, reason: 'unexpected-json', status: res.status });
      return;
    }
    if (data && data.success === false && bodyMessage) {
      post({
        outcome: 'rejected',
        writeSent: true,
        message: bodyMessage,
        code: typeof data.code === 'string' ? data.code : undefined,
        status: res.status
      });
      return;
    }
    post({ outcome: 'uncertain', writeSent: true, reason: data ? 'http-error' : 'non-json', status: res.status });
  };`;
}

export function buildNodeSeekCredentialSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  turnstileToken: string
): string {
  return `(() => {
${stage2CommonPreamble('nodeseek', attemptId)}
${nodeSeekSignInResponseHandlerJs()}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const turnstileToken = ${safeInjectedJson(turnstileToken)};
  (async () => {
    let writeSent = false;
    try {
      let storedSecurityToken = '';
      try {
        storedSecurityToken = String((window.localStorage && window.localStorage.getItem('security_token')) || '').trim();
      } catch {}
      const payload = { username: account, password: secret };
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-captcha-token': turnstileToken,
        'x-captcha-source': 'turnstile'
      };
      if (storedSecurityToken) headers['x-security-token'] = storedSecurityToken;
      writeSent = true;
      const res = await fetchWithTimeout('/api/account/signIn', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(payload)
      });
      await handleNodeSeekResponse(res);
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error',
        message: String((error && error.message) || '')
      });
    }
  })();
})();
true;`;
}

export function buildNodeSeekTwoFactorSubmitScript(attemptId: string, otpSession: string, otpCode: string): string {
  return `(() => {
${stage2CommonPreamble('nodeseek', attemptId)}
${nodeSeekSignInResponseHandlerJs()}
  const otpSession = ${safeInjectedJson(otpSession)};
  const otpCode = ${safeInjectedJson(otpCode)};
  (async () => {
    let writeSent = false;
    try {
      let storedSecurityToken = '';
      try {
        storedSecurityToken = String((window.localStorage && window.localStorage.getItem('security_token')) || '').trim();
      } catch {}
      const payload = {
        otp_code: otpCode,
        otp_session: otpSession
      };
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      };
      if (storedSecurityToken) headers['x-security-token'] = storedSecurityToken;
      writeSent = true;
      const res = await fetchWithTimeout('/api/account/signIn', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(payload)
      });
      await handleNodeSeekResponse(res);
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error',
        message: String((error && error.message) || '')
      });
    }
  })();
})();
true;`;
}

function extractYaohuoUserIdFromHref(href: string): string | undefined {
  try {
    const parsed = new URL(href.replace(/&amp;/gi, '&'), `${SITE_ORIGINS.yaohuo}/`);
    const id = parsed.searchParams.get('touserid') || parsed.searchParams.get('id');
    return id && /^[1-9]\d*$/.test(id.trim()) ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function hasYaohuoContentSurfaceHtml(html: string): boolean {
  return (
    /class=["'][^"']*\b(?:bbscontent|listdata|line1|line2)\b/i.test(html) ||
    /href=["'][^"']*(?:\/bbs-|book_view)/i.test(html)
  );
}

function isYaohuoRiskVerificationHtml(html: string): boolean {
  if (hasYaohuoContentSurfaceHtml(html)) return false;
  return (
    /<title\b[^>]*>[^<]*(?:访问验证|请开启JavaScript并刷新该页|Just a moment)[^<]*<\/title>/i.test(html) ||
    /<script\b[^>]*(?:ImageCaptcha|Gocaptcha|CAPTCHA_CONFIG)[^>]*>/i.test(html) ||
    /<(?:form|input|img|iframe|div)\b[^>]*(?:id|class|name|src)=["'][^"']*(?:Gocaptcha|ImageCaptcha|cf-challenge-running|challenge-form)[^"']*["'][^>]*>/i.test(
      html
    )
  );
}

function parseYaohuoSelfNavUser(root: ReturnType<typeof parseHtml>): { userId?: string; username?: string } | null {
  for (const container of root.querySelectorAll('div.top2')) {
    const links = container.querySelectorAll('a[href]').map((link) => {
      const href = link.getAttribute('href') || '';
      try {
        return {
          path: new URL(href.replace(/&amp;/gi, '&'), `${SITE_ORIGINS.yaohuo}/`).pathname.toLowerCase(),
          text: elementText(link),
          userId: extractYaohuoUserIdFromHref(href)
        };
      } catch {
        return { path: '', text: elementText(link), userId: undefined };
      }
    });
    const hasNav =
      links.some((item) => item.path === '/myfile.aspx' && item.text === '我的地盘') &&
      links.some((item) => item.path === '/bbs/book_list_search.aspx' && item.text === '帖子') &&
      links.some((item) => item.path === '/bbs/messagelist.aspx' && item.text === '信箱');
    if (!hasNav) continue;
    const profiles = links.filter((item) => item.path === '/bbs/userinfo.aspx' && Boolean(item.userId));
    if (profiles.length === 0) continue;
    const chosen = profiles.find((item) => /^(?:空间|我的空间)$/.test(item.text)) ?? profiles[0];
    const cleanName = chosen.text && !/^(?:空间|我的空间)$/.test(chosen.text) ? chosen.text.trim() : undefined;
    return {
      userId: chosen.userId,
      ...(cleanName ? { username: cleanName } : {})
    };
  }
  return null;
}

export function classifyYaohuoLoginResponseHtml(html: string, finalUrl = ''): YaohuoHtmlClassification {
  const trimmed = String(html || '').trim();
  if (!trimmed) {
    return { outcome: 'uncertain', reason: 'empty-html' };
  }
  const root = parseHtml(trimmed);
  const hasLoginForm = Boolean(
    root.querySelector('form[name="login"] #logname[name="logname"]') &&
    root.querySelector('form[name="login"] input[name="logpass"]')
  );
  if (!hasLoginForm && isYaohuoRiskVerificationHtml(trimmed)) {
    return {
      outcome: 'redirect-legacy',
      reason: 'yaohuo-risk',
      message: '妖火触发访问验证，请改用原站网页登录完成验证。'
    };
  }

  const tipTexts = root
    .querySelectorAll('.tip')
    .filter((node) => !node.closest(YAOHUO_TIP_EXCLUDED_ANCESTORS))
    .map((node) => elementText(node).trim())
    .filter(Boolean);
  const tipText = tipTexts.find((text) => /登录成功/.test(text)) ?? tipTexts[0] ?? '';
  if (tipText && /登录成功/.test(tipText)) {
    return { outcome: 'credential-submit' };
  }

  const parsedUser = parseYaohuoSelfNavUser(root);
  if (parsedUser) {
    return {
      outcome: 'credential-submit',
      ...(parsedUser.userId ? { userId: parsedUser.userId } : {}),
      ...(parsedUser.username ? { username: parsedUser.username } : {})
    };
  }

  if (tipText) {
    return { outcome: 'rejected', message: tipText };
  }

  let leftLoginPath = false;
  if (finalUrl) {
    try {
      const parsedFinal = new URL(finalUrl, `${SITE_ORIGINS.yaohuo}/`);
      leftLoginPath =
        hasCleanHttpsOrigin(parsedFinal) &&
        parsedFinal.origin === SITE_ORIGINS.yaohuo &&
        parsedFinal.pathname.toLowerCase() !== '/waplogin.aspx';
    } catch {
      leftLoginPath = false;
    }
  }

  const visibleText = textContentFromHtml(trimmed);
  const hasLoginRequiredPrompt =
    !hasYaohuoContentSurfaceHtml(trimmed) &&
    (/身份失效了，请重新登录网站|请先登录网站/.test(trimmed) || /请先\s+登录/.test(visibleText));

  if (!hasLoginForm && !hasLoginRequiredPrompt && (leftLoginPath || /登录成功/.test(visibleText))) {
    return { outcome: 'credential-submit' };
  }

  return { outcome: 'uncertain', reason: hasLoginForm ? 'returned-to-login-form' : 'unclassified-html' };
}

export function buildYaohuoCredentialSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  engine: YaohuoCaptchaEngine,
  captchaPayload: TurnstileCaptchaPayload | EngageLabCaptchaPayload | AliyunCaptchaPayload
): string {
  const captchaFields =
    engine === 'cloudflare' && captchaPayload.provider === 'turnstile'
      ? {
          captchaProvider: 'cloudflare',
          'cf-turnstile-response': captchaPayload.token,
          aliyunCaptchaVerifyParam: '',
          elLotNumber: '',
          elCaptchaOutput: '',
          elPassToken: '',
          elGenTime: ''
        }
      : engine === 'engagelab' && captchaPayload.provider === 'engagelab'
        ? {
            captchaProvider: 'engagelab',
            elLotNumber: captchaPayload.lotNumber,
            elCaptchaOutput: captchaPayload.captchaOutput,
            elPassToken: captchaPayload.passToken,
            elGenTime: captchaPayload.genTime,
            aliyunCaptchaVerifyParam: '',
            'cf-turnstile-response': ''
          }
        : engine === 'aliyun' && captchaPayload.provider === 'aliyun'
          ? {
              captchaProvider: 'aliyun',
              aliyunCaptchaVerifyParam: captchaPayload.captchaVerifyParam,
              elLotNumber: '',
              elCaptchaOutput: '',
              elPassToken: '',
              elGenTime: '',
              'cf-turnstile-response': ''
            }
          : null;
  if (!captchaFields) {
    throw new Error(`Yaohuo engine "${engine}" does not match captcha payload provider "${captchaPayload.provider}"`);
  }

  return `(() => {
${stage2CommonPreamble('yaohuo', attemptId)}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const captchaFields = ${safeInjectedJson(captchaFields)};
  const tipExcludedSelector = ${safeInjectedJson(YAOHUO_TIP_EXCLUDED_ANCESTORS)};
  const hasContentSurface = (html) =>
    /class=["'][^"']*\\b(?:bbscontent|listdata|line1|line2)\\b/i.test(html) ||
    /href=["'][^"']*(?:\\/bbs-|book_view)/i.test(html);
  const isRiskPage = (html) =>
    !hasContentSurface(html) && (
      /<title\\b[^>]*>[^<]*(?:访问验证|请开启JavaScript并刷新该页|Just a moment)[^<]*<\\/title>/i.test(html) ||
      /<script\\b[^>]*(?:ImageCaptcha|Gocaptcha|CAPTCHA_CONFIG)[^>]*>/i.test(html) ||
      /<(?:form|input|img|iframe|div)\\b[^>]*(?:id|class|name|src)=["'][^"']*(?:Gocaptcha|ImageCaptcha|cf-challenge-running|challenge-form)[^"']*["'][^>]*>/i.test(html)
    );
  const parseSelfNav = (doc) => {
    const blocks = Array.from(doc.querySelectorAll('div.top2'));
    for (const block of blocks) {
      const links = Array.from(block.querySelectorAll('a[href]')).map((a) => {
        const href = String(a.getAttribute('href') || '');
        const text = String(a.textContent || '').replace(/\\s+/g, ' ').trim();
        try {
          const parsed = new URL(href.replace(/&amp;/gi, '&'), expectedOrigin + '/');
          const id = parsed.searchParams.get('touserid') || parsed.searchParams.get('id') || '';
          return { path: parsed.pathname.toLowerCase(), text, userId: /^[1-9]\\d*$/.test(id.trim()) ? id.trim() : '' };
        } catch {
          return { path: '', text, userId: '' };
        }
      });
      const hasNav =
        links.some((item) => item.path === '/myfile.aspx' && item.text === '我的地盘') &&
        links.some((item) => item.path === '/bbs/book_list_search.aspx' && item.text === '帖子') &&
        links.some((item) => item.path === '/bbs/messagelist.aspx' && item.text === '信箱');
      if (!hasNav) continue;
      const profiles = links.filter((item) => item.path === '/bbs/userinfo.aspx' && item.userId);
      if (!profiles.length) continue;
      const chosen = profiles.find((item) => /^(?:空间|我的空间)$/.test(item.text)) || profiles[0];
      const cleanName = chosen.text && !/^(?:空间|我的空间)$/.test(chosen.text) ? chosen.text : undefined;
      return { userId: chosen.userId, username: cleanName };
    }
    return null;
  };
  (async () => {
    let writeSent = false;
    try {
      const getRes = await fetchWithTimeout('/waplogin.aspx?siteid=1000', {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
      });
      if (!getRes.ok) {
        post({
          outcome: 'rejected',
          writeSent: false,
          reason: 'preflight-http-error',
          status: getRes.status,
          message: '妖火登录页返回 HTTP ' + getRes.status + '，本次未发送登录请求。'
        });
        return;
      }
      const getHtml = await getRes.text().catch(() => '');
      const getDoc = new DOMParser().parseFromString(getHtml, 'text/html');
      const form =
        getDoc.querySelector('form[name="login"]') ||
        Array.from(getDoc.querySelectorAll('form')).find((candidate) =>
          /waplogin\\.aspx/i.test(String(candidate.getAttribute('action') || ''))
        );
      if (!form) {
        if (isRiskPage(getHtml)) {
          post({
            outcome: 'redirect-legacy',
            writeSent: false,
            reason: 'yaohuo-risk',
            status: getRes.status,
            message: '妖火登录页触发访问验证，请改用原站网页登录。'
          });
          return;
        }
        post({ outcome: 'uncertain', writeSent: false, reason: 'missing-login-form', status: getRes.status });
        return;
      }

      const params = new URLSearchParams();
      for (const input of Array.from(form.querySelectorAll('input[type="hidden"][name]'))) {
        if (input.hasAttribute('disabled')) continue;
        const name = String(input.getAttribute('name') || '').trim();
        if (name) params.set(name, String(input.getAttribute('value') || ''));
      }
      params.set('logname', account);
      params.set('logpass', secret);
      for (const [key, value] of Object.entries(captchaFields)) {
        if (key === 'cf-turnstile-response') {
          if (value) params.set(key, value);
          else params.delete(key);
        } else {
          params.set(key, value);
        }
      }

      let postPath = '/waplogin.aspx';
      try {
        const actionAttr = String(form.getAttribute('action') || '/waplogin.aspx').trim();
        const actionUrl = new URL(actionAttr || '/waplogin.aspx', expectedOrigin + '/');
        if (actionUrl.origin === expectedOrigin) {
          postPath = actionUrl.pathname + actionUrl.search;
        }
      } catch {}

      writeSent = true;
      const postRes = await fetchWithTimeout(postPath, {
        method: 'POST',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        body: params.toString()
      });
      const postHtml = await postRes.text().catch(() => '');
      if (!postRes.ok) {
        post({ outcome: 'uncertain', writeSent: true, reason: 'http-error', status: postRes.status });
        return;
      }
      if (!postHtml.trim()) {
        post({ outcome: 'uncertain', writeSent: true, reason: 'empty-html', status: postRes.status });
        return;
      }
      const postDoc = new DOMParser().parseFromString(postHtml, 'text/html');
      const hasLoginForm = Boolean(
        postDoc.querySelector('form[name="login"] #logname[name="logname"]') &&
          postDoc.querySelector('form[name="login"] input[name="logpass"]')
      );
      if (!hasLoginForm && isRiskPage(postHtml)) {
        post({
          outcome: 'redirect-legacy',
          writeSent: true,
          reason: 'yaohuo-risk',
          status: postRes.status,
          message: '妖火触发访问验证，请改用原站网页登录完成验证。'
        });
        return;
      }
      const tipTexts = Array.from(postDoc.querySelectorAll('.tip'))
        .filter((node) => !node.closest(tipExcludedSelector))
        .map((node) => String(node.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const tipText = tipTexts.find((text) => /登录成功/.test(text)) || tipTexts[0] || '';
      if (tipText && /登录成功/.test(tipText)) {
        post({ outcome: 'credential-submit', writeSent: true, status: postRes.status });
        return;
      }
      const selfNav = parseSelfNav(postDoc);
      if (selfNav) {
        post({
          outcome: 'credential-submit',
          writeSent: true,
          status: postRes.status,
          ...(selfNav.userId ? { userId: selfNav.userId } : {}),
          ...(selfNav.username ? { username: selfNav.username } : {})
        });
        return;
      }
      if (tipText) {
        post({ outcome: 'rejected', writeSent: true, status: postRes.status, message: tipText });
        return;
      }
      let leftLoginPath = false;
      try {
        if (postRes.url) {
          const finalUrl = new URL(postRes.url, expectedOrigin + '/');
          leftLoginPath = finalUrl.origin === expectedOrigin && finalUrl.pathname.toLowerCase() !== '/waplogin.aspx';
        }
      } catch {}
      const visibleText = String((postDoc.body && postDoc.body.textContent) || '').replace(/\\s+/g, ' ').trim();
      const loginRequiredPrompt =
        !hasContentSurface(postHtml) &&
        (/身份失效了，请重新登录网站|请先登录网站/.test(postHtml) || /请先\\s+登录/.test(visibleText));
      if (!hasLoginForm && !loginRequiredPrompt && (leftLoginPath || /登录成功/.test(visibleText))) {
        post({ outcome: 'credential-submit', writeSent: true, status: postRes.status });
        return;
      }
      post({
        outcome: 'uncertain',
        writeSent: true,
        status: postRes.status,
        reason: hasLoginForm ? 'returned-to-login-form' : 'unclassified-html'
      });
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error',
        message: String((error && error.message) || '')
      });
    }
  })();
})();
true;`;
}

export function buildSiteLogoutScript(site: CustomLoginSite, attemptId: string, username: string): string {
  return `(() => {
${stage2CommonPreamble(site, attemptId)}
  const username = ${safeInjectedJson(username)};
  const ajaxHeaders = { Accept: 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' };
  (async () => {
    let writeSent = false;
    try {
      // NodeSeek's page handler overrides the logout link with a POST.
      let path = '/api/account/signOut';
      let request = { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-challenge': 'simple-token' } };
      if (site === 'linuxdo') {
        const csrfResponse = await fetchWithTimeout('/session/csrf', { credentials: 'include', headers: ajaxHeaders });
        const csrf = csrfResponse.ok ? (await csrfResponse.json()).csrf : null;
        if (typeof csrf !== 'string' || !csrf || !username || username === '.' || username === '..') {
          post({ outcome: 'rejected', writeSent, message: '无法读取 linux.do 当前会话的退出信息。' });
          return;
        }
        path = '/session/' + encodeURIComponent(username);
        request = { method: 'DELETE', headers: { ...ajaxHeaders, 'X-CSRF-Token': csrf, 'Discourse-Logged-In': 'true', 'Discourse-Present': 'true' } };
      } else if (site === 'yaohuo') {
        const page = await fetchWithTimeout('/myfile.aspx', { credentials: 'include' });
        if (!page.ok) {
          post({ outcome: 'rejected', writeSent, message: '无法打开妖火原站的账户页。', status: page.status });
          return;
        }
        const doc = new DOMParser().parseFromString(await page.text(), 'text/html');
        const submit = Array.from(doc.querySelectorAll('button, input[type="submit"]')).find((button) =>
          /退出登录|退出登陆|注销|^退出$/.test(String(button.textContent || button.value || '').trim())
        );
        const form = submit && submit.form;
        const action = form && (submit.getAttribute('formaction') || form.getAttribute('action'));
        const formAction = action && new URL(action, page.url || expectedOrigin + '/myfile.aspx');
        const isGo = form && form.elements.namedItem('isGO');
        const csrf = form && form.elements.namedItem('__CSRFToken');
        if (!formAction || formAction.origin !== expectedOrigin || formAction.pathname !== '/myfile.aspx' ||
          formAction.search !== '?siteid=1000' || (submit.getAttribute('formmethod') || form.method).toLowerCase() !== 'post' ||
          !isGo || typeof isGo.value !== 'string' || !csrf || !csrf.value) {
          post({ outcome: 'rejected', writeSent, message: '未找到可提交的妖火原站退出表单。' });
          return;
        }
        path = formAction.pathname + formAction.search;
        request = {
          method: 'POST',
          referrer: expectedOrigin + '/myfile.aspx',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ isGO: isGo.value, __CSRFToken: csrf.value }).toString()
        };
      }
      writeSent = true;
      const response = await fetchWithTimeout(path, { ...request, credentials: 'include', cache: 'no-store' });
      if (!response.ok) {
        post({ outcome: 'uncertain', writeSent, reason: 'http-error', status: response.status });
        return;
      }
      const finalUrl = response.url ? new URL(response.url) : null;
      let receipt;
      if (response.status === 200 && finalUrl && finalUrl.origin === expectedOrigin) {
        const text = await response.text();
        if (!isCloudflareChallengeBody(response, text)) {
          const exactEndpoint = !response.redirected && finalUrl.href === new URL(path, expectedOrigin).href;
          if (site === 'linuxdo' && exactEndpoint && /application\\/json/i.test(response.headers.get('content-type') || '')) {
            let data;
            try { data = JSON.parse(text); } catch {}
            if (data && typeof data.redirect_url === 'string' && data.redirect_url.trim() && !('error' in data) && !('errors' in data)) receipt = 'discourse-logout';
          } else if (site === 'nodeseek' && exactEndpoint) {
            receipt = 'nodeseek-response';
          } else if (site === 'yaohuo' && finalUrl.pathname.toLowerCase() === '/waplogin.aspx' &&
                     finalUrl.searchParams.getAll('siteid').length === 1 && finalUrl.searchParams.get('siteid') === '1000') {
            const form = new DOMParser().parseFromString(text, 'text/html').querySelector('form[name="login"]');
            if (form?.method.toLowerCase() === 'post' && new URL(form.getAttribute('action') || finalUrl.href, finalUrl).origin === expectedOrigin && form.querySelector('#logname[name="logname"]') &&
                form.querySelector('#password[name="logpass"]')) receipt = 'yaohuo-login-form';
          }
        }
      }
      post({ outcome: 'logout-submit', writeSent, status: response.status, receipt });
    } catch (error) {
      post({ outcome: 'uncertain', writeSent, reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error' });
    }
  })();
})();
true;`;
}

function isCustomLoginSite(value: unknown): value is CustomLoginSite {
  return value === 'linuxdo' || value === 'nodeseek' || value === 'yaohuo';
}

function isStage1Provider(value: unknown): value is Stage1CaptchaProvider {
  return value === 'turnstile' || value === 'hcaptcha' || value === 'engagelab' || value === 'aliyun';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseStage1BridgeMessage(
  data: unknown,
  expectedSite?: CustomLoginSite,
  expectedNonce?: string
): Stage1BridgeMessage | null {
  try {
    const raw = typeof data === 'string' ? JSON.parse(data) : data;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const msg = raw as Record<string, unknown>;
    if (!isCustomLoginSite(msg.site) || !isStage1Provider(msg.provider)) return null;
    const nonce = nonEmptyString(msg.nonce);
    if (!nonce) return null;
    if (expectedSite && msg.site !== expectedSite) return null;
    if (expectedNonce && nonce !== expectedNonce) return null;

    if (msg.type === 'stage1-status') {
      if (msg.status !== 'loading' && msg.status !== 'ready' && msg.status !== 'slow') return null;
      return { type: 'stage1-status', site: msg.site, provider: msg.provider, nonce, status: msg.status };
    }
    if (msg.type === 'stage1-challenge') {
      if (msg.site !== 'linuxdo' || msg.provider !== 'hcaptcha' || typeof msg.open !== 'boolean') return null;
      return { type: 'stage1-challenge', site: msg.site, provider: msg.provider, nonce, open: msg.open };
    }
    if (msg.type === 'stage1-expired') {
      return { type: 'stage1-expired', site: msg.site, provider: msg.provider, nonce };
    }
    if (msg.type === 'stage1-close') {
      if (msg.reason !== 'userDismiss') return null;
      return { type: 'stage1-close', site: msg.site, provider: msg.provider, nonce, reason: 'userDismiss' };
    }
    if (msg.type === 'stage1-error') {
      const reason = msg.reason;
      if (
        reason !== 'load-timeout' &&
        reason !== 'ready-timeout' &&
        reason !== 'verify-timeout' &&
        reason !== 'sdk-error' &&
        reason !== 'verify-failed' &&
        reason !== 'widget-error'
      ) {
        return null;
      }
      const message = nonEmptyString(msg.message) || '人机验证失败，请重试。';
      const code = nonEmptyString(msg.code);
      return {
        type: 'stage1-error',
        site: msg.site,
        provider: msg.provider,
        nonce,
        reason,
        message,
        ...(code ? { code } : {})
      };
    }
    if (msg.type === 'stage1-token') {
      const obtainedAt =
        typeof msg.obtainedAt === 'number' && Number.isFinite(msg.obtainedAt) && msg.obtainedAt > 0
          ? msg.obtainedAt
          : Date.now();
      if (msg.provider === 'turnstile' || msg.provider === 'hcaptcha') {
        const token = nonEmptyString(msg.token);
        if (!token) return null;
        return {
          type: 'stage1-token',
          site: msg.site,
          provider: msg.provider,
          nonce,
          payload: { provider: msg.provider, token, obtainedAt }
        };
      }
      if (msg.provider === 'engagelab') {
        const lotNumber = nonEmptyString(msg.lotNumber);
        const captchaOutput = nonEmptyString(msg.captchaOutput);
        const passToken = nonEmptyString(msg.passToken);
        const genTime = nonEmptyString(msg.genTime);
        if (!lotNumber || !captchaOutput || !passToken || !genTime) return null;
        return {
          type: 'stage1-token',
          site: msg.site,
          provider: 'engagelab',
          nonce,
          payload: { provider: 'engagelab', lotNumber, captchaOutput, passToken, genTime, obtainedAt }
        };
      }
      if (msg.provider === 'aliyun') {
        const captchaVerifyParam = nonEmptyString(msg.captchaVerifyParam);
        if (!captchaVerifyParam) return null;
        return {
          type: 'stage1-token',
          site: msg.site,
          provider: 'aliyun',
          nonce,
          payload: { provider: 'aliyun', captchaVerifyParam, obtainedAt }
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function parseStage2BridgeMessage(
  data: unknown,
  expectedSite?: CustomLoginSite,
  expectedAttemptId?: string
): Stage2BridgeMessage | null {
  try {
    const raw = typeof data === 'string' ? JSON.parse(data) : data;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const msg = raw as Record<string, unknown>;
    if (!isCustomLoginSite(msg.site)) return null;
    const attemptId = nonEmptyString(msg.attemptId);
    if (!attemptId) return null;
    if (expectedSite && msg.site !== expectedSite) return null;
    if (expectedAttemptId && attemptId !== expectedAttemptId) return null;

    if (msg.type === 'stage2-ready') {
      return { type: 'stage2-ready', site: msg.site, attemptId };
    }
    if (msg.type !== 'stage2-result') return null;
    if (typeof msg.writeSent !== 'boolean') return null;
    const writeSent = msg.writeSent;
    const status = typeof msg.status === 'number' && Number.isFinite(msg.status) ? msg.status : undefined;

    if (msg.outcome === 'logout-submit') {
      const receipt =
        status === 200 &&
        ((msg.site === 'linuxdo' && msg.receipt === 'discourse-logout') ||
          (msg.site === 'yaohuo' && msg.receipt === 'yaohuo-login-form') ||
          (msg.site === 'nodeseek' && msg.receipt === 'nodeseek-response'))
          ? msg.receipt
          : undefined;
      return writeSent
        ? { type: 'stage2-result', site: msg.site, attemptId, outcome: 'logout-submit', writeSent, status, receipt }
        : null;
    }
    if (msg.outcome === 'discourse-session') {
      const userId = nonEmptyString(msg.userId);
      const username = nonEmptyString(msg.username);
      if (msg.site !== 'linuxdo' || !writeSent || !userId || !username) return null;
      return {
        type: 'stage2-result',
        site: 'linuxdo',
        attemptId,
        outcome: 'discourse-session',
        writeSent: true,
        userId,
        username
      };
    }
    if (msg.outcome === 'otp-redirected') {
      if (msg.site !== 'linuxdo' || !writeSent) return null;
      return { type: 'stage2-result', site: 'linuxdo', attemptId, outcome: 'otp-redirected', writeSent: true };
    }
    if (msg.outcome === 'credential-submit') {
      if (!writeSent) return null;
      const userId = nonEmptyString(msg.userId);
      const username = nonEmptyString(msg.username);
      return {
        type: 'stage2-result',
        site: msg.site,
        attemptId,
        outcome: 'credential-submit',
        writeSent: true,
        ...(status !== undefined ? { status } : {}),
        ...(userId ? { userId } : {}),
        ...(username ? { username } : {})
      };
    }
    if (msg.outcome === 'require-2fa') {
      if (!writeSent) return null;
      if (msg.site === 'nodeseek') {
        const otpSession = nonEmptyString(msg.otpSession);
        if (!otpSession) return null;
        return {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'require-2fa',
          writeSent: true,
          otpSession
        };
      }
      if (msg.site === 'linuxdo') {
        const reason = nonEmptyString(msg.reason) || 'invalid_second_factor';
        const error = nonEmptyString(msg.error);
        const hCaptchaTempExpiresAt =
          typeof msg.hCaptchaTempExpiresAt === 'number' && Number.isFinite(msg.hCaptchaTempExpiresAt)
            ? msg.hCaptchaTempExpiresAt
            : undefined;
        return {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId,
          outcome: 'require-2fa',
          writeSent: true,
          reason,
          ...(error ? { error } : {}),
          ...(typeof msg.totpEnabled === 'boolean' ? { totpEnabled: msg.totpEnabled } : {}),
          ...(typeof msg.backupEnabled === 'boolean' ? { backupEnabled: msg.backupEnabled } : {}),
          securityKeyEnabled: Boolean(msg.securityKeyEnabled),
          ...(hCaptchaTempExpiresAt ? { hCaptchaTempExpiresAt } : {})
        };
      }
      return null;
    }
    if (msg.outcome === 'redirect-legacy') {
      const reason = msg.reason;
      if (
        reason !== 'nodeseek-email-signin' &&
        reason !== 'nodeseek-risk-403' &&
        reason !== 'yaohuo-risk' &&
        reason !== 'cf-challenge'
      ) {
        return null;
      }
      const rawTargetUrl = nonEmptyString(msg.targetUrl);
      const targetUrl =
        reason === 'nodeseek-email-signin'
          ? rawTargetUrl
            ? (validateSameOriginRedirectUrl('nodeseek', rawTargetUrl, '/emailSignIn.html') ?? undefined)
            : undefined
          : rawTargetUrl
            ? (validateSameOriginRedirectUrl(msg.site, rawTargetUrl) ?? undefined)
            : undefined;
      if (reason === 'nodeseek-email-signin' && !targetUrl) return null;
      const message = nonEmptyString(msg.message);
      return {
        type: 'stage2-result',
        site: msg.site,
        attemptId,
        outcome: 'redirect-legacy',
        writeSent,
        reason,
        ...(targetUrl ? { targetUrl } : {}),
        ...(message ? { message } : {}),
        ...(status !== undefined ? { status } : {})
      };
    }
    if (msg.outcome === 'rejected') {
      const message = nonEmptyString(msg.message);
      if (!message) return null;
      const code = nonEmptyString(msg.code);
      const reason = nonEmptyString(msg.reason);
      return {
        type: 'stage2-result',
        site: msg.site,
        attemptId,
        outcome: 'rejected',
        writeSent,
        message,
        ...(code ? { code } : {}),
        ...(reason ? { reason } : {}),
        ...(status !== undefined ? { status } : {})
      };
    }
    if (msg.outcome === 'uncertain') {
      const reason = nonEmptyString(msg.reason) || 'unknown';
      const message = nonEmptyString(msg.message);
      return {
        type: 'stage2-result',
        site: msg.site,
        attemptId,
        outcome: 'uncertain',
        writeSent,
        reason,
        ...(message ? { message } : {}),
        ...(status !== undefined ? { status } : {})
      };
    }
    return null;
  } catch {
    return null;
  }
}
