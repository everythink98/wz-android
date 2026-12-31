import { safeInjectedJson } from '@/domain/network/scriptEncoding';
import nodeSeekIntegrity from '@/platform/web/nodeSeekIntegrity.generated.json';

type NodeSeekSubmission =
  | { kind: 'credentials'; account: string; secret: string; turnstileToken: string }
  | { kind: 'two-factor'; otpSession: string; otpCode: string }
  | { kind: 'email-send'; email: string; turnstileToken: string }
  | { kind: 'email-login'; email: string; code: string };

// The captcha belongs to delivery, never to the email login request.
function requestFor(step: NodeSeekSubmission) {
  const json = { 'Content-Type': 'application/json' };
  const login = { ...json, Accept: 'application/json' };
  switch (step.kind) {
    case 'credentials':
      return {
        path: '/api/account/signIn',
        headers: { ...login, 'x-captcha-token': step.turnstileToken, 'x-captcha-source': 'turnstile' },
        body: { username: step.account, password: step.secret }
      };
    case 'two-factor':
      return {
        path: '/api/account/signIn',
        headers: login,
        body: { otp_code: step.otpCode, otp_session: step.otpSession }
      };
    case 'email-send':
      return {
        path: '/api/email',
        headers: json,
        body: { email: step.email, mode: 'totp', token: step.turnstileToken, source: 'turnstile', version: 'v3' }
      };
    case 'email-login':
      return { path: '/api/account/emailSignIn', headers: json, body: { email: step.email, code: step.code } };
  }
}

// Run only on the user's email sign-in tap. The browser identifier never crosses the native bridge.
function emailIntegrityHeaderJs() {
  return `
    ${nodeSeekIntegrity.source}
    const agent = await FingerprintJS.load({ monitoring: false });
    const { visitorId } = await agent.get();
    if (!trimStr(visitorId)) throw new Error('Missing browser identification');
    headers['x-integrity-token'] = visitorId;
  `;
}

// Executed in the single-origin submission shell, after the captcha document has been retired.
export function nodeSeekLoginJs(step: NodeSeekSubmission) {
  const { path, headers, body } = requestFor(step);
  return `
    const action = ${safeInjectedJson(step.kind)};
    const delivery = action === 'email-send';
    const passwordFlow = action === 'credentials' || action === 'two-factor';
    const headers = ${safeInjectedJson(headers)};
    if (!delivery) {
      try {
        const security = trimStr(window.localStorage.getItem('security_token'));
        if (security) headers['x-security-token'] = security;
      } catch {}
    }
    ${step.kind === 'email-login' ? emailIntegrityHeaderJs() : ''}
    writeSent = true;
    const res = await fetchWithTimeout(${safeInjectedJson(path)}, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers,
      body: ${safeInjectedJson(JSON.stringify(body))}
    });
    const { rawText, data } = await readJsonResponse(res);
    if (!delivery) {
      try {
        const fromBody = passwordFlow && (trimStr(data?.security_token) || trimStr(data?.securityToken));
        const security = fromBody || trimStr(res.headers.get('x-security-token'));
        if (security) window.localStorage.setItem('security_token', security);
        const csrf = action === 'email-login' && trimStr(res.headers.get('x-csrf-token'));
        if (csrf) window.localStorage.setItem('csrf_token', csrf);
      } catch {}
    }
    if (isCloudflareChallengeBody(res, rawText)) {
      return post({ outcome: 'redirect-site-login', writeSent, reason: 'cf-challenge', status: res.status });
    }
    if (res.ok && data?.success === true) {
      if (delivery) return post({ outcome: 'email-code-sent', writeSent });
      if (passwordFlow) {
        const otpSession = trimStr(data.otpSession);
        if (data.need2FA === true && otpSession) return post({ outcome: 'require-2fa', writeSent, otpSession });
        const redirect = trimStr(data.redirect);
        if (redirect) {
          const target = new URL(redirect, expectedOrigin + '/');
          if (target.pathname.toLowerCase() === '/emailsignin.html') {
            if (target.origin !== expectedOrigin || target.username || target.password || redirect.startsWith('//') || redirect.includes('\\\\')) {
              return post({ outcome: 'rejected', writeSent, message: '邮箱验证地址无效，请重新登录。' });
            }
            return post({ outcome: 'require-email', writeSent, targetUrl: target.href });
          }
        }
      }
      return post({ outcome: 'credential-submit', writeSent });
    }
    const message = trimStr(data?.message);
    if (passwordFlow && (/high risk action/i.test(message) || /high risk action/i.test(rawText))) {
      return post({
        outcome: 'redirect-site-login', writeSent, reason: 'nodeseek-risk-403', status: res.status,
        message: message || 'NodeSeek 触发风控限制，请改用原站网页登录。'
      });
    }
    if (data?.success === false && (!passwordFlow || res.ok || message)) {
      const fallback = passwordFlow ? '登录失败，请检查账号或密码后重试。'
        : delivery ? '验证码发送失败，请重试。' : '邮箱验证失败，请检查验证码。';
      return post({
        outcome: 'rejected', writeSent, message: message || fallback, status: res.status,
        code: passwordFlow && typeof data.code === 'string' ? data.code : undefined
      });
    }
    const reason = !data ? 'non-json' : res.ok ? 'unexpected-json' : 'http-error';
    post({ outcome: 'uncertain', writeSent, reason, status: res.status });`;
}
