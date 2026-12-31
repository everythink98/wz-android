import { observeImage } from '@/platform/media/imageObservation';
import { useMemo, useEffect, type Ref } from 'react';
import { previewImagePolicy, type ImagePreviewItem } from '@/platform/media/imagePreviewCatalog';
import type { DisplayedPacketCover } from '@/platform/media/linuxDoPacketDocument';
import { LinuxDoPacketCover } from '@/ui/content/LinuxDoPacketCover';
import { Platform, StyleSheet, type ImageURISource } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import type { PreviewLoad } from './previewLoad';
import { compatibleImageRequestIdentity, type CompatibleSvgArtifact } from '@/platform/media/compatibleImageSources';
import { useImageLoadDiagnostics } from '@/platform/media/imageLoadDiagnostics';
import { type PreviewBitmapDecodeTarget, withPreviewBitmapDecodeTarget } from '@/platform/media/previewBitmapBudget';
import type { PreviewRegion } from './PreviewRegionImage';
import { previewStyles as styles } from './styles';

type PreviewImageProps = {
  active: boolean;
  showSvgDocument: boolean;
  showContinuityPoster: boolean;
  svgRegion: PreviewRegion;
  displaySource: ImageURISource | null;
  item: ImagePreviewItem;
  decodeTarget: PreviewBitmapDecodeTarget;
  index: number;
  knownArtifact: CompatibleSvgArtifact | null;
  mediaSessionIdentity: string;
  load: PreviewLoad;
  reducedMotion: boolean;
};

export function PreviewPageLoadLayer({
  packetExportRef,
  imageSize,
  ...props
}: PreviewImageProps & {
  packetExportRef?: Ref<DisplayedPacketCover>;
  imageSize: { width: number; height: number };
}) {
  const { item, load, mediaSessionIdentity } = props;
  const policy = previewImagePolicy(item.originalUri, load.request.contentSource);
  if (policy.kind === 'packet-cover') {
    return (
      <LinuxDoPacketCover
        exportRef={packetExportRef}
        key={JSON.stringify([mediaSessionIdentity, load.sourceIdentity, load.retryVersion])}
        cover={item.originalUri}
        dimensions={imageSize}
        settle={(outcome) => (outcome === 'displayed' ? load.displayed() : load.fail('native-error'))}
      />
    );
  }
  return <PreviewImage {...props} cachePolicy={policy.cachePolicy} />;
}

function PreviewImage({
  active,
  showSvgDocument,
  showContinuityPoster,
  svgRegion,
  displaySource,
  item,
  decodeTarget,
  index,
  knownArtifact,
  mediaSessionIdentity,
  load,
  reducedMotion,
  cachePolicy
}: PreviewImageProps & { cachePolicy: 'none' | 'disk' }) {
  const {
    request: { source: originalSource, identity: requestIdentity },
    retryVersion,
    sourceIdentity
  } = load;
  const svgPreview = useMemo(() => ({ scale: svgRegion.scale, ...svgRegion.viewport }), [svgRegion]);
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

  const animatedPoster = active && !!knownArtifact?.animated && !reducedMotion;
  function handleDisplay() {
    diagnostic.displayed();
    if (knownArtifact) load.posterDisplayed(knownArtifact, active, animatedPoster);
    else load.displayed();
  }
  function handleError(error: unknown) {
    diagnostic.failed(error);
    if (knownArtifact) void load.posterFailed(knownArtifact, active, animatedPoster);
    else void load.nativeError(diagnostic.source);
  }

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
        onDisplay={handleDisplay}
        onError={handleError}
      />
    );
  }

  return (
    <>
      <ExpoImage
        allowDownscaling
        key="display-underlay"
        testID={underlay ? `preview-display-underlay-${index}` : `preview-hidden-underlay-owner-${index}`}
        cachePolicy={previewImagePolicy(item.displayUri).cachePolicy}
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
        collectSvgAnimation
        svgPreview={Platform.OS === 'android' ? svgPreview : undefined}
        testID={`preview-image-${index}`}
        cachePolicy={cachePolicy}
        contentFit="contain"
        priority={active ? 'high' : 'low'}
        recyclingKey={`${requestIdentity}:${retryVersion}:native`}
        source={diagnostic.source}
        style={showSvgDocument ? [StyleSheet.absoluteFill, styles.hiddenMedia] : StyleSheet.absoluteFill}
        onDisplay={handleDisplay}
        onError={handleError}
        onLoad={(event) => {
          diagnostic.loaded(event.cacheType);
          load.loaded(event, reducedMotion);
        }}
        onLoadStart={() => load.begin()}
        onProgress={({ loaded, total }) => load.progress(loaded, total)}
      />
    </>
  );
}
