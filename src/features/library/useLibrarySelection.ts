import { useEffect, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { LibraryTab } from '@/domain/forum/feed';
import { sourceLabel } from '@/domain/forum/presentation';
import { sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { queryReaderPage } from '@/platform/storage/readerDataStore';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';
import { allLibraryFilters } from './model/libraryFilters';

type Selection = typeof allLibraryFilters & { tab: LibraryTab };
type PageRequest = Omit<ReaderPageRequest, 'after'>;
export function libraryPageOptions(request: PageRequest) {
  return {
    queryKey: readerLibraryQueryKeys.page(request),
    initialPageParam: undefined as ReaderPageRequest['after'],
    queryFn: ({ pageParam }: { pageParam: ReaderPageRequest['after'] }) =>
      queryReaderPage({ ...request, after: pageParam }),
    getNextPageParam: (last: Awaited<ReturnType<typeof queryReaderPage>>) => last.next,
    refetchOnMount: true,
    staleTime: Infinity,
    retry: false
  };
}

type View = { selection: Selection; pending?: { scope: string; target: Selection } };

export function useLibrarySelection(
  initial: LibraryTab,
  sources: readonly Source[],
  active: boolean,
  identity: string | null | undefined,
  notify: (message: string) => void
) {
  const [view, setView] = useState<View>(() => ({ selection: { tab: initial, ...allLibraryFilters } }));
  const { selection, pending } = view;
  const ordered = sourcesInCatalogOrder(sources);
  const scope = JSON.stringify([ordered, identity]);
  const switching = !!pending && active && pending.scope === scope;
  const { tab, source, category, legacyCategoryKey } = switching ? pending.target : selection;
  const read = useInfiniteQuery({
    ...libraryPageOptions({
      collection: tab === 'users' ? 'followedUsers' : tab,
      sources: ordered,
      source,
      category,
      legacyCategoryKey
    }),
    enabled: switching
  });

  const cancelSwitch = useLatestCallback(() =>
    setView((current) => (current.pending ? { selection: current.selection } : current))
  );
  useEffect(() => subscribeBackground(cancelSwitch), [cancelSwitch]);
  if (pending && !switching) setView({ selection });
  useEffect(() => {
    if (!switching || read.isFetching) return;
    if (read.isError) notify(sourceLabel(source) + ' 本机资料读取失败，请重试。');
    else if (!read.isSuccess) return;
    setView((current) =>
      current.pending === pending ? { selection: read.isError ? selection : pending.target } : current
    );
  }, [pending, selection, switching, read.isFetching, read.isSuccess, read.isError, source, notify]);

  const request = useLatestCallback((target: Selection) => {
    if (!active) return;
    if (target === selection) return cancelSwitch();
    setView({ selection, pending: { scope, target } });
  });
  const changeTab = useLatestCallback((tab: LibraryTab) =>
    request(tab === selection.tab ? selection : { tab, ...allLibraryFilters })
  );
  const changeSource = useLatestCallback((source: Selection['source']) =>
    request(source === selection.source ? selection : { tab: selection.tab, ...allLibraryFilters, source })
  );
  const changeCategory = useLatestCallback((category: string, legacyCategoryKey?: string) =>
    request(category === selection.category ? selection : { ...selection, category, legacyCategoryKey })
  );
  const resetFilters = (filters: typeof allLibraryFilters) =>
    setView({ selection: { tab: selection.tab, ...filters } });
  return { selection, switching, cancelSwitch, resetFilters, changeTab, changeSource, changeCategory };
}
