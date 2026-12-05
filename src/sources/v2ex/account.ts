import { XMLParser } from 'fast-xml-parser';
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
import {
  annotateSourceDiagnosticSummary,
  copySourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  V2EX_BASE_URL as BASE_URL,
  safeV2exTopicUrl as safeTopicUrl,
  v2exMemberUrl as memberUrl,
  v2exNodeIdFromHref as nodeIdFromHref
} from './protocol';
import { fetchJson, fetchText, normalizeHtmlTopic, v2exMemberLevelLabel, type V2exOptions } from './reader';

const atomParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: '#text',
  cdataPropName: '#cdata',
  parseTagValue: false,
  trimValues: true
});

function parseV2exMemberTopics(root: ReturnType<typeof parseHtml>, username: string, avatar?: string) {
  return root
    .querySelectorAll('.cell, .box .item')
    .map((element) => normalizeHtmlTopic(element))
    .filter(Boolean)
    .map((topic) => ({
      ...topic,
      author: topic?.author || username,
      authorId: username,
      authorAvatar: topic?.authorAvatar || avatar,
      authorUrl: memberUrl(username)
    })) as Topic[];
}

const V2EX_TIMEZONE_OFFSET_MS = 8 * 60 * 60 * 1000;

function v2exMemberActivityDate(text: string, referenceTimeMs = Date.now()) {
  const match = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (!match || !Number.isFinite(referenceTimeMs)) {
    return '';
  }
  const siteToday = new Date(referenceTimeMs + V2EX_TIMEZONE_OFFSET_MS);
  const year = siteToday.getUTCFullYear();
  const siteMonth = siteToday.getUTCMonth() + 1;
  const siteDay = siteToday.getUTCDate();
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }
  const futureDay = month > siteMonth || (month === siteMonth && day > siteDay);
  const resolvedYear = futureDay ? year - 1 : year;
  const date = new Date(Date.UTC(resolvedYear, month - 1, day));
  return date.getUTCFullYear() === resolvedYear && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString()
    : '';
}

