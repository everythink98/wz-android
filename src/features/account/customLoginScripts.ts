import webStyles from '@/platform/web/styles.generated.json';
import { safeInjectedJson } from '@/domain/network/scriptEncoding';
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

type Stage1CaptchaContext = {
  site: CustomLoginSite;
  provider: Stage1CaptchaProvider;
  nonce: string;
};

type Stage1CaptchaHtmlOptions = Stage1CaptchaContext & {
  siteKey?: string;
  theme?: Stage1CaptchaTheme;
  containerWidth?: number;
};

const STAGE1_ERROR_REASONS = [
  'load-timeout',
  'ready-timeout',
  'verify-timeout',
  'sdk-error',
  'verify-failed',
  'widget-error'
] as const;
export type Stage1ErrorReason = (typeof STAGE1_ERROR_REASONS)[number];

type Stage1BridgeMessage = Stage1CaptchaContext &
  (
    | { type: 'stage1-status'; status: 'loading' | 'ready' | 'slow' }
    | { type: 'stage1-challenge'; site: 'linuxdo'; provider: 'hcaptcha'; open: boolean }
    | { type: 'stage1-token'; payload: Stage1CaptchaPayload }
    | { type: 'stage1-expired' }
    | { type: 'stage1-close'; reason: 'userDismiss' }
    | {
        type: 'stage1-error';
        reason: Stage1ErrorReason;
        message: string;
        code?: string;
      }
  );

type Stage2SiteLoginRedirectReason = 'nodeseek-email-signin' | 'nodeseek-risk-403' | 'yaohuo-risk' | 'cf-challenge';

type Stage2Submission = { writeSent: true } & (
  | {
      outcome: 'logout-submit';
      site: CustomLoginSite;
      status?: number;
      receipt?: 'discourse-logout' | 'nodeseek-response' | 'yaohuo-login-form';
    }
  | { outcome: 'discourse-session'; site: 'linuxdo'; userId: string; username: string }
  | { outcome: 'otp-redirected'; site: 'linuxdo' }
  | { outcome: 'credential-submit'; site: CustomLoginSite; userId?: string; username?: string; status?: number }
  | { outcome: 'require-2fa'; site: 'nodeseek'; otpSession: string }
  | {
      outcome: 'require-2fa';
      site: 'linuxdo';
      reason: string;
      error?: string;
      totpEnabled?: boolean;
      backupEnabled?: boolean;
      hCaptchaTempExpiresAt?: number;
    }
);

type Stage2RedirectOrFailure = {
  site: CustomLoginSite;
  writeSent: boolean;
  status?: number;
} & (
  | {
      outcome: 'redirect-site-login';
      reason: Stage2SiteLoginRedirectReason;
      captchaUnused?: true;
      targetUrl?: string;
      message?: string;
    }
  | { outcome: 'rejected'; message: string; code?: string; reason?: string }
  | { outcome: 'uncertain'; reason: string; message?: string }
);

export type Stage2ResultMessage = {
  type: 'stage2-result';
  attemptId: string;
} & (Stage2Submission | Stage2RedirectOrFailure);

type Stage2BridgeMessage = { type: 'stage2-ready'; site: CustomLoginSite; attemptId: string } | Stage2ResultMessage;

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
    slideWidth: 320,
    slideHeight: 40,
    showDelayMs: 2_000,
    loadTimeoutMs: 15_000,
    clientTtlMs: 120_000
  }
} as const;

const STAGE2_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-src 'none'; form-action 'none'; frame-ancestors 'none'";

const STAGE1_SUBFRAME_ORIGINS: Record<Stage1CaptchaProvider, readonly string[]> = {
  turnstile: ['https://challenges.cloudflare.com', 'about:blank', 'about:srcdoc'],
  hcaptcha: ['https://hcaptcha.com', 'https://*.hcaptcha.com', 'about:blank', 'about:srcdoc'],
  engagelab: ['https://*.engagelab.com', 'about:blank', 'about:srcdoc'],
  aliyun: ['https://*.alicdn.com', 'https://*.aliyuncs.com', 'https://*.aliyun.com', 'about:blank', 'about:srcdoc']
};

function buildStage1Csp(hosts: string, includeFontSrc = true): string {
  const fontSrc = includeFontSrc ? ` font-src ${hosts} data:;` : '';
  return `default-src 'none'; script-src 'unsafe-inline' ${hosts}; style-src 'unsafe-inline' ${hosts}; img-src ${hosts} data: blob:;${fontSrc} connect-src ${hosts}; frame-src ${hosts}; form-action 'none'; frame-ancestors 'none'`;
}

