import { positiveNumber } from '@/domain/forum/numericValues';
import { LINUX_DO_FEED_PAGE_SIZE, LINUX_DO_NEW_TOPIC_LIMIT } from '@/domain/forum/feedOptions';
import { discourseTopicPath } from '@/domain/forum/topicLinkIdentity.cjs';
import {
  withBrowserFetchIntent,
  withDefaultBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';
import {
  fetchWithTimeout,
  REQUEST_CANCELED_MESSAGE,
  RequestCanceledError,
  withAbortableTimeout,
  type RequestOptions
} from '@/platform/network/request';
import type {
  AccessRequirement,
  CategoriesResponse,
  DiscourseFeedFilter,
  FeedResponse,
  Reply,
  RepliesResponse,
  ReplyOrder,
  ReplyWindowPosition,
  Topic,
  TopicDetail
} from '@/domain/forum/models';
import {
  hasRenderableHtmlContent,
  isRecord,
  parsePositiveInteger,
  recordText,
  sortTopicsByCreatedAt,
  textContentFromHtml
} from '@/domain/forum/html';
import {
  stripLinuxDoTopicReading,
  mergeTopicsWithLinuxDoMetadata,
  applyFeedTopicUpdate,
  recordLinuxDoFeedReading,
  readingEvidenceForTopic,
  setLinuxDoResponseReadingEvidence,
  mergeSameResponseDuplicateLinuxDoTopic
} from './feedReadingEvidence';
import { discoursePostPolicy } from '@/sources/discourse/policy';
import {
  accessRequirementFromObject,
  accessRequirementFromText,
  shouldUpdateAccessRequirement
} from '@/domain/forum/accessRequirements';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { parseHttpDate } from '@/platform/network/httpDate';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import {
  LINUXDO_BASE_URL as BASE_URL,
  LINUXDO_UNCATEGORIZED_CATEGORY_NAME as UNCATEGORIZED_CATEGORY_NAME,
  linuxDoAvatarUrl as avatarUrl,
  linuxDoFeedParams,
  linuxDoFeedPath,
  linuxDoRequestError,
  linuxDoUserUrl as userUrl,
  preferredLinuxDoAccessRequirement
} from './protocol';
import { discourseEmojiUrlMapFromData } from '@/sources/discourse/reactions';
import { type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import {
  assertDiscourseTopicIdentity,
  belongsToDiscourseTopic,
  discourseCategories,
  discourseOriginalPoster,
  discourseDisplayName,
  discoursePolls,
  discoursePostFields,
  discoursePostId,
  discoursePostStream,
  discourseRepliesInStreamOrder,
  discourseReplyStream,
  discourseReplyWindow,
  discourseStreamReplyWindow,
  discourseTopicFields,
  discourseUsersById,
  discourseReplyCoverage
} from '@/sources/discourse/model';
import { prepareLinuxDoContent } from './parser';
import { linuxDoBoostFields } from './boosts';
import { orientReplyWindow } from '@/sources/replyWindows';
import { discourseReadingFromJson } from '@/domain/forum/discourseReading';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { AGGREGATE_SOURCE_BUDGET_MS } from '@/sources/readAggregation';

export const LIST_PAGE_SIZE = LINUX_DO_FEED_PAGE_SIZE;
const LATEST_PINS_TIMEOUT_MS = 1_500;
const LINUXDO_FEED_CURSOR_SEEN_LIMIT = 200;
const LINUXDO_FEED_HISTORY_LIMIT = 64;
const LINUXDO_FEED_MAX_STALLED_PAGES = 2;
const LINUXDO_FEED_MAX_OVERLAP_PAGES = 6;

function linuxDoResponseReadingScope(access?: LinuxDoReadAuth): string | null {
  if (access?.authenticated !== true) return null;
  return (
    access.readingScope?.trim() || access.identityKey?.trim() || access.categoryCacheScope?.trim() || 'authenticated'
  );
}

type LinuxDoEmojiCache = { kind: 'empty' } | { kind: 'ready'; urls: DiscourseEmojiUrlMap };
let emojiUrlCache: LinuxDoEmojiCache = { kind: 'empty' };
type LinuxDoCategoryMap = Map<
  string,
  {
    name: string;
    slug?: string;
    parentId?: string;
    minPostLength?: number;
    accessRequirement?: Topic['accessRequirement'];
  }
>;
type LinuxDoCategoryCache =
  | { scope: null }
  | {
      scope: string;
      state:
        | { kind: 'empty' }
        | { kind: 'pending'; request: Promise<Record<string, unknown>>; readerSignal?: AbortSignal }
        | { kind: 'ready'; data: Record<string, unknown>; map: LinuxDoCategoryMap };
    };
let categoryCache: LinuxDoCategoryCache = { scope: null };

type LinuxDoFeedCursorBinding = {
  source: 'linuxdo';
  identity: string;
  session: string;
  filter: string;
};

type LinuxDoFeedCursorPosition = {
  page: number;
  offset: number;
  firstId?: string;
};

type LinuxDoFeedCursorState = {
  seenIds: Set<string>;
  pinIds: Set<string>;
  pinnedIds: Set<string>;
  accessById: Map<string, AccessRequirement>;
  pageHistory: Set<string>;
  positionHistory: Set<string>;
};

type LinuxDoFeedCursor = LinuxDoFeedCursorPosition &
  LinuxDoFeedCursorState & {
    origin: 'legacy' | 'restart' | 'cursor';
  };

type LinuxDoFeedScan =
  | {
      kind: 'reading';
      page: number;
      categories: LinuxDoCategoryMap;
      overlapPages: number;
      invalidPages: number;
    }
  | {
      kind: 'ready';
      manualContinuation?: true;
      nextPosition?: LinuxDoFeedCursorPosition;
    };

export type LinuxDoReadAuth = {
  authenticated?: boolean;
  categoryCacheScope?: string;
  identityKey?: string;
  sessionEpoch?: number;
  readingScope?: string;
  userAgent?: string;
  onAccountFailure?: (reason: 'http-401' | 'account-recheck-required') => void;
};

export interface LinuxDoOptions extends RequestOptions {
  browserFetchIntent?: BrowserFetchIntent;
  cursor?: string | null;
  linuxDoAccess?: LinuxDoReadAuth;
  trackVisit?: boolean;
  trackView?: boolean;
  expectPrivateMessage?: boolean;
}

function assertPrivateTopic(data: Record<string, unknown>, id: string, options: LinuxDoOptions) {
  if (options.linuxDoAccess?.authenticated !== true || String(data.id) !== id)
    throw new Error('无法确认私信会话身份，请刷新后重试');
  if (data.archetype === 'regular')
    throw Object.assign(new Error('该私信已转为公开主题，草稿会保留。'), {
      reason: 'private-topic-now-public',
      topicId: id
    });
  if (data.archetype !== 'private_message') throw new Error('原站未确认此主题仍为私信，请刷新后重试');
}

function linuxDoReplyPermission(data: Record<string, unknown>, options: LinuxDoOptions) {
  if (options.linuxDoAccess?.authenticated !== true || !isRecord(data.details)) return undefined;
  return data.details.can_create_post === true;
}

async function readLinuxDoActionTopic(id: string, options: LinuxDoOptions, floor?: number) {
  if (!/^[1-9]\d*$/.test(id) || options.linuxDoAccess?.authenticated !== true)
    throw new Error('无法确认 linux.do 主题目标');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/t/${id}${floor === undefined ? '' : `/${floor}`}.json`,
    undefined,
    withDefaultBrowserFetchIntent(options, 'topic', 'foreground'),
    { requireObject: true }
  );
  if (String(data.id) !== id) throw new Error('linux.do 返回了其他主题');
  if (options.expectPrivateMessage) assertPrivateTopic(data, id, options);
  else if (data.archetype !== 'regular') throw new Error('原站未确认此主题为公开主题，请刷新后重试');
  return data;
}

export async function readLinuxDoReplyTarget(id: string, options: LinuxDoOptions, requirePermission = true) {
  const data = await readLinuxDoActionTopic(id, options);
  const permission = linuxDoReplyPermission(data, options);
  if (requirePermission && permission !== true)
    throw new Error(permission === false ? '当前账号没有此主题的回复权限' : '原站尚未确认此主题的回复权限');
  return data;
}

export async function readLinuxDoReplyEditTarget(
  id: string,
  { commentId, floor }: { commentId: number; floor?: number },
  options: LinuxDoOptions
) {
  if (
    !Number.isSafeInteger(commentId) ||
    commentId <= 0 ||
    (floor !== undefined && (!Number.isSafeInteger(floor) || floor <= 1))
  )
    throw new Error('无法确认 linux.do 编辑目标');
  const readOptions = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const data = await readLinuxDoActionTopic(id, readOptions, floor);
  const posts =
    floor === undefined ? await fetchPosts(id, [commentId], readOptions) : discoursePostStream(data).embeddedPosts;
  const matches = posts.filter((post): post is Record<string, unknown> => isRecord(post) && post.id === commentId);
  const post = matches[0];
  if (
    matches.length !== 1 ||
    !post ||
    (post.topic_id !== undefined && String(post.topic_id) !== id) ||
    typeof post.post_number !== 'number' ||
    !Number.isSafeInteger(post.post_number) ||
    post.post_number <= 1 ||
    (floor !== undefined && post.post_number !== floor) ||
    post.can_edit !== true
  )
    throw new Error('原站未确认回复身份或编辑权限，草稿会保留。');
}

export function categoryMapFromData(data: unknown, cached?: LinuxDoCategoryMap, supplied?: LinuxDoCategoryMap) {
  const map: LinuxDoCategoryMap = new Map(cached);
  if (supplied) for (const [id, entry] of supplied) map.set(id, entry);
  if (!isRecord(data)) {
    return map;
  }
  const lists = [
    data.categories,
    isRecord(data.category_list) ? data.category_list.categories : undefined,
    isRecord(data.topic_list) ? data.topic_list.categories : undefined
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const category of list) {
      if (!isRecord(category) || !category.id || !category.name) {
        continue;
      }
      const customFields = isRecord(category.custom_fields) ? category.custom_fields : undefined;
      const minPostLength = positiveNumber(customFields?.warden_min_post_length);
      map.set(String(category.id), {
        name: String(category.name),
        ...(typeof category.slug === 'string' ? { slug: category.slug } : {}),
        ...(category.parent_category_id ? { parentId: String(category.parent_category_id) } : {}),
        ...(minPostLength ? { minPostLength } : {}),
        accessRequirement: accessRequirementFromObject(category)
      });
    }
  }
  return map;
}

function topicsNeedCategoryMap(topics: unknown[], categoryMap: LinuxDoCategoryMap) {
  return topics.some((topic) => isRecord(topic) && topic.category_id && !categoryMap.has(String(topic.category_id)));
}

function activateCategoryCacheScope(options: LinuxDoOptions) {
  const scope = options.linuxDoAccess?.categoryCacheScope?.trim() || null;
  if (scope !== categoryCache.scope) {
    categoryCache = scope === null ? { scope } : { scope, state: { kind: 'empty' } };
  }
  return categoryCache;
}

function fetchCategoryData(options: LinuxDoOptions): Promise<Record<string, unknown>> {
  const readCatalog = async (readOptions: LinuxDoOptions) => {
    const data = await fetchLinuxDoJson<Record<string, unknown>>('/site.json', undefined, readOptions, {
      requireObject: true
    });
    if (
      !Array.isArray(data.categories) &&
      !(isRecord(data.category_list) && Array.isArray(data.category_list.categories))
    ) {
      throw Object.assign(new Error('linux.do 分类返回内容无法解析，请重试'), { reason: 'parse_empty' });
    }
    return data;
  };
  const owner = activateCategoryCacheScope(options);
  if (owner.scope === null) {
    return readCatalog(options);
  }
  if (owner.state.kind === 'ready') return Promise.resolve(owner.state.data);
  if (owner.state.kind === 'pending') {
    const { request, readerSignal } = owner.state;
    return request.catch((error: unknown) => {
      // A queued transport still checks its initiating reader before it sends.
      if (
        error instanceof RequestCanceledError &&
        readerSignal?.aborted &&
        !options.signal?.aborted &&
        categoryCache === owner
      ) {
        return fetchCategoryData(options);
      }
      throw error;
    });
  }
  const request = withAbortableTimeout(
    (signal) => readCatalog({ ...options, signal }),
    // The shared catalog owns its deadline; canceling one reader must not cancel the others.
    { timeoutMs: AGGREGATE_SOURCE_BUDGET_MS }
  )
    .then((data) => {
      if (categoryCache === owner && owner.state.kind === 'pending' && owner.state.request === request) {
        owner.state = data ? { kind: 'ready', data, map: categoryMapFromData(data) } : { kind: 'empty' };
      }
      return data;
    })
    .finally(() => {
      if (categoryCache === owner && owner.state.kind === 'pending' && owner.state.request === request) {
        owner.state = { kind: 'empty' };
      }
    });
  owner.state = { kind: 'pending', request, readerSignal: options.signal };
  return request;
}

function waitForCategoryData(options: LinuxDoOptions) {
  const request = fetchCategoryData(options);
  return options.signal ? withAbortableTimeout(request, { signal: options.signal }) : request;
}

export async function categoryMapForTopics(
  data: unknown,
  topics: unknown[],
  options: LinuxDoOptions,
  knownCategories?: LinuxDoCategoryMap
) {
  if (options.signal?.aborted) throw new RequestCanceledError();
  const cache = activateCategoryCacheScope(options);
  const cached = cache.scope !== null && cache.state.kind === 'ready' ? cache.state.map : undefined;
  let nextCategoryMap = categoryMapFromData(data, cached, knownCategories);
  if (!topicsNeedCategoryMap(topics, nextCategoryMap)) {
    return nextCategoryMap;
  }
  try {
    const siteData = await waitForCategoryData(options);
    nextCategoryMap = categoryMapFromData(siteData, nextCategoryMap);
  } catch (error) {
    if (options.signal?.aborted) throw new RequestCanceledError();
    if (error instanceof LinuxDoCloudflareError || error instanceof RequestCanceledError) {
      throw error;
    }
    // A category request can outlive its first reader and serve another reader.
    const reason = sourceErrorFromUnknown('linuxdo', error).reason;
    if (reason === 'http-401' || reason === 'account-recheck-required') {
      options.linuxDoAccess?.onAccountFailure?.(reason);
    }
  }
  if (options.signal?.aborted) throw new RequestCanceledError();
  return nextCategoryMap;
}

export function cachedLinuxDoCategoryMinPostLength(categoryId?: string, categoryCacheScope?: string) {
  if (!categoryId || !/^\d+$/.test(categoryId)) return undefined;
  if (categoryCache.scope === null || categoryCache.state.kind !== 'ready') return undefined;
  if (categoryCacheScope && categoryCache.scope !== categoryCacheScope.trim()) return undefined;
  return categoryCache.state.map.get(categoryId)?.minPostLength;
}

export function linuxDoLevelLabel(raw?: Record<string, unknown>) {
  const value = raw?.trust_level ?? raw?.trustLevel;
  const level =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isInteger(level) && level >= 0 && level <= 4 ? `Lv${level}` : undefined;
}

export function normalizeTopic(
  raw: unknown,
  categoryMap = new Map<string, { name: string; accessRequirement?: Topic['accessRequirement'] }>(),
  authorData?: Record<string, unknown>
): Topic | null {
  if (!isRecord(raw)) {
    return null;
  }
  const fields = discourseTopicFields(raw);
  if (!fields) {
    return null;
  }
  const category = fields.categoryId ? categoryMap.get(fields.categoryId) : undefined;
  const accessRequirement = preferredLinuxDoAccessRequirement(
    accessRequirementFromObject(raw),
    category?.accessRequirement
  );
  const createdBy = isRecord(raw.details) && isRecord(raw.details.created_by) ? raw.details.created_by : undefined;
  const creatorUsername = createdBy ? recordText(createdBy, 'username') : '';
  const username = (authorData && recordText(authorData, 'username')) || creatorUsername;
  const authorName =
    discourseDisplayName(authorData) ||
    (createdBy && username.toLowerCase() === creatorUsername.toLowerCase() && discourseDisplayName(createdBy)) ||
    username;
  const authorAvatar = avatarUrl(authorData?.avatar_template || createdBy?.avatar_template);
  const authorLevelLabel = linuxDoLevelLabel(authorData) || linuxDoLevelLabel(createdBy);
  const reading = discourseReadingFromJson(raw);
  return {
    ...fields,
    source: 'linuxdo',
    ...(raw.archetype === 'private_message' ? { isPrivateMessage: true } : {}),
    ...(raw.archetype === 'regular' ? { isPrivateMessage: false } : {}),
    ...(reading ? { reading } : {}),
    author: authorName,
    authorId: username || undefined,
    authorAvatar,
    authorUrl: username ? userUrl(username) : undefined,
    category: category?.name || UNCATEGORIZED_CATEGORY_NAME,
    url: BASE_URL + discourseTopicPath(fields.id, raw.slug),
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    ...(accessRequirement ? { accessRequirement } : {})
  };
}

export function linuxDoErrorText(data: unknown, fallback = '') {
  if (!isRecord(data)) {
    return fallback;
  }
  if (typeof data.error === 'string') {
    return data.error;
  }
  if (typeof data.message === 'string') {
    return data.message;
  }
  if (Array.isArray(data.errors)) {
    return data.errors
      .map((item) => String(item || '').trim())
      .filter(Boolean)
      .join(' ');
  }
  return fallback;
}

function linuxDoAccessRequirementFromError(error: unknown): Topic['accessRequirement'] | undefined {
  return error && typeof error === 'object'
    ? (error as { accessRequirement?: Topic['accessRequirement'] }).accessRequirement
    : undefined;
}

export async function getLinuxDoEmojiUrls(options: LinuxDoOptions = {}) {
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  if (emojiUrlCache.kind === 'ready') {
    return emojiUrlCache.urls;
  }
  const data = await fetchLinuxDoJson<Record<string, unknown>>('/emojis.json', undefined, options, {
    requireObject: true
  });
  const urls = discourseEmojiUrlMapFromData(data, BASE_URL);
  emojiUrlCache = { kind: 'ready', urls };
  return urls;
}

function boostCount(value: unknown) {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.length : undefined;
  }
  return positiveNumber(value);
}

function boostCountFromPost(value: Record<string, unknown>) {
  return boostCount(value.boosts) ?? boostCount(value.boost_count);
}

function normalizePost(raw: unknown, topicId?: string): Reply | null {
  if (!isRecord(raw) || !belongsToDiscourseTopic(raw, topicId)) {
    return null;
  }
  const polls = discoursePolls(raw);
  const preparedDeletedReply =
    raw.user_deleted === true && !raw.deleted_at
      ? prepareLinuxDoContent(raw.cooked, polls, { checkRenderability: true, role: 'reply', topicId })
      : undefined;
  const fields = discoursePostFields(raw, {
    allowUserDeletedPlaceholder: preparedDeletedReply?.hasRenderableContent
  });
  if (!fields) return null;
  const { cookedHtml, ...replyFields } = fields;
  const prepared = preparedDeletedReply || prepareLinuxDoContent(cookedHtml, polls, { role: 'reply', topicId });
  const rawBoostCount = boostCountFromPost(raw);
  const boostFields = linuxDoBoostFields(raw);
  const needsApproval = raw.needs_category_expert_approval === true;
  const authorLevelLabel = linuxDoLevelLabel(raw);
  return {
    ...replyFields,
    policy: discoursePostPolicy(raw),
    ...(typeof raw.read === 'boolean' ? { serverRead: raw.read } : {}),
    authorAvatar: avatarUrl(raw.avatar_template),
    authorUrl: fields.authorId ? userUrl(fields.authorId) : undefined,
    contentHtml: prepared.preparedContent.contentHtml,
    preparedContent: prepared.preparedContent,
    ...(prepared.quotedPosts.length ? { quotedPosts: prepared.quotedPosts } : {}),
    ...(rawBoostCount || needsApproval || Object.keys(boostFields).length
      ? {
          siteExtension: {
            ...boostFields,
            ...(rawBoostCount ? { boostCount: rawBoostCount } : {}),
            ...(needsApproval ? { needsApproval: true } : {})
          }
        }
      : {}),
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    ...(polls ? { polls } : {})
  };
}

export function linuxDoEditedReplyFromAction(result: unknown, topicId: string, commentId: number): Reply | null {
  if (!isRecord(result) || !isRecord(result.post)) return null;
  const post = result.post;
  if (
    post.id !== commentId ||
    String(post.topic_id) !== topicId ||
    typeof post.post_number !== 'number' ||
    !Number.isSafeInteger(post.post_number) ||
    post.post_number <= 1 ||
    typeof post.cooked !== 'string' ||
    !post.cooked.trim()
  )
    return null;
  try {
    return normalizePost(post, topicId);
  } catch {
    // A body that cannot be rendered does not undo the confirmed write.
    return null;
  }
}

async function linuxDoHeaders(
  access: LinuxDoOptions['linuxDoAccess'],
  referer = `${BASE_URL}/latest`,
  csrfToken?: string,
  signal?: AbortSignal
) {
  const loggedIn = access?.authenticated === true;
  return {
    Accept: 'application/json, text/javascript, */*; q=0.01',
    Referer: referer,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'User-Agent': await resolveWebViewUserAgent(access?.userAgent, signal),
    ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    'X-Requested-With': 'XMLHttpRequest',
    ...(loggedIn ? { 'Discourse-Logged-In': 'true' } : {})
  };
}

async function fetchLinuxDoJsonResponse<T>(
  path: string,
  params: Record<string, string | number | (string | number)[]> | undefined,
  options: LinuxDoOptions = {},
  requestOptions: { referer?: string; csrfToken?: string; requireObject?: boolean } = {}
) {
  const url = new URL(path, BASE_URL);
  for (const [key, value] of Object.entries(params || {})) {
    if (Array.isArray(value)) {
      value.forEach((item) => url.searchParams.append(key, String(item)));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  const { response, text } = await fetchWithTimeout(
    url.toString(),
    withBrowserFetchIntent(
      {
        headers: {
          ...(await linuxDoHeaders(
            options.linuxDoAccess,
            requestOptions.referer,
            requestOptions.csrfToken,
            options.signal
          )),
          ...(options.trackView && /^\/t\/\d+(?:\/\d+)?\.json$/.test(url.pathname)
            ? { 'Discourse-Track-View': '1', 'Discourse-Track-View-Topic-Id': url.pathname.match(/^\/t\/(\d+)/)![1] }
            : {})
        }
      },
      options.browserFetchIntent || { owner: 'feed', priority: 'foreground' }
    ),
    options,
    async (response) => ({ response, text: await response.text() })
  );
  const result = await proveForumReadResponse(response, () => {
    if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText: text })) {
      throw new LinuxDoCloudflareError(response);
    }
    let data: unknown = requestOptions.requireObject ? undefined : {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        const bodyMessage = textContentFromHtml(text);
        const accessRequirement = accessRequirementFromText(bodyMessage);
        if (!response.ok || accessRequirement) {
          const message = accessRequirement ? bodyMessage : `HTTP ${response.status}`;
          throw linuxDoRequestError(message, response.status);
        }
        throw new Error('linux.do 返回内容格式不正确');
      }
    }
    if (!response.ok) {
      const message = linuxDoErrorText(data, `HTTP ${response.status}`);
      throw linuxDoRequestError(message, response.status, data);
    }
    if (requestOptions.requireObject && !isRecord(data)) throw new Error('linux.do 返回内容格式不正确');
    return data as T;
  });
  return { data: result, response };
}

export async function fetchLinuxDoJson<T>(...args: Parameters<typeof fetchLinuxDoJsonResponse<T>>) {
  return (await fetchLinuxDoJsonResponse<T>(...args)).data;
}

export async function fetchLinuxDoJsonWithMeta<T>(...args: Parameters<typeof fetchLinuxDoJsonResponse<T>>) {
  const { data, response } = await fetchLinuxDoJsonResponse<T>(...args);
  return { data, responseDateMs: parseHttpDate(response.headers.get('date')) };
}

function linuxDoFeedRows(data: Record<string, unknown> | undefined) {
  return isRecord(data?.topic_list) && Array.isArray(data.topic_list.topics) ? data.topic_list.topics : [];
}

function isLinuxDoFeedPin(raw: Record<string, unknown>, category?: string, sitePins = false) {
  if (raw.unpinned === true ? !sitePins : raw.pinned !== true) return false;
  if (!category) return raw.pinned_globally === true;
  return !/^\d+$/.test(category) || String(raw.category_id) === String(Number(category));
}

function normalizeLinuxDoFeedRows(
  rows: unknown[],
  data: Record<string, unknown> | undefined,
  categoryMap: LinuxDoCategoryMap,
  category?: string,
  sitePins = false,
  readingScope: string | null = null
) {
  const users = discourseUsersById(data?.users);
  const byId = new Map<string, Topic>();
  let validCount = 0;
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const topic = normalizeTopic(raw, categoryMap, discourseOriginalPoster(raw, users));
    if (!topic) continue;
    // Forum feed endpoints list ordinary topics even when they omit the archetype.
    topic.isPrivateMessage ??= false;
    topic.pinned = isLinuxDoFeedPin(raw, category, sitePins) || undefined;
    recordLinuxDoFeedReading(topic, raw, readingScope);
    validCount++;
    const previous = byId.get(topic.id);
    byId.set(topic.id, previous ? mergeSameResponseDuplicateLinuxDoTopic(previous, topic) : topic);
  }
  return { byId, droppedCount: rows.length - validCount };
}

// Discourse includes descendants unless the request explicitly opts out with no_subcategories.
export function matchesLinuxDoFeedCategory(
  category: string | undefined,
  id: string | undefined,
  parentCategory?: (id: string) => string | undefined
) {
  if (!category || category === id) return true;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    id = parentCategory?.(id);
    if (id === category) return true;
  }
  return false;
}

// Discourse returns a single page for the entire set of IDs, even when it advertises another page.
export async function getLinuxDoNewTopics(
  ids: readonly string[],
  options: LinuxDoOptions & { category?: string }
): Promise<FeedResponse> {
  const requested = new Set(ids);
  if (
    !requested.size ||
    requested.size > LINUX_DO_NEW_TOPIC_LIMIT ||
    ids.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
  )
    throw new Error('新帖编号无效');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    linuxDoFeedPath(),
    { ...linuxDoFeedParams(1, options.category), topic_ids: [...requested].join(',') },
    options,
    { requireObject: true }
  );
  if (!isRecord(data.topic_list) || !Array.isArray(data.topic_list.topics))
    throw new Error('linux.do 新帖列表无法解析');
  const rows = linuxDoFeedRows(data);
  const categoryMap = await categoryMapForTopics(data, rows, options);
  const { byId, droppedCount } = normalizeLinuxDoFeedRows(
    rows,
    data,
    categoryMap,
    options.category,
    options.linuxDoAccess?.authenticated === true,
    linuxDoResponseReadingScope(options.linuxDoAccess)
  );
  if (droppedCount || [...byId.keys()].some((id) => !requested.has(id))) throw new Error('linux.do 新帖列表无法确认');
  const items = [...byId.values()].filter(
    (topic) =>
      !topic.isPrivateMessage &&
      matchesLinuxDoFeedCategory(options.category, topic.categoryId, (id) => categoryMap.get(id)?.parentId)
  );
  return { items: sortTopicsByCreatedAt(items), errors: {}, hasMore: false };
}

type LinuxDoUpstreamContinuation =
  { kind: 'none' } | { kind: 'points-back' } | { kind: 'advances'; nextPage: number; explicitPage?: number };

function linuxDoFilterBaseSegment(filter: DiscourseFeedFilter) {
  return filter === 'hot' ? 'hot' : filter === 'latest' ? 'latest' : 'new';
}

function parseLinuxDoUpstreamContinuation(
  rawUrl: unknown,
  filter: DiscourseFeedFilter,
  category: string | undefined,
  currentUpstreamPage: number
): LinuxDoUpstreamContinuation {
  if (typeof rawUrl !== 'string') return { kind: 'none' };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { kind: 'none' };
  let target: URL;
  try {
    target = new URL(trimmed, BASE_URL);
  } catch {
    return { kind: 'none' };
  }
  if (target.origin !== BASE_URL) return { kind: 'none' };
  const baseSegment = linuxDoFilterBaseSegment(filter);
  const pathPattern = new RegExp(`^\\/(?:c\\/[^/]+(?:\\/[^/]+)*\\/l\\/)?${baseSegment}(?:\\.json)?$`);
  if (!pathPattern.test(target.pathname)) return { kind: 'none' };
  if (filter === 'new-topics' && target.searchParams.has('subset') && target.searchParams.get('subset') !== 'topics') {
    return { kind: 'none' };
  }
  if (
    filter === 'new-replies' &&
    target.searchParams.has('subset') &&
    target.searchParams.get('subset') !== 'replies'
  ) {
    return { kind: 'none' };
  }
  if (category) {
    const expectedCategory = /^\d+$/.test(category) ? String(Number(category)) : category;
    if (target.searchParams.has('category') && target.searchParams.get('category') !== expectedCategory) {
      return { kind: 'none' };
    }
    const pathCategoryIdMatch = target.pathname.match(/^\/c\/(?:[^/]+\/)*(\d+)\/l\//);
    if (pathCategoryIdMatch && /^\d+$/.test(category) && pathCategoryIdMatch[1] !== expectedCategory) {
      return { kind: 'none' };
    }
  }
  const pages = target.searchParams.getAll('page');
  if (pages.length > 1) return { kind: 'none' };
  if (pages.length === 1) {
    const rawPage = pages[0]!.trim();
    if (!rawPage) return { kind: 'none' };
    if (/^\d+$/.test(rawPage)) {
      const targetUpstreamPage = Number(rawPage);
      if (!Number.isSafeInteger(targetUpstreamPage)) return { kind: 'none' };
      if (targetUpstreamPage <= currentUpstreamPage) {
        return { kind: 'points-back' };
      }
      return { kind: 'advances', nextPage: targetUpstreamPage + 1, explicitPage: targetUpstreamPage };
    }
    return { kind: 'advances', nextPage: currentUpstreamPage + 2 };
  }
  const beforeValues = target.searchParams.getAll('before');
  if (beforeValues.length === 1 && beforeValues[0]!.trim()) {
    return { kind: 'advances', nextPage: currentUpstreamPage + 2 };
  }
  return { kind: 'none' };
}

function hasValidLinuxDoPinContinuation(rawUrl: unknown, currentFilterPage: number) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const target = new URL(rawUrl.trim(), BASE_URL);
    if (target.origin !== BASE_URL) return false;
    if (!/^\/filter(?:\.json)?$/.test(target.pathname)) return false;
    const pages = target.searchParams.getAll('page');
    if (pages.length === 1 && /^\d+$/.test(pages[0]!.trim())) {
      const nextPage = Number(pages[0]!.trim());
      return Number.isSafeInteger(nextPage) && nextPage > currentFilterPage;
    }
    return pages.length === 1 && Boolean(pages[0]!.trim());
  } catch {
    return false;
  }
}

async function readLinuxDoPinPages(options: LinuxDoOptions, categoryMap: LinuxDoCategoryMap, category?: string) {
  const signedIn = options.linuxDoAccess?.authenticated === true;
  let slug = category;
  if (signedIn && category && /^\d+$/.test(category)) {
    const path: string[] = [];
    const seen = new Set<string>();
    let id: string | undefined = String(Number(category));
    while (id) {
      const entry = categoryMap.get(id);
      if (!entry?.slug || seen.has(id)) return [];
      seen.add(id);
      path.unshift(entry.slug);
      id = entry.parentId;
    }
    slug = path.join(':');
  }
  const query = slug ? `in:pinned =category:${slug}` : 'in:pinned';
  const pages: Record<string, unknown>[] = [];
  await withAbortableTimeout(
    async (signal) => {
      const seen = new Set<string>();
      for (let page = 0; !signal.aborted; page++) {
        // The signed-in activity list omits read pins. The pin index retains them and checks permissions.
        const data = await fetchLinuxDoJson<Record<string, unknown>>(
          signedIn ? '/filter.json' : linuxDoFeedPath('latest'),
          signedIn ? { q: query, ...(page ? { page } : {}) } : category ? { category } : undefined,
          { ...options, signal }
        );
        if (signal.aborted) return;
        pages.push(data);
        const rows = linuxDoFeedRows(data);
        if (
          !signedIn ||
          !isRecord(data.topic_list) ||
          !hasValidLinuxDoPinContinuation(data.topic_list.more_topics_url, page)
        ) {
          return;
        }
        const previous = seen.size;
        for (const row of rows) {
          if (isRecord(row) && (typeof row.id === 'number' || typeof row.id === 'string')) seen.add(String(row.id));
        }
        if (seen.size === previous) return;
      }
    },
    { signal: options.signal, timeoutMs: LATEST_PINS_TIMEOUT_MS }
  ).catch(() => undefined);
  return pages;
}

async function readLinuxDoFeedWindow({
  options,
  upstreamPage,
  filter,
  knownCategories,
  pinRead
}: {
  options: LinuxDoOptions & { category?: string };
  upstreamPage: number;
  filter: DiscourseFeedFilter;
  knownCategories: LinuxDoCategoryMap;
  pinRead: 'none' | 'after-latest' | 'parallel';
}) {
  const { category, signal } = options;
  const signedIn = options.linuxDoAccess?.authenticated === true;
  const readingScope = linuxDoResponseReadingScope(options.linuxDoAccess);
  const pendingLatest = fetchLinuxDoJson<Record<string, unknown>>(
    linuxDoFeedPath(filter),
    linuxDoFeedParams(upstreamPage, category, filter),
    options
  );
  const pinController = pinRead === 'parallel' ? new AbortController() : undefined;
  const cancelPinRead = () => pinController?.abort();
  if (pinController) signal?.addEventListener('abort', cancelPinRead, { once: true });
  const pendingPins = pinController
    ? readLinuxDoPinPages({ ...options, signal: pinController.signal }, knownCategories)
    : undefined;

  try {
    const data = await pendingLatest;
    const topics = linuxDoFeedRows(data);
    const categoryMap = await categoryMapForTopics(data, topics, options, knownCategories);
    const { byId, droppedCount } = normalizeLinuxDoFeedRows(
      topics,
      data,
      categoryMap,
      category,
      filter === 'latest' && signedIn,
      readingScope
    );
    let indexed: Topic[] = [];
    if (pinRead !== 'none' && byId.size && !signal?.aborted) {
      const pages = await (pendingPins ?? readLinuxDoPinPages(options, categoryMap, category));
      for (const page of pages) {
        for (const [id, entry] of categoryMapFromData(page)) {
          if (!categoryMap.has(id)) categoryMap.set(id, entry);
        }
        const scoped = linuxDoFeedRows(page).filter(
          (row) => isRecord(row) && isLinuxDoFeedPin(row, category, signedIn)
        );
        const { byId: pins } = normalizeLinuxDoFeedRows(scoped, page, categoryMap, category, signedIn, readingScope);
        for (const pin of pins.values()) indexed.push(pin);
      }
      if (pages.length > 1) indexed = mergeTopicsWithLinuxDoMetadata([], indexed);
    }
    const rawMoreTopicsUrl = isRecord(data.topic_list) ? data.topic_list.more_topics_url : undefined;
    const continuation: LinuxDoUpstreamContinuation = topics.length
      ? parseLinuxDoUpstreamContinuation(rawMoreTopicsUrl, filter, category, upstreamPage - 1)
      : { kind: 'none' };
    return { continuation, categoryMap, byId, indexed, droppedCount };
  } finally {
    if (pinController) {
      cancelPinRead();
      signal?.removeEventListener('abort', cancelPinRead);
    }
  }
}

function legacyLinuxDoFeedPosition(page: number, limit: number): LinuxDoFeedCursorPosition {
  const safePage = Number.isSafeInteger(page) && page >= 1 ? page : 1;
  const start = (safePage - 1) * limit;
  return {
    page: Math.floor(start / LIST_PAGE_SIZE) + 1,
    offset: start % LIST_PAGE_SIZE
  };
}

function parseCursorStrings(value: unknown, items = new Set<string>()) {
  if (Array.isArray(value)) {
    for (const raw of value) {
      const item = typeof raw === 'string' ? raw.trim() : '';
      if (item) items.add(item);
    }
  }
  return items;
}

function parseCursorHistory(value: unknown) {
  const items = parseCursorStrings(value);
  return items.size > LINUXDO_FEED_HISTORY_LIMIT ? new Set([...items].slice(-LINUXDO_FEED_HISTORY_LIMIT)) : items;
}

function appendHistory(history: Set<string>, entry: string) {
  history.add(entry);
  if (history.size > LINUXDO_FEED_HISTORY_LIMIT) history.delete(history.values().next().value!);
}

function parseCursorAccessMap(value: unknown) {
  const map = new Map<string, AccessRequirement>();
  if (!isRecord(value)) return map;
  for (const [rawId, rawAccess] of Object.entries(value)) {
    const id = rawId.trim();
    if (!id || !isRecord(rawAccess)) continue;
    const type = rawAccess.type;
    const label = rawAccess.label;
    if ((type !== 'login' && type !== 'level' && type !== 'permission') || typeof label !== 'string') continue;
    const detail = typeof rawAccess.detail === 'string' ? rawAccess.detail : undefined;
    map.set(id, detail === undefined ? { type, label } : { type, label, detail });
  }
  return map;
}

function initialFeedCursor(position: LinuxDoFeedCursorPosition, origin: 'legacy' | 'restart'): LinuxDoFeedCursor {
  return {
    ...position,
    origin,
    seenIds: new Set(),
    pinIds: new Set(),
    pinnedIds: new Set(),
    accessById: new Map(),
    pageHistory: new Set(),
    positionHistory: new Set()
  };
}

function linuxDoFeedCursorBinding(
  access: LinuxDoReadAuth | undefined,
  filter: DiscourseFeedFilter,
  category?: string
): LinuxDoFeedCursorBinding {
  const authenticated = access?.authenticated === true;
  const identity = authenticated
    ? access.identityKey?.trim() || access.readingScope?.trim() || 'authenticated'
    : 'anonymous';
  const session =
    access?.sessionEpoch !== undefined && Number.isSafeInteger(access.sessionEpoch)
      ? String(access.sessionEpoch)
      : access?.categoryCacheScope?.trim() ||
        access?.readingScope?.trim() ||
        (authenticated ? 'authenticated' : 'public');
  return {
    source: 'linuxdo',
    identity,
    session,
    filter: `${filter}:${category?.trim() || ''}`
  };
}

function cursorBindingMatches(raw: unknown, expected: LinuxDoFeedCursorBinding) {
  return (
    isRecord(raw) &&
    raw.source === expected.source &&
    raw.identity === expected.identity &&
    raw.session === expected.session &&
    raw.filter === expected.filter
  );
}

function computeLinuxDoPageFingerprint(topics: readonly Topic[]) {
  const sorted = topics.map((item) => item.id).sort();
  const ids = sorted.join(',');
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let index = 0; index < ids.length; index++) {
    const code = ids.charCodeAt(index);
    hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
    hashB = Math.imul(hashB ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${sorted.length}:${sorted[0] ?? ''}:${sorted.at(-1) ?? ''}:${hashA.toString(36)}:${hashB.toString(36)}`;
}

function decodeLinuxDoFeedCursor(
  cursor: string | null | undefined,
  page: number,
  limit: number,
  binding: LinuxDoFeedCursorBinding
): LinuxDoFeedCursor {
  const fallback = (legacyPage = page) => initialFeedCursor(legacyLinuxDoFeedPosition(legacyPage, limit), 'legacy');
  const trimmed = typeof cursor === 'string' ? cursor.trim() : '';
  if (!trimmed) return fallback();
  if (/^[1-9]\d*$/.test(trimmed)) {
    const legacyPage = Number(trimmed);
    return Number.isSafeInteger(legacyPage) ? fallback(legacyPage) : fallback();
  }
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(trimmed));
    if (!isRecord(parsed)) return fallback();
    if ('bind' in parsed && !cursorBindingMatches(parsed.bind, binding)) {
      return initialFeedCursor({ page: 1, offset: 0 }, 'restart');
    }
    const upstreamPage = parsed.page;
    if (typeof upstreamPage !== 'number' || !Number.isSafeInteger(upstreamPage) || upstreamPage < 1) {
      return fallback();
    }
    const offset =
      typeof parsed.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0
        ? parsed.offset
        : 0;
    const firstId = typeof parsed.firstId === 'string' ? parsed.firstId.trim() : '';
    const pinIds = parseCursorStrings(parsed.pinIds);
    return {
      page: upstreamPage,
      offset,
      ...(firstId ? { firstId } : {}),
      origin: 'cursor',
      seenIds: parseCursorStrings(parsed.seenIds),
      pinIds,
      pinnedIds: parseCursorStrings(parsed.pinnedIds, new Set(pinIds)),
      accessById: parseCursorAccessMap(parsed.accessById),
      pageHistory: parseCursorHistory(parsed.pageHistory),
      positionHistory: parseCursorHistory(parsed.positionHistory)
    };
  } catch {
    return fallback();
  }
}

