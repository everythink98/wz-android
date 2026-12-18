/* eslint-disable @typescript-eslint/no-require-imports -- Defer non-home source module evaluation across Metro, Jest, and Vitest. */
import { createReadingBatchLoader } from './readingBatches';
import { getCategories as getForumCategories, getFeed as getForumFeed, getSourceCategories } from './feedRead';
import {
  lazyModule,
  READ_PREPARATION_BUDGET_MS,
  readWithinAggregateSourceBudget,
  type ReadPreparation
} from './readAggregation';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import type { YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import type {
  getReply as getForumReply,
  getReplies as getForumReplies,
  getTopic as getForumTopic,
  getUserDetails as getForumUserDetails,
  getUserTopics as getForumUserTopics
} from './sourceRead';
import type { searchTopics as searchForumTopics } from './searchRead';
import type {
  searchLinuxDoSemantic as searchLinuxDoSemanticDirect,
  searchLinuxDoTags,
  searchLinuxDoUsers
} from '@/sources/linuxdo/search';
import { resolveNodeSeekUser as resolveNodeSeekUserDirect } from '@/sources/nodeseek/reader';
import type { getNodeSeekAccountOverview as getNodeSeekAccountOverviewDirect } from '@/sources/nodeseek/accountData';
import { LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import type { getLinuxDoLevelProfile as getLocalLinuxDoLevelProfile } from '@/sources/linuxdo/level';
import { type LinuxDoLevelProfile } from '@/domain/forum/discourseLevel';
import {
  getLinuxDoEmojiUrls,
  getLinuxDoNewTopics,
  type LinuxDoOptions,
  type LinuxDoReadAuth
} from '@/sources/linuxdo/reader';
import type { NewTopicListener, NewTopicSession } from '@/sources/linuxdo/newTopics';
import {
  RequestCanceledError,
  REQUEST_CANCELED_MESSAGE,
  RequestTimeoutError,
  rejectUnauthorizedResponse,
  withAbortableTimeout,
  withRequestBeforeSend,
  type Fetcher
} from '@/platform/network/request';
import { FORUM_READ_COOKIE_POLICY_HEADER } from '@/platform/network/browserFetchIntent';
import { withManagedReadIntent, type ReadAttempt, type TopicRecovery } from './readAttempt';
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
import type { FeedResponse, FeedSource, Source, SourceErrors, Topic, TopicDetail } from '@/domain/forum/models';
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
import {
  isSessionSource,
  sourceValues,
  sourcesInCatalogOrder,
  type DiscourseSource,
  type SessionSource
} from '@/domain/forum/sourceCatalog';

import type { DiscourseReadingRuntime } from '@/platform/query/discourseReadingRuntime';
import { collectLinuxDoReading, getLinuxDoReadingBatch, getLinuxDoTopicReading } from '@/sources/linuxdo/reading';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';

const loadSourceRead = lazyModule(
  () => require('./sourceRead'),
  () => import('./sourceRead')
);
const loadSearchRead = lazyModule(
  () => require('./searchRead'),
  () => import('./searchRead')
);
const loadLinuxDoSearch = lazyModule(
  () => require('@/sources/linuxdo/search'),
  () => import('@/sources/linuxdo/search')
);
const loadNodeSeekAccountData = lazyModule(
  () => require('@/sources/nodeseek/accountData'),
  () => import('@/sources/nodeseek/accountData')
);
const loadYaohuoAccountData = lazyModule(
  () => require('@/sources/yaohuo/accountData'),
  () => import('@/sources/yaohuo/accountData')
);
const loadLinuxDoCredit = lazyModule(
  () => require('@/sources/linuxdo/credit'),
  () => import('@/sources/linuxdo/credit')
);
const loadLinuxDoLevel = lazyModule(
  () => require('@/sources/linuxdo/level'),
  () => import('@/sources/linuxdo/level')
);
const loadLinuxDoInteractionConfigModule = lazyModule(
  () => require('@/sources/linuxdo/interactionConfig'),
  () => import('@/sources/linuxdo/interactionConfig')
);
const loadLinuxDoNewTopics = lazyModule(
  () => require('@/sources/linuxdo/newTopics'),
  () => import('@/sources/linuxdo/newTopics')
);
const loadLinuxDoTopicCreation = lazyModule(
  () => require('@/sources/linuxdo/topicCreation'),
  () => import('@/sources/linuxdo/topicCreation')
);
const loadLinuxDoTopicEditing = lazyModule(
  () => require('@/sources/linuxdo/topicEditing'),
  () => import('@/sources/linuxdo/topicEditing')
);
const loadNodeSeekTopicEditing = lazyModule(
  () => require('@/sources/nodeseek/topicEditing'),
  () => import('@/sources/nodeseek/topicEditing')
);
const loadYaohuoTopicEditing = lazyModule(
  () => require('@/sources/yaohuo/topicEditing'),
  () => import('@/sources/yaohuo/topicEditing')
);

type GetFeedOptions = Parameters<typeof getForumFeed>[0];

type SearchTopicsOptions = Parameters<typeof searchForumTopics>[0];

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
  | 'topicRecovery'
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
type ManagedLinuxDoLevelProfileOptions = Omit<
  Parameters<typeof getLocalLinuxDoLevelProfile>[0],
  'fetcher' | 'userAgent' | 'expectedUsername' | 'isCurrent'
> & {
  source: 'linuxdo';
};
type ReadGatewayReadContext = {
  plan?: ForumReadPlan | AggregateForumReadPlan;
  trace?: DiagnosticTrace;
  getSelectedFeedTopicIds?: () => ReadonlySet<string>;
  deferReadingObservation?: boolean;
};

function sameEnabledSources(left: readonly Source[], right: readonly Source[]) {
  return sourceValues.every((source) => left.includes(source) === right.includes(source));
}

type AccountFailureReason = 'http-401' | 'account-recheck-required';
type AccountFailure = { phase: 'pending' | 'reported'; reason: AccountFailureReason };
type ReadResultHandoff<T> = {
  state: { phase: 'available'; result: T; publish: (result: T) => void } | { phase: 'consumed' };
};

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
  const currentEnabledSources = () => dependencies.getEnabledSources?.() ?? sourceValues;
  const captureSite = (source: Source, operation: ForumReadOperation, enabled: readonly Source[]) => {
    const session = isSessionSource(source) ? dependencies.readSessionRuntimeSnapshot(source) : undefined;
    return { session, plan: resolveForumReadPlan(source, operation, enabled.includes(source), session) };
  };
  const getReadPlan = (source: Source, operation: ForumReadOperation) =>
    captureSite(source, operation, currentEnabledSources()).plan;
  const read = async <T>(
    source: FeedSource,
    operationName: DiagnosticOperation,
    readOperation: ForumReadOperation,
    operation: (
      credentials: {
        topicRecovery?: TopicRecovery;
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
    const enabledSnapshot = sourcesInCatalogOrder(currentEnabledSources());
    const expected = context?.plan;
    const aggregate = expected?.source === 'all' ? expected : undefined;
    const includedSources = aggregate
      ? sourcesInCatalogOrder(aggregate.sites.map((plan) => plan.source))
      : enabledSnapshot;
    const cancelSuperseded = (): never => {
      if (ownsTrace) finishDiagnosticTrace(trace, 'stale', { source, reason: 'superseded' });
      throw new Error(REQUEST_CANCELED_MESSAGE);
    };
    if (
      (expected && (expected.source !== source || expected.operation !== readOperation)) ||
      (aggregate && dependencies.getEnabledSources && !sameEnabledSources(enabledSnapshot, includedSources))
    )
      cancelSuperseded();
    const planSources = source === 'all' ? includedSources : [source];
    const sites = new Map(planSources.map((site) => [site, captureSite(site, readOperation, enabledSnapshot)]));
    const planFor = (site: Source) => sites.get(site)?.plan;
    const sessionFor = (site: Source) => sites.get(site)?.session;
    const directPlan = source === 'all' ? undefined : planFor(source);
    if (
      expected &&
      forumReadSites(expected).some(
        (site) => site.operation !== readOperation || planFor(site.source)?.cacheScope !== site.cacheScope
      )
    )
      cancelSuperseded();
    if (source !== 'all' && directPlan?.state === 'blocked') {
      const error = blockedReadError(source, directPlan);
      if (ownsTrace) finishDiagnosticTrace(trace, 'blocked', { reason: normalizeDiagnosticReason(error), source });
      throw error;
    }
    const identityScoped = readOperation === 'account-data' || readOperation === 'level';
    const readIsCurrent = (onlySite?: Source) => {
      const enabled = currentEnabledSources();
      if (source === 'all' && dependencies.getEnabledSources && !sameEnabledSources(enabled, includedSources))
        return false;
      if (source !== 'all' && !enabled.includes(source)) return false;
      const siteIsCurrent = (site: Source) => {
        const captured = sites.get(site);
        if (!captured) return false;
        const current = captureSite(site, readOperation, enabled);
        return (
          current.plan.cacheScope === captured.plan.cacheScope &&
          (!identityScoped ||
            (current.session !== undefined && current.session.identityKey === captured.session?.identityKey))
        );
      };
      // Account events affect only their source. A sibling may already have changed its plan.
      return onlySite === undefined ? planSources.every(siteIsCurrent) : siteIsCurrent(onlySite);
    };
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
        !readIsCurrent(planSource) ||
        (reason !== 'http-401' && !(planSource === 'linuxdo' && reason === 'account-recheck-required'))
      )
        return;
      const session = sessionFor(planSource);
      const plan = planFor(planSource);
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
      const unavailablePlanSources = planSources.filter((planSource) => planFor(planSource)?.state === 'blocked');
      const linuxDoPlan = planFor('linuxdo');
      const nodeSeekPlan = planFor('nodeseek');
      const yaohuoPlan = planFor('yaohuo');
      const linuxDoAuthenticated = linuxDoPlan?.state === 'ready' && linuxDoPlan.lane === 'authenticated';
      const nodeSeekAuthenticated = nodeSeekPlan?.state === 'ready' && nodeSeekPlan.lane === 'authenticated';
      const linuxDoSession = sessionFor('linuxdo');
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
                const session = isSessionSource(planSource) ? sessionFor(planSource) : undefined;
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
          const linuxDoSession = planSource === 'linuxdo' ? sessionFor('linuxdo') : undefined;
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
      const v2exTopic = source === 'v2ex' && readOperation === 'topic';
      const interruptedByRotation = (attempt: ReadAttempt, error: unknown) =>
        source !== 'all' &&
        (attempt.interruptedRequests.has(error) ||
          (error instanceof RequestCanceledError && attempt.interruptedRequests.has(error.cause))) &&
        currentReadNetworkRuntimeGeneration(source) > expectedGeneration &&
        attempt.requests === 'foreground-read';
      const topicRecovery = (attempt?: ReadAttempt): TopicRecovery => ({
        retainResponse() {
          // A replay by the gateway has already spent the only retry.
          if (!attempt || !recoveryCommitIsEligible()) return false;
          attempt.retryOwner = 'source';
          return true;
        },
        canRetryInterruption: (error) =>
          attempt?.retryOwner === 'source' && interruptedByRotation(attempt, error) && recoveryCommitIsEligible()
      });
      const ownFetcher = (fetcher: Fetcher, attempt?: ReadAttempt) =>
        withForumSourceReadEligibility(
          withManagedReadIntent(
            withDiagnosticFetcher(
              trace,
              identityScoped || preparation || v2exTopic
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
      const runOperation = (fetcher: Fetcher, attempt?: ReadAttempt) =>
        operation(
          {
            ...(aggregateFeedScopes ? { aggregateFeedScopes } : {}),
            discourseAuth,
            fetcher: ownFetcher(fetcher, attempt),
            ...(v2exTopic ? { topicRecovery: topicRecovery(attempt) } : {}),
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
      const runReadAttempt = (attempt?: ReadAttempt) =>
        source === 'linuxdo' || source === 'nodeseek'
          ? runForumSourceReadAttempt(
              source,
              operationFetcher,
              (fetcher) => runOperation(fetcher, attempt),
              recoveryCommitIsEligible
            )
          : runOperation(operationFetcher, attempt);
      const runReadAttempts = async () => {
        const first: ReadAttempt = { requests: 'none', interruptedRequests: new Set(), retryOwner: 'gateway' };
        let error: unknown;
        try {
          return await runReadAttempt(first);
        } catch (failure) {
          error = failure;
        }
        const { requests } = first;
        const runtimeAfterFailure = getReadNetworkRuntimeSnapshot();
        const recoveryEligible = first.retryOwner === 'gateway' && recoveryCommitIsEligible();
        const retryAfterRotation = recoveryEligible && interruptedByRotation(first, error);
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
        return runReadAttempt();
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
        const { snapshots, missing } = collectLinuxDoReading(result, {
          source,
          operation: readOperation,
          scope: discourseAuth?.readingScope,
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
      if (!readIsCurrent()) cancelSuperseded();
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
      if (!readIsCurrent()) cancelSuperseded();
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

  type AccountAccess = { fetcher: Fetcher; nodeSeekUserAgent?: string; userAgent?: string };
  const accountDataReader =
    <Options extends ManagedAccountDataOptions, T>(
      source: SessionSource,
      diagnosticOperation: 'getAccountOverview' | 'getAccountLedger' | 'attendance',
      operation: (input: Options & AccountAccess) => Promise<T>
    ) =>
    (options: Options, context?: ReadGatewayReadContext) =>
      read(
        source,
        diagnosticOperation,
        'account-data',
        (credentials) => {
          if (dependencies.readSessionRuntimeSnapshot(source).identityKey !== `${source}:${options.userId}`) {
            throw new RequestCanceledError();
          }
          const access =
            source === 'linuxdo'
              ? { fetcher: credentials.fetcher, userAgent: credentials.discourseAuth?.userAgent }
              : credentials;
          return operation({ ...options, ...access });
        },
        context,
        options.signal
      );

  const readUserProfile = <Options extends ManagedUserDetailsOptions | ManagedUserActivityOptions, T>(
    options: Options,
    operation: (input: Options) => Promise<T>,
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
    () => dependencies.reading?.scope(),
    () => getReadPlan('linuxdo', 'feed'),
    (fresh, scope, plan, signal) =>
      read(
        'linuxdo',
        'reading-state',
        'feed',
        ({ fetcher, discourseAuth, signal: ownedSignal }) => {
          if (dependencies.reading?.scope() !== scope) throw new RequestCanceledError();
          return getLinuxDoReadingBatch(fresh, { signal: ownedSignal, fetcher, linuxDoAccess: discourseAuth });
        },
        { plan },
        signal
      )
  );

  return {
    reading: dependencies.reading,
    getLinuxDoForumIdentity: accountDataReader(
      'linuxdo',
      'getAccountOverview',
      async (input: ManagedAccountDataOptions & { username: string } & AccountAccess) =>
        (await loadLinuxDoCredit()).readForumIdentity(input)
    ),
    getLinuxDoCreditAccount: accountDataReader(
      'linuxdo',
      'getAccountOverview',
      async (input: ManagedAccountDataOptions & { username: string } & AccountAccess) =>
        (await loadLinuxDoCredit()).getLinuxDoCreditAccount(input)
    ),
    getLinuxDoCreditTransactions: accountDataReader(
      'linuxdo',
      'getAccountLedger',
      async (input: ManagedAccountDataOptions & { username: string; page: number } & AccountAccess) =>
        (await loadLinuxDoCredit()).getLinuxDoCreditTransactions(input)
    ),
    getNodeSeekAccountOverview: accountDataReader(
      'nodeseek',
      'getAccountOverview',
      async (
        input: ManagedAccountDataOptions &
          Pick<Parameters<typeof getNodeSeekAccountOverviewDirect>[0], 'homepage'> &
          AccountAccess
      ) => (await loadNodeSeekAccountData()).getNodeSeekAccountOverview(input)
    ),
    getNodeSeekAttendanceBoard: accountDataReader(
      'nodeseek',
      'attendance',
      async (input: ManagedAccountDataOptions & AccountAccess) =>
        (await loadNodeSeekAccountData()).getNodeSeekAttendanceBoard(input)
    ),
    getNodeSeekCredits: accountDataReader(
      'nodeseek',
      'getAccountLedger',
      async (input: ManagedAccountDataOptions & { page?: number } & AccountAccess) =>
        (await loadNodeSeekAccountData()).getNodeSeekCredits(input)
    ),
    getNodeSeekStardustCredits: accountDataReader(
      'nodeseek',
      'getAccountLedger',
      async (input: ManagedAccountDataOptions & { beforeId?: number } & AccountAccess) =>
        (await loadNodeSeekAccountData()).getNodeSeekStardustCredits(input)
    ),
    getYaohuoAccountOverview: accountDataReader(
      'yaohuo',
      'getAccountOverview',
      async (input: ManagedAccountDataOptions & AccountAccess) =>
        (await loadYaohuoAccountData()).getYaohuoAccountOverview(input)
    ),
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
    watchLinuxDoNewTopics(listener: NewTopicListener, plan: Extract<ForumReadPlan, { state: 'ready' }>) {
      const { signal, sessionSignal = signal } = listener;
      const { identityKey } = dependencies.readSessionRuntimeSnapshot('linuxdo');
      const isCurrent = () => {
        if (
          plan.source !== 'linuxdo' ||
          signal.aborted ||
          sessionSignal.aborted ||
          Date.now() >= (listener.backgroundUntil?.() ?? Infinity)
        )
          return false;
        const current = captureSite('linuxdo', 'feed', currentEnabledSources());
        return current.plan.cacheScope === plan.cacheScope && current.session?.identityKey === identityKey;
      };
      if (!isCurrent()) return;
      if (plan.lane !== 'authenticated') linuxDoSubscription = undefined;
      else if (linuxDoSubscription?.scope !== plan.cacheScope || linuxDoSubscription.identityKey !== identityKey)
        linuxDoSubscription = { scope: plan.cacheScope, identityKey, session: {} };
      const session = linuxDoSubscription?.session;
      // The separate MessageBus host never receives forum cookies or participates in session expiry.
      void loadLinuxDoNewTopics()
        .then(({ watchLinuxDoNewTopics, readLinuxDoSubscription }) =>
          watchLinuxDoNewTopics(listener, {
            userAgent: dependencies.linuxDoUserAgent?.(),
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
        .catch(() => undefined);
    },
    getLinuxDoNewTopics(
      {
        ids,
        category,
        signal,
        background
      }: { ids: string[]; category?: string; signal: AbortSignal; background?: boolean },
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
            linuxDoAccess: discourseAuth,
            browserFetchIntent: background ? { owner: 'feed', priority: 'background' } : undefined
          }),
        { plan },
        signal
      );
    },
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
    searchTopics(options: ManagedSearchTopicsOptions, context?: ReadGatewayReadContext) {
      return read(
        options.source,
        'searchTopics',
        'search',
        async (credentials) => {
          const { searchTopics: searchForumTopics } = await loadSearchRead();
          return searchForumTopics({
            ...options,
            ...credentials,
            yaohuoScope: credentials.aggregateFeedScopes?.yaohuo
          });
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
    getLinuxDoLevelProfile(
      { source, ...options }: ManagedLinuxDoLevelProfileOptions,
      context?: ReadGatewayReadContext
    ): Promise<LinuxDoLevelProfile> {
      return read(
        source,
        'getLevelProfile',
        'level',
        async ({ discourseAuth, fetcher, levelOwnership, signal }) => {
          if (discourseAuth?.authenticated !== true || !levelOwnership?.expectedUsername) {
            throw Object.assign(new Error('请先完成 linux.do 登录 / 验证。'), {
              source: 'linuxdo' as const,
              loginRequired: true
            });
          }
          const { getLinuxDoLevelProfile } = await loadLinuxDoLevel();
          return getLinuxDoLevelProfile({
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
    getTopicExtras(
      pending: NonNullable<TopicDetail['pendingOpening']>,
      signal: AbortSignal,
      context: ReadGatewayReadContext
    ) {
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
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserDetails(input), context);
    },
    getUserTopics(options: ManagedUserActivityOptions, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserTopics(input), context);
    },
    getUserReplies(options: ManagedUserActivityOptions, context?: ReadGatewayReadContext) {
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
