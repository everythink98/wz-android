export const LOGIN_WEBVIEW_ALLOWED_HOSTS = {
  linuxdo: ['linux.do', 'challenges.cloudflare.com'],
  nodeimage: ['nodeimage.com', 'nodeseek.com', 'challenges.cloudflare.com'],
  nodeseek: ['nodeseek.com', 'challenges.cloudflare.com'],
  yaohuo: ['https://yaohuo.me', 'https://www.yaohuo.me', 'https://challenges.cloudflare.com']
} as const;

export function shouldOpenLoginWebViewUrl(url: string, allowedHosts: readonly string[]) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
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
