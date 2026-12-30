import { isOrdinaryHome, type FeedPageReads, type RestoringFeedSession } from './feedPageReads';
import { prepareForumRead, type DeferReadRecovery } from './forumSourceReadAttempt';
import { createReadingBatchLoader } from './readingBatches';
import {
  getCategories as getForumCategories,
  getFeed as getForumFeed,
  getAggregateFeed,
  getFeedSource,
  type CategoryRequest,
  type FeedRequest
} from './feedRead';
import { READ_PREPARATION_BUDGET_MS, readWithinAggregateSourceBudget } from './readAggregation';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import type { YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import type {
  getReply as getForumReply,
  getReplies as getForumReplies,
  getTopic as getForumTopic,
  TopicRequest,
  RepliesRequest,
  ReplyRequest,
  UserDetailsRequest,
  UserActivityRequest
} from './sourceRead';
import type { TopicSearchRequest } from './searchRead';
import type {
  searchLinuxDoSemantic as searchLinuxDoSemanticDirect,
  searchLinuxDoTags,
  searchLinuxDoUsers
} from '@/sources/linuxdo/search';
import { resolveNodeSeekUser as resolveNodeSeekUserDirect } from '@/sources/nodeseek/reader';
import { LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import {
  getLinuxDoEmojiUrls,
  getLinuxDoNewTopics,
  type LinuxDoOptions,
  type LinuxDoReadAuth
} from '@/sources/linuxdo/reader';
import type { NewTopicListener, NewTopicSession } from '@/sources/linuxdo/newTopics';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RequestCanceledError,
  RequestTimeoutError,
  withAbortableTimeout,
  withRequestBeforeSend
} from '@/platform/network/request';
import { createAccountDataReads } from './accountDataReads';
import {
  captureReadSession,
  type ReadOwner,
  type ReadGatewayReadContext,
  type ReadSessionDependencies,
  type SiteReadAccess
} from './readSession';
import { runReadAttempts, type ReadTransport } from './readAttempt';
import { currentReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { errorRequiresAccountRecheck, sourceErrorFromUnknown } from './sourceErrors';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticOperation,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { copySourceDiagnosticSummary, sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { FeedResponse, FeedSource, Source, Topic, TopicDetail, TopicExtrasTarget } from '@/domain/forum/models';
import {
  prepareRepliesContent,
  prepareReplyContent,
  prepareTopicContent,
  type PreparedRepliesResponse,
  type PreparedReply,
  type PreparedTopicDetail
} from '@/domain/forum/topicContentSplit';
import {
  forumReadPlans,
  blockedReadError,
  sameReadAccess,
  resolveForumReadPlan,
  restoringFeedPlan,
  type AggregateForumReadPlan,
  type ForumReadOperation,
  type ForumReadPlan,
  type ForumReadSession
} from '@/domain/forum/readPlan';
import {
  isSessionSource,
  sourcesInCatalogOrder,
  type DiscourseSource,
  type SessionSource
} from '@/domain/forum/sourceCatalog';

import type { DiscourseReadingRuntime } from './discourseReadingRuntime';
import { collectLinuxDoReading, getLinuxDoReadingBatch, getLinuxDoTopicReading } from '@/sources/linuxdo/reading';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import type { PagePosition } from '@/domain/forum/pagination';

const loadSourceRead = () => import('./sourceRead');
const loadSearchRead = () => import('./searchRead');
const loadLinuxDoSearch = () => import('@/sources/linuxdo/search');

const loadLinuxDoInteractionConfigModule = () => import('@/sources/linuxdo/interactionConfig');
const loadLinuxDoNewTopics = () => import('@/sources/linuxdo/newTopics');
const loadLinuxDoTopicCreation = () => import('@/sources/linuxdo/topicCreation');
const loadLinuxDoTopicEditing = () => import('@/sources/linuxdo/topicEditing');
const loadNodeSeekTopicEditing = () => import('@/sources/nodeseek/topicEditing');
const loadYaohuoTopicEditing = () => import('@/sources/yaohuo/topicEditing');
const loadYaohuoReader = () => import('@/sources/yaohuo/reader');

type GetTopicOptions = Parameters<typeof getForumTopic>[0];

export async function getTopic(options: GetTopicOptions, trace?: DiagnosticTrace): Promise<PreparedTopicDetail> {
  const { getTopic: getForumTopic } = await loadSourceRead();
  const detail = await getForumTopic({ ...options, diagnosticTrace: trace });
  const sourcePreparedAndTraced = options.source === 'nodeseek' && Boolean(detail.preparedContent);
  if (trace && !sourcePreparedAndTraced) {
    markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  }
  const preparedDetail = prepareTopicContent(detail);
  if (trace && !sourcePreparedAndTraced) {
    markDiagnosticStage(trace, 'parse', {
      source: options.source,
      state: 'content-plan-ready',
      plannedRowCount: preparedDetail.preparedContent.contentPlan.rows.length,
      networkMediaCount: preparedDetail.preparedContent.contentPlan.previewImages.length
    });
  }
  const prepared = preparedDetail === detail ? preparedDetail : copySourceDiagnosticSummary(preparedDetail, detail);
  const result: PreparedTopicDetail = prepared.replyCompleteness
    ? prepared
    : copySourceDiagnosticSummary({ ...prepared, replyCompleteness: 'partial' }, prepared);
  return result;
}

type GetRepliesOptions = Parameters<typeof getForumReplies>[0];

export async function getReplies(
  options: GetRepliesOptions,
  trace?: DiagnosticTrace
): Promise<PreparedRepliesResponse> {
  const { getReplies: getForumReplies } = await loadSourceRead();
  const response = await getForumReplies(options);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  const preparedResponse = prepareRepliesContent(response, options.source, options.id);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'content-plan-ready' });
  const prepared =
    preparedResponse === response ? preparedResponse : copySourceDiagnosticSummary(preparedResponse, response);
  const result: PreparedRepliesResponse = prepared.completeness
    ? prepared
    : copySourceDiagnosticSummary({ ...prepared, completeness: 'partial' }, prepared);
  return result;
}

async function getReply(options: Parameters<typeof getForumReply>[0], trace?: DiagnosticTrace): Promise<PreparedReply> {
  const { getReply: getForumReply } = await loadSourceRead();
  const reply = await getForumReply(options);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  const prepared = prepareReplyContent(reply, options.source, 'quoted-reply');
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'content-plan-ready' });
  const result: PreparedReply = prepared === reply ? prepared : copySourceDiagnosticSummary(prepared, reply);
  return result;
}