function encodeLinuxDoFeedCursor(
  position: LinuxDoFeedCursorPosition,
  state: LinuxDoFeedCursorState,
  binding: LinuxDoFeedCursorBinding,
  limit: number
) {
  const maxSeen = Math.max(LINUXDO_FEED_CURSOR_SEEN_LIMIT, limit);
  const retainedSeenIds = Array.from(state.seenIds).slice(-maxSeen);
  const retainedPinIds = Array.from(state.pinIds).slice(-maxSeen);
  const retainedPinIdSet = new Set(retainedPinIds);
  const retainedIdSet = new Set([...retainedSeenIds, ...retainedPinIds]);
  const retainedPinnedIds = Array.from(state.pinnedIds).filter(
    (id) => retainedIdSet.has(id) && !retainedPinIdSet.has(id)
  );
  const retainedAccessEntries = Array.from(state.accessById.entries()).filter(([id]) => retainedIdSet.has(id));
  const retainedPageHistory = [...state.pageHistory];
  const retainedPositionHistory = [...state.positionHistory];
  return encodeURIComponent(
    JSON.stringify({
      v: 2,
      bind: binding,
      page: position.page,
      offset: position.offset,
      ...(position.firstId ? { firstId: position.firstId } : {}),
      seenIds: retainedSeenIds,
      ...(retainedPinIds.length ? { pinIds: retainedPinIds } : {}),
      ...(retainedPinnedIds.length ? { pinnedIds: retainedPinnedIds } : {}),
      ...(retainedAccessEntries.length ? { accessById: Object.fromEntries(retainedAccessEntries) } : {}),
      ...(retainedPageHistory.length ? { pageHistory: retainedPageHistory } : {}),
      ...(retainedPositionHistory.length ? { positionHistory: retainedPositionHistory } : {})
    })
  );
}

