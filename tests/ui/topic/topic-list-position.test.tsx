import { act, renderHook } from '@testing-library/react-native';
import { expect, it, jest } from '@jest/globals';
import { useLayoutEffect } from 'react';
import type { FlashListRef } from '@shopify/flash-list';
import { useTopicViewportPosition } from '@/features/topic/useTopicViewportPosition';
import type { TopicListItem } from '@/features/topic/model/topicListModel';
import { createTestReply } from '../../helpers/topicFixtures';

it.each(['command', 'topic', 'session'] as const)(
  'never commits the previous tint for a replacement %s with the same reply key',
  async (replacement) => {
    const location = { kind: 'reply', target: { floor: 10 } } as const;
    const command = { kind: 'manual', location } as const;
    const items: TopicListItem[] = [
      { type: 'reply', key: 'row-10', reply: createTestReply(10, 'author', '<p>body</p>'), replyFloor: 10 }
    ];
    const getLayout = jest.fn(() => ({ y: 0, height: 100, isHeightMeasured: true }));
    const list = {
      current: {
        getLayout,
        getFirstItemOffset: () => 0,
        scrollToIndex: jest.fn()
      } as unknown as FlashListRef<TopicListItem>
    };
    const committed: (string | undefined)[] = [];
    const initial = { topicKey: 'linuxdo:42', mediaSessionIdentity: 'linuxdo:reader' };
    type Props = typeof initial & { command?: typeof command };
    const { result, rerender } = await renderHook(
      (props: Props) => {
        const position = useTopicViewportPosition({
          readingLayout: 'default-',
          items,
          list,
          active: true,
          topicKey: props.topicKey,
          loadedDetailKey: props.topicKey,
          mediaSessionIdentity: props.mediaSessionIdentity,
          orderReady: true,
          canShowReplies: true,
          filtersActive: false,
          clearFilters: () => undefined,
          readingEntry: {
            command: props.command,
            location: props.command?.location,
            anchor: undefined,
            targetReplyKey: 'row-10',
            onViewportConfirmed: jest.fn(),
            ready: true,
            canResolveTarget: true,
            failed: jest.fn()
          },
          viewport: { current: { topicKey: props.topicKey, offset: 0, height: 500 } },
          recordScroll: jest.fn()
        });
        useLayoutEffect(() => {
          committed.push(position.highlightedKey);
        });
        return position;
      },
      { initialProps: { ...initial, command } as Props }
    );
    expect(result.current.highlightedKey).toBe('row-10');
    committed.length = 0;
    getLayout.mockReturnValue({ y: 0, height: 100, isHeightMeasured: false });
    const next = {
      topicKey: replacement === 'topic' ? 'linuxdo:43' : initial.topicKey,
      mediaSessionIdentity: replacement === 'session' ? 'linuxdo:other' : initial.mediaSessionIdentity
    };
    await rerender({ ...next, command: replacement === 'command' ? { ...command } : undefined });
    await rerender(next);
    expect(committed).not.toContain('row-10');
    expect(result.current.highlightedKey).toBeUndefined();
  }
);

it('does not restore a saved fragment over a readable successor after its reply is hidden', async () => {
  const items: TopicListItem[] = [10, 11].map((floor) => ({
    type: 'reply',
    key: 'row-' + floor,
    reply: { ...createTestReply(floor, 'author', '<p>body</p>'), hidden: floor === 10 },
    replyFloor: floor
  }));
  const location = { kind: 'reply', target: { floor: 10, readingResume: true } } as const;
  const command = { kind: 'entry', location } as const;
  const { result } = await renderHook(() =>
    useTopicViewportPosition({
      readingLayout: 'default-',
      items,
      active: true,
      topicKey: 'linuxdo:42',
      loadedDetailKey: 'linuxdo:42',
      orderReady: true,
      canShowReplies: true,
      filtersActive: false,
      clearFilters: () => undefined,
      readingEntry: {
        command,
        location,
        targetReplyKey: 'row-11',
        anchor: { floor: 10, rowKey: 'row-10', offset: 60 },
        onViewportConfirmed: jest.fn(),
        ready: true,
        canResolveTarget: true,
        failed: jest.fn()
      },
      mediaSessionIdentity: 'linuxdo:reader',
      viewport: { current: { topicKey: 'linuxdo:42', offset: 0, height: 500 } },
      list: { current: null },
      recordScroll: jest.fn()
    })
  );
  expect(result.current.directStart).toMatchObject({ index: 1, offset: 0 });
});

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
    let measuredIndex: number | undefined;
    const getLayout = (index: number) => ({ y: 1200, height: 20, isHeightMeasured: index === measuredIndex });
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
          readingLayout: 'default-',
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
    const frames = 60;
    await act(() => {
      for (let index = 0; index < frames; index++) result.current.confirm();
    });
    expect(onViewportConfirmed).not.toHaveBeenCalled();
    expect(keyReads).toBeLessThanOrEqual(frames);
    expect(list.current.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(list.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1199, viewOffset: 0 }));

    const prepended: TopicListItem[] = [{ type: 'topicHeader', key: 'added' }, ...items];
    await rerender({ items: prepended });
    expect(result.current.directStart).toBeNull();
    measuredIndex = 1200;
    await act(() => {
      result.current.confirm();
      result.current.confirm();
    });
    expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
    expect(result.current.highlightedKey).toBeUndefined();
  }
);
