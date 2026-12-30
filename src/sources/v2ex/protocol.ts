import { forumTopicUrl } from '@/domain/forum/links';
import type { HTMLElement } from 'node-html-parser';
import { parseUrl } from '@/domain/forum/safeUrls';
import { forumTopicIdentity } from '@/domain/forum/topicLinkIdentity.cjs';
import { sourceCatalog, forumUserUrl } from '@/domain/forum/sourceCatalog';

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

export function v2exTopicId(url: URL | null) {
  if (!url || url.username || url.password) return;
  const identity = forumTopicIdentity(url);
  return identity?.source === 'v2ex' ? identity.id : undefined;
}
export function safeV2exTopicUrl(id: string, raw?: unknown) {
  return forumTopicUrl('v2ex', id, raw);
}

export function v2exMemberUrl(id: string) {
  return forumUserUrl('v2ex', id);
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

export function v2exLinkedPage(href: string, expected: URL) {
  const url = parseUrl(href, expected.href);
  if (!url || url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password) {
    return;
  }
  const values = url.searchParams.getAll('p');
  if (values.length !== 1 || !/^\d+$/.test(values[0])) return;
  const page = Number(values[0]);
  return Number.isSafeInteger(page) && page > 0 ? page : undefined;
}
