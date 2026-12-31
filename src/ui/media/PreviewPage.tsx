import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { Pressable, StyleSheet, Text, View, type ImageURISource } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { useReducedMotion } from 'react-native-reanimated';
import { ResumableZoom, fitContainer, type ResumableZoomRefType } from 'react-native-zoom-toolkit';
import { BusyIndicator } from '@/ui/controls/BusyIndicator';
import type { DisplayedPacketCover } from '@/platform/media/linuxDoPacketDocument';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import type { ImagePreviewItem } from '@/platform/media/imagePreviewCatalog';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import type { PreviewBitmapDecodeTarget } from '@/platform/media/previewBitmapBudget';
import { type ReaderTheme } from '@/ui/theme/tokens';
import { CompatibleSvgDocumentView, useSvgForeground } from '@/ui/content/CompatibleSvgDocumentView';
import { PreviewPageLoadLayer } from './PreviewPageLoadLayer';
import { PreviewRegionImage, type PreviewRegion } from './PreviewRegionImage';
import { createImagePreviewModalStyles, previewStyles as componentStyles } from './styles';
import { usePreviewLoad, type PreviewResolution } from './previewLoad';

type PreviewPageProps = {
  packetExportRef?: Ref<DisplayedPacketCover>;
  active: boolean;
  activeZoom: { zoomed: boolean; moving: boolean };
  decodeTarget: PreviewBitmapDecodeTarget;
  height: number;
  index: number;
  item: ImagePreviewItem;
  maxScale: number;
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  onRegisterZoom: (index: number, reference: ResumableZoomRefType | null) => void;
  onResolution: (requestIdentity: string, resolution: PreviewResolution) => void;
  onToggleChrome: () => void;
  onVisibleImageChange?: (item: ImagePreviewItem | null) => void;
  onZoomClamped: (index: number, scale: number) => void;
  onZoomGestureSettled: (index: number, scale: number) => void;
  onZoomGestureStart: (index: number) => void;
  onZoomUpdate: (index: number, scale: number) => void;
  styles: ReturnType<typeof createImagePreviewModalStyles>;
  theme: ReaderTheme;
  width: number;
};

const FITTED_REGION: PreviewRegion = { scale: 1, viewport: { height: 1, width: 1, x: 0, y: 0 } };

function currentPreviewRegion(reference: ResumableZoomRefType | null): PreviewRegion {
  const state = reference?.getState();
  const rect = reference?.getVisibleRect?.();
  const childWidth = state?.childSize?.width;
  const childHeight = state?.childSize?.height;
  const stateScale = state?.scale;
  const scale = typeof stateScale === 'number' && Number.isFinite(stateScale) && stateScale > 0 ? stateScale : 1;
  if (!rect || !childWidth || !childHeight) {
    return { scale, viewport: FITTED_REGION.viewport };
  }
  const x = clampUnit(rect.x / childWidth);
  const y = clampUnit(rect.y / childHeight);
  const right = clampUnit((rect.x + rect.width) / childWidth);
  const bottom = clampUnit((rect.y + rect.height) / childHeight);
  if (right <= x || bottom <= y) {
    return { scale, viewport: FITTED_REGION.viewport };
  }
  return { scale, viewport: { height: bottom - y, width: right - x, x, y } };
}

