import { ActivityIndicator } from 'react-native-paper';
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Image as NativeImage,
  PixelRatio,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ImageLoadEvent,
  type ImageURISource,
  type PressableProps,
  type StyleProp,
  type TextStyle,
  type ViewStyle
} from 'react-native';
import { Image as ExpoImage, type ImageLoadEventData } from 'expo-image';
import { useRecyclingState } from '@shopify/flash-list';
import {
  useIMGElementProps,
  useIMGElementStateWithCache,
  type CustomBlockRenderer,
  type CustomTextualRenderer,
  type IMGElementProps
} from 'react-native-render-html';
import type { ReaderSettings } from '@/domain/reader/readerData';
import { useImageLoadDiagnostics } from '@/platform/media/imageLoadDiagnostics';
import { imageSourceFromUrl, normalizeImagePreviewUrl } from '@/platform/media/imageRequestSource';
import {
  selectImageDisplaySource,
  type ImageDisplaySize,
  type OpenImagePreview
} from '@/platform/media/imagePreviewCatalog';
import {
  FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE,
  INLINE_FORUM_IMAGE_TAG,
  isBoundedInlineForumImage,
  isInlineForumImage,
  selectImageOriginalSource
} from '@/domain/forum/forumContentMedia';
import { inlineForumImageAlignmentStyle, inlineForumImageAttachmentSize } from '@/platform/media/inlineMedia';
import { readerRadii, type ReaderTheme } from '@/ui/theme/tokens';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import { LinuxDoPacketCover, LinuxDoPacketViewer, useLinuxDoPacketRevision } from '@/ui/content/LinuxDoPacketCover';
import type { HtmlRenderers } from './types';
import { createHtmlRendererStyles } from './htmlStyles';
import { useContentBoundarySpacing, useContentImageMaxHeight } from './TopicContentPresentation';
import {
  cachedCompatibleSvgArtifactForIdentity,
  compatibleImageRequestIdentity,
  promoteCachedCompatibleSvgArtifact,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster,
  stableImageRequestKey,
  type CompatibleSvgArtifact
} from '@/platform/media/compatibleImageSources';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import {
  markOriginalImageDisplayed,
  originalImageDisplayIdentity,
  useOriginalImageDisplayRevision,
  useOriginalImageUpgradeEnabled
} from '@/platform/media/originalImageLoading';
import {
  cachedImageDisplayDimensions,
  rememberImageDisplayDimensions,
  type CachedImageDimensions
} from '@/platform/media/imageDisplayDimensions';
import { useTopicBodyMediaLease } from '../media/TopicBodyMediaCoordinator';
import { normalizeMediaReferrerPolicy, type MediaReferrerPolicy } from '@/domain/forum/mediaReferrer';

export const PictureDestinationContext = createContext(false);

export function useImagePreviewPress(onPress: PressableProps['onPress']) {
  const multipleTouches = useRef(false);
  return {
    onTouchStart: ({ nativeEvent }: GestureResponderEvent) => {
      multipleTouches.current = nativeEvent.touches.length > 1;
    },
    onTouchMove: ({ nativeEvent }: GestureResponderEvent) => {
      if (nativeEvent.touches.length > 1) multipleTouches.current = true;
    },
    onPress: (event: GestureResponderEvent) => {
      // Pressability can still emit a press after a multi-pointer pan fails; accessibility clicks have no touches.
      if (multipleTouches.current && event.nativeEvent?.changedTouches?.length) {
        event.stopPropagation?.();
        return;
      }
      onPress?.(event);
    }
  };
}

function ImagePreviewPressable({
  onPress,
  ...props
}: Pick<PressableProps, 'accessibilityLabel' | 'accessibilityRole' | 'children' | 'onPress' | 'style' | 'testID'>) {
  const press = useImagePreviewPress(onPress);
  return <Pressable {...props} {...press} />;
}

function imageDisplayCacheIdentity(source: ImageURISource, requestIdentity: string) {
  const cacheKey = (source as ImageURISource & { cacheKey?: unknown }).cacheKey;
  return typeof cacheKey === 'string' ? cacheKey : requestIdentity;
}

function useImageSourceAttempt(source: ImageURISource, attemptId: string) {
  return useMemo(() => {
    void attemptId;
    return { ...source };
  }, [attemptId, source]);
}

