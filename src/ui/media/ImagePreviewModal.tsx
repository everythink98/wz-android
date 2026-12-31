import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import type { DisplayedPacketCover } from '@/platform/media/linuxDoPacketDocument';
import { imagePreviewItemAt, type ImagePreviewItem, type ImagePreviewList } from '@/platform/media/imagePreviewCatalog';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { previewBitmapDecodeTarget, previewMaxScale } from '@/platform/media/previewBitmapBudget';
import { PreviewPage } from './PreviewPage';
import { previewOriginal, type PreviewResolution } from './previewLoad';
import { usePreviewGallery, usePreviewPager, previewSlotOffset } from './usePreviewPager';
import { createImagePreviewModalStyles, previewStyles as componentStyles } from './styles';

type ImagePreviewModalProps = {
  preview: ImagePreviewList | null;
  nodeSeekMediaUserAgent?: string;
  onClose: () => void;
  onSave?: (index: number, displayedCover?: DisplayedPacketCover) => void;
  onVisibleImageChange?: (item: ImagePreviewItem | null) => void;
  onInteraction?: () => void;
};

export function ImagePreviewModal({ preview, ...props }: ImagePreviewModalProps) {
  const sessionContext = useForumMediaRequestContext(preview?.contentSource);
  const mediaContext = useMemo(
    () => (preview?.referrer ? { ...sessionContext, referrer: preview.referrer } : sessionContext),
    [preview?.referrer, sessionContext]
  );
  if (!preview?.items.length) return null;
  return <PreviewGallery {...props} preview={preview} mediaContext={mediaContext} />;
}

type PreviewGalleryProps = ImagePreviewModalProps & {
  mediaContext: ForumMediaRequestContext;
  preview: ImagePreviewList;
};

function PreviewGallery({ preview, mediaContext, ...props }: PreviewGalleryProps) {
  const gallery = usePreviewGallery(preview);
  return (
    <ImagePreviewModalContent
      key={mediaContext.sessionIdentity}
      {...props}
      gallery={gallery}
      mediaContext={mediaContext}
    />
  );
}

