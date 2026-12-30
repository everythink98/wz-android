import { type ComponentProps, createContext, useCallback, useContext, useMemo } from 'react';
import { FlashList } from '@shopify/flash-list';
import type { TopicListItem } from '../model/topicListModel';
import { TopicBodyMediaCoordinatorProvider, useTopicBodyMediaScroll } from './TopicBodyMediaCoordinator';
import { useTopicBodyMediaViewport } from './useTopicBodyMediaViewport';

const TopicMediaViewability = createContext<Pick<
  ReturnType<typeof useTopicBodyMediaViewport>,
  'observeViewableItems' | 'hasVisibleMediaGroup'
> | null>(null);

export function TopicListMediaProvider({
  items,
  list,
  sessionIdentity,
  ...props
}: Omit<
  ComponentProps<typeof TopicBodyMediaCoordinatorProvider>,
  'visibleRowKeys' | 'viewportRowKeys' | 'photoPrefetch'
> &
  Parameters<typeof useTopicBodyMediaViewport>[0]) {
  const { observeViewableItems, hasVisibleMediaGroup, ...viewport } = useTopicBodyMediaViewport({
    items,
    list,
    sessionIdentity
  });
  const viewability = useMemo(
    () => ({ observeViewableItems, hasVisibleMediaGroup }),
    [observeViewableItems, hasVisibleMediaGroup]
  );
  return (
    <TopicMediaViewability.Provider value={viewability}>
      <TopicBodyMediaCoordinatorProvider {...props} {...viewport} playbackIdentity={sessionIdentity} />
    </TopicMediaViewability.Provider>
  );
}

export function TopicMediaFlashList({
  contentWidth,
  onScroll,
  ...props
}: ComponentProps<typeof FlashList<TopicListItem>> & { contentWidth: number }) {
  const viewability = useContext(TopicMediaViewability);
  const observe = viewability?.observeViewableItems;
  const observeScroll = useTopicBodyMediaScroll();
  const begin = useTopicBodyMediaScroll('begin');
  const end = useTopicBodyMediaScroll('end');
  const handleScroll = useCallback<NonNullable<typeof onScroll>>(
    (event) => {
      observeScroll();
      onScroll?.(event);
    },
    [observeScroll, onScroll]
  );
  // Start loading when the row enters the screen. Reading progress still requires the normal dwell time.
  const mediaCallbacks = useMemo(
    () => (observe ? [{ viewabilityConfig: { minimumViewTime: 0 }, onViewableItemsChanged: observe }] : undefined),
    [observe]
  );
  // Image heights scale with the text column. Give the next group three column widths to load.
  const drawDistance = viewability?.hasVisibleMediaGroup
    ? Math.max(props.drawDistance ?? 0, Math.round(3 * contentWidth))
    : props.drawDistance;
  return (
    <FlashList
      {...props}
      drawDistance={drawDistance}
      onScroll={handleScroll}
      onScrollBeginDrag={(event) => {
        begin();
        props.onScrollBeginDrag?.(event);
      }}
      onMomentumScrollBegin={(event) => {
        end();
        props.onMomentumScrollBegin?.(event);
      }}
      onMomentumScrollEnd={(event) => {
        end();
        props.onMomentumScrollEnd?.(event);
      }}
      onScrollEndDrag={(event) => {
        end();
        props.onScrollEndDrag?.(event);
      }}
      viewabilityConfigCallbackPairs={mediaCallbacks}
    />
  );
}
