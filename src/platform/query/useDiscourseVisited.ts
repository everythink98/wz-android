import { useQuery } from '@tanstack/react-query';
import {
  EMPTY_DISCOURSE_READING_STATE,
  selectDiscourseVisited,
  type DiscourseReadingState,
  type DiscourseVisitedState
} from '@/domain/forum/discourseReading';
import { discourseReadingQueryKey } from './discourseReadingRuntime';

// The app and feed observe the same immutable query snapshot.
const visitedByState = new WeakMap<DiscourseReadingState, DiscourseVisitedState>();
function visitedForSnapshot(state: DiscourseReadingState) {
  const cached = visitedByState.get(state);
  if (cached) return cached;
  const badges = selectDiscourseVisited(state);
  visitedByState.set(state, badges);
  return badges;
}

/** Subscribe to card membership only; viewport changes must not redraw every list. */
export function useDiscourseVisited(scope: string | null | undefined) {
  const { data = EMPTY_DISCOURSE_READING_STATE } = useQuery({
    queryKey: discourseReadingQueryKey(scope || null),
    enabled: false,
    gcTime: Infinity,
    select: visitedForSnapshot,
    queryFn: async () => EMPTY_DISCOURSE_READING_STATE
  });
  return data;
}