const STAGE1_CSPS: Record<Stage1CaptchaProvider, string> = {
  turnstile: buildStage1Csp('https://challenges.cloudflare.com', false),
  hcaptcha: buildStage1Csp('https://hcaptcha.com https://*.hcaptcha.com'),
  engagelab: buildStage1Csp('https://*.engagelab.com'),
  aliyun: buildStage1Csp('https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com')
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

export function getStage1ContentSecurityPolicy(provider: Stage1CaptchaProvider): string {
  return STAGE1_CSPS[provider];
}

export function getStage1AllowedSubframeOrigins(provider: Stage1CaptchaProvider): readonly string[] {
  return STAGE1_SUBFRAME_ORIGINS[provider];
}

function isPositiveFinite(value?: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function computeTurnstileScale(containerWidth?: number): number {
  if (!isPositiveFinite(containerWidth) || containerWidth >= 304) return 1;
  return Number(Math.max(0.72, Math.min(1, containerWidth / 304)).toFixed(4));
}

export function computeHCaptchaSize(containerWidth?: number): 'compact' | 'normal' {
  return isPositiveFinite(containerWidth) && containerWidth < 304 ? 'compact' : 'normal';
}

export function computeAliyunCaptchaRem(containerWidth?: number): number {
  if (!isPositiveFinite(containerWidth) || containerWidth >= 380) return 1;
  return Number(Math.max(0.8, Math.min(1, (containerWidth - 24) / 344)).toFixed(3));
}

export function isStage1CaptchaPayloadExpired(payload: Stage1CaptchaPayload, now = Date.now()): boolean {
  return now - payload.obtainedAt >= STAGE1_CAPTCHA_DEFAULTS[payload.provider].clientTtlMs;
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
<style>${bodyStyles}</style>
</head>
<body>
${bodyMarkup}
<script>
${scriptBody}
</script>
</body>
</html>`;
}

function stage1BridgeSetupJs(
  site: Stage1CaptchaHtmlOptions['site'],
  provider: Stage1CaptchaHtmlOptions['provider'],
  nonce: string,
  guardCleanedPost = false
) {
  return `if (window.top !== window || !window.ReactNativeWebView) return;
  const site = ${safeInjectedJson(site)};
  const provider = ${safeInjectedJson(provider)};
  const nonce = ${safeInjectedJson(nonce)};
  const post = (payload) => {
    if (${guardCleanedPost ? 'cleaned || ' : ''}!window.ReactNativeWebView) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({ site, provider, nonce, ...payload }));
  };`;
}

function stage1TimersJs(names: readonly string[]) {
  return `${names.map((name) => `let ${name} = null;`).join('\n  ')}
  const clearTimers = () => {
    ${names.map((name) => `if (${name} !== null) { clearTimeout(${name}); ${name} = null; }`).join('\n    ')}
  };`;
}

function stage1BindCleanupJs(cleanupExpr: string) {
  return `window.__wzCaptchaCleanup = ${cleanupExpr};
  window.addEventListener('pagehide', window.__wzCaptchaCleanup, { once: true });`;
}

function stage1SettledFailJs(cleanupCall = 'clearTimers()', allowExtra = false) {
  const extraParam = allowExtra ? ', extra' : '';
  const extraSpread = allowExtra ? ', ...extra' : '';
  return `const fail = (reason, message${extraParam}) => {
    if (settled) return;
    settled = true;
    ${cleanupCall};
    post({ type: 'stage1-error', reason, message${extraSpread} });
  };`;
}

function stage1ScriptLoaderJs({
  src,
  readyCheck,
  onReady,
  defer = false,
  onLoad,
  onError
}: {
  src: string;
  readyCheck: string;
  onReady: string;
  defer?: boolean;
  onLoad?: string;
  onError: string;
}) {
  return `if (${readyCheck}) { ${onReady}; return; }
  const script = document.createElement('script');
  script.src = ${safeInjectedJson(src)};
  script.async = true;${defer ? '\n  script.defer = true;' : ''}${onLoad ? `\n  script.onload = ${onLoad};` : ''}
  script.onerror = () => {
    ${onError}
  };
  document.head.appendChild(script);`;
}

function buildTurnstileStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const siteKey =
    options.siteKey?.trim() ||
    (options.site === 'yaohuo'
      ? STAGE1_CAPTCHA_DEFAULTS.turnstile.yaohuoSiteKey
      : STAGE1_CAPTCHA_DEFAULTS.turnstile.nodeseekSiteKey);
  const action = options.site === 'yaohuo' ? STAGE1_CAPTCHA_DEFAULTS.turnstile.yaohuoAction : null;
  const theme = options.theme ?? 'light';
  const scale = computeTurnstileScale(options.containerWidth);
  const csp = getStage1ContentSecurityPolicy('turnstile');

  const scriptBody = `
(() => {
  ${stage1BridgeSetupJs(options.site, 'turnstile', safeNonce, true)}
  const sitekey = ${safeInjectedJson(siteKey)};
  const action = ${safeInjectedJson(action)};
  const theme = ${safeInjectedJson(theme)};
  const language = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.turnstile.language)};
  const slowMs = ${STAGE1_CAPTCHA_DEFAULTS.turnstile.slowNoticeMs};
  const timeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.turnstile.timeoutMs};
  let widgetId = null;
  let cleaned = false;
  ${stage1TimersJs(['slowTimer', 'timeoutTimer'])}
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
  ${stage1BindCleanupJs(`() => {
    cleaned = true;
    clearTimers();
    if (window.turnstile && widgetId !== null && typeof window.turnstile.remove === 'function') {
      try { window.turnstile.remove(widgetId); } catch {}
    }
    widgetId = null;
  }`)}
  window.__wzTurnstileOnLoad = () => renderWidget();
  post({ type: 'stage1-status', status: 'loading' });
  armTimers();
  ${stage1ScriptLoaderJs({
    src: STAGE1_CAPTCHA_DEFAULTS.turnstile.scriptUrl,
    readyCheck: "window.turnstile && typeof window.turnstile.render === 'function'",
    onReady: 'renderWidget()',
    defer: true,
    onError:
      "clearTimers();\n    post({ type: 'stage1-error', reason: 'sdk-error', message: 'Cloudflare 验证脚本加载失败，请检查网络或切换验证方式。' });"
  })}
})();`;

  return stage1HtmlDocument(
    csp,
    webStyles.turnstile.replace('var(--captcha-scale)', String(scale)),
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

  const scriptBody = `
(() => {
  ${stage1BridgeSetupJs(options.site, 'hcaptcha', safeNonce)}
  const sitekey = ${safeInjectedJson(siteKey)};
  const theme = ${safeInjectedJson(theme)};
  const size = ${safeInjectedJson(size)};
  const timeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.hcaptcha.timeoutMs};
  let widgetId = null;
  let settled = false;
  ${stage1TimersJs(['timeoutTimer'])}
  ${stage1SettledFailJs('clearTimers()', true)}
  ${stage1BindCleanupJs(`() => {
    settled = true;
    clearTimers();
    if (window.hcaptcha && widgetId !== null && typeof window.hcaptcha.remove === 'function') {
      try { window.hcaptcha.remove(widgetId); } catch {}
    }
    widgetId = null;
  }`)}

  timeoutTimer = setTimeout(() => fail('verify-timeout', 'hCaptcha 人机验证超时，请重试。'), timeoutMs);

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
        'error-callback': (code) =>
          fail('widget-error', 'hCaptcha 验证失败，请重试。', { code: code != null ? String(code) : undefined })
      });
      post({ type: 'stage1-status', status: 'ready' });
    } catch {
      fail('sdk-error', 'hCaptcha 初始化失败，请重试。');
    }
  };

  post({ type: 'stage1-status', status: 'loading' });
  ${stage1ScriptLoaderJs({
    src: STAGE1_CAPTCHA_DEFAULTS.hcaptcha.scriptUrl,
    readyCheck: "window.hcaptcha && typeof window.hcaptcha.render === 'function'",
    onReady: 'window.__wzHCaptchaOnLoad()',
    defer: true,
    onError: "fail('sdk-error', 'hCaptcha 脚本加载失败，请检查网络后重试。');"
  })}
})();`;

  return stage1HtmlDocument(csp, webStyles.hcaptcha, '<div id="hcaptcha-slot"></div>', scriptBody);
}

function buildEngageLabStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const captchaId = options.siteKey?.trim() || STAGE1_CAPTCHA_DEFAULTS.engagelab.captchaId;
  const csp = getStage1ContentSecurityPolicy('engagelab');

  const scriptBody = `
