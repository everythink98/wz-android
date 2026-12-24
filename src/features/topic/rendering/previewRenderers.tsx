import { centered } from '@/ui/theme/layout';
import { ActivityIndicator } from 'react-native-paper';
import { TerminalImageResult, TerminalImageLayer } from './TerminalImagePanel';
import { CircleAlert, RotateCw } from 'lucide-react-native';
import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import {
  DeviceEventEmitter,
  Image as NativeImage,
  PixelRatio,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ImageLoadEvent,
  type ImageProps,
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
  selectRenderedForumImage,
  type ImageDisplaySize,
  type OpenImagePreview
} from '@/platform/media/imagePreviewCatalog';
import { INLINE_FORUM_IMAGE_TAG, parseForumImageDimension } from '@/domain/forum/forumContentMedia';
import {
  inlineExpressionNeedsDimensions,
  inlineForumImageAlignmentStyle,
  inlineForumImageAttachmentSize
} from '@/platform/media/inlineMedia';
import { readerRadii, type ReaderTheme } from '@/ui/theme/tokens';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import { LinuxDoPacketCover, LinuxDoPacketViewer, useLinuxDoPacketRevision } from '@/ui/content/LinuxDoPacketCover';
import type { HtmlRenderers } from './types';
import { createHtmlRendererStyles } from './htmlStyles';
import { forumImageRowAlignment, useContentImageSpacing, useContentImageSizing } from './TopicContentPresentation';
import {
  cachedCompatibleSvgArtifactForIdentity,
  compatibleImageRequestIdentity,
  nativeSvgAnimationUri,
  promoteCachedCompatibleSvgArtifact,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster,
  stableImageRequestKey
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
  forumBlockImageDisplaySize,
  rememberImageDisplayDimensions,
  type CachedImageDimensions
} from '@/platform/media/imageDisplayDimensions';
import { useTopicBodyMediaLease } from '../media/TopicBodyMediaCoordinator';
import { TopicSvgOverlay } from '../media/TopicSvgOverlay';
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

type ImageLease = ReturnType<typeof useTopicBodyMediaLease>;

// The session + trace identify one native transfer, including retries of the same URL.
// A header can size its own frame, but only a successful decode may populate the shared cache.
function useImageHeaderDimensions(request: ReturnType<typeof useImageLoadDiagnostics>['nativeRequest']) {
  const [dimensions, setDimensions] = useRecyclingState<CachedImageDimensions | undefined>(undefined, [request]);
  useLayoutEffect(() => {
    if (!request) return;
    const subscription = DeviceEventEmitter.addListener(
      'forumImageDimensions',
      ({ sessionId, traceId, height, width }) => {
        if (sessionId !== request.sessionId || traceId !== request.traceId) return;
        if (Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0) {
          setDimensions((previous) => previous ?? { height, width });
        }
      }
    );
    return () => subscription.remove();
  }, [request, setDimensions]);
  return dimensions;
}

function useBodyImageAttempt({
  lease,
  imageConsumer,
  requestIdentity,
  source
}: {
  lease: ImageLease;
  imageConsumer: 'fresco' | 'glide';
  requestIdentity: string;
  source: ImageURISource;
}) {
  const attemptIdentity = `${requestIdentity}\u0000attempt:${lease.attemptId}`;
  const [failedAttempt, setFailedAttempt] = useRecyclingState('', [requestIdentity]);
  const failed = failedAttempt === attemptIdentity;
  useEffect(() => {
    if (failed) lease.settle('error');
  }, [failed, lease]);
  const permittedAttempt = lease.admitted ? attemptIdentity : null;
  const [consumption, setConsumption] = useRecyclingState(
    () => (permittedAttempt === null ? null : new AbortController()),
    [permittedAttempt]
  );
  const resetConsumption = useCommittedRef(setConsumption);
  const settledAttemptIdentityRef = useRef('');
  const posterRefreshIdentityRef = useRef('');
  // Sharing may populate the cache after display. Only this attempt's own recovery can replace its source.
  const [activeArtifact, setArtifact] = useRecyclingState(
    () => (permittedAttempt ? cachedCompatibleSvgArtifactForIdentity(requestIdentity) : null),
    [permittedAttempt]
  );
  useEffect(() => {
    if (activeArtifact) promoteCachedCompatibleSvgArtifact(requestIdentity);
  }, [activeArtifact, requestIdentity]);
  const diagnostic = useImageLoadDiagnostics(
    activeArtifact?.posterSource || source,
    attemptIdentity,
    imageConsumer,
    lease.admitted,
    source.uri
  );
  useLayoutEffect(() => {
    if (!consumption) return;
    if (consumption.signal.aborted) {
      resetConsumption.current(new AbortController(), true);
      return;
    }
    return () => consumption.abort();
  }, [consumption, resetConsumption]);
  const isCurrent = useCallback(
    (allowSettled = false) =>
      consumption !== null &&
      !consumption.signal.aborted &&
      (allowSettled || settledAttemptIdentityRef.current !== attemptIdentity),
    [consumption, attemptIdentity]
  );
  const settle = useCallback(() => {
    if (!isCurrent()) return false;
    settledAttemptIdentityRef.current = attemptIdentity;
    return true;
  }, [attemptIdentity, isCurrent]);
  const handleError = useCallback(
    (error?: unknown) => {
      if (!consumption || !isCurrent()) return;
      diagnostic.failed(error);
      function fail() {
        if (settle()) setFailedAttempt(attemptIdentity, true);
      }
      if (activeArtifact) {
        if (posterRefreshIdentityRef.current === attemptIdentity) return fail();
        posterRefreshIdentityRef.current = attemptIdentity;
      }
      const { signal } = consumption;
      async function recover() {
        try {
          const next = activeArtifact
            ? await refreshCompatibleSvgPoster(activeArtifact, { signal })
            : await recoverCompatibleSvgArtifact(diagnostic.source, { signal });
          if (!isCurrent()) return;
          if (next) setArtifact(next, true);
          else fail();
        } catch {
          fail();
        }
      }
      void recover();
    },
    [activeArtifact, attemptIdentity, consumption, diagnostic, isCurrent, setArtifact, setFailedAttempt, settle]
  );
  const variant = activeArtifact ? `compatible:${activeArtifact.posterRevision}` : 'native';
  return {
    activeArtifact,
    activeSource: diagnostic.source,
    failed,
    imageLoadIdentity: `${attemptIdentity}:${variant}`,
    imageVisualIdentity: `${requestIdentity}:${variant}`,
    diagnostic,
    handleError,
    isCurrent,
    settle
  };
}

