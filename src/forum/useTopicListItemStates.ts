import { useLayoutEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EMPTY_DISCOURSE_READING_STATE } from '@/domain/forum/discourseReading';
import { createTopicListItemStateIndex, createTopicListItemStateStore } from '@/domain/forum/topicListItemState';
import type { ReaderView } from '@/domain/reader/readerRecordState';
import { discourseVisitedQueryOptions } from '@/platform/query/discourseReading';

/** Cards and aggregate filters share one membership snapshot for the current reading account. */
export function useTopicListItemStates(
  { favorites, history, settings: { listDensity } }: Pick<ReaderView, 'favorites' | 'history' | 'settings'>,
  scope: string | null | undefined
) {
  const options = useMemo(() => discourseVisitedQueryOptions(scope || null), [scope]);
  const { data: reading = EMPTY_DISCOURSE_READING_STATE } = useQuery(options);
  const index = useMemo(
    () => createTopicListItemStateIndex({ favorites, history, settings: { listDensity }, reading }),
    [favorites, history, listDensity, reading]
  );
  const [store] = useState(() => createTopicListItemStateStore(index));
  useLayoutEffect(() => store.setIndex(index), [index, store]);
  return store;
}
