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
  v2exNodeIdFromHref as nodeIdFromHref,
  v2exPageHrefFromOnclick as pageHrefFromOnclick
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

function v2exMemberActivityDisplayTime(
  element: ReturnType<ReturnType<typeof parseHtml>['querySelectorAll']>[number],
  text: string
) {
  const fadeTime = element
    .querySelectorAll('.fr .fade, .fade, .ago, time')
    .filter((node) => !node.closest('a[href*="/t/"]'))
    .map((node) => elementText(node))
    .find((candidate) => Boolean(candidate) && !/回复了|replied to/i.test(candidate) && !/^[›»·•]+$/.test(candidate));
  if (fadeTime) return fadeTime;
  return text.match(/^\s*(.+?)\s*(?:回复了|replied to)/i)?.[1]?.trim() || '';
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
  for (const control of root.querySelectorAll('.ps_container a[href], input[onclick], button[onclick]')) {
    if (control.closest('.reply_content, .dock_area, .item')) continue;
    const rawHref =
      control.rawTagName.toLowerCase() === 'a'
        ? control.getAttribute('href') || ''
        : pageHrefFromOnclick(control.getAttribute('onclick'));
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

function parseV2exMemberReplies(
  root: ReturnType<typeof parseHtml>,
  username: string,
  avatar: string | undefined,
  page: number
) {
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
      const fallbackCategory = parts.length >= 3 ? parts[parts.length - 2] : undefined;
      const category =
        elementText(categoryLink) ||
        (fallbackCategory && !/回复了|创建的主题|replied to|created by/i.test(fallbackCategory)
          ? fallbackCategory
          : undefined);
      const displayTimeText = v2exMemberActivityDisplayTime(element, text);
      const dateElement = element.querySelector('time[datetime], .ago[title], .fade[title], span[title]');
      const createdAt =
        v2exMemberActivityDate(dateElement?.getAttribute('datetime') || dateElement?.getAttribute('title')) ||
        v2exMemberActivityDate(displayTimeText);
      const topicUrl = safeTopicUrl(topicId, href.split('#')[0]);
      const sibling = element.nextElementSibling;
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
      const identity = JSON.stringify([topicId, page, createdAt, v2exActivityContentFingerprint(contentHtml)]);
      const occurrence = occurrences.get(identity) || 0;
      if (!stableId) occurrences.set(identity, occurrence + 1);
      const excerpt = textExcerpt(contentHtml);
      return {
        source: 'v2ex' as const,
        id: stableId ? `${topicId}:reply:${stableId}` : `${identity}:${occurrence}`,
        topicId,
        topicTitle,
        topicUrl,
        url,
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
    .filter(Boolean) as Topic[];
}

async function fetchV2exMemberTopics(username: string, avatar: string | undefined, options: V2exOptions, page = 1) {
  const pageQuery = page > 1 ? `?p=${encodeURIComponent(String(page))}` : '';

  const html = await fetchText(`${memberUrl(username)}/topics${pageQuery}`, options);
  const root = parseHtml(html);
  const items = parseV2exMemberTopics(root, username, avatar);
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
  const topics = xml ? parseV2exAtomFeed(xml, username, avatar) : [];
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
  const orderedTopics =
    read.kind === 'feed' || topics.every((topic) => Boolean(topic.createdAt)) ? sortTopicsByCreatedAt(topics) : topics;
  return copySourceDiagnosticSummary(
    {
      topics: orderedTopics.map((topic) =>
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
