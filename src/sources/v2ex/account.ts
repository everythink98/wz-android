import { XMLParser } from 'fast-xml-parser';
import type { HTMLElement } from 'node-html-parser';
import type { Topic, UserDetails, UserTopicsPage, UserRepliesPage, UserReplyActivity } from '@/domain/forum/models';
import {
  absoluteUrl,
  elementText,
  isRecord,
  parseHtml,
  parsePositiveInteger,
  sortTopicsByCreatedAt,
  textExcerpt,
  textExcerptFromPlainText,
  toIsoString
} from '@/domain/forum/html';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  V2EX_BASE_URL as BASE_URL,
  safeV2exTopicUrl as safeTopicUrl,
  v2exMemberUrl as memberUrl,
  v2exNodeIdFromHref as nodeIdFromHref,
  v2exPageControlHref
} from './protocol';
import {
  fetchJson,
  fetchText,
  normalizeHtmlTopic,
  v2exMemberLevelLabel,
  v2exStructuredCount,
  type V2exOptions
} from './reader';

const atomParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: '#text',
  cdataPropName: '#cdata',
  parseTagValue: false,
  trimValues: true
});

function parseV2exMemberTopics(root: HTMLElement, username: string, avatar?: string) {
  const authorUrl = memberUrl(username);
  return root
    .querySelectorAll('.cell, .box .item')
    .map((element) => normalizeHtmlTopic(element))
    .filter((topic) => topic !== null)
    .map((topic) => ({
      ...topic,
      author: topic.author || username,
      authorId: username,
      authorAvatar: topic.authorAvatar || avatar,
      authorUrl
    }));
}

function v2exMemberActivityDate(value: string | undefined) {
  const full = value?.match(/\b(\d{4})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})(?:\s*日|\b)(.*)$/);
  if (!full) return '';
  const [, year, month, day, tail] = full;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    calendar.getUTCFullYear() !== Number(year) ||
    calendar.getUTCMonth() + 1 !== Number(month) ||
    calendar.getUTCDate() !== Number(day)
  )
    return '';
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  return toIsoString(`${date}${tail || ' 00:00:00'}`, '+08:00');
}

function insideTopicLink(node: HTMLElement) {
  for (let current: HTMLElement | null = node; current; current = current.parentNode) {
    if (current.rawTagName?.toLowerCase() === 'a' && current.getAttribute('href')?.includes('/t/')) return true;
  }
  return false;
}

function v2exMemberActivityDisplayTime(element: HTMLElement, text: string) {
  for (const node of element.querySelectorAll('.fade, .ago, time')) {
    if (insideTopicLink(node)) continue;
    const time = elementText(node);
    if (time && !/回复了|replied to/i.test(time) && !/^[›»·•]+$/.test(time)) return time;
  }
  return text.match(/^\s*(.+?)\s*(?:回复了|replied to)/i)?.[1]?.trim() || '';
}

function v2exActivityCategory(text: string) {
  const parts = text
    .split('›')
    .map((part) => part.trim())
    .filter(Boolean);
  const category = parts.length >= 3 ? parts[parts.length - 2] : undefined;
  return category && !/回复了|创建的主题|replied to|created by/i.test(category) ? category : undefined;
}

function v2exActivityContentFingerprint(value: string) {
  let primary = 0x811c9dc5;
  let secondary = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    primary = Math.imul(primary ^ code, 0x01000193) >>> 0;
    secondary = Math.imul(secondary ^ code, 0x01000193) >>> 0;
  }
  return primary.toString(16).padStart(8, '0') + secondary.toString(16).padStart(8, '0');
}

