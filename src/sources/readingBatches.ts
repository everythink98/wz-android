import type { ForumReadPlan } from '@/domain/forum/readPlan';
import type { DiscourseTopicReading } from '@/domain/forum/models';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';

type ReadingBatchJob = {
  keys: readonly string[];
  result: Promise<DiscourseTopicReading[]>;
  state: { phase: 'running'; controller: AbortController; consumers: Set<symbol> } | { phase: 'settled' };
};

type ReadingBatchWaiter = { phase: 'waiting'; jobs: ReadonlySet<ReadingBatchJob> } | { phase: 'released' };

export function createReadingBatchLoader(
  currentScope: () => string | null | undefined,
  getReadPlan: () => ForumReadPlan,
  fetchBatch: (
    ids: string[],
    scope: string,
    plan: ForumReadPlan,
    signal: AbortSignal
  ) => Promise<DiscourseTopicReading[]>
) {
  const readingFetches = new Map<string, ReadingBatchJob>();
  const settleReadingBatch = (job: ReadingBatchJob) => {
    if (job.state.phase === 'settled') return;
    job.state = { phase: 'settled' };
    for (const key of job.keys) {
      if (readingFetches.get(key) === job) readingFetches.delete(key);
    }
  };
  return async (ids: readonly string[], signal?: AbortSignal) => {
    const scope = currentScope();
    const plan = getReadPlan();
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
        const result = fetchBatch(fresh, scope, plan, controller.signal);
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
      if (currentScope() !== scope) throw new RequestCanceledError();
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
}
