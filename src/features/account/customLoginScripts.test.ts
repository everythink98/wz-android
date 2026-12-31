// @vitest-environment jsdom
import type { CustomLoginSite } from '@/domain/session/customLoginMachine';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLinuxDoCredentialSubmitScript,
  buildLinuxDoOtpRedeemScript,
  buildLinuxDoTwoFactorSubmitScript,
  buildNodeSeekCredentialSubmitScript,
  buildNodeSeekEmailScript,
  buildNodeSeekTwoFactorSubmitScript,
  buildSiteLogoutScript,
  buildStage1CaptchaHtml,
  buildStage1TurnstileResetScript,
  buildStage2ShellHtml,
  buildYaohuoCredentialSubmitScript,
  computeAliyunCaptchaRem,
  computeHCaptchaSize,
  getCustomLoginSiteOrigin,
  getStage1AllowedSubframeOrigins,
  getStage1ContentSecurityPolicy,
  isStage1CaptchaPayloadExpired,
  isTrustedCustomLoginMessageOrigin,
  parseStage1BridgeMessage,
  parseStage2BridgeMessage,
  STAGE1_CAPTCHA_DEFAULTS,
  validateSameOriginRedirectUrl
} from './customLoginScripts';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';

// The browser identifier stays in the WebView. Use a deterministic provider in the VM without fingerprinting CI.
vi.mock('@/platform/web/nodeSeekIntegrity.generated.json', () => ({
  default: {
    source: `const FingerprintJS = {
      load: async options => {
        if (options.monitoring !== false) throw new Error('Monitoring must be disabled');
        return { get: async () => ({ visitorId: 'local-browser' }) };
      }
    };`
  }
}));

function jsonReply(data: object, status = 200) {
  return new Response(JSON.stringify(data), { status });
}

function extractInlineScript(html: string) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error('Expected inline <script> in generated HTML');
  return match[1];
}

