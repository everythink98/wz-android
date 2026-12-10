import { mergeTopics } from '@/domain/forum/feed';
import {
  withBrowserFetchIntent,
  withDefaultBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import type { NodeSeekSearchFilter } from '@/domain/forum/searchFilters';
import { NodeSeekReplySearchIncomplete } from '@/domain/forum/replySearchContinuation';
import type {
  Category,
  FeedResponse,
  NodeSeekFeedFilter,
  RepliesResponse,
  ReplyLocationTarget,
  ReplyOrder,
  ReplyWindowPosition,
  SearchResponse,
  TopicPoll,
  UserIdentity,
  UserDetails,
  UserReference
} from '@/domain/forum/models';
import { elementText, isRecord, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import { accessRequirementFromText } from '@/domain/forum/accessRequirements';
import {
  NODESEEK_BASE_URL,
  NODESEEK_FLOORS_PER_PAGE,
  NODESEEK_SEARCH_REJECTION_SELECTOR,
  arrayField,
  assertNodeSeekTopicIdentity,
  throwIfNodeSeekChallenge,
  lastNodeSeekPostPage,
  nextNodeSeekListPage,
  nextNodeSeekPostPage,
  nodeSeekEmbeddedPostPageCount,
  nodeSeekEmbeddedUserId,
  nodeSeekPositiveId,
  nodeSeekTopicPagePath,
  nodeSeekTopicUrl,
  optionalBoolean,
  optionalInteger,
  optionalNonNegativeInteger,
  parseNodeSeekPageDocument,
  requireNodeSeekTopicEvidence,
  resolvedNodeSeekPostPage,
  withNodeSeekReplyPagination,
  type NodeSeekPageDocument
} from './protocol';
import {
  embeddedTopics,
  isIncompleteNodeSeekSearchPage,
  listPath,
  mergeNodeSeekCategories,
  mergeRenderedTopicsWithEmbedded,
  nextSearchPath,
  normalizeCategories,
  nodeSeekListRows,
  parseHtmlCategories,
  parseHtmlTopics,
  parseNodeSeekSearchTopics,
  nodeSeekCarouselTopics,
  searchPath
} from './feedParser';
import {
  extractNodeSeekVoteIds,
  matchingEmbeddedNodeSeekReply,
  mergeNodeSeekPolls,
  mergeRenderedNodeSeekReply,
  mergeRenderedNodeSeekTopic,
  normalizePostData,
  normalizeReplies,
  parseRenderedNodeSeekTopicHtml,
  prepareNodeSeekForumContent,
  withNodeSeekFallbackFloors
} from './topicParser';
import {
  isNodeSeekLoggedOutRoot,
  nodeSeekCurrentUserFromConfig,
  parseNodeSeekCurrentUserRoot,
  parseNodeSeekUserIdentity,
  parseNodeSeekUserDetails,
  parseNodeSeekUserTopics,
  parseNodeSeekUserReplies,
  parseNodeSeekUserReference
} from './userParser';
import { NODESEEK_VOTE_API_HEADERS, normalizeNodeSeekVoteInfo } from './polls';
import {
  annotateSourceDiagnosticSummary,
  copySourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  acceptForumReadResponse,
  proveForumReadResponse,
  rejectForumReadResponse
} from '@/sources/forumSourceReadAttempt';
import { orientReplyWindow } from '@/sources/replyWindows';

const BASE_URL = NODESEEK_BASE_URL;
const NODESEEK_READ_TIMEOUT_MS = 30000;

export interface NodeSeekOptions {
  authenticated?: boolean;
  fetcher?: Fetcher;
  nodeSeekUserAgent?: string;
  cursor?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  browserFetchIntent?: BrowserFetchIntent;
  verification?: { userId: string; commentId?: number };
}

async function readNodeSeekPollsFromVoteLinks(
  ids: readonly string[],
  options: NodeSeekOptions,
  knownPolls: readonly TopicPoll[] = []
) {
  const knownIds = new Set(knownPolls.map((poll) => poll.id).filter(Boolean));
  const missingIds = [...new Set(ids)].filter((id) => !knownIds.has(id));
  if (!missingIds.length) {
    return { partialErrorCount: 0, polls: undefined };
  }
  let partialErrorCount = 0;
  const polls = (
    await Promise.all(
      missingIds.map(async (id) => {
        try {
          const { response, text } = await fetchNodeSeekTextResult(
            `/api/vote/info/${encodeURIComponent(id)}`,
            options,
            NODESEEK_VOTE_API_HEADERS
          );
          return await proveForumReadResponse(response, () => {
            const poll = normalizeNodeSeekVoteInfo(parseNodeSeekJsonText(text), id);
            if (!poll || poll.id !== id) throw new Error('NodeSeek 未返回对应投票');
            return poll;
          });
        } catch {
          if (options.signal?.aborted) throw new RequestCanceledError();
          partialErrorCount += 1;
          return null;
        }
      })
    )
  ).filter((poll): poll is TopicPoll => Boolean(poll));
  return {
    partialErrorCount,
    polls: polls.length ? polls : undefined
  };
}

async function readNodeSeekPollsForOwners(
  owners: readonly { contentHtml: string; polls?: readonly TopicPoll[] }[],
  options: NodeSeekOptions,
  requested: 'all' | 'opening' | readonly string[] = 'all'
) {
  const knownPolls = mergeNodeSeekPolls(...owners.map((owner) => owner.polls));
  const pollIdsByOwner = owners.map((owner) => extractNodeSeekVoteIds(owner.contentHtml));
  const ids =
    requested === 'opening' ? (pollIdsByOwner[0] ?? []) : requested === 'all' ? pollIdsByOwner.flat() : requested;
  const loaded = await readNodeSeekPollsFromVoteLinks(ids, options, knownPolls);
  const pollsById = new Map(
    (mergeNodeSeekPolls(knownPolls, loaded.polls) || []).flatMap((poll) => (poll.id ? [[poll.id, poll] as const] : []))
  );
  return {
    pendingIds: [...new Set(requested === 'opening' ? pollIdsByOwner.slice(1).flat() : ids)].filter(
      (id) => !pollsById.has(id)
    ),
    partialErrorCount: loaded.partialErrorCount,
    pollsByOwner: owners.map((owner, index) => {
      const linked = (pollIdsByOwner[index] || []).flatMap((id) => {
        const poll = pollsById.get(id);
        return poll ? [poll] : [];
      });
      return mergeNodeSeekPolls(owner.polls, linked);
    })
  };
}

function prepareNodeSeekRepliesWithPolls(
  replies: readonly RepliesResponse['items'][number][],
  pollsByOwner: readonly (TopicPoll[] | undefined)[]
) {
  return replies.map((reply, index) => {
    const polls = pollsByOwner[index];
    if (!polls?.length) return reply;
    const preparedContent = prepareNodeSeekForumContent(reply.contentHtml, { polls, role: 'reply' });
    return { ...reply, contentHtml: preparedContent.contentHtml, polls, preparedContent };
  });
}

export async function fetchNodeSeekTextResult(
  path: string,
  options: NodeSeekOptions = {},
  requestHeaders: Record<string, string> = {},
  bodyReadyTrace?: DiagnosticTrace
) {
  const requestOptions = { ...options, timeoutMs: options.timeoutMs ?? NODESEEK_READ_TIMEOUT_MS };
  const headers: HeadersInit = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.7',
    Referer: BASE_URL,
    'User-Agent': await resolveWebViewUserAgent(
      new Headers(requestHeaders).get('User-Agent') || options.nodeSeekUserAgent,
      options.signal
    ),
    ...requestHeaders
  };
  const response = await fetchWithTimeout(
    `${BASE_URL}${path}`,
    withBrowserFetchIntent(
      {
        headers
      },
      requestOptions.browserFetchIntent || { owner: 'feed', priority: 'foreground' }
    ),
    requestOptions
  );
  const text = await response.text();
  if (bodyReadyTrace) markDiagnosticStage(bodyReadyTrace, 'parse', { source: 'nodeseek', state: 'body-ready' });
  const pageDocument =
    /html/i.test(response.headers.get('content-type') || '') || /^\s*</.test(text)
      ? parseNodeSeekPageDocument(text, response)
      : undefined;
  throwIfNodeSeekChallenge(response, text, `${BASE_URL}${path}`, pageDocument);
  if (path.startsWith('/search?')) {
    const message = nodeSeekSearchRejectionMessage(response, text, pageDocument);
    if (message) {
      rejectForumReadResponse(response);
      throw Object.assign(new Error(message), { status: response.status });
    }
  }
  if (!response.ok && requestOptions.browserFetchIntent?.owner === 'account') {
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.ok && (response.status === 403 || response.status === 404) && accessRequirementFromText(text)) {
    return { pageDocument, response, responseUrl: response.url, text };
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return { pageDocument, response, responseUrl: response.url, text };
}

function nodeSeekSearchRejectionMessage(response: Response, text: string, pageDocument?: NodeSeekPageDocument) {
  if (/^\s*\{/.test(text)) {
    try {
      const data: unknown = JSON.parse(text);
      if (isRecord(data) && data.success === false && typeof data.message === 'string') return data.message.trim();
    } catch {
      // Unrecognized content still goes through the HTTP and completeness checks.
    }
    return '';
  }
  if (response.ok || response.status === 404) {
    return elementText(pageDocument?.root.querySelector(NODESEEK_SEARCH_REJECTION_SELECTOR));
  }
  return '';
}

export async function fetchNodeSeekJson(
  path: string,
  options: NodeSeekOptions = {},
  requestHeaders: Record<string, string> = {}
) {
  const { response, text } = await fetchNodeSeekTextResult(path, options, requestHeaders);
  return proveForumReadResponse(response, () => parseNodeSeekJsonText(text));
}

function parseNodeSeekJsonText(text: string): unknown {
  try {
    return JSON.parse(extractNodeSeekJsonText(text));
  } catch {
    throw new Error('NodeSeek 数据解析失败');
  }
}

function extractNodeSeekJsonText(text: string) {
  const trimmed = text.trim();
  if (!/^</.test(trimmed)) {
    return trimmed;
  }
  const root = parseHtml(trimmed);
  const preText = elementText(root.querySelector('pre')).trim();
  if (preText) {
    return preText;
  }
  return elementText(root.querySelector('body')).trim() || trimmed;
}

export async function getNodeSeekFeed(
  options: NodeSeekOptions & {
    page?: number;
    category?: string;
    feedFilter?: NodeSeekFeedFilter;
  } = {}
): Promise<FeedResponse> {
  const requestOptions = withDefaultBrowserFetchIntent(options, 'feed', 'foreground');
  const page = options.page || 1;
  const feedFilter = options.feedFilter || (options.category ? 'replyTime' : 'postTime');
  const {
    pageDocument,
    response,
    text: html
  } = await fetchNodeSeekTextResult(listPath(page, options.category, feedFilter), requestOptions);
  const document = pageDocument ?? parseNodeSeekPageDocument(html);
  const embedded = document.embedded;
  const rows = nodeSeekListRows(document);
  const renderedItems = parseHtmlTopics(document, rows);
  const upstreamItems = embedded ? embeddedTopics(embedded) : [];
  const useRendered = renderedItems.length > 0 || Boolean(rows);
  const items = useRendered ? mergeRenderedTopicsWithEmbedded(renderedItems, upstreamItems) : upstreamItems;
  const carouselTopics = page === 1 && useRendered ? mergeTopics([], nodeSeekCarouselTopics(document)) : [];
  const filtered = options.category
    ? items.filter(
        (item) => !item.categoryId || item.categoryId === options.category || item.category === options.category
      )
    : items;
  const nextPage = nextNodeSeekListPage(document, page);
  const hasMore = Boolean(nextPage);
  const result = {
    items: mergeTopics([], filtered),
    ...(carouselTopics.length ? { carouselTopics } : {}),
    errors: {},
    hasMore,
    nextPage: nextPage || null
  };
  const embeddedCandidateCount = embedded
    ? arrayField(embedded.rotateTopics).length +
      arrayField(embedded.topicList).length +
      arrayField(embedded.posts).length
    : 0;
  const candidateCount =
    rows?.length ??
    (useRendered
      ? Math.max(
          (html.match(/<li\b[^>]*\bpost-list-item\b/gi) || []).length,
          (html.match(/<a\b[^>]*href=["'][^"']*post-/gi) || []).length
        )
      : embeddedCandidateCount);
  const parsed = annotateSourceDiagnosticSummary(result, {
    parserVariant: useRendered ? 'rendered-list' : 'embedded-list',
    candidateCount,
    validCount: result.items.length,
    droppedCount: Math.max(0, candidateCount - result.items.length),
    isExpectedEmpty: candidateCount === 0 && (page > 1 || Boolean(options.category)),
    isParseEmpty: page === 1 && !options.category && candidateCount === 0,
    hasRepeatedCursor: Boolean(nextPage && nextPage === page)
  });
  if (page === 1 && !options.category && candidateCount === 0) {
    rejectForumReadResponse(response);
  } else {
    acceptForumReadResponse(response);
  }
  return parsed;
}

export async function getNodeSeekCategories(options: NodeSeekOptions = {}) {
  const requestOptions = withDefaultBrowserFetchIntent(options, 'feed', 'foreground');
  const { pageDocument, response, text: html } = await fetchNodeSeekTextResult('/', requestOptions);
  const document = pageDocument ?? parseNodeSeekPageDocument(html);
  const embedded = document.embedded;
  const embeddedCategories = embedded ? normalizeCategories(embedded) : ([] as Category[]);
  const htmlCategories = parseHtmlCategories(document);
  const result = {
    items: mergeNodeSeekCategories([...embeddedCategories, ...htmlCategories]),
    errors: {}
  };
  const candidateCount = embeddedCategories.length
    ? arrayField(embedded?.allCategory).length
    : (html.match(/<a\b[^>]*href=["'][^"']*\/categories\//gi) || []).length;
  const parsed = annotateSourceDiagnosticSummary(result, {
    parserVariant: embeddedCategories.length ? 'embedded-categories' : 'rendered-categories',
    candidateCount,
    validCount: result.items.length,
    droppedCount: Math.max(0, candidateCount - result.items.length),
    isParseEmpty: candidateCount === 0
  });
  if (candidateCount === 0) {
    rejectForumReadResponse(response);
  } else {
    acceptForumReadResponse(response);
  }
  return parsed;
}

async function fetchTopicHtml(id: string, page: number, options: NodeSeekOptions, trace?: DiagnosticTrace) {
  const result = await fetchNodeSeekTextResult(
    nodeSeekTopicPagePath(id, page),
    withDefaultBrowserFetchIntent(options, 'topic', 'foreground'),
    options.verification ? { 'Cache-Control': 'no-cache, no-store' } : {},
    trace
  );
  const pageDocument = result.pageDocument || parseNodeSeekPageDocument(result.text);
  if (options.verification) {
    const { userId } = options.verification;
    requireNodeSeekTopicEvidence(pageDocument, id, page, result.responseUrl);
    const account = pageDocument.embedded?.user;
    const embeddedId = isRecord(account) ? nodeSeekEmbeddedUserId(account) : undefined;
    const header = pageDocument.root.querySelector('#nsk-header, body > header, body > nav');
    const headerId = header ? parseNodeSeekCurrentUserRoot(header)?.id : undefined;
    if (
      !options.authenticated ||
      !result.response.ok ||
      (embeddedId !== userId && headerId !== userId) ||
      (account !== undefined && embeddedId !== userId) ||
      (headerId && headerId !== userId) ||
      isNodeSeekLoggedOutRoot(pageDocument.root, result.responseUrl)
    )
      throw new Error('NodeSeek 未确认此页面属于当前账号');
  } else {
    assertNodeSeekTopicIdentity(pageDocument, id, result.responseUrl);
  }
  return { ...result, pageDocument };
}

async function fetchTopicPageData(id: string, page: number, options: NodeSeekOptions) {
  const { pageDocument, response, responseUrl, text: html } = await fetchTopicHtml(id, page, options);
  const embedded = pageDocument.embedded;
  const postData = embedded && isRecord(embedded.postData) ? embedded.postData : null;
  const rendered = parseRenderedNodeSeekTopicHtml(pageDocument, id, Number.MAX_SAFE_INTEGER, page);
  if (!postData && !rendered) {
    rejectForumReadResponse(response);
    throw new Error('NodeSeek 主题解析失败');
  }
  acceptForumReadResponse(response);
  return {
    html,
    pageDocument,
    postData,
    rendered,
    resolvedPage: resolvedNodeSeekPostPage(pageDocument, id, responseUrl)
  };
}

function prepareNodeSeekOpeningContent(
  topic: ReturnType<typeof mergeRenderedNodeSeekTopic>,
  polls?: TopicPoll[],
  trace?: DiagnosticTrace
) {
  if (trace) markDiagnosticStage(trace, 'parse', { source: 'nodeseek', state: 'source-parsed' });
  const preparedContent = prepareNodeSeekForumContent(topic.contentHtml, {
    polls,
    role: 'opening',
    topicId: topic.id
  });
  if (trace) {
    markDiagnosticStage(trace, 'parse', {
      source: 'nodeseek',
      state: 'content-plan-ready',
      plannedRowCount: preparedContent.contentPlan.rows.length,
      networkMediaCount: preparedContent.contentPlan.previewImages.length
    });
  }
  return {
    ...topic,
    contentHtml: preparedContent.contentHtml,
    preparedContent,
    ...(polls ? { polls } : {})
  };
}

export async function getNodeSeekTopic(
  id: string,
  options: NodeSeekOptions & { replyLimit?: number; deferReplyPolls?: boolean } = {},
  trace?: DiagnosticTrace
) {
  const requestOptions = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const { pageDocument, response, responseUrl } = await fetchTopicHtml(id, 1, requestOptions, trace);
  const documentUrl = responseUrl || nodeSeekTopicUrl(id);
  const embedded = pageDocument.embedded;
  const postData = embedded && isRecord(embedded.postData) ? embedded.postData : null;
  const isAdmin = isRecord(embedded?.user) && optionalBoolean(embedded.user.isAdmin) === true;
  const rendered = parseRenderedNodeSeekTopicHtml(pageDocument, id, options.replyLimit || 30);
  const embeddedTopic = postData
    ? normalizePostData(
        postData,
        id,
        nodeSeekTopicUrl(id),
        options.replyLimit || 30,
        rendered ?? undefined,
        Boolean(nextNodeSeekPostPage(pageDocument, id)),
        isAdmin
      )
    : undefined;
  let topic = rendered ? mergeRenderedNodeSeekTopic(rendered, embeddedTopic) : embeddedTopic;
  if (!topic) {
    rejectForumReadResponse(response);
    throw new Error('NodeSeek 主题解析失败');
  }
  const verifiedCommentId = options.verification?.commentId;
  if (options.verification && verifiedCommentId === undefined) {
    if (typeof postData?.collected !== 'boolean') throw new Error('NodeSeek 未返回原站收藏状态');
    topic = {
      ...topic,
      collected: postData.collected,
      collectionCount: optionalNonNegativeInteger(postData.collectionCount)
    };
  }
  if (verifiedCommentId !== undefined) {
    const bodyId = embeddedTopic?.commentId;
    const renderedId = rendered?.commentId;
    if (
      (bodyId && bodyId !== verifiedCommentId) ||
      (renderedId && renderedId !== verifiedCommentId) ||
      (bodyId !== verifiedCommentId && renderedId !== verifiedCommentId)
    )
      throw new Error('NodeSeek 未确认原主题主楼');
    const verified =
      renderedId === verifiedCommentId && rendered
        ? mergeRenderedNodeSeekTopic(rendered, bodyId === verifiedCommentId ? embeddedTopic : undefined)
        : embeddedTopic!;
    topic = {
      ...topic,
      upvoted: verified.upvoted,
      liked: verified.liked,
      disliked: verified.disliked,
      upvoteCount: verified.upvoteCount,
      likeCount: verified.likeCount,
      dislikeCount: verified.dislikeCount
    };
  }
  const pollOwners = await readNodeSeekPollsForOwners(
    [topic, ...topic.replies],
    requestOptions,
    options.deferReplyPolls ? 'opening' : 'all'
  );
  const replies = prepareNodeSeekRepliesWithPolls(topic.replies, pollOwners.pollsByOwner.slice(1));
  const preparedTopic = prepareNodeSeekOpeningContent({ ...topic, replies }, pollOwners.pollsByOwner[0], trace);
  const paged = withNodeSeekReplyPagination(preparedTopic, pageDocument, id, 1);
  const comments = postData ? arrayField(postData.comments) : [];
  const replyCandidates = Math.max(rendered?.replies.length ?? 0, comments.length - 1);
  const renderedReplies = rendered?.replies.length ? rendered.replies : undefined;
  const replyComments = comments.slice(1);
  const confirmedFloors = renderedReplies
    ? renderedReplies.flatMap((reply) => (reply.floor === undefined ? [] : [reply.floor]))
    : replyComments.flatMap((comment) => {
        const floor = isRecord(comment) ? optionalInteger(comment.floorIndex ?? comment.floor) : undefined;
        return floor === undefined ? [] : [floor];
      });
  const missingFloorCount = renderedReplies
    ? renderedReplies.filter((reply) => !reply.floor).length
    : replyComments.filter(
        (comment) => isRecord(comment) && optionalInteger(comment.floorIndex ?? comment.floor) === undefined
      ).length;
  const result = {
    ...paged,
    ...(options.deferReplyPolls && pollOwners.pendingIds.length ? { nodeSeekReplyPollIds: pollOwners.pendingIds } : {}),
    replyWatermark: confirmedNodeSeekWatermark(
      {
        items: paged.replies,
        confirmedFloors,
        currentPage: 1,
        resolvedPageConfirmed: resolvedNodeSeekPostPage(pageDocument, id, responseUrl) === 1,
        hasMore: Boolean(paged.replyHasMore) || paged.replies.length !== replyCandidates,
        nextPage: paged.replyNextPage ?? null
      },
      paged.replyCount === 0
    ),
    mediaReferrer: { documentUrl },
    replyCompleteness: paged.replies.length === replyCandidates ? ('complete' as const) : ('partial' as const)
  };
  const parsed = annotateSourceDiagnosticSummary(result, {
    parserVariant: rendered ? 'rendered-topic' : 'embedded-topic',
    candidateCount: 1 + replyCandidates,
    validCount: 1 + result.replies.length,
    droppedCount: Math.max(0, replyCandidates - result.replies.length),
    partialErrorCount: pollOwners.partialErrorCount,
    missingFloorCount
  });
  acceptForumReadResponse(response);
  return parsed;
}

type NodeSeekChronologicalRepliesOptions = NodeSeekOptions & {
  page?: number;
  limit?: number;
  offset?: number | null;
  fillPages?: boolean;
  orderedWindow?: boolean;
  replyCount?: number;
  targetReply?: ReplyLocationTarget;
  initialTopicPageRead?: boolean;
};

type NodeSeekChronologicalReplies = RepliesResponse & {
  confirmedFloors?: number[];
  nodeSeekLastPage?: number;
  responsePageResolved?: boolean;
  resolvedPageConfirmed?: boolean;
};

function confirmedNodeSeekWatermark(result: NodeSeekChronologicalReplies, knownEmpty = false): number | undefined {
  if (!result.resolvedPageConfirmed || result.hasMore || result.nextPage) return undefined;
  const page = result.currentPage;
  if (!page) return undefined;
  if (!result.items.length) return page === 1 && knownEmpty ? 0 : undefined;
  const summary = sourceDiagnosticSummary(result);
  if (summary?.droppedCount || summary?.missingFloorCount) return undefined;
  const confirmed = new Set(result.confirmedFloors);
  const floors = result.items.map((reply) => reply.floor);
  if (
    new Set(floors).size !== floors.length ||
    floors.some(
      (floor) =>
        floor === undefined ||
        !confirmed.has(floor) ||
        floor <= (page - 1) * NODESEEK_FLOORS_PER_PAGE ||
        floor > page * NODESEEK_FLOORS_PER_PAGE
    )
  )
    return undefined;
  return Math.max(...(floors as number[]));
}

function projectNodeSeekOrderedPageItems(
  items: RepliesResponse['items'],
  page: number,
  confirmedFloors: readonly number[] = []
) {
  const firstFloor = (page - 1) * NODESEEK_FLOORS_PER_PAGE + 1;
  const lastFloor = page * NODESEEK_FLOORS_PER_PAGE;
  const confirmedFloorSet = new Set(confirmedFloors);
  // Sparse pages and inferred floors are usable data, not proof that the origin returned the wrong page.
  const confirmedWindowFloors = new Set(confirmedFloors.filter((floor) => floor >= firstFloor && floor <= lastFloor));
  if (
    confirmedWindowFloors.size === NODESEEK_FLOORS_PER_PAGE &&
    items.some((reply) => {
      const floor = positiveReplyLocation(reply.floor);
      return (
        floor &&
        confirmedFloorSet.has(floor) &&
        (floor < firstFloor || floor > lastFloor) &&
        !reply.hot &&
        !reply.pinned
      );
    })
  ) {
    throw new Error('NodeSeek 原站未确认请求的回复页');
  }
  const projected = items.filter((reply) => {
    const floor = positiveReplyLocation(reply.floor);
    return (
      !floor ||
      !confirmedFloorSet.has(floor) ||
      (floor >= firstFloor && floor <= lastFloor) ||
      (!reply.hot && !reply.pinned)
    );
  });
  const byLocation = new Map<string, (typeof projected)[number]>();
  const unlocated: (typeof projected)[number][] = [];
  for (const reply of projected) {
    const commentId = positiveReplyLocation(reply.commentId);
    const floor = positiveReplyLocation(reply.floor);
    const key = commentId ? `comment:${commentId}` : floor ? `floor:${floor}` : null;
    if (!key) {
      unlocated.push(reply);
      continue;
    }
    const existing = byLocation.get(key);
    if (!existing || ((existing.hot || existing.pinned) && !reply.hot && !reply.pinned)) {
      byLocation.set(key, reply);
    }
  }
  return [...byLocation.values(), ...unlocated].sort((left, right) => {
    const leftFloor = positiveReplyLocation(left.floor);
    const rightFloor = positiveReplyLocation(right.floor);
    if (leftFloor && rightFloor) return leftFloor - rightFloor;
    if (leftFloor) return -1;
    if (rightFloor) return 1;
    return 0;
  });
}

function projectNodeSeekOrderedPage(result: NodeSeekChronologicalReplies, page: number): NodeSeekChronologicalReplies {
  const items = projectNodeSeekOrderedPageItems(result.items, page, result.confirmedFloors);
  const retainedFloors = new Set(
    items.map((reply) => positiveReplyLocation(reply.floor)).filter((floor): floor is number => Boolean(floor))
  );
  const confirmedFloors = (result.confirmedFloors || []).filter((floor) => retainedFloors.has(floor));
  const orderedConfirmedFloors = [...new Set(confirmedFloors)].sort((left, right) => left - right);
  const confirmedFloorSet = new Set(orderedConfirmedFloors);
  const hasConfirmedFloorGap = orderedConfirmedFloors.some(
    (floor, index) => index > 0 && floor !== orderedConfirmedFloors[index - 1] + 1
  );
  const hasUnconfirmedItem = items.some((reply) => {
    const floor = positiveReplyLocation(reply.floor);
    return !floor || !confirmedFloorSet.has(floor);
  });
  return copySourceDiagnosticSummary(
    {
      ...result,
      completeness:
        result.completeness === 'partial' ||
        items.length !== result.items.length ||
        hasConfirmedFloorGap ||
        hasUnconfirmedItem
          ? 'partial'
          : 'complete',
      confirmedFloors,
      items
    },
    result
  );
}

function assertNodeSeekResolvedPage(result: NodeSeekChronologicalReplies, page: number) {
  if (result.currentPage !== page || result.resolvedPageConfirmed !== true) {
    throw new Error('NodeSeek 原站未确认请求的回复页');
  }
}

function assertNodeSeekAdjacentPageEvidence(
  result: NodeSeekChronologicalReplies,
  page: number,
  { allowEmpty = false }: { allowEmpty?: boolean } = {}
) {
  assertNodeSeekResolvedPage(result, page);
  const firstFloor = (page - 1) * NODESEEK_FLOORS_PER_PAGE + 1;
  const confirmedFloors = result.confirmedFloors || [];
  if (confirmedFloors.some((floor) => floor < firstFloor || floor > page * NODESEEK_FLOORS_PER_PAGE)) {
    throw new Error('NodeSeek 原站未确认请求的回复页');
  }
  if (!allowEmpty && !result.items.length) {
    throw new Error('NodeSeek 原站回复窗口为空');
  }
}

function assertNodeSeekTerminalWindow(result: NodeSeekChronologicalReplies, page: number) {
  if (result.currentPage !== page || result.resolvedPageConfirmed !== true || result.hasMore || result.nextPage) {
    throw new Error('NodeSeek 原站无法确认最新窗口');
  }
  if (!result.items.length) {
    if (page === 1) return;
    throw new Error('NodeSeek 原站无法确认最新窗口');
  }
}

const NODESEEK_TARGET_PAGE_BUDGET = 8;

async function resolveNodeSeekTailChronological(
  id: string,
  options: NodeSeekChronologicalRepliesOptions,
  initialPage: number,
  initialResult: NodeSeekChronologicalReplies
) {
  const initial = projectNodeSeekOrderedPage(initialResult, initialPage);
  assertNodeSeekAdjacentPageEvidence(initial, initialPage, {
    allowEmpty: initialPage === 1 && options.replyCount === 0 && !initial.hasMore && !initial.nextPage
  });
  const page = Math.max(initialPage, initial.nodeSeekLastPage || initialPage, initial.nextPage || initialPage);
  const result =
    page > initialPage
      ? projectNodeSeekOrderedPage(
          await getNodeSeekRepliesChronological(id, {
            ...options,
            page,
            offset: (page - 1) * NODESEEK_FLOORS_PER_PAGE,
            limit: NODESEEK_FLOORS_PER_PAGE,
            fillPages: false,
            orderedWindow: true,
            targetReply: undefined
          }),
          page
        )
      : initial;
  assertNodeSeekTerminalWindow(result, page);
  return { page, result };
}

async function fillNodeSeekRepliesLimit(
  id: string,
  options: NodeSeekChronologicalRepliesOptions,
  result: RepliesResponse,
  limit: number
): Promise<RepliesResponse> {
  if (!result.items.length && result.hasMore && result.nextPage) {
    throw new Error('NodeSeek 原站回复窗口为空');
  }
  if (result.items.length >= limit || !result.hasMore || !result.nextPage) {
    return result;
  }
  const page = options.page || 1;
  const offset = typeof options.offset === 'number' ? options.offset : null;
  if (result.nextPage === page && result.nextOffset === offset) {
    return result;
  }
  const extra = await getNodeSeekRepliesChronological(id, {
    ...options,
    page: result.nextPage,
    offset: result.nextOffset,
    limit: limit - result.items.length
  });
  const combined = {
    ...extra,
    completeness:
      result.completeness === 'partial' || extra.completeness === 'partial'
        ? ('partial' as const)
        : ('complete' as const),
    items: [...result.items, ...extra.items]
  };
  return mergeSourceDiagnosticSummaries(combined, 'multi-page-replies', [result, extra], {
    validCount: combined.items.length,
    hasRepeatedCursor: false
  });
}

function annotateNodeSeekReplies(
  result: RepliesResponse,
  {
    candidateCount,
    missingFloorCount,
    offset,
    page,
    parserVariant
  }: {
    candidateCount: number;
    missingFloorCount: number;
    offset: number;
    page: number;
    parserVariant: Parameters<typeof annotateSourceDiagnosticSummary>[1]['parserVariant'];
  }
) {
  return annotateSourceDiagnosticSummary(result, {
    parserVariant,
    candidateCount,
    validCount: result.items.length,
    droppedCount: Math.max(0, candidateCount - result.items.length),
    missingFloorCount,
    isExpectedEmpty: candidateCount === 0,
    hasRepeatedCursor: result.nextPage === page && result.nextOffset === offset
  });
}

function positiveReplyLocation(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function matchesNodeSeekReplyLocation(reply: RepliesResponse['items'][number], target: ReplyLocationTarget) {
  const commentId = positiveReplyLocation(target.commentId);
  return commentId ? reply.commentId === commentId : reply.floor === positiveReplyLocation(target.floor);
}

async function getNodeSeekRepliesChronological(
  id: string,
  options: NodeSeekChronologicalRepliesOptions
): Promise<NodeSeekChronologicalReplies> {
  const requestOptions = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const target = options.targetReply;
  if (target) {
    const commentId = positiveReplyLocation(target.commentId);
    const floor = positiveReplyLocation(target.floor);
    if (target.commentId !== undefined && !commentId) throw new Error('NodeSeek 目标评论不正确');
    if (!commentId && !floor) throw new Error('NodeSeek 目标楼层不正确');
    const cursor = target.nodeSeekScan;
    if (
      cursor &&
      (!commentId ||
        cursor.commentId !== commentId ||
        cursor.topicId !== id ||
        !positiveReplyLocation(cursor.seedPage) ||
        !positiveReplyLocation(cursor.nextPage) ||
        !positiveReplyLocation(cursor.lastPage) ||
        cursor.nextPage > cursor.lastPage ||
        cursor.seedPage > cursor.lastPage)
    )
      throw new Error('NodeSeek 继续查找与当前目标不匹配');
    let pagesRead = options.initialTopicPageRead ? 1 : 0;
    const hintedPage = positiveReplyLocation(target.pageHint);
    const firstPage =
      hintedPage ||
      (floor ? Math.floor((floor - 1) / NODESEEK_FLOORS_PER_PAGE) + 1 : positiveReplyLocation(options.page) || 1);
    const fetchPage = async (page: number) => {
      pagesRead++;
      const result = await getNodeSeekRepliesChronological(id, {
        ...options,
        fillPages: false,
        limit: NODESEEK_FLOORS_PER_PAGE,
        offset: null,
        page,
        targetReply: undefined
      });
      return result;
    };
    const readPage = async (page: number) => {
      const result = await fetchPage(page);
      assertNodeSeekResolvedPage(result, page);
      return result;
    };
    const targetResult = (result: NodeSeekChronologicalReplies, page: number) =>
      result.nextPage && result.nextPage !== page
        ? { ...result, nextOffset: (result.nextPage - 1) * NODESEEK_FLOORS_PER_PAGE }
        : result;
    const hasTarget = (result: NodeSeekChronologicalReplies) => {
      if (!commentId && floor && !result.confirmedFloors?.includes(floor)) {
        return false;
      }
      return result.items.some((reply) => matchesNodeSeekReplyLocation(reply, target));
    };
    let seedPage = cursor?.seedPage ?? firstPage;
    let nextPage = cursor?.nextPage ?? 1;
    let lastPage = cursor?.lastPage ?? seedPage;
    if (!cursor) {
      const firstResult = await fetchPage(firstPage);
      const needsConfirmation = firstResult.currentPage !== firstPage || firstResult.resolvedPageConfirmed !== true;
      if (
        needsConfirmation &&
        (!commentId || firstResult.responsePageResolved !== true || !positiveReplyLocation(firstResult.currentPage))
      ) {
        assertNodeSeekResolvedPage(firstResult, firstPage);
      }
      seedPage = needsConfirmation ? firstResult.currentPage! : firstPage;
      const seedResult = needsConfirmation ? await readPage(seedPage) : firstResult;
      const firstWindow = projectNodeSeekOrderedPage(seedResult, seedPage);
      if (hasTarget(firstWindow)) return targetResult(firstWindow, seedPage);
      lastPage = Math.max(seedPage, firstWindow.nodeSeekLastPage || seedPage, firstWindow.nextPage || seedPage);
    }
    if (commentId) {
      for (; nextPage <= lastPage; nextPage++) {
        if (nextPage === seedPage) continue;
        if (pagesRead >= NODESEEK_TARGET_PAGE_BUDGET) {
          throw new NodeSeekReplySearchIncomplete({ topicId: id, commentId, nextPage, lastPage, seedPage });
        }
        const result = projectNodeSeekOrderedPage(await readPage(nextPage), nextPage);
        if (hasTarget(result)) return targetResult(result, nextPage);
        lastPage = Math.max(lastPage, result.nodeSeekLastPage || nextPage, result.nextPage || nextPage);
      }
    }
    throw new Error(commentId ? 'NodeSeek 目标评论未找到' : 'NodeSeek 目标楼层未找到');
  }
  const page = options.page || 1;
  const limit = options.limit || 30;
  const { pageDocument, postData, rendered, resolvedPage } = await fetchTopicPageData(id, page, requestOptions);
  const isAdmin = isRecord(pageDocument.embedded?.user) && optionalBoolean(pageDocument.embedded.user.isAdmin) === true;
  const lockedForEdit = Boolean(postData && optionalBoolean(postData.locked) === true && !isAdmin);
  const hasOffset = typeof options.offset === 'number' && options.offset >= 0;
  const offset = hasOffset ? (options.offset as number) : 0;
  const floorOffset = hasOffset ? offset : (page - 1) * NODESEEK_FLOORS_PER_PAGE;
  const originLastPage = Math.max(
    page,
    lastNodeSeekPostPage(pageDocument, id, page),
    postData ? nodeSeekEmbeddedPostPageCount(postData) || page : page
  );
  const originNextPage = nextNodeSeekPostPage(pageDocument, id, page) || (page < originLastPage ? page + 1 : null);
  const windowFields = {
    confirmedFloors: [] as number[],
    currentPage: resolvedPage || page,
    currentOffset: floorOffset,
    nodeSeekLastPage: originLastPage,
    previousPage: page > 1 ? page - 1 : null,
    previousOffset: page > 1 ? Math.max(0, floorOffset - NODESEEK_FLOORS_PER_PAGE) : null,
    responsePageResolved: Boolean(resolvedPage),
    resolvedPageConfirmed: resolvedPage === page
  };
  if (rendered && (rendered.replies.length || !postData)) {
    const explicitFloors = [
      ...rendered.replies.map((reply) => reply.floor),
      ...(postData
        ? arrayField(postData.comments).map((comment) =>
            isRecord(comment) ? (comment.floorIndex ?? comment.floor) : undefined
          )
        : [])
    ]
      .map(optionalInteger)
      .filter((floor): floor is number => Boolean(floor && floor > 0));
    const renderedSource = rendered.replies;
    const embeddedReplies = postData
      ? normalizeReplies(arrayField(postData.comments), {
          contentOverrides: renderedSource.filter((reply) => reply.contentHtml),
          skipFirst: page <= 1,
          floorOffset: page <= 1 ? 0 : floorOffset,
          lockedForEdit
        })
      : [];
    const verifiedCommentId = options.verification?.commentId;
    const rawMatches =
      verifiedCommentId === undefined ? [] : embeddedReplies.filter((reply) => reply.commentId === verifiedCommentId);
    const renderedMatches =
      verifiedCommentId === undefined ? [] : renderedSource.filter((reply) => reply.commentId === verifiedCommentId);
    if (rawMatches.length > 1 || renderedMatches.length > 1) throw new Error('NodeSeek 返回了多条同 ID 的回复');
    const source =
      verifiedCommentId !== undefined
        ? renderedMatches[0]
          ? [mergeRenderedNodeSeekReply(renderedMatches[0], rawMatches[0])]
          : rawMatches
        : withNodeSeekFallbackFloors(
            embeddedReplies.length
              ? renderedSource.map((reply) =>
                  mergeRenderedNodeSeekReply(reply, matchingEmbeddedNodeSeekReply(reply, embeddedReplies))
                )
              : renderedSource,
            page <= 1 ? 0 : floorOffset
          );
    const orderedSource = options.orderedWindow
      ? projectNodeSeekOrderedPageItems(source, page, explicitFloors)
      : source;
    const items = page <= 1 ? orderedSource.slice(offset, offset + limit) : orderedSource;
    const consumed = offset + items.length;
    const hasPageRemainder = page <= 1 && consumed < orderedSource.length;
    const nextPage = originNextPage;
    const hasMore = hasPageRemainder || Boolean(nextPage);
    const result = {
      ...windowFields,
      ...(orderedSource.length === source.length ? {} : { completeness: 'partial' as const }),
      confirmedFloors: [...new Set(explicitFloors)],
      items,
      hasMore,
      nextPage: hasMore ? (hasPageRemainder ? page : nextPage || page + 1) : null,
      nextOffset: hasMore
        ? page <= 1 && hasPageRemainder
          ? consumed
          : ((nextPage || page + 1) - 1) * NODESEEK_FLOORS_PER_PAGE
        : null
    };
    const annotated = annotateNodeSeekReplies(result, {
      parserVariant: 'rendered-replies',
      candidateCount: renderedSource.length,
      missingFloorCount: rendered.replies.filter((reply) => !reply.floor).length,
      offset,
      page
    });
    return requestOptions.fillPages ? fillNodeSeekRepliesLimit(id, requestOptions, annotated, limit) : annotated;
  }
  if (!postData) {
    throw new Error('NodeSeek 主题解析失败');
  }
  const comments = arrayField(postData.comments);
  if (
    options.verification?.commentId !== undefined &&
    comments.filter(
      (comment) => isRecord(comment) && nodeSeekPositiveId(comment.commentId) === options.verification?.commentId
    ).length > 1
  )
    throw new Error('NodeSeek 返回了多条同 ID 的回复');
  if (page <= 1) {
    const explicitFloors = comments
      .slice(1)
      .map((comment) => (isRecord(comment) ? optionalInteger(comment.floorIndex ?? comment.floor) : undefined))
      .filter((floor): floor is number => Boolean(floor && floor > 0));
    const allReplies = normalizeReplies(comments, { skipFirst: true, lockedForEdit });
    const orderedReplies = options.orderedWindow
      ? projectNodeSeekOrderedPageItems(allReplies, page, explicitFloors)
      : allReplies;
    const items = orderedReplies.slice(offset, offset + limit);
    const consumed = offset + items.length;
    const hasPageRemainder = consumed < orderedReplies.length;
    const nextPage = originNextPage;
    const hasMore = hasPageRemainder || Boolean(nextPage);
    const result = {
      ...windowFields,
      ...(allReplies.length === Math.max(0, comments.length - 1) && orderedReplies.length === allReplies.length
        ? {}
        : { completeness: 'partial' as const }),
      confirmedFloors: [...new Set(explicitFloors)],
      items,
      hasMore,
      nextPage: hasMore ? (hasPageRemainder ? 1 : nextPage || 2) : null,
      nextOffset: hasMore ? (hasPageRemainder ? consumed : ((nextPage || 2) - 1) * NODESEEK_FLOORS_PER_PAGE) : null
    };
    const missingFloorCount = comments
      .slice(1)
      .filter(
        (comment) => isRecord(comment) && optionalInteger(comment.floorIndex ?? comment.floor) === undefined
      ).length;
    const annotated = annotateNodeSeekReplies(result, {
      parserVariant: 'embedded-replies',
      candidateCount: Math.max(0, comments.length - 1),
      missingFloorCount,
      offset,
      page
    });
    return requestOptions.fillPages ? fillNodeSeekRepliesLimit(id, requestOptions, annotated, limit) : annotated;
  }
  const explicitFloors = comments
    .map((comment) => (isRecord(comment) ? optionalInteger(comment.floorIndex ?? comment.floor) : undefined))
    .filter((floor): floor is number => Boolean(floor && floor > 0));
  const normalizedItems = normalizeReplies(comments, { skipFirst: false, floorOffset, lockedForEdit });
  const items = options.orderedWindow
    ? projectNodeSeekOrderedPageItems(normalizedItems, page, explicitFloors)
    : normalizedItems;
  const nextPage = originNextPage;
  const hasMore = Boolean(nextPage);
  const result = {
    ...windowFields,
    ...(normalizedItems.length === comments.length && items.length === normalizedItems.length
      ? {}
      : { completeness: 'partial' as const }),
    confirmedFloors: [...new Set(explicitFloors)],
    items,
    hasMore,
    nextPage: nextPage || null,
    nextOffset: hasMore ? (nextPage! - 1) * NODESEEK_FLOORS_PER_PAGE : null
  };
  const annotated = annotateNodeSeekReplies(result, {
    parserVariant: 'embedded-replies',
    candidateCount: comments.length,
    missingFloorCount: comments.filter(
      (comment) => isRecord(comment) && optionalInteger(comment.floorIndex ?? comment.floor) === undefined
    ).length,
    offset,
    page
  });
  return requestOptions.fillPages ? fillNodeSeekRepliesLimit(id, requestOptions, annotated, limit) : annotated;
}

export type NodeSeekTopicReplyPage = {
  topicId: string;
  order: ReplyOrder;
  page: RepliesResponse;
  pollIds: readonly string[];
};

async function prepareReplyPagePolls(page: RepliesResponse, options: NodeSeekOptions, ids?: readonly string[]) {
  const pollOwners = await readNodeSeekPollsForOwners(
    page.items,
    withDefaultBrowserFetchIntent(options, 'topic', 'foreground'),
    ids
  );
  const { nodeSeekPendingPollIds: previousPending, ...window } = page;
  const prepared = copySourceDiagnosticSummary(
    {
      ...window,
      items: prepareNodeSeekRepliesWithPolls(page.items, pollOwners.pollsByOwner),
      ...(pollOwners.pendingIds.length ? { nodeSeekPendingPollIds: pollOwners.pendingIds } : {})
    },
    page
  );
  const summary = sourceDiagnosticSummary(page);
  return pollOwners.partialErrorCount || (previousPending?.length && summary?.partialErrorCount)
    ? annotateSourceDiagnosticSummary(prepared, {
        parserVariant: 'html-replies',
        candidateCount: page.items.length,
        validCount: page.items.length,
        ...summary,
        hasDegradation: previousPending?.length ? undefined : summary?.hasDegradation,
        partialErrorCount:
          Math.max(0, (summary?.partialErrorCount ?? 0) - (previousPending?.length ?? 0)) + pollOwners.partialErrorCount
      })
    : prepared;
}

export async function getNodeSeekReplies(
  id: string,
  options: NodeSeekOptions & {
    order: ReplyOrder;
    position: ReplyWindowPosition;
    limit?: number;
    fillPages?: boolean;
    replyCount?: number;
    topicPage?: NodeSeekTopicReplyPage;
    initialTopicPageRead?: boolean;
  }
): Promise<RepliesResponse> {
  const { order, position } = options;
  const seed = options.topicPage;
  if (
    seed &&
    seed.topicId === id &&
    seed.order === order &&
    ((position.kind === 'start' &&
      (order === 'newest' || ((seed.page.currentPage ?? 1) === 1 && !seed.page.currentOffset))) ||
      (position.kind === 'cursor' &&
        position.page === seed.page.currentPage &&
        (position.offset === null || seed.page.currentOffset === position.offset)))
  ) {
    return prepareReplyPagePolls(seed.page, options, seed.pollIds);
  }
  const requestPosition =
    position.kind === 'cursor'
      ? { page: position.page, offset: position.offset, targetReply: undefined }
      : position.kind === 'target'
        ? { page: position.target.pageHint || 1, offset: null, targetReply: position.target }
        : { page: 1, offset: 0, targetReply: undefined };
  const initial = await getNodeSeekRepliesChronological(id, {
    ...options,
    ...requestPosition,
    orderedWindow: position.kind !== 'target',
    fillPages: order === 'oldest' ? options.fillPages : false
  });
  const projected = position.kind !== 'target' ? projectNodeSeekOrderedPage(initial, requestPosition.page) : initial;
  const { page, result: chronological } =
    position.kind === 'start' && order === 'newest'
      ? await resolveNodeSeekTailChronological(id, options, requestPosition.page, projected)
      : { page: requestPosition.page, result: projected };
  if (position.kind === 'cursor' || (position.kind === 'start' && !chronological.items.length)) {
    assertNodeSeekAdjacentPageEvidence(chronological, page, {
      allowEmpty:
        position.kind === 'start' &&
        options.replyCount === 0 &&
        page === 1 &&
        !chronological.hasMore &&
        !chronological.nextPage
    });
  }
  const {
    nodeSeekLastPage: _nodeSeekLastPage,
    responsePageResolved: _responsePageResolved,
    ...replyWindow
  } = chronological;
  const oriented = orientReplyWindow(
    copySourceDiagnosticSummary(
      {
        ...replyWindow,
        replyWatermark: confirmedNodeSeekWatermark(chronological, options.replyCount === 0),
        completeness: replyWindow.completeness || 'partial'
      },
      chronological
    ),
    order
  );
  return prepareReplyPagePolls(oriented, options);
}

export async function resolveNodeSeekUser(username: string, options: NodeSeekOptions = {}): Promise<UserReference> {
  const requestedUsername = username.trim();
  if (!requestedUsername) {
    throw new Error('NodeSeek 用户名不能为空');
  }
  if (options.authenticated === false) {
    throw Object.assign(new Error('请先登录 NodeSeek 后再打开用户主页'), {
      source: 'nodeseek' as const,
      loginRequired: true
    });
  }
  const requestOptions = withDefaultBrowserFetchIntent(options, 'user', 'foreground');
  const data = await fetchNodeSeekJson(`/api/account/find/${encodeURIComponent(requestedUsername)}`, requestOptions);
  return parseNodeSeekUserReference(requestedUsername, data);
}

export async function getNodeSeekProfileRecord(id: string, options: NodeSeekOptions = {}) {
  const requestedId = id.trim();
  if (!/^\d+$/.test(requestedId)) throw new Error('NodeSeek 用户主页需要数字用户 ID');
  const requestOptions = withDefaultBrowserFetchIntent(options, 'user', 'foreground');
  const data = await fetchNodeSeekJson(
    `/api/account/getInfo/${encodeURIComponent(requestedId)}?readme=1`,
    requestOptions
  );
  return parseNodeSeekUserIdentity(requestedId, data);
}

export async function getNodeSeekUserDetails(id: string, options: NodeSeekOptions = {}): Promise<UserDetails> {
  return parseNodeSeekUserDetails(id.trim(), await getNodeSeekProfileRecord(id, options));
}

export async function getNodeSeekUserTopics(profile: UserDetails, options: NodeSeekOptions = {}) {
  const page = parsePositiveInteger(options.cursor) || 1;
  const data = await fetchNodeSeekJson(
    `/api/content/list-discussions?uid=${encodeURIComponent(profile.id)}&page=${page}`,
    withDefaultBrowserFetchIntent(options, 'user', 'foreground')
  );
  if (!isRecord(data) || !Array.isArray(data.discussions)) throw new Error('NodeSeek 主题列表响应不完整');
  return parseNodeSeekUserTopics(profile, data.discussions, page);
}

export async function getNodeSeekUserReplies(profile: UserDetails, options: NodeSeekOptions = {}) {
  const page = parsePositiveInteger(options.cursor) || 1;
  const data = await fetchNodeSeekJson(
    `/api/content/list-comments?uid=${encodeURIComponent(profile.id)}&page=${page}`,
    withDefaultBrowserFetchIntent(options, 'user', 'foreground')
  );
  if (!isRecord(data) || !Array.isArray(data.comments)) throw new Error('NodeSeek 回复列表响应不完整');
  return parseNodeSeekUserReplies(profile, data.comments, page);
}

function nodeSeekLoginExpiredError() {
  return Object.assign(new Error('NodeSeek 登录已失效'), {
    source: 'nodeseek' as const,
    confirmedGuestPage: true,
    kind: 'login-expired' as const,
    loginRequired: true,
    reason: 'expired' as const
  });
}

export async function getNodeSeekCurrentUserIdentity(
  options: NodeSeekOptions & { onHomepageUser?: (id: string, user: Record<string, unknown>) => void } = {}
): Promise<UserIdentity> {
  const requestOptions = withDefaultBrowserFetchIntent(options, 'account', 'background');
  for (const path of ['/', '/setting']) {
    const { pageDocument, response } = await fetchNodeSeekTextResult(path, requestOptions);
    if (!pageDocument) {
      rejectForumReadResponse(response);
      continue;
    }
    const embeddedUser = nodeSeekCurrentUserFromConfig(pageDocument.embedded);
    if (embeddedUser) {
      if (path === '/' && /^\d+$/.test(embeddedUser.id) && isRecord(pageDocument.embedded?.user))
        options.onHomepageUser?.(embeddedUser.id, pageDocument.embedded.user);
      acceptForumReadResponse(response);
      return embeddedUser;
    }
    if (isNodeSeekLoggedOutRoot(pageDocument.root, response.url || `${BASE_URL}${path}`)) {
      acceptForumReadResponse(response);
      throw nodeSeekLoginExpiredError();
    }
    const user = parseNodeSeekCurrentUserRoot(pageDocument.root, { allowUidText: path === '/setting' });
    if (user) {
      acceptForumReadResponse(response);
      return user;
    }
    rejectForumReadResponse(response);
  }
  throw new Error('无法读取当前 NodeSeek 用户身份，请重新检测 NodeSeek 登录。');
}

export async function searchNodeSeek(
  query: string,
  options: NodeSeekOptions & { limit?: number; page?: number; filter?: NodeSeekSearchFilter } = {}
): Promise<SearchResponse> {
  const requestOptions = withDefaultBrowserFetchIntent(options, 'search', 'foreground');
  const trimmedQuery = query.trim();
  const page = options.page || 1;
  if (!trimmedQuery) {
    return annotateSourceDiagnosticSummary(
      { items: [], errors: {}, hasMore: false, nextPage: null },
      {
        parserVariant: 'search-empty-query',
        candidateCount: 0,
        validCount: 0,
        droppedCount: 0,
        isExpectedEmpty: true
      }
    );
  }
  if (requestOptions.authenticated !== true) {
    throw Object.assign(new Error('NodeSeek 匿名搜索由外部浏览器提供'), {
      kind: 'login-required' as const,
      loginRequired: true,
      reason: 'login-required',
      source: 'nodeseek' as const
    });
  }

  const sourceResult = await fetchNodeSeekTextResult(
    searchPath(trimmedQuery, page, requestOptions.filter),
    requestOptions
  );
  const document = sourceResult.pageDocument ?? parseNodeSeekPageDocument(sourceResult.text);
  const parsedSearch = parseNodeSeekSearchTopics(document);
  const candidateCount = parsedSearch.candidateCount;
  const items = parsedSearch.items;
  if (isIncompleteNodeSeekSearchPage(document, items)) {
    throw new Error('NodeSeek 搜索页结果没有加载完成，请重试');
  }
  const nextPage = nextSearchPath(document, page + 1) ? page + 1 : null;

  const result = {
    items,
    errors: {},
    hasMore: Boolean(nextPage),
    nextPage
  };
  const parsed = annotateSourceDiagnosticSummary(result, {
    parserVariant: 'rendered-search',
    candidateCount,
    validCount: result.items.length,
    droppedCount: Math.max(0, candidateCount - result.items.length),
    isExpectedEmpty: candidateCount === 0,
    hasRepeatedCursor: nextPage === page
  });
  acceptForumReadResponse(sourceResult.response);
  return parsed;
}