(() => {
  ${stage1BridgeSetupJs(options.site, 'engagelab', safeNonce)}
  const captchaId = ${safeInjectedJson(captchaId)};
  const apiServers = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.engagelab.apiServers)};
  const staticServers = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.engagelab.staticServers)};
  const sdkTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.engagelab.sdkTimeoutMs};
  const readyTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.engagelab.readyTimeoutMs};
  const verifyTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.engagelab.verifyTimeoutMs};
  let captchaObj = null;
  let settled = false;
  ${stage1TimersJs(['sdkTimer', 'readyTimer', 'verifyTimer'])}
  const destroyInstance = () => {
    clearTimers();
    if (captchaObj && typeof captchaObj.destroy === 'function') {
      try { captchaObj.destroy(); } catch {}
    }
    captchaObj = null;
  };
  ${stage1BindCleanupJs(`() => {
    settled = true;
    destroyInstance();
  }`)}
  ${stage1SettledFailJs('destroyInstance()')}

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
  ${stage1ScriptLoaderJs({
    src: STAGE1_CAPTCHA_DEFAULTS.engagelab.scriptUrl,
    readyCheck: "typeof window.initGeetest === 'function'",
    onReady: 'initEngageLab()',
    onLoad: '() => initEngageLab()',
    onError: "fail('sdk-error', 'EngageLab 验证脚本加载失败，请检查网络或切换其他验证方式。');"
  })}
})();`;

  return stage1HtmlDocument(csp, webStyles.engagelab, '<div id="engagelab-slot"></div>', scriptBody);
}

function buildAliyunStage1Html(options: Stage1CaptchaHtmlOptions) {
  const safeNonce = requireSafeIdentifier(options.nonce, 'nonce');
  const sceneId = options.siteKey?.trim() || STAGE1_CAPTCHA_DEFAULTS.aliyun.sceneId;
  const rem = computeAliyunCaptchaRem(options.containerWidth);
  const csp = getStage1ContentSecurityPolicy('aliyun');

  // Keep Aliyun Captcha 2.0 bitmap colors unmodified in dark mode (never apply filter: invert).

  const scriptBody = `
(() => {
  ${stage1BridgeSetupJs(options.site, 'aliyun', safeNonce)}
  const sceneId = ${safeInjectedJson(sceneId)};
  const region = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.aliyun.region)};
  const prefix = ${safeInjectedJson(STAGE1_CAPTCHA_DEFAULTS.aliyun.prefix)};
  const rem = ${safeInjectedJson(rem)};
  const showDelayMs = ${STAGE1_CAPTCHA_DEFAULTS.aliyun.showDelayMs};
  const loadTimeoutMs = ${STAGE1_CAPTCHA_DEFAULTS.aliyun.loadTimeoutMs};
  let instance = null;
  let settled = false;
  ${stage1TimersJs(['loadTimer', 'showTimer'])}
  const hideInstance = () => {
    if (instance && typeof instance.hide === 'function') {
      try { instance.hide(); } catch {}
    }
  };
  ${stage1SettledFailJs()}
  ${stage1BindCleanupJs(`() => {
    settled = true;
    clearTimers();
    hideInstance();
    instance = null;
  }`)}

  const initAliyun = () => {
    if (settled) return;
    if (typeof window.initAliyunCaptcha !== 'function') {
      fail('sdk-error', '阿里云验证组件不可用，请切换其他验证方式。');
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
        onError: () => fail('sdk-error', '阿里云验证组件加载失败，请检查网络或切换其他验证方式。'),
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
      fail('sdk-error', '阿里云验证初始化失败，请重试。');
    }
  };

  window.AliyunCaptchaConfig = { region, prefix };
  post({ type: 'stage1-status', status: 'loading' });
  loadTimer = setTimeout(() => {
    if (!instance) fail('load-timeout', '阿里云验证组件加载超时，请重试或切换其他验证方式。');
  }, loadTimeoutMs);
  ${stage1ScriptLoaderJs({
    src: STAGE1_CAPTCHA_DEFAULTS.aliyun.scriptUrl,
    readyCheck: "typeof window.initAliyunCaptcha === 'function'",
    onReady: 'initAliyun()',
    onLoad: '() => initAliyun()',
    onError: "fail('sdk-error', '阿里云验证脚本加载失败，请检查网络或切换其他验证方式。');"
  })}
})();`;

  return stage1HtmlDocument(
    csp,
    webStyles.aliyun,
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

export function buildStage2ShellHtml(site: CustomLoginSite, attemptId: string, requireGateway = false): string {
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
    ...(${requireGateway} && !window.fetch?.__wzTransfersBodies
      ? { type: 'stage2-result', outcome: 'rejected', writeSent: false,
          message: '当前 WebView 不支持 DoH 下的安全提交，请求未发送。' }
      : { type: 'stage2-ready' }),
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
      const response = await fetch(url, controller ? { ...init, signal: controller.signal } : init);
      // Only the isolated shell can receive this gateway instruction. WebView
      // applies Set-Cookie before the fresh read, as it would for a navigation.
      const next = site === 'yaohuo' && window.fetch?.__wzTransfersBodies &&
        response.status === 409 && response.headers.get('X-WZ-Next-Get');
      if (!next) return response;
      const target = new URL(next);
      if (target.origin !== expectedOrigin || target.username || target.password) return response;
      return await fetch(target.href, {
        method: 'GET', credentials: 'include', redirect: 'error', cache: 'no-store', signal: controller?.signal
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
  const isCloudflareChallengeBody = (response, text) => {
    if (String(response.headers?.get?.('cf-mitigated') || '').trim().toLowerCase() === 'challenge') return true;
    const mime = response.headers?.get?.('content-type') || '';
    if (mime && !/html/i.test(mime)) return false;
    const body = String(text || '').trimStart();
    if (site === 'nodeseek' && body.startsWith('<') && (response.status === 403 || body.includes('/cdn-cgi/challenge-platform/'))) {
      const doc = new DOMParser().parseFromString(body, 'text/html');
      if (response.status === 403 && (/^NodeSeek\\s*\\|\\s*security check$/i.test(doc.title.trim()) || doc.querySelector('.cf-turnstile'))) return true;
      if (doc.querySelector('script[src*="/cdn-cgi/challenge-platform/"]')) {
        doc.querySelectorAll('script, style').forEach(node => node.remove());
        if (!doc.body.textContent.trim()) return true;
      }
    }
    return body.startsWith('<') && (/<(?:form|div)\\b[^>]*\\bid=["'](?:challenge-form|cf-challenge-running|challenge-stage)["']/i.test(body) ||
      /<script\\b[^>]*>[\\s\\S]*?window\\._cf_chl_opt\\s*=/i.test(body) ||
      (response.status >= 400 && /<title[^>]*>\\s*(?:just a moment|checking your browser|请稍候)[. …！!]*<\\/title>/i.test(body)));
  };
  const trimStr = (value) => (typeof value === 'string' ? value.trim() : '');
  const isObject = (value) => Boolean(value && typeof value === 'object');
  const parseJson = (rawText) => {
    try { return rawText ? JSON.parse(rawText) : null; } catch { return null; }
  };
  const readJsonResponse = async (res) => {
    const rawText = await res.text().catch(() => '');
    return { rawText, data: parseJson(rawText) };
  };`;
}

