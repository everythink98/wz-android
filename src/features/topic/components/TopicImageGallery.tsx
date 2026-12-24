import { useLayoutEffect, useMemo, useRef } from 'react';
import { Text, View } from 'react-native';
import { Carousel, type CarouselRef } from 'react-native-reanimated-carousel';
import { scheduleOnRN } from 'react-native-worklets';
import { RenderHTMLSource } from 'react-native-render-html';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import type { CompiledForumContentRow } from '@/domain/forum/topicContentSplit';
import { OriginalImageUpgradeBoundary } from '@/platform/media/originalImageLoading';
import { IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { TopicContentPresentationProvider } from '../rendering/TopicContentPresentation';
import { useTopicImageGallery, useTopicSplitDisclosureScopeKey } from '../rendering/TopicSplitDisclosure';
import { useTopicBodyMediaScroll, useTopicHorizontalMediaDrag } from '../media/TopicBodyMediaCoordinator';
import { useTopicSelectionCancel } from '../selection/TopicSelectionSurface';
import { createTopicImageGalleryStyles } from '../postStyles';

const MAX_GALLERY_DOTS = 7;

export function TopicImageGallery({
  contentWidth,
  row
}: {
  contentWidth: number;
  row: Extract<CompiledForumContentRow, { type: 'imageGallery' }>;
}) {
  const { styles } = useReaderThemeStyles(createTopicImageGalleryStyles);
  const { index, select } = useTopicImageGallery(row.semanticId);
  const scopeKey = useTopicSplitDisclosureScopeKey();
  const current = Math.min(index, row.slides.length - 1);
  // A data change can remove the selected slide without emitting a snap.
  useLayoutEffect(() => {
    if (index !== current) select(current);
  }, [current, index, select]);
  const height = Math.min(400, contentWidth * 1.25);
  const sources = useMemo(() => row.slides.map((html) => ({ html })), [row.slides]);
  const carousel = useRef<CarouselRef>(null);
  const cancelSelection = useTopicSelectionCancel();
  const galleryKey = `${scopeKey}\u0000${row.semanticId}\u0000${row.slides.length}`;
  const { begin, end } = useTopicHorizontalMediaDrag(galleryKey, row.slides.length > 1);
  const observeScroll = useTopicBodyMediaScroll();
  const showDots = row.slides.length > 1 && row.slides.length <= MAX_GALLERY_DOTS;

  return (
    <View style={styles.gallery} testID="topic-image-gallery">
      <View style={[styles.viewport, { height, width: contentWidth }]}>
        <Carousel
          key={galleryKey}
          defaultIndex={current}
          ref={carousel}
          data={sources}
          itemSize={contentWidth}
          loop={row.slides.length > 1}
          renderWindowSize={2}
          animation={{ type: 'timing', duration: 250 }}
          scrollEnabled={row.slides.length > 1}
          style={{ height, width: contentWidth }}
          testID="topic-image-gallery-carousel"
          onConfigurePanGesture={(gesture) => {
            gesture
              .activeOffsetX([-10, 10])
              .failOffsetY([-10, 10])
              .maxPointers(1)
              .onStart(() => {
                'worklet';
                scheduleOnRN(begin);
              })
              .onEnd(() => {
                'worklet';
                scheduleOnRN(end);
              });
          }}
          onScrollStart={() => {
            cancelSelection?.();
            observeScroll();
          }}
          onSnapToItem={(slide) => {
            if (carousel.current?.getCurrentIndex() === slide) select(slide);
          }}
          renderItem={({ item, index: slide }) => (
            <View style={[styles.slide, { height }]}>
              <OriginalImageUpgradeBoundary enabled={slide === current}>
                <TopicContentPresentationProvider continuation="only" imageMaxHeight={height}>
                  <RenderHTMLSource contentWidth={contentWidth} source={item} />
                </TopicContentPresentationProvider>
              </OriginalImageUpgradeBoundary>
            </View>
          )}
        />
      </View>
      {row.slides.length > 1 ? (
        <View style={styles.controlsRow}>
          <View style={styles.stepper}>
            <IconButton
              icon={ChevronLeft}
              iconSize={17}
              label="上一张图片"
              iconOnly
              ghost
              onPress={() => carousel.current?.prev()}
            />
            <View style={styles.indicatorGroup}>
              {showDots ? (
                <View accessible={false} importantForAccessibility="no-hide-descendants" style={styles.dots}>
                  {row.slides.map((_, dotIndex) => (
                    <View key={dotIndex} style={[styles.dot, dotIndex === current && styles.dotActive]} />
                  ))}
                </View>
              ) : null}
              <Text accessibilityLiveRegion="polite" style={styles.counter}>
                {current + 1} / {row.slides.length}
              </Text>
            </View>
            <IconButton
              icon={ChevronRight}
              iconSize={17}
              label="下一张图片"
              iconOnly
              ghost
              onPress={() => carousel.current?.next()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
