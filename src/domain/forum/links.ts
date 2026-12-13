import type { ReplyLocationTarget, Source, Topic, TopicLocationTarget, UserReference } from './models';
import { topicLocationForReply } from './topicLocation';
import { sourceCatalog } from './sourceCatalog';
import { YAOHUO_CATEGORIES } from './yaohuoCategories';
import {
  discourseTopicIdIndex,
  forumTopicIdentity,
  isForumHost,
  isNodeSeekHost,
  isYaohuoContentHost,
  yaohuoLinkParameter
} from './topicLinkIdentity.cjs';

const YAOHUO_CATEGORY_NAMES = Object.fromEntries(YAOHUO_CATEGORIES.map(({ id, name }) => [id, name]));
const YAOHUO_BASE_URL = sourceCatalog.yaohuo.baseUrl;

export function yaohuoOriginalFloorUrl(topic: Pick<Topic, 'id' | 'categoryId'>, floor?: number) {
  if (!floor || !Number.isSafeInteger(floor) || floor < 1) return YAOHUO_BASE_URL + '/bbs-' + topic.id + '.html';
  const query = new URLSearchParams({ id: topic.id, tofloor: String(floor) });
  if (topic.categoryId && /^[1-9]\d*$/.test(topic.categoryId)) query.set('classid', topic.categoryId);
  return YAOHUO_BASE_URL + '/bbs/book_re.aspx?' + query;
}

function forumLinkUrl(value: string, baseUrl?: string) {
  try {
    return new URL(value, baseUrl);
  } catch {
    return null;
  }
}

function discourseProfileUsername(pathname: string) {
  return pathname.match(/^\/(?:u|users)\/([^/]+)(?:\/(?:summary|activity(?:\/[^/]+)?))?\/?$/i)?.[1] || '';
}

function internalTopic(source: Source, id: string, title: string, url: string, extra: Partial<Topic> = {}): Topic {
  return {
    source,
    id,
    isSummaryPlaceholder: true,
    title,
    author: '',
    url,
    createdAt: '',
    ...extra
  };
}

type ForumUserLinkCandidate = {
  author?: string;
  authorId?: string;
  authorAvatar?: string;
  authorUrl?: string;
};

export function parseForumTopicLink(href: string, baseUrl?: string): Topic | null {
  return forumTopicFromUrl(forumLinkUrl(href, baseUrl));
}

function forumTopicFromUrl(url: URL | null): Topic | null {
  const identity = url && forumTopicIdentity(url);
  if (!url || !identity) return null;
  const { source, id } = identity;
  if (source === 'nodeseek') {
    return internalTopic(source, id, 'NodeSeek 主题', `${sourceCatalog.nodeseek.baseUrl}/post-${id}-1`);
  }
  if (source === 'yaohuo') {
    const categoryId = yaohuoLinkParameter(url, 'classid') || undefined;
    return internalTopic(source, id, '妖火主题', `${YAOHUO_BASE_URL}/bbs-${id}.html`, {
      categoryId,
      category: categoryId ? YAOHUO_CATEGORY_NAMES[categoryId] : undefined
    });
  }
  const { baseUrl: siteUrl, label } = sourceCatalog[source];
  return internalTopic(source, id, `${label} 主题`, `${siteUrl}/t/${id}`);
}

function positiveLocationPart(value: string | null | undefined) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

