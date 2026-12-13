import { withDefaultBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import type {
  DiscourseTagOption,
  DiscourseUserOption,
  LinuxDoSearchContinuation,
  SearchResponse,
  SearchTopic
} from '@/domain/forum/models';
import { isRecord, recordText, textContentFromHtml, textExcerptFromPlainText } from '@/domain/forum/html';
import { stripDiscourseCalloutMarkersFromExcerpt } from '@/domain/forum/callouts';
import {
  annotateSourceDiagnosticSummary,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  discourseDisplayName,
  discourseOriginalPoster,
  discourseTagOptions,
  discourseUserOptions,
  discourseUsersById
} from '@/sources/discourse/model';
import { LINUXDO_BASE_URL as BASE_URL, linuxDoAvatarUrl as avatarUrl, linuxDoRequestError } from './protocol';
import {
  categoryMapForTopics,
  fetchLinuxDoJson,
  linuxDoErrorText,
  normalizeTopic,
  type LinuxDoOptions
} from './reader';

type LinuxDoSearchOptions = LinuxDoOptions & {
  limit?: number;
  page?: number;
  continuation?: LinuxDoSearchContinuation;
};

export async function searchLinuxDoTags(
  options: LinuxDoOptions & {
    query?: string;
    categoryId?: string;
    limit?: number;
  } = {}
): Promise<DiscourseTagOption[]> {
  options = withDefaultBrowserFetchIntent(options, 'search', 'foreground');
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
  options = withDefaultBrowserFetchIntent(options, 'search', 'foreground');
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
      (typeof error === 'object' && error !== null && 'status' in error && error.status === 429)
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

async function topicsFromLinuxDoSearchData(
  data: Record<string, unknown>,
  options: LinuxDoOptions
): Promise<{ items: SearchTopic[]; rawItems: (SearchTopic | null)[]; hasMore: boolean }> {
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
  const rawItems = rows.map<SearchTopic | null>((topic) => {
    if (!isRecord(topic)) return null;
    const post = postsByTopicId.get(String(topic.id));
    const postNumber = Number(post?.post_number);
    const authorData = discourseOriginalPoster(topic, users) || (postNumber === 1 ? post : undefined);
    const blurb = typeof post?.blurb === 'string' && post.blurb.trim() ? post.blurb : '';
    // A search blurb uses the same HTML conversion as a topic excerpt.
    const useBlurb = blurb && (topic.excerpt == null || typeof topic.excerpt === 'string');
    const normalized = normalizeTopic(useBlurb ? { ...topic, excerpt: blurb } : topic, categoryMap, authorData);
    if (!normalized) return null;
    if (!useBlurb)
      normalized.excerpt = textExcerptFromPlainText(
        stripDiscourseCalloutMarkersFromExcerpt(blurb ? textContentFromHtml(blurb) : normalized.excerpt)
      );
    if (!post || !(postNumber > 1)) return normalized;
    const author = discourseDisplayName(post) || recordText(post, 'username');
    const authorAvatar = avatarUrl(post.avatar_template);
    return author || authorAvatar ? { ...normalized, matchedReplyAuthor: { author, authorAvatar } } : normalized;
  });
  const items = rawItems.filter((topic): topic is SearchTopic => topic !== null);
  const result = { items, rawItems, hasMore };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-search-page',
    candidateCount: rows.length,
    validCount: items.length,
    droppedCount: Math.max(0, rows.length - items.length),
    isExpectedEmpty: rows.length === 0
  });
}