function ImagePreviewModalContent({
  gallery,
  nodeSeekMediaUserAgent,
  mediaContext,
  onClose,
  onSave,
  onVisibleImageChange,
  onInteraction
}: Omit<PreviewGalleryProps, 'preview'> & { gallery: ReturnType<typeof usePreviewGallery> }) {
  const { preview } = gallery;
  const { styles, theme } = useReaderThemeStyles(createImagePreviewModalStyles);
  const { width, height, scale: windowScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const previewCount = preview.items.length;

  const {
    ring,
    activeZoom,
    isMounted,
    windowCenterOnUI,
    ringTranslateX,
    reportInteraction,
    handleAccessibilityAction,
    closePreview,
    previewGesture,
    backgroundStyle,
    previewPullStyle,
    zoom
  } = usePreviewPager({ ...gallery, width, height, onClose, onInteraction });
  const activeIndex = ring.selectedIndex;
  const [chromeVisible, setChromeVisible] = useState(true);
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const displayedPacket = useRef<DisplayedPacketCover>(null);
  const [resolutions, setResolutions] = useState<Record<string, PreviewResolution>>({});

  const activeItem = imagePreviewItemAt(preview, activeIndex);
  const activeRequestIdentity = useMemo(
    () => (activeItem ? previewOriginal(activeItem, mediaContext, nodeSeekMediaUserAgent).identity : ''),
    [activeItem, mediaContext, nodeSeekMediaUserAgent]
  );
  const activeResolution: PreviewResolution | null =
    resolutions[activeRequestIdentity] || activeItem?.displaySize || null;
  const zoomedSvg = Platform.OS === 'android' && activeZoom.zoomed && activeResolution?.svg === true;
  const decodeTarget = useMemo(
    () => previewBitmapDecodeTarget({ width, height }, windowScale),
    [height, width, windowScale]
  );
  const imagePreviewMaxScale = useMemo(() => {
    return previewMaxScale(activeResolution, { width, height }, windowScale);
  }, [activeResolution, height, width, windowScale]);

  const handleResolution = useCallback((requestIdentity: string, resolution: PreviewResolution) => {
    setResolutions((current) => {
      const previous = current[requestIdentity];
      if (
        previous?.width === resolution.width &&
        previous.height === resolution.height &&
        previous.svg === resolution.svg
      ) {
        return current;
      }
      return { ...current, [requestIdentity]: resolution };
    });
  }, []);

  const handleSave = useCallback(async () => {
    if (!onSave || !isMounted() || savePending.current) {
      return;
    }
    savePending.current = true;
    setSaving(true);
    try {
      const packet = displayedPacket.current;
      // 手指可先移到下一张。保存跟随已提交的页码，阅读计时仍等实际显示。
      await onSave(activeIndex, packet && packet.cover === activeItem?.originalUri ? packet : undefined);
    } finally {
      savePending.current = false;
      if (isMounted()) {
        setSaving(false);
      }
    }
  }, [activeIndex, activeItem?.originalUri, isMounted, onSave]);

  return (
    <Modal visible transparent animationType="none" onRequestClose={closePreview}>
      <NavigationBackdropProvider>
        <GestureHandlerRootView
          onTouchStart={recordUserInteraction}
          onTouchMove={recordUserInteraction}
          style={styles.imagePreviewOverlay}
        >
          <View style={StyleSheet.absoluteFill}>
            <NavigationBackdropTarget active={chromeVisible} testID="image-preview-glass-content">
              <Animated.View pointerEvents="none" style={[componentStyles.overlayBackground, backgroundStyle]} />
              <GestureDetector gesture={previewGesture}>
                <Animated.View style={[styles.imagePreviewScroll, previewPullStyle]}>
                  <View testID="image-preview-ring" style={componentStyles.ringViewport}>
                    {ring.slots.map((page, slot) => {
                      const selected = page?.index === activeIndex;
                      return (
                        <PreviewRingSlotView
                          key={`preview-physical-slot-${slot}`}
                          center={windowCenterOnUI}
                          selected={selected}
                          slot={slot}
                          translateX={ringTranslateX}
                          width={width}
                        >
                          {page ? (
                            <PreviewPage
                              packetExportRef={selected ? displayedPacket : undefined}
                              active={selected}
                              activeZoom={activeZoom}
                              decodeTarget={decodeTarget}
                              height={height}
                              index={page.index}
                              item={page.item}
                              maxScale={imagePreviewMaxScale}
                              mediaContext={mediaContext}
                              {...zoom}
                              nodeSeekUserAgent={nodeSeekMediaUserAgent}
                              onResolution={handleResolution}
                              onToggleChrome={() => {
                                reportInteraction();
                                setChromeVisible((current) => !current);
                              }}
                              onVisibleImageChange={onVisibleImageChange}
                              styles={styles}
                              theme={theme}
                              width={width}
                            />
                          ) : null}
                        </PreviewRingSlotView>
                      );
                    })}
                  </View>
                </Animated.View>
              </GestureDetector>
            </NavigationBackdropTarget>
          </View>
          <View
            accessible
            accessibilityActions={[
              { name: 'decrement', label: '上一张图片' },
              { name: 'increment', label: '下一张图片' }
            ]}
            accessibilityLabel={`图片预览，第 ${activeIndex + 1} 张，共 ${previewCount} 张`}
            accessibilityRole="adjustable"
            accessibilityValue={{
              min: 1,
              max: previewCount,
              now: activeIndex + 1,
              text: [activeItem?.alt, `第 ${activeIndex + 1} 张，共 ${previewCount} 张`].filter(Boolean).join('，')
            }}
            pointerEvents="none"
            style={componentStyles.accessibilityPager}
            onAccessibilityAction={handleAccessibilityAction}
          />
          {chromeVisible ? (
            <>
              <View pointerEvents="box-none" style={[styles.imagePreviewTopBar, { top: Math.max(insets.top, 12) }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭图片预览"
                  style={styles.imagePreviewClose}
                  onPress={closePreview}
                >
                  <NavigationGlass sampleBackdrop={!zoomedSvg} variant="media" />
                  <X size={22} color={theme.onOverlay} strokeWidth={1.8} />
                </Pressable>
                <View style={styles.imagePreviewCounter}>
                  <NavigationGlass sampleBackdrop={!zoomedSvg} variant="media" />
                  <Text accessibilityLiveRegion="polite" style={styles.imagePreviewCount}>
                    {activeIndex + 1}/{previewCount}
                  </Text>
                </View>
                <View style={componentStyles.chromeSpacer} />
              </View>
              {onSave ? (
                <View
                  pointerEvents="box-none"
                  style={[componentStyles.bottomBar, { bottom: Math.max(insets.bottom, 16) }]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="保存图片"
                    accessibilityState={{ busy: saving, disabled: saving }}
                    disabled={saving}
                    style={[styles.imagePreviewTextButton, saving && componentStyles.disabledButton]}
                    onPress={() => {
                      void handleSave();
                    }}
                  >
                    <NavigationGlass sampleBackdrop={!zoomedSvg} variant="media" />
                    <Text style={styles.imagePreviewButtonText}>{saving ? '保存中…' : '保存'}</Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}
        </GestureHandlerRootView>
      </NavigationBackdropProvider>
    </Modal>
  );
}

function PreviewRingSlotView({
  children,
  center,
  selected,
  slot,
  translateX,
  width
}: {
  children: ReactNode;
  center: SharedValue<number>;
  selected: boolean;
  slot: number;
  translateX: SharedValue<number>;
  width: number;
}) {
  const positionStyle = useAnimatedStyle(
    () => ({ transform: [{ translateX: previewSlotOffset(slot, center.value) * width + translateX.value }] }),
    [slot, center, translateX, width]
  );
  return (
    <Animated.View
      collapsable={false}
      pointerEvents={selected ? 'auto' : 'none'}
      testID={`preview-physical-slot-${slot}`}
      style={[componentStyles.ringSlot, positionStyle]}
    >
      {children}
    </Animated.View>
  );
}