function clampUnit(value: number) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function PreviewPage({
  packetExportRef,
  active,
  activeZoom,
  decodeTarget,
  height,
  index,
  item,
  maxScale,
  mediaContext,
  nodeSeekUserAgent,
  onRegisterZoom,
  onResolution,
  onToggleChrome,
  onVisibleImageChange,
  onZoomClamped,
  onZoomGestureSettled,
  onZoomGestureStart,
  onZoomUpdate,
  styles,
  theme,
  width
}: PreviewPageProps) {
  const foreground = useSvgForeground();
  const reducedMotion = useReducedMotion();
  const { load, snapshot, status, retry } = usePreviewLoad(item, mediaContext, nodeSeekUserAgent, active, foreground);
  const {
    request: { identity: requestIdentity, source: originalSource },
    retryVersion
  } = load;
  const {
    artifact: knownArtifact,
    resolution,
    cachedOriginalPath,
    regionEligible,
    svgView,
    svgPoster,
    animationUri
  } = snapshot;
  const zoomRef = useRef<ResumableZoomRefType>(null);
  const [currentRegion, setCurrentRegion] = useState(FITTED_REGION);
  const activeZoomed = active && activeZoom.zoomed;
  const regionSuspended = active && activeZoom.moving;
  const animatedSvgZoomSuspended = activeZoomed || regionSuspended;
  const animate = active && !reducedMotion;
  const activeAnimatedArtifact = animate && knownArtifact?.animated ? knownArtifact : null;
  const nativeAnimation =
    animate && !knownArtifact && animationUri ? { documentDataUri: animationUri, requestIdentity } : null;
  const animation = foreground ? (activeAnimatedArtifact ?? nativeAnimation) : null;
  const svgViewReady = !!animation && svgView === 'ready';
  const showSvgDocument =
    svgViewReady && (!animatedSvgZoomSuspended || (!!activeAnimatedArtifact && svgPoster !== 'ready'));

  useLayoutEffect(() => {
    if (!animation && svgView) load.releaseDocument();
  }, [load, animation, svgView]);
  useLayoutEffect(() => {
    setCurrentRegion(FITTED_REGION);
  }, [load, active]);
  const reportedSize = active && knownArtifact ? knownArtifact.dimensions : resolution;
  useLayoutEffect(() => {
    if (reportedSize) onResolution(requestIdentity, reportedSize);
  }, [onResolution, reportedSize, requestIdentity]);
  const underlayUri =
    !knownArtifact && status !== 'loaded' && item.displayUri !== item.originalUri ? item.displayUri : null;
  const displaySource = useMemo(
    () =>
      underlayUri === null
        ? null
        : (imageSourceFromUrl(underlayUri, {
            mediaContext,
            nodeSeekUserAgent,
            referrerPolicy: item.referrerPolicy
          }) as ImageURISource),
    [underlayUri, item.referrerPolicy, mediaContext, nodeSeekUserAgent]
  );
  useLayoutEffect(() => {
    if (!active) return;
    onVisibleImageChange?.(status === 'loaded' ? item : null);
    return () => onVisibleImageChange?.(null);
  }, [active, item, onVisibleImageChange, status]);
  const suppressLoadingOverlay =
    load.displayedBeforeMount && !knownArtifact && snapshot.phase === 'loading' && retryVersion === 0;
  const attachZoomRef = useCallback(
    (reference: ResumableZoomRefType | null) => {
      zoomRef.current = reference;
      onRegisterZoom(index, reference);
    },
    [index, onRegisterZoom]
  );
  const syncPreviewRegion = useCallback(
    (limit = Infinity) => {
      const { scale, viewport } = currentPreviewRegion(zoomRef.current);
      const region = { scale: Math.min(scale, limit), viewport };
      if (load.active) setCurrentRegion(region);
      return region.scale;
    },
    [load]
  );
  const startZoomGesture = useCallback(() => {
    onZoomGestureStart(index);
  }, [index, onZoomGestureStart]);
  const settleZoomGesture = useCallback(() => {
    onZoomGestureSettled(index, syncPreviewRegion());
  }, [index, onZoomGestureSettled, syncPreviewRegion]);

  // 只对已显示的当前静态位图查询原图文件。切走后即使同一页又回来，旧查询也不能发布。
  useEffect(() => {
    if (!active || status !== 'loaded' || knownArtifact || !regionEligible) return;
    const cacheKey = originalSource.cacheKey || originalSource.uri;
    if (!cacheKey) return;
    let cancelled = false;
    void ExpoImage.getCachePathAsync(cacheKey)
      .then((filePath) => {
        if (cancelled || !load.active) return;
        load.cachePath(filePath);
        if (filePath) syncPreviewRegion();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [active, knownArtifact, originalSource, regionEligible, load, status, syncPreviewRegion]);

  const imageSize = useMemo(() => {
    const layoutResolution = knownArtifact?.dimensions || resolution || item.displaySize;
    if (!layoutResolution?.width || !layoutResolution.height) {
      return { width, height };
    }
    return fitContainer(layoutResolution.width / layoutResolution.height, { width, height });
  }, [height, item.displaySize, knownArtifact?.dimensions, resolution, width]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const zoom = zoomRef.current;
    if (!zoom) {
      return;
    }
    const state = zoom.getState();
    if (typeof state.scale !== 'number' || !Number.isFinite(state.scale) || state.scale <= maxScale) {
      return;
    }
    zoom.setTransformState?.(
      {
        scale: maxScale,
        translateX: state.translateX,
        translateY: state.translateY
      },
      false
    );
    onZoomClamped(index, maxScale);
    syncPreviewRegion(maxScale);
  }, [active, index, maxScale, onZoomClamped, syncPreviewRegion]);

  return (
    <View testID={`preview-page-${index}`} style={componentStyles.page}>
      <ResumableZoom
        ref={attachZoomRef}
        extendGestures
        maxScale={maxScale}
        panEnabled={activeZoomed}
        pinchEnabled={active}
        style={componentStyles.page}
        tapsEnabled={active}
        onDoubleTapStart={startZoomGesture}
        onGestureEnd={settleZoomGesture}
        onPanStart={startZoomGesture}
        onPinchStart={startZoomGesture}
        onTap={onToggleChrome}
        onUpdate={(state) => {
          'worklet';
          onZoomUpdate(index, state.scale);
        }}
      >
        <View testID={`preview-zoom-content-${index}`} style={[componentStyles.previewPage, imageSize]}>
          {status !== 'failed' ? (
            <PreviewPageLoadLayer
              load={load}
              packetExportRef={packetExportRef}
              imageSize={imageSize}
              reducedMotion={reducedMotion}
              active={active}
              showSvgDocument={showSvgDocument}
              showContinuityPoster={animatedSvgZoomSuspended || !svgViewReady}
              svgRegion={activeZoomed && !regionSuspended ? currentRegion : FITTED_REGION}
              displaySource={displaySource}
              item={item}
              decodeTarget={decodeTarget}
              index={index}
              knownArtifact={knownArtifact}
              mediaSessionIdentity={mediaContext.sessionIdentity}
            />
          ) : null}
          {active && status === 'loaded' && !knownArtifact && regionEligible && cachedOriginalPath ? (
            <PreviewRegionImage
              pointerEvents="none"
              filePath={cachedOriginalPath}
              scale={currentRegion.scale}
              style={StyleSheet.absoluteFill}
              suspended={regionSuspended}
              testID={`preview-region-${index}`}
              viewport={currentRegion.viewport}
              onSourceSize={({ nativeEvent }) => load.regionSize(nativeEvent)}
            />
          ) : null}
        </View>
      </ResumableZoom>
      {animation && status !== 'failed' && svgView !== 'exited' ? (
        <View pointerEvents="none" style={componentStyles.documentOverlay}>
          <View style={[componentStyles.previewPage, imageSize]}>
            <CompatibleSvgDocumentView
              key={`${animation.requestIdentity}:${retryVersion}`}
              artifact={animation}
              style={[StyleSheet.absoluteFill, showSvgDocument ? null : componentStyles.hiddenMedia]}
              onLoad={() => load.documentReady()}
              onError={() => load.documentExited()}
            />
          </View>
        </View>
      ) : null}
      {active && status === 'loading' && !suppressLoadingOverlay ? (
        <View accessibilityLiveRegion="polite" pointerEvents="none" style={styles.imagePreviewState}>
          <BusyIndicator color={theme.onOverlay} />
          <Text style={styles.imagePreviewStateText}>图片加载中...</Text>
        </View>
      ) : null}
      {active && status === 'failed' ? (
        <View accessibilityRole="alert" style={styles.imagePreviewState}>
          <Text style={styles.imagePreviewStateText}>图片加载失败</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试加载图片"
            style={styles.imagePreviewTextButton}
            onPress={retry}
          >
            <Text style={styles.imagePreviewButtonText}>重试</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
