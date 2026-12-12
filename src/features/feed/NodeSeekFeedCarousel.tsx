import { useCallback, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useReducedMotion, useSharedValue } from 'react-native-reanimated';
import { Carousel, type CarouselPanGesture } from 'react-native-reanimated-carousel';
import type { Topic } from '@/domain/forum/models';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { ReaderTheme } from '@/ui/theme/tokens';
import { TopicListCard, TopicListSeparator, useTopicCarouselCardLayout } from '@/ui/topic/TopicCard';

const DOTS_HEIGHT = 15;
const DRAG_SLOP = 6;
const SLIDE_ANIMATION = { type: 'timing', duration: 250 } as const;

export function NodeSeekFeedCarousel({
  active,
  onOpenTopic,
  topics,
  topicStateIndex,
  width
}: {
  active: boolean;
  onOpenTopic: (topic: Topic) => void;
  topics: Topic[];
  topicStateIndex: TopicListItemStateSource;
  width: number;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  const cardLayout = useTopicCarouselCardLayout();
  const reduceMotion = useReducedMotion();
  const [index, setIndex] = useState(0);
  const multiple = topics.length > 1;
  const origin = useSharedValue<{ x: number; y: number } | null>(null);
  const direction = useMemo(
    () =>
      Gesture.Manual()
        .onTouchesDown(({ allTouches }) => {
          const touch = allTouches[0];
          origin.set(allTouches.length === 1 && touch ? { x: touch.absoluteX, y: touch.absoluteY } : null);
        })
        .onTouchesMove(({ allTouches }, state) => {
          const start = origin.get();
          const touch = allTouches[0];
          if (!start || !touch) return;
          const dx = Math.abs(touch.absoluteX - start.x);
          const dy = Math.abs(touch.absoluteY - start.y);
          if (Math.max(dx, dy) < DRAG_SLOP) return;
          origin.set(null);
          // Release the carousel only for a horizontal drag. The native list can claim a vertical drag.
          if (dx > dy) state.fail();
        })
        .onTouchesUp((_, state) => state.fail())
        .onTouchesCancelled((_, state) => state.fail()),
    [origin]
  );
  const configureCarouselPan = useCallback(
    (pan: CarouselPanGesture) => {
      pan.activeOffsetX([-DRAG_SLOP, DRAG_SLOP]).maxPointers(1).requireExternalGestureToFail(direction);
    },
    [direction]
  );

  const renderCard = (topic: Topic) => (
    <TopicListCard
      carouselLayout={cardLayout}
      topic={topic}
      topicStateIndex={topicStateIndex}
      onOpenTopic={onOpenTopic}
      showSource={false}
      showPinned
    />
  );

  return (
    <View testID="feed-topic-carousel-section">
      {multiple ? (
        <GestureDetector gesture={direction}>
          <View collapsable={false}>
            <Carousel
              data={topics}
              keyExtractor={(topic) => topic.id}
              itemSize={width}
              style={{ width, height: cardLayout.card.height + DOTS_HEIGHT }}
              loop
              autoplay={active && !reduceMotion}
              autoplayInterval={4000}
              snapMode="page"
              renderWindowSize={3}
              animation={SLIDE_ANIMATION}
              testID="feed-topic-carousel"
              onConfigurePanGesture={configureCarouselPan}
              onSnapToItem={setIndex}
              renderItem={({ item, index: slide }) => (
                <View pointerEvents={slide === index ? 'auto' : 'none'}>{renderCard(item)}</View>
              )}
            />
            <View
              pointerEvents="none"
              style={styles.dots}
              accessible
              accessibilityLabel={`轮播帖，第 ${index + 1} 条，共 ${topics.length} 条`}
            >
              {topics.map((topic, slide) => (
                <View key={topic.id} style={[styles.dot, slide === index && styles.selectedDot]} />
              ))}
            </View>
          </View>
        </GestureDetector>
      ) : (
        renderCard(topics[0]!)
      )}
      <TopicListSeparator />
    </View>
  );
}

function createStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    dots: {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      height: DOTS_HEIGHT,
      flexDirection: 'row',
      justifyContent: 'center',
      gap: 6,
      paddingTop: 3
    },
    dot: { backgroundColor: theme.line, borderRadius: 3, height: 5, width: 5 },
    selectedDot: { backgroundColor: theme.primary, width: 12 }
  });
}