type ReadGatewayDependencies = ReadSessionDependencies & {
  getRestoringFeedSession?: (source: SessionSource) => RestoringFeedSession | undefined;
  reading: DiscourseReadingRuntime;
  beforeRequest: () => Promise<void>;
  getReadRouteSignal?: () => Promise<AbortSignal>;
  getVisibleContentSources: () => readonly Source[];
  linuxDoUserAgent: () => string;
  nodeSeekUserAgent: () => string;
  readSessionRuntimeSnapshot: (source: SessionSource) => ForumReadSession;
};

type NodeSeekVerification = { identityKey: string; sessionEpoch: number; commentId?: number };
type ManagedGetTopicOptions = TopicRequest & { nodeSeekVerification?: NodeSeekVerification };
type ManagedGetRepliesOptions = RepliesRequest & {
  privateMessageScope?: Topic['privateMessageScope'];
  nodeSeekVerification?: NodeSeekVerification;
};
type ManagedResolveNodeSeekUserOptions = {
  signal?: AbortSignal;
  username: string;
};
type ManagedDiscourseOptions = Pick<LinuxDoOptions, 'signal' | 'timeoutMs'> & {
  source: DiscourseSource;
};
type ManagedTagOptionSearchOptions = Pick<
  NonNullable<Parameters<typeof searchLinuxDoTags>[0]>,
  'categoryId' | 'limit' | 'query'
> &
  ManagedDiscourseOptions;
type ManagedUserOptionSearchOptions = Pick<Parameters<typeof searchLinuxDoUsers>[0], 'categoryId' | 'limit' | 'term'> &
  ManagedDiscourseOptions;
type ManagedSemanticTopicSearchOptions = Omit<
  NonNullable<Parameters<typeof searchLinuxDoSemanticDirect>[1]>,
  'fetcher' | 'linuxDoAccess'
> & { query: string; source: 'linuxdo' };
type RestoringFeedAccess = ForumReadSession & { matches: (url: string) => Promise<boolean> };
type ReadResultContext = Pick<ReadGatewayReadContext, 'trace' | 'getSelectedFeedTopicIds'>;
type FeedContext = ReadResultContext & {
  plan: ForumReadPlan | AggregateForumReadPlan;
  pageReads: FeedPageReads;
  onProgress?: (result: FeedResponse) => void;
};

function siteScope(plan: ForumReadPlan, session?: ForumReadSession) {
  // A public home page stays usable when a pending login expires.
  const owner = plan.state === 'ready' && plan.operation === 'feed' && plan.lane === 'public' ? undefined : session;
  return JSON.stringify([plan.cacheScope, owner?.identityKey, owner?.sessionEpoch]);
}

function summarizeReadResult(result: unknown) {
  const value = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
  const errors =
    value.errors && typeof value.errors === 'object' ? Object.values(value.errors).filter(Boolean).length : 0;
  const summary: { -readonly [Key in keyof DiagnosticFields]: DiagnosticFields[Key] } = {
    hasResult: result !== null && result !== undefined,
    partialErrorCount: errors
  };
  if (Array.isArray(result)) {
    summary.itemCount = result.length;
  }
  for (const [field, diagnosticField] of [
    ['items', 'itemCount'],
    ['replies', 'replyCount'],
    ['topics', 'topicCount']
  ] as const) {
    if (Array.isArray(value[field])) {
      summary[diagnosticField] = value[field].length;
    }
  }
  if (typeof value.hasMore === 'boolean') summary.hasMore = value.hasMore;
  if ('nextPage' in value) {
    summary.hasNextPage = typeof value.nextPage === 'number';
  }
  if ('nextCursor' in value) {
    summary.hasNextCursor = Boolean(value.nextCursor);
  }
  if (typeof value.currentPage === 'number') {
    summary.resolvedPage = value.currentPage;
  }
  if (typeof value.contentHtml === 'string') {
    summary.hasContent = Boolean(value.contentHtml.trim());
  }
  const adapterSummary = sourceDiagnosticSummary(result);
  if (adapterSummary) {
    Object.assign(summary, adapterSummary);
  }
  return summary satisfies DiagnosticFields;
}

function assertPrivateMessageSession(expected: Topic['privateMessageScope'], auth?: LinuxDoReadAuth) {
  if (expected && (auth?.identityKey !== expected.identityKey || auth.sessionEpoch !== expected.sessionEpoch))
    throw new Error('私信所属登录会话已变化，请从消息列表重新打开');
}