export async function getLinuxDoFeed(
  options: LinuxDoOptions & {
    aggregateHead?: boolean;
    page?: number;
    limit?: number;
    category?: string;
    linuxDoFilter?: DiscourseFeedFilter;
  } = {}
): Promise<FeedResponse> {
  options = withDefaultBrowserFetchIntent(options, 'feed', 'foreground');
  const page =
    typeof options.page === 'number' && Number.isSafeInteger(options.page) && options.page >= 1 ? options.page : 1;
  const limit = options.limit || 30;
  const linuxDoFilter = options.linuxDoFilter || 'latest';
  const authenticated = options.linuxDoAccess?.authenticated === true;
  const cursorBinding = linuxDoFeedCursorBinding(options.linuxDoAccess, linuxDoFilter, options.category);
  const startCursor = decodeLinuxDoFeedCursor(options.cursor, page, limit, cursorBinding);
  const { seenIds, pinIds, pinnedIds, accessById, pageHistory, positionHistory } = startCursor;
  const initialKnownCount = seenIds.size + pinIds.size;
  const currentItems = new Map<string, Topic>();
  const topicUpdatesById = new Map<string, Topic>();
  let droppedCount = 0;
  let pins: Topic[] = [];

  const alreadyListed = (topic: Topic) => seenIds.has(topic.id) || pinIds.has(topic.id);

  const resumeOffset = (topics: Topic[]) => {
    if (startCursor.offset <= initialKnownCount) return 0;
    // A moving page may contain old entries before the cursor anchor.
    const boundary = topics.findIndex(
      (topic) => topic.id === startCursor.firstId || (initialKnownCount > 0 && alreadyListed(topic))
    );
    return boundary >= 0 ? boundary : startCursor.offset;
  };

  const recordTopicMetadata = (topic: Topic) => {
    if (topic.pinned === true) pinnedIds.add(topic.id);
    if (topic.accessRequirement && shouldUpdateAccessRequirement(accessById.get(topic.id), topic.accessRequirement)) {
      accessById.set(topic.id, topic.accessRequirement);
    }
  };

  const recordTopicUpdate = (topic: Topic, firstLatest: boolean, isKnownCompletedPage: boolean) => {
    if (firstLatest && pinIds.has(topic.id)) return;
    const wasPinned = pinnedIds.has(topic.id);
    const candidate = options.aggregateHead && (topic.pinned || wasPinned) ? stripLinuxDoTopicReading(topic) : topic;
    const previousAccess = accessById.get(candidate.id);
    const gainedPin = !wasPinned && candidate.pinned === true;
    const updatedAccess = shouldUpdateAccessRequirement(previousAccess, candidate.accessRequirement);
    const candidateEvidence = readingEvidenceForTopic(candidate);
    const hasExplicitReadingObservation =
      authenticated &&
      !candidate.isPrivateMessage &&
      (candidate.reading?.lastReadPostNumber !== undefined ||
        Boolean(candidateEvidence?.requiresBackfillConfirmation) ||
        Boolean(candidateEvidence?.malformedReading) ||
        (!isKnownCompletedPage && Boolean(candidate.reading || candidateEvidence)));

    if (!gainedPin && !updatedAccess && !hasExplicitReadingObservation) return;
    if (gainedPin) pinnedIds.add(candidate.id);
    const nextAccess = updatedAccess ? candidate.accessRequirement : previousAccess;
    if (updatedAccess && candidate.accessRequirement) {
      accessById.set(candidate.id, candidate.accessRequirement);
    }
    const target = currentItems.has(candidate.id) ? currentItems : topicUpdatesById;
    const existing = target.get(candidate.id);
    if (existing) {
      target.set(candidate.id, applyFeedTopicUpdate(existing, candidate));
      return;
    }
    const updateTopic: Topic = {
      ...candidate,
      ...(wasPinned || candidate.pinned ? { pinned: true } : {}),
      ...(nextAccess ? { accessRequirement: nextAccess } : {})
    };
    setLinuxDoResponseReadingEvidence(updateTopic, candidateEvidence);
    topicUpdatesById.set(candidate.id, updateTopic);
  };

  let scan: LinuxDoFeedScan =
    0 < limit
      ? {
          kind: 'reading',
          page: startCursor.page,
          categories: new Map(),
          overlapPages: 0,
          invalidPages: 0
        }
      : { kind: 'ready' };

  while (scan.kind === 'reading') {
    if (options.signal?.aborted) throw new Error(REQUEST_CANCELED_MESSAGE);
    const currentUpstreamPage = scan.page - 1;
    const firstLatest =
      (page === 1 || startCursor.origin === 'restart') &&
      startCursor.origin !== 'cursor' &&
      scan.page === 1 &&
      linuxDoFilter === 'latest';
    const pinRead = firstLatest
      ? authenticated && page === 1 && !options.category
        ? 'parallel'
        : 'after-latest'
      : 'none';
    const {
      continuation: upstreamContinuation,
      categoryMap,
      byId,
      indexed,
      droppedCount: droppedInWindow
    } = await readLinuxDoFeedWindow({
      options,
      upstreamPage: scan.page,
      filter: linuxDoFilter,
      knownCategories: scan.categories,
      pinRead
    });
    droppedCount += droppedInWindow;
    const pageUnique = [...byId.values()];
    if (firstLatest && indexed.length && !options.signal?.aborted) {
      pins = indexed.map((pin) => {
        const latest = byId.get(pin.id);
        return latest ? applyFeedTopicUpdate(latest, pin) : pin;
      });
      for (const pin of pins) {
        pinIds.add(pin.id);
        recordTopicMetadata(pin);
      }
    }

    const upstreamHasNext =
      upstreamContinuation.kind === 'advances' &&
      (upstreamContinuation.explicitPage === undefined ||
        !positionHistory.has(`p:${upstreamContinuation.explicitPage}`));

    // A completed page can outlive the bounded set of seen topic IDs.
    const isResumingPartialStartPage = scan.page === startCursor.page && startCursor.offset > 0;
    const fullPageFingerprint = pageUnique.length > 0 ? computeLinuxDoPageFingerprint(pageUnique) : null;
    const isKnownCompletedPage =
      !isResumingPartialStartPage && fullPageFingerprint !== null && pageHistory.has(fullPageFingerprint);

    const sliceStart = scan.page === startCursor.page ? resumeOffset(pageUnique) : 0;
    const remaining = limit - currentItems.size;
    const fresh: Topic[] = [];
    for (let index = 0; index < sliceStart && index < pageUnique.length; index++) {
      const topic = pageUnique[index]!;
      if (alreadyListed(topic)) recordTopicUpdate(topic, firstLatest, isKnownCompletedPage);
    }
    let overflow: LinuxDoFeedCursorPosition | undefined;
    for (let index = sliceStart; index < pageUnique.length; index++) {
      const topic = pageUnique[index]!;
      if (isKnownCompletedPage || alreadyListed(topic) || (options.aggregateHead && topic.pinned)) {
        recordTopicUpdate(topic, firstLatest, isKnownCompletedPage);
      } else if (fresh.length === remaining) {
        overflow = { page: scan.page, offset: index, firstId: topic.id };
        break;
      } else if (fresh.length < remaining) {
        fresh.push(topic);
      }
    }
    // Cursor order matters. Apply updates to known IDs before recording fresh metadata and hidden pins.
    for (const topic of fresh) {
      currentItems.set(topic.id, topic);
      seenIds.add(topic.id);
      recordTopicMetadata(topic);
    }
    const consumedEnd = overflow?.offset ?? pageUnique.length;
    for (let index = sliceStart; index < consumedEnd; index++) seenIds.add(pageUnique[index]!.id);

    if (!overflow) {
      appendHistory(positionHistory, `p:${currentUpstreamPage}`);
      if (fullPageFingerprint && !isKnownCompletedPage) {
        appendHistory(pageHistory, fullPageFingerprint);
      }
    }

    const hasDisplayableNewItems = fresh.length > 0;
    const nextInvalidPages = pageUnique.length === 0 ? scan.invalidPages + 1 : 0;
    const nextOverlapPages = hasDisplayableNewItems ? 0 : scan.overlapPages + 1;

    // Aggregate head returns the first usable upstream page after removing pins and duplicates.
    if (currentItems.size >= limit || (options.aggregateHead && hasDisplayableNewItems)) {
      const nextPosition =
        overflow ?? (upstreamHasNext ? { page: upstreamContinuation.nextPage, offset: 0 } : undefined);
      scan = { kind: 'ready', nextPosition };
    } else if (
      !upstreamHasNext ||
      (upstreamContinuation.explicitPage === undefined && nextInvalidPages >= LINUXDO_FEED_MAX_STALLED_PAGES)
    ) {
      scan = { kind: 'ready' };
    } else if (nextOverlapPages >= LINUXDO_FEED_MAX_OVERLAP_PAGES) {
      scan = {
        kind: 'ready',
        manualContinuation: true,
        nextPosition: { page: upstreamContinuation.nextPage, offset: 0 }
      };
    } else {
      scan = {
        kind: 'reading',
        page: upstreamContinuation.nextPage,
        categories: categoryMap,
        overlapPages: nextOverlapPages,
        invalidPages: nextInvalidPages
      };
    }
  }

  const items = [...pins, ...currentItems.values()];
  for (let index = 0; topicUpdatesById.size && index < items.length; index++) {
    const item = items[index]!;
    const update = topicUpdatesById.get(item.id);
    if (update) {
      items[index] = applyFeedTopicUpdate(item, update);
      topicUpdatesById.delete(item.id);
    }
  }
  const topicUpdates = topicUpdatesById.size ? [...topicUpdatesById.values()] : undefined;
  const hasMore = Boolean(scan.nextPosition);
  const nextCursor = scan.nextPosition
    ? encodeLinuxDoFeedCursor(scan.nextPosition, startCursor, cursorBinding, limit)
    : null;
  const result: FeedResponse = {
    items,
    ...(topicUpdates ? { topicUpdates } : {}),
    errors: {},
    hasMore,
    ...(scan.manualContinuation ? { manualContinuation: true } : {}),
    nextPage: hasMore ? page + 1 : null,
    nextCursor
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-feed',
    candidateCount: result.items.length + droppedCount,
    validCount: result.items.length,
    droppedCount,
    isExpectedEmpty:
      result.items.length === 0 && droppedCount === 0 && (page > 1 || Boolean(options.category) || hasMore),
    isParseEmpty: page === 1 && !options.category && !hasMore && result.items.length === 0 && droppedCount === 0,
    hasRepeatedCursor: result.nextPage === page || Boolean(nextCursor && nextCursor === options.cursor)
  });
}

