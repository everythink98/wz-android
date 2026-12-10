import { describe, expect, it } from 'vitest';
import {
  getLinuxDoLoginAllowedHosts,
  LOGIN_WEBVIEW_ALLOWED_HOSTS,
  shouldOpenLinuxDoLoginWebViewUrl,
  shouldOpenLoginWebViewUrl
} from './loginWebViewNavigation';

describe('login WebView navigation guard', () => {
  it('allows only the expected login host and subdomains', () => {
    expect(shouldOpenLoginWebViewUrl('https://www.nodeseek.com/signin', ['nodeseek.com'])).toBe(true);
    expect(shouldOpenLoginWebViewUrl('https://login.nodeseek.com/path', ['nodeseek.com'])).toBe(true);
    expect(shouldOpenLoginWebViewUrl('http://www.nodeseek.com/signin', ['nodeseek.com'])).toBe(false);
    expect(shouldOpenLoginWebViewUrl('https://evil.example/signin', ['nodeseek.com'])).toBe(false);
    expect(shouldOpenLoginWebViewUrl('javascript:alert(1)', ['nodeseek.com'])).toBe(false);
    expect(shouldOpenLoginWebViewUrl('https://user:secret@www.nodeseek.com/signin', ['nodeseek.com'])).toBe(false);
  });

  it('allows exact origin https://github.com ONLY in linux.do active login / OAuth mode', () => {
    expect(getLinuxDoLoginAllowedHosts('default')).toBe(LOGIN_WEBVIEW_ALLOWED_HOSTS.linuxdo);
    expect(getLinuxDoLoginAllowedHosts('cf-recovery')).toBe(LOGIN_WEBVIEW_ALLOWED_HOSTS.linuxdo);
    expect(getLinuxDoLoginAllowedHosts('active-login')).toBe(LOGIN_WEBVIEW_ALLOWED_HOSTS.linuxdoOAuth);
    expect(getLinuxDoLoginAllowedHosts('github-oauth')).toBe(LOGIN_WEBVIEW_ALLOWED_HOSTS.linuxdoOAuth);

    for (const restrictedMode of ['default', 'cf-recovery'] as const) {
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://linux.do/latest', restrictedMode)).toBe(true);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://cdk.linux.do/login', restrictedMode)).toBe(true);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://challenges.cloudflare.com/turnstile', restrictedMode)).toBe(
        true
      );
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com/login', restrictedMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com/login/oauth/authorize', restrictedMode)).toBe(false);
    }

    for (const oauthMode of ['active-login', 'github-oauth'] as const) {
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://linux.do/auth/github', oauthMode)).toBe(true);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://cdk.linux.do/login', oauthMode)).toBe(true);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com/login', oauthMode)).toBe(true);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com/sessions/two-factor/app', oauthMode)).toBe(true);
      expect(shouldOpenLinuxDoLoginWebViewUrl('http://github.com/login', oauthMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://gist.github.com/login', oauthMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://api.github.com/user', oauthMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com:8443/login', oauthMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://user:secret@github.com/login', oauthMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://evilgithub.com/login', oauthMode)).toBe(false);
      expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com.evil.example/login', oauthMode)).toBe(false);
    }
  });

  it('allows apex yaohuo.me, www.yaohuo.me, and Cloudflare Turnstile in the Yaohuo login WebView', () => {
    expect(shouldOpenLoginWebViewUrl('https://yaohuo.me/waplogin.aspx', LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(true);
    expect(shouldOpenLoginWebViewUrl('https://www.yaohuo.me/waplogin.aspx', LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(
      true
    );
    expect(
      shouldOpenLoginWebViewUrl(
        'https://challenges.cloudflare.com/cdn-cgi/challenge-platform',
        LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo
      )
    ).toBe(true);
    expect(shouldOpenLoginWebViewUrl('https://evil.example/waplogin.aspx', LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(
      false
    );
    expect(shouldOpenLoginWebViewUrl('https://sub.yaohuo.me/waplogin.aspx', LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(
      false
    );
    expect(shouldOpenLoginWebViewUrl('https://evil.yaohuo.me/waplogin.aspx', LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(
      false
    );
    expect(
      shouldOpenLoginWebViewUrl(
        'https://foo.challenges.cloudflare.com/cdn-cgi/challenge-platform',
        LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo
      )
    ).toBe(false);
    expect(shouldOpenLoginWebViewUrl('https://yaohuo.me:8443/waplogin.aspx', LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(
      false
    );
  });
});
