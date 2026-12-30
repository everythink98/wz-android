import { htmlElementAttribute, parseHtml } from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import { LINUXDO_BASE_URL } from './protocol';

export const LINUXDO_MESSAGE_BUS_ORIGIN = 'https://ping.ldstatic.com';

export function linuxDoSubscription(response: Response, body: string) {
  if (response.status !== 200 || response.url !== LINUXDO_BASE_URL + '/latest') return;
  const root = parseHtml(body);
  const preload = linuxDoPreloadedData(root);
  const settings = parseLinuxDoRecord(preload.siteSettings ?? preload.site_settings);
  const base = settings.long_polling_base_url;
  // Never forward a session key to a URL supplied by the document.
  if (base !== LINUXDO_MESSAGE_BUS_ORIGIN && base !== LINUXDO_MESSAGE_BUS_ORIGIN + '/') return;
  const key = htmlElementAttribute(root.querySelector('meta[name="shared_session_key"]'), 'content');
  if (!key) return;
  const user = parseLinuxDoRecord(preload.currentUser);
  const muted = new Set<number>();
  for (const ids of [user.muted_category_ids, user.indirectly_muted_category_ids]) {
    if (Array.isArray(ids)) for (const id of ids) if (Number.isSafeInteger(id) && id > 0) muted.add(id);
  }
  return { key, muted };
}

export function parseLinuxDoRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return parseLinuxDoRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return isRecord(value) ? value : {};
}

export function linuxDoPreloadedData(html: string | ReturnType<typeof parseHtml>) {
  const root = typeof html === 'string' ? parseHtml(html) : html;
  // Script rawText preserves JSON entities; attribute content is decoded once from rawAttributes.
  const script = root.querySelector('script#data-preloaded[type="application/json"]');
  return parseLinuxDoRecord(
    script?.rawText ?? (htmlElementAttribute(root.querySelector('[data-preloaded]'), 'data-preloaded') || '')
  );
}