function discourseSessionResponseParserJs() {
  return `
  const handleDiscourseSessionResponse = async (res) => {
    const { rawText, data } = await readJsonResponse(res);
    if (res.status === 200 && isObject(data)) {
      const username = isObject(data.user) ? trimStr(data.user.username) : '';
      if (isObject(data.user) && data.user.id != null && username) {
        return post({ outcome: 'discourse-session', writeSent: true, userId: String(data.user.id).trim(), username });
      }
      if (typeof data.reason === 'string' && data.reason.startsWith('invalid_second_factor')) {
        return post({
          outcome: 'require-2fa',
          writeSent: true,
          reason: data.reason,
          error: typeof data.error === 'string' ? data.error.trim() : undefined,
          totpEnabled: typeof data.totp_enabled === 'boolean' ? data.totp_enabled : undefined,
          backupEnabled: typeof data.backup_enabled === 'boolean' ? data.backup_enabled : undefined,
          hCaptchaTempExpiresAt: Date.now() + 120000
        });
      }
      const errorMessage = trimStr(data.error);
      if (errorMessage) {
        return post({
          outcome: 'rejected',
          writeSent: true,
          message: errorMessage,
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          status: res.status
        });
      }
      return post({ outcome: 'uncertain', writeSent: true, reason: 'unexpected-json', status: res.status });
    }
    if (/bad csrf/i.test(rawText)) {
      return post({ outcome: 'uncertain', writeSent: true, reason: 'bad-csrf', status: res.status });
    }
    if (isCloudflareChallengeBody(res, rawText)) {
      return post({ outcome: 'uncertain', writeSent: true, reason: 'cf-challenge', status: res.status });
    }
    post({ outcome: 'uncertain', writeSent: true, reason: data ? 'http-error' : 'non-json', status: res.status });
  };`;
}

// Each login step marks writeSent just before dispatch so a lost response remains distinguishable from a failed preflight.
function loginSubmissionScript(setup: string, submit: string, includeErrorMessage = true) {
  const errorMessageField = includeErrorMessage ? ",\n        message: String((error && error.message) || '')" : '';
  return `(() => {
${setup}
  (async () => {
    let writeSent = false;
    try {
${submit}
    } catch (error) {
      post({
        outcome: 'uncertain',
        writeSent,
        reason: error && error.name === 'AbortError' ? 'timeout' : 'network-error'${errorMessageField}
      });
    }
  })();
})();
true;`;
}

const csrfChallengeMessages = {
  login: '站点触发安全校验，请先完成验证后重新点击登录。',
  twoFactor: '站点触发安全校验，请先完成验证后重新提交二步验证。',
  redeem: '浏览器授权兑换前触发安全校验，请先完成验证。'
} as const;

function linuxDoCsrfJs(step: keyof typeof csrfChallengeMessages) {
  return `      const csrfRes = await fetchWithTimeout('/session/csrf', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
      });
      const { rawText: csrfText, data: csrfJson } = await readJsonResponse(csrfRes);
      const csrfToken = isObject(csrfJson) ? trimStr(csrfJson.csrf) : '';
      if (!csrfRes.ok || !csrfToken) {
        if (isCloudflareChallengeBody(csrfRes, csrfText)) {
          return post({
            outcome: 'redirect-site-login',
            writeSent: false,
            reason: 'cf-challenge',
            status: csrfRes.status,
            captchaUnused: true,
            message: '${csrfChallengeMessages[step]}'
          });
        }
        return post({
          outcome: 'uncertain',
          writeSent: false,
          reason: csrfRes.status === 429 ? 'rate-limited' : 'csrf-unavailable',
          status: csrfRes.status,
          message: csrfRes.status === 429 ? '原站限制了请求频率，请稍后再试。' : '暂时无法取得登录凭据，请稍后重试。'
        });
      }`;
}

const linuxDoSessionPostJs = `      writeSent = true;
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
      await handleDiscourseSessionResponse(sessionRes);`;

export function buildLinuxDoCredentialSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  hcaptchaToken: string
): string {
  return loginSubmissionScript(
    `${stage2CommonPreamble('linuxdo', attemptId)}
${discourseSessionResponseParserJs()}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const hcaptchaToken = ${safeInjectedJson(hcaptchaToken)};`,
    `${linuxDoCsrfJs('login')}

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
      const { rawText: captchaText, data: captchaJson } = await readJsonResponse(captchaRes);
      const captchaSoftFailed =
        Boolean(isObject(captchaJson) && (captchaJson.failed === 'FAILED' || trimStr(captchaJson.error)));
      if (isCloudflareChallengeBody(captchaRes, captchaText)) {
        return post({
          outcome: 'redirect-site-login',
          writeSent: false,
          reason: 'cf-challenge',
          status: captchaRes.status,
          message: '人机验证提交时触发安全校验，请完成后重试。'
        });
      }
      if (!captchaRes.ok || captchaSoftFailed) {
        const captchaError =
          (isObject(captchaJson) && trimStr(captchaJson.error)) ||
          (isObject(captchaJson) && Array.isArray(captchaJson.errors) && trimStr(captchaJson.errors[0]));
        if (captchaError) {
          return post({ outcome: 'rejected', writeSent: false, message: captchaError, status: captchaRes.status });
        }
        return post({
          outcome: 'uncertain',
          writeSent: false,
          reason: captchaRes.status === 429 ? 'rate-limited' : 'hcaptcha-create-failed',
          status: captchaRes.status,
          message: captchaRes.status === 429 ? '原站限制了请求频率，请稍后再试。' : '原站未确认人机验证，请重新验证。'
        });
      }

      const bodyParams = new URLSearchParams();
      bodyParams.set('login', account);
      bodyParams.set('password', secret);
${linuxDoSessionPostJs}`
  );
}

export function buildLinuxDoTwoFactorSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  secondFactorToken: string,
  secondFactorMethod: DiscourseSecondFactorMethod
): string {
  return loginSubmissionScript(
    `${stage2CommonPreamble('linuxdo', attemptId)}
${discourseSessionResponseParserJs()}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const secondFactorToken = ${safeInjectedJson(secondFactorToken)};
  const secondFactorMethod = ${safeInjectedJson(String(secondFactorMethod))};`,
    `${linuxDoCsrfJs('twoFactor')}

      const bodyParams = new URLSearchParams();
      bodyParams.set('login', account);
      bodyParams.set('password', secret);
      bodyParams.set('second_factor_token', secondFactorToken);
      bodyParams.set('second_factor_method', secondFactorMethod);
${linuxDoSessionPostJs}`
  );
}

export function buildLinuxDoOtpRedeemScript(attemptId: string, otp: string): string {
  const safeOtp = String(otp || '').trim();
  if (!/^[0-9a-f]{16,256}$/i.test(safeOtp)) {
    throw new Error('Invalid LinuxDo OTP token format');
  }
  return loginSubmissionScript(
    `${stage2CommonPreamble('linuxdo', attemptId)}
  const otpPath = '/session/otp/' + encodeURIComponent(${safeInjectedJson(safeOtp)});`,
    `${linuxDoCsrfJs('redeem')}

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
        return post({ outcome: 'otp-redirected', writeSent: true });
      }
      const rawText = await otpRes.text().catch(() => '');
      if (/bad csrf/i.test(rawText)) {
        return post({ outcome: 'uncertain', writeSent: true, reason: 'bad-csrf', status: otpRes.status });
      }
      if (isCloudflareChallengeBody(otpRes, rawText)) {
        return post({ outcome: 'uncertain', writeSent: true, reason: 'cf-challenge', status: otpRes.status });
      }
      if (otpRes.status === 200) {
        let alertText = '';
        try {
          const doc = new DOMParser().parseFromString(rawText, 'text/html');
          const alertNode = doc.querySelector('.alert-error, .alert.alert-error, .alert-danger');
          alertText = alertNode ? String(alertNode.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        } catch {}
        if (alertText || /alert-error|invalid_token|one_time_password|失效|无效|过期|expired|invalid/i.test(rawText)) {
          return post({
            outcome: 'rejected',
            writeSent: true,
            message: alertText || '浏览器授权一次性凭证已失效，请重新发起授权。',
            status: otpRes.status
          });
        }
        return post({ outcome: 'uncertain', writeSent: true, reason: 'unexpected-html', status: otpRes.status });
      }
      post({ outcome: 'uncertain', writeSent: true, reason: 'http-error', status: otpRes.status });`
  );
}

function nodeSeekSignInResponseHandlerJs() {
  return `
  const persistSecurityToken = (res, data) => {
    try {
      const fromHeader = trimStr(res?.headers?.get?.('x-security-token'));
      const fromBody = isObject(data) ? trimStr(data.security_token) || trimStr(data.securityToken) : '';
      const nextToken = (fromBody || fromHeader).trim();
      if (nextToken && window.localStorage) {
        window.localStorage.setItem('security_token', nextToken);
      }
    } catch {}
  };
  const handleNodeSeekResponse = async (res) => {
    const { rawText, data } = await readJsonResponse(res);
    persistSecurityToken(res, data);
    const bodyMessage = isObject(data) ? trimStr(data.message) : '';
    if (isCloudflareChallengeBody(res, rawText)) {
      return post({ outcome: 'redirect-site-login', writeSent: true, reason: 'cf-challenge', status: res.status });
    }
    if (/high risk action/i.test(bodyMessage) || /high risk action/i.test(rawText)) {
      return post({
        outcome: 'redirect-site-login',
        writeSent: true,
        reason: 'nodeseek-risk-403',
        status: res.status,
        message: bodyMessage || 'NodeSeek 触发风控限制，请改用原站网页登录。'
      });
    }
    if (res.ok && isObject(data) && data.success === true) {
      const redirect = trimStr(data.redirect);
      if (redirect) {
        try {
          const resolved = new URL(redirect, expectedOrigin + '/');
          if (resolved.origin === expectedOrigin && resolved.pathname.toLowerCase() === '/emailsignin.html') {
            return post({
              outcome: 'redirect-site-login',
              writeSent: true,
              reason: 'nodeseek-email-signin',
              targetUrl: resolved.href,
              message: '需要完成邮箱验证，正在跳转验证页面。'
            });
          }
        } catch {}
      }
      const otpSession = trimStr(data.otpSession);
      if (data.need2FA === true && otpSession) {
        return post({ outcome: 'require-2fa', writeSent: true, otpSession });
      }
      return post({ outcome: 'credential-submit', writeSent: true });
    }
    if (isObject(data) && data.success === false && (res.ok || bodyMessage)) {
      return post({
        outcome: 'rejected',
        writeSent: true,
        message: bodyMessage || '登录失败，请检查账号或密码后重试。',
        code: typeof data.code === 'string' ? data.code : undefined,
        status: res.status
      });
    }
    if (res.ok && isObject(data)) {
      return post({ outcome: 'uncertain', writeSent: true, reason: 'unexpected-json', status: res.status });
    }
    post({ outcome: 'uncertain', writeSent: true, reason: data ? 'http-error' : 'non-json', status: res.status });
  };`;
}

function nodeSeekSignInJs(payloadAndHeaders: string) {
  return `      let storedSecurityToken = '';
      try {
        storedSecurityToken = String((window.localStorage && window.localStorage.getItem('security_token')) || '').trim();
      } catch {}
${payloadAndHeaders}
      if (storedSecurityToken) headers['x-security-token'] = storedSecurityToken;
      writeSent = true;
      const res = await fetchWithTimeout('/api/account/signIn', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(payload)
      });
      await handleNodeSeekResponse(res);`;
}

export function buildNodeSeekCredentialSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  turnstileToken: string
): string {
  return loginSubmissionScript(
    `${stage2CommonPreamble('nodeseek', attemptId)}
${nodeSeekSignInResponseHandlerJs()}
  const account = ${safeInjectedJson(account)};
  const secret = ${safeInjectedJson(secret)};
  const turnstileToken = ${safeInjectedJson(turnstileToken)};`,
    nodeSeekSignInJs(`      const payload = { username: account, password: secret };
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-captcha-token': turnstileToken,
        'x-captcha-source': 'turnstile'
      };`)
  );
}

export function buildNodeSeekTwoFactorSubmitScript(attemptId: string, otpSession: string, otpCode: string): string {
  return loginSubmissionScript(
    `${stage2CommonPreamble('nodeseek', attemptId)}
${nodeSeekSignInResponseHandlerJs()}
  const otpSession = ${safeInjectedJson(otpSession)};
  const otpCode = ${safeInjectedJson(otpCode)};`,
    nodeSeekSignInJs(`      const payload = {
        otp_code: otpCode,
        otp_session: otpSession
      };
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      };`)
  );
}

const EMPTY_YAOHUO_CAPTCHA_FIELDS = {
  'cf-turnstile-response': '',
  aliyunCaptchaVerifyParam: '',
  elLotNumber: '',
  elCaptchaOutput: '',
  elPassToken: '',
  elGenTime: ''
};

export function buildYaohuoCredentialSubmitScript(
  attemptId: string,
  account: string,
  secret: string,
  engine: YaohuoCaptchaEngine,
  captchaPayload: TurnstileCaptchaPayload | EngageLabCaptchaPayload | AliyunCaptchaPayload
): string {
  const specificFields =
    engine === 'cloudflare' && captchaPayload.provider === 'turnstile'
      ? { 'cf-turnstile-response': captchaPayload.token }
      : engine === 'engagelab' && captchaPayload.provider === 'engagelab'
        ? {
            elLotNumber: captchaPayload.lotNumber,
            elCaptchaOutput: captchaPayload.captchaOutput,
            elPassToken: captchaPayload.passToken,
            elGenTime: captchaPayload.genTime
          }
        : engine === 'aliyun' && captchaPayload.provider === 'aliyun'
          ? { aliyunCaptchaVerifyParam: captchaPayload.captchaVerifyParam }
          : null;
  if (!specificFields) {
    throw new Error(`Yaohuo engine "${engine}" does not match captcha payload provider "${captchaPayload.provider}"`);
  }
  const captchaFields = { ...EMPTY_YAOHUO_CAPTCHA_FIELDS, captchaProvider: engine, ...specificFields };

  return loginSubmissionScript(
    `${stage2CommonPreamble('yaohuo', attemptId)}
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
  };`,
    `      const getRes = await fetchWithTimeout('/waplogin.aspx?siteid=1000', {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
      });
      const getHtml = await getRes.text().catch(() => '');
      if (isCloudflareChallengeBody(getRes, getHtml)) {
        return post({ outcome: 'redirect-site-login', writeSent: false, reason: 'cf-challenge', captchaUnused: true, status: getRes.status });
      }
      if (!getRes.ok) {
        return post({
          outcome: 'rejected',
          writeSent: false,
          reason: 'preflight-http-error',
          status: getRes.status,
          message: '妖火登录页返回 HTTP ' + getRes.status + '，本次未发送登录请求。'
        });
      }
      const getDoc = new DOMParser().parseFromString(getHtml, 'text/html');
      const form =
        getDoc.querySelector('form[name="login"]') ||
        Array.from(getDoc.querySelectorAll('form')).find((candidate) =>
          /waplogin\\.aspx/i.test(String(candidate.getAttribute('action') || ''))
        );
      if (!form) {
        if (isRiskPage(getHtml)) {
          return post({
            outcome: 'redirect-site-login',
            writeSent: false,
            reason: 'yaohuo-risk',
            status: getRes.status,
            message: '妖火登录页触发访问验证，请改用原站网页登录。'
          });
        }
        return post({ outcome: 'uncertain', writeSent: false, reason: 'missing-login-form', status: getRes.status });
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
      if (isCloudflareChallengeBody(postRes, postHtml)) {
        return post({ outcome: 'redirect-site-login', writeSent: true, reason: 'cf-challenge', status: postRes.status });
      }
      if (!postRes.ok) {
        return post({ outcome: 'uncertain', writeSent: true, reason: 'http-error', status: postRes.status });
      }
      if (!postHtml.trim()) {
        return post({ outcome: 'uncertain', writeSent: true, reason: 'empty-html', status: postRes.status });
      }
      const postDoc = new DOMParser().parseFromString(postHtml, 'text/html');
      const hasLoginForm = Boolean(
        postDoc.querySelector('form[name="login"] #logname[name="logname"]') &&
          postDoc.querySelector('form[name="login"] input[name="logpass"]')
      );
      if (!hasLoginForm && isRiskPage(postHtml)) {
        return post({
          outcome: 'redirect-site-login',
          writeSent: true,
          reason: 'yaohuo-risk',
          status: postRes.status,
          message: '妖火触发访问验证，请改用原站网页登录完成验证。'
        });
      }
      const tipTexts = Array.from(postDoc.querySelectorAll('.tip'))
        .filter((node) => !node.closest(tipExcludedSelector))
        .map((node) => String(node.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const tipText = tipTexts.find((text) => /登录成功/.test(text)) || tipTexts[0] || '';
      if (tipText && /登录成功/.test(tipText)) {
        return post({ outcome: 'credential-submit', writeSent: true, status: postRes.status });
      }
      const selfNav = parseSelfNav(postDoc);
      if (selfNav) {
        return post({
          outcome: 'credential-submit',
          writeSent: true,
          status: postRes.status,
          ...selfNav
        });
      }
      if (tipText) {
        return post({ outcome: 'rejected', writeSent: true, status: postRes.status, message: tipText });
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
        return post({ outcome: 'credential-submit', writeSent: true, status: postRes.status });
      }
      post({
        outcome: 'uncertain',
        writeSent: true,
        status: postRes.status,
        reason: hasLoginForm ? 'returned-to-login-form' : 'unclassified-html'
      });`
  );
}