function v2exMemberActivityDisplayTime(text: string) {
  return text.match(/^\s*(.+?)\s*回复了/)?.[1]?.trim() || '';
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

function nextV2exMemberPageCursor(root: ReturnType<typeof parseHtml>, page: number, activityUrl: string) {
  const expected = new URL(activityUrl);
  let nextPage: number | undefined;
  for (const link of root.querySelectorAll('.ps_container a[href]')) {
    if (link.closest('.reply_content, .dock_area, .item')) continue;
    try {
      const url = new URL(link.getAttribute('href') || '', expected);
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

function parseV2exMemberReplies(
  root: ReturnType<typeof parseHtml>,
  username: string,
  avatar: string | undefined,
  page: number
) {
  const referenceTimeMs = Date.now();
  const occurrences = new Map<string, number>();
  const rows = root.querySelectorAll('.dock_area');
  const items = rows
    .map((element) => {
      const topicLink = element.querySelector('a[href*="/t/"]');
      const href = topicLink?.getAttribute('href') || '';
      const topicId = href.match(/\/t\/(\d+)/)?.[1] || '';
      const topicTitle = elementText(topicLink);
      if (!topicId || !topicTitle) {
        return null;
      }
      const text = elementText(element);
      const categoryLink = element.querySelector('a[href^="/go/"]');
      const categoryId = nodeIdFromHref(categoryLink?.getAttribute('href'));
      const parts = text
        .split('›')
        .map((part) => part.trim())
        .filter(Boolean);
      const category = elementText(categoryLink) || (parts.length >= 2 ? parts[parts.length - 2] : undefined);
      const displayTimeText = v2exMemberActivityDisplayTime(text);
      const createdAt = v2exMemberActivityDate(displayTimeText, referenceTimeMs);
      const topicUrl = safeTopicUrl(topicId, href.split('#')[0]);
      const sibling = element.nextElementSibling;
      const content = sibling?.matches('.reply_content')
        ? sibling
        : sibling?.matches('.inner, .cell')
          ? sibling.querySelector('.reply_content')
          : null;
      const contentHtml = content?.innerHTML.trim() || '';
      // Member activity exposes a topic-count anchor, not a reply ID. Preserve every origin row.
      const identity = JSON.stringify([topicId, page, createdAt, v2exActivityContentFingerprint(contentHtml)]);
      const occurrence = occurrences.get(identity) || 0;
      occurrences.set(identity, occurrence + 1);
      const excerpt = textExcerpt(contentHtml);
      return {
        source: 'v2ex' as const,
        id: `${identity}:${occurrence}`,
        topicId,
        topicTitle,
        topicUrl,
        url: safeTopicUrl(topicId, href),
        author: username,
        authorId: username,
        authorUrl: memberUrl(username),
        categoryId,
        category,
        ...(avatar ? { authorAvatar: avatar } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(displayTimeText ? { displayTimeText } : {}),
        ...(excerpt ? { excerpt } : {})
      };
    })
    .filter(Boolean) as UserReplyActivity[];
  return annotateSourceDiagnosticSummary(
    { items, nextCursor: nextV2exMemberPageCursor(root, page, `${memberUrl(username)}/replies`) },
    {
      parserVariant: 'html-user-replies',
      candidateCount: rows.length,
      validCount: items.length,
      droppedCount: rows.length - items.length,
      isExpectedEmpty: rows.length === 0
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
      const titleMatch = rawTitle.match(/^\[([^\]]+)\]\s*(.+)$/);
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
        replyCount: Number.parseInt(href.match(/#reply(\d+)/)?.[1] || '0', 10) || 0,
        excerpt: isPlainTextContent ? textExcerptFromPlainText(content) : textExcerpt(content)
      };
    })
    .filter(Boolean) as Topic[];
}

async function fetchV2exMemberTopics(username: string, avatar: string | undefined, options: V2exOptions, page = 1) {
  const pageQuery = page > 1 ? `?p=${encodeURIComponent(String(page))}` : '';

  const html = await fetchText(`${memberUrl(username)}/topics${pageQuery}`, options);
  const root = parseHtml(html);
  const items = parseV2exMemberTopics(root, username, avatar).slice(0, 30);
  const candidateCount = Math.max(
    (html.match(/class=["'][^"']*\bitem\b/gi) || []).length,
    (html.match(/<a\b[^>]*href=["'][^"']*\/t\//gi) || []).length
  );
  return annotateSourceDiagnosticSummary(
    {
      items,
      nextCursor: nextV2exMemberPageCursor(root, page, `${memberUrl(username)}/topics`)
    },
    {
      parserVariant: 'html-user-topics',
      candidateCount,
      validCount: items.length,
      droppedCount: Math.max(0, candidateCount - items.length),
      isExpectedEmpty: candidateCount === 0
    }
  );
}

async function fetchV2exMemberReplies(username: string, avatar: string | undefined, options: V2exOptions, page = 1) {
  const pageQuery = page > 1 ? `?p=${encodeURIComponent(String(page))}` : '';
  const html = await fetchText(`${memberUrl(username)}/replies${pageQuery}`, options);
  const root = parseHtml(html);
  return parseV2exMemberReplies(root, username, avatar, page);
}

async function fetchV2exMemberFeedTopics(username: string, avatar: string | undefined, options: V2exOptions) {
  const xml = await fetchText(`${BASE_URL}/feed/member/${encodeURIComponent(username)}.xml`, options);
  const topics = xml ? parseV2exAtomFeed(xml, username, avatar).slice(0, 30) : [];
  return annotateSourceDiagnosticSummary(topics, {
    parserVariant: 'atom-user-topics',
    candidateCount: topics.length,
    validCount: topics.length,
    droppedCount: 0,
    isExpectedEmpty: topics.length === 0
  });
}

export async function getV2exUserDetails(
  id: string,
  username: string,
  options: V2exOptions = {}
): Promise<UserDetails> {
  const key = (username || id).trim();
  if (!key) throw new Error('V2EX 用户信息不完整');
  const data = await fetchJson<Record<string, unknown>>(
    `${BASE_URL}/api/members/show.json?username=${encodeURIComponent(key)}`,
    options
  );
  if (!isRecord(data))
    throw Object.assign(new Error('V2EX 用户资料返回内容无法解析，请重试'), { reason: 'parse_empty' });
  if (data.status === 'notfound') throw new Error('V2EX 用户不存在');
  const name = String(data.username || key);
  const levelLabel = v2exMemberLevelLabel(data);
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
      ...(levelLabel ? { levelLabel } : {})
    },
    { parserVariant: 'api-user', candidateCount: 1, validCount: hasIdentity ? 1 : 0, isParseEmpty: !hasIdentity }
  );
}

type V2exMemberTopicRead =
  | { kind: 'html'; result: Awaited<ReturnType<typeof fetchV2exMemberTopics>> }
  | { kind: 'feed'; items: Topic[]; nextCursor: string | null };

export async function getV2exUserTopics(profile: UserDetails, options: V2exOptions = {}): Promise<UserTopicsPage> {
  const page = parsePositiveInteger(options.cursor) || 1;
  let read: V2exMemberTopicRead;
  try {
    read = { kind: 'html', result: await fetchV2exMemberTopics(profile.username, profile.avatar, options, page) };
  } catch (error) {
    if (options.cursor) throw error;
    const items = await fetchV2exMemberFeedTopics(profile.username, profile.avatar, options);
    read = { kind: 'feed', items, nextCursor: null };
  }
  if (read.kind === 'html' && !read.result.items.length && !options.cursor) {
    // The HTML page already proved a real empty result; an optional feed failure cannot erase that evidence.
    try {
      const items = await fetchV2exMemberFeedTopics(profile.username, profile.avatar, options);
      read = { kind: 'feed', items, nextCursor: read.result.nextCursor };
    } catch {
      // The successful HTML state remains authoritative when this optional request fails.
    }
  }
  const topics = read.kind === 'html' ? read.result.items : read.items;
  const nextCursor = read.kind === 'html' ? read.result.nextCursor : read.nextCursor;
  return copySourceDiagnosticSummary(
    {
      topics: sortTopicsByCreatedAt(topics)
        .slice(0, 30)
        .map((topic) =>
          profile.levelLabel ? { ...topic, authorLevelLabel: topic.authorLevelLabel || profile.levelLabel } : topic
        ),
      hasMoreTopics: Boolean(nextCursor),
      nextTopicsCursor: nextCursor
    },
    read.kind === 'html' ? read.result : read.items
  );
}

export async function getV2exUserReplies(profile: UserDetails, options: V2exOptions = {}): Promise<UserRepliesPage> {
  const result = await fetchV2exMemberReplies(
    profile.username,
    profile.avatar,
    options,
    parsePositiveInteger(options.cursor) || 1
  );
  return copySourceDiagnosticSummary(
    { replies: result.items, hasMoreReplies: Boolean(result.nextCursor), nextRepliesCursor: result.nextCursor },
    result
  );
}
