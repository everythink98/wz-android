import { useMemo } from 'react';
import { topicKey } from '@/domain/forum/entityKeys';
import type { FollowedUserRow } from '@/domain/reader/readerData';
import type { Topic } from '@/domain/forum/models';
import { historyChangedMessage, matchesConfirmedHistory } from '@/domain/reader/readerRecordState';
import type { LibraryRouteRuntimeValue } from './LibraryRouteRuntime';

export function useReaderDataActionsController({
  reader: {
    commit,
    data: { history },
    dataRef
  },
  notify,
  isCurrentVisit
}: Pick<LibraryRouteRuntimeValue, 'reader' | 'notify'> & { isCurrentVisit: () => boolean }) {
  return useMemo(() => {
    return {
      removeLibraryTopic(topic: Topic, collection: 'favorites' | 'history') {
        if (isCurrentVisit())
          commit({ type: 'delete', collection, keys: [topicKey(topic)], at: new Date().toISOString() });
      },
      removeFollowedUser(record: FollowedUserRow) {
        if (isCurrentVisit()) commit({ type: 'unfollow', record, at: new Date().toISOString() });
      },
      clearHistory() {
        if (!isCurrentVisit()) return;
        if (!matchesConfirmedHistory(history, dataRef.current.history)) return notify(historyChangedMessage);
        commit({ type: 'clear-history', confirmedHistory: history, at: new Date().toISOString() });
      }
    };
  }, [history, commit, dataRef, isCurrentVisit, notify]);
}