function extractCspMeta(html: string) {
  const match = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  if (!match) throw new Error('Expected Content-Security-Policy <meta> in generated HTML');
  return match[1]
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function createBrowserSandbox(site: CustomLoginSite, extraWindow: Record<string, unknown> = {}) {
  const origin = getCustomLoginSiteOrigin(site);
  const postMessage = vi.fn<(message: string) => void>();
  const storageMap = new Map<string, string>();
  const localStorageMock = {
    getItem: vi.fn((key: string) => (storageMap.has(key) ? storageMap.get(key)! : null)),
    setItem: vi.fn((key: string, value: string) => {
      storageMap.set(key, String(value));
    }),
    removeItem: vi.fn((key: string) => {
      storageMap.delete(key);
    })
  };
  const location = { href: `${origin}/`, origin };
  const windowEvents = new EventTarget();
  const browserWindow: Record<string, unknown> = {
    ReactNativeWebView: { postMessage },
    localStorage: localStorageMock,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    ...extraWindow
  };
  browserWindow.top = browserWindow;
  const fetchMock = vi.fn();
  const context: Record<string, unknown> = {
    window: browserWindow,
    document,
    location,
    URL,
    URLSearchParams,
    DOMParser,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    fetch: fetchMock,
    localStorage: localStorageMock
  };
  async function submit(script: string) {
    runInNewContext(script, context);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1), { interval: 1 });
    return postMessage.mock.calls[0][0];
  }
  const postedParams = () => new URLSearchParams(String(fetchMock.mock.calls[1][1].body));
  return {
    origin,
    postedParams,
    windowEvents,
    browserWindow,
    context,
    postMessage,
    submit,
    fetchMock,
    storageMap
  };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('Original-site logout requests', () => {
  it.each([true, false])('only admits a protected shell with single-use transfers (supported=%s)', (supported) => {
    const sandbox = createBrowserSandbox('nodeseek', { fetch: { __wzTransfersBodies: supported } });
    runInNewContext(extractInlineScript(buildStage2ShellHtml('nodeseek', 'protected', true)), sandbox.context);
    const message = parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'nodeseek', 'protected');
    expect(message).toMatchObject(
      supported
        ? { type: 'stage2-ready' }
        : { outcome: 'rejected', writeSent: false, message: expect.stringContaining('WebView') }
    );
    expect(sandbox.fetchMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('follows a protected logout POST only as a fresh same-origin GET (same=%s)', async (same) => {
    const sandbox = createBrowserSandbox('yaohuo', { fetch: { __wzTransfersBodies: true } });
    const path = '/waplogin.aspx?siteid=1000';
    const target = (same ? sandbox.origin : 'https://other.example') + path;
    const result = new Response(
      '<form method="post" name="login" action="/waplogin.aspx"><input name="logname" id="logname"><input name="logpass" id="password"></form>'
    );
    Object.defineProperty(result, 'url', { value: target });
    sandbox.fetchMock
      .mockResolvedValueOnce(
        new Response(
          '<form action="/myfile.aspx?siteid=1000" method="post"><input name="isGO" value="test"><input name="__CSRFToken" value="test"><button>退出登录</button></form>'
        )
      )
      .mockResolvedValueOnce(new Response('', { status: 409, headers: { 'X-WZ-Next-Get': target } }))
      .mockResolvedValueOnce(result);
    const message = await sandbox.submit(buildSiteLogoutScript('yaohuo', 'protected', 'fixture'));
    expect(sandbox.fetchMock.mock.calls.map(([, request]) => request.method ?? 'GET')).toEqual(
      same ? ['GET', 'POST', 'GET'] : ['GET', 'POST']
    );
    if (same) {
      const [url, read] = sandbox.fetchMock.mock.calls[2];
      expect(url).toBe(target);
      expect(read).not.toHaveProperty('body');
      expect(read).not.toHaveProperty('headers');
      expect(parseStage2BridgeMessage(message)).toMatchObject({ receipt: 'yaohuo-login-form' });
    } else expect(parseStage2BridgeMessage(message)).toMatchObject({ writeSent: true, outcome: 'uncertain' });
  });

  it.each([
    [403, '<title>NodeSeek | security check</title>', true],
    [403, '<script src="/cdn-cgi/challenge-platform/foo"></script>', true],
    [403, '<div class="cf-turnstile"></div>', true],
    [403, '<h1>Forbidden</h1>', false],
    [200, '<form>Login<div class="cf-turnstile"></div></form>', false],
    [200, '<p>Home</p><script src="/cdn-cgi/challenge-platform/foo"></script>', false]
  ] as const)('identifies headerless NodeSeek challenges for HTTP %s %s', async (status, body, challenge) => {
    for (const script of [
      buildSiteLogoutScript('nodeseek', 'blocked', 'sample'),
      buildNodeSeekCredentialSubmitScript('blocked', 'sample', 'sample', 'fixture')
    ]) {
      const sandbox = createBrowserSandbox('nodeseek');
      sandbox.fetchMock.mockResolvedValueOnce(new Response(body, { status, headers: { 'Content-Type': 'text/html' } }));
      const posted = await sandbox.submit(script);
      const result = JSON.parse(posted);
      expect(result.reason === 'cf-challenge').toBe(challenge);
      expect(result.writeSent).toBe(true);
    }
  });

  it.each(['linuxdo', 'nodeseek', 'yaohuo'] as const)(
    'reports a challenge separately from ordinary failures for %s logout',
    async (site) => {
      for (const [status, challenge] of [
        [403, true],
        [429, true],
        [403, false],
        [429, false]
      ] as const) {
        const sandbox = createBrowserSandbox(site);
        sandbox.fetchMock.mockResolvedValueOnce(
          new Response('', { status, headers: challenge ? { 'cf-mitigated': 'challenge' } : {} })
        );
        const posted = await sandbox.submit(buildSiteLogoutScript(site, 'denial', 'fixture'));
        expect(parseStage2BridgeMessage(posted, site, 'denial')).toMatchObject({
          status,
          writeSent: site === 'nodeseek',
          reason: challenge ? 'cf-challenge' : status === 429 ? 'rate-limited' : 'http-error'
        });
        expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
      }
    }
  );

  it.each(['nodeseek', 'yaohuo'] as const)('separates a CF challenge from a plain 403 for %s login', async (site) => {
    for (const challenge of [false, true]) {
      const sandbox = createBrowserSandbox(site);
      sandbox.fetchMock.mockResolvedValueOnce(
        new Response('', { status: 403, headers: challenge ? { 'cf-mitigated': 'challenge' } : {} })
      );
      const script =
        site === 'nodeseek'
          ? buildNodeSeekCredentialSubmitScript('blocked', 'sample', 'sample', 'fixture')
          : buildYaohuoCredentialSubmitScript('blocked', 'sample', 'sample', 'cloudflare', {
              provider: 'turnstile',
              token: 'fixture',
              obtainedAt: 1
            });
      const posted = await sandbox.submit(script);
      const result = JSON.parse(posted);
      expect(result.reason === 'cf-challenge').toBe(challenge);
      if (!challenge) expect(result.outcome).not.toBe('redirect-site-login');
    }
  });
  it.each([
    ['{"redirect_url":"/"}', 'application/json', false, true],
    ['{}', 'application/json', false, false],
    ['{"redirect_url":"/","errors":["denied"]}', 'application/json', false, false],
    ['{"redirect_url":"/"}', 'application/json', true, false],
    ['<html>ok</html>', 'text/html', false, false]
  ] as const)(
    'accepts only a direct successful Discourse logout receipt (%s, %s, redirected %s)',
    async (body, mime, redirected, recognized) => {
      const sandbox = createBrowserSandbox('linuxdo');
      const response = new Response(body, { headers: { 'content-type': mime } });
      Object.defineProperties(response, {
        url: { value: sandbox.origin + '/session/fixture' },
        redirected: { value: redirected }
      });
      sandbox.fetchMock.mockResolvedValueOnce(Response.json({ csrf: 'fixture' })).mockResolvedValueOnce(response);
      const posted = await sandbox.submit(buildSiteLogoutScript('linuxdo', 'receipt', 'fixture'));
      const result = parseStage2BridgeMessage(posted, 'linuxdo', 'receipt');
      expect(result).toMatchObject({
        outcome: 'logout-submit',
        status: 200,
        receipt: recognized ? 'discourse-logout' : undefined
      });
    }
  );

  it.each([
    ['/api/account/signOut', false, false, true],
    ['/api/account/signOut', true, false, false],
    ['/api/account/signOut', false, true, false],
    ['https://outside.invalid/api/account/signOut', false, false, false]
  ] as const)(
    'sends the NodeSeek logout POST once and checks the final response (%s, %s, %s)',
    async (path, redirected, challenge, recognized) => {
      const sandbox = createBrowserSandbox('nodeseek');
      const response = new Response('', { headers: challenge ? { 'cf-mitigated': 'challenge' } : {} });
      Object.defineProperties(response, {
        url: { value: new URL(path, sandbox.origin).href },
        redirected: { value: redirected }
      });
      sandbox.fetchMock.mockResolvedValue(response);
      const posted = await sandbox.submit(buildSiteLogoutScript('nodeseek', 'logout-1', 'fixture'));
      expect(sandbox.fetchMock).toHaveBeenCalledExactlyOnceWith(
        '/api/account/signOut',
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-csrf-challenge': 'simple-token' }
        })
      );
      expect(sandbox.fetchMock.mock.calls[0][1]).not.toHaveProperty('body');
      expect(parseStage2BridgeMessage(posted, 'nodeseek', 'logout-1')).toMatchObject(
        challenge
          ? { outcome: 'uncertain', reason: 'cf-challenge', writeSent: true }
          : {
              outcome: 'logout-submit',
              writeSent: true,
              receipt: recognized ? 'nodeseek-response' : undefined
            }
      );
    }
  );

  it('uses a fresh CSRF header for the linux.do current-user DELETE without a Web Push subscription', async () => {
    const sandbox = createBrowserSandbox('linuxdo');
    sandbox.fetchMock
      .mockResolvedValueOnce(Response.json({ csrf: 'csrf-fixture' }))
      .mockResolvedValueOnce(new Response(''));
    await sandbox.submit(buildSiteLogoutScript('linuxdo', 'logout-2', 'fixture-user'));
    expect(sandbox.fetchMock.mock.calls.map(([path]) => path)).toEqual(['/session/csrf', '/session/fixture-user']);
    const request = sandbox.fetchMock.mock.calls[1][1];
    expect(request).toMatchObject({
      method: 'DELETE',
      credentials: 'include',
      headers: { 'X-CSRF-Token': 'csrf-fixture', 'X-Requested-With': 'XMLHttpRequest' }
    });
    expect(request).not.toHaveProperty('body');
  });

  it.each([
    [true, '/waplogin.aspx', true],
    [true, 'https://outside.invalid/login', false],
    [false, '/waplogin.aspx', false]
  ] as const)(
    'submits the Yaohuo form with site CSRF and verifies its returned login form (%s, %s)',
    async (hasToken, action, recognized) => {
      const sandbox = createBrowserSandbox('yaohuo');
      const response = new Response(
        `<form method="post" name="login" action="${action}"><input name="logname" id="logname"><input name="logpass" id="password"></form>`
      );
      Object.defineProperty(response, 'url', { value: sandbox.origin + '/waplogin.aspx?siteid=1000' });
      sandbox.fetchMock
        .mockResolvedValueOnce(
          new Response(`
        <form action="/myfile.aspx?siteid=1000" method="post">
          <input type="hidden" name="isGO" value="command-fixture" />
          ${hasToken ? '<input type="hidden" name="__CSRFToken" value="csrf-fixture" />' : ''}
          <button>退出登录</button>
        </form>`)
        )
        .mockResolvedValueOnce(response);
      const posted = await sandbox.submit(buildSiteLogoutScript('yaohuo', 'logout-3', 'fixture'));
      if (!hasToken) {
        expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
        expect(parseStage2BridgeMessage(posted)).toMatchObject({
          outcome: 'rejected',
          writeSent: false
        });
        return;
      }
      expect(sandbox.fetchMock.mock.calls.map(([path]) => path)).toEqual(['/myfile.aspx', '/myfile.aspx?siteid=1000']);
      const request = sandbox.fetchMock.mock.calls[1][1];
      expect(request).toMatchObject({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      expect(Object.fromEntries(new URLSearchParams(request.body))).toEqual({
        isGO: 'command-fixture',
        __CSRFToken: 'csrf-fixture'
      });
      expect(parseStage2BridgeMessage(posted, 'yaohuo', 'logout-3')).toMatchObject({
        outcome: 'logout-submit',
        writeSent: true,
        receipt: recognized ? 'yaohuo-login-form' : undefined
      });
    }
  );
});

describe('Stage 1 & Stage 2 CSP and subframe security contracts (Section 8.2 #3)', () => {
  it.each([
    [
      'turnstile',
      'nodeseek',
      'https://challenges.cloudflare.com',
      ['https://challenges.cloudflare.com', 'about:blank', 'about:srcdoc']
    ],
    [
      'hcaptcha',
      'linuxdo',
      'https://hcaptcha.com https://*.hcaptcha.com',
      ['https://hcaptcha.com', 'https://*.hcaptcha.com', 'about:blank', 'about:srcdoc']
    ],
    ['engagelab', 'yaohuo', 'https://*.engagelab.com', ['https://*.engagelab.com', 'about:blank', 'about:srcdoc']],
    [
      'aliyun',
      'yaohuo',
      'https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com',
      ['https://*.alicdn.com', 'https://*.aliyuncs.com', 'https://*.aliyun.com', 'about:blank', 'about:srcdoc']
    ]
  ] as const)(
    'emits exact CSP frame-src, form-action none, and matching native subframe allowlist for %s',
    (provider, site, expectedFrameSrc, expectedOrigins) => {
      const html = buildStage1CaptchaHtml({ site, provider, nonce: 'nonce_123456' });
      const csp = extractCspMeta(html);
      expect(csp).toBe(getStage1ContentSecurityPolicy(provider));
      expect(csp).toContain(`frame-src ${expectedFrameSrc};`);
      expectIncludes(csp, "form-action 'none'", "frame-ancestors 'none'");
      expect(getStage1AllowedSubframeOrigins(provider)).toEqual(expectedOrigins);
      expect(html).not.toMatch(/<form\b/i);
      expect(html).not.toMatch(/<iframe\b/i);
    }
  );
  it('builds Stage 2 shell HTML with strict zero-3p-script CSP, form-action none, and zero iframes', () => {
    for (const site of ['linuxdo', 'nodeseek', 'yaohuo'] as const) {
      const html = buildStage2ShellHtml(site, 'attempt_001');
      const csp = extractCspMeta(html);
      expectIncludes(
        csp,
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "connect-src 'self'",
        "frame-src 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'"
      );
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<iframe\b/i);
      expect(html).not.toMatch(/<form\b/i);

      const sandbox = createBrowserSandbox(site);
      runInNewContext(extractInlineScript(html), sandbox.context);
      expect(sandbox.postMessage).toHaveBeenCalledTimes(1);
      expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], site, 'attempt_001')).toEqual({
        type: 'stage2-ready',
        site,
        attemptId: 'attempt_001'
      });
    }
  });

  it('validates message origin and same-origin redirect URLs strictly', () => {
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://linux.do')).toBe(true);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://linux.do/')).toBe(true);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://linux.do/latest#topic/1')).toBe(true);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'http://linux.do/')).toBe(false);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://linux.do:8443/')).toBe(false);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://user:sec@linux.do/')).toBe(false);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://:sec@linux.do/')).toBe(false);
    expect(isTrustedCustomLoginMessageOrigin('linuxdo', 'https://linux.do.evil.test/')).toBe(false);

    expect(validateSameOriginRedirectUrl('nodeseek', '/emailSignIn.html?code=xyz', '/emailSignIn.html')).toBe(
      'https://www.nodeseek.com/emailSignIn.html?code=xyz'
    );
    expect(
      validateSameOriginRedirectUrl('nodeseek', '//evil.test/emailSignIn.html?code=xyz', '/emailSignIn.html')
    ).toBeNull();
    expect(
      validateSameOriginRedirectUrl('nodeseek', 'https://evil.test/emailSignIn.html?code=xyz', '/emailSignIn.html')
    ).toBeNull();
  });
});

