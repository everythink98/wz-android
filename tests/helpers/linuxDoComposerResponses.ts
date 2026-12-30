import { registerForumReadResponseEvidence } from '../../src/sources/forumSourceReadAttempt';

export function withResponseUrl(response: Response, url?: string) {
  if (url !== undefined) Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

export function htmlResponse(html: string, url?: string) {
  return withResponseUrl(new Response(html, { headers: { 'content-type': 'text/html' } }), url);
}

export function settingsResponse(siteSettings: Record<string, unknown>, url?: string) {
  const preloaded = JSON.stringify({ siteSettings: JSON.stringify(siteSettings) });
  return htmlResponse(
    `<html><head><script id="data-preloaded" type="application/json">${preloaded}</script></head></html>`,
    url
  );
}

export function linuxDoUploadRuleResponse(input: RequestInfo | URL, username: string) {
  const url = String(input);
  if (url === 'https://linux.do/session/current.json')
    return withResponseUrl(Response.json({ current_user: { username } }), url);
  if (url === 'https://linux.do/site.json')
    return withResponseUrl(
      Response.json({ site_settings: { authorized_extensions: 'png', max_image_size_kb: 4096 } }),
      url
    );
  if (url === 'https://linux.do/latest') return htmlResponse('<html></html>', url);
}

export function withLinuxDoFallback(
  init: RequestInit | undefined,
  response: Response,
  evidence: { commit: () => Promise<unknown>; ordinal: number }
) {
  registerForumReadResponseEvidence(init, response, { ...evidence, source: 'linuxdo', kind: 'fallback' });
  return response;
}
