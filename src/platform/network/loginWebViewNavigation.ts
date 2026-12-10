export type LinuxDoLoginNavigationMode = 'default' | 'cf-recovery' | 'active-login' | 'github-oauth';

export const LOGIN_WEBVIEW_ALLOWED_HOSTS = {
  linuxdo: ['linux.do', 'challenges.cloudflare.com'],
  linuxdoOAuth: ['linux.do', 'challenges.cloudflare.com', 'https://github.com'],
  nodeimage: ['nodeimage.com', 'nodeseek.com', 'challenges.cloudflare.com'],
  nodeseek: ['nodeseek.com', 'challenges.cloudflare.com'],
  yaohuo: ['https://yaohuo.me', 'https://www.yaohuo.me', 'https://challenges.cloudflare.com']
} as const;

export function getLinuxDoLoginAllowedHosts(mode: LinuxDoLoginNavigationMode = 'default'): readonly string[] {
  return mode === 'active-login' || mode === 'github-oauth'
    ? LOGIN_WEBVIEW_ALLOWED_HOSTS.linuxdoOAuth
    : LOGIN_WEBVIEW_ALLOWED_HOSTS.linuxdo;
}

export function shouldOpenLoginWebViewUrl(url: string, allowedHosts: readonly string[]) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    const origin = parsed.origin.toLowerCase();
    return allowedHosts.some((host) => {
      const normalized = host.toLowerCase();
      if (normalized.startsWith('https://')) {
        return origin === normalized;
      }
      return hostname === normalized || hostname.endsWith(`.${normalized}`);
    });
  } catch {
    return false;
  }
}

export function shouldOpenLinuxDoLoginWebViewUrl(url: string, mode: LinuxDoLoginNavigationMode = 'default') {
  return shouldOpenLoginWebViewUrl(url, getLinuxDoLoginAllowedHosts(mode));
}