function useCompatibleBodyImageArtifact({
  attemptIdentity,
  enabled = true,
  imageConsumer = 'glide',
  onTerminalFailure,
  requestIdentity,
  source
}: {
  attemptIdentity: string;
  enabled?: boolean;
  imageConsumer?: 'fresco' | 'glide';
  onTerminalFailure: () => void;
  requestIdentity: string;
  source: ImageURISource;
}) {
  const permittedAttempt = enabled ? attemptIdentity : null;
  const [consumption, setConsumption] = useState(() =>
    permittedAttempt === null ? null : { controller: new AbortController(), requestIdentity: permittedAttempt }
  );
  if ((consumption?.requestIdentity ?? null) !== permittedAttempt) {
    setConsumption(
      permittedAttempt === null ? null : { controller: new AbortController(), requestIdentity: permittedAttempt }
    );
  }
  const settledAttemptIdentityRef = useRef('');
  const posterRefreshIdentityRef = useRef('');
  const onTerminalFailureRef = useCommittedRef(onTerminalFailure);
  const [artifact, setArtifact] = useRecyclingState<CompatibleSvgArtifact | null>(null, [requestIdentity]);
  const cachedArtifact = cachedCompatibleSvgArtifactForIdentity(requestIdentity);
  useEffect(() => {
    if (cachedArtifact) promoteCachedCompatibleSvgArtifact(requestIdentity);
  }, [cachedArtifact, requestIdentity]);
  const activeArtifact = artifact?.requestIdentity === requestIdentity ? artifact : cachedArtifact;
  const diagnostic = useImageLoadDiagnostics(
    activeArtifact?.posterSource || source,
    attemptIdentity,
    imageConsumer,
    enabled,
    source.uri
  );
  useLayoutEffect(() => {
    if (!consumption) return;
    if (consumption.controller.signal.aborted) {
      setConsumption({ controller: new AbortController(), requestIdentity: consumption.requestIdentity });
      return;
    }
    return () => {
      consumption.controller.abort();
    };
  }, [consumption]);
  const isCurrent = useCallback(() => consumption !== null && !consumption.controller.signal.aborted, [consumption]);
  const isSettled = useCallback(() => settledAttemptIdentityRef.current === attemptIdentity, [attemptIdentity]);
  const settle = useCallback(() => {
    if (!isCurrent() || isSettled()) return false;
    settledAttemptIdentityRef.current = attemptIdentity;
    return true;
  }, [attemptIdentity, isCurrent, isSettled]);
  const fail = useCallback(() => {
    if (!settle()) return;
    onTerminalFailureRef.current();
  }, [onTerminalFailureRef, settle]);
  const recover = useCallback(async () => {
    if (!consumption) return;
    try {
      const recovered = await recoverCompatibleSvgArtifact(diagnostic.source, {
        signal: consumption.controller.signal
      });
      if (!isCurrent() || isSettled()) return;
      if (recovered) setArtifact(recovered, true);
      else fail();
    } catch {
      fail();
    }
  }, [consumption, diagnostic.source, fail, isCurrent, isSettled, setArtifact]);
  const refresh = useCallback(
    async (currentArtifact: CompatibleSvgArtifact) => {
      if (!consumption) return;
      try {
        const refreshed = await refreshCompatibleSvgPoster(currentArtifact, {
          signal: consumption.controller.signal
        });
        if (!isCurrent() || isSettled()) return;
        setArtifact(refreshed, true);
      } catch {
        fail();
      }
    },
    [consumption, fail, isCurrent, isSettled, setArtifact]
  );
  const handleError = useCallback(
    (error?: unknown) => {
      if (!isCurrent() || isSettled()) return;
      diagnostic.failed(error);
      if (!activeArtifact) {
        void recover();
        return;
      }
      if (posterRefreshIdentityRef.current === attemptIdentity) {
        fail();
        return;
      }
      posterRefreshIdentityRef.current = attemptIdentity;
      void refresh(activeArtifact);
    },
    [activeArtifact, attemptIdentity, diagnostic, fail, isCurrent, isSettled, recover, refresh]
  );
  return {
    activeArtifact,
    activeSource: diagnostic.source,
    diagnostic,
    handleError,
    isCurrent,
    isSettled,
    settle
  };
}

type PreviewImageBlockProps = {
  alignment: 'center' | 'flex-end' | 'flex-start';
  attributes: Record<string, string | undefined>;
  boundarySpacing?: ViewStyle;
  contentWidth: number;
  displaySize?: ImageDisplaySize;
  errorTextStyle: StyleProp<TextStyle>;
  frameBackgroundColor: string;
  frameBorderColor: string;
  hasDestinationLink: boolean;
  imageProps: IMGElementProps;
  imageRequestIdentity: string;
  imageSource: ImageURISource;
  loadingColor: string;
  maxHeight?: number;
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  onOpenImagePreview: OpenImagePreview;
  originalUri: string;
  src: string;
};

const STANDALONE_IMAGE_SPACING = { marginBottom: 8, marginTop: 6 } as const;

type FailedOriginalImage = { identity: string; revision: number };

function originalImageAttempt(
  progressiveIdentity: string,
  displayRevision: number,
  failedOriginal: FailedOriginalImage
) {
  const matchesFailure = Boolean(progressiveIdentity) && failedOriginal.identity === progressiveIdentity;
  return {
    failed: matchesFailure && displayRevision <= failedOriginal.revision,
    identity:
      matchesFailure && displayRevision > failedOriginal.revision
        ? `${progressiveIdentity}\u0000recovery-after:${failedOriginal.revision}`
        : progressiveIdentity
  };
}

function ManagedOriginalImageLayer({
  forced,
  imageRequestIdentity,
  onDisplay,
  onRequestError,
  onTerminalFailure,
  requestIdentity,
  source
}: {
  forced: boolean;
  imageRequestIdentity: string;
  onDisplay: () => void;
  onRequestError: () => boolean;
  onTerminalFailure: () => void;
  requestIdentity: string;
  source: ImageURISource;
}) {
  const lease = useTopicBodyMediaLease({
    kind: 'original',
    priority: forced ? 'user' : 'upgrade',
    requestIdentity
  });
  const activeAttemptIdRef = useRef(lease.attemptId);
  useLayoutEffect(() => {
    activeAttemptIdRef.current = lease.attemptId;
  }, [lease.attemptId]);
  useEffect(() => {
    if (lease.failure) onTerminalFailure();
  }, [lease.failure, onTerminalFailure]);
  const attemptedSource = useImageSourceAttempt(source, lease.attemptId);
  const diagnostic = useImageLoadDiagnostics(attemptedSource, lease.attemptId, 'glide', lease.admitted);
  if (!lease.admitted) return null;
  return (
    <ExpoImage
      testID="topic-image-original"
      allowDownscaling
      cacheSvgInHardwareLayer={Platform.OS === 'android' ? true : undefined}
      cachePolicy="disk"
      contentFit="contain"
      priority={forced ? 'high' : 'low'}
      recyclingKey={`${imageRequestIdentity}:body-original`}
      source={diagnostic.source}
      style={StyleSheet.absoluteFill}
      transition={150}
      onDisplay={() => {
        if (activeAttemptIdRef.current !== lease.attemptId) return;
        diagnostic.displayed();
        lease.settle('displayed');
        onDisplay();
      }}
      onError={(error) => {
        if (activeAttemptIdRef.current !== lease.attemptId) return;
        diagnostic.failed(error);
        if (!onRequestError()) return;
        lease.settle('error');
        if (lease.attemptId === 'unmanaged') onTerminalFailure();
      }}
      onProgress={(event) => lease.progress(event.loaded)}
    />
  );
}