export async function getLinuxDoCategories(options: LinuxDoOptions = {}): Promise<CategoriesResponse> {
  options = withDefaultBrowserFetchIntent(options, 'feed', 'foreground');
  const data = await waitForCategoryData(options);
  const categories = Array.isArray(data.categories)
    ? data.categories
    : isRecord(data.category_list) && Array.isArray(data.category_list.categories)
      ? data.category_list.categories
      : [];
  const result = {
    items: discourseCategories(data, 'linuxdo', { includeParentSlug: true }),
    errors: {}
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-categories',
    candidateCount: categories.length,
    validCount: result.items.length,
    droppedCount: Math.max(0, categories.length - result.items.length),
    isExpectedEmpty: categories.length === 0
  });
}

async function topicData(id: string, options: LinuxDoOptions, targetFloor?: number) {
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/t/${encodeURIComponent(id)}${targetFloor ? `/${targetFloor}` : ''}.json`,
    {
      ...(options.trackVisit ? { track_visit: 'true', forceLoad: 'true' } : {}),
      ...(targetFloor || options.linuxDoAccess?.authenticated ? { include_raw: 'true' } : {})
    },
    options
  );
  assertDiscourseTopicIdentity(data, id);
  if (options.expectPrivateMessage) assertPrivateTopic(data, id, options);
  return data;
}

function topicBookmarkFields(data: Record<string, unknown>, topicId: string) {
  if (Array.isArray(data.bookmarks)) {
    let bookmarked = false;
    let bookmarkId: number | undefined;
    for (const entry of data.bookmarks) {
      if (!isRecord(entry) || entry.bookmarkable_type !== 'Topic' || String(entry.bookmarkable_id) !== topicId)
        continue;
      bookmarked = true;
      const id = positiveNumber(entry.id);
      bookmarkId ??= id;
    }
    return bookmarkId ? { bookmarkId, bookmarked } : { bookmarked };
  }
  const bookmarkId = positiveNumber(data.bookmark_id);
  if (bookmarkId) return { bookmarkId, bookmarked: true };
  return typeof data.bookmarked === 'boolean' ? { bookmarked: data.bookmarked } : {};
}

function missingFloorCount(posts: readonly unknown[], start = 0) {
  let missing = 0;
  for (let i = start; i < posts.length; i++) {
    const post = posts[i];
    if (isRecord(post) && !parsePositiveInteger(post.post_number)) missing++;
  }
  return missing;
}

function normalizeReplies(posts: readonly unknown[], topicId: string) {
  const replies: Reply[] = [];
  for (const post of posts) {
    const reply = normalizePost(post, topicId);
    if (reply) replies.push(reply);
  }
  return replies;
}

export async function getLinuxDoTopic(
  id: string,
  options: LinuxDoOptions & { replyLimit?: number } = {}
): Promise<TopicDetail> {
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  let data: Record<string, unknown>;
  try {
    data = await topicData(id, options);
  } catch (error) {
    const accessRequirement = linuxDoAccessRequirementFromError(error);
    if (!accessRequirement) {
      throw error;
    }
    const contentHtml = accessRequirement.detail || (error instanceof Error ? error.message : accessRequirement.label);
    return annotateSourceDiagnosticSummary(
      {
        source: 'linuxdo',
        id,
        title: '受限帖子',
        isSummaryPlaceholder: true,
        author: '',
        url: `${BASE_URL}/t/${id}`,
        createdAt: '',
        contentHtml,
        replies: [],
        replyCompleteness: 'complete',
        replyHasMore: false,
        replyNextPage: null,
        accessRequirement
      },
      {
        parserVariant: 'access-restricted-topic',
        candidateCount: 1,
        validCount: 1,
        droppedCount: 0
      }
    );
  }
  const { stream, embeddedPosts: posts, index } = discourseReplyStream(data, id);
  const firstPost = posts[0];
  const firstPostRecord = isRecord(firstPost) ? firstPost : undefined;
  if (firstPostRecord && !belongsToDiscourseTopic(firstPostRecord, id)) throw new Error('Discourse 主题身份不一致');
  const polls = discoursePolls(firstPost);
  const preparedDeletedOpening =
    firstPostRecord?.user_deleted === true && !firstPostRecord.deleted_at
      ? prepareLinuxDoContent(firstPostRecord.cooked, polls, {
          checkRenderability: true,
          role: 'opening',
          topicId: id
        })
      : undefined;
  const firstPostFields = discoursePostFields(firstPost, {
    allowUserDeletedPlaceholder: preparedDeletedOpening?.hasRenderableContent
  });
  if (!firstPostFields || Number(firstPostRecord?.post_number) !== 1) {
    throw new Error('linux.do 主题正文解析失败');
  }
  const categoryMap = await categoryMapForTopics(data, [data], options);
  const topic = normalizeTopic(data, categoryMap, firstPostRecord);
  if (!topic) {
    throw new Error('linux.do 主题不存在');
  }
  const replyLimit = Math.trunc(options.replyLimit || 30);
  const initialReplyPosts = (index?.slots ?? posts.slice(1))
    .slice(0, replyLimit)
    .filter((post) => isRecord(post) && !post.deleted_at && belongsToDiscourseTopic(post, id));
  const recovered =
    index?.slots.length && (!index.complete || index.firstIndex !== 1)
      ? await fillEmbeddedReplyWindow(data, id, options, 0, replyLimit)
      : undefined;
  const replies = recovered?.items ?? normalizeReplies(initialReplyPosts, topic.id);
  const totalPosts = index ? stream.length : (topic.replyCount || 0) + 1;
  const consumed = recovered
    ? (recovered.nextOffset ?? totalPosts - 1)
    : index?.firstIndex === 1
      ? Math.min(replyLimit, index.consumed)
      : 0;
  const replyHasMore = totalPosts > consumed + 1;
  const completePage = index?.complete && index.firstIndex === 1 && (!replyHasMore || consumed > 0);
  const firstPostBoostCount = firstPostRecord ? boostCountFromPost(firstPostRecord) : undefined;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (options.signal?.aborted) {
    throw new Error(REQUEST_CANCELED_MESSAGE);
  }
  const preparedContent =
    preparedDeletedOpening?.preparedContent ||
    prepareLinuxDoContent(firstPostFields.cookedHtml, polls, {
      role: 'opening',
      topicId: topic.id
    }).preparedContent;
  const result = {
    ...topic,
    ...(topic.isPrivateMessage && options.linuxDoAccess?.identityKey && options.linuxDoAccess.sessionEpoch !== undefined
      ? {
          privateMessageScope: {
            identityKey: options.linuxDoAccess.identityKey,
            sessionEpoch: options.linuxDoAccess.sessionEpoch
          }
        }
      : {}),
    canCreatePost: linuxDoReplyPermission(data, options),
    postType: firstPostFields.postType,
    policy: discoursePostPolicy(firstPost),
    accessRequirement: undefined,
    mediaReferrer: { documentUrl: topic.url },
    contentHtml: preparedContent.contentHtml,
    preparedContent,
    replies,
    replyCompleteness:
      recovered || (completePage && replies.length === initialReplyPosts.length)
        ? ('complete' as const)
        : ('partial' as const),
    ...(!recovered && index && replyHasMore && !completePage
      ? { replyPreview: embeddedReplyPreview(replies, index.positions, replyLimit, 'oldest') }
      : {}),
    replyHasMore,
    replyNextPage: replyHasMore ? Math.floor(consumed / Math.max(1, replyLimit)) + 1 : null,
    replyNextOffset: replyHasMore ? consumed : null,
    ...(firstPostFields.commentId ? { commentId: firstPostFields.commentId } : {}),
    canEdit:
      firstPostFields.canEdit === true ||
      (isRecord(data.details) && (data.details.can_edit === true || data.details.can_edit_tags === true)),
    ...(firstPostFields.likeCount === undefined ? {} : { likeCount: firstPostFields.likeCount }),
    ...(firstPostFields.liked === undefined ? {} : { liked: firstPostFields.liked }),
    ...(firstPostFields.canLike === undefined ? {} : { canLike: firstPostFields.canLike }),
    ...(polls ? { polls } : {}),
    ...(firstPostFields.reactionSummary ? { reactionSummary: firstPostFields.reactionSummary } : {}),
    ...('currentUserReaction' in firstPostFields ? { currentUserReaction: firstPostFields.currentUserReaction } : {}),
    ...(firstPostRecord && (firstPostBoostCount || 'boosts' in firstPostRecord || 'can_boost' in firstPostRecord)
      ? {
          siteExtension: {
            ...linuxDoBoostFields(firstPostRecord),
            ...(firstPostBoostCount ? { boostCount: firstPostBoostCount } : {})
          }
        }
      : {}),
    ...topicBookmarkFields(data, topic.id)
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-topic',
    candidateCount: posts.length,
    validCount: 1 + replies.length,
    droppedCount: Math.max(0, posts.length - 1 - replies.length),
    missingFloorCount: missingFloorCount(posts, 1)
  });
}

async function fetchPosts(id: string, postIds: unknown[], options: LinuxDoOptions) {
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/t/${encodeURIComponent(id)}/posts.json`,
    { 'post_ids[]': postIds.map(String), ...(options.linuxDoAccess?.authenticated ? { include_raw: 'true' } : {}) },
    options
  );
  return discoursePostStream(data).embeddedPosts;
}

