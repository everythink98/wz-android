import { useLayoutEffect, useMemo, useState } from 'react';
import { QueryObserver, useQueryClient } from '@tanstack/react-query';
import { createTopicListItemStateStore } from '@/domain/forum/topicListItemState';
import type { ReaderView } from '@/domain/reader/readerRecordState';
import { discourseVisitedQueryOptions } from '@/platform/query/discourseReading';

/** Cards and aggregate filters share one membership snapshot for the current reading account. */
export function useTopicListItemStates(
  { favorites, history, settings: { listDensity } }: Pick<ReaderView, 'favorites' | 'history' | 'settings'>,
  scope: string | null | undefined
) {
  const client = useQueryClient();
  const observer = useMemo(
    () => new QueryObserver(client, discourseVisitedQueryOptions(scope || null)),
    [client, scope]
  );
  const [store] = useState(() =>
    createTopicListItemStateStore({
      favorites,
      history,
      settings: { listDensity },
      reading: observer.getCurrentResult().data
    })
  );
  // A response publishes its reading facts before delivering the new page.
  // Do not wait for a parent render to pass those facts on to the list.
  useLayoutEffect(
    () => observer.subscribe(({ data }) => store.setIndex({ ...store.getSnapshot(), reading: data })),
    [observer, store]
  );
  useLayoutEffect(() => {
    store.setIndex({ favorites, history, settings: { listDensity }, reading: observer.getCurrentResult().data });
  }, [favorites, history, listDensity, observer, store]);
  return store;
}
