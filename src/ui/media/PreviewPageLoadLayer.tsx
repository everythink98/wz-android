import { observeImage } from '@/platform/media/imageObservation';
import { useMemo, useEffect } from 'react';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import { Platform, StyleSheet, type ImageURISource } from 'react-native';
import { Image as ExpoImage, type ImageLoadEventData, type ImageProgressEventData } from 'expo-image';

import { compatibleImageRequestIdentity, type CompatibleSvgArtifact } from '@/platform/media/compatibleImageSources';
import type { ImagePreviewItem } from '@/platform/media/imagePreviewCatalog';
import { useImageLoadDiagnostics } from '@/platform/media/imageLoadDiagnostics';
import { type PreviewBitmapDecodeTarget, withPreviewBitmapDecodeTarget } from '@/platform/media/previewBitmapBudget';
import { previewLoadStyles as styles } from './styles';

export function PreviewPageLoadLayer({
  active,
  showSvgDocument,
  showContinuityPoster,
  cacheSvgInHardwareLayer,
  displaySource,
  item,
  decodeTarget,
  index,
  knownArtifact,
  mediaSessionIdentity,
  originalSource,
  requestIdentity,
  retryVersion,
  sourceIdentity,
  onDisplay,
  onError,
  onLoad,
  onLoadStart,
  onPosterDisplay,
  onPosterError,
  onProgress
}: {
  active: boolean;
  showSvgDocument: boolean;
  showContinuityPoster: boolean;
  cacheSvgInHardwareLayer: boolean;
  displaySource: ImageURISource | null;
  item: ImagePreviewItem;
  decodeTarget: PreviewBitmapDecodeTarget;
  index: number;
  knownArtifact: CompatibleSvgArtifact | null;
  mediaSessionIdentity: string;
  originalSource: ImageURISource;
  requestIdentity: string;
  retryVersion: number;
  sourceIdentity: string;
  onDisplay: () => void;
  onError: (diagnosticSource: ImageURISource) => void;
  onLoad: (event: ImageLoadEventData) => void;
  onLoadStart: () => void;
  onPosterDisplay: () => void;
  onPosterError: (artifact: CompatibleSvgArtifact) => void;
  onProgress: (event: ImageProgressEventData) => void;
}) {
  const source = knownArtifact?.posterSource ?? originalSource;
  const boundedSource = useMemo(() => withPreviewBitmapDecodeTarget(source, decodeTarget), [source, decodeTarget]);
  const diagnostic = useImageLoadDiagnostics(boundedSource, retryVersion, 'glide', true, item.originalUri);
  const underlay = useMemo(
    () =>
      displaySource && {
        source: withPreviewBitmapDecodeTarget(displaySource, decodeTarget),
        identity: compatibleImageRequestIdentity(displaySource)
      },
    [decodeTarget, displaySource]
  );

  useEffect(() => {
    const owner = {};
    observeImage(owner, requestIdentity, 'preview', 'mounted');
    return () => observeImage(owner, requestIdentity, 'preview', 'released');
  }, [requestIdentity, retryVersion]);
  const underlayIdentity = knownArtifact ? undefined : underlay?.identity;
  useEffect(() => {
    if (!underlayIdentity) return;
    const owner = {};
    observeImage(owner, underlayIdentity, 'preview-underlay', 'mounted');
    return () => observeImage(owner, underlayIdentity, 'preview-underlay', 'released');
  }, [underlayIdentity]);

  if (knownArtifact) {
    const animated = active && knownArtifact.animated;
    const testID = animated
      ? showContinuityPoster
        ? `preview-continuity-${index}`
        : undefined
      : `preview-svg-poster-${index}`;
    const posterKey = `${mediaSessionIdentity}:${sourceIdentity}:${knownArtifact.posterRevision}`;
    return (
      <ExpoImage
        key={animated ? 'continuity-poster' : 'static-poster'}
        allowDownscaling
        testID={testID}
        cachePolicy={knownArtifact.noStore ? 'none' : 'disk'}
        contentFit="contain"
        pointerEvents={animated ? 'none' : undefined}
        priority={active ? 'high' : 'low'}
        recyclingKey={`${posterKey}:${animated ? 'continuity' : 'poster'}`}
        source={boundedSource}
        style={
          animated ? [StyleSheet.absoluteFill, showSvgDocument ? styles.hiddenMedia : null] : StyleSheet.absoluteFill
        }
        onDisplay={() => {
          diagnostic.displayed();
          onPosterDisplay();
        }}
        onError={(error) => {
          diagnostic.failed(error);
          onPosterError(knownArtifact);
        }}
      />
    );
  }

  return (
    <>
      <ExpoImage
        allowDownscaling
        key="display-underlay"
        cacheSvgInHardwareLayer={Platform.OS === 'android' ? cacheSvgInHardwareLayer : undefined}
        testID={underlay ? `preview-display-underlay-${index}` : `preview-hidden-underlay-owner-${index}`}
        cachePolicy={isLinuxDoPacketCover(item.displayUri) ? 'none' : 'disk'}
        contentFit="contain"
        pointerEvents="none"
        priority={underlay && active ? 'high' : 'low'}
        recyclingKey={
          underlay
            ? `${underlay.identity}:${retryVersion}:display-underlay`
            : `${mediaSessionIdentity}:empty:display-underlay`
        }
        source={underlay?.source ?? null}
        style={[StyleSheet.absoluteFill, underlay ? null : styles.hiddenMedia]}
      />
      <ExpoImage
        allowDownscaling
        key="native-raster"
        cacheSvgInHardwareLayer={Platform.OS === 'android' ? cacheSvgInHardwareLayer : undefined}
        testID={`preview-image-${index}`}
        cachePolicy={isLinuxDoPacketCover(item.originalUri) ? 'none' : 'disk'}
        contentFit="contain"
        priority={active ? 'high' : 'low'}
        recyclingKey={`${requestIdentity}:${retryVersion}:native`}
        source={diagnostic.source}
        style={StyleSheet.absoluteFill}
        onDisplay={() => {
          diagnostic.displayed();
          onDisplay();
        }}
        onError={(error) => {
          diagnostic.failed(error);
          onError(diagnostic.source);
        }}
        onLoad={(event) => {
          diagnostic.loaded(event.cacheType);
          onLoad(event);
        }}
        onLoadStart={onLoadStart}
        onProgress={onProgress}
      />
    </>
  );
}