function useOriginalImageUpgrade(
  requestIdentity: string,
  originalSource: ImageURISource | null,
  imageDisplayed: boolean
) {
  const originalRequestIdentity = useMemo(() => originalImageDisplayIdentity(originalSource), [originalSource]);
  const displayRevision = useOriginalImageDisplayRevision(originalRequestIdentity);
  const upgradeEnabled = useOriginalImageUpgradeEnabled();
  const [forcedIdentity, setForcedIdentity] = useRecyclingState('', [requestIdentity]);
  const [displayedIdentity, setDisplayedIdentity] = useRecyclingState('', [requestIdentity]);
  const [failedOriginal, setFailedOriginal] = useRecyclingState({ identity: '', revision: -1 }, [requestIdentity]);
  const cachedArtifact =
    originalSource && displayRevision > 0 ? cachedCompatibleSvgArtifactForIdentity(originalRequestIdentity) : null;
  useEffect(() => {
    if (cachedArtifact) promoteCachedCompatibleSvgArtifact(originalRequestIdentity);
  }, [cachedArtifact, originalRequestIdentity]);
  const posterSource = cachedArtifact?.posterSource;
  const source = posterSource || originalSource;
  const identity = useMemo(
    () => (posterSource ? compatibleImageRequestIdentity(posterSource) : originalRequestIdentity),
    [originalRequestIdentity, posterSource]
  );
  const attempt = originalImageAttempt(identity, displayRevision, failedOriginal);
  const activeAttempt = useRef<string | null>(attempt.identity);
  useLayoutEffect(() => {
    activeAttempt.current = attempt.identity;
    return () => {
      activeAttempt.current = null;
    };
  }, [attempt.identity]);
  const forced = Boolean(originalRequestIdentity) && forcedIdentity === originalRequestIdentity;
  const displayed = Boolean(identity) && displayedIdentity === identity;
  const shouldLoad =
    source && !attempt.failed && (forced || (upgradeEnabled && (displayRevision > 0 || imageDisplayed)));
  const acceptsResult = () => activeAttempt.current === attempt.identity && displayedIdentity !== identity;
  return {
    displayed,
    force: () => {
      if (originalRequestIdentity) setForcedIdentity(originalRequestIdentity, true);
    },
    layer: shouldLoad ? (
      <ManagedOriginalImageLayer
        forced={forced}
        imageRequestIdentity={identity}
        requestIdentity={attempt.identity}
        source={source}
        onRequestError={acceptsResult}
        onDisplay={() => {
          if (!acceptsResult()) return;
          setDisplayedIdentity(identity, true);
          markOriginalImageDisplayed(originalRequestIdentity);
        }}
        onTerminalFailure={() => {
          if (acceptsResult()) setFailedOriginal({ identity, revision: displayRevision }, true);
        }}
      />
    ) : null
  };
}

function usePreviewImageLayout(
  {
    alignment,
    boundarySpacing,
    contentWidth: availableWidth,
    frameBackgroundColor,
    frameBorderColor,
    imageProps,
    imageSource,
    maxHeight
  }: PreviewImageBlockProps,
  dimensions?: CachedImageDimensions
) {
  const contentWidth = Math.max(1, availableWidth);
  const naturalDimensions = dimensions || { width: contentWidth, height: Math.round(contentWidth * 0.75) };
  const { height: _height, width: _width, ...naturalImageStyle } = StyleSheet.flatten(imageProps.style) || {};
  const imageState = useIMGElementStateWithCache({
    ...imageProps,
    cachedNaturalDimensions: naturalDimensions,
    contentWidth,
    height: undefined,
    source: imageSource,
    style: [naturalImageStyle, { resizeMode: 'contain', ...(maxHeight === undefined ? {} : { maxHeight }) }],
    width: undefined
  });
  const {
    width: _boxWidth,
    height: _boxHeight,
    ...containerStyle
  } = StyleSheet.flatten(imageState.containerStyle) || {};
  const sharedContainerStyle = [
    { flexDirection: 'row' as const, alignSelf: 'stretch' as const, justifyContent: alignment },
    containerStyle,
    boundarySpacing
  ];
  const imageStateFrameStyle = [
    {
      alignItems: 'center' as const,
      backgroundColor: frameBackgroundColor,
      borderColor: frameBorderColor,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center' as const,
      overflow: 'hidden' as const
    },
    imageState.dimensions
  ];
  return { imageState, sharedContainerStyle, imageStateFrameStyle, naturalDimensions };
}