export async function getLinuxDoConversationPage(
  id: string,
  options: LinuxDoOptions & { beforePostId?: string } = {}
): Promise<{ topic: Topic; items: Reply[]; olderCursor: string | null; lastReadPostNumber?: number }> {
  const beforePostId = options.beforePostId;
  const cursor = beforePostId === undefined ? undefined : discoursePostId(beforePostId);
  if (beforePostId !== undefined && cursor === undefined) {
    throw new Error('私信历史游标不正确');
  }
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const data = await topicData(id, { ...options, expectPrivateMessage: true, trackVisit: false, trackView: false });
  const { stream: rawStream, embeddedPosts } = discoursePostStream(data);
  // Numeric stream IDs need no decimal round trip. Canonical string IDs share
  // the same duplicate check, including IDs outside the displayed window.
  const seen = new Set<number>();
  let end = beforePostId === undefined ? rawStream.length : -1;
  for (const rawId of rawStream) {
    const postId = discoursePostId(rawId);
    if (postId === undefined || seen.has(postId)) {
      throw new Error('私信历史列表不完整，请刷新会话后重试');
    }
    if (postId === cursor) end = seen.size;
    seen.add(postId);
  }
  if (!seen.size) throw new Error('私信历史列表不完整，请刷新会话后重试');
  if (end < 0) throw new Error('私信历史游标已变化，请刷新会话后重试');
  const start = Math.max(0, end - 30);
  const ids = rawStream.slice(start, end).map(String);
  // Embedded posts can lie outside the window. A fetched batch must fill only missing slots.
  const byId = new Map<string, Record<string, unknown> | null>();
  for (const postId of ids) byId.set(postId, null);
  const fill = (posts: unknown[], source: 'embedded' | 'fetched') => {
    for (const raw of posts) {
      const post = isRecord(raw) ? raw : null;
      const postId = String(post?.id);
      if (source === 'embedded' && !byId.has(postId)) continue;
      if (!post || byId.get(postId) !== null) throw new Error('私信历史内容不完整，请重试');
      byId.set(postId, post);
    }
  };
  fill(embeddedPosts, 'embedded');
  const missingIds = ids.filter((postId) => byId.get(postId) === null);
  if (missingIds.length) fill(await fetchPosts(id, missingIds, options), 'fetched');

  const items: Reply[] = [];
  for (const [postId, raw] of byId) {
    if (!raw) throw new Error('私信历史内容不完整，请重试');
    if (raw.deleted_at) continue;
    const reply = normalizePost(raw, id);
    if (!reply && raw.user_deleted === true) continue;
    if (
      !reply ||
      String(reply.commentId) !== postId ||
      (!reply.systemAction && !reply.actionCode && !reply.polls?.length && !hasRenderableHtmlContent(reply.contentHtml))
    )
      throw new Error('私信历史内容不完整，请重试');
    items.push(reply);
  }
  const topic = normalizeTopic(data, categoryMapFromData(data));
  if (!topic) throw new Error('私信会话信息不完整');
  const lastReadPostNumber =
    data.last_read_post_number === 0 || data.last_read_post_number === null
      ? 0
      : parsePositiveInteger(data.last_read_post_number);
  return {
    topic: { ...topic, canCreatePost: linuxDoReplyPermission(data, options) },
    items,
    olderCursor: start > 0 ? ids[0]! : null,
    lastReadPostNumber
  };
}

