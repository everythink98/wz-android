import type { FeedResponse, Source } from '@/domain/forum/models';
import type { PagePosition } from '@/domain/forum/pagination';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { currentReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';

import { READ_PREPARATION_BUDGET_MS } from './readAggregation';
import type { FeedRequest } from './feedRead';
import type { PreparedRead } from './forumSourceReadAttempt';
import { sourceErrorFromUnknown } from './sourceErrors';

type SameSession = (actualUrl?: string) => Promise<boolean>;
export type RestoringFeedSession = {
  signal: AbortSignal;
  accepted?: Promise<boolean>;
  ready: Promise<SameSession | undefined>;
};
type Candidate = {
  controller: AbortController;
  owner: AbortSignal;
  sessionEpoch: number;
  generation: number;
  result: Promise<((PreparedRead<FeedResponse> | { error: unknown }) & { matches: SameSession }) | undefined>;
};
type SitePage = PreparedRead<FeedResponse<string>>;
function isSitePage(result: PreparedRead<FeedResponse>): result is SitePage {
  const { nextCursor } = result.page;
  return nextCursor == null || typeof nextCursor === 'string';
}

type Task = {
  plan: ForumReadPlan;
  position: PagePosition;
  generation: number;
  controller: AbortController;
  result: Promise<SitePage>;
  phase: 'reading' | 'ready' | 'accepting';
};

export function isOrdinaryHome({ category, feedFilter }: Pick<FeedRequest, 'category' | 'feedFilter'>) {
  return !category && !feedFilter?.startsWith('new-');
}

// An already parsed guest list never acquired account rights. Expiry can
// invalidate the surrounding query without changing this transport.
export function sameHomeAccess(prior: ForumReadPlan, current?: ForumReadPlan) {
  return (
    sameReadAccess(prior, current) ||
    (prior.state === 'ready' &&
      prior.lane === 'public' &&
      current?.state === 'ready' &&
      current.lane === 'public' &&
      prior.source === current.source &&
      prior.operation === 'feed' &&
      current.operation === 'feed' &&
      prior.transport === current.transport &&
      prior.cacheScope === current.cacheScope)
  );
}

// A selection owns its first provider pages while access to siblings settles.
// Only the unfinished page needs additional storage, to retry missing sites.
export function createFeedPageReads() {
  const admission = new Map<Source, PromiseWithResolvers<void>>();
  const staged = new Map<Source, Candidate>();
  let guest: { plan: ForumReadPlan; page: FeedResponse; generation: number } | undefined;
  const first = new Map<Source, Task>();
  const pending = new Map<Source, Task>();

  function release(source: Source) {
    admission.get(source)?.resolve();
    admission.delete(source);
  }
  function waitForRestore(sites: readonly Source[]) {
    for (const source of admission.keys()) if (!sites.includes(source)) release(source);
    for (const source of sites) if (!admission.has(source)) admission.set(source, Promise.withResolvers<void>());
  }
  async function admit(plan: ForumReadPlan, signal?: AbortSignal) {
    if (plan.state !== 'ready' || plan.lane !== 'public') return;
    const pending = admission.get(plan.source);
    if (pending) {
      await withAbortableTimeout(pending.promise, { signal, timeoutMs: READ_PREPARATION_BUDGET_MS }).catch((error) => {
        if (signal?.aborted) throw error;
      });
    }
    if (signal?.aborted) throw new RequestCanceledError();
  }

  function remove(tasks: Map<Source, Task>, source: Source) {
    const task = tasks.get(source);
    tasks.delete(source);
    task?.controller.abort();
  }
  function revoke(source: Source) {
    staged.get(source)?.controller.abort();
    staged.delete(source);
  }
  function stage(
    plan: ForumReadPlan,
    check: RestoringFeedSession,
    load: (signal: AbortSignal, matches: SameSession) => Promise<PreparedRead<FeedResponse>>
  ) {
    const { source, sessionEpoch } = plan;
    if (staged.get(source)?.owner === check.signal) return;
    revoke(source);
    const controller = new AbortController();
    const stop = () => controller.abort();
    check.signal.addEventListener('abort', stop, { once: true });
    const result = check.ready
      .then(async (matches) => {
        if (controller.signal.aborted || check.signal.aborted) return;
        if (!matches) {
          release(source);
          return;
        }
        try {
          const prepared = await load(controller.signal, matches);
          return { ...prepared, matches };
        } catch (error) {
          // A rejected owner or an earlier 401 cannot invalidate a freshly proven login.
          if (isCanceledRequest(error) || sourceErrorFromUnknown(source, error).kind === 'login-expired') return;
          return { error, matches };
        }
      })
      .catch(() => undefined)
      .finally(() => check.signal.removeEventListener('abort', stop));
    staged.set(source, {
      sessionEpoch,
      owner: check.signal,
      controller,
      result,
      generation: currentReadNetworkRuntimeGeneration(source)
    });
    void check.accepted?.then((accepted) => {
      if (!accepted && staged.get(source)?.controller === controller) revoke(source);
    });
  }
  async function take(plan: ForumReadPlan, signal?: AbortSignal): Promise<PreparedRead<FeedResponse> | undefined> {
    if (plan.state !== 'ready' || signal?.aborted) return;
    const { source } = plan;
    if (
      plan.lane === 'public' &&
      guest &&
      sameHomeAccess(guest.plan, plan) &&
      guest.plan.sessionEpoch !== plan.sessionEpoch &&
      guest.generation === currentReadNetworkRuntimeGeneration(source)
    ) {
      const page = guest.page;
      guest = undefined;
      return { page };
    }
    if (plan.lane !== 'authenticated') return;
    const candidate = staged.get(source);
    if (!candidate) return;
    staged.delete(source);
    const stop = () => candidate.controller.abort();
    if (
      signal?.aborted ||
      candidate.owner.aborted ||
      candidate.sessionEpoch !== plan.sessionEpoch ||
      candidate.generation !== currentReadNetworkRuntimeGeneration(source)
    ) {
      stop();
      return;
    }
    signal?.addEventListener('abort', stop, { once: true });
    return candidate.result
      .then(async (result) => {
        if (!result || candidate.controller.signal.aborted || candidate.owner.aborted) return;
        const same = await withAbortableTimeout(() => result.matches(), {
          signal,
          scopeSignal: candidate.owner,
          timeoutMs: READ_PREPARATION_BUDGET_MS
        }).catch(() => false);
        if (
          !same ||
          signal?.aborted ||
          candidate.owner.aborted ||
          candidate.generation !== currentReadNetworkRuntimeGeneration(source)
        )
          return;
        if ('error' in result) throw result.error;
        const { page, accept } = result;
        return {
          page,
          accept: accept && ((current) => accept(() => !candidate.owner.aborted && current()))
        };
      })
      .finally(() => signal?.removeEventListener('abort', stop));
  }
  function rememberGuest(plan: ForumReadPlan, page: FeedResponse) {
    if (
      plan.state !== 'ready' ||
      plan.lane !== 'public' ||
      page.errors[plan.source] ||
      sourceDiagnosticSummary(page)?.isParseEmpty
    )
      return;
    guest = { plan, page, generation: currentReadNetworkRuntimeGeneration(plan.source) };
  }
  function retain(sites: readonly ForumReadPlan[]) {
    if (guest && !sites.some((site) => sameHomeAccess(guest!.plan, site))) guest = undefined;
    for (const [source, candidate] of staged) {
      const current = sites.find((site) => site.source === source);
      if (
        !current ||
        current.sessionEpoch !== candidate.sessionEpoch ||
        (current.state === 'blocked' &&
          current.reason !== 'identity-unavailable' &&
          current.reason !== 'identity-pending')
      )
        revoke(source);
    }
    for (const tasks of [first, pending]) {
      for (const [source, task] of tasks) {
        const same = task.phase === 'reading' ? sameReadAccess : sameHomeAccess;
        if (
          !same(
            task.plan,
            sites.find((site) => site.source === source)
          )
        )
          remove(tasks, source);
      }
    }
  }
  function reset() {
    retain([]);
    waitForRestore([]);
  }
  function read(plan: ForumReadPlan, position: PagePosition, load: (signal: AbortSignal) => Promise<SitePage>) {
    const { source } = plan;
    const firstPage = position.page === 1 && position.cursor === undefined;
    const tasks = firstPage ? first : pending;
    const previous = tasks.get(source);
    const generation = currentReadNetworkRuntimeGeneration(source);
    if (
      previous &&
      // The provider can publish a new generation before its acknowledgement.
      (previous.phase === 'accepting' || previous.generation === generation) &&
      sameHomeAccess(previous.plan, plan) &&
      previous.position.page === position.page &&
      previous.position.cursor === position.cursor
    )
      return previous.result;
    remove(tasks, source);
    const controller = new AbortController();
    const result = admit(plan, controller.signal)
      .then(async () => {
        const prepared = firstPage && (await take(plan, controller.signal));
        if (prepared && isSitePage(prepared)) return prepared;
        if (controller.signal.aborted) throw new RequestCanceledError();
        return load(controller.signal);
      })
      .then(
        (result) => {
          if (controller.signal.aborted) throw new RequestCanceledError();
          const { page, accept } = result;
          if (page.errors[source] || sourceDiagnosticSummary(page)?.isParseEmpty) {
            tasks.delete(source);
            return { page };
          }
          task.phase = 'ready';
          if (!accept) return result;
          return {
            page,
            async accept(current: () => boolean) {
              const eligible = () => !controller.signal.aborted && current();
              if (
                !eligible() ||
                (task.phase === 'ready' && task.generation !== currentReadNetworkRuntimeGeneration(source))
              )
                return;
              task.phase = 'accepting';
              try {
                await accept(eligible);
              } finally {
                task.generation = currentReadNetworkRuntimeGeneration(source);
                task.phase = 'ready';
              }
            }
          };
        },
        (error) => {
          if (!controller.signal.aborted) tasks.delete(source);
          throw error;
        }
      );
    const task: Task = { plan, position, controller, generation, result, phase: 'reading' };
    tasks.set(source, task);
    return result;
  }
  return {
    waitForRestore,
    release,
    admit,
    stage,
    take,
    rememberGuest,
    read,
    retain,
    reset,
    finishPage: () => pending.clear()
  };
}

export type FeedPageReads = ReturnType<typeof createFeedPageReads>;
