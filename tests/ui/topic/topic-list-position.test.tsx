import { act, renderHook } from '@testing-library/react-native';
import { expect, it, jest } from '@jest/globals';
import type { FlashListRef } from '@shopify/flash-list';
import { useTopicViewportPosition } from '@/features/topic/useTopicViewportPosition';
import type { TopicListItem } from '@/features/topic/model/topicListModel';
import { createTestReply } from '../../helpers/topicFixtures';

it.each(['entry', 'order'] as const)(
  'confirms a far %s target only after measurement and tracks it across prepends',
  async (kind) => {
    let keyReads = 0;
    const items: TopicListItem[] = Array.from({ length: 1200 }, (_, index) => ({
      type: 'topicHeader',
      get key() {
        keyReads++;
        return `row-${index}`;
      }
    }));
    items[1199] = {
      type: 'reply',
      get key() {
        keyReads++;
        return 'row-1199';
      },
      reply: createTestReply(1200, 'author', '<p>target</p>'),
      replyFloor: 1200
    };
    const onViewportConfirmed = jest.fn();
    const getLayout = jest.fn((_index: number) => ({ y: 1200, height: 20, isHeightMeasured: false }));
    const list = {
      current: {
        getLayout,
        getFirstItemOffset: () => 0,
        scrollToIndex: jest.fn()
      } as unknown as FlashListRef<TopicListItem>
    };
    const location = { kind: 'reply', target: { floor: 1200, readingResume: true } } as const;
    const command = kind === 'entry' ? { kind, location } : { kind, filters: '' };
    const { result, rerender } = await renderHook(
      (props: { items: readonly TopicListItem[] }) =>
        useTopicViewportPosition({
          ...props,
          active: true,
          topicKey: 'linuxdo:42',
          loadedDetailKey: 'linuxdo:42',
          orderReady: true,
          canShowReplies: true,
          filtersActive: false,
          clearFilters: () => undefined,
          readingEntry: {
            command,
            location: command.location,
            targetReplyKey: kind === 'entry' ? 'row-1199' : undefined,
            anchor: kind === 'entry' ? { floor: 1200, rowKey: 'row-1199', revision: 'old', offset: 60 } : undefined,
            onViewportConfirmed,
            ready: true,
            canResolveTarget: true,
            failed: jest.fn()
          },
          mediaSessionIdentity: 'linuxdo:reader',
          viewport: { current: { topicKey: 'linuxdo:42', offset: 1190, height: 500 } },
          list,
          recordScroll: jest.fn()
        }),
      { initialProps: { items } }
    );
    expect(result.current.directStart).toMatchObject({ index: 1199, offset: 0 });
    keyReads = 0;
    await act(() => {
      for (let index = 0; index < 60; index++) result.current.confirm();
    });
    expect(onViewportConfirmed).not.toHaveBeenCalled();
    expect(keyReads).toBe(60);
    expect(list.current.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(list.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1199, viewOffset: 0 }));

    const prepended: TopicListItem[] = [{ type: 'topicHeader', key: 'added' }, ...items];
    await rerender({ items: prepended });
    expect(result.current.directStart).toBeNull();
    getLayout.mockReturnValue({ y: 1200, height: 20, isHeightMeasured: true });
    await act(() => {
      result.current.confirm();
      result.current.confirm();
    });
    expect(getLayout).toHaveBeenLastCalledWith(1200);
    expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
    expect(result.current.highlightedKey).toBeUndefined();
  }
);