function replyMetadata(data: Record<string, unknown>) {
  const reading = discourseReadingFromJson(data);
  return {
    ...(data.archetype === 'private_message' ? { isPrivateMessage: true } : {}),
    ...(reading ? { reading } : {})
  };
}

export async function getLinuxDoReplies(
  id: string,
  options: LinuxDoOptions & {
    order: ReplyOrder;
    position: ReplyWindowPosition;
    limit?: number;
  }
): Promise<RepliesResponse> {
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const limit = options.limit || 30;
  if (options.position.kind === 'target') {
    let targetFloor = options.position.target.floor;
    const targetCommentId = options.position.target.commentId;
    if (targetCommentId !== undefined) {
      if (!Number.isSafeInteger(targetCommentId) || targetCommentId <= 0) throw new Error('linux.do 目标评论不正确');
      const posts = await fetchPosts(id, [targetCommentId], options);
      const matches = posts.filter(
        (post) => isRecord(post) && post.id === targetCommentId && belongsToDiscourseTopic(post, id)
      );
      if (matches.length !== 1) throw new Error('linux.do 目标楼层未找到');
      targetFloor = parsePositiveInteger((matches[0] as Record<string, unknown>).post_number);
    }
    if (!Number.isSafeInteger(targetFloor) || targetFloor! <= 0) {
      throw new Error('linux.do 目标楼层不正确');
    }
    const data = await topicData(id, options, targetFloor);
    const { posts, positions, ...window } = discourseReplyWindow(data, limit, id);
    const matchesTarget = (reply: Reply) =>
      targetCommentId === undefined ? reply.floor === targetFloor : reply.commentId === targetCommentId;
    const recovered =
      window.completeness === 'partial'
        ? await fillEmbeddedReplyWindow(data, id, options, window.currentOffset, limit)
        : undefined;
    if (recovered?.items.some(matchesTarget)) return orientReplyWindow(recovered, options.order);
    const items = normalizeReplies(posts, id);
    if (!items.some(matchesTarget) && !options.position.target.readingResume) {
      throw new Error('linux.do 目标楼层未找到');
    }
    if (!posts.length && window.hasMore) {
      return readLinuxDoStreamReplies(data, id, options, { kind: 'start' }, limit);
    }
    const complete = items.length === posts.length && window.completeness === 'complete';
    const chronological = annotateSourceDiagnosticSummary(
      {
        items,
        ...window,
        ...replyMetadata(data),
        completeness: complete ? ('complete' as const) : ('partial' as const),
        ...(!complete && window.hasMore
          ? {
              preview: embeddedReplyPreview(items, positions, window.currentOffset + limit, options.order)
            }
          : {})
      },
      {
        parserVariant: 'discourse-near-replies',
        candidateCount: posts.length,
        validCount: items.length,
        droppedCount: Math.max(0, posts.length - items.length),
        missingFloorCount: missingFloorCount(posts)
      }
    );
    return orientReplyWindow(chronological, options.order);
  }
  const data = await topicData(id, options);
  return readLinuxDoStreamReplies(data, id, options, options.position, limit);
}

