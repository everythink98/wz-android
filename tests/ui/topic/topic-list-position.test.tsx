import { act, renderHook } from '@testing-library/react-native';
import { expect, it, jest } from '@jest/globals';
import type { FlashListRef } from '@shopify/flash-list';
import { useTopicFloorPositioning } from '@/features/topic/useTopicListPosition';
import type { TopicListItem } from '@/features/topic/model/topicListModel';

it('checks a pending far reply without rereading every row and confirms its measured position after a prepend', async () => {
  let keyReads = 0;
  const items: TopicListItem[] = Array.from({ length: 1200 }, (_, index) => ({
    type: 'topicHeader',
    get key() {
      keyReads++;
      return `row-${index}`;
    }
  }));
  const positioned = jest.fn();
  const getLayout = jest.fn((_index: number) => ({ y: 1200, height: 20, isHeightMeasured: false }));
  const list = {
    current: {
      getLayout,
      getFirstItemOffset: () => 0,
      scrollToIndex: jest.fn()
    } as unknown as FlashListRef<TopicListItem>
  };
  const readyProps = { items, targetIndex: 1199 };
  const { result, rerender } = await renderHook(
    (props: { items: readonly TopicListItem[]; targetIndex: number }) =>
      useTopicFloorPositioning({
        ...props,
        active: true,
        topicKey: 'linuxdo:42',
        loadedDetailKey: 'linuxdo:42',
        commandKey: 'jump',
        targetIsOpeningPost: false,
        targetInLoadedReplies: true,
        targetReply: { floor: 1200, readingResume: true },
        canShowReplies: true,
        filtersActive: false,
        clearFilters: () => undefined,
        readingEntry: { anchor: undefined, positioned, windowReady: true, failed: jest.fn() },
        targetOffset: 0,
        viewport: { current: { topicKey: 'linuxdo:42', offset: 1190, height: 500 } },
        list,
        recordScroll: jest.fn()
      }),
    { initialProps: readyProps }
  );
  keyReads = 0;
  await act(() => {
    for (let index = 0; index < 60; index++) result.current.confirm();
  });
  expect(positioned).not.toHaveBeenCalled();
  expect(keyReads).toBe(60);

  const prepended: TopicListItem[] = [{ type: 'topicHeader', key: 'added' }, ...items];
  await rerender({ items: prepended, targetIndex: 1199 });
  getLayout.mockReturnValue({ y: 1200, height: 20, isHeightMeasured: true });
  await act(() => result.current.confirm());
  expect(getLayout).toHaveBeenLastCalledWith(1200);
  expect(positioned).toHaveBeenCalledTimes(1);
});
