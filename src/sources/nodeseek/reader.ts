import { deferOpening } from '@/sources/readContract';
import { mergeTopics } from '@/domain/forum/feed';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import {
  withBrowserFetchIntent,
  withDefaultBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';
import {
  fetchWithTimeout,
  readTextResponse,
  RequestCanceledError,
  type RequestOptions
} from '@/platform/network/request';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import type { NodeSeekSearchFilter } from '@/domain/forum/searchFilters';
import { findReplyLocation } from '@/domain/forum/replyLocation';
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
  TopicDetail,
  TopicPoll,
  UserIdentity,
  UserDetails,
  UserReference
} from '@/domain/forum/models';
import { elementText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import { accessRequirementFromText } from '@/domain/forum/accessRequirements';
import {
  NODESEEK_BASE_URL,
  NODESEEK_FLOORS_PER_PAGE,
  NODESEEK_SEARCH_REJECTION_SELECTOR,
  arrayField,
  assertNodeSeekTopicIdentity,
  throwIfNodeSeekChallenge,
  nodeSeekPostPages,
  nextNodeSeekListPage,
  nodeSeekEmbeddedPostPageCount,
  nodeSeekEmbeddedUserId,
  nodeSeekPositiveId,
  nodeSeekTopicPagePath,
  nodeSeekTopicUrl,
  optionalBoolean,
  optionalNonNegativeInteger,
  parseNodeSeekPageDocument,
  requireNodeSeekTopicEvidence,
  resolvedNodeSeekPostPage,
  withNodeSeekReplyPagination,
  type NodeSeekPageDocument
} from './protocol';
import {
  isIncompleteNodeSeekSearchPage,
  listPath,
  mergeNodeSeekCategories,
  nextSearchPath,
  normalizeCategories,
  parseHtmlCategories,
  parseNodeSeekList,
  parseNodeSeekSearchTopics,
  nodeSeekCarouselTopics,
  searchPath
} from './feedParser';
import {
  extractNodeSeekVoteIds,
  indexNodeSeekPolls,
  mergeNodeSeekPolls,
  mergeRenderedNodeSeekReply,
  mergeRenderedNodeSeekReplies,
  mergeRenderedNodeSeekTopic,
  normalizePostData,
  normalizeReplies,
  parseRenderedNodeSeekTopicHtml,
  prepareNodeSeekOpeningWithPolls,
  prepareNodeSeekReplyWithPolls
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

export interface NodeSeekOptions extends RequestOptions {
  authenticated?: boolean;
  nodeSeekUserAgent?: string;
  cursor?: string | null;
  browserFetchIntent?: BrowserFetchIntent;
  verification?: { userId: string; commentId?: number };
}

const MAX_POLL_READS_PER_PAGE = 4;

export async function getNodeSeekLinkedPolls(
  ids: readonly string[],
  options: NodeSeekOptions,
  knownPolls: readonly TopicPoll[] = []
) {
  const missingIds = new Set(ids);
  for (const poll of knownPolls) {
    if (poll.id) missingIds.delete(poll.id);
  }
  if (!missingIds.size) {
    return { partialErrorCount: 0, polls: undefined };
  }
  const pending = [...missingIds];
  const batch = new AbortController();
  const cancel = () => batch.abort();
  const requestOptions = withDefaultBrowserFetchIntent({ ...options, signal: batch.signal }, 'topic', 'foreground');
  const loaded: TopicPoll[] = [];
  let next = 0;
  async function readPending() {
    while (next < pending.length) {
      if (batch.signal.aborted) throw new RequestCanceledError();
      const index = next++;
      const id = pending[index]!;
      try {
        const { response, text } = await fetchNodeSeekTextResult(
          `/api/vote/info/${encodeURIComponent(id)}`,
          requestOptions,
          NODESEEK_VOTE_API_HEADERS
        );
        loaded[index] = await proveForumReadResponse(response, () => {
          const poll = normalizeNodeSeekVoteInfo(parseNodeSeekJsonText(text), id);
          if (!poll || poll.id !== id) throw new Error('NodeSeek 未返回对应投票');
          return poll;
        });
      } catch (error) {
        if (error instanceof RequestCanceledError) {
          cancel();
          throw error;
        }
        if (batch.signal.aborted) throw new RequestCanceledError();
        // Optional polls can be incomplete. A challenge stops the entire queue, including other workers.
        if (sourceErrorFromUnknown('nodeseek', error).kind === 'verification-required') next = pending.length;
      }
    }
  }
  if (options.signal?.aborted) throw new RequestCanceledError();
  options.signal?.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.all(Array.from({ length: Math.min(pending.length, MAX_POLL_READS_PER_PAGE) }, readPending));
  } finally {
    options.signal?.removeEventListener('abort', cancel);
  }
  if (options.signal?.aborted) throw new RequestCanceledError();
  const polls = loaded.filter(Boolean);
  const partialErrorCount = pending.length - polls.length;
  return {
    partialErrorCount,
    polls: polls.length ? polls : undefined
  };
}

async function readNodeSeekPagePolls(
  replies: RepliesResponse['items'],
  options: NodeSeekOptions,
  requested: 'all' | 'defer' | readonly string[] = 'all',
  topic?: TopicDetail
) {
  const known = mergeNodeSeekPolls(topic?.polls, ...replies.map((reply) => reply.polls));
  const openingIds = topic ? extractNodeSeekVoteIds(topic.contentHtml) : [];
  const replyIds = replies.map((reply) => extractNodeSeekVoteIds(reply.contentHtml));
  const ids =
    requested === 'all' ? openingIds.concat(replyIds.flat()) : requested === 'defer' ? replyIds.flat() : requested;
  const loaded = requested === 'defer' ? undefined : await getNodeSeekLinkedPolls(ids, options, known);
  const byId = indexNodeSeekPolls(loaded?.polls ? mergeNodeSeekPolls(known, loaded.polls) : known);

  function pollsFor(existing: TopicPoll[] | undefined, links: string[]) {
    if (!existing?.length && !links.length) return;
    const linked: TopicPoll[] = [];
    for (const id of links) {
      const poll = byId.get(id);
      if (poll) linked.push(poll);
    }
    return mergeNodeSeekPolls(existing, linked);
  }

  // A link shared by the opening and a reply has one owner and one request.
  const pendingOpening = new Set(requested === 'defer' ? openingIds.filter((id) => !byId.has(id)) : []);
  return {
    pendingOpening: [...pendingOpening],
    pendingIds: [...new Set(ids)].filter((id) => !byId.has(id) && !pendingOpening.has(id)),
    partialErrorCount: loaded?.partialErrorCount ?? 0,
    opening: pollsFor(topic?.polls, openingIds),
    replies: replies.map((reply, index) => prepareNodeSeekReplyWithPolls(reply, pollsFor(reply.polls, replyIds[index])))
  };
}

export async function fetchNodeSeekTextResult(
  path: string,
  options: NodeSeekOptions = {},
  requestHeaders: Record<string, string> = {},
  bodyReadyTrace?: DiagnosticTrace
) {
  const requestOptions = { ...options, timeoutMs: options.timeoutMs ?? NODESEEK_READ_TIMEOUT_MS };
  const { browserFetchIntent } = requestOptions;
  const headers: HeadersInit = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.7',
    Referer: BASE_URL,
    'User-Agent': await resolveWebViewUserAgent(
      new Headers(requestHeaders).get('User-Agent') || options.nodeSeekUserAgent,
      options.signal
    ),
    ...requestHeaders
  };
  const { response, text } = await fetchWithTimeout(
    `${BASE_URL}${path}`,
    browserFetchIntent ? withBrowserFetchIntent({ headers }, browserFetchIntent) : { headers },
    requestOptions,
    readTextResponse
  );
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
  if (!response.ok && browserFetchIntent?.owner === 'account') {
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

export async function fetchNodeSeekJson(path: string, options: NodeSeekOptions = {}) {
  const { response, text } = await fetchNodeSeekTextResult(path, options);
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
): Promise<FeedResponse<string>> {
  const page = options.page || 1;
  const {
    pageDocument,
    response,
    text: html
  } = await fetchNodeSeekTextResult(listPath(page, options.category, options.feedFilter), options);
  const document = pageDocument ?? parseNodeSeekPageDocument(html);
  const { candidateCount, items, useRendered } = parseNodeSeekList(document, 'feed', html);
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
  const expectedEmpty = !candidateCount && (page > 1 || Boolean(options.category));
  const parseEmpty = !items.length && !expectedEmpty;
  const parsed = annotateSourceDiagnosticSummary(result, {
    parserVariant: useRendered ? 'rendered-list' : 'embedded-list',
    candidateCount,
    validCount: result.items.length,
    isExpectedEmpty: expectedEmpty || (items.length > 0 && !filtered.length),
    isParseEmpty: parseEmpty
  });
  if (parseEmpty) {
    rejectForumReadResponse(response);
  } else {
    acceptForumReadResponse(response);
  }
  return parsed;
}

export async function getNodeSeekCategories(options: NodeSeekOptions = {}) {
  const { pageDocument, response, text: html } = await fetchNodeSeekTextResult('/', options);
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
    isParseEmpty: !result.items.length
  });
  if (!result.items.length) {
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

function readTopicPage(pageDocument: NodeSeekPageDocument, id: string, page: number, replyLimit: number) {
  const { embedded } = pageDocument;
  const postData = embedded && isRecord(embedded.postData) ? embedded.postData : null;
  const isAdmin = isRecord(embedded?.user) && optionalBoolean(embedded.user.isAdmin) === true;
  const pages = nodeSeekPostPages(pageDocument, id, page);
  const rendered = parseRenderedNodeSeekTopicHtml(pageDocument, id, replyLimit, page, pages.lastPage);
  return { postData, isAdmin, pages, rendered };
}

async function fetchTopicPageData(id: string, page: number, options: NodeSeekOptions) {
  const { pageDocument, response, responseUrl } = await fetchTopicHtml(id, page, options);
  const data = readTopicPage(pageDocument, id, page, Number.MAX_SAFE_INTEGER);
  if (!data.postData && !data.rendered) {
    rejectForumReadResponse(response);
    throw new Error('NodeSeek 主题解析失败');
  }
  acceptForumReadResponse(response);
  return { ...data, resolvedPage: resolvedNodeSeekPostPage(pageDocument, id, responseUrl) };
}

export async function getNodeSeekTopic(
  id: string,
  options: NodeSeekOptions & { replyLimit?: number; deferPolls?: boolean } = {},
  trace?: DiagnosticTrace
) {
  const { pageDocument, response, responseUrl } = await fetchTopicHtml(id, 1, options, trace);
  const documentUrl = responseUrl || nodeSeekTopicUrl(id);
  const { postData, isAdmin, pages, rendered } = readTopicPage(pageDocument, id, 1, options.replyLimit || 30);
  const embeddedTopic = postData
    ? normalizePostData(
        postData,
        id,
        nodeSeekTopicUrl(id),
        options.replyLimit || 30,
        rendered ?? undefined,
        Boolean(pages.nextPage),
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
  const pollOwners = await readNodeSeekPagePolls(topic.replies, options, options.deferPolls ? 'defer' : 'all', topic);
  if (trace) markDiagnosticStage(trace, 'parse', { source: 'nodeseek', state: 'source-parsed' });
  const preparedTopic = prepareNodeSeekOpeningWithPolls({ ...topic, replies: pollOwners.replies }, pollOwners.opening);
  if (trace) {
    const { contentPlan } = preparedTopic.preparedContent;
    markDiagnosticStage(trace, 'parse', {
      source: 'nodeseek',
      state: 'content-plan-ready',
      plannedRowCount: contentPlan.rows.length,
      networkMediaCount: contentPlan.previewImages.length
    });
  }
  const paged = withNodeSeekReplyPagination(preparedTopic, pages.nextPage, postData);
  const comments = postData ? arrayField(postData.comments) : [];
  const replyCandidates = Math.max(rendered?.replies.length ?? 0, comments.length - 1);
  const renderedReplies = rendered?.replies.length ? rendered.replies : undefined;
  const replyComments = comments.slice(1);
  const embeddedFloors = replyComments.flatMap((comment) => {
    const floor = isRecord(comment) ? optionalNonNegativeInteger(comment.floorIndex ?? comment.floor) : undefined;
    return floor === undefined ? [] : [floor];
  });
  const confirmedFloors = renderedReplies
    ? renderedReplies.flatMap((reply) => (reply.floor === undefined ? [] : [reply.floor]))
    : embeddedFloors;
  const missingFloorCount = renderedReplies
    ? renderedReplies.filter((reply) => !reply.floor).length
    : replyComments.filter(
        (comment) => isRecord(comment) && optionalNonNegativeInteger(comment.floorIndex ?? comment.floor) === undefined
      ).length;
  const confirmedFirstPage =
    resolvedNodeSeekPostPage(pageDocument, id, responseUrl) === 1 &&
    [postData?.postPage, postData?.post_page].every((page) => page === undefined || nodeSeekPositiveId(page) === 1);
  const pageCount = postData && nodeSeekEmbeddedPostPageCount(postData);
  const complete = paged.replies.length === replyCandidates && paged.replyNextPage !== 1;
  const result = {
    ...paged,
    ...(confirmedFirstPage && pageCount && pageCount >= pages.lastPage ? { nodeSeekLastPage: pageCount } : {}),
    ...(confirmedFirstPage && complete
      ? {
          nodeSeekFirstPage: {
            confirmedFloors: renderedReplies ? confirmedFloors.concat(embeddedFloors) : confirmedFloors,
            linkedPage: pages.lastPage
          }
        }
      : {}),
    ...(pollOwners.pendingOpening.length
      ? deferOpening({ source: 'nodeseek', pollIds: pollOwners.pendingOpening })
      : {}),
    ...(options.deferPolls && pollOwners.pendingIds.length ? { nodeSeekReplyPollIds: pollOwners.pendingIds } : {}),
    replyWatermark: confirmedNodeSeekWatermark(
      {
        items: paged.replies,
        confirmedFloors,
        currentPage: 1,
        resolvedPageConfirmed: confirmedFirstPage,
        hasMore: Boolean(paged.replyHasMore) || !complete,
        nextPage: paged.replyNextPage ?? null
      },
      paged.replyCount === 0
    ),
    mediaReferrer: { documentUrl },
    replyCompleteness: complete ? ('complete' as const) : ('partial' as const)
  };
  const parsed = annotateSourceDiagnosticSummary(result, {
    parserVariant: rendered ? 'rendered-topic' : 'embedded-topic',
    candidateCount: 1 + replyCandidates,
    validCount: 1 + result.replies.length,
    partialErrorCount: pollOwners.partialErrorCount,
    missingFloorCount
  });
  acceptForumReadResponse(response);
  return parsed;
}

type NodeSeekInitialTopic = TopicDetail & {
  /** Evidence for reusing the same read, without retaining a second copy of its replies. */
  nodeSeekFirstPage?: { confirmedFloors: number[]; linkedPage: number };
};

type NodeSeekChronologicalRepliesOptions = NodeSeekOptions & {
  page?: number;
  limit?: number;
  offset?: number | null;
  orderedWindow?: boolean;
  replyCount?: number;
  targetReply?: ReplyLocationTarget;
  initialTopic?: NodeSeekInitialTopic;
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
  const unseen = new Set(result.confirmedFloors);
  const lastFloor = page * NODESEEK_FLOORS_PER_PAGE;
  let highest = 0;
  for (const { floor, replyLocationConflict } of result.items) {
    if (
      replyLocationConflict ||
      floor === undefined ||
      floor <= lastFloor - NODESEEK_FLOORS_PER_PAGE ||
      floor > lastFloor ||
      !unseen.delete(floor)
    )
      return;
    highest = Math.max(highest, floor);
  }
  return highest;
}

function projectNodeSeekOrderedPageItems(
  items: RepliesResponse['items'],
  page: number,
  confirmed: ReadonlySet<number>
) {
  const firstFloor = (page - 1) * NODESEEK_FLOORS_PER_PAGE + 1;
  const lastFloor = page * NODESEEK_FLOORS_PER_PAGE;
  let inWindow = 0;
  for (const floor of confirmed) {
    if (floor >= firstFloor && floor <= lastFloor) inWindow++;
  }

  const byLocation = new Map<string, (typeof items)[number]>();
  const unlocated: typeof items = [];
  for (const reply of items) {
    const floor = reply.replyLocationConflict ? undefined : positiveReplyLocation(reply.floor);
    if (floor && (floor < firstFloor || floor > lastFloor) && confirmed.has(floor)) {
      if (reply.hot || reply.pinned) continue;
      // A sparse window alone cannot prove that the origin returned the wrong page.
      if (inWindow === NODESEEK_FLOORS_PER_PAGE) throw new Error('NodeSeek 原站未确认请求的回复页');
    }
    const commentId = positiveReplyLocation(reply.commentId);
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
  const confirmed = new Set(result.confirmedFloors);
  const items = projectNodeSeekOrderedPageItems(result.items, page, confirmed);
  const retained = new Set<number>();
  let partial = result.completeness === 'partial' || items.length !== result.items.length;
  let previous: number | undefined;
  // The projected rows are already sorted by floor. Only gaps between distinct confirmed floors matter.
  for (const item of items) {
    const floor = positiveReplyLocation(item.floor);
    if (item.replyLocationConflict || !floor || !confirmed.has(floor)) {
      partial = true;
      continue;
    }
    if (previous !== undefined && floor > previous + 1) partial = true;
    previous = floor;
    retained.add(floor);
  }
  const confirmedFloors = result.confirmedFloors?.filter((floor) => retained.has(floor)) ?? [];
  return copySourceDiagnosticSummary(
    { ...result, completeness: partial ? 'partial' : 'complete', confirmedFloors, items },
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
  initial: NodeSeekChronologicalReplies
) {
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
  first: NodeSeekChronologicalReplies
) {
  const pages = [first];
  const limit = options.limit || 30;
  let tail = first;
  let count = first.items.length;
  while (count < limit && tail.hasMore && tail.nextPage) {
    const page = tail.nextPage;
    if (page <= (tail.currentPage ?? 0)) break;
    const window = await getNodeSeekRepliesChronological(id, {
      ...options,
      page,
      offset: tail.nextOffset,
      limit: limit - count,
      orderedWindow: true
    });
    const next = projectNodeSeekOrderedPage(window, page);
    // Legacy start reads can lack page evidence entirely. Never mix them into a confirmed cursor.
    if (tail.resolvedPageConfirmed || next.responsePageResolved) assertNodeSeekAdjacentPageEvidence(next, page);
    else if (!next.items.length) throw new Error('NodeSeek 原站回复窗口为空');
    tail = next;
    pages.push(tail);
    count += tail.items.length;
  }
  if (pages.length === 1) return { result: first, tail };
  const combined: NodeSeekChronologicalReplies = {
    ...first,
    items: pages.flatMap((window) => window.items),
    confirmedFloors: pages.flatMap((window) => window.confirmedFloors ?? []),
    completeness: pages.some((window) => window.completeness === 'partial') ? 'partial' : 'complete',
    hasMore: tail.hasMore,
    nextPage: tail.nextPage,
    nextOffset: tail.nextOffset
  };
  return { result: mergeSourceDiagnosticSummaries(combined, 'multi-page-replies', pages), tail };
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
    missingFloorCount,
    isExpectedEmpty: candidateCount === 0,
    hasRepeatedCursor: result.nextPage === page && result.nextOffset === offset
  });
}

function positiveReplyLocation(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nodeSeekInitialWindow(id: string, topic: NodeSeekInitialTopic | undefined) {
  if (
    topic?.source !== 'nodeseek' ||
    topic.id !== id ||
    !topic.nodeSeekFirstPage ||
    topic.replyCompleteness !== 'complete' ||
    topic.replyNextPage === 1
  )
    return;
  const nextPage = topic.replyNextPage ?? null;
  return projectNodeSeekOrderedPage(
    {
      items: topic.replies,
      currentPage: 1,
      currentOffset: 0,
      previousPage: null,
      previousOffset: null,
      nextPage,
      nextOffset: nextPage ? (nextPage - 1) * NODESEEK_FLOORS_PER_PAGE : null,
      hasMore: Boolean(nextPage),
      nodeSeekLastPage: Math.max(topic.nodeSeekFirstPage.linkedPage, topic.nodeSeekLastPage ?? 1),
      confirmedFloors: topic.nodeSeekFirstPage.confirmedFloors,
      resolvedPageConfirmed: true
    },
    1
  );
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
    const initialTopic = cursor ? undefined : options.initialTopic;
    const opening = options.verification ? undefined : nodeSeekInitialWindow(id, initialTopic);
    let pagesRead = initialTopic ? 1 : 0;
    const hintedPage = positiveReplyLocation(target.pageHint);
    // Recent notifications often land at the end. A miss cannot rule out any other page by comment id.
    const firstPage =
      hintedPage ||
      (floor ? Math.floor((floor - 1) / NODESEEK_FLOORS_PER_PAGE) + 1 : opening && initialTopic?.nodeSeekLastPage) ||
      positiveReplyLocation(options.page) ||
      1;
    const fetchPage = async (page: number) => {
      if (page === 1 && opening) return opening;
      pagesRead++;
      return getNodeSeekRepliesChronological(id, {
        ...options,
        // Inspect the entire physical page before filtering pinned and hot copies.
        limit: Number.MAX_SAFE_INTEGER,
        offset: null,
        page,
        targetReply: undefined
      });
    };
    const readPage = async (page: number) => {
      const result = await fetchPage(page);
      assertNodeSeekResolvedPage(result, page);
      return result;
    };
    const hasTarget = (result: NodeSeekChronologicalReplies) => {
      if (!commentId && floor && !result.confirmedFloors?.includes(floor)) {
        return false;
      }
      return Boolean(findReplyLocation(result.items, target));
    };
    let seedPage = cursor?.seedPage ?? firstPage;
    let nextPage = cursor?.nextPage ?? (opening ? 2 : 1);
    let lastPage = cursor?.lastPage ?? seedPage;
    if (!cursor) {
      if (opening && firstPage !== 1 && commentId && hasTarget(opening)) return opening;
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
      const firstWindow = seedResult === opening ? seedResult : projectNodeSeekOrderedPage(seedResult, seedPage);
      if (hasTarget(firstWindow)) return firstWindow;
      lastPage = Math.max(
        seedPage,
        opening?.nodeSeekLastPage ?? 1,
        firstWindow.nodeSeekLastPage ?? 1,
        firstWindow.nextPage ?? 1
      );
    }
    if (commentId) {
      for (; nextPage <= lastPage; nextPage++) {
        if (nextPage === seedPage) continue;
        if (pagesRead >= NODESEEK_TARGET_PAGE_BUDGET) {
          throw new NodeSeekReplySearchIncomplete({ topicId: id, commentId, nextPage, lastPage, seedPage });
        }
        const result = projectNodeSeekOrderedPage(await readPage(nextPage), nextPage);
        if (hasTarget(result)) return result;
        lastPage = Math.max(lastPage, result.nodeSeekLastPage || nextPage, result.nextPage || nextPage);
      }
    }
    throw new Error(commentId ? 'NodeSeek 目标评论未找到' : 'NodeSeek 目标楼层未找到');
  }
  const page = options.page || 1;
  const limit = options.limit || 30;
  const { postData, isAdmin, pages, rendered, resolvedPage } = await fetchTopicPageData(id, page, requestOptions);
  const lockedForEdit = Boolean(postData && optionalBoolean(postData.locked) === true && !isAdmin);
  const hasOffset = typeof options.offset === 'number' && options.offset >= 0;
  const offset = hasOffset ? (options.offset as number) : 0;
  const floorOffset = hasOffset ? offset : (page - 1) * NODESEEK_FLOORS_PER_PAGE;
  const originLastPage = Math.max(pages.lastPage, postData ? nodeSeekEmbeddedPostPageCount(postData) || page : page);
  const originNextPage = pages.nextPage || (page < originLastPage ? page + 1 : null);
  const renderedRows = rendered && (rendered.replies.length || !postData) ? rendered.replies : undefined;
  if (!renderedRows && !postData) throw new Error('NodeSeek 主题解析失败');
  const comments = postData ? arrayField(postData.comments) : [];
  const firstPage = page <= 1;
  const verifiedId = options.verification?.commentId;
  const candidateCount = renderedRows?.length ?? Math.max(0, comments.length - (firstPage ? 1 : 0));

  // Rendered rows can borrow floor evidence from embedded data. Inferred positions never count as evidence.
  const confirmed = new Set<number>();
  let missingFloorCount = 0;
  for (const reply of renderedRows ?? []) {
    const floor = optionalNonNegativeInteger(reply.floor);
    if (floor && floor > 0) confirmed.add(floor);
    if (!reply.floor) missingFloorCount++;
  }
  let verifiedCount = 0;
  for (let index = 0; index < comments.length; index++) {
    const comment = comments[index];
    if (!isRecord(comment)) continue;
    if (!renderedRows && verifiedId !== undefined && nodeSeekPositiveId(comment.commentId) === verifiedId) {
      if (++verifiedCount > 1) throw new Error('NodeSeek 返回了多条同 ID 的回复');
    }
    if (!renderedRows && firstPage && index === 0) continue;
    const floor = optionalNonNegativeInteger(comment.floorIndex ?? comment.floor);
    if (floor && floor > 0) confirmed.add(floor);
    if (!renderedRows && floor === undefined) missingFloorCount++;
  }

  const startFloor = firstPage ? 0 : floorOffset;
  const embedded = normalizeReplies(comments, {
    contentOverrides: renderedRows,
    skipFirst: firstPage,
    floorOffset: startFloor,
    lockedForEdit
  });
  let rows = embedded;
  if (renderedRows && verifiedId !== undefined) {
    const raw = embedded.filter((reply) => reply.commentId === verifiedId);
    const visible = renderedRows.filter((reply) => reply.commentId === verifiedId);
    if (raw.length > 1 || visible.length > 1) throw new Error('NodeSeek 返回了多条同 ID 的回复');
    rows = visible[0] ? [mergeRenderedNodeSeekReply(visible[0], raw[0])] : raw;
  } else if (renderedRows) {
    rows = mergeRenderedNodeSeekReplies(renderedRows, embedded, startFloor);
  }

  const ordered = options.orderedWindow ? projectNodeSeekOrderedPageItems(rows, page, confirmed) : rows;
  const items = firstPage ? ordered.slice(offset, offset + limit) : ordered;
  const consumed = offset + items.length;
  const withinPage = firstPage && consumed < ordered.length;
  const nextPage = withinPage ? page : originNextPage;
  const partial = (!renderedRows && rows.length !== candidateCount) || ordered.length !== rows.length;
  const result = {
    confirmedFloors: [...confirmed],
    currentPage: resolvedPage || page,
    currentOffset: floorOffset,
    nodeSeekLastPage: originLastPage,
    previousPage: page > 1 ? page - 1 : null,
    previousOffset: page > 1 ? Math.max(0, floorOffset - NODESEEK_FLOORS_PER_PAGE) : null,
    responsePageResolved: Boolean(resolvedPage),
    resolvedPageConfirmed: resolvedPage === page,
    ...(partial ? { completeness: 'partial' as const } : {}),
    items,
    hasMore: Boolean(nextPage),
    nextPage,
    nextOffset: withinPage ? consumed : nextPage ? (nextPage - 1) * NODESEEK_FLOORS_PER_PAGE : null
  };
  return annotateNodeSeekReplies(result, {
    parserVariant: renderedRows ? 'rendered-replies' : 'embedded-replies',
    candidateCount,
    missingFloorCount,
    offset,
    page
  });
}

export type NodeSeekTopicReplyPage = {
  topicId: string;
  order: ReplyOrder;
  page: RepliesResponse;
  pollIds: readonly string[];
};

async function prepareReplyPagePolls(page: RepliesResponse, options: NodeSeekOptions, ids?: readonly string[]) {
  const pollOwners = await readNodeSeekPagePolls(page.items, options, ids);
  const { nodeSeekPendingPollIds: previousPending, ...window } = page;
  const prepared = copySourceDiagnosticSummary(
    {
      ...window,
      items: pollOwners.replies,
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
    initialTopic?: NodeSeekInitialTopic;
    deferPolls?: boolean;
  }
): Promise<RepliesResponse> {
  const { order, position } = options;
  if (options.signal?.aborted) throw new RequestCanceledError();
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
    return options.deferPolls ? seed.page : prepareReplyPagePolls(seed.page, options, seed.pollIds);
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
    orderedWindow: position.kind !== 'target'
  });
  const projected = position.kind !== 'target' ? projectNodeSeekOrderedPage(initial, requestPosition.page) : initial;
  const { page, result: chronological } =
    position.kind === 'start' && order === 'newest'
      ? await resolveNodeSeekTailChronological(id, options, requestPosition.page, projected)
      : { page: requestPosition.page, result: projected };
  const fill = order === 'oldest' && position.kind !== 'target' && options.fillPages;
  if (
    position.kind === 'cursor' ||
    (position.kind === 'start' && (!chronological.items.length || (fill && chronological.responsePageResolved)))
  ) {
    assertNodeSeekAdjacentPageEvidence(chronological, page, {
      allowEmpty:
        position.kind === 'start' &&
        options.replyCount === 0 &&
        page === 1 &&
        !chronological.hasMore &&
        !chronological.nextPage
    });
  }
  const { result, tail } = fill
    ? await fillNodeSeekRepliesLimit(id, options, chronological)
    : { result: chronological, tail: chronological };
  const { nodeSeekLastPage: _nodeSeekLastPage, responsePageResolved: _responsePageResolved, ...replyWindow } = result;
  const oriented = orientReplyWindow(
    copySourceDiagnosticSummary(
      {
        ...replyWindow,
        replyWatermark: confirmedNodeSeekWatermark(tail, options.replyCount === 0),
        completeness: replyWindow.completeness || 'partial'
      },
      result
    ),
    order
  );
  return options.deferPolls ? oriented : prepareReplyPagePolls(oriented, options);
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
  const data = await fetchNodeSeekJson(`/api/account/find/${encodeURIComponent(requestedUsername)}`, options);
  return parseNodeSeekUserReference(requestedUsername, data);
}

export async function getNodeSeekProfileRecord(id: string, options: NodeSeekOptions = {}) {
  const requestedId = id.trim();
  if (!/^\d+$/.test(requestedId)) throw new Error('NodeSeek 用户主页需要数字用户 ID');
  const data = await fetchNodeSeekJson(`/api/account/getInfo/${encodeURIComponent(requestedId)}?readme=1`, options);
  return parseNodeSeekUserIdentity(requestedId, data);
}

export async function getNodeSeekUserDetails(id: string, options: NodeSeekOptions = {}): Promise<UserDetails> {
  return parseNodeSeekUserDetails(id.trim(), await getNodeSeekProfileRecord(id, options));
}

export async function getNodeSeekUserTopics(profile: UserDetails, options: NodeSeekOptions = {}) {
  const page = parsePositiveInteger(options.cursor) || 1;
  const data = await fetchNodeSeekJson(
    `/api/content/list-discussions?uid=${encodeURIComponent(profile.id)}&page=${page}`,
    options
  );
  if (!isRecord(data) || !Array.isArray(data.discussions)) throw new Error('NodeSeek 主题列表响应不完整');
  return parseNodeSeekUserTopics(profile, data.discussions, page);
}

export async function getNodeSeekUserReplies(profile: UserDetails, options: NodeSeekOptions = {}) {
  const page = parsePositiveInteger(options.cursor) || 1;
  const data = await fetchNodeSeekJson(
    `/api/content/list-comments?uid=${encodeURIComponent(profile.id)}&page=${page}`,
    options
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
  const trimmedQuery = query.trim();
  const page = options.page || 1;
  if (!trimmedQuery) {
    return annotateSourceDiagnosticSummary(
      { items: [], errors: {}, hasMore: false, nextPage: null },
      {
        parserVariant: 'search-empty-query',
        candidateCount: 0,
        validCount: 0,
        isExpectedEmpty: true
      }
    );
  }
  if (options.authenticated !== true) {
    throw Object.assign(new Error('NodeSeek 匿名搜索由外部浏览器提供'), {
      kind: 'login-required' as const,
      loginRequired: true,
      reason: 'login-required',
      source: 'nodeseek' as const
    });
  }

  const sourceResult = await fetchNodeSeekTextResult(searchPath(trimmedQuery, page, options.filter), options);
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
    isExpectedEmpty: candidateCount === 0,
    hasRepeatedCursor: nextPage === page
  });
  acceptForumReadResponse(sourceResult.response);
  return parsed;
}