describe('Stage 1 captcha HTML execution (Section 8.2 #4)', () => {
  it('accepts captcha widget failures but rejects native WebView failures from page messages', () => {
    const error = { type: 'stage1-error', site: 'yaohuo', provider: 'turnstile', nonce: 'fixture' };
    const parse = (reason: string) => parseStage1BridgeMessage({ ...error, reason }, 'yaohuo', error.nonce);
    expect(parse('widget-error')).toMatchObject({ ...error, reason: 'widget-error' });
    expect(parse('renderer-gone')).toBeNull();
    expect(parse('webview-error')).toBeNull();
  });

  it('resizes Turnstile in the document without reloading its script or widget', () => {
    const options = { site: 'nodeseek', provider: 'turnstile', nonce: 'resizing' } as const;
    const html = buildStage1CaptchaHtml(options);
    expect(buildStage1CaptchaHtml({ ...options, containerWidth: 260 }) === html).toBe(true);
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    document.body.innerHTML = parsed.body.innerHTML;
    const root = document.getElementById('turnstile-wrap')!;
    const render = vi.fn(() => 'widget');
    const sandbox = createBrowserSandbox('nodeseek', { innerWidth: 360, turnstile: { render } });
    runInNewContext(extractInlineScript(html), sandbox.context);
    for (const [width, scale] of [
      [240, 0.7895],
      [180, 0.72],
      [360, 1]
    ]) {
      sandbox.browserWindow.innerWidth = width;
      sandbox.windowEvents.dispatchEvent(new Event('resize'));
      expect(root.style.getPropertyValue('--captcha-scale')).toBe(String(scale));
    }
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a late SDK from a slow check and bounds repeated Turnstile errors', () => {
    vi.useFakeTimers();
    const options = { site: 'nodeseek', provider: 'turnstile', nonce: 'slow_check' } as const;
    document.body.innerHTML = '<div id="turnstile-slot"></div>';
    const sandbox = createBrowserSandbox(options.site);
    const last = () => parseStage1BridgeMessage(sandbox.postMessage.mock.calls.at(-1)![0], options.site, options.nonce);
    runInNewContext(extractInlineScript(buildStage1CaptchaHtml(options)), sandbox.context);
    vi.advanceTimersByTime(15_000);
    expect(last()).toMatchObject({ type: 'stage1-status', status: 'slow' });

    const render = vi.fn((_el: unknown, _params: Record<string, () => void>) => 'existing-widget');
    const reset = vi.fn();
    sandbox.browserWindow.turnstile = { render, reset };
    (sandbox.browserWindow.__wzTurnstileOnLoad as () => void)();
    const params = render.mock.calls[0][1];
    vi.advanceTimersByTime(7999);
    expect(last()).toMatchObject({ type: 'stage1-status', status: 'loading' });
    vi.advanceTimersByTime(1);
    expect(last()).toMatchObject({ type: 'stage1-status', status: 'checking-slow' });
    expect(reset).not.toHaveBeenCalled();

    params['error-callback']();
    expect(last()).toMatchObject({ type: 'stage1-error', reason: 'widget-error' });
    runInNewContext(buildStage1TurnstileResetScript(), sandbox.context);
    expect(reset).toHaveBeenCalledWith('existing-widget');
    vi.advanceTimersByTime(8000);
    expect(last()).toMatchObject({ type: 'stage1-status', status: 'slow' });
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(8000);
      params['error-callback']();
      expect(last()).toMatchObject({ type: 'stage1-status', status: 'slow' });
    }
    vi.advanceTimersByTime(6000);
    expect(last()).toMatchObject({ type: 'stage1-error', reason: 'load-timeout' });
    params['error-callback']();
    expect(last()).toMatchObject({ type: 'stage1-error', reason: 'load-timeout' });
    params['before-interactive-callback']();
    expect(last()).toMatchObject({ type: 'stage1-status', status: 'ready' });
    expect(render).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(sandbox.fetchMock).not.toHaveBeenCalled();
  });

  it('only times the work before and after interaction and ignores a reset arriving after success', () => {
    vi.useFakeTimers();

    const html = buildStage1CaptchaHtml({
      site: 'yaohuo',
      provider: 'turnstile',
      nonce: 'nonce_yh_cf_1',
      containerWidth: 260,
      theme: 'dark'
    });
    document.body.innerHTML = '<div id="turnstile-wrap"><div id="turnstile-slot"></div></div>';

    let capturedOptions: Record<string, unknown> | undefined;
    const render = vi.fn((_el: unknown, opts: Record<string, unknown>) => {
      capturedOptions = opts;
      return 'widget-1';
    });
    const reset = vi.fn();
    const remove = vi.fn();
    const sandbox = createBrowserSandbox('yaohuo', {
      turnstile: { render, reset, remove }
    });

    runInNewContext(extractInlineScript(html), sandbox.context);
    expect(render).toHaveBeenCalledTimes(1);
    expect(capturedOptions).toMatchObject({
      sitekey: STAGE1_CAPTCHA_DEFAULTS.turnstile.yaohuoSiteKey,
      action: 'login',
      size: 'flexible',
      language: 'zh-cn',
      theme: 'dark'
    });

    sandbox.postMessage.mockClear();
    vi.advanceTimersByTime(8000);
    expect(sandbox.postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sandbox.postMessage.mock.calls[0][0])).toMatchObject({
      type: 'stage1-status',
      status: 'checking-slow'
    });
    const interactive = capturedOptions!['before-interactive-callback'] as () => void;
    interactive();
    expect(JSON.parse(sandbox.postMessage.mock.calls.at(-1)![0])).toMatchObject({
      type: 'stage1-status',
      status: 'ready'
    });
    sandbox.postMessage.mockClear();
    vi.advanceTimersByTime(31_000);
    expect(sandbox.postMessage).not.toHaveBeenCalled();

    const leftInteractive = capturedOptions!['after-interactive-callback'] as () => void;
    leftInteractive();
    vi.advanceTimersByTime(8000);
    expect(JSON.parse(sandbox.postMessage.mock.calls.at(-1)![0])).toMatchObject({ status: 'checking-slow' });

    // Turnstile completes -> emits stage1-token only, ZERO fetch/POST calls (LIVE-ACCOUNT-02)
    (capturedOptions!.callback as (token: string) => void)('cf-turnstile-tok');
    expect(sandbox.fetchMock).not.toHaveBeenCalled();
    const tokenMsg = parseStage1BridgeMessage(
      sandbox.postMessage.mock.calls[sandbox.postMessage.mock.calls.length - 1][0],
      'yaohuo',
      'nonce_yh_cf_1'
    );
    expect(tokenMsg).toMatchObject({
      type: 'stage1-token',
      provider: 'turnstile',
      payload: { provider: 'turnstile', token: 'cf-turnstile-tok' }
    });
    sandbox.postMessage.mockClear();
    leftInteractive();
    vi.advanceTimersByTime(31_000);
    expect(sandbox.postMessage).not.toHaveBeenCalled();

    // A retry tap already crossing the bridge must not reset a newly solved challenge.
    runInNewContext(buildStage1TurnstileResetScript(), sandbox.context);
    expect(reset).not.toHaveBeenCalled();
    sandbox.windowEvents.dispatchEvent(new Event('pagehide'));
    expect(remove).toHaveBeenCalledWith('widget-1');
  });

  it('resets an idle challenge on demand and offers a fresh load if the SDK can no longer reset it', () => {
    vi.useFakeTimers();
    const options = { site: 'nodeseek', provider: 'turnstile', nonce: 'idle_widget' } as const;
    const render = vi.fn((_el: unknown, _params: Record<string, () => void>) => 'widget');
    const reset = vi.fn();
    const sandbox = createBrowserSandbox(options.site, { turnstile: { render, reset } });
    const last = () => parseStage1BridgeMessage(sandbox.postMessage.mock.calls.at(-1)![0], options.site, options.nonce);
    document.body.innerHTML = '<div id="turnstile-slot"></div>';
    runInNewContext(extractInlineScript(buildStage1CaptchaHtml(options)), sandbox.context);
    const params = render.mock.calls[0][1];
    expect(params['refresh-timeout']).toBe('never');
    params['before-interactive-callback']();
    params['timeout-callback']();
    params['after-interactive-callback']();
    vi.advanceTimersByTime(31_000);
    expect(last()).toMatchObject({ type: 'stage1-error', reason: 'verify-timeout' });
    expect(reset).not.toHaveBeenCalled();
    runInNewContext(buildStage1TurnstileResetScript(), sandbox.context);
    expect(reset).toHaveBeenCalledWith('widget');
    params['before-interactive-callback']();
    vi.advanceTimersByTime(31_000);
    expect(last()).toMatchObject({ type: 'stage1-status', status: 'ready' });
    params['timeout-callback']();
    reset.mockImplementation(() => {
      throw new Error('SDK unavailable');
    });
    runInNewContext(buildStage1TurnstileResetScript(), sandbox.context);
    expect(last()).toMatchObject({ type: 'stage1-error', reason: 'sdk-error' });
    expect(render).toHaveBeenCalledTimes(1);
    expect(sandbox.fetchMock).not.toHaveBeenCalled();
  });

  it('reports hCaptcha opening and closing its challenge while keeping its compact widget and timeout', () => {
    vi.useFakeTimers();
    expect(computeHCaptchaSize(280)).toBe('compact');
    expect(computeHCaptchaSize(360)).toBe('normal');

    const html = buildStage1CaptchaHtml({
      site: 'linuxdo',
      provider: 'hcaptcha',
      nonce: 'nonce_hc_1',
      containerWidth: 290
    });
    document.body.innerHTML = '<div id="hcaptcha-slot"></div>';
    let capturedOpts: Record<string, unknown> | undefined;
    const render = vi.fn((_el: unknown, opts: Record<string, unknown>) => {
      capturedOpts = opts;
      return 'hc-1';
    });
    const sandbox = createBrowserSandbox('linuxdo', {
      hcaptcha: { render, remove: vi.fn() }
    });
    runInNewContext(extractInlineScript(html), sandbox.context);

    expect(capturedOpts).toMatchObject({
      sitekey: STAGE1_CAPTCHA_DEFAULTS.hcaptcha.linuxdoSiteKey,
      size: 'compact'
    });

    const openChallenge = capturedOpts?.['open-callback'] as () => void;
    const closeChallenge = capturedOpts?.['close-callback'] as () => void;
    sandbox.postMessage.mockClear();
    openChallenge();
    closeChallenge();
    openChallenge();
    expect(
      sandbox.postMessage.mock.calls.map(([message]) => parseStage1BridgeMessage(message, 'linuxdo', 'nonce_hc_1'))
    ).toMatchObject([
      { type: 'stage1-challenge', open: true },
      { type: 'stage1-challenge', open: false },
      { type: 'stage1-challenge', open: true }
    ]);
    expect(render).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(45_000);
    const last = parseStage1BridgeMessage(
      sandbox.postMessage.mock.calls[sandbox.postMessage.mock.calls.length - 1][0],
      'linuxdo',
      'nonce_hc_1'
    );
    expect(last).toMatchObject({ type: 'stage1-error', reason: 'verify-timeout' });
  });

  it('runs EngageLab Stage 1, sends the four-field payload, destroys the widget and enforces a 230s TTL', () => {
    vi.useFakeTimers();
    const html = buildStage1CaptchaHtml({
      site: 'yaohuo',
      provider: 'engagelab',
      nonce: 'nonce_el_1'
    });

    document.body.innerHTML = '<div id="engagelab-slot"></div>';
    let readyCb: (() => void) | undefined;
    let successCb: ((val?: unknown) => void) | undefined;
    const showCaptcha = vi.fn();
    const destroy = vi.fn();
    const initGeetest = vi.fn((params: Record<string, unknown>, cb: (obj: unknown) => void) => {
      expect(params).toEqual({
        captchaId: '5aaa1b52db8eae4291c4243aa0a6aefc',
        apiServers: ['https://captcha-api.engagelab.com'],
        staticServers: ['https://captcha-stat.engagelab.com/www/js'],
        product: 'bind',
        language: 'zh'
      });
      cb({
        onReady: (fn: () => void) => {
          readyCb = fn;
        },
        onSuccess: (fn: (val?: unknown) => void) => {
          successCb = fn;
        },
        onClose: vi.fn(),
        onError: vi.fn(),
        showCaptcha,
        destroy,
        getValidate: () => ({
          lot_number: 'lot_1',
          captcha_output: 'out_2',
          pass_token: 'pass_3',
          gen_time: '1700000000'
        })
      });
    });

    const sandbox = createBrowserSandbox('yaohuo', { initGeetest });
    runInNewContext(extractInlineScript(html), sandbox.context);
    expect(initGeetest).toHaveBeenCalledTimes(1);

    readyCb!();
    expect(showCaptcha).toHaveBeenCalledTimes(1);

    successCb!();
    expect(destroy).toHaveBeenCalledTimes(1);
    const parsed = parseStage1BridgeMessage(
      sandbox.postMessage.mock.calls[sandbox.postMessage.mock.calls.length - 1][0],
      'yaohuo',
      'nonce_el_1'
    );
    expect(parsed).toMatchObject({
      type: 'stage1-token',
      provider: 'engagelab',
      payload: {
        provider: 'engagelab',
        lotNumber: 'lot_1',
        captchaOutput: 'out_2',
        passToken: 'pass_3',
        genTime: '1700000000'
      }
    });
    if (parsed?.type === 'stage1-token') {
      expect(isStage1CaptchaPayloadExpired(parsed.payload, parsed.payload.obtainedAt + 229_000)).toBe(false);
      expect(isStage1CaptchaPayloadExpired(parsed.payload, parsed.payload.obtainedAt + 230_000)).toBe(true);
    }
  });

  it.each([
    ['ready-timeout', 15_000],
    ['verify-timeout', 60_000]
  ] as const)('destroys EngageLab once on %s and ignores late callbacks', (reason, timeout) => {
    vi.useFakeTimers();
    const html = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'engagelab', nonce: 'nonce_el_to' });
    const onReady = vi.fn<(callback: () => void) => void>();
    const onSuccess = vi.fn<(callback: (result: object) => void) => void>();
    const destroy = vi.fn();
    const sandbox = createBrowserSandbox('yaohuo', {
      initGeetest: (_params: unknown, init: (obj: unknown) => void) => init({ onReady, onSuccess, destroy })
    });
    runInNewContext(extractInlineScript(html), sandbox.context);
    const ready = onReady.mock.calls[0][0];
    if (reason === 'verify-timeout') {
      vi.advanceTimersByTime(10_000);
      ready();
    }
    sandbox.postMessage.mockClear();
    vi.advanceTimersByTime(timeout - 1);
    expect(sandbox.postMessage).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(destroy).toHaveBeenCalledOnce();
    expect(parseStage1BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'yaohuo', 'nonce_el_to')).toMatchObject({
      type: 'stage1-error',
      reason
    });
    ready();
    onSuccess.mock.calls[0][0]({
      lot_number: 'lot',
      captcha_output: 'out',
      pass_token: 'pass',
      gen_time: '1700000000'
    });
    vi.advanceTimersByTime(60_000);
    expect(sandbox.postMessage).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('runs Aliyun Captcha 2.0 V3 with >=2000ms show delay, success(param) + hide(), and clean onClose(userDismiss) (Section 8.2 #4)', () => {
    vi.useFakeTimers();
    expect(computeAliyunCaptchaRem(280)).toBe(0.8);
    expect(computeAliyunCaptchaRem(400)).toBe(1);

    const html = buildStage1CaptchaHtml({
      site: 'yaohuo',
      provider: 'aliyun',
      nonce: 'nonce_ali_1',
      containerWidth: 360,
      theme: 'dark'
    });
    expectExcludes(html, 'captchaVerifyCallback', 'invert(');
    document.body.innerHTML =
      '<div id="aliyun-captcha-element"></div><button type="button" id="aliyun-captcha-btn"></button>';

    let capturedConfig: Record<string, unknown> | undefined;
    const show = vi.fn();
    const hide = vi.fn();
    const initAliyunCaptcha = vi.fn((opts: Record<string, unknown>) => {
      capturedConfig = opts;
      (opts.getInstance as (inst: unknown) => void)({ show, hide });
    });

    const sandbox = createBrowserSandbox('yaohuo', { initAliyunCaptcha });
    runInNewContext(extractInlineScript(html), sandbox.context);

    expect(sandbox.browserWindow.AliyunCaptchaConfig).toEqual({ region: 'cn', prefix: '1q58gv' });
    expect(capturedConfig).toMatchObject({
      SceneId: '1nbwpa1e',
      mode: 'popup',
      element: '#aliyun-captcha-element',
      button: '#aliyun-captcha-btn',
      slideStyle: { width: 320, height: 40 },
      language: 'cn',
      rem: 0.977 // 336px after two 12px margins, scaled against 344px.
    });

    // Must wait >= 2000ms after getInstance before calling instance.show()
    vi.advanceTimersByTime(1999);
    expect(show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenCalledTimes(1);

    // V3 success(param) normalizes object param, calls instance.hide(), and ignores subsequent onClose from hide()
    (capturedConfig!.success as (param: unknown) => void)({ verifyToken: 'ali-v3-tok' });
    expect(hide).toHaveBeenCalledTimes(1);
    (capturedConfig!.onClose as (reason: string) => void)('userDismiss');

    const messages = sandbox.postMessage.mock.calls.map(([raw]) =>
      parseStage1BridgeMessage(raw, 'yaohuo', 'nonce_ali_1')
    );
    expect(messages.filter((m) => m?.type === 'stage1-close')).toHaveLength(0);
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'stage1-token',
      provider: 'aliyun',
      payload: {
        provider: 'aliyun',
        captchaVerifyParam: '{"verifyToken":"ali-v3-tok"}'
      }
    });

    // Separate run: userDismiss before success returns clean stage1-close without error
    const dismissSandbox = createBrowserSandbox('yaohuo', {
      initAliyunCaptcha: vi.fn((opts: Record<string, unknown>) => {
        (opts.getInstance as (inst: unknown) => void)({ show: vi.fn(), hide: vi.fn() });
        (opts.onClose as (reason: string) => void)('userDismiss');
      })
    });
    runInNewContext(extractInlineScript(html), dismissSandbox.context);
    const dismissMessages = dismissSandbox.postMessage.mock.calls.map(([raw]) =>
      parseStage1BridgeMessage(raw, 'yaohuo', 'nonce_ali_1')
    );
    expect(dismissMessages[dismissMessages.length - 1]).toEqual({
      type: 'stage1-close',
      site: 'yaohuo',
      provider: 'aliyun',
      nonce: 'nonce_ali_1',
      reason: 'userDismiss'
    });
  });
});