type PreviewImageRequest = {
  attributes: Record<string, string | undefined>;
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  onOpenImagePreview: OpenImagePreview;
  originalUri: string;
  src: string;
};

type PreviewImageBlockProps = PreviewImageRequest & {
  alignment: 'center' | 'flex-end' | 'flex-start';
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
  mediaGroup?: boolean;
};

function decodedDimensions({ source }: ImageLoadEventData) {
  const width = Number(source.width);
  const height = Number(source.height);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { height, width } : null;
}

function sameDimensions(a: CachedImageDimensions, b?: CachedImageDimensions | null) {
  return a.width === b?.width && a.height === b.height;
}

type OriginalDisplay = {
  attemptId: string;
  animationUri?: string;
  priority: 'user' | 'upgrade';
  dimensions?: CachedImageDimensions;
};

function ManagedOriginalImageLayer({
  hidden,
  children,
  display,
  forced,
  imageRequestIdentity,
  onDisplay,
  onTerminalFailure,
  originalRequestIdentity,
  source
}: {
  hidden: boolean;
  children: ReactNode;
  display: OriginalDisplay | null;
  forced: boolean;
  imageRequestIdentity: string;
  onDisplay: (display: OriginalDisplay | null) => void;
  onTerminalFailure: () => void;
  originalRequestIdentity: string;
  source: ImageURISource;
}) {
  // Tapping an already displayed original must not replace its successful lease.
  const priority = display?.priority ?? (forced ? 'user' : 'upgrade');
  const lease = useTopicBodyMediaLease({ kind: 'original', priority, requestIdentity: imageRequestIdentity });
  const displayed = lease.admitted && display?.attemptId === lease.attemptId;
  const attempt = useOriginalAttempt(lease.admitted ? lease.attemptId : null, priority, onDisplay);
  useLayoutEffect(() => {
    if (display && !displayed) onDisplay(null);
  }, [display, displayed, onDisplay]);
  useEffect(() => {
    if (lease.failure) onTerminalFailure();
  }, [lease.failure, onTerminalFailure]);
  const attemptedSource = useImageSourceAttempt(source, lease.attemptId);
  const diagnostic = useImageLoadDiagnostics(attemptedSource, lease.attemptId, 'glide', lease.admitted);
  if (!lease.admitted) return children;
  return (
    <>
      <ExpoImage
        testID="topic-image-original"
        nativeID={displayed && hidden ? 'topic-svg-poster' : undefined}
        collectSvgAnimation
        allowDownscaling
        cachePolicy="disk"
        contentFit="contain"
        priority={priority === 'user' ? 'high' : 'low'}
        recyclingKey={`${imageRequestIdentity}:body-original`}
        source={diagnostic.source}
        style={[StyleSheet.absoluteFill, (!displayed || hidden) && { opacity: 0 }]}
        onLoad={(event) => {
          if (!attempt.loaded(decodedDimensions(event), nativeSvgAnimationUri(event.source))) return;
          diagnostic.loaded(event.cacheType);
        }}
        onDisplay={() => {
          if (!attempt.settle('displayed')) return;
          diagnostic.displayed();
          lease.settle('displayed');
          markOriginalImageDisplayed(originalRequestIdentity);
        }}
        onError={(error) => {
          if (!attempt.settle('failed')) return;
          diagnostic.failed(error);
          lease.settle('error');
          if (lease.attemptId === 'unmanaged') onTerminalFailure();
        }}
        onProgress={(event) => lease.progress(event.loaded)}
      />
      {!displayed && children}
    </>
  );
}

