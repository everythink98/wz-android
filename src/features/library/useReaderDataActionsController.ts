import { useCallback } from 'react';
import { topicKey, userKey } from '@/domain/reader/readerData';
import { historyChangedMessage, matchesConfirmedHistory } from '@/domain/reader/readerRecordState';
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
    if (
      latest.counts.history !== count ||
      (displayed !== latest.history && !matchesConfirmedHistory(displayed, Object.keys(latest.history)))
    ) {
      notify(historyChangedMessage);
      return;
    }
    commit({ type: 'clear-history', confirmedHistory: displayed, at: new Date().toISOString() });
  }, [commit, count, dataRef, displayed, isCurrentVisit, notify]);
  return { clearHistory, removeFollowedUser, removeLibraryTopic };
}