function yaohuoLoginForm(includeRoutingFields = false) {
  const classField = '\n        <input type="hidden" name="classid" value="0" />';
  const returnFields =
    '\n        <input type="hidden" name="backurl" value="wapindex.aspx?siteid=1000" />' +
    '\n        <input type="hidden" name="__CSRFToken" value="live-csrf-9" />';
  return `
      <form action="/waplogin.aspx" method="post" name="login">
        <input type="text" name="logname" id="logname" />
        <input type="password" name="logpass" id="password" />
        <input type="hidden" name="action" value="login" />${includeRoutingFields ? classField : ''}
        <input type="hidden" name="siteid" value="1000" />${includeRoutingFields ? returnFields : ''}
        <input type="hidden" name="captchaProvider" value="cloudflare" />
        <input type="hidden" name="aliyunCaptchaVerifyParam" value="" />
        <input type="hidden" name="elLotNumber" value="" />
        <input type="hidden" name="elCaptchaOutput" value="" />
        <input type="hidden" name="elPassToken" value="" />
        <input type="hidden" name="elGenTime" value="" />
      </form>`;
}

describe('Stage 2 clean submission scripts execution', () => {
  it('runs linux.do credentials with GET /session/csrf, exact 404 fallback to /hcaptcha/create.json, and POST /session.json without retry', async () => {
    const sandbox = createBrowserSandbox('linuxdo');
    sandbox.fetchMock
      .mockResolvedValueOnce(jsonReply({ csrf: 'csrf-123' }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(jsonReply({ success: 'OK' }))
      .mockResolvedValueOnce(jsonReply({ user: { id: 88, username: 'alice' } }));

    const script = buildLinuxDoCredentialSubmitScript('att_ld_1', 'alice', 's3cr3t', 'hc-token-xyz');
    runInNewContext(script, sandbox.context);
    // Re-running with same attemptId must be ignored (zero duplicate POST)
    const posted = await sandbox.submit(script);

    const post = { method: 'POST', credentials: 'include', headers: { 'X-CSRF-Token': 'csrf-123' } };
    expect(sandbox.fetchMock.mock.calls).toMatchObject([
      ['/session/csrf', { method: 'GET', credentials: 'include' }],
      ['/captcha/hcaptcha/create.json', post],
      ['/hcaptcha/create.json', post],
      ['/session.json', post]
    ]);
    expect(parseStage2BridgeMessage(posted, 'linuxdo', 'att_ld_1')).toEqual({
      type: 'stage2-result',
      site: 'linuxdo',
      attemptId: 'att_ld_1',
      outcome: 'discourse-session',
      writeSent: true,
      userId: '88',
      username: 'alice'
    });
  });

  it('runs linux.do 2FA reusing h_captcha_temp_id cookie without re-calling hcaptcha/create.json', async () => {
    const sandbox = createBrowserSandbox('linuxdo');
    sandbox.fetchMock
      .mockResolvedValueOnce(jsonReply({ csrf: 'csrf-2fa' }))
      .mockResolvedValueOnce(jsonReply({ user: { id: 88, username: 'alice' } }));

    await sandbox.submit(buildLinuxDoTwoFactorSubmitScript('att_ld_2fa', 'alice', 's3cr3t', '123456', 1));

    expect(sandbox.fetchMock.mock.calls.map((c) => c[0])).toEqual(['/session/csrf', '/session.json']);
    const body = String((sandbox.fetchMock.mock.calls[1][1] as { body: string }).body);
    expectIncludes(body, 'second_factor_token=123456', 'second_factor_method=1');
  });
  it('runs linux.do OTP redemption with manual redirect, X-CSRF-Token, opaqueredirect => otp-redirected, and zero auto-retry', async () => {
    const sandbox = createBrowserSandbox('linuxdo');
    const opaqueRedirectResponse = { type: 'opaqueredirect', status: 0, ok: false, text: vi.fn(async () => '') };
    sandbox.fetchMock
      .mockResolvedValueOnce(jsonReply({ csrf: 'csrf-otp' }))
      .mockResolvedValueOnce(opaqueRedirectResponse);

    const otpHex = '0123456789abcdef0123456789abcdef';
    const posted = await sandbox.submit(buildLinuxDoOtpRedeemScript('att_otp_1', otpHex));

    expect(sandbox.fetchMock.mock.calls).toMatchObject([
      ['/session/csrf', { method: 'GET', credentials: 'include' }],
      [
        `/session/otp/${otpHex}`,
        {
          method: 'POST',
          redirect: 'manual',
          credentials: 'include',
          headers: { 'X-CSRF-Token': 'csrf-otp' }
        }
      ]
    ]);
    expect(parseStage2BridgeMessage(posted, 'linuxdo', 'att_otp_1')).toEqual({
      type: 'stage2-result',
      site: 'linuxdo',
      attemptId: 'att_otp_1',
      outcome: 'otp-redirected',
      writeSent: true
    });

    // Invalid OTP returns HTTP 200 HTML with alert-error -> rejected
    const expiredSandbox = createBrowserSandbox('linuxdo');
    expiredSandbox.fetchMock
      .mockResolvedValueOnce(jsonReply({ csrf: 'csrf-otp-2' }))
      .mockResolvedValueOnce(new Response('<div class="alert alert-error">无效的一次性密码</div>', { status: 200 }));
    const expiredMessage = await expiredSandbox.submit(buildLinuxDoOtpRedeemScript('att_otp_2', otpHex));
    expect(parseStage2BridgeMessage(expiredMessage, 'linuxdo', 'att_otp_2')).toMatchObject({
      outcome: 'rejected',
      writeSent: true,
      message: '无效的一次性密码'
    });
  });

  it('runs NodeSeek signIn reading/writing localStorage security_token and handling 2FA, emailSignIn redirect, and 403 risk', async () => {
    const sandbox = createBrowserSandbox('nodeseek');
    sandbox.storageMap.set('security_token', 'sec-old-1');
    sandbox.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, need2FA: true, otpSession: 'otp-sess-99' }), {
        status: 200,
        headers: { 'x-security-token': 'sec-new-2' }
      })
    );

    const posted = await sandbox.submit(
      buildNodeSeekCredentialSubmitScript('att_ns_1', 'alice', 's3cr3t', 'cf-ns-tok')
    );

    expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
    const [signInUrl, signInRequest] = sandbox.fetchMock.mock.calls[0];
    expect(signInUrl).toBe('/api/account/signIn');
    expect(signInRequest).toMatchObject({
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-captcha-token': 'cf-ns-tok',
        'x-captcha-source': 'turnstile',
        'x-security-token': 'sec-old-1'
      }
    });
    expect(JSON.parse(signInRequest.body)).toEqual({ username: 'alice', password: 's3cr3t' });
    expect(sandbox.storageMap.get('security_token')).toBe('sec-new-2');
    expect(parseStage2BridgeMessage(posted, 'nodeseek', 'att_ns_1')).toEqual({
      type: 'stage2-result',
      site: 'nodeseek',
      attemptId: 'att_ns_1',
      outcome: 'require-2fa',
      writeSent: true,
      otpSession: 'otp-sess-99'
    });

    // Second leg 2FA -> emailSignIn redirect
    const twoFaSandbox = createBrowserSandbox('nodeseek');
    twoFaSandbox.storageMap.set('security_token', 'sec-new-2');
    twoFaSandbox.fetchMock.mockResolvedValueOnce(
      jsonReply({ success: true, redirect: '/emailSignIn.html?email=test%2Bns%40example.org&other=discard' })
    );
    const twoFaMessage = await twoFaSandbox.submit(
      buildNodeSeekTwoFactorSubmitScript('att_ns_2', 'otp-sess-99', '654321')
    );
    expect(twoFaSandbox.fetchMock).toHaveBeenCalledTimes(1);
    const [otpUrl, otpRequest] = twoFaSandbox.fetchMock.mock.calls[0];
    expect(otpUrl).toBe('/api/account/signIn');
    expect(otpRequest).toMatchObject({
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'x-security-token': 'sec-new-2' }
    });
    expect(otpRequest.headers).not.toHaveProperty('x-captcha-token');
    expect(otpRequest.headers).not.toHaveProperty('x-captcha-source');
    expect(JSON.parse(otpRequest.body)).toEqual({ otp_code: '654321', otp_session: 'otp-sess-99' });
    expect(parseStage2BridgeMessage(twoFaMessage, 'nodeseek', 'att_ns_2')).toEqual({
      type: 'stage2-result',
      site: 'nodeseek',
      attemptId: 'att_ns_2',
      outcome: 'require-email',
      writeSent: true,
      email: 'test+ns@example.org'
    });

    // Opaque 403 -> nodeseek-risk-403
    const riskSandbox = createBrowserSandbox('nodeseek');
    riskSandbox.fetchMock.mockResolvedValueOnce(new Response('high risk action', { status: 403 }));
    const riskMessage = await riskSandbox.submit(
      buildNodeSeekCredentialSubmitScript('att_ns_3', 'alice', 's3cr3t', 'cf-ns-tok')
    );
    expect(parseStage2BridgeMessage(riskMessage, 'nodeseek', 'att_ns_3')).toMatchObject({
      outcome: 'redirect-site-login',
      writeSent: true,
      reason: 'nodeseek-risk-403',
      status: 403
    });
  });

  it('keeps the NodeSeek delivery request independent of login', async () => {
    const sandbox = createBrowserSandbox('nodeseek');
    sandbox.fetchMock.mockResolvedValueOnce(jsonReply({ success: true }));
    const email = 'reader+ns@example.org';
    const message = await sandbox.submit(
      buildNodeSeekEmailScript('att_mail', email, { kind: 'email-send', turnstileToken: 'widget' })
    );
    expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
    const [path, request] = sandbox.fetchMock.mock.calls[0];
    expect(path).toBe('/api/email');
    expect(request).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'error' });
    expect(request.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(request.body)).toEqual({
      email,
      mode: 'totp',
      token: 'widget',
      source: 'turnstile',
      version: 'v3'
    });
    expect(parseStage2BridgeMessage(message, 'nodeseek', 'att_mail')).toMatchObject({
      outcome: 'email-code-sent',
      writeSent: true
    });
  });

  it('posts only the email and code for NodeSeek sign-in and keeps browser headers out of the result', async () => {
    const sandbox = createBrowserSandbox('nodeseek');
    sandbox.storageMap.set('security_token', 'local-session');
    sandbox.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        headers: { 'x-security-token': 'rotated', 'x-csrf-token': 'csrf' }
      })
    );
    const email = 'reader+ns@example.org';
    const code = '00aBcD';
    const message = await sandbox.submit(buildNodeSeekEmailScript('mail_auth', email, { kind: 'email-login', code }));
    expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
    const [path, request] = sandbox.fetchMock.mock.calls[0];
    expect(path).toBe('/api/account/emailSignIn');
    expect(request).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'error' });
    expect(request.headers).toEqual({
      'Content-Type': 'application/json',
      'x-integrity-token': 'local-browser',
      'x-security-token': 'local-session'
    });
    expect(JSON.parse(request.body)).toEqual({ email, code });
    expect(sandbox.storageMap.get('security_token')).toBe('rotated');
    expect(sandbox.storageMap.get('csrf_token')).toBe('csrf');
    expect(JSON.parse(message)).toEqual({
      type: 'stage2-result',
      site: 'nodeseek',
      attemptId: 'mail_auth',
      writeSent: true,
      outcome: 'credential-submit'
    });
  });

  it('limits email handoff to a submitted NodeSeek login with a trusted email destination', async () => {
    const sandbox = createBrowserSandbox('nodeseek');
    sandbox.fetchMock.mockResolvedValueOnce(jsonReply({ success: true, redirect: '/emailSignIn.html' }));
    const result = await sandbox.submit(buildNodeSeekCredentialSubmitScript('mail_step', 'alice', 'fixture', 'widget'));
    expect(parseStage2BridgeMessage(result, 'nodeseek', 'mail_step')).toEqual({
      type: 'stage2-result',
      site: 'nodeseek',
      attemptId: 'mail_step',
      outcome: 'require-email',
      writeSent: true
    });
    expect(parseStage2BridgeMessage({ ...JSON.parse(result), site: 'linuxdo' })).toBeNull();
    expect(parseStage2BridgeMessage({ ...JSON.parse(result), writeSent: false })).toBeNull();
    for (const targetUrl of [
      '//evil.example/emailSignIn.html',
      'https://other.example/emailSignIn.html',
      '/signIn.html',
      'https://fake@www.nodeseek.com/emailSignIn.html'
    ]) {
      expect(
        parseStage2BridgeMessage({
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId: 'test',
          outcome: 'require-email',
          writeSent: true,
          targetUrl
        })
      ).toBeNull();
    }
  });

  it.each([
    {
      provider: 'aliyun',
      attemptId: 'att_yh_1',
      captcha: { provider: 'aliyun', captchaVerifyParam: 'ali-param-v3', obtainedAt: 1000 },
      fields: { __CSRFToken: 'live-csrf-9', aliyunCaptchaVerifyParam: 'ali-param-v3' },
      receipt:
        '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a><a href="/bbs/userinfo.aspx?touserid=42">空间</a></div>',
      result: { outcome: 'credential-submit', userId: '42' }
    },
    {
      provider: 'engagelab',
      attemptId: 'att_yh_el',
      captcha: {
        provider: 'engagelab',
        lotNumber: 'lot1',
        captchaOutput: 'out2',
        passToken: 'pass3',
        genTime: 'gen4',
        obtainedAt: 1000
      },
      fields: { elLotNumber: 'lot1', elCaptchaOutput: 'out2', elPassToken: 'pass3', elGenTime: 'gen4' },
      receipt: '<div class="tip">验证码校验失败</div>',
      result: { outcome: 'rejected', message: '验证码校验失败' }
    },
    {
      provider: 'cloudflare',
      attemptId: 'att_yh_cf',
      captcha: { provider: 'turnstile', token: 'yh-cf-token', obtainedAt: 1000 },
      fields: { 'cf-turnstile-response': 'yh-cf-token' },
      receipt: '<div class="tip">登录成功，正在跳转</div>',
      result: { outcome: 'credential-submit' }
    }
  ] as const)(
    'posts the original Yaohuo form once with $provider and verifies the receipt',
    async ({ provider, attemptId, captcha, fields, receipt, result }) => {
      const sandbox = createBrowserSandbox('yaohuo');
      sandbox.fetchMock
        .mockResolvedValueOnce(new Response(yaohuoLoginForm(provider === 'aliyun'), { status: 200 }))
        .mockResolvedValueOnce(new Response(receipt, { status: 200 }));
      const posted = await sandbox.submit(
        buildYaohuoCredentialSubmitScript(attemptId, '42', 's3cr3t', provider, captcha)
      );
      expect(sandbox.fetchMock.mock.calls.map(([path]) => path)).toEqual([
        '/waplogin.aspx?siteid=1000',
        '/waplogin.aspx'
      ]);
      const params = sandbox.postedParams();
      const expected = {
        action: 'login',
        siteid: '1000',
        logname: '42',
        logpass: 's3cr3t',
        captchaProvider: provider,
        ...fields
      };
      for (const [key, value] of Object.entries(expected)) expect(params.get(key), key).toBe(value);
      if (provider !== 'cloudflare') expect(params.get('cf-turnstile-response')).toBeNull();
      expect(parseStage2BridgeMessage(posted, 'yaohuo', attemptId)).toEqual({
        type: 'stage2-result',
        site: 'yaohuo',
        attemptId,
        writeSent: true,
        status: 200,
        ...result
      });
    }
  );

  it.each([
    ['<div class="tip">密码错误，请重试</div>', '/waplogin.aspx', { outcome: 'rejected', message: '密码错误，请重试' }],
    [
      '<div class="bbscontent"><div class="tip">帖子里的引用提示</div></div>',
      '/wapindex.aspx?siteid=1000',
      { outcome: 'credential-submit' }
    ],
    [
      '<title>访问验证 - 妖火网</title><script src="/ImageCaptcha.js"></script>',
      '/waplogin.aspx',
      { outcome: 'redirect-site-login', reason: 'yaohuo-risk' }
    ]
  ] as const)('classifies the Yaohuo response from the submitted document %s', async (body, path, outcome) => {
    const sandbox = createBrowserSandbox('yaohuo');
    const form =
      '<form name="login" action="/waplogin.aspx" method="post"><input name="logname"><input name="logpass"></form>';
    const response = new Response(body);
    Object.defineProperty(response, 'url', { value: sandbox.origin + path });
    sandbox.fetchMock.mockResolvedValueOnce(new Response(form)).mockResolvedValueOnce(response);
    const posted = await sandbox.submit(
      buildYaohuoCredentialSubmitScript('fixture-submit', 'reader', 'fixture', 'cloudflare', {
        provider: 'turnstile',
        token: 'fixture',
        obtainedAt: 0
      })
    );
    expect(parseStage2BridgeMessage(posted, 'yaohuo', 'fixture-submit')).toMatchObject({
      ...outcome,
      writeSent: true,
      status: 200
    });
    expect(sandbox.fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST']);
  });

  it.each([
    ['att_ld_422', 'csrf-1', { outcome: 'rejected', writeSent: false, message: '无效验证码' }],
    ['att_ld_net', 'csrf-2', { outcome: 'uncertain', writeSent: true, reason: 'network-error' }],
    [
      'att_ld_req2fa',
      'csrf-3',
      {
        outcome: 'require-2fa',
        writeSent: true,
        reason: 'invalid_second_factor',
        totpEnabled: true,
        backupEnabled: true
      }
    ]
  ] as const)('does not retry a linux.do login after %s', async (attemptId, csrf, expected) => {
    const sandbox = createBrowserSandbox('linuxdo');
    const { fetchMock } = sandbox;
    fetchMock.mockResolvedValueOnce(jsonReply({ csrf }));
    if (attemptId === 'att_ld_422') {
      fetchMock.mockResolvedValueOnce(jsonReply({ error: '无效验证码' }, 422));
    } else {
      fetchMock.mockResolvedValueOnce(jsonReply({ success: 'OK' }));
      if (attemptId === 'att_ld_net') fetchMock.mockRejectedValueOnce(new Error('network reset'));
      else
        fetchMock.mockResolvedValueOnce(
          jsonReply({
            failed: 'FAILED',
            error: '请输入两步验证码',
            reason: 'invalid_second_factor',
            totp_enabled: true,
            backup_enabled: true,
            security_key_enabled: false
          })
        );
    }
    const posted = await sandbox.submit(buildLinuxDoCredentialSubmitScript(attemptId, 'alice', 's3cr3t', 'hc-tok'));
    const paths = ['/session/csrf', '/captcha/hcaptcha/create.json'];
    if (attemptId !== 'att_ld_422') paths.push('/session.json');
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(paths);
    expect(parseStage2BridgeMessage(posted, 'linuxdo', attemptId)).toMatchObject(expected);
  });

  it('times out after 15s if Aliyun never supplies an instance', () => {
    vi.useFakeTimers();
    const aliHtml = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'aliyun', nonce: 'nonce_ali_to' });
    document.body.innerHTML =
      '<div id="aliyun-captcha-element"></div><button type="button" id="aliyun-captcha-btn"></button>';
    const aliSandbox = createBrowserSandbox('yaohuo', {
      initAliyunCaptcha: vi.fn()
    });
    runInNewContext(extractInlineScript(aliHtml), aliSandbox.context);
    vi.advanceTimersByTime(15_000);
    expect(
      parseStage1BridgeMessage(
        aliSandbox.postMessage.mock.calls[aliSandbox.postMessage.mock.calls.length - 1][0],
        'yaohuo',
        'nonce_ali_to'
      )
    ).toMatchObject({ type: 'stage1-error', reason: 'load-timeout' });
  });
});