function AdmittedPreviewImageBlock({
  bodyMediaLease,
  ...props
}: PreviewImageBlockProps & {
  bodyMediaLease: ReturnType<typeof useTopicBodyMediaLease>;
}) {
  const {
    attributes,
    displaySize,
    errorTextStyle,
    hasDestinationLink,
    imageProps,
    imageRequestIdentity: requestIdentity,
    imageSource,
    loadingColor,
    mediaContext,
    nodeSeekMediaUserAgent,
    onOpenImagePreview,
    originalUri,
    src
  } = props;
  const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
  const cacheKey = imageDisplayCacheIdentity(imageSource, requestIdentity);
  const bodyRequestIdentity = `${requestIdentity}\u0000attempt:${bodyMediaLease.attemptId}`;
  const originalSource = useMemo(() => {
    const cleanOriginalUri = normalizeImagePreviewUrl(originalUri);
    return cleanOriginalUri && cleanOriginalUri !== normalizeImagePreviewUrl(src)
      ? (imageSourceFromUrl(cleanOriginalUri, {
          baseSource: imageProps.source,
          mediaContext,
          nodeSeekUserAgent: nodeSeekMediaUserAgent,
          referrerPolicy
        }) as ImageURISource)
      : null;
  }, [imageProps.source, mediaContext, nodeSeekMediaUserAgent, originalUri, referrerPolicy, src]);
  const [loadedImage, setLoadedImage] = useRecyclingState<{
    dimensions: CachedImageDimensions | null;
    imageLoadIdentity: string;
    requestIdentity: string;
  } | null>(null, [requestIdentity]);
  const [displayedImageLoadIdentity, setDisplayedImageLoadIdentity] = useRecyclingState('', [requestIdentity]);
  const displayedIdentity = useCommittedRef(displayedImageLoadIdentity);
  const [failedRequestIdentity, setFailedRequestIdentity] = useRecyclingState('', [requestIdentity]);
  const handleTerminalFailure = useCallback(
    () => setFailedRequestIdentity(bodyRequestIdentity, true),
    [bodyRequestIdentity, setFailedRequestIdentity]
  );
  const {
    activeArtifact,
    activeSource: activeImageSource,
    diagnostic,
    handleError: handleImageError,
    isCurrent: isCurrentImageAttempt,
    isSettled: isImageAttemptSettled,
    settle: settleImageAttempt
  } = useCompatibleBodyImageArtifact({
    attemptIdentity: bodyRequestIdentity,
    onTerminalFailure: handleTerminalFailure,
    requestIdentity,
    source: imageSource
  });
  const imageLoadIdentity = `${bodyRequestIdentity}:${activeArtifact ? `compatible:${activeArtifact.posterRevision}` : 'native'}`;
  const imageVisualIdentity = `${requestIdentity}:${activeArtifact ? `compatible:${activeArtifact.posterRevision}` : 'native'}`;
  const attemptedImageSource = useImageSourceAttempt(activeImageSource, bodyMediaLease.attemptId);
  const activeLoadedImage =
    loadedImage?.requestIdentity === bodyRequestIdentity && loadedImage.imageLoadIdentity === imageLoadIdentity
      ? loadedImage
      : null;
  const measuredDimensions = activeLoadedImage?.dimensions || cachedImageDisplayDimensions(cacheKey);
  const { imageState, sharedContainerStyle, imageStateFrameStyle, naturalDimensions } = usePreviewImageLayout(
    props,
    measuredDimensions || displaySize
  );
  const handleImageLoad = useCallback(
    (event: ImageLoadEventData) => {
      if (!isCurrentImageAttempt() || (isImageAttemptSettled() && displayedIdentity.current !== imageLoadIdentity))
        return;
      diagnostic.loaded(event.cacheType);
      const width = Number(event.source.width);
      const height = Number(event.source.height);
      const dimensions =
        Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { height, width } : null;
      if (dimensions) rememberImageDisplayDimensions(cacheKey, dimensions);
      setLoadedImage(
        (current) =>
          current?.requestIdentity === bodyRequestIdentity &&
          current.imageLoadIdentity === imageLoadIdentity &&
          (!dimensions || (current.dimensions?.width === width && current.dimensions.height === height))
            ? current
            : { dimensions, imageLoadIdentity, requestIdentity: bodyRequestIdentity },
        // Another mounted image may have populated the shared cache without resizing this row.
        naturalDimensions.height === height && naturalDimensions.width === width
      );
    },
    [
      bodyRequestIdentity,
      cacheKey,
      diagnostic,
      displayedIdentity,
      imageLoadIdentity,
      isCurrentImageAttempt,
      isImageAttemptSettled,
      naturalDimensions.height,
      naturalDimensions.width,
      setLoadedImage
    ]
  );
  const handleImageDisplay = useCallback(() => {
    if (!isCurrentImageAttempt() || isImageAttemptSettled()) return;
    diagnostic.displayed();
    setDisplayedImageLoadIdentity(imageLoadIdentity, true);
  }, [diagnostic, imageLoadIdentity, isCurrentImageAttempt, isImageAttemptSettled, setDisplayedImageLoadIdentity]);
  const handleImageProgress = useCallback(
    (event: { loaded: number }) => {
      if (!isCurrentImageAttempt() || isImageAttemptSettled()) return;
      bodyMediaLease.progress(event.loaded);
    },
    [bodyMediaLease, isCurrentImageAttempt, isImageAttemptSettled]
  );
  const loadFailed = failedRequestIdentity === bodyRequestIdentity;
  const imageLoadingOverlayStyle = [StyleSheet.absoluteFill, imageStateFrameStyle];
  const imageDisplayed = Boolean(activeLoadedImage) && displayedImageLoadIdentity === imageLoadIdentity;
  const original = useOriginalImageUpgrade(requestIdentity, originalSource, imageDisplayed);
  useEffect(() => {
    if (!imageDisplayed || !settleImageAttempt()) return;
    bodyMediaLease.settle('displayed');
  }, [bodyMediaLease, imageDisplayed, settleImageAttempt]);
  useEffect(() => {
    if (loadFailed) bodyMediaLease.settle('error');
  }, [bodyMediaLease, loadFailed]);
  const frame = (
    <View
      testID="topic-image-frame"
      style={[{ borderRadius: readerRadii.content, overflow: 'hidden' as const }, imageState.dimensions]}
    >
      {!loadFailed ? (
        <ExpoImage
          allowDownscaling
          cacheSvgInHardwareLayer={Platform.OS === 'android' ? true : undefined}
          cachePolicy={activeArtifact?.noStore ? 'none' : 'disk'}
          contentFit="contain"
          priority="normal"
          recyclingKey={imageVisualIdentity}
          source={attemptedImageSource}
          style={[imageState.dimensions, imageState.type === 'success' ? imageState.imageStyle : null]}
          onDisplay={handleImageDisplay}
          onError={handleImageError}
          onLoad={handleImageLoad}
          onProgress={handleImageProgress}
        />
      ) : null}
      {original.layer}
      {!imageDisplayed && !loadFailed && !original.displayed ? (
        <View style={imageLoadingOverlayStyle}>
          <ActivityIndicator color={loadingColor} size="small" />
        </View>
      ) : loadFailed && !original.displayed ? (
        <View style={imageLoadingOverlayStyle}>
          <Text numberOfLines={2} style={errorTextStyle}>
            {imageState.alt || '图片加载失败'}
          </Text>
        </View>
      ) : null}
    </View>
  );
  if (hasDestinationLink) {
    return <View style={sharedContainerStyle}>{frame}</View>;
  }
  return (
    <ImagePreviewPressable
      accessibilityLabel={imageState.alt || '查看图片'}
      accessibilityRole="button"
      style={sharedContainerStyle}
      onPress={(event) => {
        event.stopPropagation?.();
        original.force();
        onOpenImagePreview(
          src,
          measuredDimensions,
          activeArtifact?.posterSource.uri,
          referrerPolicy,
          originalSource?.uri
        );
      }}
    >
      {frame}
    </ImagePreviewPressable>
  );
}

