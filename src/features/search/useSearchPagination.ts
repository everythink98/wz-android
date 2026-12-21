import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { FlashListRef, ViewToken } from '@shopify/flash-list';
import type { Source } from '@/domain/forum/models';
import type { SearchGroup } from '@/platform/query/searchPages';
import type { SearchListItem } from './listItems';

type SearchPageAttempt = {
  phase: 'awaiting' | 'settled';
  permission: 'unarmed' | 'armed';
  source: Source;
  page: number;
  previousItemCount: number;
};

type SearchPageAuthority = { phase: 'empty'; permission: 'unarmed' | 'armed' } | SearchPageAttempt;

type SearchPageFeedback = Pick<SearchPageAttempt, 'source' | 'page' | 'previousItemCount'>;

type PaginationView = { scope: string; visit: number; feedback: SearchPageFeedback | null };

export function useSearchPagination({
  query,
  readScope,
  groups,
  busy,
  listRef,
  onLoadMore
}: {
  query: string;
  readScope: string;
  groups: SearchGroup[];
  busy: boolean;
  listRef: RefObject<FlashListRef<SearchListItem> | null>;
  onLoadMore: (source: Source, page: number) => void | Promise<unknown>;
}) {
  const [view, setView] = useState<PaginationView>({ scope: readScope, visit: 0, feedback: null });
  if (view.scope !== readScope) setView({ scope: readScope, visit: view.visit + 1, feedback: null });
  const { visit, feedback: completedPagination } = view;
  const pageAuthority = useRef<SearchPageAuthority>({ phase: 'empty', permission: 'unarmed' });
  const paginationStateRef = useCommittedRef({ visit, busy, groups, onLoadMore });
  const resetPaginationFeedback = useCallback(() => {
    pageAuthority.current = { phase: 'empty', permission: 'unarmed' };
    setView((current) => (current.feedback ? { ...current, feedback: null } : current));
  }, []);
  useLayoutEffect(() => {
    pageAuthority.current = { phase: 'empty', permission: 'unarmed' };
  }, [visit]);
  useLayoutEffect(() => {
    const pendingAutoLoad = pageAuthority.current;
    if (pendingAutoLoad.phase !== 'empty') {
      const pendingGroup = groups.find((group) => group.source === pendingAutoLoad.source);
      const paginationCompleted = Boolean(
        pendingGroup &&
        !pendingGroup.error &&
        !pendingGroup.loadingMore &&
        (!pendingGroup.hasMore || pendingGroup.nextPage !== pendingAutoLoad.page)
      );
      if (paginationCompleted) {
        const feedback: SearchPageFeedback = {
          source: pendingAutoLoad.source,
          page: pendingAutoLoad.page,
          previousItemCount: pendingAutoLoad.previousItemCount
        };
        setView((current) => (current.visit === visit ? { ...current, feedback } : current));
      }
      if (!pendingGroup || pendingGroup.error || paginationCompleted) {
        pageAuthority.current = { phase: 'empty', permission: pageAuthority.current.permission };
      }
    }
  }, [groups, visit]);
  const handleSearchScrollBeginDrag = useCallback(() => {
    const state = paginationStateRef.current;
    if (state.visit !== visit) return;
    pageAuthority.current.permission = 'unarmed';
    if (state.busy || pageAuthority.current.phase === 'awaiting') {
      return;
    }
    pageAuthority.current.permission = 'armed';
    listRef.current?.recordInteraction();
    listRef.current?.recomputeViewableItems();
  }, [listRef, paginationStateRef, visit]);
  const handleSearchViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<SearchListItem>[] }) => {
      const state = paginationStateRef.current;
      if (state.visit !== visit || pageAuthority.current.permission !== 'armed') {
        return;
      }
      if (state.busy || pageAuthority.current.phase === 'awaiting') {
        pageAuthority.current.permission = 'unarmed';
        return;
      }
      let firstIndex = Infinity;
      let firstPage: SearchPageAttempt | undefined;
      for (const token of viewableItems) {
        if (!token.isViewable || token.item.type !== 'groupLoadMore') {
          continue;
        }
        const index = token.index ?? Number.MAX_SAFE_INTEGER;
        if (index >= firstIndex) continue;
        const { group, page } = token.item;
        const currentGroup = state.groups.find((candidate) => candidate.source === group.source);
        if (
          !currentGroup ||
          currentGroup.error ||
          currentGroup.loading ||
          currentGroup.loadingMore ||
          !currentGroup.hasMore ||
          currentGroup.nextPage !== page
        ) {
          continue;
        }
        firstIndex = index;
        firstPage = {
          source: group.source,
          page,
          previousItemCount: currentGroup.items.length,
          phase: 'awaiting',
          permission: 'unarmed'
        };
      }
      if (!firstPage) return;
      const pendingAutoLoad = firstPage;
      pageAuthority.current = pendingAutoLoad;
      const settle = () => {
        // Keep page feedback until Query commits; only settle this request's lock.
        if (pageAuthority.current === pendingAutoLoad) pendingAutoLoad.phase = 'settled';
      };
      void Promise.resolve(state.onLoadMore(pendingAutoLoad.source, pendingAutoLoad.page)).then(settle, settle);
    },
    [paginationStateRef, visit]
  );
  useLayoutEffect(() => {
    pageAuthority.current.permission = 'unarmed';
  }, [query]);
  return {
    completedPagination,
    resetPaginationFeedback,
    handleSearchScrollBeginDrag,
    handleSearchViewableItemsChanged
  };
}