function embeddedReplyPreview(
  items: Reply[],
  positions: ReadonlyMap<number, number>,
  endOffset: number,
  order: ReplyOrder
): NonNullable<RepliesResponse['preview']> {
  const beyond = items.flatMap(({ commentId }) => {
    const position = commentId && positions.get(commentId);
    return commentId && position && position - 1 >= endOffset ? [{ commentId, offset: position - 1 }] : [];
  });
  return { edge: order === 'oldest' ? 'end' : 'start', ...(beyond.length ? { beyond } : {}) };
}
// The stream defines the requested window. An embedded post beyond its
// boundary belongs to a later page and need not occur in this response.
async function fillEmbeddedReplyWindow(
  data: Record<string, unknown>,
  id: string,
  options: LinuxDoOptions,
  offset: number,
  limit: number
) {
  if (limit < 1) return;
  const position: ReplyWindowPosition = {
    kind: 'cursor',
    offset,
    page: Math.floor(offset / limit) + 1,
    requireComplete: true
  };
  try {
    return await readLinuxDoStreamReplies(data, id, { ...options, order: 'oldest' }, position, limit);
  } catch (error) {
    if (options.signal?.aborted) throw new RequestCanceledError();
    if (
      error instanceof RequestCanceledError ||
      error instanceof LinuxDoCloudflareError ||
      (isRecord(error) && error.status === 401)
    )
      throw error;
  }
}