export function buildSiteLogoutScript(site: CustomLoginSite, attemptId: string, username: string): string {
  return loginSubmissionScript(
    `${stage2CommonPreamble(site, attemptId)}
  const username = ${safeInjectedJson(username)};
  const ajaxHeaders = { Accept: 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' };`,
    `      const denied = (response, text) => {
        const challenge = isCloudflareChallengeBody(response, text);
        if (!challenge && response.ok) return false;
        const reason = challenge ? 'cf-challenge' : response.status === 429 ? 'rate-limited' : 'http-error';
        const message = challenge ? '退出登录需要先完成网站验证。'
          : response.status === 429 ? '原站限制了请求频率，请稍后再试。'
          : '原站返回 HTTP ' + response.status + '，暂时无法退出。';
        post({ outcome: writeSent ? 'uncertain' : 'rejected', writeSent, status: response.status, reason, message });
        return true;
      };
      // NodeSeek's page handler overrides the logout link with a POST.
      let path = '/api/account/signOut';
      let request = { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-challenge': 'simple-token' } };
      if (site === 'linuxdo') {
        const csrfResponse = await fetchWithTimeout('/session/csrf', { credentials: 'include', headers: ajaxHeaders });
        const text = await csrfResponse.text();
        if (denied(csrfResponse, text)) return;
        const csrf = trimStr(parseJson(text)?.csrf);
        if (!csrf || !username || username === '.' || username === '..') {
          return post({ outcome: 'rejected', writeSent, status: csrfResponse.status, reason: 'csrf-unavailable', message: '未取得退出凭据，本次未发送退出请求，请稍后重试。' });
        }
        path = '/session/' + encodeURIComponent(username);
        request = { method: 'DELETE', headers: { ...ajaxHeaders, 'X-CSRF-Token': csrf, 'Discourse-Logged-In': 'true', 'Discourse-Present': 'true' } };
      } else if (site === 'yaohuo') {
        const page = await fetchWithTimeout('/myfile.aspx', { credentials: 'include' });
        const html = await page.text();
        if (denied(page, html)) return;
        const doc = new DOMParser().parseFromString(html, 'text/html');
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
          return post({ outcome: 'rejected', writeSent, message: '未找到可提交的妖火原站退出表单。' });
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
      const text = await response.text();
      if (denied(response, text)) return;
      const finalUrl = response.url ? new URL(response.url) : null;
      let receipt;
      if (response.status === 200 && finalUrl && finalUrl.origin === expectedOrigin) {
        const exactEndpoint = !response.redirected && finalUrl.href === new URL(path, expectedOrigin).href;
        if (site === 'linuxdo' && exactEndpoint && /application\\/json/i.test(response.headers.get('content-type') || '')) {
          const data = parseJson(text);
          if (isObject(data) && trimStr(data.redirect_url) && !('error' in data) && !('errors' in data)) receipt = 'discourse-logout';
        } else if (site === 'nodeseek' && exactEndpoint) {
          receipt = 'nodeseek-response';
        } else if (site === 'yaohuo' && finalUrl.pathname.toLowerCase() === '/waplogin.aspx' &&
                   finalUrl.searchParams.getAll('siteid').length === 1 && finalUrl.searchParams.get('siteid') === '1000') {
          const form = new DOMParser().parseFromString(text, 'text/html').querySelector('form[name="login"]');
          if (form?.method.toLowerCase() === 'post' && new URL(form.getAttribute('action') || finalUrl.href, finalUrl).origin === expectedOrigin && form.querySelector('#logname[name="logname"]') &&
              form.querySelector('#password[name="logpass"]')) receipt = 'yaohuo-login-form';
        }
      }
      post({ outcome: 'logout-submit', writeSent, status: response.status, receipt });`,
    false
  );
}

const STAGE2_SITE_LOGIN_REDIRECT_REASONS = new Set<Stage2SiteLoginRedirectReason>([
  'nodeseek-email-signin',
  'nodeseek-risk-403',
  'yaohuo-risk',
  'cf-challenge'
]);
const STAGE2_LOGOUT_RECEIPTS: Record<CustomLoginSite, 'discourse-logout' | 'nodeseek-response' | 'yaohuo-login-form'> =
  {
    linuxdo: 'discourse-logout',
    nodeseek: 'nodeseek-response',
    yaohuo: 'yaohuo-login-form'
  };

function isCustomLoginSite(value: unknown): value is CustomLoginSite {
  return value === 'linuxdo' || value === 'nodeseek' || value === 'yaohuo';
}

