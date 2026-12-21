import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { LibraryTab } from '@/domain/forum/feed';
import { sourceLabel } from '@/domain/forum/presentation';
import { sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { queryReaderPage } from '@/platform/storage/readerDataStore';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { allLibraryFilters } from './model/libraryFilters';

type Selection = typeof allLibraryFilters & { tab: LibraryTab };
type PageRequest = Omit<ReaderPageRequest, 'after'>;
type Switch = { target: Selection; scope: string; label: string };
type LibraryView = { visible: Selection; pending?: Switch };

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

function requestFor(target: Selection, sources: readonly Source[]): PageRequest {
  return {
    collection: target.tab === 'users' ? 'followedUsers' : target.tab,
    sources,
    source: target.source,
    category: target.category
  };
}

export function useLibrarySelection(
  initial: LibraryTab,
  sources: readonly Source[],
  active: boolean,
  identity: string | null | undefined,
  notify: (message: string) => void
) {
  const client = useQueryClient();
  const scope = active ? JSON.stringify([sourcesInCatalogOrder(sources), identity]) : null;
  const [{ visible, pending }, setView] = useState<LibraryView>(() => ({
    visible: { tab: initial, ...allLibraryFilters }
  }));
  const current = pending?.scope === scope ? pending : undefined;
  if (pending && !current) setView({ visible });

  const cancelSwitch = useLatestCallback(() => {
    // The previous tap may still be queued in this same render batch.
    setView((view) => (!view.pending && view.visible === visible ? view : { visible }));
  });

  // Only the visible query drives the list. A switch reads the target into the same cache first.
  const select = useLatestCallback((target: Selection, label: string) => {
    if (!scope) return;
    if (target.tab === visible.tab && target.source === visible.source && target.category === visible.category) {
      cancelSwitch();
      return;
    }
    const request = requestFor(target, sources);
    const cached = client.getQueryState(readerLibraryQueryKeys.page(request));
    if (cached?.data !== undefined && !cached.isInvalidated) {
      setView({ visible: target });
      return;
    }
    setView({ visible, pending: { target, label, scope } });
  });

  // Keep the target observed until the visible list takes over, even with immediate cache collection.
  const targetPage = useInfiniteQuery({
    ...libraryPageOptions(requestFor(current?.target ?? visible, sources)),
    enabled: !!current,
    subscribed: !!current
  });
  const { isFetching, isSuccess, isError } = targetPage;
  useEffect(() => {
    if (!current || isFetching || (!isSuccess && !isError)) return;
    setView((view) => (view.pending === current ? { visible: isSuccess ? current.target : view.visible } : view));
    if (isError) notify(`读取${current.label}失败，请再次点选重试`);
  }, [current, isError, isFetching, isSuccess, notify]);

  const changeTab = useLatestCallback((tab: LibraryTab) =>
    select(
      tab === visible.tab ? visible : { tab, ...allLibraryFilters },
      tab === 'users' ? '关注用户' : tab === 'history' ? '历史' : '收藏帖子'
    )
  );
  const changeSource = useLatestCallback((source: Selection['source']) =>
    select(
      source === visible.source ? visible : { ...visible, source, category: 'all' },
      source === 'all' ? '全部来源' : sourceLabel(source)
    )
  );
  const changeCategory = useLatestCallback((category: string) => select({ ...visible, category }, '所选分类'));
  const resetFilters = (filters: typeof allLibraryFilters) => setView({ visible: { tab: visible.tab, ...filters } });
  return {
    selection: visible,
    switching: !!current,
    cancelSwitch,
    resetFilters,
    changeTab,
    changeSource,
    changeCategory
  };
}