export function createReadGateway<Dependencies extends ReadGatewayDependencies>(dependencies: Dependencies) {
  let linuxDoSubscription: { scope: string; identityKey: string; session: NewTopicSession } | undefined;
  function nodeSeekVerifiedTarget(source: Source, expected?: NodeSeekVerification) {
    if (!expected) return undefined;
    const session = dependencies.readSessionRuntimeSnapshot('nodeseek');
    if (
      source !== 'nodeseek' ||
      !session.authenticated ||
      session.identityTrust !== 'confirmed' ||
      session.identityKey !== expected.identityKey ||
      session.sessionEpoch !== expected.sessionEpoch ||
      !/^nodeseek:[1-9]\d*$/.test(expected.identityKey)
    )
      throw new RequestCanceledError();
    return { userId: expected.identityKey.slice('nodeseek:'.length), commentId: expected.commentId };
  }
  const currentEnabledSources = dependencies.getVisibleContentSources;
  function captureAccess(source: Source, enabled: readonly Source[]) {
    const session = isSessionSource(source) ? dependencies.readSessionRuntimeSnapshot(source) : undefined;
    const included = enabled.includes(source);
    return {
      session,
      plan: (operation: ForumReadOperation) => resolveForumReadPlan(source, operation, included, session)
    };
  }
  function captureSite(source: Source, operation: ForumReadOperation, enabled: readonly Source[]) {
    const access = captureAccess(source, enabled);
    return { session: access.session, plan: access.plan(operation) };
  }
  const getReadPlan = (source: Source, operation: ForumReadOperation) =>
    captureAccess(source, currentEnabledSources()).plan(operation);
  const getReadPlans = <Op extends ForumReadOperation>(source: Source, ...operations: Op[]) =>
    forumReadPlans(operations, captureAccess(source, currentEnabledSources()).plan);
  function feedReadingScope(plan: ForumReadPlan, session?: ForumReadSession) {
    return `${plan.cacheScope}:${session?.identityKey ?? ''}:${dependencies.reading.scope() ?? ''}`;
  }

  function trackRead(
    source: FeedSource,
    operationName: DiagnosticOperation,
    readOperation: ForumReadOperation,
    context?: ReadResultContext,
    intentFields: DiagnosticFields = {}
  ) {
    const ownsTrace = !context?.trace;
    const trace = context?.trace || beginDiagnosticTrace('source', operationName, { source, ...intentFields });
    if (context?.trace && Object.keys(intentFields).length) {
      markDiagnosticStage(trace, 'guard', { source, ...intentFields });
    }

    function cancel(stale: boolean, error?: unknown): never {
      if (ownsTrace)
        finishDiagnosticTrace(trace, stale ? 'stale' : 'canceled', {
          source,
          reason: stale ? 'superseded' : 'canceled'
        });
      throw error instanceof RequestCanceledError ? error : new RequestCanceledError();
    }
    function fail(error: unknown, info: ReturnType<typeof sourceErrorFromUnknown> | 'blocked'): never {
      if (ownsTrace) {
        const reason = normalizeDiagnosticReason(error);
        const denied =
          info === 'blocked' ||
          reason === 'login_required' ||
          reason === 'verification_required' ||
          reason === 'permission_denied';
        finishDiagnosticTrace(trace, denied ? 'blocked' : 'failure', { source, reason });
      }
      if (info === 'blocked' || error instanceof LinuxDoCreditError) throw error;
      throw Object.assign(error instanceof Error ? error : new Error(info.message), info);
    }
    function complete<T>(
      result: T,
      readingRequest?: ReturnType<DiscourseReadingRuntime['startRequest']>,
      scope?: string,
      signal?: AbortSignal
    ): T {
      if (readingRequest) {
        if (signal?.aborted) throw new RequestCanceledError();
        const { snapshots, missing } = collectLinuxDoReading(result, {
          source,
          operation: readOperation,
          scope,
          state: dependencies.reading.state(),
          getSelectedFeedTopicIds: context?.getSelectedFeedTopicIds
        });
        dependencies.reading.observe(snapshots, readingRequest);
        if (missing.size && ['feed', 'search', 'semantic-search', 'user-profile'].includes(readOperation)) {
          void getReadingBatch([...missing], signal).catch(() => undefined);
        }
      }
      const summary = summarizeReadResult(result);
      markDiagnosticStage(trace, 'parse', { source, ...summary });
      const parseEmpty = summary.isParseEmpty === true;
      const degraded = parseEmpty || summary.hasDegradation === true || Number(summary.partialErrorCount || 0) > 0;
      if (ownsTrace) {
        finishDiagnosticTrace(
          trace,
          parseEmpty ? (Number(summary.validCount || 0) > 0 ? 'partial' : 'failure') : degraded ? 'partial' : 'success',
          { source, ...(parseEmpty ? { reason: 'parse_empty' } : {}) }
        );
      } else if (parseEmpty) {
        hintDiagnosticOutcome(trace, Number(summary.validCount || 0) > 0 ? 'partial' : 'failure', {
          source,
          reason: 'parse_empty'
        });
      } else if (degraded) {
        hintDiagnosticOutcome(trace, 'partial', { source });
      }
      return result;
    }
    return { trace, cancel, fail, complete };
  }

  const read = async <T>(
    source: Source,
    operationName: DiagnosticOperation,
    request: ForumReadOperation | { feedPage: ReadOwner; defer?: DeferReadRecovery; timeoutMs?: number },
    operation: (
      credentials: ReadTransport &
        SiteReadAccess & {
          siteScope?: string;
          yaohuoLocalCategories?: boolean;
          beforeRequest?: () => Promise<void>;
          signal?: AbortSignal;
          trace: DiagnosticTrace;
        },
      isCurrent: () => boolean
    ) => Promise<T>,
    context?: ReadGatewayReadContext,
    signal?: AbortSignal,
    intentFields: DiagnosticFields = {},
    restoring?: RestoringFeedAccess
  ) => {
    // Reading batches and new-topic probes share feed permissions, but only a
    // page can be served entirely from the cursor's buffered items.
    const readOperation = typeof request === 'string' ? request : 'feed';
    const owner = typeof request === 'string' ? 'request' : request.feedPage;
    const preparationDeadline = Date.now() + READ_PREPARATION_BUDGET_MS;
    let activeSignal = signal;
    const { trace, cancel, fail, complete } = trackRead(source, operationName, readOperation, context, intentFields);
    const sessions = captureReadSession(
      restoring
        ? {
            ...dependencies,
            fetcher: async (url, init) => {
              const owned = await withAbortableTimeout(() => restoring.matches(url), {
                signal: init?.signal ?? activeSignal,
                timeoutMs: READ_PREPARATION_BUDGET_MS
              });
              if (!owned || init?.signal?.aborted || activeSignal?.aborted) throw new RequestCanceledError();
              return dependencies.fetcher(url, init);
            }
          }
        : dependencies,
      source,
      readOperation,
      context?.plan,
      trace.traceId,
      () => (signal?.aborted ? signal : activeSignal),
      (site, enabled) => {
        const current = captureSite(site, readOperation, enabled);
        if (readOperation !== 'feed' || restoring?.source !== site || !current.session || !enabled.includes(site))
          return current;
        const pending = restoringFeedPlan(current.session, restoring);
        return pending ? { session: current.session, plan: pending } : current;
      },
      owner
    );
    if (!sessions) return cancel(true);
    const { plan, session, authenticated, readIsCurrent, eligible, bindRoute } = sessions;
    if (plan.state === 'blocked') return fail(blockedReadError(plan), 'blocked');
    const readingRequest =
      authenticated?.source === 'linuxdo' && !context?.deferReadingObservation
        ? dependencies.reading.startRequest()
        : undefined;
    const needsNetwork = plan.transport !== 'none';
    const directPage = typeof request !== 'string' && owner === 'request';
    const bounded = owner === 'provider' || (request === 'categories' && needsNetwork);
    const immediate = typeof request === 'string' && request !== 'categories';
    try {
      if (immediate && needsNetwork) {
        if (signal?.aborted) throw new RequestCanceledError();
        const ready = bindRoute();
        if (ready) await withAbortableTimeout(ready, { signal });
      }
      const signedIn = Boolean(authenticated || restoring);
      const discourseAuth: LinuxDoReadAuth | undefined =
        source === 'linuxdo'
          ? {
              authenticated: signedIn,
              categoryCacheScope: restoring ? undefined : plan.cacheScope,
              identityKey: signedIn ? session?.identityKey : undefined,
              sessionEpoch: signedIn || readOperation !== 'feed' ? session?.sessionEpoch : undefined,
              isCurrent: eligible,
              ...(readOperation === 'feed' && signedIn && { readingScope: feedReadingScope(plan, session) }),
              onAccountFailure: sessions.record,
              userAgent: dependencies.linuxDoUserAgent()
            }
          : undefined;
      if (!readIsCurrent()) throw new RequestCanceledError();
      let expectedGeneration = currentReadNetworkRuntimeGeneration();
      const beforeRequest = async () => {
        if (!eligible()) throw new RequestCanceledError();
        if (directPage) {
          const ready = bindRoute();
          if (ready) await withAbortableTimeout(ready, { signal });
        } else await Promise.all([bindRoute(), dependencies.beforeRequest()]);
        if (!eligible()) throw new RequestCanceledError();
        if (directPage) markDiagnosticStage(trace, 'transport', { source, channel: 'direct', state: 'start' });
        expectedGeneration = currentReadNetworkRuntimeGeneration();
      };
      markDiagnosticStage(trace, 'credential', {
        source,
        hasCredential: plan.transport === 'managed-session',
        isCredentialKnown: true
      });
      if (immediate) markDiagnosticStage(trace, 'transport', { source, channel: 'direct', state: 'start' });
      let nodeSeekUserAgent = bounded && source === 'nodeseek' ? dependencies.nodeSeekUserAgent() : undefined;
      const execute = () =>
        runReadAttempts(
          source,
          readOperation,
          trace,
          sessions.fetcher,
          eligible,
          () => expectedGeneration,
          (transport) =>
            operation(
              {
                ...transport,
                ...((readOperation === 'feed' || (readOperation === 'search' && source === 'yaohuo')) && {
                  siteScope: siteScope(plan, session)
                }),
                ...(discourseAuth && { discourseAuth }),
                ...(source === 'nodeseek' && {
                  nodeSeekAuthenticated: signedIn,
                  nodeSeekUserAgent: nodeSeekUserAgent ?? dependencies.nodeSeekUserAgent()
                }),
                ...(readOperation === 'categories' && plan.lane === 'local' ? { yaohuoLocalCategories: true } : {}),
                trace,
                signal: activeSignal,
                ...(directPage && { beforeRequest })
              },
              eligible
            ),
          owner,
          typeof request === 'string' ? undefined : request.defer
        );
      const result = bounded
        ? await readWithinAggregateSourceBudget(
            source,
            signal,
            (sourceSignal) => {
              activeSignal = sourceSignal;
              expectedGeneration = currentReadNetworkRuntimeGeneration();
              return execute();
            },
            {
              preparation: { deadline: preparationDeadline, beforeRequest },
              prepare: async (signal) => {
                if (source === 'nodeseek') nodeSeekUserAgent = await resolveWebViewUserAgent(nodeSeekUserAgent, signal);
                if (discourseAuth)
                  discourseAuth.userAgent = await resolveWebViewUserAgent(discourseAuth.userAgent, signal);
              },
              timeoutMs: typeof request === 'string' ? undefined : request.timeoutMs,
              trace
            }
          )
        : await execute();
      if (!readIsCurrent()) throw new RequestCanceledError();
      const resultRecord = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
      const resultErrors =
        resultRecord.errors && typeof resultRecord.errors === 'object'
          ? (resultRecord.errors as Record<string, unknown>)
          : {};
      const error = resultErrors[source];
      sessions.report(error && typeof error === 'object' && 'reason' in error ? error.reason : undefined, signal);
      if (!readIsCurrent()) throw new RequestCanceledError();
      return complete(result, readingRequest, discourseAuth?.readingScope, activeSignal);
    } catch (error) {
      if (error instanceof RequestCanceledError || (signal?.aborted && !(error instanceof RequestTimeoutError)))
        return cancel(!readIsCurrent(), error);
      if (!readIsCurrent()) return cancel(true);
      const sourceError = sourceErrorFromUnknown(source, error);
      const recheckAccount =
        source === 'linuxdo' &&
        (errorRequiresAccountRecheck(sourceError) ||
          (['topic-creation-context', 'topic-edit-context'].includes(readOperation) &&
            sourceError.kind !== 'verification-required' &&
            error instanceof Error &&
            'status' in error &&
            error.status === 400));
      sessions.report(recheckAccount ? 'account-recheck-required' : sourceError.reason);
      if (!readIsCurrent()) return cancel(true);
      return fail(error, sourceError);
    }
  };

  function readFeedProvider(
    options: FeedRequest,
    plan: ForumReadPlan,
    position: PagePosition,
    signal: AbortSignal,
    parent?: DiagnosticTrace,
    restoring?: RestoringFeedAccess
  ) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return prepareForumRead((defer) =>
      read(
        plan.source,
        'getFeed',
        { feedPage: 'provider', defer, timeoutMs },
        (credentials) =>
          getFeedSource(
            { ...options, ...credentials, source: plan.source, timeoutMs, limit: Math.max(30, options.limit ?? 30) },
            position,
            'provider'
          ),
        { plan, trace: parent, deferReadingObservation: true },
        signal,
        {},
        restoring
      )
    );
  }

  async function composeFeed(options: FeedRequest, page?: FeedContext) {
    const { trace, complete, cancel, fail } = trackRead('all', 'getFeed', 'feed', page);
    if (page?.plan.source !== 'all' || page.plan.operation !== 'feed') return cancel(true);
    const plans = new Map(page.plan.sites.map((site) => [site.source, site]));
    // Blocked sites still belong to the selection. Only ready sites own rows and cursors.
    const currentSites = () => {
      const enabled = currentEnabledSources();
      const sources = sourcesInCatalogOrder(enabled);
      if (sources.length !== plans.size || sources.some((source) => !plans.has(source))) return;
      const current = sources.map((source) => captureSite(source, 'feed', enabled));
      if (current.every(({ plan }) => sameReadAccess(plans.get(plan.source)!, plan, 'all'))) return current;
    };
    const current = currentSites();
    if (!current) return cancel(true);
    if (options.signal?.aborted) return cancel(false);
    const isCurrent = () => !options.signal?.aborted && !!currentSites();
    const linuxDo = options.retained?.retainedSources.includes('linuxdo')
      ? undefined
      : current.find(
          ({ plan }) => plan.source === 'linuxdo' && plan.state === 'ready' && plan.lane === 'authenticated'
        );
    const readingRequest = linuxDo && dependencies.reading.startRequest();
    const scope = linuxDo && feedReadingScope(linuxDo.plan, linuxDo.session);
    try {
      const result = await getAggregateFeed({
        ...options,
        sites: current
          .filter(({ plan }) => plan.state === 'ready')
          .map(({ plan, session }) => [plan.source, siteScope(plan, session)]),
        isCurrent,
        onProgress: page.onProgress,
        readSite: (source, position) => {
          const site = plans.get(source)!;
          return page.pageReads.read(site, position, (signal) =>
            readFeedProvider(options, site, position, signal, trace)
          );
        }
      });
      if (!isCurrent()) throw new RequestCanceledError();
      return complete(result, readingRequest, scope, options.signal);
    } catch (error) {
      const stale = !currentSites();
      if (stale || error instanceof RequestCanceledError || options.signal?.aborted) return cancel(stale, error);
      return fail(error, sourceErrorFromUnknown('all', error));
    }
  }

  const readUserProfile = <Options extends UserDetailsRequest | UserActivityRequest, T>(
    options: Options,
    operation: (input: Options & SiteReadAccess) => Promise<T>,
    context?: ReadGatewayReadContext
  ) =>
    read(
      options.source,
      'getUserProfile',
      'user-profile',
      (credentials) => operation({ ...options, ...credentials }),
      context,
      options.signal
    );

  const readDiscourse = <Request extends ManagedDiscourseOptions, T>(
    diagnostic: DiagnosticOperation,
    operation: ForumReadOperation,
    { source, ...options }: Request,
    load: (input: Omit<Request, 'source'> & Pick<LinuxDoOptions, 'linuxDoAccess' | 'fetcher'>) => Promise<T>,
    context?: ReadGatewayReadContext
  ) =>
    read(
      source,
      diagnostic,
      operation,
      ({ discourseAuth, fetcher }) => load({ ...options, linuxDoAccess: discourseAuth, fetcher }),
      context,
      options.signal
    );

  const getReadingBatch = createReadingBatchLoader(
    () => dependencies.reading.scope(),
    () => getReadPlan('linuxdo', 'feed'),
    (fresh, scope, plan, signal) =>
      read(
        'linuxdo',
        'reading-state',
        'feed',
        ({ fetcher, discourseAuth, signal: ownedSignal }) => {
          if (dependencies.reading.scope() !== scope) throw new RequestCanceledError();
          return getLinuxDoReadingBatch(fresh, { signal: ownedSignal, fetcher, linuxDoAccess: discourseAuth });
        },
        { plan },
        signal
      )
  );

  return {
    reading: dependencies.reading,
    ...createAccountDataReads(read, dependencies.readSessionRuntimeSnapshot),
    getTopicReading(id: string, options: { signal?: AbortSignal; trackVisit?: boolean } = {}) {
      return read(
        'linuxdo',
        'getTopic',
        'topic',
        ({ fetcher, discourseAuth }) =>
          getLinuxDoTopicReading(id, { ...options, fetcher, linuxDoAccess: discourseAuth }),
        undefined,
        options.signal
      );
    },
    getReadingBatch,
    getReadPlan,
    getReadPlans,
    watchLinuxDoNewTopics(listener: NewTopicListener, plan: Extract<ForumReadPlan, { state: 'ready' }>) {
      const { signal, sessionSignal = signal } = listener;
      const { identityKey } = dependencies.readSessionRuntimeSnapshot('linuxdo');
      const isCurrent = () => {
        if (
          plan.source !== 'linuxdo' ||
          signal.aborted ||
          sessionSignal.aborted ||
          listener.backgroundWindow?.() === 'expired'
        )
          return false;
        const current = captureSite('linuxdo', 'feed', currentEnabledSources());
        // Restoring a local account candidate doesn't replace an anonymous feed.
        // Only a signed subscription belongs to a particular identity.
        return (
          sameReadAccess(plan, current.plan) &&
          (plan.lane !== 'authenticated' || current.session?.identityKey === identityKey)
        );
      };
      const finishCatchUp = () => {
        if (listener.cursor !== undefined) listener.onCaughtUp?.();
      };
      if (!isCurrent()) return finishCatchUp();
      if (plan.lane !== 'authenticated') linuxDoSubscription = undefined;
      else if (linuxDoSubscription?.scope !== plan.cacheScope || linuxDoSubscription.identityKey !== identityKey)
        linuxDoSubscription = { scope: plan.cacheScope, identityKey, session: {} };
      const session = linuxDoSubscription?.session;
      // The separate MessageBus host never receives forum cookies or participates in session expiry.
      void loadLinuxDoNewTopics()
        .then(({ watchLinuxDoNewTopics, readLinuxDoSubscription }) =>
          watchLinuxDoNewTopics(listener, {
            userAgent: dependencies.linuxDoUserAgent(),
            isCurrent,
            session,
            fetcher: withRequestBeforeSend(dependencies.anonymousFetcher, () => {
              if (!isCurrent()) throw new RequestCanceledError();
            }),
            loadSubscription:
              plan.lane === 'authenticated'
                ? (userAgent, owner = sessionSignal) =>
                    read(
                      'linuxdo',
                      'getFeed',
                      'feed',
                      ({ fetcher }) => readLinuxDoSubscription(fetcher, owner, userAgent),
                      { plan },
                      owner
                    )
                : undefined
          })
        )
        .catch(finishCatchUp);
    },
    getLinuxDoNewTopics(
      { ids, category, signal }: { ids: string[]; category?: string; signal: AbortSignal },
      plan: ForumReadPlan
    ) {
      return read(
        'linuxdo',
        'getFeed',
        'feed',
        ({ fetcher, discourseAuth }) =>
          getLinuxDoNewTopics(ids, {
            category,
            signal,
            fetcher,
            linuxDoAccess: discourseAuth
          }),
        { plan },
        signal
      );
    },
    getCategories(options: CategoryRequest, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getCategories',
        'categories',
        (credentials) => getForumCategories({ ...options, ...credentials }),
        context,
        options.signal
      );
    },
    prepareRestoredFeed(
      site: SessionSource,
      pageReads: FeedPageReads,
      options: Pick<FeedRequest, 'source' | 'categories' | 'category' | 'feedFilter'>
    ) {
      // Only ordinary home pages. A private filter, continuation or subscription
      // cannot borrow the probe's transport.
      if ((options.source !== 'all' && options.source !== site) || !isOrdinaryHome(options)) return;
      const check = dependencies.getRestoringFeedSession?.(site);
      if (!check || check.signal.aborted) return;
      const session = dependencies.readSessionRuntimeSnapshot(site);
      const plan = restoringFeedPlan(session, session);
      if (!plan || session.identityTrust !== 'unknown') return;
      const ready = check.ready.then(
        (matches) =>
          matches &&
          (async (url?: string) => {
            if (!(await matches(url))) return false;
            const current = dependencies.readSessionRuntimeSnapshot(site);
            return (
              (url !== undefined || current.identityTrust === 'confirmed') && !!restoringFeedPlan(current, session)
            );
          })
      );
      pageReads.stage(plan, { ...check, ready }, (signal, matches) => {
        const restoring = { ...session, matches };
        if (options.source === 'all') return readFeedProvider(options, plan, { page: 1 }, signal, undefined, restoring);
        return prepareForumRead((defer) =>
          read(
            site,
            'getFeed',
            { feedPage: 'request', defer },
            (credentials) => getForumFeed({ ...options, ...credentials, source: site, limit: 30 }),
            { plan, deferReadingObservation: true },
            signal,
            {},
            restoring
          )
        );
      });
      return true;
    },
    getFeed(
      ...[options, context]:
        | [options: FeedRequest & { source: Source }, context?: ReadGatewayReadContext]
        | [options: FeedRequest, context: FeedContext]
    ) {
      const source = options.source;
      const page = context && 'pageReads' in context ? context : undefined;
      if (source === 'all') return composeFeed(options, page);
      const { plan } = context ?? {};
      if (plan?.source === 'all') return Promise.reject(new RequestCanceledError());
      return read(
        source,
        'getFeed',
        { feedPage: 'request' },
        async ({ trace, ...credentials }, isCurrent) => {
          const pageReads = page?.pageReads;
          const firstSite = plan && !options.cursor && (options.page ?? 1) === 1 ? plan : undefined;
          if (firstSite && pageReads) {
            await pageReads.admit(firstSite, options.signal);
            const prepared = await pageReads.take(firstSite, options.signal);
            if (prepared) {
              await prepared.accept?.(isCurrent);
              return prepared.page;
            }
          }
          const response = await getForumFeed({ ...options, ...credentials, source });
          if (firstSite && pageReads && isCurrent()) pageReads.rememberGuest(firstSite, response);
          return response;
        },
        { ...context, plan },
        options.signal
      );
    },
    getEmojiUrls(
      { background, ...options }: ManagedDiscourseOptions & { background?: boolean },
      context?: ReadGatewayReadContext
    ) {
      return readDiscourse(
        'getEmojiUrls',
        'emoji',
        options,
        (input) =>
          getLinuxDoEmojiUrls(
            background ? { ...input, browserFetchIntent: { owner: 'topic', priority: 'background' } } : input
          ),
        context
      );
    },
    getLinuxDoInteractionConfig(
      options: Pick<LinuxDoOptions, 'signal' | 'timeoutMs'> = {},
      context?: ReadGatewayReadContext
    ) {
      return read(
        'linuxdo',
        'getLinuxDoInteractionConfig',
        'interaction-config',
        async ({ discourseAuth, fetcher, trace }) => {
          const { loadLinuxDoInteractionConfig } = await loadLinuxDoInteractionConfigModule();
          const config = await loadLinuxDoInteractionConfig({
            ...options,
            fetcher,
            userAgent: discourseAuth?.userAgent
          });
          markDiagnosticStage(trace, 'parse', {
            source: 'linuxdo',
            state: 'confirmed',
            isReactionsEnabled: config.reactionsEnabled,
            isBoostsEnabled: config.boostsEnabled,
            itemCount: config.enabledReactions.length,
            count: config.maxBoostsPerPost
          });
          return config;
        },
        context,
        options.signal
      );
    },
    searchTopics(options: TopicSearchRequest, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'searchTopics',
        'search',
        async (credentials) => {
          const { searchTopics: searchForumTopics } = await loadSearchRead();
          return searchForumTopics({ ...options, ...credentials });
        },
        context,
        options.signal
      );
    },
    searchTagOptions(request: ManagedTagOptionSearchOptions, context?: ReadGatewayReadContext) {
      return readDiscourse(
        'searchTagOptions',
        'search-tags',
        request,
        async (input) => (await loadLinuxDoSearch()).searchLinuxDoTags(input),
        context
      );
    },
    searchUserOptions(request: ManagedUserOptionSearchOptions, context?: ReadGatewayReadContext) {
      return readDiscourse(
        'searchUserOptions',
        'search-users',
        request,
        async (input) => (await loadLinuxDoSearch()).searchLinuxDoUsers(input),
        context
      );
    },
    searchSemanticTopics(request: ManagedSemanticTopicSearchOptions, context?: ReadGatewayReadContext) {
      return readDiscourse(
        'searchSemanticTopics',
        'semantic-search',
        request,
        async ({ query, ...options }) => (await loadLinuxDoSearch()).searchLinuxDoSemantic(query, options),
        context
      );
    },
    getLinuxDoTopicCreationContext(
      options: { source: 'linuxdo'; signal?: AbortSignal },
      context?: ReadGatewayReadContext
    ) {
      return read(
        options.source,
        'getTopicCreationContext',
        'topic-creation-context',
        async ({ discourseAuth, fetcher }) => {
          const { loadLinuxDoTopicCreationContext } = await loadLinuxDoTopicCreation();
          return loadLinuxDoTopicCreationContext({
            fetcher,
            userAgent: discourseAuth?.userAgent || '',
            expectedIdentityKey: discourseAuth?.identityKey,
            signal: options.signal
          });
        },
        context,
        options.signal
      );
    },
    getYaohuoTopicManagement(page: YaohuoTopicPage, authorId: string, signal: AbortSignal) {
      return read(
        'yaohuo',
        'getYaohuoTopicManagement',
        'topic-edit-context',
        async ({ fetcher }) =>
          (await loadYaohuoTopicEditing()).loadYaohuoTopicManagement(page, authorId, {
            fetcher,
            userAgent: '',
            signal
          }),
        undefined,
        signal
      );
    },
    getTopicEditContext(
      options: {
        source: TopicCreationSource;
        topicId: string;
        identityKey: string;
        userAgent: string;
        signal?: AbortSignal;
      },
      context?: ReadGatewayReadContext
    ) {
      return read(
        options.source,
        'getTopicEditContext',
        'topic-edit-context',
        async ({ fetcher }) => {
          const input = { ...options, fetcher };
          return options.source === 'linuxdo'
            ? (await loadLinuxDoTopicEditing()).loadLinuxDoTopicEditContext(input)
            : options.source === 'nodeseek'
              ? (await loadNodeSeekTopicEditing()).loadNodeSeekTopicEditContext(input)
              : (await loadYaohuoTopicEditing()).loadYaohuoTopicEditContext(input);
        },
        context,
        options.signal
      );
    },
    getTopic(options: ManagedGetTopicOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getTopic',
        'topic',
        async ({ trace, ...credentials }) => {
          assertPrivateMessageSession(options.topic?.privateMessageScope, credentials.discourseAuth);
          const result = await getTopic(
            {
              ...options,
              ...credentials,
              nodeSeekVerifiedTarget: nodeSeekVerifiedTarget(options.source, options.nodeSeekVerification)
            },
            trace
          );
          nodeSeekVerifiedTarget(options.source, options.nodeSeekVerification);
          return result;
        },
        context,
        options.signal
      );
    },
    getYaohuoOpeningPage(topic: TopicDetail, signal: AbortSignal, context: ReadGatewayReadContext) {
      return read(
        'yaohuo',
        'getYaohuoOpeningPage',
        'topic',
        async ({ fetcher, signal }) =>
          (await loadYaohuoReader()).getYaohuoOpeningPage(topic, { yaohuoFetcher: fetcher, signal }),
        context,
        signal
      );
    },
    getTopicExtras(pending: TopicExtrasTarget, signal: AbortSignal, context: ReadGatewayReadContext) {
      return read(
        pending.source,
        'getTopicExtras',
        'topic',
        async (credentials) => (await loadSourceRead()).getTopicExtras(pending, credentials),
        context,
        signal
      );
    },
    getReplies(options: ManagedGetRepliesOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getReplies',
        'replies',
        async ({ trace, ...credentials }) => {
          assertPrivateMessageSession(options.privateMessageScope, credentials.discourseAuth);
          const result = await getReplies(
            {
              ...options,
              ...credentials,
              nodeSeekVerifiedTarget: nodeSeekVerifiedTarget(options.source, options.nodeSeekVerification)
            },
            trace
          );
          nodeSeekVerifiedTarget(options.source, options.nodeSeekVerification);
          if (options.isPrivateMessage || result.isPrivateMessage)
            return copySourceDiagnosticSummary({ ...result, isPrivateMessage: true, reading: undefined }, result);
          return options.source === 'linuxdo'
            ? copySourceDiagnosticSummary(
                {
                  ...result,
                  reading: {
                    ...result.reading,
                    topicId: options.id,
                    readPostNumbers: [
                      ...new Set([
                        ...(result.reading?.readPostNumbers || []),
                        ...result.items.flatMap((reply) =>
                          reply.postType !== 4 && reply.serverRead && reply.floor ? [reply.floor] : []
                        )
                      ])
                    ]
                  }
                },
                result
              )
            : result;
        },
        context,
        options.signal,
        { replyOrder: options.order, positionKind: options.position.kind }
      );
    },
    getReply(options: ReplyRequest, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getReply',
        'reply',
        ({ trace, ...credentials }) =>
          getReply(
            {
              ...options,
              ...credentials
            },
            trace
          ),
        context,
        options.signal
      );
    },
    getUserDetails(options: UserDetailsRequest, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserDetails(input), context);
    },
    getUserTopics(options: UserActivityRequest, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserTopics(input), context);
    },
    getUserReplies(options: UserActivityRequest, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserReplies(input), context);
    },
    resolveNodeSeekUser(options: ManagedResolveNodeSeekUserOptions, context?: ReadGatewayReadContext) {
      return read(
        'nodeseek',
        'resolveUser',
        'user-resolution',
        ({ fetcher, nodeSeekAuthenticated, nodeSeekUserAgent }) =>
          resolveNodeSeekUserDirect(options.username, {
            authenticated: nodeSeekAuthenticated,
            fetcher,
            nodeSeekUserAgent,
            signal: options.signal
          }),
        context,
        options.signal
      );
    }
  };
}

