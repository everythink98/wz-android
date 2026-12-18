import type { HTMLElement } from 'node-html-parser';
import { parseUrl } from '@/domain/forum/safeUrls';
import { isForumHost } from '@/domain/forum/topicLinkIdentity.cjs';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';

export const V2EX_BASE_URL: string = sourceCatalog.v2ex.baseUrl;
export const SOV2EX_URL = 'https://www.sov2ex.com';

export function isV2exCalendarDate(year: string, month: string, day: string) {
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return (
    calendar.getUTCFullYear() === Number(year) &&
    calendar.getUTCMonth() + 1 === Number(month) &&
    calendar.getUTCDate() === Number(day)
  );
}

export function safeV2exTopicUrl(id: string, raw?: unknown) {
  const fallback = `${V2EX_BASE_URL}/t/${id}`;
  const url = parseUrl(raw, V2EX_BASE_URL);
  if (!url) return fallback;
  const { protocol, hostname, username, password } = url;
  return (protocol === 'https:' || protocol === 'http:') && isForumHost(hostname, 'v2ex.com') && !username && !password
    ? url.toString()
    : fallback;
}

export function v2exMemberUrl(username: string) {
  return `${V2EX_BASE_URL}/member/${encodeURIComponent(username)}`;
}

export function v2exNodeIdFromHref(href?: string) {
  const match = String(href || '').match(/\/go\/([^/?#]+)/);
  if (!match) {
    return undefined;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export function safeV2exNodePath(category?: string) {
  if (!category) {
    return '/recent';
  }
  return /^[a-zA-Z0-9_-]+$/.test(category) ? `/go/${category}` : null;
}

function v2exPageHrefFromOnclick(onclick?: string | null) {
  const match = String(onclick || '').match(/(?:window\.)?location\.href\s*=\s*(['"])([^'"]+)\1/i);
  return match?.[2]?.trim() || '';
}

export function v2exPageControlHref(control: HTMLElement) {
  return control.rawTagName.toLowerCase() === 'a'
    ? control.getAttribute('href') || ''
    : v2exPageHrefFromOnclick(control.getAttribute('onclick'));
}
