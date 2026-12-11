import type { ForumReadPlan } from '@/domain/forum/readPlan';
import type { DiscourseTopicReading } from '@/domain/forum/models';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';

type ReadingBatchJob = {
  keys: readonly string[];
  result: Promise<DiscourseTopicReading[]>;
  controller: AbortController;
  waiters: number;
};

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
  const releaseJob = (job: ReadingBatchJob) => {
    let released = false;
    for (const key of job.keys) {
      if (readingFetches.get(key) !== job) continue;
      readingFetches.delete(key);
      released = true;
    }
    return released;
  };
  return async (ids: readonly string[], signal?: AbortSignal) => {
    const scope = currentScope();
    const plan = getReadPlan();
    if (!scope || plan.state !== 'ready' || plan.lane !== 'authenticated') return [];
    const unique = [...new Set(ids)].filter((id) => /^\d+$/.test(id));
    if (!unique.length) return [];
    if (signal?.aborted) throw new RequestCanceledError();
    const jobs = new Set<ReadingBatchJob>();
    const release = () => {
      for (const job of jobs) {
        job.waiters -= 1;
        if (!job.waiters && releaseJob(job)) job.controller.abort();
      }
      jobs.clear();
    };
    try {
      const fresh = unique.filter((id) => !readingFetches.has(`${scope}:${id}`));
      if (fresh.length) {
        const controller = new AbortController();
        const result = fetchBatch(fresh, scope, plan, controller.signal);
        const job: ReadingBatchJob = {
          keys: fresh.map((id) => `${scope}:${id}`),
          result,
          controller,
          waiters: 0
        };
        for (const key of job.keys) readingFetches.set(key, job);
        void result.then(
          () => releaseJob(job),
          () => releaseJob(job)
        );
      }
      for (const id of unique) {
        const job = readingFetches.get(`${scope}:${id}`);
        if (!job) throw new RequestCanceledError();
        if (!jobs.has(job)) {
          jobs.add(job);
          job.waiters += 1;
        }
      }
      signal?.addEventListener('abort', release, { once: true });
      if (signal?.aborted) throw new RequestCanceledError();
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
