import { positiveNumber } from '@/domain/forum/numericValues';
import { LINUX_DO_FEED_PAGE_SIZE, LINUX_DO_NEW_TOPIC_LIMIT } from '@/domain/forum/feedOptions';
import { discourseTopicPath } from '@/domain/forum/topicLinkIdentity.cjs';
import {
  withBrowserFetchIntent,
  withDefaultBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  readTextResponse,
  RequestCanceledError,
  RequestTimeoutError,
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
import { hasRenderableHtmlContent, sortTopicsByCreatedAt, textContentFromHtml } from '@/domain/forum/html';
import { isRecord, recordText } from '@/domain/shared/record';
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
  linuxDoFeedRoute,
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
  discourseCategoryIdentity,
  discourseCategoryRows,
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
  discourseReplyCoverage,
  isEditableDiscourseReply
} from '@/sources/discourse/model';
import { prepareLinuxDoContent } from './parser';
import { linuxDoBoostFields } from './boosts';
import { orientReplyWindow } from '@/sources/replyWindows';
import { discourseReadingFromJson } from '@/domain/forum/discourseReading';
import {
  applyReplyDeletions,
  replyDeletionsFromError,
  RestrictedTopicError,
  sourceErrorFromUnknown,
  withReplyDeletions
} from '@/sources/sourceErrors';
import { AGGREGATE_SOURCE_BUDGET_MS } from '@/sources/readContract';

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

let emojiUrlCache: DiscourseEmojiUrlMap | undefined;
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
type LinuxDoCategoryCache = {
  scope: string;
  state:
    | { kind: 'empty' }
    | { kind: 'pending'; request: Promise<Record<string, unknown>>; readers: [LinuxDoOptions, ...LinuxDoOptions[]] }
    | { kind: 'ready'; data: Record<string, unknown>; map: LinuxDoCategoryMap };
};
let categoryCache: LinuxDoCategoryCache | undefined;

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
  isCurrent?: () => boolean;
  categoryCacheScope?: string;
  identityKey?: string;
  sessionEpoch?: number;
  readingScope?: string;
  userAgent?: string;
  onAccountFailure?: (reason: 'http-401' | 'account-recheck-required') => void;
};