function nextV2exMemberPageCursor(root: HTMLElement, page: number, activityUrl: string) {
  const expected = new URL(activityUrl);
  let nextPage: number | undefined;
  for (const control of root.querySelectorAll('.ps_container a[href], input[onclick], button[onclick]')) {
    if (control.closest('.reply_content, .dock_area, .item')) continue;
    const rawHref = v2exPageControlHref(control);
    if (!rawHref) continue;
    try {
      const url = new URL(rawHref, expected);
      const values = url.searchParams.getAll('p');
      if (
        url.origin !== expected.origin ||
        url.pathname !== expected.pathname ||
        url.username ||
        url.password ||
        values.length !== 1
      )
        continue;
      const candidate = /^\d+$/.test(values[0]) ? Number(values[0]) : NaN;
      if (Number.isSafeInteger(candidate) && candidate > page && (nextPage === undefined || candidate < nextPage)) {
        nextPage = candidate;
      }
    } catch {
      // Only the current member activity paginator can advance this lane.
    }
  }
  return nextPage === undefined ? null : String(nextPage);
}

async function readMemberPage(username: string, kind: 'topics' | 'replies', options: V2exOptions) {
  const page = parsePositiveInteger(options.cursor) || 1;
  const activityUrl = `${memberUrl(username)}/${kind}`;
  const pageQuery = page > 1 ? `?p=${encodeURIComponent(String(page))}` : '';
  const html = await fetchText(activityUrl + pageQuery, options);
  const root = parseHtml(html);
  return { html, root, page, nextCursor: nextV2exMemberPageCursor(root, page, activityUrl) };
}

// Keep the headers in document order. nextElementSibling rescans the parent for every row.
function memberReplyRows(root: HTMLElement) {
  const rows = new Map<HTMLElement, HTMLElement | undefined>();
  const parents = new Set<HTMLElement>();
  for (const header of root.querySelectorAll('.dock_area')) {
    rows.set(header, undefined);
    if (header.parentNode) parents.add(header.parentNode);
  }
  for (const parent of parents) {
    const elements = parent.children;
    for (let index = 1; index < elements.length; index++) {
      const previous = elements[index - 1];
      if (rows.has(previous)) rows.set(previous, elements[index]);
    }
  }
  return rows;
}

export async function getV2exUserReplies(profile: UserDetails, options: V2exOptions = {}): Promise<UserRepliesPage> {
  const { username, avatar } = profile;
  const { root, page, nextCursor } = await readMemberPage(username, 'replies', options);
  const authorUrl = memberUrl(username);
  const occurrences = new Map<string, number>();
  const rows = memberReplyRows(root);
  const items: UserReplyActivity[] = [];
  for (const [element, sibling] of rows) {
    const topicLink = element.querySelector('a[href*="/t/"]');
    const href = topicLink?.getAttribute('href') || '';
    const topicId = href.match(/\/t\/(\d+)/)?.[1] || '';
    const topicTitle = elementText(topicLink);
    if (!topicId || !topicTitle) continue;
    const text = elementText(element);
    const categoryLink = element.querySelector('a[href^="/go/"]');
    const categoryId = nodeIdFromHref(categoryLink?.getAttribute('href'));
    const category = elementText(categoryLink) || v2exActivityCategory(text);
    const displayTimeText = v2exMemberActivityDisplayTime(element, text);
    const dateElement = element.querySelector('time[datetime], .ago[title], .fade[title], span[title]');
    const createdAt =
      v2exMemberActivityDate(dateElement?.getAttribute('datetime') || dateElement?.getAttribute('title')) ||
      v2exMemberActivityDate(displayTimeText);
    const topicUrl = safeTopicUrl(topicId, href.split('#')[0]);
    const content = sibling?.matches('.reply_content')
      ? sibling
      : sibling?.matches('.inner, .cell')
        ? sibling.querySelector('.reply_content')
        : null;
    const contentHtml = content?.innerHTML.trim() || '';
    const url = safeTopicUrl(topicId, href);
    const location = new URL(url);
    const anchor = location.pathname === `/t/${topicId}` ? location.hash.match(/^#r_([1-9]\d*)$/)?.[1] : undefined;
    const stableId = [
      anchor,
      element.getAttribute('data-reply-id'),
      content?.getAttribute('data-reply-id'),
      content?.getAttribute('id')?.match(/^r_(\d+)$/)?.[1]
    ].find((value) => value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)));
    let id: string;
    if (stableId) {
      id = `${topicId}:reply:${stableId}`;
    } else {
      const identity = JSON.stringify([topicId, page, createdAt, v2exActivityContentFingerprint(contentHtml)]);
      const occurrence = occurrences.get(identity) || 0;
      occurrences.set(identity, occurrence + 1);
      id = `${identity}:${occurrence}`;
    }
    const excerpt = textExcerpt(contentHtml);
    items.push({
      source: 'v2ex',
      id,
      topicId,
      topicTitle,
      topicUrl,
      url,
      author: username,
      authorId: username,
      authorUrl,
      categoryId,
      category,
      ...(avatar ? { authorAvatar: avatar } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(displayTimeText ? { displayTimeText } : {}),
      ...(excerpt ? { excerpt } : {})
    });
  }
  return annotateSourceDiagnosticSummary(
    { replies: items, hasMoreReplies: Boolean(nextCursor), nextRepliesCursor: nextCursor },
    {
      parserVariant: 'html-user-replies',
      candidateCount: rows.size,
      validCount: items.length,
      droppedCount: rows.size - items.length,
      isExpectedEmpty: rows.size === 0
    }
  );
}