// The native decoder and view may notify in either order. Only the current
// displayed attempt owns the frame, including when its dimensions arrive late.
function useOriginalAttempt(
  attemptId: string | null,
  priority: OriginalDisplay['priority'],
  onDisplay: (display: OriginalDisplay) => void
) {
  const current = useRef<{
    id: string;
    phase: 'pending' | 'displayed' | 'failed';
    animationUri?: string;
    dimensions?: CachedImageDimensions;
  } | null>(null);
  useLayoutEffect(() => {
    current.current = attemptId ? { id: attemptId, phase: 'pending' } : null;
    return () => {
      current.current = null;
    };
  }, [attemptId]);
  return {
    loaded: (dimensions: CachedImageDimensions | null, animationUri?: string) => {
      const attempt = current.current;
      if (!attempt || attempt.id !== attemptId || attempt.phase === 'failed') return false;
      if (animationUri === attempt.animationUri && (!dimensions || sameDimensions(dimensions, attempt.dimensions))) {
        return true;
      }
      if (dimensions) attempt.dimensions = dimensions;
      attempt.animationUri = animationUri;
      if (attempt.phase === 'displayed')
        onDisplay({ attemptId, priority, dimensions: attempt.dimensions, animationUri });
      return true;
    },
    settle: (phase: 'displayed' | 'failed') => {
      const attempt = current.current;
      if (!attempt || attempt.id !== attemptId || attempt.phase !== 'pending') return false;
      attempt.phase = phase;
      if (phase === 'displayed')
        onDisplay({ attemptId, priority, dimensions: attempt.dimensions, animationUri: attempt.animationUri });
      return true;
    }
  };
}

function useActiveImageIdentity(identity: string | null) {
  const ref = useRef(identity);
  useLayoutEffect(() => {
    ref.current = identity;
    return () => {
      ref.current = null;
    };
  }, [identity]);
  return { isCurrent: () => identity !== null && ref.current === identity };
}

function useOriginalImageUpgrade(
  {
    attributes,
    mediaContext,
    nodeSeekMediaUserAgent,
    onOpenImagePreview,
    originalUri,
    src,
    contentWidth,
    maxHeight,
    scale
  }: PreviewImageRequest & { contentWidth: number; maxHeight?: number; scale?: number },
  requestIdentity: string,
  baseSource: unknown,
  imageDisplayed: boolean,
  previewDimensions?: CachedImageDimensions
) {
  const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
  const originalSource = useMemo(() => {
    const uri = normalizeImagePreviewUrl(originalUri);
    if (!uri || uri === normalizeImagePreviewUrl(src)) return null;
    return imageSourceFromUrl(uri, {
      baseSource,
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    }) as ImageURISource;
  }, [baseSource, mediaContext, nodeSeekMediaUserAgent, originalUri, referrerPolicy, src]);
  const originalRequestIdentity = useMemo(() => originalImageDisplayIdentity(originalSource), [originalSource]);
  const displayRevision = useOriginalImageDisplayRevision(originalRequestIdentity);
  const upgradeEnabled = useOriginalImageUpgradeEnabled();
  const [forced, setForced] = useRecyclingState(false, [requestIdentity, originalRequestIdentity]);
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
  const [failedRevision, setFailedRevision] = useRecyclingState<number | null>(null, [requestIdentity, identity]);
  const available = source !== null && (failedRevision === null || displayRevision > failedRevision);
  const active = available && (forced || (upgradeEnabled && (displayRevision > 0 || imageDisplayed)));
  const [display, setDisplay] = useRecyclingState<OriginalDisplay | null>(null, [
    requestIdentity,
    active ? identity : null
  ]);
  const dimensions =
    cachedArtifact?.dimensions ??
    display?.dimensions ??
    (available && displayRevision > 0 ? cachedImageDisplayDimensions(identity) : undefined);
  const onDisplay = useCallback(
    (next: OriginalDisplay | null) => {
      // The viewport can release the original. Retain its geometry under its own
      // identity, since different originals may share the same preview.
      const measured = cachedArtifact?.dimensions ?? next?.dimensions;
      const previous = dimensions ?? previewDimensions;
      if (measured) rememberImageDisplayDimensions(identity, measured);
      // A higher resolution can still fit the exact same row. Only a change
      // to the rendered frame requires a parent layout.
      const fit = (size: CachedImageDimensions) =>
        scale === undefined
          ? forumBlockImageDisplaySize(attributes, size, contentWidth, maxHeight)
          : inlineForumImageAttachmentSize(attributes, scale, contentWidth, size);
      const before = previous && fit(previous);
      const after = measured && fit(measured);
      setDisplay(next, !after || sameDimensions(after, before));
    },
    [attributes, cachedArtifact, contentWidth, dimensions, identity, maxHeight, previewDimensions, scale, setDisplay]
  );
  return {
    active,
    display,
    animationUri: display && cachedArtifact?.animated ? cachedArtifact.documentDataUri : display?.animationUri,
    identity,
    dimensions,
    open: (displaySize?: ImageDisplaySize, poster?: string) => {
      if (originalRequestIdentity) setForced(true, true);
      onOpenImagePreview(
        src,
        display && dimensions ? dimensions : displaySize,
        display ? posterSource?.uri : poster,
        referrerPolicy,
        originalSource?.uri
      );
    },
    layer: (placeholder: ReactNode, hidden = false) =>
      active ? (
        <ManagedOriginalImageLayer
          key={identity}
          hidden={hidden}
          display={display}
          forced={forced}
          imageRequestIdentity={identity}
          originalRequestIdentity={originalRequestIdentity}
          source={source}
          onDisplay={onDisplay}
          onTerminalFailure={() => setFailedRevision(displayRevision, true)}
        >
          {placeholder}
        </ManagedOriginalImageLayer>
      ) : (
        placeholder
      )
  };
}

