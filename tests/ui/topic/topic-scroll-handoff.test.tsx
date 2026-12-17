import { expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useRef } from 'react';
import { Text } from 'react-native';
import { useTopicReplyEdgeLoad } from '@/features/topic/useTopicReplyEdgeLoad';

jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => ({
  ...jest.requireActual<typeof import('@shopify/flash-list/dist/recyclerview/utils/measureLayout')>(
    '@shopify/flash-list/dist/recyclerview/utils/measureLayout'
  ),
  measureParentSize: () => ({ width: 360, height: 600 }),
  measureFirstChildLayout: () => ({ x: 0, y: 0, width: 360, height: 0 }),
  measureItemLayout: () => ({ x: 0, y: 0, width: 360, height: 100 })
}));

const rows = Array.from({ length: 16 }, (_, index) => String(index));

function scrollSample(y: number, timestamp: number, velocity = 0) {
  return {
    nativeEvent: {
      contentOffset: { x: 0, y },
      contentSize: { width: 360, height: 1600 },
      layoutMeasurement: { width: 360, height: 600 },
      velocity: { x: 0, y: velocity },
      timestamp
    },
    timeStamp: timestamp
  };
}

it.each(['drag', 'momentum'] as const)('keeps paginating after a retired %s ends during the next one', async (kind) => {
  const loadMoreReplies = jest.fn(async (): Promise<'completed'> => 'completed');
  function TopicReplies() {
    const list = useRef<FlashListRef<string>>(null);
    const edge = useTopicReplyEdgeLoad({
      active: true,
      startIndex: -1,
      endIndex: rows.length - 1,
      list,
      read: {
        replyPreviousCursor: undefined,
        replyNextPage: 2,
        replyNextOffset: null,
        loadMoreReplies,
        loadPreviousReplies: async () => 'completed',
        loadingMoreReplies: false,
        loadingPreviousReplies: false,
        replyHasPrevious: false,
        replyHasMore: true,
        replyStartError: null,
        replyEndError: null
      }
    });
    return (
      <FlashList
        ref={list}
        testID="topic-replies"
        data={rows}
        keyExtractor={(row) => row}
        renderItem={({ item }) => <Text>{item}</Text>}
        onScrollBeginDrag={(event) => edge.begin(event.nativeEvent)}
        onScrollEndDrag={(event) => edge.dragEnd(event.nativeEvent)}
        onMomentumScrollBegin={edge.momentumBegin}
        onMomentumScrollEnd={edge.momentumEnd}
        onScroll={(event) => edge.advance(event.nativeEvent)}
      />
    );
  }
  const view = await render(<TopicReplies />);
  const scroll = view.getByTestId('topic-replies');
  await fireEvent(scroll, 'scrollBeginDrag', scrollSample(250, 100));
  if (kind === 'momentum') {
    await fireEvent(scroll, 'scrollEndDrag', scrollSample(270, 110, 1));
    await fireEvent(scroll, 'momentumScrollBegin', scrollSample(300, 120));
  }
  await fireEvent(scroll, 'scrollBeginDrag', scrollSample(600, 200));
  if (kind === 'momentum') {
    await fireEvent(scroll, 'scrollEndDrag', scrollSample(610, 202, 1));
    await fireEvent(scroll, 'momentumScrollBegin', scrollSample(615, 205));
    await fireEvent(scroll, 'momentumScrollEnd', scrollSample(330, 160));
  } else {
    await fireEvent(scroll, 'scrollEndDrag', scrollSample(300, 150));
  }

  expect(loadMoreReplies).not.toHaveBeenCalled();
  await fireEvent.scroll(scroll, scrollSample(880, 210));
  expect(loadMoreReplies).toHaveBeenCalledTimes(1);
});

it('publishes a current programmatic momentum end after the final offset has arrived', async () => {
  const onMomentumScrollEnd = jest.fn();
  const view = await render(
    <FlashList
      testID="topic-replies"
      data={rows}
      renderItem={({ item }) => <Text>{item}</Text>}
      onMomentumScrollEnd={onMomentumScrollEnd}
    />
  );
  const scroll = view.getByTestId('topic-replies');
  await fireEvent.scroll(scroll, scrollSample(880, 100));
  await fireEvent(scroll, 'momentumScrollEnd', scrollSample(880, 101));
  expect(onMomentumScrollEnd).toHaveBeenCalledTimes(1);
});