export type ReadGateway = ReturnType<typeof createReadGateway>;

export type TopicReadGateway = Pick<
  ReadGateway,
  | 'getReadPlan'
  | 'getReadPlans'
  | 'getTopic'
  | 'getReplies'
  | 'getReply'
  | 'getTopicExtras'
  | 'getYaohuoOpeningPage'
  | 'getTopicReading'
  | 'reading'
  | 'getLinuxDoInteractionConfig'
  | 'getEmojiUrls'
  | 'getYaohuoTopicManagement'
>;
export type FeedReadGateway = Partial<Pick<ReadGateway, 'prepareRestoredFeed'>> &
  Pick<ReadGateway, 'getReadPlan' | 'getCategories' | 'reading' | 'watchLinuxDoNewTopics' | 'getLinuxDoNewTopics'> & {
    getFeed(options: FeedRequest & { signal: AbortSignal }, context: FeedContext): Promise<FeedResponse>;
  };
export type SearchReadGateway = Pick<
  ReadGateway,
  'getReadPlan' | 'getCategories' | 'searchTopics' | 'searchSemanticTopics' | 'searchTagOptions' | 'searchUserOptions'
>;
export type UserReadGateway = Pick<
  ReadGateway,
  'getReadPlan' | 'resolveNodeSeekUser' | 'getUserDetails' | 'getUserTopics' | 'getUserReplies'
>;
