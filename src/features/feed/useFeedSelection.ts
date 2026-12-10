import { useCallback, useState, type SetStateAction } from 'react';
import type { ReadingFilter } from '@/domain/forum/feed';
import { defaultFeedFilterFor, defaultFeedFilters, shouldUseFeedFilter } from '@/domain/forum/feedOptions';
import type { FeedFilterState, FeedSource, NodeSeekFeedFilter, SourceFeedFilter } from '@/domain/forum/models';
import { isFeedFilterSource } from '@/domain/forum/sourceCatalog';

type FeedSelection = {
  layout: string;
  visit: number;
  feedSource: FeedSource;
  readingFilter: ReadingFilter;
  categoryFilter: string;
  feedFilters: FeedFilterState;
  nodeSeekCategoryFilter?: NodeSeekFeedFilter;
};

function initialSelection(layout: string, visit: number): FeedSelection {
  return {
    layout,
    visit,
    feedSource: 'all',
    readingFilter: 'all',
    categoryFilter: '',
    feedFilters: defaultFeedFilters
  };
}

function selectedFilter({ feedSource, categoryFilter, feedFilters, nodeSeekCategoryFilter }: FeedSelection) {
  if (!shouldUseFeedFilter(feedSource, categoryFilter)) return undefined;
  if (feedSource === 'nodeseek' && categoryFilter) {
    return nodeSeekCategoryFilter ?? defaultFeedFilterFor('nodeseek', categoryFilter);
  }
  return feedSource !== 'all' && isFeedFilterSource(feedSource) ? feedFilters[feedSource] : undefined;
}

export function useFeedSelection(layout: string) {
  const [selection, setSelection] = useState(() => initialSelection(layout, 0));
  const { visit, categoryFilter: selectedCategory } = selection;
  if (selection.layout !== layout) setSelection(initialSelection(layout, visit + 1));
  const selectSource = useCallback((feedSource: FeedSource) => {
    setSelection((current) =>
      current.feedSource === feedSource
        ? current
        : { ...current, visit: current.visit + 1, feedSource, categoryFilter: '', nodeSeekCategoryFilter: undefined }
    );
  }, []);
  const selectCategory = useCallback(
    (categoryFilter: string) => {
      setSelection((current) =>
        current.visit !== visit || current.categoryFilter === categoryFilter
          ? current
          : { ...current, categoryFilter, nodeSeekCategoryFilter: undefined }
      );
    },
    [visit]
  );
  const setFeedFilter = useCallback(
    (filter: SourceFeedFilter) => {
      setSelection((current) => {
        if (current.visit !== visit || current.categoryFilter !== selectedCategory) return current;
        const { feedSource, categoryFilter, feedFilters } = current;
        if (feedSource === 'nodeseek' && categoryFilter)
          return { ...current, nodeSeekCategoryFilter: filter as NodeSeekFeedFilter };
        if (feedSource === 'all' || !isFeedFilterSource(feedSource) || feedFilters[feedSource] === filter)
          return current;
        return { ...current, feedFilters: { ...feedFilters, [feedSource]: filter } };
      });
    },
    [selectedCategory, visit]
  );
  const setReadingFilter = useCallback((next: SetStateAction<ReadingFilter>) => {
    setSelection((current) => {
      const readingFilter = typeof next === 'function' ? next(current.readingFilter) : next;
      return current.readingFilter === readingFilter ? current : { ...current, readingFilter };
    });
  }, []);
  return {
    ...selection,
    feedFilter: selectedFilter(selection),
    selectSource,
    selectCategory,
    setFeedFilter,
    setReadingFilter
  };
}
