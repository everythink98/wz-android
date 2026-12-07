import type { Topic, UserDetails, UserTopicsPage, UserRepliesPage } from '@/domain/forum/models';
import { sortTopicsByCreatedAt } from '@/domain/forum/html';
import type { Fetcher } from '@/platform/network/request';
import {
  copySourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import { parseYaohuoUserProfileDocument, parseYaohuoUserRepliesDocument } from './userParser';
import { parseYaohuoListDocument } from './feedParser';
import { fetchYaohuoDocument } from './reader';
import {
  YAOHUO_BASE_URL,
  isYaohuoUserReplyListUrl,
  isYaohuoUserTopicListUrl,
  queryValue,
  requireYaohuoRequestUrl,
  yaohuoUserActivityPage,
  yaohuoUserProfileActivityUrl,
  yaohuoUserReplyNextPageUrlFromRoot,
  yaohuoUserTopicNextPageUrlFromRoot
} from './protocol';

type UserReadOptions = { fetcher?: Fetcher; signal?: AbortSignal; timeoutMs?: number; cursor?: string | null };
type YaohuoActivity = {
  topicsUrl: string;
  repliesUrl: string;
  inlineTopics?: UserTopicsPage;
  emptyReplies: boolean;
};
type YaohuoUserDetails = UserDetails & { yaohuoActivity?: YaohuoActivity };
type YaohuoUserTopicScan =
  | { kind: 'discovering' }
  | { kind: 'reading'; url: string; read: number }
  | { kind: 'ready' | 'cycle'; nextUrl: string };

async function readHtml(url: string, options: UserReadOptions, matchesActivity?: (url: URL) => boolean) {
  const requireActivity = (value: string) => {
    if (matchesActivity && !matchesActivity(new URL(value))) throw new Error('妖火活动页与当前用户不匹配');
  };
  const safeUrl = requireYaohuoRequestUrl(url);
  requireActivity(safeUrl);
  const { page, root } = await fetchYaohuoDocument(safeUrl, options.fetcher, options);
  requireActivity(page.url);
  return { ...page, root };
}

function profileUrl(id: string) {
  return `${YAOHUO_BASE_URL}/bbs/userinfo.aspx?touserid=${encodeURIComponent(id)}&siteid=1000`;
}

export async function getYaohuoUserDetails(id: string, username: string | undefined, options: UserReadOptions) {
  const page = await readHtml(profileUrl(id), options);
  const profileLocation = new URL(page.url);
  if (profileLocation.pathname.toLowerCase() !== '/bbs/userinfo.aspx' || queryValue(profileLocation, 'touserid') !== id)
    throw new Error('妖火资料页与请求的用户不匹配');
  const parsed = parseYaohuoUserProfileDocument(page.root, { id, username });
  const { topics, ...details } = parsed;
  const topicsUrl = yaohuoUserProfileActivityUrl(page.root, id, 'topics', page.url);
  const yaohuoActivity: YaohuoActivity = {
    topicsUrl,
    repliesUrl: yaohuoUserProfileActivityUrl(page.root, id, 'replies', page.url),
    emptyReplies: parsed.replyCount === 0
  };
  if (!topicsUrl && (topics.length || parsed.topicCount === 0))
    yaohuoActivity.inlineTopics = copySourceDiagnosticSummary(
      { topics, hasMoreTopics: false, nextTopicsCursor: null },
      parsed
    );
  return copySourceDiagnosticSummary({ ...details, yaohuoActivity }, parsed);
}

async function activityFromProfile(profile: YaohuoUserDetails, options: UserReadOptions) {
  return profile.yaohuoActivity ?? (await getYaohuoUserDetails(profile.id, profile.username, options)).yaohuoActivity;
}

export async function getYaohuoUserTopics(
  profile: YaohuoUserDetails,
  options: UserReadOptions
): Promise<UserTopicsPage> {
  const matchesActivity = (url: URL) => isYaohuoUserTopicListUrl(url, profile.id);
  const topics: Topic[] = [];
  const seen = new Set<string>();
  const visited = new Set<string>();
  const evidence: unknown[] = [];
  let scan: YaohuoUserTopicScan = options.cursor
    ? { kind: 'reading', url: options.cursor, read: 0 }
    : { kind: 'discovering' };
  if (scan.kind === 'discovering') {
    const activity = await activityFromProfile(profile, options);
    if (activity.inlineTopics) return activity.inlineTopics;
    if (!activity.topicsUrl) throw new Error('妖火资料页未提供可确认的主题入口');
    scan = { kind: 'reading', url: activity.topicsUrl, read: 0 };
  }
  while (scan.kind === 'reading') {
    if (visited.has(scan.url)) {
      scan = { kind: 'cycle', nextUrl: scan.url };
      break;
    }
    visited.add(scan.url);
    const page = await readHtml(scan.url, options, matchesActivity);
    const pageNumber = yaohuoUserActivityPage(new URL(page.url))?.page ?? 1;
    if (pageNumber !== (yaohuoUserActivityPage(new URL(scan.url))?.page ?? 1)) {
      scan = { kind: 'cycle', nextUrl: page.url };
      break;
    }
    const result = parseYaohuoListDocument(page.root, page.html, {
      limit: 30,
      page: pageNumber,
      allowEmpty: true,
      url: page.url
    });
    evidence.push(result);
    for (const topic of result.items) {
      if (seen.has(topic.id)) continue;
      seen.add(topic.id);
      topics.push(topic.author ? topic : { ...topic, author: profile.displayName || profile.username });
    }
    const nextUrl = yaohuoUserTopicNextPageUrlFromRoot(page.root, page.url, profile.id, result.items.length, 15);
    const read: number = scan.read + 1;
    scan =
      nextUrl && topics.length < 30 && read < (options.cursor ? 1 : 10)
        ? { kind: 'reading', url: nextUrl, read }
        : { kind: 'ready', nextUrl };
  }
  return mergeSourceDiagnosticSummaries(
    {
      topics: sortTopicsByCreatedAt(topics),
      hasMoreTopics: scan.kind === 'ready' && Boolean(scan.nextUrl),
      nextTopicsCursor: scan.kind === 'ready' ? scan.nextUrl || null : null
    },
    'html-user',
    evidence,
    { hasRepeatedCursor: scan.kind === 'cycle' }
  );
}

export async function getYaohuoUserReplies(
  profile: YaohuoUserDetails,
  options: UserReadOptions
): Promise<UserRepliesPage> {
  const matchesActivity = (url: URL) => isYaohuoUserReplyListUrl(url, profile.id);
  let url = options.cursor || '';
  if (!url) {
    const activity = await activityFromProfile(profile, options);
    url = activity.repliesUrl;
    if (!url) {
      if (!activity.emptyReplies) throw new Error('妖火资料页未提供可确认的回复入口');
      return { replies: [], hasMoreReplies: false, nextRepliesCursor: null };
    }
  }
  const page = await readHtml(url, options, matchesActivity);
  if ((yaohuoUserActivityPage(new URL(url))?.page ?? 1) !== (yaohuoUserActivityPage(new URL(page.url))?.page ?? 1)) {
    return mergeSourceDiagnosticSummaries(
      { replies: [], hasMoreReplies: false, nextRepliesCursor: null },
      'html-user',
      [],
      { hasRepeatedCursor: true }
    );
  }
  const replies = parseYaohuoUserRepliesDocument(page.root, {
    id: profile.id,
    username: profile.displayName || profile.username
  });
  const nextUrl = yaohuoUserReplyNextPageUrlFromRoot(page.root, page.url, profile.id, replies.length);
  return copySourceDiagnosticSummary(
    { replies, hasMoreReplies: Boolean(nextUrl), nextRepliesCursor: nextUrl || null },
    replies
  );
}
