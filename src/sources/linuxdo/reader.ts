import { positiveNumber } from '@/domain/forum/numericValues';
import { LINUX_DO_FEED_PAGE_SIZE } from '@/domain/forum/feedOptions';
import { discourseTopicPath } from '@/domain/forum/topicLinkIdentity.cjs';
import {
  withBrowserFetchIntent,
  withDefaultBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';
import {
  fetchWithTimeout,
  readTextResponse,
  RequestCanceledError,
  withAbortableTimeout,
  type RequestOptions
} from '@/platform/network/request';
import type { CategoriesResponse, Topic } from '@/domain/forum/models';
import { textContentFromHtml } from '@/domain/forum/html';
import { isRecord, recordText } from '@/domain/shared/record';
import { accessRequirementFromObject, accessRequirementFromText } from '@/domain/forum/accessRequirements';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { parseHttpDate } from '@/platform/network/httpDate';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import {
  LINUXDO_BASE_URL as BASE_URL,
  LINUXDO_UNCATEGORIZED_CATEGORY_NAME as UNCATEGORIZED_CATEGORY_NAME,
  linuxDoAvatarUrl as avatarUrl,
  linuxDoRequestError,
  linuxDoUserUrl as userUrl,
  preferredLinuxDoAccessRequirement
} from './protocol';
import { discourseEmojiUrlMapFromData } from '@/sources/discourse/reactions';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import {
  discourseCategories,
  discourseCategoryIdentity,
  discourseCategoryRows,
  discourseDisplayName,
  discourseTopicFields
} from '@/sources/discourse/model';
import { discourseReadingFromJson } from '@/domain/forum/discourseReading';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { AGGREGATE_SOURCE_BUDGET_MS } from '@/sources/readContract';

export const LIST_PAGE_SIZE = LINUX_DO_FEED_PAGE_SIZE;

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

export function isCurrentReader(options: LinuxDoOptions) {
  return !options.signal?.aborted && options.linuxDoAccess?.isCurrent?.() !== false;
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

export type LinuxDoCategoryMap = ReadonlyMap<
  string,
  {
    readonly name: string;
    readonly slug?: string;
    readonly parentId?: string;
    readonly minPostLength?: number;
    readonly accessRequirement?: Topic['accessRequirement'];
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

export function categoryMapFromData(data: unknown, cached?: LinuxDoCategoryMap, supplied?: LinuxDoCategoryMap) {
  const map = new Map(cached);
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

export async function readCategoryMap(options: LinuxDoOptions): Promise<LinuxDoCategoryMap> {
  const cache = activateCategoryCacheScope(options);
  const data = await waitForCategoryData(options);
  return cache?.state.kind === 'ready' ? cache.state.map : categoryMapFromData(data);
}

export function categoryPinPath(category: string, categoryMap: LinuxDoCategoryMap) {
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
  categoryMap: LinuxDoCategoryMap = new Map(),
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

let emojiUrlCache: DiscourseEmojiUrlMap | undefined;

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
