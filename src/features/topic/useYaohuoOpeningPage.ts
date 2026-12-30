import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { SourceErrorInfo, TopicDetail } from '@/domain/forum/models';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { withAbortableTimeout } from '@/platform/network/request';
import { projectQueryData } from '@/platform/query/queryEntry';
import { RestrictedTopicError, sourceErrorFromUnknown, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { useOwnerSignal } from '@/ui/hooks/useScopedVisit';
import type { Visit } from './topicAccess';

type Attempt = {
  cursor: NonNullable<TopicDetail['yaohuoContinuation']>;
  signal: AbortSignal;
} & ({ phase: 'loading' } | { phase: 'failed'; error: SourceErrorInfo });

export function useYaohuoOpeningPage(
  visit: Visit,
  key: QueryKey,
  cursor: TopicDetail['yaohuoContinuation'],
  restrict: (topic: TopicDetail) => void
) {
  const client = useQueryClient();
  const owner = useOwnerSignal(cursor ?? null);
  const [attempt, current, publish] = useImmediateState<Attempt | undefined>(undefined);
  if (!cursor) return;
  const plan = visit.access.topic;
  // A refresh gets a new cursor even when it returns the same page numbers.
  // A simultaneous favorite or poll update keeps the current one.
  function opening() {
    const entry = client.getQueryState<TopicDetail>(key);
    if (entry?.fetchStatus === 'idle' && entry.data?.yaohuoContinuation === cursor && visit.permits(plan))
      return entry.data;
  }
  async function load(recovery?: { signal?: AbortSignal }): Promise<ReadResumeOutcome> {
    const signal = owner();
    const topic = opening();
    if (
      !signal ||
      !topic ||
      !cursor ||
      recovery?.signal?.aborted ||
      (current.current?.phase === 'loading' && current.current.signal === signal)
    )
      return 'stale';
    const request = { cursor, signal, phase: 'loading' as const };
    publish(request);
    const valid = () => !signal.aborted && !recovery?.signal?.aborted && !!opening();
    try {
      const page = await withAbortableTimeout(
        (active) => visit.input.readGateway.getYaohuoOpeningPage(topic, active, { plan }),
        { signal, scopeSignal: recovery?.signal }
      );
      if (!valid()) return 'stale';
      projectQueryData<TopicDetail>(client, key, (latest) => ({ ...latest, ...page }));
      return 'completed';
    } catch (error) {
      if (!valid()) return 'stale';
      if (error instanceof RestrictedTopicError) {
        restrict(error.topic);
        return 'failed';
      }
      const outcome = sourceReadRecoveryOutcome('yaohuo', error);
      if (outcome === 'stale') return outcome;
      const failed = { cursor, signal, phase: 'failed' as const, error: sourceErrorFromUnknown('yaohuo', error) };
      publish(failed);
      if (!recovery) {
        const isCurrent = () => current.current === failed && valid();
        visit.failure(error, {
          queryKey: key,
          plans: [plan],
          explicit: true,
          isCurrent,
          resume: (signal) => (isCurrent() ? load({ signal }) : Promise.resolve('stale'))
        });
      }
      return outcome;
    } finally {
      if (!signal.aborted && current.current === request) publish(undefined);
    }
  }
  const state = attempt?.cursor === cursor && !attempt.signal.aborted ? attempt : undefined;
  return {
    load: () => load(),
    loading: state?.phase === 'loading',
    error: state?.phase === 'failed' ? state.error : undefined
  };
}
