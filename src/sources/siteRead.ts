import type { DeferReadRecovery } from './forumSourceReadAttempt';
import { createReadingBatchLoader } from './readingBatches';
import { READ_PREPARATION_BUDGET_MS, readWithinAggregateSourceBudget } from './readAggregation';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import type { LinuxDoReadAuth } from '@/sources/linuxdo/reader';
import { RequestCanceledError, RequestTimeoutError, withAbortableTimeout } from '@/platform/network/request';
import {
  captureReadSession,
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
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { FeedSource, Source } from '@/domain/forum/models';
import {
  forumReadPlans,
  blockedReadError,
  resolveForumReadPlan,
  restoringFeedPlan,
  type ForumReadOperation,
  type ForumReadPlan,
  type ForumReadSession
} from '@/domain/forum/readPlan';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import type { DiscourseReadingRuntime } from './discourseReadingRuntime';
import { collectLinuxDoReading, getLinuxDoReadingBatch } from '@/sources/linuxdo/reading';

export type SiteReadDependencies = ReadSessionDependencies & {
  reading: DiscourseReadingRuntime;
  beforeRequest: () => Promise<void>;
  getVisibleContentSources: () => readonly Source[];
  linuxDoUserAgent: () => string;
  nodeSeekUserAgent: () => string;
  readSessionRuntimeSnapshot: (source: SessionSource) => ForumReadSession;
};

export type RestoringFeedAccess = ForumReadSession & { matches: (url: string) => Promise<boolean> };

export type ReadResultContext = Pick<ReadGatewayReadContext, 'trace' | 'getSelectedFeedTopicIds'>;

type SiteReadTarget = { source: Source; signal?: AbortSignal };
type FeedPage =
  | { owner: 'request'; defer?: never; restoring?: never }
  | { owner: 'request'; defer: DeferReadRecovery; restoring: RestoringFeedAccess }
  | { owner: 'provider'; defer: DeferReadRecovery; restoring?: RestoringFeedAccess; timeoutMs: number };
type SiteReadIntent = {
  diagnostic: DiagnosticOperation;
  context?: ReadGatewayReadContext;
  fields?: DiagnosticFields;
} & ({ operation: ForumReadOperation; page?: never } | { operation: 'feed'; page: FeedPage });

export type SiteReadCredentials = ReadTransport &
  SiteReadAccess & {
    siteScope?: string;
    yaohuoLocalCategories?: boolean;
    beforeRequest?: () => Promise<void>;
    signal?: AbortSignal;
    trace: DiagnosticTrace;
  };

// 读取进度和新帖订阅也使用 feed 权限，只有首页翻页可能完全由游标缓冲满足。
function admission(plan: Extract<ForumReadPlan, { state: 'ready' }>, page?: FeedPage) {
  if (page) return page.owner === 'provider' ? 'bounded' : 'on-demand';
  if (plan.operation === 'categories') return plan.transport === 'none' ? 'local' : 'bounded';
  return 'direct';
}

export function siteScope(plan: ForumReadPlan, session?: ForumReadSession) {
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

export function createSiteReader(dependencies: SiteReadDependencies) {
  const currentEnabledSources = dependencies.getVisibleContentSources;
  function captureAccess(source: Source, enabled = currentEnabledSources()) {
    const session = isSessionSource(source) ? dependencies.readSessionRuntimeSnapshot(source) : undefined;
    const included = enabled.includes(source);
    return {
      session,
      included,
      plan: (operation: ForumReadOperation) => resolveForumReadPlan(source, operation, included, session)
    };
  }
  function captureSite(
    source: Source,
    operation: ForumReadOperation,
    enabled = currentEnabledSources(),
    restoring?: RestoringFeedAccess
  ) {
    const { session, included, plan } = captureAccess(source, enabled);
    const pending =
      operation === 'feed' && restoring?.source === source && session && included
        ? restoringFeedPlan(session, restoring)
        : undefined;
    return { session, plan: pending ?? plan(operation) };
  }
  const getReadPlan = (source: Source, operation: ForumReadOperation) => captureAccess(source).plan(operation);
  const getReadPlans = <Op extends ForumReadOperation>(source: Source, ...operations: Op[]) =>
    forumReadPlans(operations, captureAccess(source).plan);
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

  async function read<Target extends SiteReadTarget, T>(
    target: Target,
    { operation: readOperation, diagnostic, page, context, fields }: SiteReadIntent,
    operation: (input: Target & SiteReadCredentials, isCurrent: () => boolean) => Promise<T>
  ): Promise<T> {
    const { source, signal } = target;
    const owner = page?.owner ?? 'request';
    const restoring = page?.restoring;
    const preparationDeadline = Date.now() + READ_PREPARATION_BUDGET_MS;
    let activeSignal = signal;
    const { trace, cancel, fail, complete } = trackRead(source, diagnostic, readOperation, context, fields);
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
      () => captureSite(source, readOperation, currentEnabledSources(), restoring),
      context?.plan,
      trace.traceId,
      () => (signal?.aborted ? signal : activeSignal),
      owner
    );
    if (!sessions) return cancel(true);
    const { plan, session, authenticated, readIsCurrent, eligible, bindRoute } = sessions;
    if (plan.state === 'blocked') return fail(blockedReadError(plan), 'blocked');
    // 聚合分站和恢复候选页等实际采用后再登记。独立预取仍由调用方决定。
    const readingRequest =
      authenticated?.source === 'linuxdo' && !page?.defer && !context?.deferReadingObservation
        ? dependencies.reading.startRequest()
        : undefined;

    const mode = admission(plan, page);
    try {
      if (mode === 'direct' && plan.transport !== 'none') {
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
        if (mode === 'on-demand') {
          const ready = bindRoute();
          if (ready) await withAbortableTimeout(ready, { signal });
        } else await Promise.all([bindRoute(), dependencies.beforeRequest()]);
        if (!eligible()) throw new RequestCanceledError();
        if (mode === 'on-demand')
          markDiagnosticStage(trace, 'transport', { source, channel: 'direct', state: 'start' });
        expectedGeneration = currentReadNetworkRuntimeGeneration();
      };
      markDiagnosticStage(trace, 'credential', {
        source,
        hasCredential: plan.transport === 'managed-session',
        isCredentialKnown: true
      });
      if (mode === 'direct') markDiagnosticStage(trace, 'transport', { source, channel: 'direct', state: 'start' });
      let nodeSeekUserAgent =
        mode === 'bounded' && source === 'nodeseek' ? dependencies.nodeSeekUserAgent() : undefined;
      const execute = () =>
        runReadAttempts(
          source,
          readOperation,
          trace,
          sessions.fetcher,
          eligible,
          () => expectedGeneration,
          (transport) => {
            const credentials: SiteReadCredentials = {
              ...transport,
              ...((readOperation === 'feed' || (readOperation === 'search' && source === 'yaohuo')) && {
                siteScope: siteScope(plan, session)
              }),
              ...(discourseAuth && { discourseAuth }),
              ...(source === 'nodeseek' && {
                nodeSeekAuthenticated: signedIn,
                nodeSeekUserAgent: nodeSeekUserAgent ?? dependencies.nodeSeekUserAgent()
              }),
              ...(mode === 'local' && { yaohuoLocalCategories: true }),
              trace,
              signal: activeSignal,
              ...(mode === 'on-demand' && { beforeRequest })
            };
            // 每一轮都用当前请求的 transport 和实际信号覆盖入口选项，分站不能沿用聚合页的 signal。
            return operation({ ...target, source, ...credentials }, eligible);
          },
          owner,
          page?.defer
        );
      const result =
        mode === 'bounded'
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
                  if (source === 'nodeseek')
                    nodeSeekUserAgent = await resolveWebViewUserAgent(nodeSeekUserAgent, signal);
                  if (discourseAuth)
                    discourseAuth.userAgent = await resolveWebViewUserAgent(discourseAuth.userAgent, signal);
                },
                timeoutMs: page?.owner === 'provider' ? page.timeoutMs : undefined,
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
  }

  const getReadingBatch = createReadingBatchLoader(
    () => dependencies.reading.scope(),
    () => getReadPlan('linuxdo', 'feed'),
    (fresh, scope, plan, signal) =>
      read(
        { source: 'linuxdo', signal },
        { diagnostic: 'reading-state', operation: 'feed', context: { plan } },
        ({ fetcher, discourseAuth, signal: ownedSignal }) => {
          if (dependencies.reading.scope() !== scope) throw new RequestCanceledError();
          return getLinuxDoReadingBatch(fresh, { signal: ownedSignal, fetcher, linuxDoAccess: discourseAuth });
        }
      )
  );

  return {
    read,
    captureSite,
    getReadPlan,
    getReadPlans,
    getReadingBatch,
    feedReadingScope,
    trackAggregateFeed: (context?: ReadResultContext) => trackRead('all', 'getFeed', 'feed', context)
  };
}

export type SiteRead = ReturnType<typeof createSiteReader>['read'];
