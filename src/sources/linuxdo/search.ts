import { isCanceledRequest } from '@/platform/network/errors';
import { pagePosition } from '@/domain/forum/pagination';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { DiscourseTagOption, DiscourseUserOption, SearchResponse, SearchTopic } from '@/domain/forum/models';
import { isRecord, recordText } from '@/domain/shared/record';
import { parsedSearchPage } from '@/sources/searchResult';
import {
  discourseDisplayName,
  discourseOriginalPoster,
  discourseTagOptions,
  discourseUserOptions,
  discourseUsersById
} from '@/sources/discourse/model';
import { LINUXDO_SEARCH_URL, linuxDoAvatarUrl as avatarUrl, linuxDoRequestError } from './protocol';
import {
  categoryMapForTopics,
  fetchLinuxDoJson,
  linuxDoErrorText,
  normalizeTopic,
  type LinuxDoOptions
} from './reader';

export async function searchLinuxDoTags(
  options: LinuxDoOptions & {
    query?: string;
    categoryId?: string;
    limit?: number;
  } = {}
): Promise<DiscourseTagOption[]> {
  const limit = Math.min(8, Math.max(1, Math.floor(options.limit || 8)));
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    '/tags/filter/search',
    {
      q: options.query?.trim() || '',
      limit,
      ...(options.categoryId?.trim() ? { categoryId: options.categoryId.trim() } : {})
    },
    options
  );
  return discourseTagOptions(data.results);
}

export async function searchLinuxDoUsers(
  options: LinuxDoOptions & {
    term: string;
    categoryId?: string;
    limit?: number;
  }
): Promise<DiscourseUserOption[]> {
  const term = options.term.trim();
  if (!term) {
    return [];
  }
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    '/u/search/users',
    {
      term,
      include_groups: 'false',
      limit: options.limit || 20,
      ...(options.categoryId?.trim() ? { category_id: options.categoryId.trim() } : {})
    },
    options
  );
  return discourseUserOptions(data.users, avatarUrl);
}

async function linuxDoCsrfToken(options: LinuxDoOptions) {
  try {
    const data = await fetchLinuxDoJson<Record<string, unknown>>('/session/csrf.json', undefined, options);
    const token = typeof data.csrf === 'string' ? data.csrf.trim() : '';
    return token || undefined;
  } catch (error) {
    if (
      options.signal?.aborted ||
      isCanceledRequest(error) ||
      sourceErrorFromUnknown('linuxdo', error).kind === 'verification-required' ||
      (isRecord(error) && error.status === 429)
    )
      throw error;
    return undefined;
  }
}

function hasSearchError(value: unknown) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

async function topicsFromLinuxDoSearchData(data: Record<string, unknown>, options: LinuxDoOptions) {
  const grouped = isRecord(data.grouped_search_result) ? data.grouped_search_result : {};
  if ([grouped.error, data.error, data.errors, data.error_type].some(hasSearchError) || data.success === false) {
    const message = linuxDoErrorText(data).trim() || linuxDoErrorText(grouped).trim() || 'linux.do 搜索失败';
    throw linuxDoRequestError(message, 200, data);
  }
  const hasMore = Boolean(grouped.more_full_page_results);
  const posts = Array.isArray(data.posts) ? data.posts : undefined;
  const postIds = Array.isArray(grouped.post_ids) ? grouped.post_ids : undefined;
  const topics = Array.isArray(data.topics) ? data.topics : undefined;
  const omittedEmptyTopics = !Object.hasOwn(data, 'topics') && posts?.length === 0 && postIds?.length === 0 && !hasMore;
  if ((!topics && !omittedEmptyTopics) || (topics?.length === 0 && (posts?.length || postIds?.length))) {
    throw new Error('linux.do 搜索响应缺少主题列表');
  }
  const rows = topics ?? [];
  const users = discourseUsersById(data.users);
  const postsByTopicId = new Map<string, Record<string, unknown>>();
  for (const post of posts ?? []) {
    if (isRecord(post)) postsByTopicId.set(String(post.topic_id), post);
  }
  const categoryMap = await categoryMapForTopics(data, rows, options);
  const items: SearchTopic[] = [];
  for (const topic of rows) {
    if (!isRecord(topic)) continue;
    const post = postsByTopicId.get(String(topic.id));
    const postNumber = Number(post?.post_number);
    const authorData = discourseOriginalPoster(topic, users) || (postNumber === 1 ? post : undefined);
    const blurb = typeof post?.blurb === 'string' && post.blurb.trim() ? post.blurb : '';
    const normalized = normalizeTopic(blurb ? { ...topic, excerpt: blurb } : topic, categoryMap, authorData);
    if (!normalized) continue;
    if (post && postNumber > 1) {
      const author = discourseDisplayName(post) || recordText(post, 'username');
      const authorAvatar = avatarUrl(post.avatar_template);
      if (author || authorAvatar) {
        items.push({ ...normalized, matchedReplyAuthor: { author, authorAvatar } });
        continue;
      }
    }
    items.push(normalized);
  }
  return { items, candidateCount: rows.length, hasMore };
}

export async function searchLinuxDo(
  query: string,
  options: LinuxDoOptions & { page?: number } = {}
): Promise<SearchResponse> {
  const page = options.page ?? 1;
  const cleanQuery = query.trim();
  if (options.linuxDoAccess?.authenticated !== true) {
    throw Object.assign(new Error('linux.do 匿名搜索由外部浏览器提供'), {
      kind: 'login-required' as const,
      loginRequired: true,
      reason: 'login-required',
      source: 'linuxdo' as const
    });
  }
  if (!pagePosition(page)) return { items: [], hasMore: false, nextPage: null };
  const searchReferer = `${LINUXDO_SEARCH_URL}?expanded=true&q=${encodeURIComponent(cleanQuery)}`;
  const data = await fetchLinuxDoJson<Record<string, unknown>>(LINUXDO_SEARCH_URL, { q: cleanQuery, page }, options, {
    referer: searchReferer,
    csrfToken: await linuxDoCsrfToken(options),
    requireObject: true
  });
  const { items, candidateCount, hasMore } = await topicsFromLinuxDoSearchData(data, options);
  return parsedSearchPage('discourse-search', candidateCount, {
    items,
    ...(page === 1 && !candidateCount && !hasMore ? { noMatches: true } : {}),
    nextPage: candidateCount && hasMore ? page + 1 : null
  });
}

export async function searchLinuxDoSemantic(query: string, options: LinuxDoOptions = {}): Promise<SearchResponse> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return parsedSearchPage('discourse-ai-search', 0, { items: [], nextPage: null });
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    '/discourse-ai/embeddings/semantic-search',
    {
      q: cleanQuery
    },
    options,
    { referer: `${LINUXDO_SEARCH_URL}?expanded=true&q=${encodeURIComponent(cleanQuery)}`, requireObject: true }
  );
  const { items, candidateCount } = await topicsFromLinuxDoSearchData(data, options);
  return parsedSearchPage(
    'discourse-ai-search',
    candidateCount,
    { items: items.map((topic) => ({ ...topic, isAiGenerated: true })), nextPage: null },
    '无法解析 AI 搜索结果，请重试'
  );
}
