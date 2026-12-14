// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLinuxDoCredentialSubmitScript,
  buildLinuxDoOtpRedeemScript,
  buildLinuxDoTwoFactorSubmitScript,
  buildNodeSeekCredentialSubmitScript,
  buildNodeSeekTwoFactorSubmitScript,
  buildSiteLogoutScript,
  buildStage1CaptchaHtml,
  buildStage1TurnstileResetScript,
  buildStage2ShellHtml,
  buildYaohuoCredentialSubmitScript,
  computeAliyunCaptchaRem,
  computeHCaptchaSize,
  computeTurnstileScale,
  getCustomLoginSiteOrigin,
  getStage1AllowedSubframeOrigins,
  getStage1ContentSecurityPolicy,
  isStage1CaptchaPayloadExpired,
  isTrustedCustomLoginMessageOrigin,
  parseStage1BridgeMessage,
  parseStage2BridgeMessage,
  STAGE1_CAPTCHA_DEFAULTS,
  STAGE2_STRICT_CSP,
  validateSameOriginRedirectUrl
} from './customLoginScripts';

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

function createBrowserSandbox(origin: string, extraWindow: Record<string, unknown> = {}) {
  const postMessage = vi.fn();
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
  const waitForPost = () => vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1), { interval: 1 });
  return { windowEvents, browserWindow, context, postMessage, waitForPost, fetchMock, storageMap, localStorageMock };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('Original-site logout requests', () => {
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
      const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('nodeseek'));
      sandbox.fetchMock.mockResolvedValueOnce(new Response(body, { status, headers: { 'Content-Type': 'text/html' } }));
      runInNewContext(script, sandbox.context);
      await sandbox.waitForPost();
      const result = JSON.parse(sandbox.postMessage.mock.calls[0][0]);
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
        const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin(site));
        sandbox.fetchMock.mockResolvedValueOnce(
          new Response('', { status, headers: challenge ? { 'cf-mitigated': 'challenge' } : {} })
        );
        runInNewContext(buildSiteLogoutScript(site, 'denial', 'fixture'), sandbox.context);
        await sandbox.waitForPost();
        expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], site, 'denial')).toMatchObject({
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
      const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin(site));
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
      runInNewContext(script, sandbox.context);
      await sandbox.waitForPost();
      const result = JSON.parse(sandbox.postMessage.mock.calls[0][0]);
      expect(result.reason === 'cf-challenge').toBe(challenge);
      if (!challenge) expect(result.outcome).not.toBe('redirect-legacy');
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
      const origin = getCustomLoginSiteOrigin('linuxdo');
      const sandbox = createBrowserSandbox(origin);
      const response = new Response(body, { headers: { 'content-type': mime } });
      Object.defineProperties(response, {
        url: { value: origin + '/session/fixture' },
        redirected: { value: redirected }
      });
      sandbox.fetchMock.mockResolvedValueOnce(Response.json({ csrf: 'fixture' })).mockResolvedValueOnce(response);
      runInNewContext(buildSiteLogoutScript('linuxdo', 'receipt', 'fixture'), sandbox.context);
      await sandbox.waitForPost();
      const result = parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'linuxdo', 'receipt');
      expect(result).toMatchObject({
        outcome: 'logout-submit',
        status: 200,
        receipt: recognized ? 'discourse-logout' : undefined
      });
    }
  );

  it.each(['csrf', 'captcha', 'session'] as const)(
    'records exactly which LinuxDo step was challenged at %s',
    async (step) => {
      const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
      if (step !== 'csrf') sandbox.fetchMock.mockResolvedValueOnce(Response.json({ csrf: 'fixture' }));
      if (step === 'session') sandbox.fetchMock.mockResolvedValueOnce(Response.json({ success: true }));
      sandbox.fetchMock.mockResolvedValueOnce(
        new Response('<html></html>', {
          status: step === 'captcha' ? 200 : 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
      );
      runInNewContext(buildLinuxDoCredentialSubmitScript('cf-step', 'fixture', 'fixture', 'fixture'), sandbox.context);
      await sandbox.waitForPost();
      const result = parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'linuxdo', 'cf-step');
      expect(result).toMatchObject({ reason: 'cf-challenge', writeSent: step === 'session' });
      expect(result && 'captchaUnused' in result && result.captchaUnused === true).toBe(step === 'csrf');
      expect(sandbox.fetchMock).toHaveBeenCalledTimes(step === 'csrf' ? 1 : step === 'captcha' ? 2 : 3);
    }
  );

  it.each([403, 429])('does not send an ordinary HTTP %s CSRF denial to Cloudflare verification', async (status) => {
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    sandbox.fetchMock.mockResolvedValueOnce(new Response('rate limited', { status }));
    runInNewContext(
      buildLinuxDoCredentialSubmitScript('http-denial', 'fixture', 'fixture', 'fixture'),
      sandbox.context
    );
    await sandbox.waitForPost();
    expect(JSON.parse(sandbox.postMessage.mock.calls[0][0])).toMatchObject({ writeSent: false });
    expect(JSON.parse(sandbox.postMessage.mock.calls[0][0]).reason).not.toBe('cf-challenge');
    expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/api/account/signOut', false, false, true],
    ['/api/account/signOut', true, false, false],
    ['/api/account/signOut', false, true, false],
    ['https://outside.invalid/api/account/signOut', false, false, false]
  ] as const)(
    'sends the NodeSeek logout POST once and checks the final response (%s, %s, %s)',
    async (path, redirected, challenge, recognized) => {
      const origin = getCustomLoginSiteOrigin('nodeseek');
      const sandbox = createBrowserSandbox(origin);
      const response = new Response('', { headers: challenge ? { 'cf-mitigated': 'challenge' } : {} });
      Object.defineProperties(response, {
        url: { value: new URL(path, origin).href },
        redirected: { value: redirected }
      });
      sandbox.fetchMock.mockResolvedValue(response);
      runInNewContext(buildSiteLogoutScript('nodeseek', 'logout-1', 'fixture'), sandbox.context);
      await sandbox.waitForPost();
      expect(sandbox.fetchMock).toHaveBeenCalledExactlyOnceWith(
        '/api/account/signOut',
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-csrf-challenge': 'simple-token' }
        })
      );
      expect(sandbox.fetchMock.mock.calls[0][1]).not.toHaveProperty('body');
      expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'nodeseek', 'logout-1')).toMatchObject(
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
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    sandbox.fetchMock
      .mockResolvedValueOnce(Response.json({ csrf: 'csrf-fixture' }))
      .mockResolvedValueOnce(new Response(''));
    runInNewContext(buildSiteLogoutScript('linuxdo', 'logout-2', 'fixture-user'), sandbox.context);
    await sandbox.waitForPost();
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
      const origin = getCustomLoginSiteOrigin('yaohuo');
      const sandbox = createBrowserSandbox(origin);
      const response = new Response(
        `<form method="post" name="login" action="${action}"><input name="logname" id="logname"><input name="logpass" id="password"></form>`
      );
      Object.defineProperty(response, 'url', { value: origin + '/waplogin.aspx?siteid=1000' });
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
      runInNewContext(buildSiteLogoutScript('yaohuo', 'logout-3', 'fixture'), sandbox.context);
      await sandbox.waitForPost();
      if (!hasToken) {
        expect(sandbox.fetchMock).toHaveBeenCalledTimes(1);
        expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0])).toMatchObject({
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
      expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'yaohuo', 'logout-3')).toMatchObject({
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
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(getStage1AllowedSubframeOrigins(provider)).toEqual(expectedOrigins);
      expect(html).not.toMatch(/<form\b/i);
      expect(html).not.toMatch(/<iframe\b/i);
    }
  );

  it('builds Stage 2 shell HTML with strict zero-3p-script CSP, form-action none, and zero iframes', () => {
    for (const site of ['linuxdo', 'nodeseek', 'yaohuo'] as const) {
      const html = buildStage2ShellHtml(site, 'attempt_001');
      const csp = extractCspMeta(html);
      expect(csp).toBe(STAGE2_STRICT_CSP);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'unsafe-inline'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-src 'none'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<iframe\b/i);
      expect(html).not.toMatch(/<form\b/i);

      const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin(site));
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
  it('round-trips punctuation and line separators through a generated Stage 1 document', () => {
    const siteKey = 'site-<&>\u2028\u2029</script>-key';
    const html = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'turnstile', nonce: 'roundtrip', siteKey });
    const output = new DOMParser().parseFromString(html, 'text/html');
    const scripts = output.querySelectorAll('script:not([src])');
    expect(scripts).toHaveLength(1);
    document.body.innerHTML = '<div id="turnstile-wrap"><div id="turnstile-slot"></div></div>';
    const render = vi.fn(() => 'widget');
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), { turnstile: { render } });
    runInNewContext(scripts[0].textContent || '', sandbox.context);
    expect(render).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sitekey: siteKey }));
    sandbox.windowEvents.dispatchEvent(new Event('pagehide'));
  });

  it('keeps a rendered Turnstile widget ready while the user waits, including after reset', () => {
    vi.useFakeTimers();
    expect(computeTurnstileScale(360)).toBe(1);
    expect(computeTurnstileScale(240)).toBeCloseTo(240 / 304, 3);
    expect(computeTurnstileScale(180)).toBe(0.72);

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
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), {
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
    vi.advanceTimersByTime(31_000);
    expect(sandbox.postMessage).not.toHaveBeenCalled();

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

    // The page releases the widget on pagehide.
    runInNewContext(buildStage1TurnstileResetScript(), sandbox.context);
    expect(reset).toHaveBeenCalledWith('widget-1');
    sandbox.postMessage.mockClear();
    vi.advanceTimersByTime(31_000);
    expect(sandbox.postMessage).not.toHaveBeenCalled();
    sandbox.windowEvents.dispatchEvent(new Event('pagehide'));
    expect(remove).toHaveBeenCalledWith('widget-1');
  });

  it('reports a slow or timed-out load while the Turnstile SDK is still unavailable', () => {
    vi.useFakeTimers();
    const html = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'turnstile', nonce: 'pending_sdk' });
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'));
    runInNewContext(extractInlineScript(html), sandbox.context);
    vi.advanceTimersByTime(30_000);
    expect(
      sandbox.postMessage.mock.calls.map(([message]) => parseStage1BridgeMessage(message, 'yaohuo', 'pending_sdk'))
    ).toMatchObject([
      { type: 'stage1-status', status: 'loading' },
      { type: 'stage1-status', status: 'slow' },
      { type: 'stage1-error', reason: 'load-timeout' }
    ]);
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
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'), {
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

  it('runs EngageLab Stage 1 using window.initGeetest (NOT initGeetest4), 4-field payload, destroy(), and 230s client TTL', () => {
    vi.useFakeTimers();
    const html = buildStage1CaptchaHtml({
      site: 'yaohuo',
      provider: 'engagelab',
      nonce: 'nonce_el_1'
    });
    expect(html).toContain('window.initGeetest');
    expect(html).not.toContain('initGeetest4');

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

    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), { initGeetest });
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

  it('runs Aliyun Captcha 2.0 V3 with >=2000ms show delay, success(param) + hide(), and clean onClose(userDismiss) (Section 8.2 #4)', () => {
    vi.useFakeTimers();
    expect(computeAliyunCaptchaRem(360)).toBeLessThan(1);
    expect(computeAliyunCaptchaRem(360)).toBeGreaterThanOrEqual(0.8);
    expect(computeAliyunCaptchaRem(400)).toBe(1);

    const html = buildStage1CaptchaHtml({
      site: 'yaohuo',
      provider: 'aliyun',
      nonce: 'nonce_ali_1',
      containerWidth: 360,
      theme: 'dark'
    });
    expect(html).not.toContain('captchaVerifyCallback');
    expect(html).not.toContain('invert(');
    document.body.innerHTML =
      '<div id="aliyun-captcha-element"></div><button type="button" id="aliyun-captcha-btn"></button>';

    let capturedConfig: Record<string, unknown> | undefined;
    const show = vi.fn();
    const hide = vi.fn();
    const initAliyunCaptcha = vi.fn((opts: Record<string, unknown>) => {
      capturedConfig = opts;
      (opts.getInstance as (inst: unknown) => void)({ show, hide });
    });

    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), { initAliyunCaptcha });
    runInNewContext(extractInlineScript(html), sandbox.context);

    expect(sandbox.browserWindow.AliyunCaptchaConfig).toEqual({ region: 'cn', prefix: '1q58gv' });
    expect(capturedConfig).toMatchObject({
      SceneId: '1nbwpa1e',
      mode: 'popup',
      element: '#aliyun-captcha-element',
      button: '#aliyun-captcha-btn',
      slideStyle: { width: 320, height: 40 },
      language: 'cn',
      rem: computeAliyunCaptchaRem(360)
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
    const dismissSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), {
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

describe('Stage 2 clean submission scripts execution', () => {
  it('runs linux.do credentials with GET /session/csrf, exact 404 fallback to /hcaptcha/create.json, and POST /session.json without retry', async () => {
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    sandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-123' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: 'OK' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 88, username: 'alice' } }), { status: 200 }));

    const script = buildLinuxDoCredentialSubmitScript('att_ld_1', 'alice', 's3cr3t', 'hc-token-xyz');
    runInNewContext(script, sandbox.context);
    // Re-running with same attemptId must be ignored (zero duplicate POST)
    runInNewContext(script, sandbox.context);
    await sandbox.waitForPost();

    expect(sandbox.fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/session/csrf',
      '/captcha/hcaptcha/create.json',
      '/hcaptcha/create.json',
      '/session.json'
    ]);
    expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'linuxdo', 'att_ld_1')).toEqual({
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
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    sandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-2fa' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 88, username: 'alice' } }), { status: 200 }));

    runInNewContext(buildLinuxDoTwoFactorSubmitScript('att_ld_2fa', 'alice', 's3cr3t', '123456', 1), sandbox.context);
    await sandbox.waitForPost();

    expect(sandbox.fetchMock.mock.calls.map((c) => c[0])).toEqual(['/session/csrf', '/session.json']);
    const body = String((sandbox.fetchMock.mock.calls[1][1] as { body: string }).body);
    expect(body).toContain('second_factor_token=123456');
    expect(body).toContain('second_factor_method=1');
  });

  it('runs linux.do OTP redemption with manual redirect, X-CSRF-Token, opaqueredirect => otp-redirected, and zero auto-retry', async () => {
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    const opaqueRedirectResponse = { type: 'opaqueredirect', status: 0, ok: false, text: vi.fn(async () => '') };
    sandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-otp' }), { status: 200 }))
      .mockResolvedValueOnce(opaqueRedirectResponse);

    const otpHex = '0123456789abcdef0123456789abcdef';
    runInNewContext(buildLinuxDoOtpRedeemScript('att_otp_1', otpHex), sandbox.context);
    await sandbox.waitForPost();

    expect(sandbox.fetchMock).toHaveBeenCalledTimes(2);
    expect(sandbox.fetchMock.mock.calls[1][0]).toBe(`/session/otp/${otpHex}`);
    expect(sandbox.fetchMock.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      credentials: 'include'
    });
    expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'linuxdo', 'att_otp_1')).toEqual({
      type: 'stage2-result',
      site: 'linuxdo',
      attemptId: 'att_otp_1',
      outcome: 'otp-redirected',
      writeSent: true
    });

    // Invalid OTP returns HTTP 200 HTML with alert-error -> rejected
    const expiredSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    expiredSandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-otp-2' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('<div class="alert alert-error">无效的一次性密码</div>', { status: 200 }));
    runInNewContext(buildLinuxDoOtpRedeemScript('att_otp_2', otpHex), expiredSandbox.context);
    await expiredSandbox.waitForPost();
    expect(parseStage2BridgeMessage(expiredSandbox.postMessage.mock.calls[0][0], 'linuxdo', 'att_otp_2')).toMatchObject(
      {
        outcome: 'rejected',
        writeSent: true,
        message: '无效的一次性密码'
      }
    );
  });

  it('runs NodeSeek signIn reading/writing localStorage security_token and handling 2FA, emailSignIn redirect, and 403 risk', async () => {
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('nodeseek'));
    sandbox.storageMap.set('security_token', 'sec-old-1');
    sandbox.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, need2FA: true, otpSession: 'otp-sess-99' }), {
        status: 200,
        headers: { 'x-security-token': 'sec-new-2' }
      })
    );

    runInNewContext(buildNodeSeekCredentialSubmitScript('att_ns_1', 'alice', 's3cr3t', 'cf-ns-tok'), sandbox.context);
    await sandbox.waitForPost();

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
    expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'nodeseek', 'att_ns_1')).toEqual({
      type: 'stage2-result',
      site: 'nodeseek',
      attemptId: 'att_ns_1',
      outcome: 'require-2fa',
      writeSent: true,
      otpSession: 'otp-sess-99'
    });

    // Second leg 2FA -> emailSignIn redirect
    const twoFaSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('nodeseek'));
    twoFaSandbox.storageMap.set('security_token', 'sec-new-2');
    twoFaSandbox.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, redirect: '/emailSignIn.html?ticket=t1' }), { status: 200 })
    );
    runInNewContext(buildNodeSeekTwoFactorSubmitScript('att_ns_2', 'otp-sess-99', '654321'), twoFaSandbox.context);
    await twoFaSandbox.waitForPost();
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
    expect(parseStage2BridgeMessage(twoFaSandbox.postMessage.mock.calls[0][0], 'nodeseek', 'att_ns_2')).toEqual({
      type: 'stage2-result',
      site: 'nodeseek',
      attemptId: 'att_ns_2',
      outcome: 'redirect-legacy',
      writeSent: true,
      reason: 'nodeseek-email-signin',
      targetUrl: 'https://www.nodeseek.com/emailSignIn.html?ticket=t1',
      message: '需要完成邮箱验证，正在跳转验证页面。'
    });

    // Opaque 403 -> nodeseek-risk-403
    const riskSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('nodeseek'));
    riskSandbox.fetchMock.mockResolvedValueOnce(new Response('high risk action', { status: 403 }));
    runInNewContext(
      buildNodeSeekCredentialSubmitScript('att_ns_3', 'alice', 's3cr3t', 'cf-ns-tok'),
      riskSandbox.context
    );
    await riskSandbox.waitForPost();
    expect(parseStage2BridgeMessage(riskSandbox.postMessage.mock.calls[0][0], 'nodeseek', 'att_ns_3')).toMatchObject({
      outcome: 'redirect-legacy',
      writeSent: true,
      reason: 'nodeseek-risk-403',
      status: 403
    });
  });

  it('runs Yaohuo GET -> POST preserving hidden inputs and mapping all 3 captcha engines + HTML receipt classification', async () => {
    const loginFormHtml = `
      <form action="/waplogin.aspx" method="post" name="login">
        <input type="text" name="logname" id="logname" />
        <input type="password" name="logpass" id="password" />
        <input type="hidden" name="action" value="login" />
        <input type="hidden" name="classid" value="0" />
        <input type="hidden" name="siteid" value="1000" />
        <input type="hidden" name="backurl" value="wapindex.aspx?siteid=1000" />
        <input type="hidden" name="__CSRFToken" value="live-csrf-9" />
        <input type="hidden" name="captchaProvider" value="cloudflare" />
        <input type="hidden" name="aliyunCaptchaVerifyParam" value="" />
        <input type="hidden" name="elLotNumber" value="" />
        <input type="hidden" name="elCaptchaOutput" value="" />
        <input type="hidden" name="elPassToken" value="" />
        <input type="hidden" name="elGenTime" value="" />
      </form>`;

    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'));
    sandbox.fetchMock
      .mockResolvedValueOnce(new Response(loginFormHtml, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a><a href="/bbs/userinfo.aspx?touserid=42">空间</a></div>',
          { status: 200 }
        )
      );

    runInNewContext(
      buildYaohuoCredentialSubmitScript('att_yh_1', '42', 's3cr3t', 'aliyun', {
        provider: 'aliyun',
        captchaVerifyParam: 'ali-param-v3',
        obtainedAt: 1000
      }),
      sandbox.context
    );
    await sandbox.waitForPost();

    expect(sandbox.fetchMock.mock.calls.map((c) => c[0])).toEqual(['/waplogin.aspx?siteid=1000', '/waplogin.aspx']);
    const postedParams = new URLSearchParams(String((sandbox.fetchMock.mock.calls[1][1] as { body: string }).body));
    expect(postedParams.get('__CSRFToken')).toBe('live-csrf-9');
    expect(postedParams.get('action')).toBe('login');
    expect(postedParams.get('siteid')).toBe('1000');
    expect(postedParams.get('logname')).toBe('42');
    expect(postedParams.get('logpass')).toBe('s3cr3t');
    expect(postedParams.get('captchaProvider')).toBe('aliyun');
    expect(postedParams.get('aliyunCaptchaVerifyParam')).toBe('ali-param-v3');
    expect(postedParams.get('cf-turnstile-response')).toBeNull();

    expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'yaohuo', 'att_yh_1')).toEqual({
      type: 'stage2-result',
      site: 'yaohuo',
      attemptId: 'att_yh_1',
      outcome: 'credential-submit',
      writeSent: true,
      status: 200,
      userId: '42'
    });
  });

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
      { outcome: 'redirect-legacy', reason: 'yaohuo-risk' }
    ]
  ] as const)('classifies the Yaohuo response from the submitted document %s', async (body, path, outcome) => {
    const origin = getCustomLoginSiteOrigin('yaohuo');
    const sandbox = createBrowserSandbox(origin);
    const form =
      '<form name="login" action="/waplogin.aspx" method="post"><input name="logname"><input name="logpass"></form>';
    const response = new Response(body);
    Object.defineProperty(response, 'url', { value: origin + path });
    sandbox.fetchMock.mockResolvedValueOnce(new Response(form)).mockResolvedValueOnce(response);
    runInNewContext(
      buildYaohuoCredentialSubmitScript('fixture-submit', 'reader', 'fixture', 'cloudflare', {
        provider: 'turnstile',
        token: 'fixture',
        obtainedAt: 0
      }),
      sandbox.context
    );
    await sandbox.waitForPost();
    expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'yaohuo', 'fixture-submit')).toMatchObject({
      ...outcome,
      writeSent: true,
      status: 200
    });
    expect(sandbox.fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST']);
  });

  it('reports when Yaohuo blocks the login page before credentials can be submitted', async () => {
    const sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'));
    sandbox.fetchMock.mockResolvedValueOnce(new Response('', { status: 567 }));
    runInNewContext(
      buildYaohuoCredentialSubmitScript('att_yh_blocked', '42', 'password-fixture', 'cloudflare', {
        provider: 'turnstile',
        token: 'captcha-fixture',
        obtainedAt: 1000
      }),
      sandbox.context
    );
    await sandbox.waitForPost();
    expect(sandbox.fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
    expect(parseStage2BridgeMessage(sandbox.postMessage.mock.calls[0][0], 'yaohuo', 'att_yh_blocked')).toMatchObject({
      outcome: 'rejected',
      writeSent: false,
      status: 567,
      message: expect.stringContaining('HTTP 567')
    });
  });

  it('maps Yaohuo cloudflare and engagelab fields accurately and reports rejected tip without retry', async () => {
    const loginFormHtml = `
      <form action="/waplogin.aspx" method="post" name="login">
        <input type="text" name="logname" id="logname" />
        <input type="password" name="logpass" id="password" />
        <input type="hidden" name="action" value="login" />
        <input type="hidden" name="siteid" value="1000" />
        <input type="hidden" name="captchaProvider" value="cloudflare" />
        <input type="hidden" name="aliyunCaptchaVerifyParam" value="" />
        <input type="hidden" name="elLotNumber" value="" />
        <input type="hidden" name="elCaptchaOutput" value="" />
        <input type="hidden" name="elPassToken" value="" />
        <input type="hidden" name="elGenTime" value="" />
      </form>`;

    // EngageLab 4-field submission + tip error
    const elSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'));
    elSandbox.fetchMock
      .mockResolvedValueOnce(new Response(loginFormHtml, { status: 200 }))
      .mockResolvedValueOnce(new Response('<div class="tip">验证码校验失败</div>', { status: 200 }));

    runInNewContext(
      buildYaohuoCredentialSubmitScript('att_yh_el', '42', 's3cr3t', 'engagelab', {
        provider: 'engagelab',
        lotNumber: 'lot1',
        captchaOutput: 'out2',
        passToken: 'pass3',
        genTime: 'gen4',
        obtainedAt: 1000
      }),
      elSandbox.context
    );
    await elSandbox.waitForPost();
    const elParams = new URLSearchParams(String((elSandbox.fetchMock.mock.calls[1][1] as { body: string }).body));
    expect(elParams.get('captchaProvider')).toBe('engagelab');
    expect(elParams.get('elLotNumber')).toBe('lot1');
    expect(elParams.get('elCaptchaOutput')).toBe('out2');
    expect(elParams.get('elPassToken')).toBe('pass3');
    expect(elParams.get('elGenTime')).toBe('gen4');
    expect(elParams.get('cf-turnstile-response')).toBeNull();
    expect(parseStage2BridgeMessage(elSandbox.postMessage.mock.calls[0][0], 'yaohuo', 'att_yh_el')).toEqual({
      type: 'stage2-result',
      site: 'yaohuo',
      attemptId: 'att_yh_el',
      outcome: 'rejected',
      writeSent: true,
      status: 200,
      message: '验证码校验失败'
    });

    // Cloudflare Turnstile submission
    const cfSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'));
    cfSandbox.fetchMock
      .mockResolvedValueOnce(new Response(loginFormHtml, { status: 200 }))
      .mockResolvedValueOnce(new Response('<div class="tip">登录成功，正在跳转</div>', { status: 200 }));
    runInNewContext(
      buildYaohuoCredentialSubmitScript('att_yh_cf', '42', 's3cr3t', 'cloudflare', {
        provider: 'turnstile',
        token: 'yh-cf-token',
        obtainedAt: 1000
      }),
      cfSandbox.context
    );
    await cfSandbox.waitForPost();
    const cfParams = new URLSearchParams(String((cfSandbox.fetchMock.mock.calls[1][1] as { body: string }).body));
    expect(cfParams.get('captchaProvider')).toBe('cloudflare');
    expect(cfParams.get('cf-turnstile-response')).toBe('yh-cf-token');
    expect(parseStage2BridgeMessage(cfSandbox.postMessage.mock.calls[0][0], 'yaohuo', 'att_yh_cf')).toEqual({
      type: 'stage2-result',
      site: 'yaohuo',
      attemptId: 'att_yh_cf',
      outcome: 'credential-submit',
      writeSent: true,
      status: 200
    });
  });

  it('enforces exact 404-only fallback on linux.do hcaptcha/create.json and zero auto-retry on network failure', async () => {
    // Non-404 (422) does NOT call /hcaptcha/create.json or /session.json
    const non404Sandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    non404Sandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: '无效验证码' }), { status: 422 }));
    runInNewContext(
      buildLinuxDoCredentialSubmitScript('att_ld_422', 'alice', 's3cr3t', 'hc-tok'),
      non404Sandbox.context
    );
    await non404Sandbox.waitForPost();
    expect(non404Sandbox.fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/session/csrf',
      '/captcha/hcaptcha/create.json'
    ]);
    expect(parseStage2BridgeMessage(non404Sandbox.postMessage.mock.calls[0][0], 'linuxdo', 'att_ld_422')).toMatchObject(
      {
        outcome: 'rejected',
        writeSent: false,
        message: '无效验证码'
      }
    );

    // Network error during POST /session.json emits uncertain with writeSent: true and ZERO auto-retry
    const errSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    errSandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-2' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: 'OK' }), { status: 200 }))
      .mockRejectedValueOnce(new Error('network reset'));
    runInNewContext(buildLinuxDoCredentialSubmitScript('att_ld_net', 'alice', 's3cr3t', 'hc-tok'), errSandbox.context);
    await errSandbox.waitForPost();
    expect(errSandbox.fetchMock.mock.calls.filter((c) => c[0] === '/session.json')).toHaveLength(1);
    expect(parseStage2BridgeMessage(errSandbox.postMessage.mock.calls[0][0], 'linuxdo', 'att_ld_net')).toMatchObject({
      outcome: 'uncertain',
      writeSent: true,
      reason: 'network-error'
    });

    // invalid_second_factor* response emits require-2fa with 2-minute temp id expiry
    const tfaSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('linuxdo'));
    tfaSandbox.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf: 'csrf-3' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: 'OK' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            failed: 'FAILED',
            error: '请输入两步验证码',
            reason: 'invalid_second_factor',
            totp_enabled: true,
            backup_enabled: true,
            security_key_enabled: false
          }),
          { status: 200 }
        )
      );
    runInNewContext(
      buildLinuxDoCredentialSubmitScript('att_ld_req2fa', 'alice', 's3cr3t', 'hc-tok'),
      tfaSandbox.context
    );
    await tfaSandbox.waitForPost();
    expect(parseStage2BridgeMessage(tfaSandbox.postMessage.mock.calls[0][0], 'linuxdo', 'att_ld_req2fa')).toMatchObject(
      {
        outcome: 'require-2fa',
        writeSent: true,
        reason: 'invalid_second_factor',
        totpEnabled: true,
        backupEnabled: true,
        securityKeyEnabled: false
      }
    );
  });

  it('verifies EngageLab SDK/onReady/verify timeouts, Aliyun 15s load timeout, and NodeSeek Turnstile default sitekey', () => {
    vi.useFakeTimers();

    // NodeSeek Turnstile default sitekey without action
    const nsHtml = buildStage1CaptchaHtml({ site: 'nodeseek', provider: 'turnstile', nonce: 'nonce_ns_1' });
    expect(nsHtml).not.toContain('/api/account/signIn');
    expect(nsHtml).not.toContain('type="password"');
    document.body.innerHTML = '<div id="turnstile-wrap"><div id="turnstile-slot"></div></div>';
    let nsOpts: Record<string, unknown> | undefined;
    const nsSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('nodeseek'), {
      turnstile: {
        render: vi.fn((_el: unknown, opts: Record<string, unknown>) => {
          nsOpts = opts;
          return 'ns-w1';
        })
      }
    });
    runInNewContext(extractInlineScript(nsHtml), nsSandbox.context);
    expect(nsOpts?.sitekey).toBe('0x4AAAAAAAaNy7leGjewpVyR');
    expect(nsOpts?.action).toBeUndefined();

    // EngageLab 15s onReady timeout calls destroy()
    const elHtml = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'engagelab', nonce: 'nonce_el_to' });
    document.body.innerHTML = '<div id="engagelab-slot"></div>';
    const destroy = vi.fn();
    const elSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), {
      initGeetest: vi.fn((_params: unknown, cb: (obj: unknown) => void) => {
        cb({ onReady: vi.fn(), onSuccess: vi.fn(), onClose: vi.fn(), onError: vi.fn(), destroy });
      })
    });
    runInNewContext(extractInlineScript(elHtml), elSandbox.context);
    vi.advanceTimersByTime(15_000);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(
      parseStage1BridgeMessage(
        elSandbox.postMessage.mock.calls[elSandbox.postMessage.mock.calls.length - 1][0],
        'yaohuo',
        'nonce_el_to'
      )
    ).toMatchObject({ type: 'stage1-error', reason: 'ready-timeout' });

    // Aliyun 15s load timeout when getInstance never arrives
    const aliHtml = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'aliyun', nonce: 'nonce_ali_to' });
    document.body.innerHTML =
      '<div id="aliyun-captcha-element"></div><button type="button" id="aliyun-captcha-btn"></button>';
    const aliSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), {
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

  it('handles verifier edge cases: empty Yaohuo .tip before error .tip, EngageLab truthy non-payload onSuccess arg, and Aliyun null param', async () => {
    // 1. Empty <div id="engagelab-tip" class="tip"></div> preceding a real error <div class="tip">
    const htmlWithEmptyTip = '<div id="engagelab-tip" class="tip">   </div><div class="tip">密码错误，请重新输入</div>';

    const loginFormHtml =
      '<form action="/waplogin.aspx" method="post" name="login"><input name="logname" id="logname" /><input name="logpass" id="password" /><input type="hidden" name="captchaProvider" value="cloudflare" /></form>';
    const yhSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'));
    yhSandbox.fetchMock
      .mockResolvedValueOnce(new Response(loginFormHtml, { status: 200 }))
      .mockResolvedValueOnce(new Response(htmlWithEmptyTip, { status: 200 }));
    runInNewContext(
      buildYaohuoCredentialSubmitScript('att_yh_empty_tip', '42', 's3cr3t', 'cloudflare', {
        provider: 'turnstile',
        token: 'cf-tok',
        obtainedAt: 1000
      }),
      yhSandbox.context
    );
    await yhSandbox.waitForPost();
    expect(parseStage2BridgeMessage(yhSandbox.postMessage.mock.calls[0][0], 'yaohuo', 'att_yh_empty_tip')).toEqual({
      type: 'stage2-result',
      site: 'yaohuo',
      attemptId: 'att_yh_empty_tip',
      outcome: 'rejected',
      writeSent: true,
      status: 200,
      message: '密码错误，请重新输入'
    });

    // 2. EngageLab onSuccess receives a truthy non-payload arg (e.g. true or event object) -> falls back to instance.getValidate()
    const elHtml = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'engagelab', nonce: 'nonce_el_arg' });
    document.body.innerHTML = '<div id="engagelab-slot"></div>';
    let onSuccessFn: ((arg?: unknown) => void) | undefined;
    const destroy = vi.fn();
    const elSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), {
      initGeetest: vi.fn((_params: unknown, cb: (obj: unknown) => void) => {
        cb({
          onReady: vi.fn(),
          onSuccess: (fn: (arg?: unknown) => void) => {
            onSuccessFn = fn;
          },
          onClose: vi.fn(),
          onError: vi.fn(),
          destroy,
          getValidate: () => ({
            lot_number: 'lot_fb',
            captcha_output: 'out_fb',
            pass_token: 'pass_fb',
            gen_time: '1700000123'
          })
        });
      })
    });
    runInNewContext(extractInlineScript(elHtml), elSandbox.context);
    onSuccessFn!(true);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(
      parseStage1BridgeMessage(
        elSandbox.postMessage.mock.calls[elSandbox.postMessage.mock.calls.length - 1][0],
        'yaohuo',
        'nonce_el_arg'
      )
    ).toMatchObject({
      type: 'stage1-token',
      provider: 'engagelab',
      payload: {
        provider: 'engagelab',
        lotNumber: 'lot_fb',
        captchaOutput: 'out_fb',
        passToken: 'pass_fb',
        genTime: '1700000123'
      }
    });

    // 3. Aliyun success(null) must NOT emit "null" token — must emit verify-failed error
    const aliHtml = buildStage1CaptchaHtml({ site: 'yaohuo', provider: 'aliyun', nonce: 'nonce_ali_null' });
    document.body.innerHTML =
      '<div id="aliyun-captcha-element"></div><button type="button" id="aliyun-captcha-btn"></button>';
    const hide = vi.fn();
    const aliSandbox = createBrowserSandbox(getCustomLoginSiteOrigin('yaohuo'), {
      initAliyunCaptcha: vi.fn((opts: Record<string, unknown>) => {
        (opts.getInstance as (inst: unknown) => void)({ show: vi.fn(), hide });
        (opts.success as (param: unknown) => void)(null);
      })
    });
    runInNewContext(extractInlineScript(aliHtml), aliSandbox.context);
    const aliMessages = aliSandbox.postMessage.mock.calls.map(([raw]) =>
      parseStage1BridgeMessage(raw, 'yaohuo', 'nonce_ali_null')
    );
    expect(aliMessages.some((m) => m?.type === 'stage1-token')).toBe(false);
    expect(aliMessages[aliMessages.length - 1]).toMatchObject({
      type: 'stage1-error',
      provider: 'aliyun',
      reason: 'verify-failed'
    });
  });
});
