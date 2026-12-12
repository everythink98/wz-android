import { useCallback } from 'react';
import { topicKey, userKey } from '@/domain/reader/readerData';
import type { LibraryRouteRuntimeValue } from './LibraryRouteRuntime';
import type { Topic, UserProfile } from '@/domain/forum/models';

export function useReaderDataActionsController({
  reader: { commit, data, dataRef },
  notify,
  isCurrentVisit
}: Pick<LibraryRouteRuntimeValue, 'reader' | 'notify'> & { isCurrentVisit: () => boolean }) {
  const removeFollowedUser = useCallback(
    (user: UserProfile) => {
      if (!isCurrentVisit()) return;
      commit({
        type: 'delete',
        collection: 'followedUsers',
        keys: [userKey(user)],
        at: new Date().toISOString()
      });
    },
    [commit, isCurrentVisit]
  );
  const removeLibraryTopic = useCallback(
    (topic: Topic, collection: 'favorites' | 'history') => {
      if (!isCurrentVisit()) return;
      commit({ type: 'delete', collection, keys: [topicKey(topic)], at: new Date().toISOString() });
    },
    [commit, isCurrentVisit]
  );
  const displayed = data.history;
  const count = data.counts.history;
  const clearHistory = useCallback(() => {
    if (!isCurrentVisit() || !count) return;
    const latest = dataRef.current;
    // The queue can rebuild an equivalent projection while persisting unrelated edits.
    if (
      latest.counts.history !== count ||
      (latest.history !== displayed && Object.keys(latest.history).some((key) => !Object.hasOwn(displayed, key)))
    ) {
      notify('历史记录已变化，请重新确认后再清空');
      return;
    }
    commit({ type: 'clear-history', at: new Date().toISOString() });
  }, [commit, count, dataRef, displayed, isCurrentVisit, notify]);
  return { clearHistory, removeFollowedUser, removeLibraryTopic };
}