function isStage1Provider(value: unknown): value is Stage1CaptchaProvider {
  return value === 'turnstile' || value === 'hcaptcha' || value === 'engagelab' || value === 'aliyun';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseBridgePayload(
  data: unknown,
  expectedSite?: CustomLoginSite
): (Record<string, unknown> & { site: CustomLoginSite }) | null {
  try {
    const raw = typeof data === 'string' ? JSON.parse(data) : data;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const msg = raw as Record<string, unknown>;
    if (!isCustomLoginSite(msg.site) || (expectedSite && msg.site !== expectedSite)) return null;
    return msg as Record<string, unknown> & { site: CustomLoginSite };
  } catch {
    return null;
  }
}

export function parseStage1BridgeMessage(
  data: unknown,
  expectedSite?: CustomLoginSite,
  expectedNonce?: string
): Stage1BridgeMessage | null {
  const msg = parseBridgePayload(data, expectedSite);
  if (!msg || !isStage1Provider(msg.provider)) return null;
  const nonce = nonEmptyString(msg.nonce);
  if (!nonce || (expectedNonce && nonce !== expectedNonce)) return null;
  const base = { site: msg.site, provider: msg.provider, nonce };

  switch (msg.type) {
    case 'stage1-status':
      return msg.status === 'loading' || msg.status === 'ready' || msg.status === 'slow'
        ? { ...base, type: 'stage1-status', status: msg.status }
        : null;
    case 'stage1-challenge':
      return msg.site === 'linuxdo' && msg.provider === 'hcaptcha' && typeof msg.open === 'boolean'
        ? { type: 'stage1-challenge', site: 'linuxdo', provider: 'hcaptcha', nonce, open: msg.open }
        : null;
    case 'stage1-expired':
      return { ...base, type: 'stage1-expired' };
    case 'stage1-close':
      return msg.reason === 'userDismiss' ? { ...base, type: 'stage1-close', reason: 'userDismiss' } : null;
    case 'stage1-error': {
      const reason = STAGE1_ERROR_REASONS.find((value) => value === msg.reason);
      if (!reason) return null;
      const code = nonEmptyString(msg.code);
      return {
        ...base,
        type: 'stage1-error',
        reason,
        message: nonEmptyString(msg.message) || '人机验证失败，请重试。',
        ...(code ? { code } : {})
      };
    }
    case 'stage1-token': {
      const obtainedAt = isPositiveFinite(msg.obtainedAt as number | undefined)
        ? (msg.obtainedAt as number)
        : Date.now();
      if (msg.provider === 'turnstile' || msg.provider === 'hcaptcha') {
        const token = nonEmptyString(msg.token);
        return token ? { ...base, type: 'stage1-token', payload: { provider: msg.provider, token, obtainedAt } } : null;
      }
      if (msg.provider === 'engagelab') {
        const lotNumber = nonEmptyString(msg.lotNumber);
        const captchaOutput = nonEmptyString(msg.captchaOutput);
        const passToken = nonEmptyString(msg.passToken);
        const genTime = nonEmptyString(msg.genTime);
        return lotNumber && captchaOutput && passToken && genTime
          ? {
              ...base,
              type: 'stage1-token',
              payload: { provider: 'engagelab', lotNumber, captchaOutput, passToken, genTime, obtainedAt }
            }
          : null;
      }
      const captchaVerifyParam = nonEmptyString(msg.captchaVerifyParam);
      return captchaVerifyParam
        ? { ...base, type: 'stage1-token', payload: { provider: 'aliyun', captchaVerifyParam, obtainedAt } }
        : null;
    }
    default:
      return null;
  }
}

export function parseStage2BridgeMessage(
  data: unknown,
  expectedSite?: CustomLoginSite,
  expectedAttemptId?: string
): Stage2BridgeMessage | null {
  const msg = parseBridgePayload(data, expectedSite);
  if (!msg) return null;
  const attemptId = nonEmptyString(msg.attemptId);
  if (!attemptId || (expectedAttemptId && attemptId !== expectedAttemptId)) return null;

  if (msg.type === 'stage2-ready') return { type: 'stage2-ready', site: msg.site, attemptId };
  if (msg.type !== 'stage2-result' || typeof msg.writeSent !== 'boolean') return null;

  const { writeSent } = msg;
  const status = finiteNumber(msg.status);
  const statusField = status !== undefined ? { status } : {};
  const base = { type: 'stage2-result' as const, site: msg.site, attemptId, writeSent };

  switch (msg.outcome) {
    case 'logout-submit': {
      if (!writeSent) return null;
      const expectedReceipt = STAGE2_LOGOUT_RECEIPTS[msg.site];
      const receipt = status === 200 && msg.receipt === expectedReceipt ? expectedReceipt : undefined;
      return { ...base, outcome: 'logout-submit', writeSent: true, status, receipt };
    }
    case 'discourse-session': {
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
    case 'otp-redirected':
      return msg.site === 'linuxdo' && writeSent
        ? { type: 'stage2-result', site: 'linuxdo', attemptId, outcome: 'otp-redirected', writeSent: true }
        : null;
    case 'credential-submit': {
      if (!writeSent) return null;
      const userId = nonEmptyString(msg.userId);
      const username = nonEmptyString(msg.username);
      return {
        ...base,
        outcome: 'credential-submit',
        writeSent: true,
        ...statusField,
        ...(userId ? { userId } : {}),
        ...(username ? { username } : {})
      };
    }
    case 'require-2fa': {
      if (!writeSent) return null;
      if (msg.site === 'nodeseek') {
        const otpSession = nonEmptyString(msg.otpSession);
        return otpSession
          ? { type: 'stage2-result', site: 'nodeseek', attemptId, outcome: 'require-2fa', writeSent: true, otpSession }
          : null;
      }
      if (msg.site === 'linuxdo') {
        const error = nonEmptyString(msg.error);
        const hCaptchaTempExpiresAt = finiteNumber(msg.hCaptchaTempExpiresAt);
        return {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId,
          outcome: 'require-2fa',
          writeSent: true,
          reason: nonEmptyString(msg.reason) || 'invalid_second_factor',
          ...(error ? { error } : {}),
          ...(typeof msg.totpEnabled === 'boolean' ? { totpEnabled: msg.totpEnabled } : {}),
          ...(typeof msg.backupEnabled === 'boolean' ? { backupEnabled: msg.backupEnabled } : {}),
          ...(hCaptchaTempExpiresAt ? { hCaptchaTempExpiresAt } : {})
        };
      }
      return null;
    }
    case 'redirect-site-login': {
      if (typeof msg.reason !== 'string' || !STAGE2_SITE_LOGIN_REDIRECT_REASONS.has(msg.reason as never)) return null;
      const reason = msg.reason as Stage2SiteLoginRedirectReason;
      const rawTargetUrl = nonEmptyString(msg.targetUrl);
      const targetUrl = rawTargetUrl
        ? (validateSameOriginRedirectUrl(
            reason === 'nodeseek-email-signin' ? 'nodeseek' : msg.site,
            rawTargetUrl,
            reason === 'nodeseek-email-signin' ? '/emailSignIn.html' : undefined
          ) ?? undefined)
        : undefined;
      if (reason === 'nodeseek-email-signin' && !targetUrl) return null;
      const message = nonEmptyString(msg.message);
      return {
        ...base,
        outcome: 'redirect-site-login',
        reason,
        ...(!writeSent && reason === 'cf-challenge' && msg.captchaUnused === true
          ? { captchaUnused: true as const }
          : {}),
        ...(targetUrl ? { targetUrl } : {}),
        ...(message ? { message } : {}),
        ...statusField
      };
    }
    case 'rejected': {
      const message = nonEmptyString(msg.message);
      if (!message) return null;
      const code = nonEmptyString(msg.code);
      const reason = nonEmptyString(msg.reason);
      return {
        ...base,
        outcome: 'rejected',
        message,
        ...(code ? { code } : {}),
        ...(reason ? { reason } : {}),
        ...statusField
      };
    }
    case 'uncertain': {
      const message = nonEmptyString(msg.message);
      return {
        ...base,
        outcome: 'uncertain',
        reason: nonEmptyString(msg.reason) || 'unknown',
        ...(message ? { message } : {}),
        ...statusField
      };
    }
    default:
      return null;
  }
}