function PendingImageFrame({
  errorTextStyle,
  lease,
  style
}: {
  errorTextStyle: StyleProp<TextStyle>;
  lease: ReturnType<typeof useTopicBodyMediaLease>;
  style: StyleProp<ViewStyle>;
}) {
  if (!lease.failure) return <View testID="topic-image-idle" style={style} />;
  return (
    <Pressable
      accessibilityLabel="图片加载失败，点按重试"
      accessibilityRole="button"
      style={style}
      onPress={lease.retry}
    >
      <Text numberOfLines={2} style={errorTextStyle}>
        图片加载失败，点按重试
      </Text>
    </Pressable>
  );
}

function PendingPreviewImageBlock({
  lease,
  ...props
}: PreviewImageBlockProps & {
  lease: ReturnType<typeof useTopicBodyMediaLease>;
}) {
  const dimensions =
    cachedImageDisplayDimensions(imageDisplayCacheIdentity(props.imageSource, props.imageRequestIdentity)) ||
    props.displaySize;
  const { sharedContainerStyle, imageStateFrameStyle } = usePreviewImageLayout(props, dimensions);
  return (
    <View style={sharedContainerStyle}>
      <PendingImageFrame errorTextStyle={props.errorTextStyle} lease={lease} style={imageStateFrameStyle} />
    </View>
  );
}

function PreviewImageBlock(props: PreviewImageBlockProps) {
  return props.mediaContext.contentSource === 'linuxdo' && isLinuxDoPacketCover(props.src) ? (
    <PacketPreviewImageBlock {...props} />
  ) : (
    <OrdinaryPreviewImageBlock {...props} />
  );
}

function OrdinaryPreviewImageBlock(props: PreviewImageBlockProps) {
  const bodyMediaLease = useTopicBodyMediaLease({ kind: 'base', requestIdentity: props.imageRequestIdentity });
  return bodyMediaLease.admitted ? (
    <AdmittedPreviewImageBlock {...props} bodyMediaLease={bodyMediaLease} />
  ) : (
    <PendingPreviewImageBlock {...props} lease={bodyMediaLease} />
  );
}

function PacketPreviewImageBlock(props: PreviewImageBlockProps) {
  const viewer = useContext(LinuxDoPacketViewer);
  const revision = useLinuxDoPacketRevision(props.src);
  const [packetRevision, setPacketRevision] = useState(() => ({ seen: revision, lease: revision }));
  const imageIdentity = props.imageRequestIdentity;
  const requestIdentity = JSON.stringify([imageIdentity, viewer.scope, viewer.username, packetRevision.lease]);
  const bodyMediaLease = useTopicBodyMediaLease({ kind: 'base', requestIdentity, enabled: viewer.active });
  if (revision !== packetRevision.seen) {
    // Mounted covers refresh in place. A failed or deferred cover needs a fresh request.
    setPacketRevision({
      seen: revision,
      lease: bodyMediaLease.admitted ? packetRevision.lease : revision
    });
  }
  const contentWidth = Math.max(1, props.contentWidth);
  const cacheKey = imageDisplayCacheIdentity(props.imageSource, imageIdentity);
  const cachedDimensions = cachedImageDisplayDimensions(cacheKey);
  const sourceDimensions = cachedDimensions || props.displaySize;
  const naturalDimensions = sourceDimensions || { height: contentWidth * 0.75, width: contentWidth };
  const scale = Math.min(
    1,
    contentWidth / naturalDimensions.width,
    (props.maxHeight ?? Infinity) / naturalDimensions.height
  );
  const dimensions = sourceDimensions
    ? {
        height: Math.max(1, Math.round(naturalDimensions.height * scale)),
        width: naturalDimensions.width * scale
      }
    : { height: Math.round(naturalDimensions.height * scale), width: naturalDimensions.width * scale };
  if (bodyMediaLease.admitted) {
    const cover = (
      <LinuxDoPacketCover
        key={bodyMediaLease.attemptId}
        cover={props.src}
        dimensions={dimensions}
        settle={bodyMediaLease.settle}
      />
    );
    return props.hasDestinationLink ? (
      <View style={[{ alignSelf: props.alignment }, props.boundarySpacing]}>{cover}</View>
    ) : (
      <ImagePreviewPressable
        accessibilityRole="button"
        accessibilityLabel={props.attributes.alt || '查看红包封面'}
        style={[{ alignSelf: props.alignment }, props.boundarySpacing]}
        onPress={(event) => {
          event.stopPropagation?.();
          props.onOpenImagePreview(
            props.src,
            dimensions,
            undefined,
            normalizeMediaReferrerPolicy(props.attributes.referrerpolicy),
            props.originalUri
          );
        }}
      >
        {cover}
      </ImagePreviewPressable>
    );
  }
  const frameStyle = [
    {
      alignItems: 'center' as const,
      alignSelf: props.alignment,
      backgroundColor: props.frameBackgroundColor,
      borderColor: props.frameBorderColor,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center' as const,
      overflow: 'hidden' as const
    },
    dimensions,
    props.boundarySpacing
  ];
  return <PendingImageFrame errorTextStyle={props.errorTextStyle} lease={bodyMediaLease} style={frameStyle} />;
}

