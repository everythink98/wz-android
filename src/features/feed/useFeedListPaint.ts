import { useCallback, useState, type RefObject } from 'react';
import type { FlashListRef } from '@shopify/flash-list';
import type { FeedSource, Topic } from '@/domain/forum/models';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type ListPaint = {
  source: FeedSource;
  visit: number;
  batch: number;
  waiting: boolean;
  phase: 'unmounted' | 'mounting' | 'awaiting-row' | 'painted';
};

function startVisit(source: FeedSource, waiting: boolean, visit: number): ListPaint {
  return { source, visit, batch: 0, waiting, phase: waiting ? 'unmounted' : 'mounting' };
}

export function useFeedListPaint(
  source: FeedSource,
  waiting: boolean,
  rowCount: number,
  listRef: RefObject<FlashListRef<Topic> | null>,
  onInitialLoad: () => void
) {
  const [paint, setPaint] = useState(() => startVisit(source, waiting, 0));
  if (source !== paint.source) {
    setPaint(startVisit(source, waiting, paint.visit + 1));
  } else if (waiting !== paint.waiting) {
    // A retained FlashList may never fire onLoad again. Its first measured row can reveal each new batch.
    const phase = paint.phase === 'unmounted' || paint.phase === 'mounting' ? 'mounting' : 'awaiting-row';
    setPaint({ ...paint, waiting, phase, batch: paint.batch + 1 });
  }

  const { visit, batch } = paint;
  const currentVisit = useCommittedRef(visit);
  const onFeedListLoad = useCallback(() => {
    if (currentVisit.current !== visit) return;
    setPaint((current) => {
      if (current.visit !== visit || current.phase === 'painted') return current;
      const phase = current.batch === batch ? 'painted' : 'awaiting-row';
      return current.phase === phase ? current : { ...current, phase };
    });
    onInitialLoad();
  }, [batch, currentVisit, onInitialLoad, visit]);
  const onFeedRowsLayout = useCallback(() => {
    if (!listRef.current?.getLayout(0)?.isHeightMeasured) return;
    setPaint((current) =>
      current.visit === visit && current.batch === batch && current.phase === 'awaiting-row'
        ? { ...current, phase: 'painted' }
        : current
    );
  }, [batch, listRef, visit]);
  return {
    showList: paint.phase !== 'unmounted',
    showLoadingCover: waiting || (rowCount > 0 && paint.phase !== 'painted'),
    onFeedListLoad,
    onFeedRowsLayout
  };
}
