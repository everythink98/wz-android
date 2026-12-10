import { getCategories as getForumCategories, getFeed as getForumFeed, getSourceCategories } from './feedRead';
import { READ_PREPARATION_BUDGET_MS, readWithinAggregateSourceBudget, type ReadPreparation } from './readAggregation';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import {
  getReply as getForumReply,
  getReplies as getForumReplies,
  getTopic as getForumTopic,
  getUserDetails as getForumUserDetails,
  getUserTopics as getForumUserTopics,
  getUserReplies as getForumUserReplies
} from './sourceRead';
import { searchTopics as searchForumTopics } from './searchRead';
import {
  searchLinuxDoSemantic as searchLinuxDoSemanticDirect,
  searchLinuxDoTags,
  searchLinuxDoUsers
} from '@/sources/linuxdo/search';
import { resolveNodeSeekUser as resolveNodeSeekUserDirect } from '@/sources/nodeseek/reader';
import {
  getNodeSeekAccountOverview as getNodeSeekAccountOverviewDirect,
  getNodeSeekAttendanceBoard as getNodeSeekAttendanceBoardDirect,
  getNodeSeekCredits as getNodeSeekCreditsDirect,
  getNodeSeekStardustCredits as getNodeSeekStardustCreditsDirect
} from '@/sources/nodeseek/accountData';
import { getYaohuoAccountOverview as getYaohuoAccountOverviewDirect } from '@/sources/yaohuo/accountData';
import { getLinuxDoCreditAccount, getLinuxDoCreditTransactions } from '@/sources/linuxdo/credit';
import { LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import {
  getLinuxDoLevelProfile as getLocalLinuxDoLevelProfile,
  type LinuxDoLevelProfile
} from '@/sources/linuxdo/level';
import {
  getLinuxDoEmojiUrls,
  hasTrustedLinuxDoFeedReading,
  isExplicitlyUnseenLinuxDoTopic,
  linuxDoTopicRequiresReadingConfirmation,
  type LinuxDoOptions,
  type LinuxDoReadAuth
} from '@/sources/linuxdo/reader';
import { loadLinuxDoInteractionConfig } from '@/sources/linuxdo/interactionConfig';
import {
  RequestCanceledError,
  REQUEST_CANCELED_MESSAGE,
  RequestTimeoutError,
  rejectUnauthorizedResponse,
  withAbortableTimeout,
  withRequestBeforeSend,
  type Fetcher
} from '@/platform/network/request';
import {
  browserFetchIntentFromInit,
  FORUM_READ_COOKIE_POLICY_HEADER,
  withBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';
import { recoverReadNetworkRuntime } from '@/platform/network/networkProxy';
import {
  currentReadNetworkRuntimeGeneration,
  getReadNetworkRuntimeSnapshot
} from '@/platform/network/readNetworkRuntime';
import { errorRequiresAccountRecheck, sourceErrorFromUnknown } from './sourceErrors';
import { forumResponseAccountFailure } from './sessionFailure';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticOperation,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { copySourceDiagnosticSummary, sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { runForumSourceReadAttempt, withForumSourceReadEligibility } from './forumSourceReadAttempt';
import type {
  FeedResponse,
  FeedSource,
  Source,
  SourceErrors,
  DiscourseTopicReading,
  Topic
} from '@/domain/forum/models';
import {
  prepareRepliesContent,
  prepareReplyContent,
  prepareTopicContent,
  type PreparedRepliesResponse,
  type PreparedReply,
  type PreparedTopicDetail
} from '@/domain/forum/topicContentSplit';
import {
  forumReadSites,
  resolveForumReadPlan,
  type AggregateForumReadPlan,
  type ForumReadOperation,
  type ForumReadPlan,
  type ForumReadSession
} from '@/domain/forum/readPlan';
import { isSessionSource, sourceValues, type DiscourseSource, type SessionSource } from '@/domain/forum/sourceCatalog';

import type { DiscourseReadingRuntime } from '@/platform/query/discourseReadingRuntime';
import { getLinuxDoReadingBatch, getLinuxDoTopicReading } from '@/sources/linuxdo/reading';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import { loadLinuxDoTopicEditContext } from '@/sources/linuxdo/topicEditing';
import { loadNodeSeekTopicEditContext } from '@/sources/nodeseek/topicEditing';
import { loadYaohuoTopicEditContext } from '@/sources/yaohuo/topicEditing';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';

type GetFeedOptions = Parameters<typeof getForumFeed>[0];

type SearchTopicsOptions = Parameters<typeof searchForumTopics>[0];

type GetTopicOptions = Parameters<typeof getForumTopic>[0];

export async function getTopic(options: GetTopicOptions, trace?: DiagnosticTrace): Promise<PreparedTopicDetail> {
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

export async function getReply(
  options: Parameters<typeof getForumReply>[0],
  trace?: DiagnosticTrace
): Promise<PreparedReply> {
  const reply = await getForumReply(options);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  const prepared = prepareReplyContent(reply, options.source, 'quoted-reply');
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'content-plan-ready' });
  const result: PreparedReply = prepared === reply ? prepared : copySourceDiagnosticSummary(prepared, reply);
  return result;
}

type ReadGatewayDependencies = {
  reading?: DiscourseReadingRuntime;
  anonymousFetcher: Fetcher;
  fetcher: Fetcher;
  beforeRequest?: () => Promise<void>;
  getEnabledSources?: () => readonly Source[];
  linuxDoUserAgent?: () => string;
  nodeSeekUserAgent: () => string;
  onSessionExpired?: (source: SessionSource, requestSessionEpoch: number) => void;
  requestAccountRecheck?: RequestAccountRecheck;
  pendingLinuxDoReadRecheck?: (epoch: number, identityKey: string | undefined) => Promise<void> | undefined;
  readSessionRuntimeSnapshot: (source: SessionSource) => ForumReadSession;
};

type GetCategoriesOptions = NonNullable<Parameters<typeof getForumCategories>[0]>;
type GetReplyOptions = Parameters<typeof getForumReply>[0];
type ManagedReadKeys =
  | 'diagnosticTrace'
  | 'discourseAuth'
  | 'fetcher'
  | 'fetcherForSource'
  | 'nodeSeekAuthenticated'
  | 'nodeSeekUserAgent'
  | 'nodeSeekVerifiedTarget'
  | 'yaohuoLocalCategories'
  | 'includedSources'
  | 'aggregateFeedScopes'
  | 'preparation'
  | 'onProgress'
  | 'unavailableSources';
type ManagedGetCategoriesOptions = Omit<GetCategoriesOptions, ManagedReadKeys>;
type ManagedGetFeedOptions = Omit<GetFeedOptions, ManagedReadKeys>;
type ManagedSearchTopicsOptions = Omit<SearchTopicsOptions, ManagedReadKeys>;
type NodeSeekVerification = { identityKey: string; sessionEpoch: number; commentId?: number };
type ManagedGetTopicOptions = Omit<GetTopicOptions, ManagedReadKeys> & { nodeSeekVerification?: NodeSeekVerification };
type ManagedGetRepliesOptions = Omit<GetRepliesOptions, ManagedReadKeys> & {
  privateMessageScope?: Topic['privateMessageScope'];
  nodeSeekVerification?: NodeSeekVerification;
};
type ManagedGetReplyOptions = Omit<GetReplyOptions, ManagedReadKeys>;
type ManagedUserDetailsOptions = Omit<Parameters<typeof getForumUserDetails>[0], ManagedReadKeys>;
type ManagedUserActivityOptions = Omit<Parameters<typeof getForumUserTopics>[0], ManagedReadKeys>;
type ManagedResolveNodeSeekUserOptions = {
  signal?: AbortSignal;
  username: string;
};
type ManagedAccountDataOptions = {
  userId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};
type ManagedGetEmojiUrlsOptions = Pick<LinuxDoOptions, 'signal' | 'timeoutMs'> & {
  source: DiscourseSource;
};
type ManagedTagOptionSearchOptions = Pick<
  NonNullable<Parameters<typeof searchLinuxDoTags>[0]>,
  'categoryId' | 'limit' | 'query'
> &
  ManagedGetEmojiUrlsOptions;
type ManagedUserOptionSearchOptions = Pick<Parameters<typeof searchLinuxDoUsers>[0], 'categoryId' | 'limit' | 'term'> &
  ManagedGetEmojiUrlsOptions;
type ManagedSemanticTopicSearchOptions = Omit<
  NonNullable<Parameters<typeof searchLinuxDoSemanticDirect>[1]>,
  'fetcher' | 'linuxDoAccess'
> & { query: string; source: 'linuxdo' };
type ManagedLinuxDoLevelProfileOptions = Omit<
  Parameters<typeof getLocalLinuxDoLevelProfile>[0],
  'fetcher' | 'userAgent' | 'expectedUsername' | 'isCurrent'
> & {
  source: 'linuxdo';
};
type ReadGatewayReadContext = {
  plan?: ForumReadPlan | AggregateForumReadPlan;
  trace?: DiagnosticTrace;
  hasSelectedFeedTopic?: (id: string) => boolean;
  deferReadingObservation?: boolean;
};

function normalizeEnabledSources(sources?: readonly Source[]) {
  const enabled = new Set(sources || sourceValues);
  return sourceValues.filter((source) => enabled.has(source));
}

function sameEnabledSources(left: readonly Source[], right: readonly Source[]) {
  return left.length === right.length && left.every((source, index) => source === right[index]);
}

const browserFetchOwnerByReadOperation: Record<ForumReadOperation, BrowserFetchIntent['owner']> = {
  'account-data': 'user',
  categories: 'feed',
  emoji: 'topic',
  'interaction-config': 'topic',
  feed: 'feed',
  level: 'user',
  replies: 'topic',
  reply: 'topic',
  search: 'search',
  'search-tags': 'search',
  'search-users': 'search',
  'semantic-search': 'search',
  topic: 'topic',
  'topic-creation-context': 'topic',
  'topic-edit-context': 'topic',
  'user-profile': 'user',
  'user-resolution': 'user'
};

type ReadAttemptRequests = 'none' | 'foreground-read' | 'unsafe-only' | 'mixed';
type ReadAttempt = { requests: ReadAttemptRequests; interruptedRequests: Set<unknown> };
type ReadAttemptOutcome<T> =
  | { kind: 'succeeded'; result: T }
  | { kind: 'failed'; error: unknown; requests: ReadAttemptRequests; interrupted: boolean };
type AccountFailureReason = 'http-401' | 'account-recheck-required';
type AccountFailure = { phase: 'pending' | 'reported'; reason: AccountFailureReason };
type ReadResultHandoff<T> = {
  state: { phase: 'available'; result: T; publish: (result: T) => void } | { phase: 'consumed' };
};
type ReadingBatchJob = {
  keys: readonly string[];
  result: Promise<DiscourseTopicReading[]>;
  state: { phase: 'running'; controller: AbortController; consumers: Set<symbol> } | { phase: 'settled' };
};
type ReadingBatchWaiter = { phase: 'waiting'; jobs: ReadonlySet<ReadingBatchJob> } | { phase: 'released' };

function observeReadRequest(requests: ReadAttemptRequests, request: 'foreground-read' | 'unsafe'): ReadAttemptRequests {
  if (request === 'foreground-read')
    return requests === 'unsafe-only' || requests === 'mixed' ? 'mixed' : 'foreground-read';
  return requests === 'foreground-read' || requests === 'mixed' ? 'mixed' : 'unsafe-only';
}

function withManagedReadIntent(fetcher: Fetcher, operation: ForumReadOperation, attempt: ReadAttempt): Fetcher {
  const defaultIntent: BrowserFetchIntent = {
    owner: browserFetchOwnerByReadOperation[operation],
    priority: 'foreground'
  };
  return (input, init) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const existingIntent = browserFetchIntentFromInit(init);
    const intent = existingIntent || defaultIntent;
    const request =
      (method !== 'GET' && method !== 'HEAD') || intent.owner === 'write' || intent.priority !== 'foreground'
        ? 'unsafe'
        : 'foreground-read';
    attempt.requests = observeReadRequest(attempt.requests, request);
    return fetcher(input, existingIntent ? init : withBrowserFetchIntent(init || {}, defaultIntent)).catch(
      (error: unknown) => {
        if (
          request === 'foreground-read' &&
          error instanceof Error &&
          (error.name === 'AbortError' ||
            error.message === REQUEST_CANCELED_MESSAGE ||
            (error instanceof TypeError && error.message === 'Network request failed'))
        )
          attempt.interruptedRequests.add(error);
        throw error;
      }
    );
  };
}

function sourceUsesDirectTimeoutRecovery(source: FeedSource): source is Extract<Source, 'v2ex' | 'yaohuo'> {
  return source === 'v2ex' || source === 'yaohuo';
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
  for (const field of ['hasMore', 'hasMoreTopics', 'hasMoreReplies'] as const) {
    if (typeof value[field] === 'boolean') {
      summary[field] = value[field];
    }
  }
  if ('nextPage' in value) {
    summary.hasNextPage = typeof value.nextPage === 'number';
  }
  if ('nextCursor' in value) {
    summary.hasNextCursor = typeof value.nextCursor === 'string' && Boolean(value.nextCursor);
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

function blockedReadError(source: Source, plan: Extract<ForumReadPlan, { state: 'blocked' }>) {
  const message =
    plan.reason === 'source-disabled'
      ? '内容源已停用'
      : plan.reason === 'identity-pending'
        ? '登录状态暂时无法确认'
        : plan.reason === 'identity-unavailable'
          ? '登录状态核对失败，请重试'
          : plan.reason === 'login-required'
            ? '请先登录该内容源'
            : '该内容源不支持此读取';
  return Object.assign(new Error(message), {
    kind: plan.reason === 'login-required' ? ('login-required' as const) : ('ordinary' as const),
    ...(plan.reason === 'login-required' ? { loginRequired: true } : {}),
    reason: plan.reason,
    retryable: plan.reason === 'identity-pending' || plan.reason === 'identity-unavailable',
    source
  });
}

export function createReadGateway<Dependencies extends ReadGatewayDependencies>(dependencies: Dependencies) {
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
  const currentEnabledSources = () => normalizeEnabledSources(dependencies.getEnabledSources?.());
  const getReadPlan = (source: Source, operation: ForumReadOperation) =>
    resolveForumReadPlan(
      source,
      operation,
      currentEnabledSources().includes(source),
      isSessionSource(source) ? dependencies.readSessionRuntimeSnapshot(source) : undefined
    );
  const read = async <T>(
    source: FeedSource,
    operationName: DiagnosticOperation,
    readOperation: ForumReadOperation,
    operation: (
      credentials: {
        aggregateFeedScopes?: Partial<Record<Source, string>>;
        discourseAuth?: LinuxDoReadAuth;
        fetcher: Fetcher;
        fetcherForSource?: (source: Source) => Fetcher;
        levelOwnership?: { expectedUsername: string; isCurrent: () => boolean };
        nodeSeekAuthenticated?: boolean;
        nodeSeekUserAgent?: string;
        yaohuoLocalCategories?: boolean;
        preparation?: ReadPreparation;
        signal?: AbortSignal;
        trace: DiagnosticTrace;
        unavailableSources?: readonly Source[];
      },
      publishProgress?: (result: T) => void
    ) => Promise<T>,
    context?: ReadGatewayReadContext,
    signal?: AbortSignal,
    intentFields: DiagnosticFields = {},
    onBeforeSessionChange?: (result: T) => void,
    onProgress?: (result: T) => void
  ) => {
    const readingRequest = dependencies.reading?.startRequest();
    const preparationDeadline = Date.now() + READ_PREPARATION_BUDGET_MS;
    let activeSignal = signal;
    const ownsTrace = !context?.trace;
    const trace = context?.trace || beginDiagnosticTrace('source', operationName, { source, ...intentFields });
    if (context?.trace && Object.keys(intentFields).length) {
      markDiagnosticStage(trace, 'guard', { source, ...intentFields });
    }
    const enabledSnapshot = currentEnabledSources();
    const expected = context?.plan;
    const aggregate = expected?.source === 'all' ? expected : undefined;
    const includedSources = aggregate
      ? normalizeEnabledSources(aggregate.sites.map((plan) => plan.source))
      : enabledSnapshot;
    if (
      (expected && (expected.source !== source || expected.operation !== readOperation)) ||
      (aggregate && dependencies.getEnabledSources && !sameEnabledSources(enabledSnapshot, includedSources))
    ) {
      if (ownsTrace) {
        finishDiagnosticTrace(trace, 'stale', { reason: 'superseded', source });
      }
      throw new Error(REQUEST_CANCELED_MESSAGE);
    }
    const enabledSourcesAreCurrent = () =>
      !dependencies.getEnabledSources ||
      (source === 'all'
        ? sameEnabledSources(currentEnabledSources(), includedSources)
        : currentEnabledSources().includes(source));
    const planSources = source === 'all' ? includedSources : [source];
    const sessionSnapshots = new Map(
      planSources.flatMap((planSource) =>
        isSessionSource(planSource)
          ? ([[planSource, dependencies.readSessionRuntimeSnapshot(planSource)]] as const)
          : []
      )
    );
    const planSnapshot = new Map(
      planSources.map((planSource) => [
        planSource,
        resolveForumReadPlan(
          planSource,
          readOperation,
          enabledSnapshot.includes(planSource),
          isSessionSource(planSource) ? sessionSnapshots.get(planSource) : undefined
        )
      ])
    );
    const directPlan = source === 'all' ? undefined : planSnapshot.get(source);
    if (
      expected &&
      forumReadSites(expected).some(
        (site) => site.operation !== readOperation || planSnapshot.get(site.source)?.cacheScope !== site.cacheScope
      )
    ) {
      if (ownsTrace) finishDiagnosticTrace(trace, 'stale', { reason: 'superseded', source });
      throw new Error(REQUEST_CANCELED_MESSAGE);
    }
    if (source !== 'all' && directPlan?.state === 'blocked') {
      const error = blockedReadError(source, directPlan);
      if (ownsTrace) finishDiagnosticTrace(trace, 'blocked', { reason: normalizeDiagnosticReason(error), source });
      throw error;
    }
    const readPlansAreCurrent = () =>
      planSources.every(
        (planSource) => getReadPlan(planSource, readOperation).cacheScope === planSnapshot.get(planSource)?.cacheScope
      );
    const identityScoped = readOperation === 'account-data' || readOperation === 'level';
    const readIsCurrent = () =>
      enabledSourcesAreCurrent() &&
      readPlansAreCurrent() &&
      (!identityScoped ||
        planSources.every(
          (planSource) =>
            isSessionSource(planSource) &&
            dependencies.readSessionRuntimeSnapshot(planSource).identityKey ===
              sessionSnapshots.get(planSource)?.identityKey
        ));
    const recoveryCommitIsEligible = () => readIsCurrent() && activeSignal?.aborted !== true;
    const accountFailures = new Map<Source, AccountFailure>();
    const recordAccountFailure = (planSource: Source, reason: AccountFailureReason) => {
      const previous = accountFailures.get(planSource);
      if (previous?.reason === 'http-401') return;
      accountFailures.set(planSource, { phase: previous?.phase ?? 'pending', reason });
    };
    const reportAccountFailure = (planSource: Source, reason: unknown, handoff?: ReadResultHandoff<T>) => {
      if (
        !isSessionSource(planSource) ||
        accountFailures.get(planSource)?.phase === 'reported' ||
        activeSignal?.aborted ||
        !enabledSourcesAreCurrent() ||
        getReadPlan(planSource, readOperation).cacheScope !== planSnapshot.get(planSource)?.cacheScope ||
        (reason !== 'http-401' && !(planSource === 'linuxdo' && reason === 'account-recheck-required'))
      )
        return;
      const session = sessionSnapshots.get(planSource);
      const plan = planSnapshot.get(planSource);
      if (
        !session?.authenticated ||
        session.identityTrust !== 'confirmed' ||
        plan?.state !== 'ready' ||
        plan.lane !== 'authenticated'
      )
        return;
      if (handoff?.state.phase === 'available') {
        const available = handoff.state;
        handoff.state = { phase: 'consumed' };
        available.publish(available.result);
      }
      accountFailures.set(planSource, { phase: 'reported', reason });
      if (planSource === 'linuxdo' || reason === 'account-recheck-required') {
        dependencies.requestAccountRecheck?.(planSource, session.sessionEpoch, trace.traceId);
      } else {
        dependencies.onSessionExpired?.(planSource, session.sessionEpoch);
      }
    };
    try {
      const planFor = (planSource: Source) => planSnapshot.get(planSource);
      const unavailablePlanSources = planSources.filter((planSource) => planFor(planSource)?.state === 'blocked');
      const linuxDoPlan = planFor('linuxdo');
      const nodeSeekPlan = planFor('nodeseek');
      const yaohuoPlan = planFor('yaohuo');
      const linuxDoAuthenticated = linuxDoPlan?.state === 'ready' && linuxDoPlan.lane === 'authenticated';
      const nodeSeekAuthenticated = nodeSeekPlan?.state === 'ready' && nodeSeekPlan.lane === 'authenticated';
      const linuxDoSession = sessionSnapshots.get('linuxdo');
      const discourseAuth: LinuxDoReadAuth | undefined =
        linuxDoPlan?.state === 'ready'
          ? {
              authenticated: linuxDoAuthenticated,
              categoryCacheScope: linuxDoPlan.cacheScope,
              identityKey: linuxDoAuthenticated ? linuxDoSession?.identityKey : undefined,
              sessionEpoch: linuxDoSession?.sessionEpoch,
              ...(readOperation === 'feed'
                ? {
                    ...(linuxDoAuthenticated
                      ? {
                          readingScope: `${linuxDoPlan.cacheScope}:${linuxDoSession?.identityKey ?? ''}:${dependencies.reading?.scope() ?? ''}`
                        }
                      : {})
                  }
                : {}),
              onAccountFailure: (reason) => recordAccountFailure('linuxdo', reason),
              userAgent: dependencies.linuxDoUserAgent?.()
            }
          : undefined;
      const unavailableSources = source === 'all' ? unavailablePlanSources : [];
      const aggregateFeedScopes =
        readOperation === 'feed' || readOperation === 'search'
          ? Object.fromEntries(
              planSources.map((planSource) => {
                const session = isSessionSource(planSource) ? sessionSnapshots.get(planSource) : undefined;
                return [
                  planSource,
                  JSON.stringify([planFor(planSource)?.cacheScope, session?.identityKey, session?.sessionEpoch])
                ];
              })
            )
          : undefined;
      if (!readIsCurrent()) {
        throw new Error(REQUEST_CANCELED_MESSAGE);
      }
      const anonymousFetcher: Fetcher = (input, init) =>
        dependencies.anonymousFetcher(input, { ...init, credentials: 'omit' });
      const localFetcher: Fetcher = async () => {
        throw new Error('本地读取不得发起网络请求');
      };
      let linuxDoRecheck: Promise<boolean | void> | undefined;
      const sourcePlanFetcher = (planSource: Source): Fetcher => {
        const plan = planFor(planSource);
        if (!plan || plan.state === 'blocked' || plan.transport === 'none') return localFetcher;
        if (plan.transport === 'native-clearance-only') {
          return (input, init) => {
            const headers = new Headers(init?.headers);
            headers.delete('Cookie');
            headers.set(FORUM_READ_COOKIE_POLICY_HEADER, 'clearance-only');
            return anonymousFetcher(input, { ...init, headers });
          };
        }
        if (plan.transport === 'native-no-cookie') return anonymousFetcher;
        const managedFetcher: Fetcher = async (input, init) => {
          const linuxDoSession = planSource === 'linuxdo' ? sessionSnapshots.get('linuxdo') : undefined;
          if (linuxDoSession) {
            const pending = dependencies.pendingLinuxDoReadRecheck?.(
              linuxDoSession.sessionEpoch,
              linuxDoSession.identityKey
            );
            if (pending) {
              await withAbortableTimeout(pending, { signal: init?.signal ?? activeSignal });
              if (!recoveryCommitIsEligible() || init?.signal?.aborted) throw new RequestCanceledError();
            }
          }
          const response = await dependencies.fetcher(input, init);
          const failure = await forumResponseAccountFailure(planSource, input, response, activeSignal);
          if (failure) recordAccountFailure(planSource, failure);
          if (
            failure === 'http-401' &&
            source === 'linuxdo' &&
            linuxDoAuthenticated &&
            linuxDoSession?.identityTrust === 'confirmed' &&
            dependencies.requestAccountRecheck &&
            !init?.signal?.aborted &&
            recoveryCommitIsEligible() &&
            /^(GET|HEAD)$/i.test(init?.method ?? 'GET')
          ) {
            accountFailures.set('linuxdo', { phase: 'reported', reason: failure });
            linuxDoRecheck ??= Promise.resolve(
              dependencies.requestAccountRecheck('linuxdo', linuxDoSession.sessionEpoch, trace.traceId)
            );
            const confirmed = await withAbortableTimeout(linuxDoRecheck, { signal: init?.signal ?? activeSignal });
            if (confirmed && !init?.signal?.aborted && recoveryCommitIsEligible()) {
              return dependencies.fetcher(input, init);
            }
          }
          return response;
        };
        return rejectUnauthorizedResponse(planSource, managedFetcher);
      };
      const operationFetcher = source === 'all' ? localFetcher : sourcePlanFetcher(source);
      let expectedGeneration = getReadNetworkRuntimeSnapshot().generation;
      const preparation: ReadPreparation | undefined =
        (readOperation === 'feed' && source === 'all') || readOperation === 'categories'
          ? {
              deadline: preparationDeadline,
              beforeRequest: async () => {
                if (!recoveryCommitIsEligible()) throw new RequestCanceledError();
                await dependencies.beforeRequest?.();
                if (!recoveryCommitIsEligible()) throw new RequestCanceledError();
                expectedGeneration = getReadNetworkRuntimeSnapshot().generation;
              }
            }
          : undefined;
      markDiagnosticStage(trace, 'credential', {
        source,
        hasCredential: Boolean(
          linuxDoAuthenticated ||
          nodeSeekAuthenticated ||
          (yaohuoPlan?.state === 'ready' && yaohuoPlan.lane === 'authenticated')
        ),
        isCredentialKnown: unavailablePlanSources.length === 0
      });
      if (!preparation) markDiagnosticStage(trace, 'transport', { source, channel: 'direct', state: 'start' });
      const ownFetcher = (fetcher: Fetcher, attempt: ReadAttempt) =>
        withForumSourceReadEligibility(
          withManagedReadIntent(
            withDiagnosticFetcher(
              trace,
              identityScoped || preparation
                ? withRequestBeforeSend(fetcher, () => {
                    if (!recoveryCommitIsEligible()) throw new RequestCanceledError();
                  })
                : fetcher
            ),
            readOperation,
            attempt
          ),
          recoveryCommitIsEligible
        );
      const runOperation = (fetcher: Fetcher, attempt: ReadAttempt) =>
        operation(
          {
            ...(aggregateFeedScopes ? { aggregateFeedScopes } : {}),
            discourseAuth,
            fetcher: ownFetcher(fetcher, attempt),
            ...(source === 'all'
              ? { fetcherForSource: (planSource: Source) => ownFetcher(sourcePlanFetcher(planSource), attempt) }
              : {}),
            ...(readOperation === 'level' && linuxDoSession?.identityKey.startsWith('linuxdo:')
              ? {
                  levelOwnership: {
                    expectedUsername: linuxDoSession.identityKey.slice('linuxdo:'.length),
                    isCurrent: recoveryCommitIsEligible
                  }
                }
              : {}),
            nodeSeekAuthenticated,
            nodeSeekUserAgent: nodeSeekPlan?.state === 'ready' ? dependencies.nodeSeekUserAgent() : undefined,
            ...(readOperation === 'categories' && yaohuoPlan?.state === 'ready' && yaohuoPlan.lane === 'local'
              ? { yaohuoLocalCategories: true }
              : {}),
            trace,
            signal: activeSignal,
            ...(preparation ? { preparation } : {}),
            ...(source === 'all' ? { includedSources } : {}),
            ...(unavailableSources.length ? { unavailableSources } : {})
          },
          onProgress
            ? (result) => {
                if (recoveryCommitIsEligible()) onProgress(result);
              }
            : undefined
        );
      const runReadAttempt = async (): Promise<ReadAttemptOutcome<T>> => {
        const attempt: ReadAttempt = { requests: 'none', interruptedRequests: new Set() };
        try {
          const result =
            source === 'linuxdo' || source === 'nodeseek'
              ? await runForumSourceReadAttempt(
                  source,
                  operationFetcher,
                  (fetcher) => runOperation(fetcher, attempt),
                  recoveryCommitIsEligible
                )
              : await runOperation(operationFetcher, attempt);
          return { kind: 'succeeded', result };
        } catch (error) {
          return {
            kind: 'failed',
            error,
            requests: attempt.requests,
            interrupted:
              attempt.interruptedRequests.has(error) ||
              (error instanceof RequestCanceledError && attempt.interruptedRequests.has(error.cause))
          };
        }
      };
      const runReadAttempts = async () => {
        const firstAttempt = await runReadAttempt();
        if (firstAttempt.kind === 'succeeded') return firstAttempt.result;
        const { error, requests } = firstAttempt;
        const runtimeAfterFailure = getReadNetworkRuntimeSnapshot();
        const recoveryEligible = recoveryCommitIsEligible();
        const retryAfterRotation =
          source !== 'all' &&
          firstAttempt.interrupted &&
          currentReadNetworkRuntimeGeneration(source) > expectedGeneration &&
          requests === 'foreground-read' &&
          recoveryEligible;
        const recoverAfterTimeout =
          !retryAfterRotation &&
          error instanceof RequestTimeoutError &&
          sourceUsesDirectTimeoutRecovery(source) &&
          requests === 'foreground-read' &&
          recoveryEligible;
        markDiagnosticStage(trace, 'guard', {
          source,
          state: retryAfterRotation || recoverAfterTimeout ? 'recovery-qualified' : 'recovery-skipped',
          recoveryDecision:
            retryAfterRotation || recoverAfterTimeout ? 'commit' : recoveryEligible ? 'rejected' : 'ineligible',
          reason: normalizeDiagnosticReason(error),
          previousGeneration: expectedGeneration,
          generation: runtimeAfterFailure.generation,
          hasContentRequest: requests === 'foreground-read' || requests === 'mixed',
          isReplayable: requests === 'none' || requests === 'foreground-read',
          isEligible: recoveryEligible
        });
        if (!retryAfterRotation && !recoverAfterTimeout) {
          throw error;
        }
        if (recoverAfterTimeout) {
          const recoveryTrace = beginDiagnosticTrace('network', 'rotate-read-runtime', {
            source,
            parentTraceId: trace.traceId,
            generation: expectedGeneration,
            reason: 'timeout'
          });
          try {
            await recoverReadNetworkRuntime(source, expectedGeneration, { trace: recoveryTrace });
          } catch (recoveryError) {
            markDiagnosticStage(trace, 'guard', {
              source,
              state: 'recovery-failed',
              recoveryDecision: 'failed',
              reason: normalizeDiagnosticReason(recoveryError),
              generation: getReadNetworkRuntimeSnapshot().generation
            });
            if (getReadNetworkRuntimeSnapshot().generation <= expectedGeneration) {
              throw error;
            }
          }
        }
        if (!recoveryCommitIsEligible()) {
          throw new RequestCanceledError();
        }
        const generation = getReadNetworkRuntimeSnapshot().generation;
        markDiagnosticStage(trace, 'transport', {
          source,
          channel: 'direct',
          state: 'retry',
          reason: recoverAfterTimeout ? 'timeout' : 'runtime_rotation',
          retryCount: 1,
          generation
        });
        const replay = await runReadAttempt();
        if (replay.kind === 'failed') throw replay.error;
        return replay.result;
      };
      const remoteCatalog =
        readOperation === 'categories' &&
        source !== 'all' &&
        directPlan?.state === 'ready' &&
        directPlan.transport !== 'none';
      const categoryUserAgent = remoteCatalog
        ? source === 'nodeseek'
          ? dependencies.nodeSeekUserAgent()
          : discourseAuth?.userAgent
        : undefined;
      const result = remoteCatalog
        ? await readWithinAggregateSourceBudget(
            source,
            signal,
            (sourceSignal) => {
              activeSignal = sourceSignal;
              expectedGeneration = getReadNetworkRuntimeSnapshot().generation;
              return runReadAttempts();
            },
            {
              preparation,
              prepare:
                (source === 'nodeseek' || source === 'linuxdo') && !categoryUserAgent?.trim()
                  ? (preparationSignal) => resolveWebViewUserAgent(undefined, preparationSignal)
                  : undefined,
              trace
            }
          )
        : await runReadAttempts();
      if (!readIsCurrent()) {
        throw new RequestCanceledError();
      }
      if (
        source === 'all' &&
        result &&
        typeof result === 'object' &&
        !Array.isArray(result) &&
        unavailableSources.length
      ) {
        const aggregateResult = result as { errors?: SourceErrors; validSources?: Source[]; items?: unknown[] };
        const unavailableSourceSet = new Set(unavailableSources);
        if (Array.isArray(aggregateResult.items)) {
          aggregateResult.items = aggregateResult.items.filter(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              Array.isArray(item) ||
              !unavailableSourceSet.has((item as { source?: Source }).source as Source)
          );
        }
        if (Array.isArray(aggregateResult.validSources))
          aggregateResult.validSources = aggregateResult.validSources.filter((s) => !unavailableSourceSet.has(s));
        const aggregateErrors = { ...aggregateResult.errors };
        unavailablePlanSources.forEach((blockedSource) => {
          delete aggregateErrors[blockedSource];
        });
        aggregateResult.errors = aggregateErrors;
      }
      const resultRecord = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
      const resultErrors =
        resultRecord.errors && typeof resultRecord.errors === 'object'
          ? (resultRecord.errors as Record<string, unknown>)
          : {};
      const handoff: ReadResultHandoff<T> = {
        state: onBeforeSessionChange
          ? { phase: 'available', result, publish: onBeforeSessionChange }
          : { phase: 'consumed' }
      };
      for (const planSource of planSources) {
        const error = resultErrors[planSource];
        const reason =
          accountFailures.get(planSource)?.reason ||
          (error && typeof error === 'object' && 'reason' in error ? error.reason : undefined);
        if (signal?.aborted && (reason === 'http-401' || reason === 'account-recheck-required'))
          throw new RequestCanceledError();
        reportAccountFailure(planSource, reason, handoff);
      }
      if (!readIsCurrent()) throw new RequestCanceledError();
      if (readingRequest && dependencies.reading && linuxDoAuthenticated && !context?.deferReadingObservation) {
        if (activeSignal?.aborted) throw new RequestCanceledError();
        const expectedReadingScope = discourseAuth?.readingScope;
        const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
        const primaryCandidates: unknown[] = Array.isArray(result)
          ? result
          : [
              result,
              ...(Array.isArray(record.items) ? record.items : []),
              ...(Array.isArray(record.topics) ? record.topics : [])
            ];
        const updateCandidates: unknown[] =
          !Array.isArray(result) && Array.isArray(record.topicUpdates) ? record.topicUpdates : [];
        const missing = new Set<string>();
        const snapshots: DiscourseTopicReading[] = [];
        const currentReadingState = dependencies.reading.state();
        const inspectCandidate = (candidate: unknown, isUpdateOnly: boolean) => {
          if (!candidate || typeof candidate !== 'object') return;
          const value = candidate as {
            source?: string;
            id?: string;
            topicId?: string;
            reading?: DiscourseTopicReading;
            isPrivateMessage?: boolean;
            pinned?: boolean;
          };
          if (value.isPrivateMessage) return;
          const feedTopic = readOperation === 'feed' && value.source === 'linuxdo';
          const trustedReading = !feedTopic || hasTrustedLinuxDoFeedReading(value, expectedReadingScope);
          if (value.reading && trustedReading) snapshots.push(value.reading);
          else if (!feedTopic && value.topicId && /^\d+$/.test(value.topicId)) {
            snapshots.push(value as DiscourseTopicReading);
          }
          if (value.source !== 'linuxdo' || !value.id || !/^\d+$/.test(value.id)) return;
          if (
            feedTopic &&
            isUpdateOnly &&
            (!context?.hasSelectedFeedTopic?.(value.id) || (source === 'all' && value.pinned === true))
          )
            return;
          if (linuxDoTopicRequiresReadingConfirmation(value, expectedReadingScope)) {
            missing.add(value.id);
            return;
          }
          if (
            (!trustedReading || value.reading?.lastReadPostNumber === undefined) &&
            !isExplicitlyUnseenLinuxDoTopic(value, expectedReadingScope) &&
            (!isUpdateOnly || currentReadingState[value.id]?.server.lastReadPostNumber === undefined)
          ) {
            missing.add(value.id);
          }
        };
        for (const candidate of primaryCandidates) inspectCandidate(candidate, false);
        for (const candidate of updateCandidates) inspectCandidate(candidate, true);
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
    } catch (error) {
      if (signal?.aborted && !(error instanceof RequestTimeoutError)) error = new RequestCanceledError();
      if (error instanceof Error && error.message === REQUEST_CANCELED_MESSAGE) {
        if (ownsTrace) {
          const stale = !readIsCurrent();
          finishDiagnosticTrace(trace, stale ? 'stale' : 'canceled', {
            source,
            reason: stale ? 'superseded' : 'canceled'
          });
        }
        throw error;
      }
      if (!readIsCurrent()) {
        if (ownsTrace) {
          finishDiagnosticTrace(trace, 'stale', { source, reason: 'superseded' });
        }
        throw new Error(REQUEST_CANCELED_MESSAGE);
      }
      const sourceError = sourceErrorFromUnknown(source, error);
      const recheckAccount =
        source === 'linuxdo' &&
        (errorRequiresAccountRecheck(sourceError) ||
          (['topic-creation-context', 'topic-edit-context'].includes(readOperation) &&
            sourceError.kind !== 'verification-required' &&
            error instanceof Error &&
            'status' in error &&
            error.status === 400));
      for (const planSource of planSources) {
        reportAccountFailure(
          planSource,
          accountFailures.get(planSource)?.reason ||
            (planSource === source ? (recheckAccount ? 'account-recheck-required' : sourceError.reason) : undefined)
        );
      }
      if (!readIsCurrent()) {
        if (ownsTrace) {
          finishDiagnosticTrace(trace, 'stale', { source, reason: 'superseded' });
        }
        throw new Error(REQUEST_CANCELED_MESSAGE);
      }
      if (ownsTrace) {
        const reason = normalizeDiagnosticReason(error);
        finishDiagnosticTrace(
          trace,
          reason === 'login_required' || reason === 'verification_required' || reason === 'permission_denied'
            ? 'blocked'
            : 'failure',
          { source, reason }
        );
      }
      if (error instanceof LinuxDoCreditError) throw error;
      throw Object.assign(error instanceof Error ? error : new Error(sourceError.message), sourceError);
    }
  };

  const readAccountData = <T>(
    source: SessionSource,
    diagnosticOperation: 'getAccountOverview' | 'getAccountLedger' | 'attendance',
    options: ManagedAccountDataOptions,
    operation: (credentials: {
      fetcher: Fetcher;
      nodeSeekUserAgent?: string;
      discourseAuth?: LinuxDoReadAuth;
    }) => Promise<T>,
    context?: ReadGatewayReadContext
  ) =>
    read(
      source,
      diagnosticOperation,
      'account-data',
      (credentials) => {
        if (dependencies.readSessionRuntimeSnapshot(source).identityKey !== `${source}:${options.userId}`) {
          throw new RequestCanceledError();
        }
        return operation(credentials);
      },
      context,
      options.signal
    );

  const readingFetches = new Map<string, ReadingBatchJob>();
  const settleReadingBatch = (job: ReadingBatchJob) => {
    if (job.state.phase === 'settled') return;
    job.state = { phase: 'settled' };
    for (const key of job.keys) {
      if (readingFetches.get(key) === job) readingFetches.delete(key);
    }
  };
  const getReadingBatch = async (ids: readonly string[], signal?: AbortSignal) => {
    const scope = dependencies.reading?.scope();
    const plan = getReadPlan('linuxdo', 'feed');
    if (!scope || plan.state !== 'ready' || plan.lane !== 'authenticated') return [];
    const unique = [...new Set(ids)].filter((id) => /^\d+$/.test(id));
    if (!unique.length) return [];
    if (signal?.aborted) throw new RequestCanceledError();
    const consumer = Symbol('reading-batch-waiter');
    const jobs = new Set<ReadingBatchJob>();
    let waiter: ReadingBatchWaiter = { phase: 'waiting', jobs };
    const release = () => {
      if (waiter.phase === 'released') return;
      const waiting = waiter;
      waiter = { phase: 'released' };
      for (const job of waiting.jobs) {
        const running = job.state;
        if (running.phase !== 'running') continue;
        running.consumers.delete(consumer);
        if (!running.consumers.size) {
          settleReadingBatch(job);
          running.controller.abort();
        }
      }
    };
    try {
      const fresh = unique.filter((id) => !readingFetches.has(`${scope}:${id}`));
      if (fresh.length) {
        const controller = new AbortController();
        const result = read(
          'linuxdo',
          'reading-state',
          'feed',
          ({ fetcher, discourseAuth, signal: ownedSignal }) => {
            if (dependencies.reading?.scope() !== scope) throw new RequestCanceledError();
            return getLinuxDoReadingBatch(fresh, { signal: ownedSignal, fetcher, linuxDoAccess: discourseAuth });
          },
          { plan },
          controller.signal
        );
        const job: ReadingBatchJob = {
          keys: fresh.map((id) => `${scope}:${id}`),
          result,
          state: { phase: 'running', controller, consumers: new Set() }
        };
        for (const key of job.keys) readingFetches.set(key, job);
        jobs.add(job);
        void result.then(
          () => settleReadingBatch(job),
          () => settleReadingBatch(job)
        );
      }
      for (const id of unique) {
        const job = readingFetches.get(`${scope}:${id}`);
        if (!job || job.state.phase !== 'running') throw new RequestCanceledError();
        jobs.add(job);
        job.state.consumers.add(consumer);
      }
      signal?.addEventListener('abort', release, { once: true });
      if (signal?.aborted) {
        release();
        throw new RequestCanceledError();
      }
      const batches = await withAbortableTimeout(Promise.all(Array.from(jobs, (job) => job.result)), {
        signal,
        timeoutMs: 0
      });
      if (dependencies.reading?.scope() !== scope) throw new RequestCanceledError();
      const byId = new Map<string, DiscourseTopicReading>();
      for (const snapshots of batches) {
        for (const snapshot of snapshots) {
          if (!byId.has(snapshot.topicId)) byId.set(snapshot.topicId, snapshot);
        }
      }
      return unique.flatMap((id) => byId.get(id) ?? []);
    } finally {
      signal?.removeEventListener('abort', release);
      release();
    }
  };

  return {
    reading: dependencies.reading,
    getLinuxDoCreditAccount(
      options: ManagedAccountDataOptions & { username: string },
      context?: ReadGatewayReadContext
    ) {
      return readAccountData(
        'linuxdo',
        'getAccountOverview',
        options,
        ({ fetcher, discourseAuth }) =>
          getLinuxDoCreditAccount({ ...options, fetcher, userAgent: discourseAuth?.userAgent }),
        context
      );
    },
    getLinuxDoCreditTransactions(
      options: ManagedAccountDataOptions & { username: string; page: number },
      context?: ReadGatewayReadContext
    ) {
      return readAccountData(
        'linuxdo',
        'getAccountLedger',
        options,
        ({ fetcher, discourseAuth }) =>
          getLinuxDoCreditTransactions({ ...options, fetcher, userAgent: discourseAuth?.userAgent }),
        context
      );
    },
    getNodeSeekAccountOverview(
      options: ManagedAccountDataOptions & Pick<Parameters<typeof getNodeSeekAccountOverviewDirect>[0], 'homepage'>,
      context?: ReadGatewayReadContext
    ) {
      return readAccountData(
        'nodeseek',
        'getAccountOverview',
        options,
        (credentials) => getNodeSeekAccountOverviewDirect({ ...options, ...credentials }),
        context
      );
    },
    getNodeSeekAttendanceBoard(options: ManagedAccountDataOptions, context?: ReadGatewayReadContext) {
      return readAccountData(
        'nodeseek',
        'attendance',
        options,
        (credentials) => getNodeSeekAttendanceBoardDirect({ ...options, ...credentials }),
        context
      );
    },
    getNodeSeekCredits(options: ManagedAccountDataOptions & { page?: number }, context?: ReadGatewayReadContext) {
      return readAccountData(
        'nodeseek',
        'getAccountLedger',
        options,
        (credentials) => getNodeSeekCreditsDirect({ ...options, ...credentials }),
        context
      );
    },
    getNodeSeekStardustCredits(
      options: ManagedAccountDataOptions & { beforeId?: number },
      context?: ReadGatewayReadContext
    ) {
      return readAccountData(
        'nodeseek',
        'getAccountLedger',
        options,
        (credentials) => getNodeSeekStardustCreditsDirect({ ...options, ...credentials }),
        context
      );
    },
    getYaohuoAccountOverview(options: ManagedAccountDataOptions, context?: ReadGatewayReadContext) {
      return readAccountData(
        'yaohuo',
        'getAccountOverview',
        options,
        (credentials) => getYaohuoAccountOverviewDirect({ ...options, ...credentials }),
        context
      );
    },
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
    getCategories(options: ManagedGetCategoriesOptions = {}, context?: ReadGatewayReadContext) {
      const source = options.source || 'all';
      return read(
        source,
        'getCategories',
        'categories',
        ({ trace, ...credentials }) =>
          source === 'all'
            ? getForumCategories({ ...options, ...credentials, diagnosticTrace: trace })
            : getSourceCategories({ ...options, ...credentials, source }),
        context,
        options.signal
      );
    },
    getFeed(
      options: ManagedGetFeedOptions,
      context?: ReadGatewayReadContext & {
        onBeforeSessionChange?: (response: FeedResponse) => void;
        onProgress?: (response: FeedResponse) => void;
      }
    ) {
      return read(
        options.source,
        'getFeed',
        'feed',
        ({ trace, ...credentials }, onProgress) =>
          getForumFeed({
            ...options,
            ...credentials,
            diagnosticTrace: trace,
            onProgress
          }),
        context,
        options.signal,
        {},
        context?.onBeforeSessionChange,
        context?.onProgress
      );
    },
    getEmojiUrls({ source, ...options }: ManagedGetEmojiUrlsOptions, context?: ReadGatewayReadContext) {
      return read(
        source,
        'getEmojiUrls',
        'emoji',
        ({ discourseAuth, fetcher }) =>
          getLinuxDoEmojiUrls({
            ...options,
            linuxDoAccess: discourseAuth,
            fetcher
          }),
        context,
        options.signal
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
    searchTopics(options: ManagedSearchTopicsOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'searchTopics',
        'search',
        (credentials) =>
          searchForumTopics({
            ...options,
            ...credentials,
            yaohuoScope: credentials.aggregateFeedScopes?.yaohuo
          }),
        context,
        options.signal
      );
    },
    searchTagOptions(request: ManagedTagOptionSearchOptions, context?: ReadGatewayReadContext) {
      const { source, ...options } = request;
      return read(
        source,
        'searchTagOptions',
        'search-tags',
        ({ discourseAuth, fetcher }) =>
          searchLinuxDoTags({
            ...options,
            linuxDoAccess: discourseAuth,
            fetcher
          }),
        context,
        options.signal
      );
    },
    searchUserOptions(request: ManagedUserOptionSearchOptions, context?: ReadGatewayReadContext) {
      const { source, ...options } = request;
      return read(
        source,
        'searchUserOptions',
        'search-users',
        ({ discourseAuth, fetcher }) =>
          searchLinuxDoUsers({
            ...options,
            linuxDoAccess: discourseAuth,
            fetcher
          }),
        context,
        options.signal
      );
    },
    searchSemanticTopics(
      { query, source, ...options }: ManagedSemanticTopicSearchOptions,
      context?: ReadGatewayReadContext
    ) {
      return read(
        source,
        'searchSemanticTopics',
        'semantic-search',
        ({ discourseAuth, fetcher }) =>
          searchLinuxDoSemanticDirect(query, {
            ...options,
            fetcher,
            linuxDoAccess: discourseAuth
          }),
        context,
        options.signal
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
        ({ discourseAuth, fetcher }) =>
          loadLinuxDoTopicCreationContext({
            fetcher,
            userAgent: discourseAuth?.userAgent || '',
            expectedIdentityKey: discourseAuth?.identityKey,
            signal: options.signal
          }),
        context,
        options.signal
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
        ({ fetcher }) => {
          const input = { ...options, fetcher };
          return options.source === 'linuxdo'
            ? loadLinuxDoTopicEditContext(input)
            : options.source === 'nodeseek'
              ? loadNodeSeekTopicEditContext(input)
              : loadYaohuoTopicEditContext(input);
        },
        context,
        options.signal
      );
    },
    getLinuxDoLevelProfile(
      { source, ...options }: ManagedLinuxDoLevelProfileOptions,
      context?: ReadGatewayReadContext
    ): Promise<LinuxDoLevelProfile> {
      return read(
        source,
        'getLevelProfile',
        'level',
        ({ discourseAuth, fetcher, levelOwnership, signal }) => {
          if (discourseAuth?.authenticated !== true || !levelOwnership?.expectedUsername) {
            throw Object.assign(new Error('请先完成 linux.do 登录 / 验证。'), {
              source: 'linuxdo' as const,
              loginRequired: true
            });
          }
          return getLocalLinuxDoLevelProfile({
            ...options,
            ...levelOwnership,
            userAgent: discourseAuth.userAgent,
            fetcher,
            signal
          });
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
          const privateScope = options.topic?.privateMessageScope;
          if (
            privateScope &&
            (credentials.discourseAuth?.identityKey !== privateScope.identityKey ||
              credentials.discourseAuth.sessionEpoch !== privateScope.sessionEpoch)
          )
            throw new Error('私信所属登录会话已变化，请从消息列表重新打开');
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
    getReplies(options: ManagedGetRepliesOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getReplies',
        'replies',
        async ({ trace, ...credentials }) => {
          const expected = options.privateMessageScope;
          if (
            expected &&
            (credentials.discourseAuth?.identityKey !== expected.identityKey ||
              credentials.discourseAuth.sessionEpoch !== expected.sessionEpoch)
          )
            throw new Error('私信所属登录会话已变化，请从消息列表重新打开');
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
    getReply(options: ManagedGetReplyOptions, context?: ReadGatewayReadContext) {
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
    getUserDetails(options: ManagedUserDetailsOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getUserProfile',
        'user-profile',
        (credentials) => getForumUserDetails({ ...options, ...credentials }),
        context,
        options.signal
      );
    },
    getUserTopics(options: ManagedUserActivityOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getUserProfile',
        'user-profile',
        (credentials) => getForumUserTopics({ ...options, ...credentials }),
        context,
        options.signal
      );
    },
    getUserReplies(options: ManagedUserActivityOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'getUserProfile',
        'user-profile',
        (credentials) => getForumUserReplies({ ...options, ...credentials }),
        context,
        options.signal
      );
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