function useInlineImageDimensions(cacheKey: string, requestIdentity: string) {
  const [dimensions, setDimensions] = useRecyclingState<CachedImageDimensions | null>(
    () => cachedImageDisplayDimensions(cacheKey) || null,
    [requestIdentity]
  );
  const measure = useCallback(
    (event: ImageLoadEvent) => {
      const source = event.nativeEvent?.source;
      const width = Number(source?.width);
      const height = Number(source?.height);
      if (!(width > 0 && height > 0)) return;
      const measured = { height, width };
      rememberImageDisplayDimensions(cacheKey, measured);
      setDimensions((current) => (current?.height === height && current.width === width ? current : measured));
    },
    [cacheKey, setDimensions]
  );
  return [dimensions, measure] as const;
}

function ManagedSemanticInlineForumImage({
  accessibilityLabel,
  attributes,
  contentWidth,
  fallbackTextStyle,
  lineHeight,
  onPress,
  scale,
  source
}: {
  accessibilityLabel?: string;
  attributes: Record<string, string | undefined>;
  contentWidth: number;
  fallbackTextStyle: StyleProp<TextStyle>;
  lineHeight?: number;
  onPress?: () => void;
  scale: number;
  source: ImageURISource;
}) {
  const requestIdentity = useMemo(() => compatibleImageRequestIdentity(source), [source]);
  const cacheKey = imageDisplayCacheIdentity(source, requestIdentity);
  const lease = useTopicBodyMediaLease({ kind: 'inline', requestIdentity });
  const [naturalDimensions, measure] = useInlineImageDimensions(cacheKey, requestIdentity);
  const eventIdentity = lease.attemptId === 'unmanaged' ? requestIdentity : lease.attemptId;
  const requestGeneration = useMemo(() => `wz-inline-attempt-${stableImageRequestKey(eventIdentity)}`, [eventIdentity]);
  const currentRequest = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentRequest.current = lease.admitted ? eventIdentity : null;
    return () => {
      currentRequest.current = null;
    };
  }, [eventIdentity, lease.admitted]);
  const accepts = (event: unknown) =>
    currentRequest.current === eventIdentity && isInlineImageRequestEvent(event, requestGeneration);
  const nativeSource = useMemo(
    () => ({ ...source, uri: inlineFrescoSourceUri(source.uri, requestIdentity) }),
    [requestIdentity, source]
  );
  const diagnostic = useImageLoadDiagnostics(nativeSource, lease.attemptId, 'fresco', lease.admitted);
  if (lease.failure) {
    return (
      <Text
        accessibilityLabel="图片加载失败，点按重试"
        accessibilityRole="button"
        style={fallbackTextStyle}
        onPress={(event) => {
          event.stopPropagation?.();
          lease.retry();
        }}
      >
        图片加载失败，点按重试
      </Text>
    );
  }
  const attachmentSize = inlineForumImageAttachmentSize(
    attributes,
    scale,
    contentWidth,
    naturalDimensions || undefined
  );
  const image = (
    <NativeImage
      {...{ internal_analyticTag: requestGeneration }}
      key={lease.attachmentKey}
      testID={lease.admitted ? 'topic-inline-image' : 'topic-inline-image-waiting'}
      resizeMode="contain"
      source={lease.admitted ? diagnostic.source : undefined}
      style={attachmentSize}
      onError={
        lease.admitted
          ? (event) => {
              if (!accepts(event)) return;
              diagnostic.failed(event);
              lease.settle('error');
            }
          : undefined
      }
      onLoad={
        lease.admitted
          ? (event) => {
              if (!accepts(event)) return;
              diagnostic.displayed();
              if (!isInlineForumImage(attributes) || isBoundedInlineForumImage(attributes)) {
                measure(event);
              }
              lease.settle('displayed');
            }
          : undefined
      }
      onProgress={
        lease.admitted
          ? (event) => {
              if (!accepts(event)) return;
              lease.progress(event.nativeEvent.loaded);
            }
          : undefined
      }
    />
  );
  const attachmentStyle = [attachmentSize, inlineForumImageAlignmentStyle(attributes, scale, lineHeight)];
  return onPress ? (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      style={attachmentStyle}
      testID="topic-inline-image-attachment"
      onPress={(event) => {
        event.stopPropagation?.();
        onPress();
      }}
    >
      {image}
    </Pressable>
  ) : (
    <View style={attachmentStyle} testID="topic-inline-image-attachment">
      {image}
    </View>
  );
}

