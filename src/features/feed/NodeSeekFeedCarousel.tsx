import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Carousel } from 'react-native-reanimated-carousel';
import type { Topic } from '@/domain/forum/models';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { ReaderTheme } from '@/ui/theme/tokens';
import { TopicListCard, TopicListSeparator, useTopicCarouselCardLayout } from '@/ui/topic/TopicCard';

export function NodeSeekFeedCarousel({
  onOpenTopic,
  topics,
  topicStateIndex,
  width
}: {
  onOpenTopic: (topic: Topic) => void;
  topics: Topic[];
  topicStateIndex: TopicListItemStateSource;
  width: number;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  const cardLayout = useTopicCarouselCardLayout();
  const [index, setIndex] = useState(0);
  const multiple = topics.length > 1;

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
        <Carousel
          data={topics}
          keyExtractor={(topic) => topic.id}
          itemSize={width}
          style={{ width, height: cardLayout.card.height }}
          loop
          autoplay={false}
          snapMode="page"
          renderWindowSize={3}
          animation={{ type: 'timing', duration: 250 }}
          testID="feed-topic-carousel"
          onConfigurePanGesture={(gesture) => {
            gesture.activeOffsetX([-10, 10]).failOffsetY([-10, 10]).maxPointers(1);
          }}
          onSnapToItem={setIndex}
          renderItem={({ item, index: slide }) => (
            <View pointerEvents={slide === index ? 'auto' : 'none'}>{renderCard(item)}</View>
          )}
        />
      ) : (
        renderCard(topics[0]!)
      )}
      {multiple ? (
        <View style={styles.dots} accessible accessibilityLabel={`轮播帖，第 ${index + 1} 条，共 ${topics.length} 条`}>
          {topics.map((topic, slide) => (
            <View key={topic.id} style={[styles.dot, slide === index && styles.selectedDot]} />
          ))}
        </View>
      ) : null}
      <TopicListSeparator />
    </View>
  );
}

function createStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    dots: { flexDirection: 'row', justifyContent: 'center', gap: 6, paddingTop: 3, paddingBottom: 7 },
    dot: { backgroundColor: theme.line, borderRadius: 3, height: 5, width: 5 },
    selectedDot: { backgroundColor: theme.primary, width: 12 }
  });
}
