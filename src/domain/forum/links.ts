import type { ReplyLocationTarget, Topic, TopicDetail, TopicLocationTarget, UserReference } from './models';
import { forumUserUrl, sourceCatalog, sourceForForumHost, type Source } from './sourceCatalog';
import { parseUrl } from './safeUrls';
import { forumTopicRoute, isNodeSeekHost, isYaohuoContentHost } from './topicLinkIdentity.cjs';
import { YAOHUO_CATEGORIES } from './yaohuoCategories';

type Destination = { topic: Topic; location?: TopicLocationTarget };
type Author = Partial<Pick<Topic, 'author' | 'authorId' | 'authorAvatar' | 'authorUrl'>>;
function address(href: unknown, base?: string) {
  const url = parseUrl(href, base);
  return url?.protocol === 'https:' || url?.protocol === 'http:' ? url : null;
}

// 已知站点和帖子时，只允许同一帖的链接携带页码和锚点。
export function forumTopicUrl(source: Source, id: string, raw?: unknown) {
  const base = sourceCatalog[source].baseUrl;
  if (raw) {
    const url = address(raw, base);
    const target = url && forumTopicRoute(url);
    if (url && !url.username && !url.password && target?.source === source && target.id === id) return url.href;
  }
  if (source === 'nodeseek') return base + '/post-' + id + '-1';
  if (source === 'yaohuo') return base + '/bbs-' + id + '.html';
  return base + '/t/' + id;
}

function destination(url: URL): Destination | null {
  const route = forumTopicRoute(url);
  if (!route) return null;
  const { source, id, floor, commentId, pageHint, categoryId } = route;
  const site = sourceCatalog[source];
  const topic: Topic = {
    source,
    id,
    isSummaryPlaceholder: true,
    title: source === 'yaohuo' ? '妖火主题' : site.label + ' 主题',
    author: '',
    url: forumTopicUrl(source, id),
    createdAt: ''
  };
  if (source === 'yaohuo') {
    topic.categoryId = categoryId;
    topic.category = YAOHUO_CATEGORIES.find((board) => board.id === categoryId)?.name;
  }
  if (source === 'linuxdo' && floor === 1) return { topic, location: { kind: 'opening' } };
  if (!floor && !commentId) return { topic };
  const target: ReplyLocationTarget = commentId ? { commentId } : { floor };
  if (pageHint) target.pageHint = pageHint;
  return { topic, location: { kind: 'reply', target } };
}
export function parseForumTopicDestination(href: string, baseUrl?: string) {
  const url = address(href, baseUrl);
  return url && destination(url);
}
export function parseForumTopicLink(href: string, baseUrl?: string) {
  return parseForumTopicDestination(href, baseUrl)?.topic ?? null;
}
export function parseTopicOpenLink(value: string) {
  const url = parseUrl(value);
  if (!url) return null;
  if (url.protocol === 'exp+wz-android:' && url.hostname === 'open-topic') {
    const target = url.searchParams.get('url');
    return target ? parseForumTopicDestination(target) : null;
  }
  return destination(url);
}

function space(url: URL) {
  return isNodeSeekHost(url.hostname) ? /^\/space\/(\d+)\/?$/i.exec(url.pathname)?.[1] : undefined;
}
function nodeSeekUser(url: URL, candidates: Author[]): UserReference | null {
  const source = 'nodeseek';
  const base = sourceCatalog[source].baseUrl;
  const uid = space(url);
  if (uid) return { source, id: uid, url: forumUserUrl(source, uid) };
  const name = url.searchParams.get('t')?.trim();
  if (!name || !/^\/member\/?$/i.test(url.pathname)) return null;
  const user = { source, username: name, displayName: name } as const;
  const matches = new Map<string, string | undefined>();
  for (const author of candidates) {
    if (author.author !== name) continue;
    const linked = author.authorUrl && address(author.authorUrl, base);
    for (const id of [author.authorId, linked && space(linked)]) {
      if (id && /^\d+$/.test(id)) matches.set(id, author.authorAvatar ?? matches.get(id));
    }
  }
  if (matches.size === 1) {
    const [[id, avatar]] = matches;
    return { ...user, id, avatar, url: forumUserUrl(source, id) };
  }
  return { ...user, url: base + '/member?t=' + encodeURIComponent(name) };
}

export function yaohuoUserId(url: URL) {
  const path = /^\/(?:bbs\/)?userinfo(?:\.aspx)?(?:\/([1-9]\d*))?\/?$/i.exec(url.pathname);
  if (!path || !isYaohuoContentHost(url.hostname)) return;
  const ids = new Set<string>();
  if (path[1]) ids.add(path[1]);
  url.searchParams.forEach((value, key) => {
    if (/^(?:to)?userid$/i.test(key)) ids.add(value);
  });
  const [id] = ids;
  return ids.size === 1 && /^[1-9]\d*$/.test(id) ? id : undefined;
}

function yaohuoUser(url: URL): UserReference | null {
  const id = yaohuoUserId(url);
  if (!id) return null;
  return {
    source: 'yaohuo',
    id,
    username: id,
    url: forumUserUrl('yaohuo', id)
  };
}

function profile(url: URL, candidates: Author[]): UserReference | null {
  const source = sourceForForumHost(url.hostname);
  if (!source) return null;
  if (source === 'nodeseek') return nodeSeekUser(url, candidates);
  if (source === 'yaohuo') return yaohuoUser(url);
  const match =
    source === 'linuxdo'
      ? /^\/(?:u|users)\/([^/]+)(?:\/(?:summary|activity(?:\/[^/]+)?))?\/?$/i.exec(url.pathname)
      : /^\/member\/([^/]+)(?:\/(?:topics|replies))?\/?$/i.exec(url.pathname);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1]);
    return {
      source,
      id,
      username: id,
      displayName: id,
      url: forumUserUrl(source, id)
    };
  } catch {
    return null;
  }
}
export function parseForumUserLink(href: string, baseUrl?: string, candidates: Author[] = []) {
  const url = address(href, baseUrl);
  return url && profile(url, candidates);
}

export function resolveTopicBodyLink(
  href: string,
  topic: Topic | null,
  detail: TopicDetail | null,
  explicitTarget?: ReplyLocationTarget
) {
  const url = address(href, topic?.url ?? detail?.url);
  if (!url) return null;
  const target = destination(url);
  if (target) {
    if (explicitTarget && topic?.source === 'v2ex' && target.topic.source === 'v2ex' && target.topic.id === topic.id)
      target.location = { kind: 'reply', target: explicitTarget };
    return { kind: 'topic', topic: target.topic, location: target.location } as const;
  }
  const authors: Author[] = [];
  if (isNodeSeekHost(url.hostname)) {
    if (topic?.source === 'nodeseek') authors.push(topic);
    if (detail?.source === 'nodeseek') authors.push(detail, ...detail.replies);
  }
  const user = profile(url, authors);
  return user ? ({ kind: 'user', user } as const) : null;
}
