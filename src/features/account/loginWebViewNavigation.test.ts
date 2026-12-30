import { describe, expect, it } from 'vitest';
import {
  LOGIN_WEBVIEW_ALLOWED_HOSTS,
  shouldOpenLinuxDoLoginWebViewUrl,
  shouldOpenLoginWebViewUrl
} from './loginWebViewNavigation';

describe('login WebView navigation guard', () => {
  it.each([
    ['https://www.nodeseek.com/signin', true],
    ['https://login.nodeseek.com/path', true],
    ['https://challenges.cloudflare.com/turnstile', true],
    ['http://www.nodeseek.com/signin', false],
    ['https://evil.example/signin', false],
    ['javascript:alert(1)', false],
    ['https://user:secret@www.nodeseek.com/signin', false]
  ] as const)('NodeSeek login allows %s = %s', (url, allowed) => {
    expect(shouldOpenLoginWebViewUrl(url, LOGIN_WEBVIEW_ALLOWED_HOSTS.nodeseek)).toBe(allowed);
  });

  it('keeps the linux.do verification page on the forum and challenge hosts', () => {
    expect(shouldOpenLinuxDoLoginWebViewUrl('https://linux.do/latest')).toBe(true);
    expect(shouldOpenLinuxDoLoginWebViewUrl('https://cdk.linux.do/login')).toBe(true);
    expect(shouldOpenLinuxDoLoginWebViewUrl('https://challenges.cloudflare.com/turnstile')).toBe(true);
    expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com/login')).toBe(false);
    expect(shouldOpenLinuxDoLoginWebViewUrl('https://github.com/login/oauth/authorize', 'default')).toBe(false);
  });

  it.each([
    ['https://linux.do/auth/github', true],
    ['https://cdk.linux.do/login', true],
    ['https://github.com/login', true],
    ['https://github.com/sessions/two-factor/app', true],
    ['http://github.com/login', false],
    ['https://gist.github.com/login', false],
    ['https://api.github.com/user', false],
    ['https://github.com:8443/login', false],
    ['https://user:secret@github.com/login', false],
    ['https://evilgithub.com/login', false],
    ['https://github.com.evil.example/login', false]
  ] as const)('linux.do GitHub OAuth allows %s = %s', (url, allowed) => {
    expect(shouldOpenLinuxDoLoginWebViewUrl(url, 'github-oauth')).toBe(allowed);
  });

  it.each([
    ['https://yaohuo.me/waplogin.aspx', true],
    ['https://www.yaohuo.me/waplogin.aspx', true],
    ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform', true],
    ['https://evil.example/waplogin.aspx', false],
    ['https://sub.yaohuo.me/waplogin.aspx', false],
    ['https://evil.yaohuo.me/waplogin.aspx', false],
    ['https://foo.challenges.cloudflare.com/cdn-cgi/challenge-platform', false],
    ['https://yaohuo.me:8443/waplogin.aspx', false]
  ] as const)('Yaohuo login allows %s = %s', (url, allowed) => {
    expect(shouldOpenLoginWebViewUrl(url, LOGIN_WEBVIEW_ALLOWED_HOSTS.yaohuo)).toBe(allowed);
  });
});