function ManagedMixedForumImage({
  accessibilityLabel,
  attributes,
  contentWidth: availableContentWidth,
  errorTextStyle,
  frameBackgroundColor,
  frameBorderColor,
  loadingColor,
  onOpenImagePreview,
  originalSource,
  referrerPolicy,
  scale,
  source,
  src
}: {
  accessibilityLabel: string;
  attributes: Record<string, string | undefined>;
  contentWidth: number;
  errorTextStyle: StyleProp<TextStyle>;
  frameBackgroundColor: string;
  frameBorderColor: string;
  loadingColor: string;
  onOpenImagePreview: OpenImagePreview;
  originalSource: ImageURISource | null;
  referrerPolicy?: MediaReferrerPolicy;
  scale: number;
  source: ImageURISource;
  src: string;
}) {
  const requestIdentity = useMemo(() => compatibleImageRequestIdentity(source), [source]);
  const cacheKey = imageDisplayCacheIdentity(source, requestIdentity);
  const lease = useTopicBodyMediaLease({ kind: 'inline', requestIdentity });
  const attemptIdentity = `${requestIdentity}\u0000attempt:${lease.attemptId}`;
  const [naturalDimensions, measure] = useInlineImageDimensions(cacheKey, requestIdentity);
  const [displayedImageIdentity, setDisplayedImageIdentity] = useRecyclingState('', [requestIdentity]);
  const [failedAttemptIdentity, setFailedAttemptIdentity] = useRecyclingState('', [requestIdentity]);
  const handleTerminalFailure = useCallback(
    () => setFailedAttemptIdentity(attemptIdentity, true),
    [attemptIdentity, setFailedAttemptIdentity]
  );
  const { activeArtifact, activeSource, diagnostic, handleError, isCurrent, isSettled, settle } =
    useCompatibleBodyImageArtifact({
      attemptIdentity,
      enabled: lease.admitted,
      imageConsumer: 'fresco',
      onTerminalFailure: handleTerminalFailure,
      requestIdentity,
      source
    });
  const imageVisualIdentity = `${requestIdentity}:${activeArtifact ? `compatible:${activeArtifact.posterRevision}` : 'native'}`;
  const requestGeneration = useMemo(
    () => `wz-inline-attempt-${stableImageRequestKey(`${lease.attemptId}:${imageVisualIdentity}`)}`,
    [imageVisualIdentity, lease.attemptId]
  );
  const nativeSource = useMemo(
    () => ({ ...activeSource, uri: inlineFrescoSourceUri(activeSource.uri, requestIdentity) }),
    [activeSource, requestIdentity]
  );
  const contentWidth = Math.max(1, availableContentWidth);
  const dimensions = inlineForumImageAttachmentSize(attributes, scale, contentWidth, naturalDimensions || undefined);
  const imageDisplayed = displayedImageIdentity === imageVisualIdentity;
  const loadFailed = failedAttemptIdentity === attemptIdentity || Boolean(lease.failure);
  useEffect(() => {
    if (failedAttemptIdentity === attemptIdentity) lease.settle('error');
  }, [attemptIdentity, failedAttemptIdentity, lease]);
  const original = useOriginalImageUpgrade(requestIdentity, originalSource, imageDisplayed);
  const frameStyle = [
    {
      backgroundColor: frameBackgroundColor,
      borderColor: frameBorderColor,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden' as const,
      position: 'relative' as const
    },
    dimensions
  ];
  if (loadFailed) {
    return (
      <Pressable
        accessibilityLabel="图片加载失败，点按重试"
        accessibilityRole="button"
        style={frameStyle}
        testID="topic-inline-image-attachment"
        onPress={(event) => {
          event.stopPropagation?.();
          lease.retry();
        }}
      >
        <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <Text numberOfLines={2} style={errorTextStyle}>
            图片加载失败，点按重试
          </Text>
        </View>
      </Pressable>
    );
  }
  return (
    <ImagePreviewPressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      style={frameStyle}
      testID="topic-inline-image-attachment"
      onPress={(event) => {
        event.stopPropagation?.();
        original.force();
        const displaySize = naturalDimensions || cachedImageDisplayDimensions(cacheKey) || undefined;
        onOpenImagePreview(src, displaySize, activeArtifact?.posterSource.uri, referrerPolicy, originalSource?.uri);
      }}
    >
      <NativeImage
        {...{ internal_analyticTag: requestGeneration }}
        key={`${lease.attachmentKey}:${activeArtifact?.posterRevision || 'native'}`}
        testID={lease.admitted ? 'topic-inline-image' : 'topic-inline-image-waiting'}
        resizeMode="contain"
        source={lease.admitted ? nativeSource : undefined}
        style={dimensions}
        onError={
          lease.admitted
            ? (event) => {
                if (!isInlineImageRequestEvent(event, requestGeneration)) return;
                handleError(event);
              }
            : undefined
        }
        onLoad={
          lease.admitted
            ? (event) => {
                if (!isInlineImageRequestEvent(event, requestGeneration) || !isCurrent() || isSettled()) return;
                diagnostic.displayed();
                measure(event);
                setDisplayedImageIdentity(imageVisualIdentity, true);
                if (settle()) lease.settle('displayed');
              }
            : undefined
        }
        onProgress={
          lease.admitted
            ? (event) => {
                if (!isInlineImageRequestEvent(event, requestGeneration) || !isCurrent() || isSettled()) return;
                lease.progress(event.nativeEvent.loaded);
              }
            : undefined
        }
      />
      {original.layer}
      {lease.admitted && !imageDisplayed && !original.displayed ? (
        <View
          style={[
            StyleSheet.absoluteFill,
            { alignItems: 'center', backgroundColor: frameBackgroundColor, justifyContent: 'center' }
          ]}
        >
          <ActivityIndicator color={loadingColor} size="small" />
        </View>
      ) : null}
    </ImagePreviewPressable>
  );
}

function isInlineImageRequestEvent(event: unknown, requestGeneration: string) {
  return (
    (event as { nativeEvent?: { requestGeneration?: unknown } } | null)?.nativeEvent?.requestGeneration ===
    requestGeneration
  );
}