export interface LinuxDoOptions extends RequestOptions {
  pendingReplyDeletions?: number[];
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
    !isEditableDiscourseReply(post, floor)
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
      if (!isRecord(category)) continue;
      const identity = discourseCategoryIdentity(category);
      if (!identity) continue;
      const customFields = isRecord(category.custom_fields) ? category.custom_fields : undefined;
      const minPostLength = positiveNumber(customFields?.warden_min_post_length);
      map.set(identity.id, {
        name: identity.name,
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

function isCurrentReader(options: LinuxDoOptions) {
  return !options.signal?.aborted && options.linuxDoAccess?.isCurrent?.() !== false;
}

function activateCategoryCacheScope(options: LinuxDoOptions) {
  if (!isCurrentReader(options)) throw new RequestCanceledError();
  const scope = options.linuxDoAccess?.categoryCacheScope?.trim();
  // 恢复登录时的试读没有已确认的范围，既不能取用也不能替换当前目录。
  if (!scope) return;
  if (scope !== categoryCache?.scope) categoryCache = { scope, state: { kind: 'empty' } };
  return categoryCache;
}

function fetchCategoryData(options: LinuxDoOptions): Promise<Record<string, unknown>> {
  const readCatalog = async (readOptions: LinuxDoOptions) => {
    const data = await fetchLinuxDoJson<Record<string, unknown>>('/site.json', undefined, readOptions, {
      requireObject: true
    });
    const rows = discourseCategoryRows(data);
    if (!rows || (rows.length > 0 && !rows.some((row) => isRecord(row) && discourseCategoryIdentity(row)))) {
      throw Object.assign(new Error('linux.do 分类返回内容无法解析，请重试'), { reason: 'parse_empty' });
    }
    return data;
  };
  const owner = activateCategoryCacheScope(options);
  if (!owner) return readCatalog(options);
  if (owner.state.kind === 'ready') return Promise.resolve(owner.state.data);
  if (owner.state.kind === 'pending') {
    const { request, readers } = owner.state;
    readers.push(options);
    return request.catch((error: unknown) => {
      // A queued transport still checks its initiating reader before it sends.
      if (
        error instanceof RequestCanceledError &&
        !isCurrentReader(readers[0]) &&
        isCurrentReader(options) &&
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
        owner.state = owner.state.readers.some(isCurrentReader)
          ? { kind: 'ready', data, map: categoryMapFromData(data) }
          : { kind: 'empty' };
      }
      return data;
    })
    .finally(() => {
      if (categoryCache === owner && owner.state.kind === 'pending' && owner.state.request === request) {
        owner.state = { kind: 'empty' };
      }
    });
  owner.state = { kind: 'pending', request, readers: [options] };
  return request;
}

async function waitForCategoryData(options: LinuxDoOptions) {
  const request = fetchCategoryData(options);
  const data = await (options.signal ? withAbortableTimeout(request, { signal: options.signal }) : request);
  if (!isCurrentReader(options)) throw new RequestCanceledError();
  return data;
}

async function readCategoryMap(options: LinuxDoOptions) {
  const cache = activateCategoryCacheScope(options);
  const data = await waitForCategoryData(options);
  return cache?.state.kind === 'ready' ? cache.state.map : categoryMapFromData(data);
}

export async function categoryMapForTopics(
  data: unknown,
  topics: unknown[],
  options: LinuxDoOptions,
  knownCategories?: LinuxDoCategoryMap,
  feedWindow?: { pinCategory?: string; readCatalog: () => Promise<LinuxDoCategoryMap> }
) {
  const cache = activateCategoryCacheScope(options);
  const pinCategory = feedWindow?.pinCategory;
  const cached = cache?.state.kind === 'ready' ? cache.state.map : undefined;
  const nextCategoryMap = categoryMapFromData(data, cached, knownCategories);
  if (
    !topicsNeedCategoryMap(topics, nextCategoryMap) &&
    (!pinCategory || !topics.length || categoryPinPath(pinCategory, nextCategoryMap))
  ) {
    return nextCategoryMap;
  }
  try {
    const catalog = await (feedWindow ? feedWindow.readCatalog() : readCategoryMap(options));
    for (const [id, entry] of catalog) {
      const known = nextCategoryMap.get(id);
      if (!known) nextCategoryMap.set(id, entry);
      else if (pinCategory && !known.slug && entry.slug)
        nextCategoryMap.set(id, { ...known, slug: entry.slug, parentId: known.parentId ?? entry.parentId });
    }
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

export async function readLinuxDoCategoryMinPostLength(categoryId: string, options: LinuxDoOptions) {
  if (!/^[1-9]\d*$/.test(categoryId)) return undefined;
  try {
    const map = await readCategoryMap(withDefaultBrowserFetchIntent(options, 'topic', 'foreground'));
    return map.get(categoryId)?.minPostLength;
  } catch (error) {
    if (options.signal?.aborted) throw new RequestCanceledError();
    const { kind, reason } = sourceErrorFromUnknown('linuxdo', error);
    if (
      error instanceof RequestCanceledError ||
      kind !== 'ordinary' ||
      reason === 'http-401' ||
      reason === 'account-recheck-required' ||
      (isRecord(error) && error.status === 429)
    )
      throw error;
    // With no known local limit, the server still validates the reply.
    return undefined;
  }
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
  const creator = username.toLowerCase() === creatorUsername.toLowerCase() ? createdBy : undefined;
  const authorName = discourseDisplayName(authorData) || discourseDisplayName(creator) || username;
  const authorAvatar = avatarUrl(authorData?.avatar_template || creator?.avatar_template);
  const authorLevelLabel = linuxDoLevelLabel(authorData) || linuxDoLevelLabel(creator);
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
  if (!isCurrentReader(options)) throw new RequestCanceledError();
  if (emojiUrlCache) return emojiUrlCache;
  const data = await fetchLinuxDoJson<Record<string, unknown>>('/emojis.json', undefined, options, {
    requireObject: true
  });
  if (!isCurrentReader(options)) throw new RequestCanceledError();
  // Concurrent initial readers share the first accepted result, including a valid empty catalog.
  return (emojiUrlCache ??= discourseEmojiUrlMapFromData(data, BASE_URL));
}

// Action responses can carry only metadata. A read needs the cooked field
// (including an explicit empty string), or a separate presentation such as a poll.
function readPostFields(raw: unknown, polls: Reply['polls'], allowUserDeletedPlaceholder?: boolean) {
  if (!isRecord(raw)) return null;
  const fields = discoursePostFields(raw, { allowUserDeletedPlaceholder });
  return typeof raw.cooked === 'string' || fields?.systemAction || fields?.actionCode || polls?.length ? fields : null;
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
  const fields = readPostFields(raw, polls, preparedDeletedReply?.hasRenderableContent);
  if (!fields) return null;
  const { cookedHtml, ...replyFields } = fields;
  const prepared = preparedDeletedReply || prepareLinuxDoContent(cookedHtml, polls, { role: 'reply', topicId });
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
    ...(needsApproval || Object.keys(boostFields).length
      ? {
          siteExtension: {
            ...boostFields,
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
  const init: RequestInit = {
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
  };
  const { response, text } = await fetchWithTimeout(
    url.toString(),
    options.browserFetchIntent ? withBrowserFetchIntent(init, options.browserFetchIntent) : init,
    options,
    readTextResponse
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
): Promise<FeedResponse<string>> {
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
  const { segment: baseSegment, subset } = linuxDoFeedRoute(filter);
  const pathPattern = new RegExp(`^\\/(?:c\\/[^/]+(?:\\/[^/]+)*\\/l\\/)?${baseSegment}(?:\\.json)?$`);
  if (!pathPattern.test(target.pathname)) return { kind: 'none' };
  if (subset && target.searchParams.has('subset') && target.searchParams.get('subset') !== subset) {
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

function categoryPinPath(category: string, categoryMap: LinuxDoCategoryMap) {
  if (!/^\d+$/.test(category)) return category;
  const path: string[] = [];
  const seen = new Set<string>();
  let id: string | undefined = String(Number(category));
  while (id) {
    const entry = categoryMap.get(id);
    if (!entry?.slug || seen.has(id)) return;
    seen.add(id);
    path.unshift(entry.slug);
    id = entry.parentId;
  }
  return path.join(':');
}

type LinuxDoPinPages = { pages: Record<string, unknown>[]; observed: Set<string> };

async function readLinuxDoPinPages(
  options: LinuxDoOptions,
  { pages, observed }: LinuxDoPinPages,
  categoryMap: LinuxDoCategoryMap,
  category?: string
) {
  const signedIn = options.linuxDoAccess?.authenticated === true;
  const slug = signedIn && category ? categoryPinPath(category, categoryMap) : category;
  if (category && !slug) return false;
  const query = slug ? `in:pinned =category:${slug}` : 'in:pinned';
  for (let page = 0; isCurrentReader(options); page++) {
    // The signed-in activity list omits read pins. The pin index retains them and checks permissions.
    const data = await fetchLinuxDoJson<Record<string, unknown>>(
      signedIn ? '/filter.json' : linuxDoFeedPath('latest'),
      signedIn ? { q: query, ...(page ? { page } : {}) } : category ? { category } : undefined,
      options
    );
    if (!isCurrentReader(options) || !isRecord(data?.topic_list) || !Array.isArray(data.topic_list.topics))
      return false;
    pages.push(data);
    const previous = observed.size;
    for (const row of data.topic_list.topics) {
      if (!isRecord(row) || (typeof row.id !== 'number' && typeof row.id !== 'string')) return false;
      observed.add(String(row.id));
    }
    const more = data.topic_list.more_topics_url;
    if (!signedIn || more == null || more === '') return true;
    if (observed.size === previous || !hasValidLinuxDoPinContinuation(more, page)) return false;
  }
  return false;
}

function previousPublicPins(previous: readonly Topic[], observed: Set<string>, category?: string) {
  const candidates = new Map<string, Topic>();
  for (const pin of previous) {
    if (pin.source !== 'linuxdo' || !pin.pinned || pin.isPrivateMessage || pin.accessRequirement) continue;
    if (category && /^\d+$/.test(category) && pin.categoryId !== String(Number(category))) continue;
    if (!observed.has(pin.id)) candidates.set(pin.id, stripLinuxDoTopicReading(pin));
  }
  return candidates;
}

async function readLinuxDoFeedWindow({
  options,
  upstreamPage,
  filter,
  knownCategories,
  pinRead
}: {
  options: LinuxDoOptions & { category?: string; previousPins?: readonly Topic[] };
  upstreamPage: number;
  filter: DiscourseFeedFilter;
  knownCategories: LinuxDoCategoryMap;
  pinRead: 'none' | 'after-latest' | 'parallel';
}) {
  const { category, signal } = options;
  const signedIn = options.linuxDoAccess?.authenticated === true;
  const readingScope = linuxDoResponseReadingScope(options.linuxDoAccess);
  const timeout = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Finish optional work before the owning site deadline can discard a valid ordinary list.
  const siteDeadline = timeout > 0 ? Date.now() + timeout - 1 : Infinity;
  const pendingLatest = fetchLinuxDoJson<Record<string, unknown>>(
    linuxDoFeedPath(filter),
    linuxDoFeedParams(upstreamPage, category, filter),
    options
  );
  const pinController = pinRead === 'parallel' ? new AbortController() : undefined;
  const cancelPinRead = () => pinController?.abort();
  if (pinController) signal?.addEventListener('abort', cancelPinRead, { once: true });
  const index: LinuxDoPinPages = { pages: [], observed: new Set() };
  let previousPins = options.previousPins;
  const pinFailure = (error: unknown) => {
    const { kind, reason } = sourceErrorFromUnknown('linuxdo', error);
    if (kind !== 'ordinary') previousPins = undefined;
    if (isCurrentReader(options)) {
      if (kind === 'login-expired') options.linuxDoAccess?.onAccountFailure?.('http-401');
      else if (reason === 'account-recheck-required') options.linuxDoAccess?.onAccountFailure?.(reason);
    }
    return false;
  };
  const pendingPins = pinController
    ? readLinuxDoPinPages({ ...options, signal: pinController.signal }, index, knownCategories).catch(pinFailure)
    : undefined;

  try {
    const data = await pendingLatest;
    const topics = linuxDoFeedRows(data);
    const deadline = Math.min(siteDeadline, Date.now() + LATEST_PINS_TIMEOUT_MS);
    const readOptional = <T>(read: (child: AbortSignal) => Promise<T>) => {
      const timeoutMs = deadline - Date.now();
      return timeoutMs > 0
        ? withAbortableTimeout(read, { signal, timeoutMs })
        : Promise.reject<T>(new RequestTimeoutError());
    };
    // The main rows and pin index belong to one window, including when the optional catalog failed.
    let catalog: Promise<LinuxDoCategoryMap> | undefined;
    let catalogFailed = false;
    const window = {
      pinCategory: signedIn && pinRead === 'after-latest' ? category : undefined,
      readCatalog: () =>
        (catalog ??=
          pinRead === 'none'
            ? readCategoryMap(options)
            : readOptional((child) => readCategoryMap({ ...options, signal: child })).catch((error: unknown) => {
                catalogFailed = true;
                if (sourceErrorFromUnknown('linuxdo', error).kind !== 'ordinary') previousPins = undefined;
                throw error;
              }))
    };
    let categoryMap = await categoryMapForTopics(data, topics, options, knownCategories, window);
    const { byId, droppedCount } = normalizeLinuxDoFeedRows(
      topics,
      data,
      categoryMap,
      category,
      filter === 'latest' && signedIn,
      readingScope
    );
    let indexed: Topic[] = [];
    let indexIncomplete = false;
    if (pinRead !== 'none' && byId.size && !signal?.aborted) {
      const complete = await readOptional(
        (child) => pendingPins ?? readLinuxDoPinPages({ ...options, signal: child }, index, categoryMap, category)
      ).catch(pinFailure);
      cancelPinRead();
      if (!isCurrentReader(options)) throw new RequestCanceledError();
      indexIncomplete = !complete;
      for (const page of index.pages) {
        const scoped = linuxDoFeedRows(page).filter(
          (row) => isRecord(row) && isLinuxDoFeedPin(row, category, signedIn)
        );
        categoryMap = await categoryMapForTopics(page, scoped, options, categoryMap, window);
        const { byId: pins, droppedCount: invalid } = normalizeLinuxDoFeedRows(
          scoped,
          page,
          categoryMap,
          category,
          signedIn,
          readingScope
        );
        if (invalid) indexIncomplete = true;
        for (const pin of pins.values()) indexed.push(pin);
      }
      if (catalogFailed) indexIncomplete = true;
      if (index.pages.length > 1) indexed = mergeTopicsWithLinuxDoMetadata([], indexed);
    }
    if (!isCurrentReader(options)) throw new RequestCanceledError();
    const fallback =
      indexIncomplete && previousPins?.length ? previousPublicPins(previousPins, index.observed, category) : undefined;
    const rawMoreTopicsUrl = isRecord(data.topic_list) ? data.topic_list.more_topics_url : undefined;
    const continuation: LinuxDoUpstreamContinuation = topics.length
      ? parseLinuxDoUpstreamContinuation(rawMoreTopicsUrl, filter, category, upstreamPage - 1)
      : { kind: 'none' };
    return { continuation, categoryMap, byId, indexed, indexIncomplete, fallback, droppedCount };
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
    pageHistory: new Set()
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
      pageHistory: parseCursorHistory(parsed.pageHistory)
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
      ...(retainedPageHistory.length ? { pageHistory: retainedPageHistory } : {})
    })
  );
}

export async function getLinuxDoFeed(
  options: LinuxDoOptions & {
    aggregateHead?: boolean;
    /** Supplied only from the current account, session, filter and category's first page. */
    previousPins?: readonly Topic[];
    page?: number;
    limit?: number;
    category?: string;
    linuxDoFilter?: DiscourseFeedFilter;
  } = {}
): Promise<FeedResponse<string>> {
  const page =
    typeof options.page === 'number' && Number.isSafeInteger(options.page) && options.page >= 1 ? options.page : 1;
  const limit = options.limit || 30;
  const linuxDoFilter = options.linuxDoFilter || 'latest';
  const authenticated = options.linuxDoAccess?.authenticated === true;
  const cursorBinding = linuxDoFeedCursorBinding(options.linuxDoAccess, linuxDoFilter, options.category);
  const startCursor = decodeLinuxDoFeedCursor(options.cursor, page, limit, cursorBinding);
  const { seenIds, pinIds, pinnedIds, accessById, pageHistory } = startCursor;
  const initialKnownCount = seenIds.size + pinIds.size;
  const currentItems = new Map<string, Topic>();
  const topicUpdatesById = new Map<string, Topic>();
  let droppedCount = 0;
  let pins: Topic[] = [];
  let pinIndex: FeedResponse['pinIndex'];
  let fallbackPins: Map<string, Topic> | undefined;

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
    if (options.signal?.aborted) throw new RequestCanceledError();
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
      indexIncomplete,
      fallback,
      droppedCount: droppedInWindow
    } = await readLinuxDoFeedWindow({
      options,
      upstreamPage: scan.page,
      filter: linuxDoFilter,
      knownCategories: scan.categories,
      pinRead
    });
    if (indexIncomplete) {
      pinIndex = 'incomplete';
      fallbackPins = fallback;
    }
    // A later upstream window may contain a new restriction or an explicit unpin.
    if (fallbackPins?.size) {
      for (const [id, pin] of fallbackPins) {
        if (byId.has(id) || (pin.categoryId && categoryMap.get(pin.categoryId)?.accessRequirement))
          fallbackPins.delete(id);
      }
    }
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

    const upstreamHasNext = upstreamContinuation.kind === 'advances';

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

    if (!overflow && fullPageFingerprint && !isKnownCompletedPage) {
      appendHistory(pageHistory, fullPageFingerprint);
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

  for (const pin of fallbackPins?.values() ?? []) {
    if (alreadyListed(pin)) continue;
    pins.push(pin);
    pinIds.add(pin.id);
    recordTopicMetadata(pin);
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
  const result: FeedResponse<string> = {
    items,
    ...(pinIndex && { pinIndex }),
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
    hasRepeatedCursor: Boolean(nextCursor && nextCursor === options.cursor)
  });
}

export async function getLinuxDoCategories(options: LinuxDoOptions = {}): Promise<CategoriesResponse> {
  const data = await waitForCategoryData(options);
  const categories = discourseCategoryRows(data) ?? [];
  const result = {
    items: discourseCategories(data, 'linuxdo'),
    errors: {}
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-categories',
    candidateCount: categories.length,
    validCount: result.items.length,
    isExpectedEmpty: result.items.length === 0
  });
}

function topicBookmarkFields(data: Record<string, unknown>, topicId: string) {
  if (Array.isArray(data.bookmarks)) {
    let bookmarked = false;
    let bookmarkId: number | undefined;
    for (const entry of data.bookmarks) {
      if (
        !isRecord(entry) ||
        entry.bookmarkable_type !== 'Topic' ||
        String(discoursePostId(entry.bookmarkable_id)) !== topicId
      )
        continue;
      bookmarked = true;
      bookmarkId ??= discoursePostId(entry.id);
    }
    return bookmarkId ? { bookmarkId, bookmarked } : { bookmarked };
  }
  const bookmarkId = discoursePostId(data.bookmark_id);
  if (bookmarkId) return { bookmarkId, bookmarked: true };
  return typeof data.bookmarked === 'boolean' ? { bookmarked: data.bookmarked } : {};
}

function missingFloorCount(posts: readonly unknown[], start = 0) {
  let missing = 0;
  for (let i = start; i < posts.length; i++) {
    const post = posts[i];
    if (isRecord(post) && !discoursePostId(post.post_number)) missing++;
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

const topicReadDenial = /(?:不可|无权|没有权限)(?:查看|访问|阅读)(?:该|此|本)?主题(?:$|[\s，。！,.!])/u;

async function readTopicJson(id: string, options: LinuxDoOptions, target?: number | unknown[]) {
  const posts = Array.isArray(target);
  const suffix = posts ? '/posts' : target ? `/${target}` : '';
  try {
    return await fetchLinuxDoJson<Record<string, unknown>>(
      `/t/${encodeURIComponent(id)}${suffix}.json`,
      {
        ...(posts
          ? { 'post_ids[]': target.map(String) }
          : options.trackVisit
            ? { track_visit: 'true', forceLoad: 'true' }
            : {}),
        ...((target && !posts) || options.linuxDoAccess?.authenticated ? { include_raw: 'true' } : {})
      },
      options
    );
  } catch (error) {
    const accessRequirement = linuxDoAccessRequirementFromError(error);
    if (!accessRequirement || !(error instanceof Error)) throw error;
    // A batch or targeted floor can be denied independently. Only an explicit
    // topic read restriction can invalidate the opening from those responses.
    if (target && !topicReadDenial.test(accessRequirement.detail ?? '')) throw error;
    const restricted = annotateSourceDiagnosticSummary<TopicDetail>(
      {
        source: 'linuxdo',
        id,
        title: '受限帖子',
        isSummaryPlaceholder: true,
        author: '',
        url: `${BASE_URL}/t/${id}`,
        createdAt: '',
        contentHtml: accessRequirement.detail || error.message || accessRequirement.label,
        replies: [],
        replyCompleteness: 'complete',
        replyHasMore: false,
        replyNextPage: null,
        accessRequirement
      },
      {
        parserVariant: 'access-restricted-topic',
        candidateCount: 1,
        validCount: 1
      }
    );
    throw new RestrictedTopicError(restricted, error);
  }
}

async function topicData(id: string, options: LinuxDoOptions, targetFloor?: number) {
  const data = await readTopicJson(id, options, targetFloor);
  assertDiscourseTopicIdentity(data, id);
  if (options.expectPrivateMessage) assertPrivateTopic(data, id, options);
  return data;
}

export async function getLinuxDoTopic(
  id: string,
  options: LinuxDoOptions & { replyLimit?: number } = {}
): Promise<TopicDetail> {
  try {
    return await readLinuxDoTopic(id, options);
  } catch (error) {
    if (error instanceof RestrictedTopicError) return error.topic;
    throw error;
  }
}

async function readLinuxDoTopic(id: string, options: LinuxDoOptions & { replyLimit?: number }) {
  const data = await topicData(id, options);
  const {
    stream,
    embeddedPosts: posts,
    index,
    pending
  } = discourseReplyStream(data, id, options.pendingReplyDeletions);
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
  const firstPostFields = readPostFields(firstPost, polls, preparedDeletedOpening?.hasRenderableContent);
  if (!firstPostFields || discoursePostId(firstPostRecord?.post_number) !== 1) {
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
  const fill =
    index?.slots.length && (!index.complete || index.firstIndex !== 1)
      ? await fillEmbeddedReplyWindow(data, id, options, 0, replyLimit)
      : undefined;
  const recovered = fill?.page;
  const replies =
    recovered?.items ?? applyReplyDeletions(normalizeReplies(initialReplyPosts, topic.id), fill?.deletions);
  const totalPosts = index ? stream.length : (topic.replyCount || 0) + 1;
  const consumed = recovered
    ? (recovered.nextOffset ?? totalPosts - 1)
    : index?.firstIndex === 1
      ? Math.min(replyLimit, index.consumed)
      : 0;
  const replyHasMore = totalPosts > consumed + 1;
  const completePage = index?.complete && index.firstIndex === 1 && (!replyHasMore || consumed > 0);
  const boostFields = firstPostRecord && linuxDoBoostFields(firstPostRecord);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (options.signal?.aborted) {
    throw new RequestCanceledError();
  }
  const preparedContent =
    preparedDeletedOpening?.preparedContent ||
    prepareLinuxDoContent(firstPostFields.cookedHtml, polls, {
      role: 'opening',
      topicId: topic.id
    }).preparedContent;
  const result = {
    ...topic,
    ...(pending.length && { pendingReplyDeletions: pending, replyCount: totalPosts - 1 }),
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
    ...(boostFields && Object.keys(boostFields).length ? { siteExtension: boostFields } : {}),
    ...topicBookmarkFields(data, topic.id)
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-topic',
    candidateCount: posts.length,
    validCount: 1 + replies.length,
    missingFloorCount: missingFloorCount(posts, 1)
  });
}

async function fetchPosts(id: string, postIds: unknown[], options: LinuxDoOptions) {
  const data = await readTopicJson(id, options, postIds);
  return discoursePostStream(data).embeddedPosts;
}

export function linuxDoPrivateReadFloor(value: unknown) {
  return value === 0 || value === null ? 0 : discoursePostId(value);
}

export async function getLinuxDoConversationPage(
  id: string,
  options: LinuxDoOptions & { beforePostId?: string } = {}
): Promise<{
  topic: Topic;
  items: Reply[];
  olderCursor: string | null;
  lastReadPostNumber?: number;
  postIds: ReadonlySet<number>;
}> {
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
  return {
    topic: { ...topic, canCreatePost: linuxDoReplyPermission(data, options) },
    items,
    olderCursor: start > 0 ? ids[0]! : null,
    postIds: seen,
    lastReadPostNumber: linuxDoPrivateReadFloor(data.last_read_post_number)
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
      targetFloor = discoursePostId((matches[0] as Record<string, unknown>).post_number);
    }
    if (!Number.isSafeInteger(targetFloor) || targetFloor! <= 0) {
      throw new Error('linux.do 目标楼层不正确');
    }
    const data = await topicData(id, options, targetFloor);
    const { posts, positions, ...window } = discourseReplyWindow(data, limit, id, options.pendingReplyDeletions);
    const matchesTarget = (reply: Reply) =>
      targetCommentId === undefined ? reply.floor === targetFloor : reply.commentId === targetCommentId;
    const fill =
      window.completeness === 'partial'
        ? await fillEmbeddedReplyWindow(data, id, options, window.currentOffset, limit)
        : undefined;
    if (fill?.page?.items.some(matchesTarget)) return orientReplyWindow(fill.page, options.order);
    const items = applyReplyDeletions(normalizeReplies(posts, id), fill?.deletions);
    if (!items.some(matchesTarget) && !options.position.target.readingResume) {
      const error = new Error('linux.do 目标楼层未找到');
      throw fill?.deletions?.size ? withReplyDeletions(error, fill.deletions) : error;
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
    const page = await readLinuxDoStreamReplies(data, id, { ...options, order: 'oldest' }, position, limit);
    return { page };
  } catch (error) {
    if (options.signal?.aborted) throw new RequestCanceledError();
    if (
      error instanceof RequestCanceledError ||
      error instanceof RestrictedTopicError ||
      error instanceof LinuxDoCloudflareError ||
      (isRecord(error) && error.status === 401)
    )
      throw error;
    return { deletions: replyDeletionsFromError(error) };
  }
}

function confirmedDeletions(posts: unknown[], topicId: string, items?: Reply[]) {
  const changes = new Map<number, Reply | null>();
  for (const post of posts) {
    if (!isRecord(post) || (!post.deleted_at && post.user_deleted !== true)) continue;
    const id = discoursePostId(post.id);
    if (id) changes.set(id, !items && !post.deleted_at ? normalizePost(post, topicId) : null);
  }
  // A server-rendered deletion placeholder replaces the prior body.
  if (items && changes.size)
    for (const item of items) if (item.commentId && changes.has(item.commentId)) changes.set(item.commentId, item);
  return changes;
}

async function readLinuxDoStreamReplies(
  data: Awaited<ReturnType<typeof topicData>>,
  id: string,
  options: LinuxDoOptions & { order: ReplyOrder },
  position: Exclude<ReplyWindowPosition, { kind: 'target' }>,
  limit: number
): Promise<RepliesResponse> {
  const { stream, embeddedPosts, index } = discourseReplyStream(data, id, options.pendingReplyDeletions);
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
    if (!post.deleted_at) {
      if ((discoursePostId(post.post_number) ?? 0) <= 1) continue;
      if (typeof post.cooked !== 'string' && post.user_deleted !== true && !readPostFields(post, discoursePolls(post)))
        continue;
    }
    if (missing.delete(String(post.id))) posts.push(post);
  }
  if (missing.size) {
    let loaded: unknown[];
    try {
      loaded = await fetchPosts(
        id,
        postIds.filter((postId) => missing.has(String(postId))),
        options
      );
    } catch (error) {
      if (!(error instanceof Error) || error instanceof RequestCanceledError || error instanceof RestrictedTopicError)
        throw error;
      const deletions = confirmedDeletions(posts, id);
      throw deletions.size ? withReplyDeletions(error, deletions) : error;
    }
    if (loaded.some((post) => isRecord(post) && !belongsToDiscourseTopic(post, id)))
      throw new Error('Discourse 主题身份不一致');
    posts.push(...loaded);
  }
  const { covered, visiblePostIds } = discourseReplyCoverage(posts, postIds);
  const normalizedItems = normalizeReplies(posts, id);
  const items = discourseRepliesInStreamOrder(normalizedItems, visiblePostIds, options.order);
  const complete = covered === postIds.length && items.length === visiblePostIds.length;
  const deletions = confirmedDeletions(posts, id, items);
  // A sparse preview still requires the complete interval to advance its
  // cursor. A confirmed deletion is independent of gaps in other slots.
  if (position.kind === 'cursor' && position.requireComplete) {
    const ascending = options.order === 'oldest' ? items : [...items].reverse();
    if (!complete || ascending.some((item, i) => !item.floor || item.floor <= (ascending[i - 1]?.floor ?? 1))) {
      throw withReplyDeletions(new Error('Discourse 回复窗口不完整，请刷新后重试'), deletions);
    }
  }
  const deleted = [...deletions].flatMap(([id, placeholder]) => (placeholder ? [] : [id]));
  let partialReplyIds: number[] | undefined;
  if (!complete) {
    partialReplyIds = postIds.map(discoursePostId).filter((id): id is number => !!id && deletions.get(id) !== null);
    if (options.order === 'newest') partialReplyIds.reverse();
  }
  const result = {
    items,
    ...windowState,
    ...(partialReplyIds && { partialReplyIds }),
    ...(deleted.length && { deletedReplyIds: deleted }),
    ...(options.pendingReplyDeletions?.length && { excludedCommentIds: options.pendingReplyDeletions }),
    ...replyMetadata(data),
    completeness: complete ? ('complete' as const) : ('partial' as const)
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-replies',
    candidateCount: postIds.length,
    validCount: items.length,
    isExpectedEmpty: complete && items.length === 0,
    missingFloorCount: missingFloorCount(posts)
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
    missingFloorCount: missingFloorCount(posts)
  });
}