async function readLinuxDoStreamReplies(
  data: Awaited<ReturnType<typeof topicData>>,
  id: string,
  options: LinuxDoOptions & { order: ReplyOrder },
  position: Exclude<ReplyWindowPosition, { kind: 'target' }>,
  limit: number
): Promise<RepliesResponse> {
  const { stream, embeddedPosts, index } = discourseReplyStream(data, id);
  if (!index) throw new Error('Discourse 回复列表不完整，请刷新后重试');
  const { postIds, ...windowState } = discourseStreamReplyWindow(stream, {
    limit,
    order: options.order,
    position
  });
  const missing = new Set(postIds.map(String));
  const posts: unknown[] = [];
  for (const post of embeddedPosts) {
    if (!missing.size) break;
    if (!isRecord(post) || !belongsToDiscourseTopic(post, id)) continue;
    if (!post.deleted_at && (typeof post.cooked !== 'string' || parsePositiveInteger(post.post_number) <= 1)) continue;
    if (missing.delete(String(post.id))) posts.push(post);
  }
  if (missing.size) {
    const loaded = await fetchPosts(
      id,
      postIds.filter((postId) => missing.has(String(postId))),
      options
    );
    if (loaded.some((post) => isRecord(post) && !belongsToDiscourseTopic(post, id)))
      throw new Error('Discourse 主题身份不一致');
    posts.push(...loaded);
  }
  const { covered, visiblePostIds } = discourseReplyCoverage(posts, postIds);
  const normalizedItems = normalizeReplies(posts, id);
  const items = discourseRepliesInStreamOrder(normalizedItems, visiblePostIds, options.order);
  const complete = covered === postIds.length && items.length === visiblePostIds.length;
  // Replacing a sparse preview requires the entire requested interval. A
  // partial read would discard visible rows and consume their retry cursor.
  if (position.kind === 'cursor' && position.requireComplete) {
    const ascending = options.order === 'oldest' ? items : [...items].reverse();
    if (!complete || ascending.some((item, i) => !item.floor || item.floor <= (ascending[i - 1]?.floor ?? 1)))
      throw new Error('Discourse 回复窗口不完整，请刷新后重试');
  }
  const result = {
    items,
    ...windowState,
    ...replyMetadata(data),
    completeness: complete ? ('complete' as const) : ('partial' as const)
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-replies',
    candidateCount: postIds.length,
    validCount: items.length,
    isExpectedEmpty: complete && items.length === 0,
    droppedCount: Math.max(0, postIds.length - items.length),
    missingFloorCount: missingFloorCount(posts),
    hasRepeatedCursor:
      position.kind === 'cursor' && result.nextPage === position.page && result.nextOffset === position.offset
  });
}

export async function getLinuxDoReply(id: string, floor: number, options: LinuxDoOptions = {}): Promise<Reply> {
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  if (!Number.isSafeInteger(floor) || floor < 1) throw new Error('引用楼层不正确');
  const data = await topicData(id, options, floor);
  const { embeddedPosts: posts } = discoursePostStream(data);
  const matches = posts.filter((post) => isRecord(post) && post.post_number === floor);
  const reply = matches.length === 1 ? normalizePost(matches[0], id) : null;
  if (!reply) {
    throw new Error('引用楼层未找到');
  }
  return annotateSourceDiagnosticSummary(reply, {
    parserVariant: 'fetched-reply',
    candidateCount: posts.length,
    validCount: 1,
    droppedCount: Math.max(0, posts.length - 1),
    missingFloorCount: missingFloorCount(posts)
  });
}