function inlineFrescoSourceUri(uri: string | undefined, requestIdentity: string) {
  if (!uri || !/^https?:\/\//i.test(uri)) return uri;
  return `${uri.split('#', 1)[0]}#wz-inline-${stableImageRequestKey(requestIdentity)}`;
}

export function createPreviewRenderers({
  htmlBaseStyle,
  htmlRendererStyles,
  mediaContext,
  nodeSeekMediaUserAgent,
  onOpenImagePreview,
  settings,
  theme
}: {
  htmlBaseStyle: { lineHeight?: number };
  htmlRendererStyles: ReturnType<typeof createHtmlRendererStyles>;
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  onOpenImagePreview: OpenImagePreview;
  settings: Pick<ReaderSettings, 'fontScale'>;
  theme: ReaderTheme;
}): HtmlRenderers {
  const PreviewImageRenderer: CustomBlockRenderer = (props) => {
    const hasDestinationLink = useContext(PictureDestinationContext);
    const continuationSpacing = useContentBoundarySpacing(props.tnode);
    const maxHeight = useContentImageMaxHeight();
    const contentWidth = useForumContentWidth();
    const imageProps = useIMGElementProps(props);
    const attributes = props.tnode.attributes;
    const boundarySpacing =
      maxHeight !== undefined
        ? { marginBottom: 0, marginTop: 0 }
        : attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE] === 'standalone'
          ? STANDALONE_IMAGE_SPACING
          : continuationSpacing;
    const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
    const inlineSrc = attributes.src || (typeof imageProps.source.uri === 'string' ? imageProps.source.uri : '');
    if (isInlineForumImage(attributes)) {
      if (!inlineSrc) {
        return (
          <Text style={htmlRendererStyles.inlineForumImageText}>{attributes.alt || attributes.title || '图片'}</Text>
        );
      }
      return (
        <ManagedSemanticInlineForumImage
          attributes={attributes}
          contentWidth={contentWidth}
          fallbackTextStyle={htmlRendererStyles.inlineForumImageText}
          lineHeight={htmlBaseStyle.lineHeight}
          scale={settings.fontScale}
          source={
            imageSourceFromUrl(inlineSrc, {
              mediaContext,
              nodeSeekUserAgent: nodeSeekMediaUserAgent,
              referrerPolicy
            }) as ImageURISource
          }
        />
      );
    }
    const displaySource = selectImageDisplaySource(attributes, contentWidth, PixelRatio.get());
    if (!displaySource) {
      return (
        <Text style={htmlRendererStyles.inlineForumImageText}>{attributes.alt || attributes.title || '图片'}</Text>
      );
    }
    const src = displaySource.uri;
    const originalUri = selectImageOriginalSource(attributes) || src;
    const picture = props.tnode.parent?.tagName === 'picture' ? props.tnode.parent : undefined;
    const imageSource = imageSourceFromUrl(src, {
      baseSource: imageProps.source,
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    }) as ImageURISource;
    const imageRequestIdentity = compatibleImageRequestIdentity(imageSource);
    return (
      <PreviewImageBlock
        key={imageRequestIdentity}
        alignment={maxHeight === undefined ? forumImageRowAlignment(props.tnode) : 'center'}
        attributes={attributes}
        boundarySpacing={boundarySpacing}
        contentWidth={
          picture && displaySource.displaySize ? Math.min(contentWidth, displaySource.displaySize.width) : contentWidth
        }
        displaySize={displaySource.displaySize}
        errorTextStyle={htmlRendererStyles.inlineForumImageText}
        frameBackgroundColor={theme.surface2}
        frameBorderColor={theme.line}
        hasDestinationLink={hasDestinationLink}
        imageProps={imageProps}
        imageRequestIdentity={imageRequestIdentity}
        imageSource={imageSource}
        loadingColor={theme.primary}
        maxHeight={maxHeight}
        mediaContext={mediaContext}
        nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
        onOpenImagePreview={onOpenImagePreview}
        originalUri={originalUri}
        src={src}
      />
    );
  };

  const InlineForumImageRenderer: CustomTextualRenderer = (props) => {
    const contentWidth = useForumContentWidth();
    const attributes = (props.tnode as unknown as { attributes?: Record<string, string | undefined> }).attributes || {};
    const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
    const src = attributes.src || '';
    const label = attributes.alt || attributes.title || '';
    if (!src) {
      return <Text style={htmlRendererStyles.inlineForumImageText}>{label || '图片'}</Text>;
    }
    const semanticInlineImage = isInlineForumImage(attributes);
    const displaySource = semanticInlineImage
      ? { uri: src }
      : selectImageDisplaySource(attributes, contentWidth, PixelRatio.get());
    if (!displaySource) {
      return <Text style={htmlRendererStyles.inlineForumImageText}>{label || '图片'}</Text>;
    }
    const displayUri = displaySource.uri;
    const imageSource = imageSourceFromUrl(displayUri, {
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    }) as ImageURISource;
    if (semanticInlineImage) {
      return (
        <ManagedSemanticInlineForumImage
          attributes={attributes}
          contentWidth={contentWidth}
          fallbackTextStyle={htmlRendererStyles.inlineForumImageText}
          lineHeight={htmlBaseStyle.lineHeight}
          scale={settings.fontScale}
          source={imageSource}
        />
      );
    }
    const originalUri = selectImageOriginalSource(attributes) || displayUri;
    const originalSource =
      normalizeImagePreviewUrl(originalUri) !== normalizeImagePreviewUrl(displayUri)
        ? (imageSourceFromUrl(originalUri, {
            baseSource: imageSource,
            mediaContext,
            nodeSeekUserAgent: nodeSeekMediaUserAgent,
            referrerPolicy
          }) as ImageURISource)
        : null;
    return (
      <ManagedMixedForumImage
        accessibilityLabel={label || '查看图片'}
        attributes={attributes}
        contentWidth={contentWidth}
        errorTextStyle={htmlRendererStyles.inlineForumImageText}
        frameBackgroundColor={theme.surface2}
        frameBorderColor={theme.line}
        loadingColor={theme.primary}
        onOpenImagePreview={onOpenImagePreview}
        originalSource={originalSource}
        referrerPolicy={referrerPolicy}
        scale={settings.fontScale}
        source={imageSource}
        src={displayUri}
      />
    );
  };
  return {
    img: PreviewImageRenderer,
    [INLINE_FORUM_IMAGE_TAG]: InlineForumImageRenderer
  };
}

function forumImageRowAlignment(tnode: unknown): 'center' | 'flex-end' | 'flex-start' {
  const textAlign = (tnode as { styles?: { nativeBlockFlow?: { textAlign?: unknown } } } | null)?.styles
    ?.nativeBlockFlow?.textAlign;
  if (textAlign === 'center') return 'center';
  if (textAlign === 'right' || textAlign === 'end') return 'flex-end';
  return 'flex-start';
}