export async function searchLinuxDo(query: string, options: LinuxDoSearchOptions = {}): Promise<SearchResponse> {
  options = withDefaultBrowserFetchIntent(options, 'search', 'foreground');
  const limit = options.limit || 30;
  const page = options.page || 1;
  const cleanQuery = query.trim();
  if (options.linuxDoAccess?.authenticated !== true) {
    throw Object.assign(new Error('linux.do 匿名搜索由外部浏览器提供'), {
      kind: 'login-required' as const,
      loginRequired: true,
      reason: 'login-required',
      source: 'linuxdo' as const
    });
  }
  const searchReferer = `${BASE_URL}/search?expanded=true&q=${encodeURIComponent(cleanQuery)}`;
  const start = Math.max(0, Math.floor((page - 1) * limit));
  const needed = Math.floor(Math.max(0, (page - 1) * limit) + limit) - start;
  let originPage = options.continuation?.page ?? 1;
  let skip = options.continuation?.offset ?? start;
  let bufferedPage = options.continuation?.bufferedPage;
  let csrfRequest: ReturnType<typeof linuxDoCsrfToken> | undefined;
  let continuation: LinuxDoSearchContinuation | undefined;
  let consumed = 0;
  let noMatches = false;
  const items: SearchTopic[] = [];
  while (Number.isFinite(needed) && consumed < needed) {
    const result =
      bufferedPage ??
      (await topicsFromLinuxDoSearchData(
        await fetchLinuxDoJson<Record<string, unknown>>('/search', { q: cleanQuery, page: originPage }, options, {
          referer: searchReferer,
          csrfToken: await (csrfRequest ??= linuxDoCsrfToken(options)),
          requireObject: true
        }),
        options
      ));
    bufferedPage = undefined;
    const { rawItems, hasMore } = result;
    if (!rawItems.length) {
      noMatches = page === 1 && originPage === 1 && !hasMore;
      break;
    }
    const offset = Math.min(rawItems.length, skip);
    skip -= offset;
    const end = Math.min(rawItems.length, offset + needed - consumed);
    const selected = rawItems.slice(offset, end);
    consumed += selected.length;
    items.push(...selected.filter((topic): topic is SearchTopic => topic !== null));
    if (consumed === needed) {
      if (end < rawItems.length) continuation = { page: originPage, offset: end, bufferedPage: { rawItems, hasMore } };
      else if (hasMore) continuation = { page: originPage + 1, offset: 0 };
      break;
    }
    if (!hasMore) break;
    originPage++;
  }
  const result: SearchResponse = {
    items,
    errors: {},
    ...(noMatches ? { noMatches: true } : {}),
    hasMore: continuation !== undefined,
    nextPage: continuation ? page + 1 : null,
    ...(continuation ? { continuation } : {})
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-search',
    candidateCount: consumed,
    validCount: items.length,
    droppedCount: consumed - items.length,
    isExpectedEmpty: consumed === 0,
    hasRepeatedCursor: result.nextPage === page
  });
}

export async function searchLinuxDoSemantic(query: string, options: LinuxDoOptions = {}): Promise<SearchResponse> {
  options = withDefaultBrowserFetchIntent(options, 'search', 'foreground');
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return annotateSourceDiagnosticSummary(
      { items: [], errors: {}, hasMore: false, nextPage: null },
      {
        parserVariant: 'discourse-ai-search',
        candidateCount: 0,
        validCount: 0,
        droppedCount: 0,
        isExpectedEmpty: true
      }
    );
  }
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    '/discourse-ai/embeddings/semantic-search',
    {
      q: cleanQuery
    },
    options,
    { referer: `${BASE_URL}/search?expanded=true&q=${encodeURIComponent(cleanQuery)}`, requireObject: true }
  );
  const parsed = await topicsFromLinuxDoSearchData(data, options);
  const items = parsed.items.map((topic) => ({ ...topic, isAiGenerated: true }));
  const summary = sourceDiagnosticSummary(parsed);
  return annotateSourceDiagnosticSummary(
    { items, errors: {}, hasMore: false, nextPage: null },
    {
      parserVariant: 'discourse-ai-search',
      candidateCount: summary?.candidateCount || items.length,
      validCount: items.length,
      droppedCount: summary?.droppedCount || 0,
      isExpectedEmpty: summary?.isExpectedEmpty === true
    }
  );
}