function parseV2exAtomFeed(xml: string, username: string, avatar?: string) {
  const data = atomParser.parse(xml);
  const entries = isRecord(data) && isRecord(data.feed) ? data.feed.entry : [];
  return (Array.isArray(entries) ? entries : [entries])
    .map((entry) => {
      if (!isRecord(entry)) {
        return null;
      }
      const links = Array.isArray(entry.link) ? entry.link : [entry.link];
      const link = links.find((item) => isRecord(item) && typeof item.href === 'string') || {};
      const href = isRecord(link) ? String(link.href || '') : '';
      const id = href.match(/\/t\/(\d+)/)?.[1] || String(entry.id || '').match(/\/t\/(\d+)/)?.[1];
      const titleValue = isRecord(entry.title) ? (entry.title['#text'] ?? entry.title['#cdata']) : entry.title;
      const rawTitle = typeof titleValue === 'string' ? titleValue.trim() : '';
      const titleMatch = rawTitle.match(/^\[([^\]]+)\]\s*(\S.*)$/);
      const category = titleMatch ? titleMatch[1].trim() : undefined;
      const title = (titleMatch ? titleMatch[2] : rawTitle).trim();
      if (!id || !title) {
        return null;
      }
      const updatedAt = toIsoString(entry.updated);
      const createdAt = toIsoString(entry.published) || updatedAt;
      const contentRecord = isRecord(entry.content) ? entry.content : undefined;
      const isPlainTextContent =
        (contentRecord?.type === undefined && contentRecord?.src === undefined) ||
        String(contentRecord?.type || '')
          .trim()
          .toLowerCase() === 'text';
      const content = contentRecord
        ? String(contentRecord['#cdata'] || contentRecord['#text'] || '')
        : String(entry.content || '');
      const replyCount = v2exStructuredCount(href.match(/#reply(\d+)/)?.[1]);
      return {
        source: 'v2ex' as const,
        id,
        title,
        author: username,
        authorId: username,
        authorAvatar: avatar,
        authorUrl: memberUrl(username),
        category,
        url: safeTopicUrl(id, href),
        createdAt,
        lastReplyAt: updatedAt || createdAt || undefined,
        ...(replyCount !== undefined ? { replyCount } : {}),
        excerpt: isPlainTextContent ? textExcerptFromPlainText(content) : textExcerpt(content)
      };
    })
    .filter((topic) => topic !== null);
}

function memberTopicsPage(
  profile: UserDetails,
  items: Topic[],
  nextCursor: string | null,
  parserVariant: 'html-user-topics' | 'atom-user-topics',
  candidateCount = items.length
) {
  const ordered =
    parserVariant === 'atom-user-topics' || items.every((topic) => Boolean(topic.createdAt))
      ? sortTopicsByCreatedAt(items)
      : items;
  return annotateSourceDiagnosticSummary(
    {
      topics: profile.levelLabel
        ? ordered.map((topic) => ({ ...topic, authorLevelLabel: topic.authorLevelLabel || profile.levelLabel }))
        : ordered,
      hasMoreTopics: Boolean(nextCursor),
      nextTopicsCursor: nextCursor
    },
    {
      parserVariant,
      candidateCount,
      validCount: items.length,
      droppedCount: Math.max(0, candidateCount - items.length),
      isExpectedEmpty: candidateCount === 0
    }
  );
}

async function fetchV2exMemberFeedTopics(profile: UserDetails, options: V2exOptions, nextCursor: string | null) {
  const { username, avatar } = profile;
  const xml = await fetchText(`${BASE_URL}/feed/member/${encodeURIComponent(username)}.xml`, options);
  const topics = xml ? parseV2exAtomFeed(xml, username, avatar) : [];
  return memberTopicsPage(profile, topics, nextCursor, 'atom-user-topics');
}

export async function getV2exUserDetails(
  id: string,
  username: string,
  options: V2exOptions = {}
): Promise<UserDetails> {
  const key = (username || id).trim();
  if (!key) throw new Error('V2EX 用户信息不完整');
  let data: Record<string, unknown>;
  try {
    data = await fetchJson<Record<string, unknown>>(
      `${BASE_URL}/api/members/show.json?username=${encodeURIComponent(key)}`,
      options
    );
  } catch (error) {
    const status = isRecord(error) ? error.status : undefined;
    const apiMessage = isRecord(error) && typeof error.apiMessage === 'string' ? error.apiMessage : '';
    if (status === 404 && (!apiMessage || /object not found|not\s*found/i.test(apiMessage))) {
      throw Object.assign(new Error('V2EX 用户不存在'), { status: 404 });
    }
    throw error;
  }
  if (!isRecord(data))
    throw Object.assign(new Error('V2EX 用户资料返回内容无法解析，请重试'), { reason: 'parse_empty' });
  if (
    data.status === 'notfound' ||
    (data.status === 'error' && /object not found|not\s*found/i.test(String(data.message || '')))
  ) {
    throw new Error('V2EX 用户不存在');
  }
  const name = String(data.username || key);
  const levelLabel = v2exMemberLevelLabel(data);
  const joinedAt = toIsoString(data.created) || undefined;
  const hasIdentity = Boolean(data.username || data.id);
  return annotateSourceDiagnosticSummary(
    {
      source: 'v2ex',
      id: name,
      username: name,
      displayName: name,
      url: memberUrl(name),
      avatar: absoluteUrl(data.avatar_large || data.avatar_normal || data.avatar_mini, BASE_URL),
      bio: typeof data.tagline === 'string' ? data.tagline : undefined,
      ...(joinedAt ? { joinedAt } : {}),
      ...(levelLabel ? { levelLabel } : {})
    },
    { parserVariant: 'api-user', candidateCount: 1, validCount: hasIdentity ? 1 : 0, isParseEmpty: !hasIdentity }
  );
}

export async function getV2exUserTopics(profile: UserDetails, options: V2exOptions = {}): Promise<UserTopicsPage> {
  let result;
  try {
    const { username, avatar } = profile;
    const { html, root, nextCursor } = await readMemberPage(username, 'topics', options);
    const items = parseV2exMemberTopics(root, username, avatar);
    const candidateCount = Math.max(
      (html.match(/class=["'][^"']*\bitem\b/gi) || []).length,
      (html.match(/<a\b[^>]*href=["'][^"']*\/t\//gi) || []).length
    );
    result = memberTopicsPage(profile, items, nextCursor, 'html-user-topics', candidateCount);
  } catch (error) {
    if (options.cursor) throw error;
    return fetchV2exMemberFeedTopics(profile, options, null);
  }
  if (options.cursor || result.topics.length) return result;
  // An optional feed failure cannot erase a confirmed empty HTML result or its cursor.
  return fetchV2exMemberFeedTopics(profile, options, result.nextTopicsCursor).catch(() => result);
}
