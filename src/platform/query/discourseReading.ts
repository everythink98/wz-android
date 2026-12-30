import type { QueryClient } from '@tanstack/react-query';
import {
  discourseReadingBadge,
  EMPTY_DISCOURSE_READING_STATE,
  selectDiscourseVisited,
  type DiscourseReadingState,
  type DiscourseVisitedState
} from '@/domain/forum/discourseReading';

const badges = new WeakMap<DiscourseReadingState, DiscourseVisitedState>();
export const discourseReadingQueryKey = (scope: string | null) => ['linuxdo-reading', scope] as const;
export function discourseVisitedQueryOptions(scope: string | null) {
  let previous: DiscourseVisitedState | undefined;
  return {
    queryKey: discourseReadingQueryKey(scope),
    enabled: false,
    gcTime: Infinity,
    structuralSharing: false,
    select(state: DiscourseReadingState): DiscourseVisitedState {
      previous = badges.get(state) ?? selectDiscourseVisited(state, previous);
      badges.set(state, previous);
      return previous;
    },
    queryFn: async () => EMPTY_DISCOURSE_READING_STATE
  };
}

export function discourseReadingCache(client: QueryClient) {
  return {
    read(scope: string | null) {
      return (
        client.getQueryData<DiscourseReadingState>(discourseReadingQueryKey(scope)) ?? EMPTY_DISCOURSE_READING_STATE
      );
    },
    remove(identity: string) {
      client.removeQueries({ queryKey: discourseReadingQueryKey(identity), exact: true });
    },
    // Only changed topics can invalidate the feed indicators. Other observers share the same immutable projection.
    publish(identity: string, source: DiscourseReadingState, changes: DiscourseReadingState) {
      const next = { ...source, ...changes };
      const previous = badges.get(source);
      if (previous) {
        let updates: Record<string, DiscourseVisitedState[string]> | undefined;
        for (const [id, row] of Object.entries(changes)) {
          const badge = discourseReadingBadge(row);
          if (previous[id]?.visited !== badge.visited || previous[id]?.hasNewReplies !== badge.hasNewReplies)
            (updates ??= {})[id] = badge;
        }
        badges.set(next, updates ? { ...previous, ...updates } : previous);
      }
      client.setQueryData(discourseReadingQueryKey(identity), next);
    }
  };
}
