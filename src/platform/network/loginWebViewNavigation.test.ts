import { describe, expect, it } from 'vitest';
import { LOGIN_WEBVIEW_ALLOWED_HOSTS, shouldOpenLoginWebViewUrl } from './loginWebViewNavigation';

describe('login WebView navigation guard', () => {
  it('allows only the expected login host and subdomains', () => {
    expect(shouldOpenLoginWebViewUrl('https://www.nodeseek.com/signin', ['nodeseek.com'])).toBe(true);
    expect(shouldOpenLoginWebViewUrl('https://login.nodeseek.com/path', ['nodeseek.com'])).toBe(true);
    expect(shouldOpenLoginWebViewUrl('http://www.nodeseek.com/signin', ['nodeseek.com'])).toBe(false);
    expect(shouldOpenLoginWebViewUrl('https://evil.example/signin', ['nodeseek.com'])).toBe(false);
    expect(shouldOpenLoginWebViewUrl('javascript:alert(1)', ['nodeseek.com'])).toBe(false);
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