export function parseForumTopicDestination(
  href: string,
  baseUrl?: string
): { topic: Topic; location?: TopicLocationTarget } | null {
  const url = forumLinkUrl(href, baseUrl);
  const topic = forumTopicFromUrl(url);
  if (!topic || !url) return null;
  let targetReply: ReplyLocationTarget | undefined;
  if (topic.source === 'nodeseek') {
    const pageHint = positiveLocationPart(url.pathname.match(/^\/post-\d+-(\d+)\/?$/i)?.[1]);
    const floor = positiveLocationPart(url.hash.match(/^#(\d+)$/)?.[1]);
    if (floor) targetReply = { floor, ...(pageHint ? { pageHint } : {}) };
  } else if (topic.source === 'linuxdo') {
    const parts = url.pathname.split('/').filter(Boolean);
    const topicIdIndex = discourseTopicIdIndex(parts);
    const floor = positiveLocationPart(parts[topicIdIndex + 1]);
    if (floor) targetReply = { floor };
  } else if (topic.source === 'yaohuo' && /^\/(?:bbs\/)?book_re\.aspx$/i.test(url.pathname)) {
    const floor = positiveLocationPart(yaohuoLinkParameter(url, 'tofloor'));
    if (floor) targetReply = { floor };
  } else if (topic.source === 'v2ex') {
    const commentId = positiveLocationPart(url.hash.match(/^#r_(\d+)$/i)?.[1]);
    const pageHint = positiveLocationPart(url.searchParams.get('p'));
    if (commentId) targetReply = { commentId, ...(pageHint ? { pageHint } : {}) };
  }
  return { topic, ...(targetReply ? { location: topicLocationForReply(topic.source, targetReply) } : {}) };
}

export function parseInternalTopicOpenLink(value: string) {
  const url = forumLinkUrl(value);
  return url?.protocol === 'exp+wz-android:' && url.hostname === 'open-topic'
    ? parseForumTopicDestination(url.searchParams.get('url') || '')
    : null;
}

function profileFromPath(source: 'linuxdo' | 'v2ex', rawUsername?: string): UserReference | null {
  if (!rawUsername) return null;
  try {
    const username = decodeURIComponent(rawUsername);
    const prefix = source === 'linuxdo' ? 'u' : 'member';
    return {
      source,
      id: username,
      username,
      displayName: username,
      url: `${sourceCatalog[source].baseUrl}/${prefix}/${encodeURIComponent(username)}`
    };
  } catch {
    return null;
  }
}

export function parseForumUserLink(
  href: string,
  baseUrl?: string,
  candidates: ForumUserLinkCandidate[] = []
): UserReference | null {
  const url = forumLinkUrl(href, baseUrl);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return null;
  }
  if (isForumHost(url.hostname, 'linux.do')) return profileFromPath('linuxdo', discourseProfileUsername(url.pathname));
  if (isNodeSeekHost(url.hostname)) {
    const id = url.pathname.match(/^\/space\/(\d+)\/?$/i)?.[1];
    if (id) {
      return { source: 'nodeseek', id, url: `${sourceCatalog.nodeseek.baseUrl}/space/${id}` };
    }
    if (!/^\/member\/?$/i.test(url.pathname)) {
      return null;
    }
    const username = url.searchParams.get('t')?.trim();
    if (!username) {
      return null;
    }
    const candidate = candidates.slice(0, 32).find((item) => item.author === username);
    const candidateId =
      candidate?.authorId?.match(/^\d+$/)?.[0] || candidate?.authorUrl?.match(/(?:^|\/)space\/(\d+)(?:[/?#]|$)/)?.[1];
    return candidateId
      ? {
          source: 'nodeseek',
          id: candidateId,
          username,
          displayName: username,
          avatar: candidate?.authorAvatar,
          url: `${sourceCatalog.nodeseek.baseUrl}/space/${candidateId}`
        }
      : {
          source: 'nodeseek',
          username,
          displayName: username,
          url: `${sourceCatalog.nodeseek.baseUrl}/member?t=${encodeURIComponent(username)}`
        };
  }
  if (isYaohuoContentHost(url.hostname)) {
    const profile = url.pathname.match(/^\/(?:bbs\/)?(?:userinfo\.aspx|userinfo(?:\/([^/]+))?)\/?$/i);
    if (!profile) {
      return null;
    }
    const ids = new Set<string>();
    if (profile[1] !== undefined) {
      if (!/^[1-9]\d*$/.test(profile[1])) {
        return null;
      }
      ids.add(profile[1]);
    }
    for (const [key, rawValue] of url.searchParams.entries()) {
      if (!/^(?:touserid|userid)$/i.test(key)) {
        continue;
      }
      const value = rawValue.trim();
      if (!/^[1-9]\d*$/.test(value)) {
        return null;
      }
      ids.add(value);
    }
    if (ids.size !== 1) {
      return null;
    }
    const [id] = ids;
    return {
      source: 'yaohuo',
      id,
      username: id,
      url: `${YAOHUO_BASE_URL}/bbs/userinfo.aspx?touserid=${encodeURIComponent(id)}`
    };
  }
  if (!isForumHost(url.hostname, 'v2ex.com')) {
    return null;
  }
  const rawUsername = url.pathname.match(/^\/member\/([^/]+)(?:\/(?:topics|replies))?\/?$/i)?.[1];
  return profileFromPath('v2ex', rawUsername);
}