function imageFrameBox(backgroundColor: string, borderColor: string): ViewStyle {
  return {
    backgroundColor,
    borderColor,
    borderRadius: readerRadii.content,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden'
  };
}

const IMAGE_CONTROL_HEIGHT = 48;

function groupPhotoHeight(width: number) {
  // Moving a sibling can otherwise resize a fractional-pixel target by one pixel and restart Glide.
  return PixelRatio.roundToNearestPixel(width * 1.5);
}

function usePreviewImageLayout(
  {
    alignment,
    attributes,
    boundarySpacing,
    contentWidth: availableWidth,
    frameBackgroundColor,
    frameBorderColor,
    imageProps,
    imageSource,
    maxHeight,
    mediaGroup
  }: PreviewImageBlockProps,
  dimensions: CachedImageDimensions | undefined
) {
  const contentWidth = Math.max(1, availableWidth);
  // Compact placeholders in a group can scroll out before even one image header arrives.
  const naturalDimensions = dimensions || {
    width: contentWidth,
    height: mediaGroup ? groupPhotoHeight(contentWidth) : IMAGE_CONTROL_HEIGHT
  };
  const { height: _height, width: _width, ...naturalImageStyle } = StyleSheet.flatten(imageProps.style) || {};
  const imageState = useIMGElementStateWithCache({
    ...imageProps,
    cachedNaturalDimensions: dimensions
      ? forumBlockImageDisplaySize(attributes, dimensions, contentWidth, maxHeight)
      : naturalDimensions,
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
    { alignItems: 'center' as const, justifyContent: 'center' as const },
    imageFrameBox(frameBackgroundColor, frameBorderColor),
    imageState.dimensions
  ];
  return { imageState, sharedContainerStyle, imageStateFrameStyle, naturalDimensions };
}

function PreviewImageLayers({
  bodyMediaLease,
  ...props
}: PreviewImageBlockProps & {
  bodyMediaLease: ImageLease;
}) {
  const {
    displaySize,
    errorTextStyle,
    hasDestinationLink,
    imageProps,
    imageRequestIdentity: requestIdentity,
    imageSource,
    loadingColor
  } = props;
  const cacheKey = imageDisplayCacheIdentity(imageSource, requestIdentity);
  const [loadedImage, setLoadedImage] = useRecyclingState<{
    animationUri?: string;
    dimensions: CachedImageDimensions | null;
    imageLoadIdentity: string;
  } | null>(null, [requestIdentity]);
  const [displayedImageLoadIdentity, setDisplayedImageLoadIdentity] = useRecyclingState('', [requestIdentity]);
  const displayedIdentity = useCommittedRef(displayedImageLoadIdentity);
  const {
    activeArtifact,
    activeSource: activeImageSource,
    diagnostic,
    handleError: handleImageError,
    isCurrent,
    settle: settleImageAttempt,
    imageVisualIdentity,
    imageLoadIdentity,
    failed: loadFailed
  } = useBodyImageAttempt({
    lease: bodyMediaLease,
    imageConsumer: 'glide',
    requestIdentity,
    source: imageSource
  });
  const attemptedImageSource = useImageSourceAttempt(activeImageSource, bodyMediaLease.attemptId);
  const activeLoadedImage = loadedImage?.imageLoadIdentity === imageLoadIdentity ? loadedImage : null;
  const measuredDimensions = activeLoadedImage?.dimensions || cachedImageDisplayDimensions(cacheKey);
  const knownSize = measuredDimensions || displaySize;
  // A group can leave its own loading window if an early header shortens the row.
  // Keep its reserved space until the decoder supplies a size we can reuse after recycling.
  const header = useImageHeaderDimensions(
    props.mediaGroup || knownSize || activeArtifact || loadFailed ? undefined : diagnostic.nativeRequest
  );
  const { imageState, sharedContainerStyle, imageStateFrameStyle, naturalDimensions } = usePreviewImageLayout(
    props,
    knownSize || header
  );
  // Keep the decode target when it already fits the photo at full width. Align the top edges
  // so an odd pixel of spare height cannot crop a line. Taller photos still get a taller target.
  const keepGroupTarget = props.mediaGroup && !displaySize && props.maxHeight === undefined;
  const decodeTarget = keepGroupTarget
    ? { height: Math.max(imageState.dimensions.height, groupPhotoHeight(imageState.dimensions.width)) }
    : !knownSize && !activeLoadedImage
      ? { width: props.contentWidth, height: props.contentWidth }
      : undefined;
  const handleImageLoad = useCallback(
    (event: ImageLoadEventData) => {
      if (!isCurrent(displayedIdentity.current === imageLoadIdentity)) return;
      diagnostic.loaded(event.cacheType);
      const dimensions = decodedDimensions(event);
      const animationUri = nativeSvgAnimationUri(event.source);
      if (dimensions) rememberImageDisplayDimensions(cacheKey, dimensions);
      setLoadedImage(
        (current) =>
          current?.imageLoadIdentity === imageLoadIdentity &&
          current.animationUri === animationUri &&
          (!dimensions || sameDimensions(dimensions, current.dimensions))
            ? current
            : { dimensions, imageLoadIdentity, animationUri },
        // Another mounted image may have populated the shared cache without resizing this row.
        sameDimensions(naturalDimensions, dimensions)
      );
    },
    [cacheKey, diagnostic, displayedIdentity, imageLoadIdentity, isCurrent, naturalDimensions, setLoadedImage]
  );
  const handleImageDisplay = useCallback(() => {
    if (!isCurrent()) return;
    diagnostic.displayed();
    setDisplayedImageLoadIdentity(imageLoadIdentity, true);
  }, [diagnostic, imageLoadIdentity, isCurrent, setDisplayedImageLoadIdentity]);
  const handleImageProgress = useCallback(
    (event: { loaded: number }) => {
      if (!isCurrent()) return;
      bodyMediaLease.progress(event.loaded);
    },
    [bodyMediaLease, isCurrent]
  );
  const layer = useContext(TerminalImageLayer);
  const imageDisplayed = Boolean(activeLoadedImage) && displayedImageLoadIdentity === imageLoadIdentity;
  const original = useOriginalImageUpgrade(
    props,
    requestIdentity,
    imageProps.source,
    imageDisplayed,
    knownSize || header
  );
  const [playing, setPlaying] = useState(false);
  const animationUri = original.display
    ? original.animationUri
    : imageDisplayed && bodyMediaLease.admitted && !loadFailed
      ? activeArtifact?.animated
        ? activeArtifact.documentDataUri
        : activeLoadedImage?.animationUri
      : undefined;
  const animationIdentity = original.display ? original.identity : imageLoadIdentity;
  const hidePoster = Boolean(animationUri && playing);
  // Leave the hidden thumbnail at its own decode size. Resizing it to match a
  // taller original would start another load of the cropped preview.
  const frameDimensions = original.dimensions
    ? forumBlockImageDisplaySize(props.attributes, original.dimensions, props.contentWidth, props.maxHeight)
    : imageState.dimensions;
  const frameStyle = [imageStateFrameStyle, frameDimensions];
  useEffect(() => {
    if (!imageDisplayed || !settleImageAttempt()) return;
    bodyMediaLease.settle('displayed');
  }, [bodyMediaLease, imageDisplayed, settleImageAttempt]);
  if (!bodyMediaLease.admitted && !original.active) {
    return (
      <View style={sharedContainerStyle}>
        <PendingImageFrame errorTextStyle={errorTextStyle} lease={bodyMediaLease} style={frameStyle} />
      </View>
    );
  }
  const frame = (
    <View
      testID="topic-image-frame"
      style={[{ borderRadius: readerRadii.content, overflow: 'hidden' as const }, frameDimensions]}
    >
      {bodyMediaLease.admitted && !loadFailed ? (
        <ExpoImage
          allowDownscaling
          cachePolicy={activeArtifact?.noStore ? 'none' : 'disk'}
          collectSvgAnimation={'rowKey' in bodyMediaLease}
          nativeID={hidePoster && !original.display ? 'topic-svg-poster' : undefined}
          contentFit="contain"
          contentPosition={keepGroupTarget ? 'top' : undefined}
          priority="normal"
          recyclingKey={imageVisualIdentity}
          source={attemptedImageSource}
          style={[
            imageState.dimensions,
            imageState.type === 'success' ? imageState.imageStyle : null,
            decodeTarget,
            (original.display || hidePoster) && { opacity: 0 }
          ]}
          onDisplay={handleImageDisplay}
          onError={handleImageError}
          onLoad={handleImageLoad}
          onProgress={handleImageProgress}
        />
      ) : null}
      {original.layer(
        !imageDisplayed && !layer?.hiddenWhileLoading && (
          <View style={[StyleSheet.absoluteFill, frameStyle]}>
            {loadFailed && !original.active ? (
              <Text numberOfLines={2} style={errorTextStyle}>
                {imageState.alt || '图片加载失败'}
              </Text>
            ) : (
              <ActivityIndicator color={loadingColor} size="small" />
            )}
          </View>
        ),
        hidePoster
      )}
      {animationUri && 'rowKey' in bodyMediaLease ? (
        <TopicSvgOverlay
          key={animationIdentity}
          requestIdentity={animationIdentity}
          documentDataUri={animationUri}
          onPlaying={setPlaying}
        />
      ) : null}
      {/* A managed attempt can still be retried automatically. Only its final failure reaches PendingImageFrame. */}
      {layer?.finish && (imageDisplayed || (loadFailed && !('rowKey' in bodyMediaLease))) ? (
        <TerminalImageResult dimensions={imageDisplayed ? frameDimensions : undefined} />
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
        original.open(measuredDimensions, activeArtifact?.posterSource.uri);
      }}
    >
      {frame}
    </ImagePreviewPressable>
  );
}

type ImageFallbackProps = {
  children?: ReactNode;
  errorTextStyle?: StyleProp<TextStyle>;
  lease: ImageLease;
  style: StyleProp<ViewStyle>;
  testID?: string;
};

function ImageFailureFrame({ children, errorTextStyle, lease, style, testID }: ImageFallbackProps) {
  const label = lease.canRetry ? '图片加载失败，点按重试' : '图片加载失败';
  const content = children ?? (
    <Text numberOfLines={2} style={errorTextStyle}>
      {label}
    </Text>
  );
  if (!lease.canRetry) {
    return (
      <View accessible accessibilityLabel={label} style={style} testID={testID}>
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      style={style}
      testID={testID}
      onPress={(event) => {
        event?.stopPropagation?.();
        lease.retry();
      }}
    >
      {content}
    </Pressable>
  );
}

function PendingImageFrame(props: ImageFallbackProps) {
  const report = useContext(TerminalImageLayer)?.finish;
  return props.lease.failure ? (
    <>
      {report && <TerminalImageResult />}
      <ImageFailureFrame {...props} />
    </>
  ) : (
    <View testID="topic-image-idle" style={props.style} />
  );
}

function PendingPreviewImageBlock({
  lease,
  ...props
}: PreviewImageBlockProps & {
  lease: ImageLease;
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
  const layer = useContext(TerminalImageLayer);
  const bodyMediaLease = useTopicBodyMediaLease({
    kind: 'base',
    priority: layer?.priority,
    groupPhotoKey: props.mediaGroup
      ? imageDisplayCacheIdentity(props.imageSource, props.imageRequestIdentity)
      : undefined,
    requestIdentity: props.imageRequestIdentity
  });
  // The thumbnail can lose its permit or fail while a separate original is already visible.
  return bodyMediaLease.admitted || props.originalUri !== props.src ? (
    <PreviewImageLayers {...props} bodyMediaLease={bodyMediaLease} />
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
    { alignItems: 'center' as const, alignSelf: props.alignment, justifyContent: 'center' as const },
    imageFrameBox(props.frameBackgroundColor, props.frameBorderColor),
    dimensions,
    props.boundarySpacing
  ];
  return <PendingImageFrame errorTextStyle={props.errorTextStyle} lease={bodyMediaLease} style={frameStyle} />;
}

function useInlineImage(source: ImageURISource) {
  const requestIdentity = useMemo(() => compatibleImageRequestIdentity(source), [source]);
  const cacheKey = imageDisplayCacheIdentity(source, requestIdentity);
  const lease = useTopicBodyMediaLease({ kind: 'inline', requestIdentity });
  const [dimensions, setDimensions] = useRecyclingState<CachedImageDimensions | null>(
    () => cachedImageDisplayDimensions(cacheKey) || null,
    [requestIdentity]
  );
  const measure = useCallback(
    (event: ImageLoadEvent, header?: CachedImageDimensions) => {
      const source = event.nativeEvent?.source;
      const width = Number(source?.width);
      const height = Number(source?.height);
      if (!(width > 0 && height > 0)) return;
      const measured = { height, width };
      rememberImageDisplayDimensions(cacheKey, measured);
      setDimensions(
        (current) => (sameDimensions(measured, current) ? current : measured),
        sameDimensions(measured, header)
      );
    },
    [cacheKey, setDimensions]
  );
  return { naturalDimensions: dimensions, measure, requestIdentity, cacheKey, lease };
}

// Both Fresco renderers must reject events from recycled native attachments.
function inlineImageProps(
  lease: ImageLease,
  source: ImageURISource,
  generation: string,
  accepts: () => boolean,
  onLoad: NonNullable<ImageProps['onLoad']>,
  onError: NonNullable<ImageProps['onError']>
) {
  function guarded<E>(handler: (event: E) => void) {
    if (!lease.admitted) return undefined;
    return (event: E) => {
      if (isInlineImageRequestEvent(event, generation) && accepts()) handler(event);
    };
  }
  return {
    internal_analyticTag: generation,
    resizeMode: 'contain' as const,
    testID: lease.admitted ? 'topic-inline-image' : 'topic-inline-image-waiting',
    source: lease.admitted ? source : undefined,
    onError: guarded(onError),
    onLoad: guarded(onLoad),
    onProgress: guarded((event) => lease.progress(event.nativeEvent.loaded))
  } satisfies ImageProps & { internal_analyticTag: string };
}

function ManagedSemanticInlineForumImage({
  attributes,
  contentWidth,
  lineHeight,
  retryColor,
  scale,
  source
}: {
  attributes: Record<string, string | undefined>;
  contentWidth: number;
  lineHeight?: number;
  retryColor: string;
  scale: number;
  source: ImageURISource;
}) {
  const { naturalDimensions, measure, lease, requestIdentity } = useInlineImage(source);
  const eventIdentity = lease.attemptId === 'unmanaged' ? requestIdentity : lease.attemptId;
  const requestGeneration = useMemo(() => `wz-inline-attempt-${stableImageRequestKey(eventIdentity)}`, [eventIdentity]);
  const currentRequest = useActiveImageIdentity(lease.admitted ? eventIdentity : null);
  const nativeSource = useMemo(
    () => ({ ...source, uri: inlineFrescoSourceUri(source.uri, requestIdentity) }),
    [requestIdentity, source]
  );
  const diagnostic = useImageLoadDiagnostics(nativeSource, lease.attemptId, 'fresco', lease.admitted);
  const needsDimensions = inlineExpressionNeedsDimensions(attributes);
  const header = useImageHeaderDimensions(needsDimensions && !naturalDimensions ? diagnostic.nativeRequest : undefined);
  const attachmentSize = inlineForumImageAttachmentSize(
    attributes,
    scale,
    contentWidth,
    needsDimensions ? naturalDimensions || header : undefined
  );
  const image = inlineImageProps(
    lease,
    diagnostic.source,
    requestGeneration,
    currentRequest.isCurrent,
    (event) => {
      diagnostic.displayed();
      if (needsDimensions) measure(event, header);
      lease.settle('displayed');
    },
    (event) => {
      diagnostic.failed(event);
      lease.settle('error');
    }
  );
  const attachmentStyle = [
    attachmentSize,
    inlineForumImageAlignmentStyle(attributes, attachmentSize, scale, lineHeight)
  ];
  const label = attributes.alt?.trim() || attributes.title?.trim();
  return (
    <View style={attachmentStyle} testID="topic-inline-image-attachment">
      {lease.failure ? (
        <ImageFailureFrame lease={lease} style={[StyleSheet.absoluteFill, centered]}>
          {lease.canRetry ? (
            <RotateCw color={retryColor} size={Math.min(20, attachmentSize.width, attachmentSize.height)} />
          ) : (
            <CircleAlert color={retryColor} size={Math.min(20, attachmentSize.width, attachmentSize.height)} />
          )}
        </ImageFailureFrame>
      ) : (
        <NativeImage
          {...image}
          key={lease.attachmentKey}
          accessible={Boolean(label)}
          accessibilityLabel={label}
          accessibilityRole="image"
          style={attachmentSize}
        />
      )}
    </View>
  );
}

function ManagedMixedForumImage(
  props: PreviewImageRequest & {
    accessibilityLabel: string;
    contentWidth: number;
    errorTextStyle: StyleProp<TextStyle>;
    frameBackgroundColor: string;
    frameBorderColor: string;
    loadingColor: string;
    scale: number;
    source: ImageURISource;
  }
) {
  const {
    accessibilityLabel,
    attributes,
    contentWidth: availableContentWidth,
    errorTextStyle,
    frameBackgroundColor,
    frameBorderColor,
    loadingColor,
    scale,
    source
  } = props;
  const { naturalDimensions, measure, lease, requestIdentity, cacheKey } = useInlineImage(source);
  const [displayedImageIdentity, setDisplayedImageIdentity] = useRecyclingState('', [requestIdentity]);
  const { activeArtifact, activeSource, diagnostic, handleError, isCurrent, settle, imageVisualIdentity, failed } =
    useBodyImageAttempt({ lease, imageConsumer: 'fresco', requestIdentity, source });
  const requestGeneration = useMemo(
    () => `wz-inline-attempt-${stableImageRequestKey(`${lease.attemptId}:${imageVisualIdentity}`)}`,
    [imageVisualIdentity, lease.attemptId]
  );
  const nativeSource = useMemo(
    () => ({ ...activeSource, uri: inlineFrescoSourceUri(activeSource.uri, requestIdentity) }),
    [activeSource, requestIdentity]
  );
  const contentWidth = Math.max(1, availableContentWidth);
  const imageDisplayed = displayedImageIdentity === imageVisualIdentity;
  const loadFailed = failed || Boolean(lease.failure);
  const width = parseForumImageDimension(attributes.width || '');
  const height = parseForumImageDimension(attributes.height || '');
  const header = useImageHeaderDimensions(
    naturalDimensions || (width && height) || activeArtifact || loadFailed ? undefined : diagnostic.nativeRequest
  );
  const original = useOriginalImageUpgrade(props, requestIdentity, source, imageDisplayed, naturalDimensions || header);
  const dimensions =
    lease.failure && !original.active && !naturalDimensions && !width && !height
      ? { width: Math.floor(contentWidth), height: IMAGE_CONTROL_HEIGHT * Math.max(1, scale) }
      : inlineForumImageAttachmentSize(
          attributes,
          scale,
          contentWidth,
          original.dimensions || naturalDimensions || header
        );
  const frameStyle = [
    imageFrameBox(frameBackgroundColor, frameBorderColor),
    { position: 'relative' as const },
    dimensions
  ];
  if (loadFailed && !original.active) {
    return (
      <ImageFailureFrame
        errorTextStyle={errorTextStyle}
        lease={lease}
        style={[frameStyle, centered]}
        testID="topic-inline-image-attachment"
      />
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
        const displaySize = naturalDimensions || cachedImageDisplayDimensions(cacheKey) || undefined;
        original.open(displaySize, activeArtifact?.posterSource.uri);
      }}
    >
      <NativeImage
        {...inlineImageProps(
          lease,
          nativeSource,
          requestGeneration,
          isCurrent,
          (event) => {
            diagnostic.displayed();
            measure(event, header);
            setDisplayedImageIdentity(imageVisualIdentity, true);
            if (settle()) lease.settle('displayed');
          },
          handleError
        )}
        key={`${lease.attachmentKey}:${activeArtifact?.posterRevision || 'native'}`}
        style={[dimensions, original.display && { opacity: 0 }]}
      />
      {original.layer(
        (lease.admitted || original.active) && !imageDisplayed ? (
          <View style={[StyleSheet.absoluteFill, centered, { backgroundColor: frameBackgroundColor }]}>
            <ActivityIndicator color={loadingColor} size="small" />
          </View>
        ) : null
      )}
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
  const buildImageSource = (uri: string, referrerPolicy?: MediaReferrerPolicy, baseSource?: unknown) =>
    imageSourceFromUrl(uri, {
      ...(baseSource ? { baseSource } : {}),
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    }) as ImageURISource;
  const renderFallbackText = (attributes: Record<string, string | undefined>) => (
    <Text style={htmlRendererStyles.inlineForumImageText}>{attributes.alt || attributes.title || '图片'}</Text>
  );
  const renderSemanticInline = (
    attributes: Record<string, string | undefined>,
    contentWidth: number,
    source: ImageURISource
  ) => (
    <ManagedSemanticInlineForumImage
      attributes={attributes}
      contentWidth={contentWidth}
      lineHeight={htmlBaseStyle.lineHeight}
      retryColor={theme.primary}
      scale={settings.fontScale}
      source={source}
    />
  );

  function useSelectedImage(attributes: Record<string, string | undefined>, width: number) {
    const ratio = PixelRatio.get();
    return useMemo(() => selectRenderedForumImage(attributes, width, ratio), [attributes, width, ratio]);
  }
  const PreviewImageRenderer: CustomBlockRenderer = (props) => {
    const hasDestinationLink = useContext(PictureDestinationContext);
    const boundarySpacing = useContentImageSpacing(props.tnode);
    const { imageMaxHeight: maxHeight, mediaGroup } = useContentImageSizing();
    const contentWidth = useForumContentWidth();
    const imageProps = useIMGElementProps(props);
    const attributes = props.tnode.attributes;
    const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
    const inlineSrc = attributes.src || (typeof imageProps.source.uri === 'string' ? imageProps.source.uri : '');
    const image = useSelectedImage(attributes, contentWidth);
    if (image === 'inline') {
      return inlineSrc
        ? renderSemanticInline(attributes, contentWidth, buildImageSource(inlineSrc, referrerPolicy))
        : renderFallbackText(attributes);
    }
    if (!image) return renderFallbackText(attributes);
    const {
      display: { uri: src, displaySize },
      originalUri
    } = image;
    const picture = props.tnode.parent?.tagName === 'picture' ? props.tnode.parent : undefined;
    const imageSource = buildImageSource(src, referrerPolicy, imageProps.source);
    const imageRequestIdentity = compatibleImageRequestIdentity(imageSource);
    return (
      <PreviewImageBlock
        key={imageRequestIdentity}
        alignment={maxHeight === undefined ? forumImageRowAlignment(props.tnode) : 'center'}
        attributes={attributes}
        boundarySpacing={boundarySpacing}
        contentWidth={picture && displaySize ? Math.min(contentWidth, displaySize.width) : contentWidth}
        displaySize={displaySize}
        errorTextStyle={htmlRendererStyles.inlineForumImageText}
        frameBackgroundColor={theme.surface2}
        frameBorderColor={theme.line}
        hasDestinationLink={hasDestinationLink}
        imageProps={imageProps}
        imageRequestIdentity={imageRequestIdentity}
        imageSource={imageSource}
        loadingColor={theme.primary}
        maxHeight={maxHeight}
        mediaGroup={mediaGroup}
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
    const image = useSelectedImage(attributes, contentWidth);
    if (!src || !image) return renderFallbackText(attributes);
    if (image === 'inline')
      return renderSemanticInline(attributes, contentWidth, buildImageSource(src, referrerPolicy));
    const {
      display: { uri: displayUri },
      originalUri
    } = image;
    const imageSource = buildImageSource(displayUri, referrerPolicy);
    return (
      <ManagedMixedForumImage
        accessibilityLabel={attributes.alt || attributes.title || '查看图片'}
        attributes={attributes}
        contentWidth={contentWidth}
        errorTextStyle={htmlRendererStyles.inlineForumImageText}
        frameBackgroundColor={theme.surface2}
        frameBorderColor={theme.line}
        loadingColor={theme.primary}
        onOpenImagePreview={onOpenImagePreview}
        mediaContext={mediaContext}
        nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
        originalUri={originalUri}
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
