import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { createRoot } from 'test-renderer';
import { TopicAudioSessionProvider, useTopicAudioControl } from '@/features/topic/media/TopicAudioSession';
import { MediaPlaybackSession, MediaPlaybackSessionContext } from '@/platform/media/mediaPlaybackSession';
import { mockFetchSvgDocument } from '../svgDocumentFixture';
import { createImageTouch } from '../imageTouchFixture';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';
import React, { useLayoutEffect } from 'react';
import { Image, NativeModules, StyleSheet, Text, View } from 'react-native';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import { ForumContentAudio } from '@/ui/content/ForumContentAudio';
import { ForumContentVideo } from '@/ui/content/ForumContentVideo';
import { ForumContentWidthBoundary } from '@/ui/content/ForumContentWidth';
import {
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG,
  parseForumContentHtml
} from '@/domain/forum/html';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createTheme, readerRadii } from '@/ui/theme/tokens';
import { createTestStyles as createStyles } from '../styleFixture';
import type { MediaReferrerContext, MediaReferrerPolicy, TopicDetail } from '@/domain/forum/models';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
afterEach(() => setDiagnosticWriter(null));
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { cachedImageDisplayDimensions } from '@/platform/media/imageDisplayDimensions';
import {
  imagePreviewItemAt,
  imagePreviewListFromCatalog,
  prepareImagePreviewCatalog,
  projectImagePreviewCatalog,
  type ImagePreviewItem,
  type OpenImagePreview
} from '@/platform/media/imagePreviewCatalog';
import {
  FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE,
  FORUM_STICKER_TAG,
  INLINE_FORUM_IMAGE_TAG
} from '@/domain/forum/forumContentMedia';
import { sanitizeContentHtml } from '@/domain/forum/contentSanitizer';
import { compileForumContent } from '@/domain/forum/topicContentSplit';
import {
  markOriginalImageDisplayed,
  originalImageDisplayRevision,
  OriginalImageUpgradeBoundary,
  originalImageDisplayIdentity,
  subscribeOriginalImageIdentity,
  useOriginalImageDisplayRevision,
  useOriginalImageUpgradeEnabled
} from '@/platform/media/originalImageLoading';
import {
  getReadNetworkRuntimeSnapshot,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import {
  TopicBodyMediaCoordinatorProvider,
  TopicBodyMediaRowBoundary,
  useTopicBodyMediaLease
} from '@/features/topic/media/TopicBodyMediaCoordinator';
import { ManagedTopicContentVideo } from '@/features/topic/media/ManagedTopicContentVideo';
import { TopicContentPresentationProvider } from '@/features/topic/rendering/TopicContentPresentation';

const imageUrl = 'https://img.example.com/topic.png';
let mockSourceHeaders: Record<string, string> | undefined;
const mockExpoImageProps = jest.fn();
const mockFlashListLayout = jest.fn();
const mockUseImage = jest.fn();
let mockVideoStatus = 'idle';
let mockVideoPlaying = false;
let mockVideoBufferedPosition = 0;
let mockVideoCurrentTime = 0;
let mockVideoDuration = 0;
let mockVideoTrack: { size: { height: number; width: number } } | null = null;
let mockReleasedVideoPlayerAccesses = 0;
// Observe source replacement on the same real mock player for both audio and video.
const mockReplaceMediaSource = jest.fn(function (
  this: ReturnType<typeof createMockManualVideoPlayer>,
  _source: unknown
) {
  return this;
});
let mockVideoLayout = true;
function createMockManualVideoPlayer(_source: unknown) {
  let released = false;
  let interval = 0;
  let currentTime = mockVideoCurrentTime;
  let duration = mockVideoDuration;
  let playing = mockVideoPlaying;
  let source: unknown = null;
  let status = 'idle';
  const listeners = new Map<string, Set<(payload?: never) => void>>();
  const emit = (eventName: string, payload?: unknown) => {
    for (const listener of listeners.get(eventName) || []) listener(payload as never);
  };
  const player = {
    addListener: jest.fn((eventName: string, listener: (payload?: never) => void) => {
      const eventListeners = listeners.get(eventName) || new Set<(payload?: never) => void>();
      eventListeners.add(listener);
      listeners.set(eventName, eventListeners);
      return { remove: () => eventListeners.delete(listener) };
    }),
    get currentTime() {
      return currentTime;
    },
    set currentTime(value: number) {
      currentTime = value;
    },
    get duration() {
      return duration;
    },
    emit,
    pause: jest.fn(() => {
      playing = false;
      emit('playingChange', { isPlaying: false });
    }),
    play: jest.fn(() => {
      playing = true;
      emit('playingChange', { isPlaying: true });
    }),
    replay: jest.fn(() => {
      currentTime = 0;
      playing = true;
      emit('playingChange', { isPlaying: true });
    }),
    get playing() {
      return playing;
    },
    get bufferedPosition() {
      return mockVideoBufferedPosition;
    },
    videoTrack: mockVideoTrack,
    release: jest.fn(() => {
      released = true;
    }),
    replaceAsync: jest.fn(async (nextSource: unknown) => {
      mockReplaceMediaSource.call(player, nextSource);
      source = nextSource;
      currentTime = mockVideoCurrentTime;
      duration = mockVideoDuration;
      playing = mockVideoPlaying;
      status = mockVideoStatus;
      emit('statusChange', { status });
    }),
    get source() {
      return source;
    },
    staysActiveInBackground: false,
    get status() {
      return status;
    },
    get timeUpdateEventInterval() {
      return interval;
    },
    set timeUpdateEventInterval(value: number) {
      if (released) {
        mockReleasedVideoPlayerAccesses += 1;
        throw new Error('Cannot use shared object that was already released');
      }
      interval = value;
    }
  };
  return player;
}
const mockCreateVideoPlayer = jest.fn((source: unknown) => {
  const player = createMockManualVideoPlayer(null);
  if (source !== null) void player.replaceAsync(source);
  return player;
});
const mockRetainReadNetworkGeneration = jest.fn(async (generation: number) => ({ generation, retained: true }));
const mockReleaseReadNetworkGeneration = jest.fn(async (_generation: number) => true);
const mockGetDefaultUserAgent = jest.fn(async () => 'native-provider-user-agent');

jest.mock('@/platform/android/androidWebViewUserAgent', () => ({
  getDefaultAndroidWebViewUserAgent: () => mockGetDefaultUserAgent()
}));

const mockRenderSvgPoster = jest.fn(async (_svgBase64: string, _cacheKey: string) => ({
  documentHeight: 1025,
  documentWidth: 920,
  height: 1025,
  uri: 'file:///cache/complex-svg-poster.png',
  width: 920
}));
const mockWebView = jest.fn((_props: unknown): React.ReactElement | null => null);
const mockVideoView = jest.fn((_props: unknown) => null);
const mockInlineImageGetSize = jest.spyOn(Image, 'getSizeWithHeaders').mockImplementation(() => undefined);

type MockExpoImageProps = {
  accessible?: boolean;
  allowDownscaling?: boolean;
  cachePolicy?: 'disk' | 'memory' | 'memory-disk' | 'none';
  contentFit?: 'contain' | 'cover' | 'fill' | 'none' | 'scale-down';
  onDisplay?: () => void;
  onError?: (event: { error: string }) => void;
  onLoad?: (event: {
    cacheType: 'none' | 'disk' | 'memory';
    source: { height: number; mediaType: string | null; url: string; width: number };
  }) => void;
  onLoadStart?: () => void;
  onProgress?: (event: { loaded: number; total: number }) => void;
  placeholder?: { uri?: string };
  priority?: 'high' | 'low' | 'normal';
  recyclingKey?: string;
  source?: { cacheKey?: string; headers?: Record<string, string>; uri?: string };
  style?: import('expo-image').ImageProps['style'];
  testID?: string;
  transition?: number;
};

function latestImageProps(uri?: string) {
  const calls = mockExpoImageProps.mock.calls
    .map(([props]) => props as MockExpoImageProps)
    .filter((props) => !uri || props.source?.uri === uri);
  const props = calls.at(-1);
  if (!props) {
    throw new Error(`No ExpoImage render${uri ? ` for ${uri}` : ''}`);
  }
  return props;
}

async function loadAndDisplayImage(
  props: MockExpoImageProps,
  dimensions = { height: 240, width: 320 },
  cacheType: 'none' | 'disk' | 'memory' = 'none'
) {
  await act(() =>
    props.onLoad?.({
      cacheType,
      source: { ...dimensions, mediaType: 'image/png', url: props.source?.uri || '' }
    })
  );
  await act(() => props.onDisplay?.());
}

jest.mock('expo-image', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    Image: (props: Record<string, unknown>) => {
      mockExpoImageProps(props);
      return ReactModule.createElement(View, {
        testID: typeof props.testID === 'string' ? props.testID : 'expo-image'
      });
    },
    useImage: (source: { uri?: string }, options?: unknown, dependencies?: unknown[]) =>
      mockUseImage(source, options, dependencies)
  };
});

jest.mock('@shopify/flash-list', () => ({
  ...jest.requireActual<typeof import('@shopify/flash-list/dist/recyclerview/hooks/useLayoutState')>(
    '@shopify/flash-list/dist/recyclerview/hooks/useLayoutState'
  ),
  ...jest.requireActual<typeof import('@shopify/flash-list/dist/recyclerview/hooks/useRecyclingState')>(
    '@shopify/flash-list/dist/recyclerview/hooks/useRecyclingState'
  )
}));

jest.mock('@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider', () => ({
  useRecyclerViewContext: () => ({ layout: mockFlashListLayout })
}));

jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  useEvent: jest.fn(
    (player: ReturnType<typeof createMockManualVideoPlayer>, eventName: string, initialValue: unknown) => {
      const ReactModule = require('react') as typeof React;
      const [, refresh] = ReactModule.useReducer((value: number) => value + 1, 0);
      ReactModule.useEffect(() => {
        const subscription = player.addListener(eventName, () => refresh());
        return () => {
          subscription.remove();
        };
      }, [player, eventName]);
      return eventName === 'statusChange'
        ? { status: player.source === null ? 'idle' : mockVideoStatus }
        : eventName === 'playingChange'
          ? { isPlaying: mockVideoPlaying }
          : eventName === 'videoTrackChange'
            ? { videoTrack: mockVideoTrack }
            : eventName === 'timeUpdate'
              ? { bufferedPosition: mockVideoBufferedPosition, currentTime: mockVideoCurrentTime }
              : initialValue;
    }
  )
}));

jest.mock('expo-video', () => ({
  createVideoPlayer: (source: unknown) => mockCreateVideoPlayer(source),
  VideoView: (props: { onLayout?: (event: unknown) => void }) => {
    const ReactModule = require('react') as typeof React;
    ReactModule.useEffect(() => {
      if (mockVideoLayout) props.onLayout?.({ nativeEvent: { layout: { width: 320, height: 180 } } });
    }, [props.onLayout]);
    return mockVideoView(props);
  }
}));

jest.mock('@react-native-community/slider', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return { __esModule: true, default: (props: Record<string, unknown>) => ReactModule.createElement(View, props) };
});

jest.mock('react-native-webview', () => ({ WebView: (props: unknown) => mockWebView(props) }));

jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies')
}));

jest.mock('react-native-render-html', () => ({
  getNativePropsForTNode: jest.fn(() => ({})),
  useInternalRenderer: () => ({ rendererProps: {} }),
  TChildrenRenderer: () => null,
  useContentWidth: () => 320,
  useIMGElementProps: (props: { tnode: { attributes: Record<string, string> } }) => ({
    alt: props.tnode.attributes.alt || '测试图片',
    computeMaxWidth: (width: number) => width,
    containerProps: {},
    contentWidth: 320,
    height: props.tnode.attributes.height,
    objectFit: 'contain',
    source: { headers: mockSourceHeaders, uri: props.tnode.attributes.src },
    style: {},
    width: props.tnode.attributes.width
  }),
  useIMGElementStateWithCache: ({
    cachedNaturalDimensions,
    contentWidth = 320,
    height: specifiedHeight,
    source,
    width: specifiedWidth
  }: {
    cachedNaturalDimensions: { height: number; width: number };
    contentWidth?: number;
    height?: string;
    source: unknown;
    width?: string;
  }) => {
    const specified =
      Number(specifiedWidth) > 0 && Number(specifiedHeight) > 0
        ? { height: Number(specifiedHeight), width: Number(specifiedWidth) }
        : cachedNaturalDimensions;
    const width = Math.min(specified.width, contentWidth);
    const height = Math.round((specified.height * width) / specified.width);
    return {
      alt: '测试图片',
      containerStyle: {},
      dimensions: { height, width },
      imageStyle: {},
      source,
      type: 'success'
    };
  }
}));

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const styles = createStyles(theme, readerData.settings, 800);
const noop = () => undefined;
let defaultMediaSessionIdentity = 'test:topic-image';
const topic: TopicDetail = {
  author: 'alice',
  contentHtml: `<p><img src="${imageUrl}" alt="测试图片"></p>`,
  createdAt: '2026-07-17T00:00:00.000Z',
  id: 'image-topic',
  replies: [],
  replyCount: 0,
  source: 'yaohuo',
  title: '图片加载测试',
  url: 'https://yaohuo.me/bbs-1.html'
};

function TopicImageHarness({
  attributes = { alt: '测试图片', src: imageUrl },
  contentWidth,
  continuation = 'only',
  mediaReferrer,
  mediaSessionIdentity,
  onOpenImagePreview = noop,
  originalImageUpgradeEnabled = true,
  picturePolicy,
  rendererKey = 'img',
  textAlign,
  topicSource = 'yaohuo',
  webViewBlockMessage = ''
}: {
  attributes?: Record<string, string>;
  contentWidth?: number;
  continuation?: 'only' | 'first' | 'middle' | 'last';
  mediaReferrer?: MediaReferrerContext;
  mediaSessionIdentity?: string;
  onOpenImagePreview?: OpenImagePreview;
  originalImageUpgradeEnabled?: boolean;
  picturePolicy?: MediaReferrerPolicy;
  rendererKey?: string;
  textAlign?: 'center' | 'right';
  topicSource?: TopicDetail['source'];
  webViewBlockMessage?: string;
}) {
  const selectedTopicWithoutReferrer =
    topicSource === topic.source
      ? topic
      : {
          ...topic,
          source: topicSource,
          url: topicSource === 'nodeseek' ? 'https://www.nodeseek.com/post-859086-1' : 'https://linux.do/t/123'
        };
  const selectedTopic = mediaReferrer
    ? { ...selectedTopicWithoutReferrer, mediaReferrer }
    : selectedTopicWithoutReferrer;
  const resolvedMediaSessionIdentity = mediaSessionIdentity || `${topicSource}:${defaultMediaSessionIdentity}`;
  const { htmlRenderers } = useHtmlRenderingController({
    mediaSessionIdentity: resolvedMediaSessionIdentity,
    onOpenExternalUrl: noop,
    onOpenImagePreview,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic,
    settings: readerData.settings,
    theme,
    topicDetail: selectedTopic,
    webViewBlockMessage
  });
  const ImageRenderer = htmlRenderers[rendererKey] as unknown as
    React.ComponentType<Record<string, unknown>> | undefined;
  const rendered = ImageRenderer ? (
    <TopicContentPresentationProvider continuation={continuation}>
      <OriginalImageUpgradeBoundary enabled={originalImageUpgradeEnabled}>
        {React.createElement(ImageRenderer, {
          tnode: {
            attributes,
            ...(picturePolicy
              ? {
                  type: 'block',
                  classes: ['lightbox'],
                  children: [
                    {
                      tagName: 'picture',
                      children: [
                        {
                          tagName: 'img',
                          attributes: { alt: picturePolicy, src: imageUrl, referrerpolicy: picturePolicy }
                        }
                      ]
                    }
                  ]
                }
              : {}),
            ...(textAlign ? { styles: { nativeBlockFlow: { textAlign } } } : {})
          }
        } as never)}
      </OriginalImageUpgradeBoundary>
    </TopicContentPresentationProvider>
  ) : null;
  return contentWidth ? (
    <ForumContentWidthBoundary width={contentWidth}>{rendered}</ForumContentWidthBoundary>
  ) : (
    rendered
  );
}

function NodeSeekVideoStickerHarness() {
  const videoUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.webm';
  const fallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';
  const nodeSeekTopic: TopicDetail = {
    ...topic,
    id: '859086',
    source: 'nodeseek',
    url: 'https://www.nodeseek.com/post-859086-1'
  };
  const { htmlRenderers } = useHtmlRenderingController({
    mediaSessionIdentity: 'nodeseek:4',
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic: nodeSeekTopic,
    settings: readerData.settings,
    theme,
    topicDetail: nodeSeekTopic,
    webViewBlockMessage: ''
  });
  const Renderer = htmlRenderers[FORUM_VIDEO_STICKER_TAG] as unknown as
    React.ComponentType<Record<string, unknown>> | undefined;
  return Renderer
    ? React.createElement(Renderer, {
        tnode: {
          attributes: {
            alt: 'sticker',
            'data-fallback-src': fallbackUrl,
            height: '100',
            src: videoUrl,
            width: '100'
          }
        }
      } as never)
    : null;
}

function NodeSeekImageStickerHarness({
  contentWidth,
  mediaReferrer,
  referrerPolicy,
  src,
  stickerRow = false
}: {
  contentWidth?: number;
  mediaReferrer?: MediaReferrerContext;
  referrerPolicy?: MediaReferrerPolicy;
  src: string;
  stickerRow?: boolean;
}) {
  const nodeSeekTopic: TopicDetail = {
    ...topic,
    id: '859086',
    source: 'nodeseek',
    url: 'https://www.nodeseek.com/post-859086-1',
    ...(mediaReferrer ? { mediaReferrer } : {})
  };
  const { htmlRenderers } = useHtmlRenderingController({
    mediaSessionIdentity: 'nodeseek:4',
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic: nodeSeekTopic,
    settings: readerData.settings,
    theme,
    topicDetail: nodeSeekTopic,
    webViewBlockMessage: ''
  });
  const Renderer = htmlRenderers[FORUM_STICKER_TAG] as unknown as
    React.ComponentType<Record<string, unknown>> | undefined;
  const rendered = Renderer
    ? React.createElement(Renderer, {
        tnode: {
          attributes: {
            alt: 'sticker',
            class: 'sticker',
            src,
            ...(stickerRow ? { 'data-forum-sticker-row': 'true' } : {}),
            ...(referrerPolicy ? { referrerpolicy: referrerPolicy } : {})
          }
        }
      } as never)
    : null;
  return contentWidth ? (
    <ForumContentWidthBoundary width={contentWidth}>{rendered}</ForumContentWidthBoundary>
  ) : (
    rendered
  );
}

function NodeSeekCustomMediaHarness({
  attributes,
  mediaSessionIdentity = 'nodeseek:4',
  mediaReferrer,
  nodeSeekMediaUserAgent,
  rendererKey,
  webViewBlockMessage = ''
}: {
  attributes: Record<string, string>;
  mediaSessionIdentity?: string;
  mediaReferrer?: MediaReferrerContext;
  nodeSeekMediaUserAgent?: string;
  rendererKey: string;
  webViewBlockMessage?: string;
}) {
  const nodeSeekTopic: TopicDetail = {
    ...topic,
    id: '859086',
    source: 'nodeseek',
    url: 'https://www.nodeseek.com/post-859086-1',
    ...(mediaReferrer ? { mediaReferrer } : {})
  };
  const { htmlRenderers } = useHtmlRenderingController({
    mediaSessionIdentity,
    nodeSeekMediaUserAgent,
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic: nodeSeekTopic,
    settings: readerData.settings,
    theme,
    topicDetail: nodeSeekTopic,
    webViewBlockMessage
  });
  const Renderer = htmlRenderers[rendererKey] as unknown as React.ComponentType<Record<string, unknown>> | undefined;
  return Renderer ? React.createElement(Renderer, { tnode: { attributes } } as never) : null;
}

function MediaLeaseBlocker({ id }: { id: string }) {
  const lease = useTopicBodyMediaLease({ kind: 'poster', requestIdentity: `test-blocker:${id}` });
  return <Text testID={`media-blocker-${id}`}>{lease.admitted ? 'running' : 'waiting'}</Text>;
}

function ThreeMediaLeaseBlockers() {
  return (
    <>
      <MediaLeaseBlocker id="one" />
      <MediaLeaseBlocker id="two" />
      <MediaLeaseBlocker id="three" />
    </>
  );
}

function FourMediaLeaseBlockers() {
  return (
    <>
      <ThreeMediaLeaseBlockers />
      <MediaLeaseBlocker id="four" />
    </>
  );
}

const nodeSeekVideoMediaContext = { contentSource: 'nodeseek' as const, sessionIdentity: 'nodeseek:video-test' };

function CoordinatedVideoHarness({ src }: { src: string }) {
  return <ManagedTopicContentVideo mediaContext={nodeSeekVideoMediaContext} src={src} theme={theme} />;
}

const linkCardIconUrl = 'https://img.example.com/link-icon.png';
const linkCardThumbnailUrl = 'https://img.example.com/link-thumbnail.png';
const trailingStickerUrl = 'https://img.example.com/trailing-sticker.png';
const secondStickerUrl = 'https://img.example.com/second-sticker.png';
const firstBilibiliIframeUrl = 'https://player.bilibili.com/player.html?aid=1';
const secondBilibiliIframeUrl = 'https://player.bilibili.com/player.html?aid=2';

function NodeSeekLinkCardHarness() {
  return (
    <NodeSeekCustomMediaHarness
      rendererKey={FORUM_LINK_CARD_TAG}
      attributes={{
        description: 'card description',
        href: 'https://example.com/article',
        'icon-src': linkCardIconUrl,
        'image-src': linkCardThumbnailUrl,
        site: 'example.com',
        title: 'card title'
      }}
    />
  );
}

function NodeSeekIframeHarness({
  src = firstBilibiliIframeUrl,
  webViewBlockMessage
}: {
  src?: string;
  webViewBlockMessage?: string;
}) {
  return (
    <NodeSeekCustomMediaHarness rendererKey="iframe" attributes={{ src }} webViewBlockMessage={webViewBlockMessage} />
  );
}

function htmlRenderingControllerProps(mediaSessionIdentity: string) {
  return {
    mediaSessionIdentity,
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic: topic,
    settings: readerData.settings,
    styles,
    theme,
    topicDetail: topic,
    webViewBlockMessage: ''
  };
}

it('retains a displayed original across equal rerenders while active revisions exceed the cache budget', async () => {
  const source = {
    uri: 'https://img.example.com/stable-subscription-pressure.png',
    headers: { 'X-WZ-Forum-Media-Identity': 'linuxdo:41' }
  };
  markOriginalImageDisplayed(source);
  const view = await renderHook(({ image }: { image: typeof source }) => useOriginalImageDisplayRevision(image), {
    initialProps: { image: source }
  });
  const releases: (() => void)[] = [];
  try {
    for (let index = 0; index < 513; index++) {
      const image = { uri: `https://img.example.com/retained-revision-pressure-${index}.png` };
      releases.push(subscribeOriginalImageIdentity(originalImageDisplayIdentity(image), () => {}));
      markOriginalImageDisplayed(image);
    }
    expect(view.result.current).toBe(1);
    await view.rerender({ image: { ...source, headers: { ...source.headers } } });
    expect(view.result.current).toBe(1);

    const next = { ...source, headers: { 'X-WZ-Forum-Media-Identity': 'linuxdo:42' } };
    await view.rerender({ image: next });
    expect(view.result.current).toBe(0);
    await act(() => markOriginalImageDisplayed(next));
    expect(view.result.current).toBe(1);
    await act(() => markOriginalImageDisplayed(source));
    expect(view.result.current).toBe(1);
  } finally {
    await view.unmount();
    releases.forEach((release) => release());
  }
});

describe('topic block image loading', () => {
  let svgRendererDescriptor: PropertyDescriptor | undefined;
  let networkProxyDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    svgRendererDescriptor = Object.getOwnPropertyDescriptor(NativeModules, 'SvgRendererModule');
    networkProxyDescriptor = Object.getOwnPropertyDescriptor(NativeModules, 'NetworkProxyModule');
    defaultMediaSessionIdentity = `test:${expect.getState().currentTestName ?? 'topic-image'}`;
    mockSourceHeaders = undefined;
    mockExpoImageProps.mockClear();
    mockFlashListLayout.mockClear();
    mockInlineImageGetSize.mockClear();
    mockInlineImageGetSize.mockImplementation(() => undefined);
    mockUseImage.mockClear();
    mockVideoLayout = true;
    mockReplaceMediaSource.mockClear();
    mockCreateVideoPlayer.mockClear();
    mockVideoStatus = 'idle';
    mockVideoPlaying = false;
    mockVideoBufferedPosition = 0;
    mockVideoCurrentTime = 0;
    mockVideoDuration = 0;
    mockVideoTrack = null;
    mockReleasedVideoPlayerAccesses = 0;
    mockRetainReadNetworkGeneration.mockClear();
    mockReleaseReadNetworkGeneration.mockClear();
    mockGetDefaultUserAgent.mockReset();
    mockGetDefaultUserAgent.mockResolvedValue('native-provider-user-agent');
    mockRenderSvgPoster.mockClear();
    mockWebView.mockClear();
    mockVideoView.mockClear();
    Object.defineProperties(NativeModules, {
      SvgRendererModule: {
        configurable: true,
        enumerable: svgRendererDescriptor?.enumerable ?? true,
        writable: true,
        value: { fetchSvgDocument: mockFetchSvgDocument, renderPoster: mockRenderSvgPoster }
      },
      NetworkProxyModule: {
        configurable: true,
        enumerable: networkProxyDescriptor?.enumerable ?? true,
        writable: true,
        value: {
          retainReadNetworkGeneration: mockRetainReadNetworkGeneration,
          releaseReadNetworkGeneration: mockReleaseReadNetworkGeneration
        }
      }
    });
  });

  afterEach(() => {
    if (svgRendererDescriptor) Object.defineProperty(NativeModules, 'SvgRendererModule', svgRendererDescriptor);
    else delete NativeModules.SvgRendererModule;
    if (networkProxyDescriptor) Object.defineProperty(NativeModules, 'NetworkProxyModule', networkProxyDescriptor);
    else delete NativeModules.NetworkProxyModule;
  });

  it.each([
    ['block', 'img'],
    ['mixed', INLINE_FORUM_IMAGE_TAG]
  ])(
    'rejects a multi-touch %s image press without blocking later touch or accessibility activation',
    async (kind, rendererKey) => {
      const onOpenImagePreview = jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenImagePreview']>();
      const view = await render(
        <TopicImageHarness
          attributes={{ alt: 'touch preview image', src: imageUrl, width: '320', height: '240' }}
          rendererKey={rendererKey}
          onOpenImagePreview={onOpenImagePreview}
        />
      );
      try {
        const image = view.getByRole('button');
        const { target, touch } = createImageTouch();
        expect(image.props.onResponderGrant).toEqual(expect.any(Function));
        await fireEvent(image, 'responderGrant', touch(240, 1));
        await fireEvent(image, 'touchStart', touch(240, 1));
        // A second finger outside the image reaches its bubbling move without a local touchStart.
        if (kind === 'mixed') await fireEvent(image, 'touchStart', touch(240, 2));
        else await fireEvent(image, 'touchMove', touch(80, 2));
        await fireEvent(image, 'touchEnd', touch(80, 1));
        await fireEvent(image, 'responderMove', touch(70, 1));
        await fireEvent(image, 'touchEnd', touch(70, 0));
        await fireEvent(image, 'responderRelease', touch(70, 0));
        expect(onOpenImagePreview).not.toHaveBeenCalled();

        await fireEvent(image, 'responderGrant', touch(160, 1));
        await fireEvent(image, 'touchStart', touch(160, 1));
        await fireEvent(image, 'responderRelease', touch(160, 0));
        await fireEvent(image, 'touchEnd', touch(160, 0));
        expect(onOpenImagePreview).toHaveBeenCalledTimes(1);

        await fireEvent(image, 'responderGrant', touch(160, 1));
        await fireEvent(image, 'touchStart', touch(160, 1));
        await fireEvent(image, 'touchStart', touch(160, 2));
        await fireEvent(image, 'touchCancel', touch(160, 0));
        await fireEvent(image, 'responderTerminate', touch(160, 0));
        await fireEvent(image, 'click', { currentTarget: target, target, nativeEvent: {} });
        expect(onOpenImagePreview).toHaveBeenCalledTimes(2);
        expect(onOpenImagePreview.mock.calls.map(([url]) => url)).toEqual([imageUrl, imageUrl]);
      } finally {
        await view.unmount();
      }
    }
  );

  it('does not create an Expo Image source before the route coordinator grants a permit', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider active paused viewportRowKeys={['opening-row']}>
        <TopicBodyMediaRowBoundary rowKey="opening-row">
          <TopicImageHarness />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    expect(mockExpoImageProps).not.toHaveBeenCalled();
  });

  it('keeps stickers, link-card art, and iframe browsers unmounted while their row is paused', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider active paused viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <NodeSeekImageStickerHarness src={trailingStickerUrl} />
          <NodeSeekLinkCardHarness />
          <NodeSeekVideoStickerHarness />
          <NodeSeekIframeHarness />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    expect(mockExpoImageProps).not.toHaveBeenCalled();
    expect(mockWebView).not.toHaveBeenCalled();
  });

  it('renders the proxy block message instead of mounting an iframe WebView', async () => {
    const view = await render(<NodeSeekIframeHarness webViewBlockMessage="代理状态切换中" />);

    expect(view.getByText('代理状态切换中')).toBeTruthy();
    expect(mockWebView).not.toHaveBeenCalled();
    await view.rerender(<NodeSeekIframeHarness webViewBlockMessage="代理未生效" />);
    expect(view.getByText('代理未生效')).toBeTruthy();
    expect(view.queryByText('代理状态切换中')).toBeNull();
    expect(mockWebView).not.toHaveBeenCalled();
    await view.rerender(<NodeSeekIframeHarness webViewBlockMessage="" />);
    expect(view.queryByText('代理未生效')).toBeNull();
    expect(mockWebView).toHaveBeenCalled();
    expect(mockWebView).toHaveBeenCalledWith(
      expect.objectContaining({
        thirdPartyCookiesEnabled: false,
        style: expect.arrayContaining([expect.objectContaining({ backgroundColor: 'transparent' })])
      })
    );
  });

  it('does not let whitespace-only art consume the remaining media permit', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <ThreeMediaLeaseBlockers />
          {[' ', '\t', '\n', ' \t '].map((src, index) => (
            <NodeSeekCustomMediaHarness
              key={`blank-art-${index}`}
              rendererKey={FORUM_STICKER_TAG}
              attributes={{ alt: 'blank art', src }}
            />
          ))}
          <NodeSeekImageStickerHarness src={trailingStickerUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
  });

  it('gives link-card icon, thumbnail, and sticker independent image leases', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <ThreeMediaLeaseBlockers />
          <NodeSeekLinkCardHarness />
          <NodeSeekImageStickerHarness src={trailingStickerUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(latestImageProps(linkCardIconUrl)).toBeTruthy());
    expect(
      mockExpoImageProps.mock.calls.some(
        ([props]) => (props as MockExpoImageProps).source?.uri === linkCardThumbnailUrl
      )
    ).toBe(false);
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === trailingStickerUrl)
    ).toBe(false);
    const icon = latestImageProps(linkCardIconUrl);
    expect(icon).toEqual(
      expect.objectContaining({
        allowDownscaling: true,
        cachePolicy: 'disk',
        recyclingKey: expect.stringContaining(`nodeseek:4:${linkCardIconUrl}`)
      })
    );

    await act(() => icon.onDisplay?.());
    await waitFor(() => expect(latestImageProps(linkCardThumbnailUrl)).toBeTruthy());
    const thumbnail = latestImageProps(linkCardThumbnailUrl);
    expect(thumbnail).toEqual(
      expect.objectContaining({
        allowDownscaling: true,
        cachePolicy: 'disk',
        recyclingKey: expect.stringContaining(`nodeseek:4:${linkCardThumbnailUrl}`)
      })
    );
    expect(latestImageProps(linkCardIconUrl).recyclingKey).toBe(icon.recyclingKey);

    await act(() => thumbnail.onError?.({ error: 'thumbnail failed' }));
    await waitFor(() => expect(latestImageProps(linkCardThumbnailUrl).source).not.toBe(thumbnail.source));
    const retriedThumbnail = latestImageProps(linkCardThumbnailUrl);
    expect(retriedThumbnail.recyclingKey).toBe(thumbnail.recyclingKey);
    await act(() => retriedThumbnail.onError?.({ error: 'thumbnail retry failed' }));
    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
    expect(latestImageProps(trailingStickerUrl)).toEqual(
      expect.objectContaining({ allowDownscaling: true, cachePolicy: 'disk' })
    );
  });

  it('releases an admitted sticker lease when that renderer unmounts', async () => {
    const tree = (showFirst: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <ThreeMediaLeaseBlockers />
          {showFirst ? (
            <NodeSeekCustomMediaHarness
              key="first-sticker"
              rendererKey={FORUM_STICKER_TAG}
              attributes={{ alt: 'first sticker', src: trailingStickerUrl }}
            />
          ) : null}
          <NodeSeekCustomMediaHarness
            key="second-sticker"
            rendererKey={FORUM_STICKER_TAG}
            attributes={{ alt: 'second sticker', src: secondStickerUrl }}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));

    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === secondStickerUrl)
    ).toBe(false);

    await screen.rerender(tree(false));
    await waitFor(() => expect(latestImageProps(secondStickerUrl)).toBeTruthy());
  });

  it('settles video-sticker readiness and iframe load before admitting the next resource', async () => {
    const fallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';
    await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <ThreeMediaLeaseBlockers />
          <NodeSeekVideoStickerHarness />
          <NodeSeekIframeHarness />
          <NodeSeekImageStickerHarness src={trailingStickerUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(latestImageProps(fallbackUrl)).toBeTruthy());
    expect(mockWebView).not.toHaveBeenCalled();
    await act(() => latestImageProps(fallbackUrl).onDisplay?.());
    await waitFor(() =>
      expect(
        mockWebView.mock.calls.some(
          ([props]) => typeof (props as { source?: { html?: unknown } }).source?.html === 'string'
        )
      ).toBe(true)
    );
    const videoStickerWebView = mockWebView.mock.calls
      .map(
        ([props]) =>
          props as {
            onMessage?: (event: { nativeEvent: { data: string } }) => void;
            source?: { html?: string };
          }
      )
      .find((props) => typeof props.source?.html === 'string')!;

    await act(() => videoStickerWebView.onMessage?.({ nativeEvent: { data: 'wz-video-sticker-ready' } }));
    await waitFor(() =>
      expect(
        mockWebView.mock.calls.some(([props]) =>
          String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=1')
        )
      ).toBe(true)
    );
    const iframeWebView = mockWebView.mock.calls
      .map(([props]) => props as { onLoad?: () => void; source?: { uri?: string } })
      .find((props) => String(props.source?.uri || '').includes('aid=1'))!;
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === trailingStickerUrl)
    ).toBe(false);

    await act(() => iframeWebView.onLoad?.());
    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
  });

  it('keeps a progressing video-sticker bootstrap alive beyond sixty seconds', async () => {
    const fallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';
    const onDiagnosticFinish = jest.fn((_aggregate: unknown) => undefined);
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    try {
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider
          active
          diagnosticSession={{
            networkMediaCount: 2,
            plannedRowCount: 1,
            source: 'nodeseek',
            topicRef: 'topic-video-sticker-buffering'
          }}
          onDiagnosticFinish={onDiagnosticFinish}
          paused={false}
          viewportRowKeys={['special-media-row']}
        >
          <TopicBodyMediaRowBoundary rowKey="special-media-row">
            <NodeSeekVideoStickerHarness />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      await waitFor(() => expect(latestImageProps(fallbackUrl)).toBeTruthy());
      await act(() => latestImageProps(fallbackUrl).onDisplay?.());
      const latestVideoSticker = () =>
        mockWebView.mock.calls
          .map(
            ([props]) =>
              props as {
                onMessage?: (event: { nativeEvent: { data: string } }) => void;
                source?: { html?: string };
              }
          )
          .filter((props) => typeof props.source?.html === 'string')
          .at(-1)!;
      await waitFor(() => expect(latestVideoSticker()).toBeTruthy());
      expect(latestVideoSticker().source?.html).toContain("video.addEventListener('progress'");
      expect(latestVideoSticker().source?.html).toContain("video.addEventListener('loadedmetadata'");
      expect(latestVideoSticker().source?.html).toContain('wz-video-sticker-progress');

      for (let index = 0; index < 4; index += 1) {
        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        await act(() =>
          latestVideoSticker().onMessage?.({ nativeEvent: { data: `wz-video-sticker-progress:${index + 1}` } })
        );
      }

      await screen.unmount();
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(
        expect.objectContaining({ retryCount: 0, timeoutCount: 0, timerHighWater: 1 })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('remounts a failed video sticker once before releasing its slot', async () => {
    const fallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';
    await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <ThreeMediaLeaseBlockers />
          <NodeSeekVideoStickerHarness />
          <NodeSeekImageStickerHarness src={trailingStickerUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(latestImageProps(fallbackUrl)).toBeTruthy());
    await act(() => latestImageProps(fallbackUrl).onDisplay?.());
    await waitFor(() =>
      expect(
        mockWebView.mock.calls.filter(
          ([props]) => typeof (props as { source?: { html?: unknown } }).source?.html === 'string'
        )
      ).toHaveLength(1)
    );
    const firstVideoSticker = mockWebView.mock.calls
      .map(([props]) => props as { onError?: (event: unknown) => void; source?: { html?: string }; testID?: string })
      .find((props) => typeof props.source?.html === 'string')!;
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === trailingStickerUrl)
    ).toBe(false);

    await act(() => firstVideoSticker.onError?.({ nativeEvent: {} }));
    await waitFor(() =>
      expect(
        mockWebView.mock.calls.filter(
          ([props]) => typeof (props as { source?: { html?: unknown } }).source?.html === 'string'
        )
      ).toHaveLength(2)
    );
    const retriedVideoSticker = mockWebView.mock.calls
      .map(([props]) => props as { onError?: (event: unknown) => void; source?: { html?: string }; testID?: string })
      .filter((props) => typeof props.source?.html === 'string')
      .at(-1)!;
    expect(retriedVideoSticker.testID).not.toBe(firstVideoSticker.testID);
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === trailingStickerUrl)
    ).toBe(false);

    await act(() => retriedVideoSticker.onError?.({ nativeEvent: {} }));
    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
  });

  it('detaches a displayed Bilibili browser off route and lets the reader retry a failed embed', async () => {
    mockWebView.mockImplementation((props) => <View {...(props as { testID: string })} />);
    const tree = (active: boolean) => (
      <TopicBodyMediaCoordinatorProvider active={active} paused={false} viewportRowKeys={['embed']}>
        <TopicBodyMediaRowBoundary rowKey="embed">
          <NodeSeekIframeHarness />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    try {
      const screen = await render(tree(true));
      const embed = () => screen.getByTestId(/^topic-video-embed-(?!frame)/);
      await fireEvent(embed(), 'load');
      await screen.rerender(tree(false));
      expect(screen.queryByTestId(/^topic-video-embed-(?!frame)/)).toBeNull();
      await screen.rerender(tree(true));
      await fireEvent(embed(), 'error');
      await fireEvent(embed(), 'error');
      await fireEvent.press(screen.getByLabelText('视频加载失败，点按重试'));
      await fireEvent(embed(), 'load');
      expect(screen.queryByLabelText('视频加载失败，点按重试')).toBeNull();
    } finally {
      mockWebView.mockImplementation(() => null);
    }
  });

  it('settles an iframe error before admitting a second iframe', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['special-media-row']}>
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <ThreeMediaLeaseBlockers />
          <NodeSeekIframeHarness src={firstBilibiliIframeUrl} />
          <NodeSeekIframeHarness src={secondBilibiliIframeUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() =>
      expect(
        mockWebView.mock.calls.some(([props]) =>
          String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=1')
        )
      ).toBe(true)
    );
    expect(
      mockWebView.mock.calls.some(([props]) =>
        String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=2')
      )
    ).toBe(false);
    const firstIframe = mockWebView.mock.calls
      .map(([props]) => props as { onError?: (event: unknown) => void; source?: { uri?: string } })
      .find((props) => String(props.source?.uri || '').includes('aid=1'))!;

    await act(() => firstIframe.onError?.({ nativeEvent: {} }));
    await waitFor(() =>
      expect(
        mockWebView.mock.calls.filter(([props]) =>
          String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=1')
        )
      ).toHaveLength(2)
    );
    const retriedFirstIframe = mockWebView.mock.calls
      .map(([props]) => props as { onError?: (event: unknown) => void; source?: { uri?: string } })
      .filter((props) => String(props.source?.uri || '').includes('aid=1'))
      .at(-1)!;
    await act(() => retriedFirstIframe.onError?.({ nativeEvent: {} }));
    await waitFor(() =>
      expect(
        mockWebView.mock.calls.some(([props]) =>
          String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=2')
        )
      ).toBe(true)
    );
  });

  it('does not retain a native generation or create a video player while its row is paused', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider active paused viewportRowKeys={['video-row']}>
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <NodeSeekCustomMediaHarness
            rendererKey={FORUM_VIDEO_TAG}
            attributes={{ src: 'https://cdn.example.com/paused-video.mp4' }}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    expect(mockRetainReadNetworkGeneration).not.toHaveBeenCalled();
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
  });

  it('retains the exact native generation and creates a player only after video admission', async () => {
    const videoUrl = 'https://cdn.example.com/admitted-video.mp4';
    const tree = (blocked: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video-row']}>
        <TopicBodyMediaRowBoundary rowKey="video-row">
          {blocked ? <FourMediaLeaseBlockers /> : <ThreeMediaLeaseBlockers />}
          <NodeSeekCustomMediaHarness rendererKey={FORUM_VIDEO_TAG} attributes={{ src: videoUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));

    expect(mockRetainReadNetworkGeneration).not.toHaveBeenCalled();
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();

    await screen.rerender(tree(false));
    const generation = getReadNetworkRuntimeSnapshot().generation;
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledWith(generation));
    await waitFor(() =>
      expect(mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === videoUrl)).toBe(
        true
      )
    );
    expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-WZ-Read-Network-Generation': String(generation) }),
        uri: videoUrl
      })
    );
  });

  it('releases a retained generation exactly once when video source preparation fails', async () => {
    mockGetDefaultUserAgent.mockRejectedValueOnce(new Error('user agent unavailable'));
    const screen = await render(
      <ForumContentVideo
        mediaContext={nodeSeekVideoMediaContext}
        src="https://cdn.example.com/broken-video.mp4"
        theme={theme}
      />
    );
    await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalled());
    expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(mockRetainReadNetworkGeneration.mock.calls[0]?.[0]);
    await screen.unmount();
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1);
  });

  it('reports native video progress only when the buffered position advances', async () => {
    const progress = jest.fn();
    const admission = {
      admitted: true,
      attemptId: 'video-progress:1',
      failure: null,
      progress,
      retry: jest.fn(),
      settle: jest.fn()
    } as const;
    mockVideoStatus = 'loading';
    const tree = () => (
      <ForumContentVideo
        admission={admission}
        mediaContext={nodeSeekVideoMediaContext}
        src="https://cdn.example.com/progress-video.mp4"
        theme={theme}
      />
    );
    const screen = await render(tree());
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));

    expect(mockReplaceMediaSource.mock.results[0]?.value).toEqual(
      expect.objectContaining({ timeUpdateEventInterval: 1 })
    );
    expect(progress).not.toHaveBeenCalled();

    const player = mockReplaceMediaSource.mock.contexts.at(-1)!;
    const currentTime = jest.spyOn(player, 'currentTime', 'get');
    const buffered = jest.spyOn(player, 'bufferedPosition', 'get');
    mockVideoView.mockClear();
    const tick = (bufferedPosition: number) =>
      act(() => {
        mockVideoBufferedPosition = bufferedPosition;
        player.emit('timeUpdate', { currentTime: 0, bufferedPosition });
      });
    await tick(1);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenLastCalledWith(1);

    await tick(1);
    await tick(0.5);
    expect(progress).toHaveBeenCalledTimes(1);

    await tick(2);
    expect(progress).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenLastCalledWith(2);
    expect(mockVideoView).not.toHaveBeenCalled();
    await screen.rerender(tree());
    expect(currentTime).not.toHaveBeenCalled();
    expect(buffered).not.toHaveBeenCalled();
  });

  it('does not dispatch equal button options through the installed React Native prop differ', () => {
    const { diff } = jest.requireActual<{
      diff: (previous: object, next: object, attributes: object) => object | null;
    }>('react-native/Libraries/ReactNative/ReactFabricPublicInstance/ReactNativeAttributePayload');
    // Expo's native view adapter supplies a process callback without a diff override.
    const attributes = { buttonOptions: { process: (value: unknown) => value } };
    const previous = { buttonOptions: { showSettings: true, showBottomBar: true } };
    const next = { buttonOptions: { ...previous.buttonOptions } };
    expect(diff(previous, next, attributes)).toBeNull();
    next.buttonOptions.showBottomBar = false;
    expect(diff(previous, next, attributes)).toEqual(next);
  });

  it('keeps a continuously buffering native video alive beyond sixty seconds', async () => {
    const videoUrl = 'https://cdn.example.com/long-buffering-video.mp4';
    const onDiagnosticFinish = jest.fn((_aggregate: unknown) => undefined);
    mockVideoStatus = 'loading';
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    const tree = () => (
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-video-buffering'
        }}
        onDiagnosticFinish={onDiagnosticFinish}
        paused={false}
        viewportRowKeys={['video-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <CoordinatedVideoHarness src={videoUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    try {
      const screen = await render(tree());
      await waitFor(() =>
        expect(
          mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === videoUrl)
        ).toBe(true)
      );

      for (const bufferedPosition of [1, 2, 3, 4]) {
        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        const player = mockReplaceMediaSource.mock.contexts.at(-1)!;
        await act(() => {
          mockVideoBufferedPosition = bufferedPosition;
          player.emit('timeUpdate', { currentTime: 0, bufferedPosition });
        });
      }

      await screen.unmount();
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(
        expect.objectContaining({ retryCount: 0, timeoutCount: 0, timerHighWater: 1 })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['readyToPlay', 'error'] as const)(
    'settles %s before admitting the next body video',
    async (settledStatus) => {
      const recordedEvents = captureDiagnosticEvents();
      const firstVideoUrl = `https://cdn.example.com/${settledStatus}-first.mp4`;
      const secondVideoUrl = `https://cdn.example.com/${settledStatus}-second.mp4`;
      const tree = () => (
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video-row']}>
          <TopicBodyMediaRowBoundary rowKey="video-row">
            <ThreeMediaLeaseBlockers />
            <NodeSeekCustomMediaHarness
              key="first-video"
              rendererKey={FORUM_VIDEO_TAG}
              attributes={{ src: firstVideoUrl }}
            />
            <NodeSeekCustomMediaHarness
              key="second-video"
              rendererKey={FORUM_VIDEO_TAG}
              attributes={{ src: secondVideoUrl }}
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const screen = await render(tree());

      await waitFor(() =>
        expect(
          mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === firstVideoUrl)
        ).toBe(true)
      );
      expect(
        mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === secondVideoUrl)
      ).toBe(false);

      mockVideoStatus = settledStatus;
      await screen.rerender(tree());
      await waitFor(() =>
        expect(
          mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === secondVideoUrl)
        ).toBe(true)
      );
      expect(recordedEvents).toContainEqual(
        expect.objectContaining({
          operation: 'player-load',
          mediaKind: 'video',
          phase: 'finish',
          outcome: settledStatus === 'readyToPlay' ? 'success' : 'failure'
        })
      );
      expect(JSON.stringify(recordedEvents)).not.toContain(firstVideoUrl);
    }
  );

  it('releases a loading video admission and its exact generation when it unmounts', async () => {
    const firstVideoUrl = 'https://cdn.example.com/unmounted-first.mp4';
    const secondVideoUrl = 'https://cdn.example.com/unmounted-second.mp4';
    const tree = (showFirst: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video-row']}>
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <ThreeMediaLeaseBlockers />
          {showFirst ? (
            <NodeSeekCustomMediaHarness
              key="first-video"
              rendererKey={FORUM_VIDEO_TAG}
              attributes={{ src: firstVideoUrl }}
            />
          ) : null}
          <NodeSeekCustomMediaHarness
            key="second-video"
            rendererKey={FORUM_VIDEO_TAG}
            attributes={{ src: secondVideoUrl }}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));
    const generation = getReadNetworkRuntimeSnapshot().generation;

    await waitFor(() =>
      expect(
        mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === firstVideoUrl)
      ).toBe(true)
    );
    expect(
      mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === secondVideoUrl)
    ).toBe(false);

    await screen.rerender(tree(false));
    await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(generation));
    await waitFor(() =>
      expect(
        mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === secondVideoUrl)
      ).toBe(true)
    );
  });

  it('composes nested original-image gates with the inactive route gate', async () => {
    const Probe = () => <Text>{useOriginalImageUpgradeEnabled() ? 'original active' : 'original paused'}</Text>;
    const view = await render(
      <OriginalImageUpgradeBoundary enabled={false}>
        <OriginalImageUpgradeBoundary enabled>
          <Probe />
        </OriginalImageUpgradeBoundary>
      </OriginalImageUpgradeBoundary>
    );

    expect(view.getByText('original paused')).toBeTruthy();
  });

  it('gives an unknown host the owning forum profile in the native image view', async () => {
    await render(<TopicImageHarness />);

    expect(mockUseImage).not.toHaveBeenCalled();
    expect(mockExpoImageProps).toHaveBeenCalledWith(
      expect.objectContaining({
        cachePolicy: 'disk',
        priority: 'normal',
        source: expect.objectContaining({
          headers: expect.objectContaining({
            Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
            'Accept-Language': expect.any(String),
            Referer: 'https://www.yaohuo.me/',
            'X-WZ-Forum-Media-Source': 'yaohuo'
          }),
          uri: imageUrl
        })
      })
    );
  });

  it('restarts a same-source loading body image without changing visual identity', async () => {
    const view = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-body-runtime-remount'
        }}
        paused={false}
        viewportRowKeys={['body-image-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="body-image-row">
          <TopicImageHarness topicSource="nodeseek" />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const firstImage = latestImageProps(imageUrl);
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    const retriedImage = latestImageProps(imageUrl);
    expect(retriedImage.recyclingKey).toBe(firstImage.recyclingKey);
    expect(retriedImage.source).not.toBe(firstImage.source);
    await loadAndDisplayImage(firstImage, { height: 600, width: 400 });
    expect(view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    await loadAndDisplayImage(retriedImage, { height: 600, width: 400 });
    expect(view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
  });

  it('resets the loading body-image deadline before a runtime rotation remount', async () => {
    const onDiagnosticFinish = jest.fn((_aggregate: unknown) => undefined);
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    try {
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider
          active
          diagnosticSession={{
            networkMediaCount: 1,
            plannedRowCount: 1,
            source: 'nodeseek',
            topicRef: 'topic-body-runtime-deadline'
          }}
          onDiagnosticFinish={onDiagnosticFinish}
          paused={false}
          viewportRowKeys={['body-image-row']}
        >
          <TopicBodyMediaRowBoundary rowKey="body-image-row">
            <TopicImageHarness topicSource="nodeseek" />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const firstImage = latestImageProps(imageUrl);
      await act(async () => {
        jest.advanceTimersByTime(29_900);
      });
      const before = getReadNetworkRuntimeSnapshot();

      await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

      expect(latestImageProps(imageUrl).recyclingKey).toBe(firstImage.recyclingKey);
      expect(latestImageProps(imageUrl).source).not.toBe(firstImage.source);
      await act(async () => {
        jest.advanceTimersByTime(200);
      });
      await screen.unmount();
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(expect.objectContaining({ retryCount: 0, timeoutCount: 0 }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps an already displayed body image mounted across runtime rotation', async () => {
    const view = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-body-runtime-displayed'
        }}
        paused={false}
        viewportRowKeys={['body-image-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="body-image-row">
          <TopicImageHarness topicSource="nodeseek" />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const displayedImage = latestImageProps(imageUrl);
    await loadAndDisplayImage(displayedImage);
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(latestImageProps(imageUrl).recyclingKey).toBe(displayedImage.recyclingKey);
    expect(view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
  });

  it('ignores an original-image display callback after its renderer unmounts', async () => {
    const displayUrl = 'https://img.example.com/unmounted-display.png';
    const originalUrl = 'https://img.example.com/unmounted-original.png';
    const view = await render(<TopicImageHarness attributes={{ src: displayUrl, 'data-original': originalUrl }} />);
    await loadAndDisplayImage(latestImageProps(displayUrl));
    const pending = latestImageProps(originalUrl);
    const source = pending.source!;
    const revision = originalImageDisplayRevision(source);
    await view.unmount();
    await act(() => pending.onDisplay?.());
    expect(originalImageDisplayRevision(source)).toBe(revision);
  });

  it('retries only the still-loading original upgrade layer', async () => {
    const displayUrl = 'https://cdn.example.com/runtime-display.png';
    const originalUrl = 'https://cdn.example.com/runtime-original.png';
    await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 2,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-original-runtime-remount'
        }}
        paused={false}
        viewportRowKeys={['original-image-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="original-image-row">
          <TopicImageHarness
            attributes={{ alt: '运行时轮换图片', 'data-original': originalUrl, src: displayUrl }}
            topicSource="nodeseek"
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const displayImage = latestImageProps(displayUrl);
    await loadAndDisplayImage(displayImage);
    const firstOriginal = latestImageProps(originalUrl);
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    const retriedOriginal = latestImageProps(originalUrl);
    expect(latestImageProps(displayUrl).recyclingKey).toBe(displayImage.recyclingKey);
    expect(retriedOriginal.recyclingKey).toBe(firstOriginal.recyclingKey);
    expect(retriedOriginal.source).not.toBe(firstOriginal.source);
    await act(() => firstOriginal.onError?.({ error: 'stale old generation' }));
    expect(latestImageProps(originalUrl).recyclingKey).toBe(retriedOriginal.recyclingKey);
  });

  it('resets the loading original-image deadline before a runtime rotation remount', async () => {
    const displayUrl = 'https://cdn.example.com/runtime-deadline-display.png';
    const originalUrl = 'https://cdn.example.com/runtime-deadline-original.png';
    const onDiagnosticFinish = jest.fn((_aggregate: unknown) => undefined);
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    try {
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider
          active
          diagnosticSession={{
            networkMediaCount: 2,
            plannedRowCount: 1,
            source: 'nodeseek',
            topicRef: 'topic-original-runtime-deadline'
          }}
          onDiagnosticFinish={onDiagnosticFinish}
          paused={false}
          viewportRowKeys={['original-image-row']}
        >
          <TopicBodyMediaRowBoundary rowKey="original-image-row">
            <TopicImageHarness
              attributes={{ alt: '运行时轮换原图', 'data-original': originalUrl, src: displayUrl }}
              topicSource="nodeseek"
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      await loadAndDisplayImage(latestImageProps(displayUrl));
      const firstOriginal = latestImageProps(originalUrl);
      await act(async () => {
        jest.advanceTimersByTime(29_900);
      });
      const before = getReadNetworkRuntimeSnapshot();

      await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

      expect(latestImageProps(originalUrl).recyclingKey).toBe(firstOriginal.recyclingKey);
      expect(latestImageProps(originalUrl).source).not.toBe(firstOriginal.source);
      await act(async () => {
        jest.advanceTimersByTime(200);
      });
      await screen.unmount();
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(expect.objectContaining({ retryCount: 0, timeoutCount: 0 }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not let runtime rotation bypass an exhausted original-image retry budget', async () => {
    const displayUrl = 'https://cdn.example.com/failed-runtime-display.png';
    const originalUrl = 'https://cdn.example.com/failed-runtime-original.png';
    const view = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 2,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-original-runtime-exhausted'
        }}
        paused={false}
        viewportRowKeys={['failed-original-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="failed-original-row">
          <TopicImageHarness
            attributes={{ alt: '失败原图', 'data-original': originalUrl, src: displayUrl }}
            topicSource="nodeseek"
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await loadAndDisplayImage(latestImageProps(displayUrl));
    const firstOriginal = latestImageProps(originalUrl);
    await act(() => firstOriginal.onError?.({ error: 'first original failure' }));
    const retriedOriginal = latestImageProps(originalUrl);
    expect(retriedOriginal.recyclingKey).toBe(firstOriginal.recyclingKey);
    expect(retriedOriginal.source).not.toBe(firstOriginal.source);
    await act(() => retriedOriginal.onError?.({ error: 'second original failure' }));
    expect(view.queryByTestId('topic-image-original')).toBeNull();
    const originalRenderCount = mockExpoImageProps.mock.calls.filter(
      ([props]) => (props as MockExpoImageProps).source?.uri === originalUrl
    ).length;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(
      mockExpoImageProps.mock.calls.filter(([props]) => (props as MockExpoImageProps).source?.uri === originalUrl)
    ).toHaveLength(originalRenderCount);
    expect(view.queryByTestId('topic-image-original')).toBeNull();
  });

  it('remounts bounded media on runtime rotation', async () => {
    const inlineUrl = 'https://img.example.com/runtime-inline.png';
    const view = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 5,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-special-media-runtime'
        }}
        paused={false}
        viewportRowKeys={['special-media-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="special-media-row">
          <TopicImageHarness
            attributes={{ alt: 'inline', class: 'emoji', height: '24', src: inlineUrl, width: '24' }}
            topicSource="nodeseek"
          />
          <NodeSeekImageStickerHarness src={trailingStickerUrl} />
          <NodeSeekLinkCardHarness />
          <NodeSeekIframeHarness />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const runningUrls = [trailingStickerUrl, linkCardIconUrl, linkCardThumbnailUrl];
    await waitFor(() => runningUrls.forEach((url) => expect(latestImageProps(url)).toBeTruthy()));
    const firstImages = runningUrls.map((url) => latestImageProps(url));
    const firstInlineImage = view.getByTestId('topic-inline-image');
    const firstInlineUri = firstInlineImage.props.source.uri;
    expect(
      mockWebView.mock.calls.some(([props]) =>
        String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=1')
      )
    ).toBe(false);
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    await waitFor(() => expect(view.getByTestId('topic-inline-image')).not.toBe(firstInlineImage));
    expect(view.getByTestId('topic-inline-image').props.source.uri).toBe(firstInlineUri);
    runningUrls.forEach((url, index) => expect(latestImageProps(url).source).not.toBe(firstImages[index]?.source));
    runningUrls.forEach((url, index) =>
      expect(latestImageProps(url).recyclingKey).toBe(firstImages[index]?.recyclingKey)
    );
    expect(
      mockWebView.mock.calls.some(([props]) =>
        String((props as { source?: { uri?: string } }).source?.uri || '').includes('aid=1')
      )
    ).toBe(false);
  });

  it('remounts an admitted iframe through the coordinator runtime attempt', async () => {
    await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-iframe-runtime'
        }}
        paused={false}
        viewportRowKeys={['iframe-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="iframe-row">
          <NodeSeekIframeHarness />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const iframeCalls = () =>
      mockWebView.mock.calls
        .map(([props]) => props as { source?: { uri?: string }; testID?: string })
        .filter((props) => String(props.source?.uri || '').includes('aid=1'));
    await waitFor(() => expect(iframeCalls()).toHaveLength(1));
    const firstAttemptId = iframeCalls()[0]?.testID;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    await waitFor(() => expect(iframeCalls()).toHaveLength(2));
    expect(iframeCalls().at(-1)?.testID).not.toBe(firstAttemptId);
  });

  it('remounts only an unhealthy same-source video player', async () => {
    const videoUrl = 'https://cdn.example.com/runtime-video.mp4';
    const tree = () => (
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-video-runtime'
        }}
        paused={false}
        viewportRowKeys={['video-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <CoordinatedVideoHarness src={videoUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const before = getReadNetworkRuntimeSnapshot();
    const loadingVideo = await render(tree());
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const loadingPlayerCount = mockReplaceMediaSource.mock.calls.length;

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(loadingPlayerCount + 1));
    await loadingVideo.unmount();
    mockRetainReadNetworkGeneration.mockClear();
    mockReleaseReadNetworkGeneration.mockClear();

    mockVideoStatus = 'readyToPlay';
    const healthyPlayerCountBeforeRender = mockReplaceMediaSource.mock.calls.length;
    const healthyVideo = await render(tree());
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCountBeforeRender + 1));
    const healthyPlayerCount = mockReplaceMediaSource.mock.calls.length;
    const current = getReadNetworkRuntimeSnapshot();
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenLastCalledWith(current.generation));

    await act(() => publishReadNetworkRuntimeRotation(current.generation + 1, 'nodeseek'));

    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCount);
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalledWith(current.generation);

    await act(() => publishReadNetworkRuntimeRotation(current.generation + 2, 'linuxdo'));

    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCount);
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalledWith(current.generation);

    mockVideoStatus = 'error';
    await healthyVideo.rerender(tree());
    await waitFor(() => expect(healthyVideo.getByLabelText('视频加载失败，点按重试')).toBeTruthy());
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCount);
    await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(current.generation));
    await healthyVideo.unmount();
  });

  it('resets the loading video deadline before a runtime rotation remount', async () => {
    const videoUrl = 'https://cdn.example.com/runtime-deadline-video.mp4';
    const onDiagnosticFinish = jest.fn((_aggregate: unknown) => undefined);
    mockVideoStatus = 'loading';
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    try {
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider
          active
          diagnosticSession={{
            networkMediaCount: 1,
            plannedRowCount: 1,
            source: 'nodeseek',
            topicRef: 'topic-video-runtime-deadline'
          }}
          onDiagnosticFinish={onDiagnosticFinish}
          paused={false}
          viewportRowKeys={['video-row']}
        >
          <TopicBodyMediaRowBoundary rowKey="video-row">
            <CoordinatedVideoHarness src={videoUrl} />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      await waitFor(() =>
        expect(
          mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === videoUrl)
        ).toBe(true)
      );
      const firstPlayerCount = mockReplaceMediaSource.mock.calls.length;
      await act(async () => {
        jest.advanceTimersByTime(29_900);
      });
      const before = getReadNetworkRuntimeSnapshot();

      await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

      await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(firstPlayerCount + 1));
      await act(async () => {
        jest.advanceTimersByTime(200);
      });
      await screen.unmount();
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(expect.objectContaining({ retryCount: 0, timeoutCount: 0 }));
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    { kind: 'audio', rendererKey: FORUM_AUDIO_TAG },
    { kind: 'video', rendererKey: FORUM_VIDEO_TAG }
  ])('waits for the actual browser identity before creating the first $kind player', async ({ kind, rendererKey }) => {
    let resolveUserAgent: ((value: string) => void) | undefined;
    const userAgent = new Promise<string>((resolve) => {
      resolveUserAgent = resolve;
    });
    mockGetDefaultUserAgent.mockImplementationOnce(() => userAgent);
    const mediaUrl = `https://cdn.example.com/identity-gated.${kind === 'audio' ? 'mp3' : 'mp4'}`;
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['media-row']}>
        <TopicBodyMediaRowBoundary rowKey="media-row">
          <NodeSeekCustomMediaHarness rendererKey={rendererKey} attributes={{ src: mediaUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    try {
      await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(1));
      expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
      expect(mockReplaceMediaSource).not.toHaveBeenCalled();
      await act(() => resolveUserAgent?.('resolved-browser-identity'));
      await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
      expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: mediaUrl,
          useCaching: true,
          headers: expect.objectContaining({
            'User-Agent': 'resolved-browser-identity',
            'X-WZ-Forum-Media-Identity': 'nodeseek:4'
          })
        })
      );
      expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
      await act(() => resolveUserAgent?.('resolved-browser-identity'));
    }
  });

  it.each([
    { kind: 'audio', rendererKey: FORUM_AUDIO_TAG, action: 'unmount' },
    { kind: 'video', rendererKey: FORUM_VIDEO_TAG, action: 'unmount' },
    { kind: 'audio', rendererKey: FORUM_AUDIO_TAG, action: 'epoch' },
    { kind: 'video', rendererKey: FORUM_VIDEO_TAG, action: 'epoch' }
  ])('isolates a pending $kind identity after $action', async ({ kind, rendererKey, action }) => {
    let resolveUserAgent: ((value: string) => void) | undefined;
    const userAgent = new Promise<string>((resolve) => {
      resolveUserAgent = resolve;
    });
    mockGetDefaultUserAgent.mockImplementation(() => userAgent);
    const mediaUrl = `https://cdn.example.com/cancel-identity.${kind === 'audio' ? 'mp3' : 'mp4'}`;
    const tree = (epoch: number) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['media-row']}>
        <TopicBodyMediaRowBoundary rowKey="media-row">
          <NodeSeekCustomMediaHarness
            rendererKey={rendererKey}
            attributes={{ src: mediaUrl }}
            mediaSessionIdentity={`nodeseek:${epoch}`}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(4));
    try {
      await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1));
      expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
      if (action === 'unmount') await screen.unmount();
      else await screen.rerender(tree(5));
      await act(() => resolveUserAgent?.('resolved-browser-identity'));
      if (action === 'unmount') {
        expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
        expect(mockReplaceMediaSource).not.toHaveBeenCalled();
        await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1));
      } else {
        await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
        expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
          expect.objectContaining({
            uri: mediaUrl,
            headers: expect.objectContaining({
              'User-Agent': 'resolved-browser-identity',
              'X-WZ-Forum-Media-Identity': 'nodeseek:5'
            })
          })
        );
      }
    } finally {
      if (action !== 'unmount') await screen.unmount();
      await act(() => resolveUserAgent?.('resolved-browser-identity'));
    }
  });

  it.each([
    { kind: 'audio', rendererKey: FORUM_AUDIO_TAG, retryLabel: '音频加载失败，点按重试' },
    { kind: 'video', rendererKey: FORUM_VIDEO_TAG, retryLabel: '视频加载失败，点按重试' }
  ])(
    'settles a rejected $kind browser identity and prepares it again on explicit retry',
    async ({ kind, rendererKey, retryLabel }) => {
      mockGetDefaultUserAgent.mockRejectedValueOnce(new Error('native provider unavailable'));
      const mediaUrl = `https://cdn.example.com/retry-identity.${kind === 'audio' ? 'mp3' : 'mp4'}`;
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['media-row']}>
          <TopicBodyMediaRowBoundary rowKey="media-row">
            <NodeSeekCustomMediaHarness rendererKey={rendererKey} attributes={{ src: mediaUrl }} />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      await waitFor(() => expect(screen.getByLabelText(retryLabel)).toBeTruthy());
      expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
      expect(mockReplaceMediaSource).not.toHaveBeenCalled();
      expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1);
      await fireEvent.press(screen.getByLabelText(retryLabel));
      await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
      expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: mediaUrl,
          headers: expect.objectContaining({ 'User-Agent': 'native-provider-user-agent' })
        })
      );
      expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2);
    }
  );

  it('rejects an audio browser identity arriving after the preparation deadline and allows explicit retry', async () => {
    let resolveUserAgent: ((value: string) => void) | undefined;
    const userAgent = new Promise<string>((resolve) => {
      resolveUserAgent = resolve;
    });
    mockGetDefaultUserAgent.mockImplementationOnce(() => userAgent);
    jest.useFakeTimers();
    try {
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['audio-row']}>
          <TopicBodyMediaRowBoundary rowKey="audio-row">
            <NodeSeekCustomMediaHarness
              rendererKey={FORUM_AUDIO_TAG}
              attributes={{ src: 'https://cdn.example.com/late-identity.mp3' }}
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1));
      await act(() => jest.advanceTimersByTime(30_001));
      expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy();
      await act(() => resolveUserAgent?.('late-browser-identity'));
      expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
      expect(mockReplaceMediaSource).not.toHaveBeenCalled();
      await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
      await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
      await screen.unmount();
    } finally {
      await act(() => resolveUserAgent?.('late-browser-identity'));
      jest.useRealTimers();
    }
  });

  it('retries a loading unmanaged video when its source rotated before another source in one render', async () => {
    const generation = getReadNetworkRuntimeSnapshot().generation;
    mockVideoStatus = 'loading';
    const video = await render(
      <ForumContentVideo
        mediaContext={{ contentSource: 'nodeseek', sessionIdentity: 'nodeseek:coalesced-video' }}
        src="https://cdn.example.com/coalesced-video.mp4"
        theme={theme}
      />
    );
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    await act(() => {
      publishReadNetworkRuntimeRotation(generation + 1, 'nodeseek');
      publishReadNetworkRuntimeRotation(generation + 2, 'linuxdo');
    });
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(2));
    expect(mockRetainReadNetworkGeneration).toHaveBeenLastCalledWith(generation + 2);
    await video.unmount();
  });

  it('creates no video player until its native generation lease is acquired', async () => {
    const leasedGeneration = getReadNetworkRuntimeSnapshot().generation;
    let resolveRetain: ((lease: { generation: number; retained: boolean }) => void) | undefined;
    mockRetainReadNetworkGeneration.mockImplementationOnce(
      () =>
        new Promise<{ generation: number; retained: boolean }>((resolve) => {
          resolveRetain = resolve;
        })
    );

    const video = await render(
      <ForumContentVideo
        mediaContext={{ contentSource: 'nodeseek', sessionIdentity: 'nodeseek:lease-gate' }}
        src="https://cdn.example.com/lease-gated-video.mp4"
        theme={theme}
      />
    );

    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(1));
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();

    await act(() => publishReadNetworkRuntimeRotation(leasedGeneration + 1, 'linuxdo'));
    await act(() => resolveRetain?.({ generation: leasedGeneration, retained: true }));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-WZ-Read-Network-Generation': String(leasedGeneration)
        })
      })
    );
    await video.unmount();
  });

  it('reacquires the native current generation when the JS snapshot is stale', async () => {
    const staleGeneration = getReadNetworkRuntimeSnapshot().generation;
    const nativeCurrentGeneration = staleGeneration + 1;
    mockRetainReadNetworkGeneration.mockResolvedValueOnce({
      generation: nativeCurrentGeneration,
      retained: false
    });

    const video = await render(
      <ForumContentVideo
        mediaContext={{ contentSource: 'yaohuo', sessionIdentity: 'yaohuo:native-publish-window' }}
        src="https://cdn.example.com/native-publish-window.mp4"
        theme={theme}
      />
    );

    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenNthCalledWith(1, staleGeneration));
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenNthCalledWith(2, nativeCurrentGeneration));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-WZ-Read-Network-Generation': String(nativeCurrentGeneration)
        })
      })
    );
    await video.unmount();
  });

  it('reacquires the native current generation for managed video before JS applies publish', async () => {
    const videoUrl = 'https://cdn.example.com/managed-native-publish-window.mp4';
    const staleGeneration = getReadNetworkRuntimeSnapshot().generation;
    const nativeCurrentGeneration = staleGeneration + 1;
    mockRetainReadNetworkGeneration.mockResolvedValueOnce({
      generation: nativeCurrentGeneration,
      retained: false
    });

    const video = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-managed-native-publish-window'
        }}
        paused={false}
        viewportRowKeys={['video-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <CoordinatedVideoHarness src={videoUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenNthCalledWith(1, staleGeneration));
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenNthCalledWith(2, nativeCurrentGeneration));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-WZ-Read-Network-Generation': String(nativeCurrentGeneration)
        })
      })
    );
    expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(2);
    await video.unmount();
  });

  it('settles a managed video lease rejected at the same native generation without looping', async () => {
    const generation = getReadNetworkRuntimeSnapshot().generation;
    mockRetainReadNetworkGeneration
      .mockResolvedValueOnce({ generation, retained: false })
      .mockResolvedValueOnce({ generation, retained: false });

    const video = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{
          networkMediaCount: 1,
          plannedRowCount: 1,
          source: 'nodeseek',
          topicRef: 'topic-managed-native-lease-failure'
        }}
        paused={false}
        viewportRowKeys={['video-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <CoordinatedVideoHarness src="https://cdn.example.com/managed-native-lease-failure.mp4" />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(video.getByLabelText('视频加载失败，点按重试')).toBeTruthy());
    expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(1);
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
    await fireEvent.press(video.getByLabelText('视频加载失败，点按重试'));
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(2));
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
    await video.unmount();
  });

  it('requests the smallest responsive candidate that fits the body pixels', async () => {
    const selectedUrl = 'https://img.example.com/body-640.png';
    await render(
      <TopicImageHarness
        attributes={{
          alt: '响应式图片',
          src: 'https://img.example.com/fallback-original.png',
          srcset: `https://img.example.com/body-320.png 320w, ${selectedUrl} 640w, https://img.example.com/original-2000.png 2000w`
        }}
      />
    );

    expect(latestImageProps(selectedUrl).source).toEqual(expect.objectContaining({ uri: selectedUrl }));
    expect(
      mockExpoImageProps.mock.calls.some(
        ([props]) => (props as MockExpoImageProps).source?.uri === 'https://img.example.com/original-2000.png'
      )
    ).toBe(false);
  });

  it('starts the low-priority original only after the display image is shown', async () => {
    const displayUrl = 'https://img.example.com/progressive-display.png';
    const originalUrl = 'https://img.example.com/progressive-original.png';
    mockSourceHeaders = { Referer: 'https://img.example.com/topic' };
    const screen = await render(
      <TopicImageHarness
        attributes={{
          alt: '渐进图片',
          'data-original': originalUrl,
          src: displayUrl
        }}
      />
    );
    const displayProps = latestImageProps(displayUrl);

    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === originalUrl)
    ).toBe(false);
    await act(() =>
      displayProps.onLoad?.({
        cacheType: 'none',
        source: { height: 600, mediaType: 'image/png', url: displayUrl, width: 400 }
      })
    );
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === originalUrl)
    ).toBe(false);

    await act(() => displayProps.onDisplay?.());
    const originalProps = latestImageProps(originalUrl);
    expect(originalProps).toEqual(
      expect.objectContaining({
        priority: 'low',
        source: expect.objectContaining({
          headers: expect.objectContaining({ Referer: 'https://www.yaohuo.me/' }),
          uri: originalUrl
        }),
        testID: 'topic-image-original',
        transition: 150
      })
    );
    expect(originalProps.placeholder).toBeUndefined();
    expect(screen.getByTestId('expo-image')).toBeTruthy();
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    const dimensionsBeforeUpgrade = StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style);

    await act(() => originalProps.onDisplay?.());

    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject(
      dimensionsBeforeUpgrade
    );
    expect(screen.getByTestId('expo-image')).toBeTruthy();
    expect(screen.getByTestId('topic-image-original')).toBeTruthy();
  });

  it('keeps one original request source across a successful display revision', async () => {
    const displayUrl = 'https://img.example.com/stable-key-display.png';
    const originalUrl = 'https://img.example.com/stable-key-original.png';
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['stable-original-row']}>
        <TopicBodyMediaRowBoundary rowKey="stable-original-row">
          <TopicImageHarness
            attributes={{ alt: '稳定原图', 'data-original': originalUrl, src: displayUrl }}
            mediaSessionIdentity="yaohuo:2"
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await loadAndDisplayImage(latestImageProps(displayUrl));
    const firstOriginal = latestImageProps(originalUrl);
    const recyclingKey = firstOriginal.recyclingKey;
    const requestSource = firstOriginal.source;

    await act(() => firstOriginal.onDisplay?.());
    await waitFor(() => expect(screen.getByTestId('topic-image-original')).toBeTruthy());
    expect(latestImageProps(originalUrl)).toEqual(expect.objectContaining({ recyclingKey, source: requestSource }));
    expect(latestImageProps(originalUrl).source).toBe(requestSource);
    expect(screen.getByTestId('expo-image')).toBeTruthy();
  });

  it('does not duplicate a request when display and original URLs match', async () => {
    const sharedUrl = 'https://img.example.com/already-original.png';
    const screen = await render(
      <TopicImageHarness
        attributes={{
          'data-original': sharedUrl,
          src: sharedUrl
        }}
      />
    );

    await loadAndDisplayImage(latestImageProps(sharedUrl));

    expect(screen.queryByTestId('topic-image-original')).toBeNull();
  });

  it('keeps fullscreen readiness scoped by media epoch without bypassing a closed viewport gate', async () => {
    const displayUrl = 'https://img.example.com/gated-display.png';
    const originalUrl = 'https://img.example.com/gated-original.png';
    const screen = await render(
      <TopicImageHarness
        attributes={{ 'data-original': originalUrl, src: displayUrl }}
        mediaSessionIdentity="yaohuo:2"
        originalImageUpgradeEnabled={false}
      />
    );

    await loadAndDisplayImage(latestImageProps(displayUrl));
    expect(screen.queryByTestId('topic-image-original')).toBeNull();

    await act(() =>
      markOriginalImageDisplayed(
        imageSourceFromUrl(originalUrl, {
          mediaContext: { contentSource: 'yaohuo', sessionIdentity: 'yaohuo:1' }
        })
      )
    );
    expect(screen.queryByTestId('topic-image-original')).toBeNull();

    await act(() =>
      markOriginalImageDisplayed(
        imageSourceFromUrl(originalUrl, {
          mediaContext: { contentSource: 'yaohuo', sessionIdentity: 'yaohuo:2' }
        })
      )
    );
    expect(screen.queryByTestId('topic-image-original')).toBeNull();

    await screen.rerender(
      <TopicImageHarness
        attributes={{ 'data-original': originalUrl, src: displayUrl }}
        mediaSessionIdentity="yaohuo:2"
        originalImageUpgradeEnabled
      />
    );
    await waitFor(() => expect(screen.getByTestId('topic-image-original')).toBeTruthy());
    expect(latestImageProps(originalUrl).source).toEqual(
      expect.objectContaining({
        cacheKey: `yaohuo:2:${originalUrl}`
      })
    );
  });

  it('opens the tapped original when different topic images share one display thumbnail', async () => {
    const display = 'https://images.example.com/card-thumbnail.png';
    const first = 'https://images.example.com/image-first.png';
    const second = 'https://images.example.com/image-second.png';
    const content = [
      `<p><img src="${display}" data-original="${first}" alt="第一张" width="320" height="240"></p>`,
      `<p><img src="${display}" data-original="${second}" alt="第二张" width="320" height="240"></p>`
    ].join('');
    const compiled = compileForumContent({
      html: sanitizeContentHtml(content, 'https://linux.do/t/123'),
      role: 'opening',
      source: 'linuxdo'
    });
    const catalog = projectImagePreviewCatalog(prepareImagePreviewCatalog(compiled.previewImages, 320, 2));
    expect(catalog.items.map((item) => item.originalUri)).toEqual([first, second]);
    let selected: ImagePreviewItem | undefined;
    const imageAttributes = compiled.rows
      .flatMap((row) => ('html' in row ? parseForumContentHtml(row.html).querySelectorAll('img') : []))
      .map((element) => element.attributes);
    const view = await render(
      <>
        {imageAttributes.map((attributes) => (
          <TopicImageHarness
            attributes={attributes}
            key={attributes.alt}
            onOpenImagePreview={(url, size, _poster, policy, original) => {
              const preview = imagePreviewListFromCatalog(catalog, url, 'linuxdo', size, policy, original);
              selected = imagePreviewItemAt(preview, preview.index);
            }}
            topicSource="linuxdo"
          />
        ))}
      </>
    );
    try {
      await fireEvent.press(view.getAllByLabelText('测试图片')[0]);
      expect(selected).toMatchObject({ displayUri: display, originalUri: first });
      await fireEvent.press(view.getAllByLabelText('测试图片')[1]);
      expect(selected).toMatchObject({ displayUri: display, originalUri: second });
    } finally {
      await view.unmount();
    }
  });

  it('raises a tapped original to high priority and keeps the display image on background failure', async () => {
    const displayUrl = 'https://img.example.com/failure-display.png';
    const originalUrl = 'https://img.example.com/failure-original.png';
    const onOpenImagePreview = jest.fn();
    const screen = await render(
      <TopicImageHarness
        attributes={{ alt: '渐进失败图片', 'data-original': originalUrl, src: displayUrl }}
        mediaSessionIdentity="yaohuo:2"
        originalImageUpgradeEnabled={false}
        onOpenImagePreview={onOpenImagePreview}
      />
    );

    await fireEvent.press(screen.getByLabelText('测试图片'));
    expect(latestImageProps(originalUrl).priority).toBe('high');
    expect(onOpenImagePreview).toHaveBeenCalledWith(displayUrl, undefined, undefined, undefined, originalUrl);
    await loadAndDisplayImage(latestImageProps(displayUrl));
    await act(() => latestImageProps(originalUrl).onError?.({ error: 'background failed' }));

    expect(screen.queryByTestId('topic-image-original')).toBeNull();
    expect(screen.queryByText('测试图片')).toBeNull();
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);

    await act(() =>
      markOriginalImageDisplayed(
        imageSourceFromUrl(originalUrl, {
          mediaContext: { contentSource: 'yaohuo', sessionIdentity: 'yaohuo:2' }
        })
      )
    );
    await waitFor(() => expect(screen.getByTestId('topic-image-original')).toBeTruthy());
  });

  it('accepts a displayed image with zero size and updates its layout when the decoder supplies dimensions', async () => {
    const src = 'https://img.example.com/late-dimensions.png';
    const screen = await render(<TopicImageHarness attributes={{ src }} />);
    const image = latestImageProps(src);
    await loadAndDisplayImage(image, { width: 0, height: 0 });
    expect(screen.root?.queryAll((node) => node.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    await act(() =>
      image.onLoad?.({ cacheType: 'none', source: { url: src, width: 320, height: 600, mediaType: 'image/png' } })
    );
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      width: 320,
      height: 600
    });
  });

  it('chooses the selected picture referrer policy for two lightboxes with the same original', async () => {
    const opened = jest.fn();
    const href = 'https://img.example.com/shared-original.jpg';
    const screen = await render(
      <>
        <TopicImageHarness
          attributes={{ href }}
          rendererKey="a"
          picturePolicy="no-referrer"
          onOpenImagePreview={opened}
        />
        <TopicImageHarness attributes={{ href }} rendererKey="a" picturePolicy="origin" onOpenImagePreview={opened} />
      </>
    );
    await fireEvent.press(screen.getByLabelText('no-referrer'), {});
    await fireEvent.press(screen.getByLabelText('origin'), {});
    expect(opened.mock.calls.map((args) => [args[0], args[3], args[4]])).toEqual([
      [href, 'no-referrer', href],
      [href, 'origin', href]
    ]);
  });

  it('releases a generation after React abandons the suspended video view before its first commit', async () => {
    const waiting = new Promise<never>(() => undefined);
    mockVideoView.mockImplementation(() => {
      throw waiting;
    });
    try {
      const screen = await render(
        <React.Suspense fallback={<Text>waiting for view</Text>}>
          <ForumContentVideo
            mediaContext={nodeSeekVideoMediaContext}
            src="https://cdn.example.com/suspended.mp4"
            theme={theme}
          />
        </React.Suspense>
      );
      await waitFor(() => expect(screen.getByText('waiting for view')).toBeTruthy());
      expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(1);
      await screen.unmount();
      expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1);
    } finally {
      mockVideoView.mockImplementation(() => null);
    }
  });

  it('keeps one loading indicator until the native image is displayed', async () => {
    const screen = await render(<TopicImageHarness />);
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 240,
      width: 320
    });
    const imageProps = latestImageProps(imageUrl);
    await act(() =>
      imageProps.onLoad?.({
        cacheType: 'none',
        source: { height: 600, mediaType: 'image/png', url: imageUrl, width: 400 }
      })
    );
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 480,
      width: 320
    });
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    await act(() => imageProps.onDisplay?.());
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
  });

  it('bounds a large cooked image to its table-cell content width', async () => {
    const tableImageUrl = 'https://img.example.com/table-cell.png';
    const screen = await render(
      <TopicImageHarness
        attributes={{ alt: '表格图片', height: '1080', src: tableImageUrl, width: '1920' }}
        contentWidth={140}
      />
    );

    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 79,
      width: 140
    });
    await loadAndDisplayImage(latestImageProps(tableImageUrl), { height: 1080, width: 1920 });
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 79,
      width: 140
    });
  });

  it('keeps a displayed image mounted when only the WebView block message changes', async () => {
    const view = await render(<TopicImageHarness />);
    await loadAndDisplayImage(latestImageProps(imageUrl));
    const image = view.getByTestId('topic-image-frame');
    await view.rerender(<TopicImageHarness webViewBlockMessage="代理状态切换中" />);
    expect(view.getByTestId('topic-image-frame') === image).toBe(true);
    expect(view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
  });

  it.each([
    { rendererKey: FORUM_AUDIO_TAG, testID: 'forum-content-audio-frame', src: 'https://cdn.example.com/stable.mp3' },
    { rendererKey: FORUM_VIDEO_TAG, testID: 'forum-content-video-frame', src: 'https://cdn.example.com/stable.mp4' }
  ])(
    'keeps $rendererKey playback mounted through WebView blocking and recovery',
    async ({ rendererKey, testID, src }) => {
      mockVideoStatus = 'readyToPlay';
      const tree = (webViewBlockMessage = '') => (
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['stable-media']}>
          <TopicBodyMediaRowBoundary rowKey="stable-media">
            <NodeSeekCustomMediaHarness
              attributes={{ src }}
              rendererKey={rendererKey}
              webViewBlockMessage={webViewBlockMessage}
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const view = await render(tree());
      await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
      const player = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
      await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(1));
      const frame = view.getByTestId(testID);
      player.currentTime = 17;
      await act(() => player.play());
      for (const message of ['代理状态切换中', '']) {
        await view.rerender(tree(message));
        expect(view.getByTestId(testID) === frame).toBe(true);
        expect(player.currentTime).toBe(17);
        expect(player.playing).toBe(true);
        expect(player.release).not.toHaveBeenCalled();
        expect(player.replaceAsync).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('keeps a displayed image mounted with the same native request when the preview action changes', async () => {
    const firstPreviewAction = jest.fn();
    const latestPreviewAction = jest.fn();
    const screen = await render(<TopicImageHarness onOpenImagePreview={firstPreviewAction} />);

    await loadAndDisplayImage(latestImageProps(imageUrl));
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);

    const displayedSource = latestImageProps(imageUrl).source;
    await screen.rerender(<TopicImageHarness onOpenImagePreview={latestPreviewAction} />);
    expect(latestImageProps(imageUrl).source).toBe(displayedSource);

    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    await fireEvent.press(screen.getByLabelText('测试图片'));
    expect(latestPreviewAction).toHaveBeenCalledWith(
      imageUrl,
      { height: 240, width: 320 },
      undefined,
      undefined,
      undefined
    );
    expect(firstPreviewAction).not.toHaveBeenCalled();
  });

  it('keeps the shared renderer registry stable and routes through the latest actions', async () => {
    const firstActions = {
      onOpenExternalUrl: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenExternalUrl']>(),
      onOpenImagePreview: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenImagePreview']>(),
      onOpenTopic: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenTopic']>(),
      onOpenUser: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenUser']>()
    };
    const latestActions = {
      onOpenExternalUrl: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenExternalUrl']>(),
      onOpenImagePreview: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenImagePreview']>(),
      onOpenTopic: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenTopic']>(),
      onOpenUser: jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenUser']>()
    };
    const controller = await renderHook(
      (actions: typeof firstActions) =>
        useHtmlRenderingController({
          ...htmlRenderingControllerProps('yaohuo:2'),
          ...actions
        }),
      { initialProps: firstActions }
    );
    const firstRenderers = controller.result.current.htmlRenderers;

    await controller.rerender(latestActions);

    expect(controller.result.current.htmlRenderers).toBe(firstRenderers);
    const openLink = controller.result.current.htmlRenderersProps.a?.onPress;
    const event = { stopPropagation: jest.fn() };
    openLink?.(event as never, 'https://img.example.com/latest.png', {} as never, {} as never);
    openLink?.(event as never, 'https://yaohuo.me/bbs-654.html', {} as never, {} as never);
    openLink?.(event as never, 'https://www.yaohuo.me/userinfo.aspx?userid=42', {} as never, {} as never);
    openLink?.(event as never, 'https://example.com/latest', {} as never, {} as never);

    expect(latestActions.onOpenImagePreview).toHaveBeenCalledWith('https://img.example.com/latest.png');
    expect(latestActions.onOpenTopic).toHaveBeenCalledWith(expect.objectContaining({ id: '654', source: 'yaohuo' }));
    expect(latestActions.onOpenUser).toHaveBeenCalledWith(expect.objectContaining({ id: '42', source: 'yaohuo' }));
    expect(latestActions.onOpenExternalUrl).toHaveBeenCalledWith('https://example.com/latest');
    expect(Object.values(firstActions).every((action) => action.mock.calls.length === 0)).toBe(true);
  });

  it('resolves relative links with the latest Topic base URL and user candidates', async () => {
    const firstTopic: TopicDetail = {
      ...topic,
      author: 'owner',
      id: 'context-topic',
      replies: [
        {
          author: 'alice',
          authorId: '1',
          contentHtml: '<p>first</p>',
          createdAt: '2026-07-17T00:01:00.000Z'
        }
      ],
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/archive/'
    };
    const latestTopic: TopicDetail = {
      ...firstTopic,
      replies: [{ ...firstTopic.replies[0], authorId: '2' }],
      url: 'https://www.nodeseek.com/post-123-1'
    };
    const onOpenUser = jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenUser']>();
    const controller = await renderHook(
      ({ selectedTopic, topicDetail }: { selectedTopic: TopicDetail; topicDetail: TopicDetail }) =>
        useHtmlRenderingController({
          ...htmlRenderingControllerProps('nodeseek:2'),
          onOpenUser,
          selectedTopic,
          topicDetail
        }),
      { initialProps: { selectedTopic: firstTopic, topicDetail: firstTopic } }
    );
    const firstRenderers = controller.result.current.htmlRenderers;

    await controller.rerender({ selectedTopic: latestTopic, topicDetail: latestTopic });

    expect(controller.result.current.htmlRenderers).toBe(firstRenderers);
    const event = { stopPropagation: jest.fn() };
    controller.result.current.htmlRenderersProps.a?.onPress?.(
      event as never,
      'member?t=alice',
      {} as never,
      {} as never
    );
    expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: '2', source: 'nodeseek', username: 'alice' })
    );
  });

  it.each([
    [
      'source',
      {
        selectedTopic: { ...topic, source: 'v2ex', url: 'https://www.v2ex.com/t/123' },
        topicDetail: { ...topic, source: 'v2ex', url: 'https://www.v2ex.com/t/123' }
      }
    ],
    ['theme', { theme: createTheme({ ...readerData.settings, theme: 'dark' }) }],
    ['font family', { settings: { ...readerData.settings, fontFamily: 'system' } }],
    ['font scale', { settings: { ...readerData.settings, fontScale: 1.1 } }],
    ['line height', { settings: { ...readerData.settings, lineHeight: 'loose' } }],
    ['NodeSeek User-Agent', { nodeSeekMediaUserAgent: 'latest-agent' }],
    ['WebView policy', { webViewBlockMessage: 'blocked' }]
  ] satisfies [string, Partial<Parameters<typeof useHtmlRenderingController>[0]>][])(
    'rebuilds the renderer registry when %s changes',
    async (_label, changedProps) => {
      const initialProps = htmlRenderingControllerProps('yaohuo:2');
      const controller = await renderHook(
        (props: Parameters<typeof useHtmlRenderingController>[0]) => useHtmlRenderingController(props),
        { initialProps }
      );
      const firstRenderers = controller.result.current.htmlRenderers;

      await controller.rerender({ ...initialProps, ...changedProps });

      expect(controller.result.current.htmlRenderers).not.toBe(firstRenderers);
    }
  );

  it('waits for a matching late onLoad after onDisplay without accepting an older request', async () => {
    const lateImageUrl = 'https://img.example.com/android-display-before-load.png';
    mockSourceHeaders = { Cookie: 'session=one' };
    const screen = await render(<TopicImageHarness attributes={{ alt: 'Android 事件顺序图片', src: lateImageUrl }} />);
    const firstImageProps = latestImageProps(lateImageUrl);

    await act(() => firstImageProps.onDisplay?.());
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 240,
      width: 320
    });
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    await act(() =>
      firstImageProps.onLoad?.({
        cacheType: 'memory',
        source: { height: 600, mediaType: 'image/png', url: lateImageUrl, width: 400 }
      })
    );
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 480,
      width: 320
    });
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);

    mockSourceHeaders = { Cookie: 'session=two' };
    await screen.rerender(<TopicImageHarness attributes={{ alt: 'Android 事件顺序图片', src: lateImageUrl }} />);
    await act(() =>
      firstImageProps.onLoad?.({
        cacheType: 'none',
        source: { height: 400, mediaType: 'image/png', url: lateImageUrl, width: 1_600 }
      })
    );

    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 480,
      width: 320
    });
  });

  it('replaces block thumbnail dimensions with the same request natural dimensions', async () => {
    const thumbnailImageUrl = 'https://img.example.com/block-thumbnail-dimensions.png';
    const screen = await render(
      <TopicImageHarness
        attributes={{
          alt: '带缩略尺寸的正文图',
          height: '100',
          src: thumbnailImageUrl,
          width: '200'
        }}
      />
    );
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 100,
      width: 200
    });

    await act(() =>
      latestImageProps(thumbnailImageUrl).onLoad?.({
        cacheType: 'none',
        source: { height: 400, mediaType: 'image/png', url: thumbnailImageUrl, width: 1_600 }
      })
    );

    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 80,
      width: 320
    });
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
  });

  it('isolates block-image dimensions by final Referer', async () => {
    const sharedUrl = 'https://cdn.example.com/referrer-dimensions.png';
    const mediaReferrer = { documentUrl: 'https://www.v2ex.com/t/1233346' } as const;
    const first = await render(
      <TopicImageHarness
        attributes={{ referrerpolicy: 'no-referrer', src: sharedUrl }}
        mediaReferrer={mediaReferrer}
        topicSource="v2ex"
      />
    );
    await act(() =>
      latestImageProps(sharedUrl).onLoad?.({
        cacheType: 'none',
        source: { height: 600, mediaType: 'image/png', url: sharedUrl, width: 400 }
      })
    );
    expect(StyleSheet.flatten(first.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 480,
      width: 320
    });
    await first.unmount();

    const second = await render(
      <TopicImageHarness
        attributes={{ referrerpolicy: 'origin', src: sharedUrl }}
        mediaReferrer={mediaReferrer}
        topicSource="v2ex"
      />
    );
    expect(StyleSheet.flatten(second.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 240,
      width: 320
    });
  });

  it('records the body image attempt through decoding and display without logging its URL', async () => {
    const events = captureDiagnosticEvents();
    jest.useFakeTimers();
    jest.setSystemTime(1_000);
    try {
      await render(<TopicImageHarness />);
      const imageProps = latestImageProps(imageUrl);
      await act(() => imageProps.onLoadStart?.());
      jest.setSystemTime(1_010);
      await act(() => imageProps.onProgress?.({ loaded: 4096, total: 8192 }));
      jest.setSystemTime(1_020);
      await act(() =>
        imageProps.onLoad?.({
          cacheType: 'disk',
          source: { height: 600, mediaType: 'image/png', url: imageUrl, width: 400 }
        })
      );
      jest.setSystemTime(1_030);
      await act(() => imageProps.onDisplay?.());

      expect(events.map((event) => event.phase)).toEqual(['intent', 'parse', 'finish']);
      expect(new Set(events.map((event) => event.traceId)).size).toBe(1);
      expect(events.at(-1)).toMatchObject({ outcome: 'success', state: 'displayed' });
      expect(JSON.stringify(events)).not.toContain(imageUrl);
    } finally {
      setDiagnosticWriter(null);
      jest.useRealTimers();
    }
  });

  it('does not show the previous image while changed request headers are loading', async () => {
    mockSourceHeaders = { Cookie: 'session=one' };
    const screen = await render(<TopicImageHarness />);
    const firstImageProps = latestImageProps(imageUrl);
    await loadAndDisplayImage(firstImageProps);
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);

    mockExpoImageProps.mockClear();
    mockSourceHeaders = { Cookie: 'session=two' };
    await screen.rerender(<TopicImageHarness />);

    const secondImageProps = latestImageProps(imageUrl);
    expect(secondImageProps.source?.headers).toEqual(expect.objectContaining({ Cookie: 'session=two' }));
    expect(secondImageProps.recyclingKey).not.toBe(firstImageProps.recyclingKey);
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    await loadAndDisplayImage(firstImageProps, { height: 240, width: 320 });
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    await loadAndDisplayImage(secondImageProps, { height: 300, width: 320 });
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
  });

  it('changes the same image request identity when the media epoch changes', async () => {
    const screen = await render(<TopicImageHarness mediaSessionIdentity="yaohuo:1" />);
    const epochOneProps = latestImageProps(imageUrl);
    expect(epochOneProps.source).toEqual(
      expect.objectContaining({
        cacheKey: `yaohuo:1:${imageUrl}`,
        uri: imageUrl
      })
    );
    await screen.rerender(<TopicImageHarness mediaSessionIdentity="yaohuo:2" />);
    const epochTwoProps = latestImageProps(imageUrl);
    expect(epochTwoProps.source).toEqual(
      expect.objectContaining({
        cacheKey: `yaohuo:2:${imageUrl}`,
        uri: imageUrl
      })
    );
    expect(epochTwoProps.recyclingKey).not.toBe(epochOneProps.recyclingKey);

    await loadAndDisplayImage(epochTwoProps, { height: 300, width: 320 });
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 300,
      width: 320
    });
    await loadAndDisplayImage(epochOneProps, { height: 600, width: 320 });
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 300,
      width: 320
    });
  });

  it('keeps a video Accept header when the shared media profile is applied', async () => {
    const videoUrl = 'https://cdn.example.com/topic.mp4';

    await render(
      <ForumContentVideo
        mediaContext={{ contentSource: 'nodeseek', sessionIdentity: 'nodeseek:4' }}
        nodeSeekMediaUserAgent="saved-node-agent"
        src={videoUrl}
        theme={theme}
      />
    );

    await waitFor(() =>
      expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
        expect.objectContaining({
          headers: expect.objectContaining({
            Accept: 'video/webm,video/mp4,video/*,*/*;q=0.8',
            'User-Agent': 'saved-node-agent',
            'X-WZ-Forum-Media-Kind': 'video'
          }),
          uri: videoUrl
        })
      )
    );
    expect(mockExpoImageProps).not.toHaveBeenCalled();
    expect(mockGetDefaultUserAgent).not.toHaveBeenCalled();
  });

  it('keeps player ticks out of a controlled audio drag and seeks once when it completes', async () => {
    const onPause = jest.fn();
    const onPlay = jest.fn();
    const onRetry = jest.fn();
    const onSeek = jest.fn();
    const tree = (playing = false, position = 0) => (
      <ForumContentAudio
        duration={258.312}
        error={null}
        playing={playing}
        position={position}
        status="ready"
        theme={theme}
        onPause={onPause}
        onPlay={onPlay}
        onRetry={onRetry}
        onSeek={onSeek}
      />
    );
    const screen = await render(tree());

    expect(screen.getByText('0:00 / 4:18')).toBeTruthy();
    expect(StyleSheet.flatten(screen.getByTestId('forum-content-audio-frame').props.style)).toMatchObject({
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.surface,
      gap: 8,
      minHeight: 60,
      paddingHorizontal: 10,
      paddingVertical: 6
    });
    expect(StyleSheet.flatten(screen.getByLabelText('播放音频').props.style)).toMatchObject({
      height: 48,
      width: 48
    });
    expect(
      StyleSheet.flatten(
        screen.getByTestId('forum-content-audio-play-glyph', { includeHiddenElements: true }).props.style
      )
    ).toMatchObject({ backgroundColor: theme.primary, height: 40, width: 40 });

    await fireEvent.press(screen.getByLabelText('播放音频'));
    expect(onPlay).toHaveBeenCalledTimes(1);

    await screen.rerender(tree(true, 65));
    expect(screen.getByText('1:05 / 4:18')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('暂停音频'));
    expect(onPause).toHaveBeenCalledTimes(1);

    const progress = screen.getByTestId('forum-content-audio-progress');
    await fireEvent(progress, 'slidingStart', 65);
    await fireEvent(progress, 'valueChange', 129.156);
    expect(screen.getByText('2:09 / 4:18')).toBeTruthy();
    await screen.rerender(tree(true, 80));
    expect(screen.getByText('2:09 / 4:18')).toBeTruthy();
    expect(onSeek).not.toHaveBeenCalled();
    await fireEvent(progress, 'slidingComplete', 129.156);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(129.156);
    onSeek.mockClear();
    await fireEvent(progress, 'valueChange', 132);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(132);
    await screen.rerender(tree(true, 133));
    expect(progress.props.value).toBe(133);
  });

  it('keeps a committed audio drag active while a loading render is suspended', async () => {
    const onSeek = jest.fn();
    const noop = jest.fn();
    const suspended = Promise.withResolvers<void>();
    const attemptedLoading = jest.fn();
    let setFixtureStatus: (status: 'loading' | 'ready') => void = () => {};

    function WaitForLoading({ loading }: { loading: boolean }) {
      if (loading) {
        attemptedLoading();
        throw suspended.promise;
      }
      return null;
    }

    function Fixture() {
      const [status, setStatus] = React.useState<'loading' | 'ready'>('ready');
      useLayoutEffect(() => {
        setFixtureStatus = setStatus;
      }, []);
      return (
        <React.Suspense fallback={<Text>等待音频</Text>}>
          <ForumContentAudio
            duration={60}
            error={null}
            playing={false}
            position={10}
            status={status}
            theme={theme}
            onPause={noop}
            onPlay={noop}
            onRetry={noop}
            onSeek={onSeek}
          />
          <WaitForLoading loading={status === 'loading'} />
        </React.Suspense>
      );
    }

    const screen = await render(<Fixture />);
    const slider = () => screen.getByTestId('forum-content-audio-progress');
    try {
      await fireEvent(slider(), 'slidingStart', 10);
      await fireEvent(slider(), 'valueChange', 12);
      await act(async () => {
        React.startTransition(() => setFixtureStatus('loading'));
      });
      expect(attemptedLoading).toHaveBeenCalled();
      expect(slider()).toHaveProp('disabled', false);
      expect(slider()).toHaveProp('value', 12);
      await fireEvent(slider(), 'valueChange', 14);
      expect(onSeek).not.toHaveBeenCalled();
      await act(async () => {
        setFixtureStatus('ready');
        suspended.resolve();
        await suspended.promise;
      });
      await fireEvent(slider(), 'slidingComplete', 14);
      expect(onSeek.mock.calls).toEqual([[14]]);
    } finally {
      suspended.resolve();
      await screen.unmount();
    }
  });

  it('bounds a drag to the current audio duration and discards it when the slider is interrupted', async () => {
    const onSeek = jest.fn();
    const tree = (duration: number, status: 'ready' | 'error', position: number) => (
      <ForumContentAudio
        duration={duration}
        status={status}
        position={position}
        error={null}
        playing={false}
        theme={theme}
        onPlay={jest.fn()}
        onPause={jest.fn()}
        onRetry={jest.fn()}
        onSeek={onSeek}
      />
    );
    const screen = await render(tree(120, 'ready', 3));
    const slider = () => screen.getByTestId('forum-content-audio-progress');
    await fireEvent(slider(), 'slidingStart', 3);
    await fireEvent(slider(), 'valueChange', 90);
    await screen.rerender(tree(50, 'ready', 8));
    expect(slider().props.value).toBe(50);
    await screen.rerender(tree(50, 'error', 12));
    // Deliver a native event queued just before the slider was disabled.
    await act(async () => slider().props.onSlidingStart(42));
    await screen.rerender(tree(50, 'ready', 13));
    expect(slider().props.value).toBe(13);
    expect(onSeek).not.toHaveBeenCalled();
    await fireEvent(slider(), 'valueChange', 25);
    expect(onSeek.mock.calls).toEqual([[25]]);
  });

  it('keeps pause and seek available while an already loaded audio buffers', async () => {
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 90;
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['audio-row']}>
        <TopicBodyMediaRowBoundary rowKey="audio-row">
          <NodeSeekCustomMediaHarness
            rendererKey={FORUM_AUDIO_TAG}
            attributes={{ src: 'https://cdn.example.com/buffer.mp3' }}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(screen.getByLabelText('播放音频')).toBeTruthy());
    await fireEvent.press(screen.getByLabelText('播放音频'));
    const player = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
    await act(() => player.emit('timeUpdate', { currentTime: 9, bufferedPosition: 36 }));
    expect(screen.getByTestId('forum-content-audio-progress')).toHaveProp('secondaryProgressFraction', 0.4);
    await act(() => player.emit('statusChange', { status: 'loading' }));
    await act(() => player.emit('playingChange', { isPlaying: false }));
    expect(screen.getByText('缓冲中')).toBeTruthy();
    expect(screen.getByTestId('forum-content-audio-progress').props.disabled).toBe(false);
    await fireEvent(screen.getByTestId('forum-content-audio-progress'), 'slidingComplete', 25);
    expect(player.currentTime).toBe(25);
    await fireEvent.press(screen.getByLabelText('暂停音频'));
    expect(player.pause).toHaveBeenCalled();
    expect(screen.queryByText('缓冲中')).toBeNull();
    await act(() => player.emit('timeUpdate', { currentTime: 25, bufferedPosition: -1 }));
    expect(screen.getByTestId('forum-content-audio-progress')).toHaveProp('secondaryProgressFraction', 0);
    const plays = player.play.mock.calls.length;
    await act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(player.play).toHaveBeenCalledTimes(plays);
  });

  it('pauses audio when native video controls request playback and pauses video when audio starts', async () => {
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 90;
    const mediaContext = { contentSource: 'nodeseek' as const, sessionIdentity: 'nodeseek:mutual' };
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['mixed']}>
        <TopicBodyMediaRowBoundary rowKey="mixed">
          <NodeSeekCustomMediaHarness
            rendererKey={FORUM_AUDIO_TAG}
            attributes={{ src: 'https://cdn.example.com/mutual.mp3' }}
          />
          <ManagedTopicContentVideo
            src="https://cdn.example.com/mutual.mp4"
            mediaContext={mediaContext}
            theme={theme}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(2));
    await fireEvent.press(screen.getByLabelText('播放音频'));
    const audio = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
    const video = mockCreateVideoPlayer.mock.results
      .map((result) => result.value as ReturnType<typeof createMockManualVideoPlayer>)
      .find((player) => (player.source as { uri?: string })?.uri?.endsWith('mutual.mp4'))!;
    audio.pause.mockClear();
    await act(() => video.emit('playWhenReadyChange', { playWhenReady: true }));
    expect(audio.pause).toHaveBeenCalled();
    expect(screen.getByLabelText('播放音频')).toBeTruthy();
    video.pause.mockClear();
    await fireEvent.press(screen.getByLabelText('播放音频'));
    expect(video.pause).toHaveBeenCalled();
  });

  it('times out post-ready audio buffering but never counts paused time as a stall', async () => {
    jest.useFakeTimers();
    try {
      mockVideoStatus = 'readyToPlay';
      mockVideoDuration = 90;
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['audio']}>
          <TopicBodyMediaRowBoundary rowKey="audio">
            <NodeSeekCustomMediaHarness
              rendererKey={FORUM_AUDIO_TAG}
              attributes={{ src: 'https://cdn.example.com/stall.mp3' }}
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      await waitFor(() => expect(screen.getByLabelText('播放音频')).toBeTruthy());
      const player = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
      await fireEvent.press(screen.getByLabelText('播放音频'));
      await act(() => player.emit('statusChange', { status: 'loading' }));
      await fireEvent.press(screen.getByLabelText('暂停音频'));
      await act(() => jest.advanceTimersByTime(60_000));
      expect(screen.queryByLabelText('音频加载失败，点按重试')).toBeNull();
      await fireEvent.press(screen.getByLabelText('播放音频'));
      player.currentTime = 17;
      await act(() => jest.advanceTimersByTime(30_001));
      expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy();
      const plays = player.play.mock.calls.length;
      await act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy();
      expect(player.play).toHaveBeenCalledTimes(plays);
      await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
      await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(2));
      expect(player.currentTime).toBe(17);
    } finally {
      jest.useRealTimers();
    }
  });

  it('retains a fullscreen player and generation until the recycled view exits fullscreen', async () => {
    mockVideoStatus = 'readyToPlay';
    const mediaContext = { contentSource: 'yaohuo' as const, sessionIdentity: 'yaohuo:fullscreen' };
    const tree = (mounted: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video']}>
        {mounted ? (
          <TopicBodyMediaRowBoundary rowKey="video">
            <ManagedTopicContentVideo
              src="https://cdn.example.com/full.mp4"
              mediaContext={mediaContext}
              theme={theme}
            />
          </TopicBodyMediaRowBoundary>
        ) : null}
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const video = mockReplaceMediaSource.mock.results[0]!.value as ReturnType<typeof mockReplaceMediaSource>;
    await act(() => video.emit('fullscreenChange', { fullscreen: true }));
    await screen.rerender(tree(false));
    expect(video.release).not.toHaveBeenCalled();
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalled();
    await act(() => video.emit('fullscreenChange', { fullscreen: false }));
    expect(video.release).toHaveBeenCalledTimes(1);
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1);
  });

  it('remembers the recycled video position and does not resume it automatically', async () => {
    mockVideoStatus = 'readyToPlay';
    const mediaContext = { contentSource: 'yaohuo' as const, sessionIdentity: 'yaohuo:position' };
    const tree = (mounted: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video']}>
        {mounted ? (
          <TopicBodyMediaRowBoundary rowKey="video">
            <ManagedTopicContentVideo
              src="https://cdn.example.com/position.mp4"
              mediaContext={mediaContext}
              theme={theme}
            />
          </TopicBodyMediaRowBoundary>
        ) : null}
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const video = mockReplaceMediaSource.mock.results[0]!.value as ReturnType<typeof mockReplaceMediaSource>;
    video.currentTime = 23;
    await screen.rerender(tree(false));
    expect(video.pause).toHaveBeenCalled();
    expect(video.release).toHaveBeenCalledTimes(1);
    await screen.rerender(tree(true));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(2));
    const restored = mockReplaceMediaSource.mock.results[1]!.value as ReturnType<typeof mockReplaceMediaSource>;
    expect(restored.currentTime).toBe(23);
    expect(restored.play).not.toHaveBeenCalled();
  });

  it('routes canonical audio through the shared native Topic media renderer', async () => {
    const audioUrl = 'https://cdn.example.com/topic-audio.mp3';
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 12;

    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['audio-row']}>
        <TopicBodyMediaRowBoundary rowKey="audio-row">
          <NodeSeekCustomMediaHarness
            rendererKey={FORUM_AUDIO_TAG}
            attributes={{ src: audioUrl }}
            nodeSeekMediaUserAgent="saved-node-agent"
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    expect(player.replaceAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'audio/mpeg,audio/*,*/*;q=0.8',
          'User-Agent': 'saved-node-agent',
          Referer: 'https://www.nodeseek.com/',
          'X-WZ-Forum-Media-Identity': 'nodeseek:4',
          'X-WZ-Forum-Media-Kind': 'video',
          'X-WZ-Forum-Media-Source': 'nodeseek'
        }),
        uri: audioUrl
      })
    );
    expect(screen.getByTestId('forum-content-audio-frame')).toBeTruthy();
    expect(mockGetDefaultUserAgent).not.toHaveBeenCalled();
  });

  it('keeps settled audio alive outside visible rows and pauses it without releasing on an inactive route', async () => {
    const audioUrl = 'https://cdn.example.com/recycled-topic-audio.mp3';
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 20;
    const tree = (active: boolean, mounted: boolean, visible: boolean) => (
      <TopicBodyMediaCoordinatorProvider
        active={active}
        paused={false}
        visibleRowKeys={visible ? ['audio-row'] : []}
        viewportRowKeys={['audio-row']}
      >
        {mounted ? (
          <TopicBodyMediaRowBoundary rowKey="audio-row">
            <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: audioUrl }} />
          </TopicBodyMediaRowBoundary>
        ) : null}
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true, true, true));
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText('播放音频')).toBeTruthy());
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await fireEvent.press(screen.getByLabelText('播放音频'));
    expect(player.play).toHaveBeenCalledTimes(1);

    await screen.rerender(tree(true, false, false));
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalled();
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    expect(player.release).not.toHaveBeenCalled();
    await act(() =>
      player.emit('timeUpdate', {
        bufferedPosition: 10,
        currentLiveTimestamp: null,
        currentOffsetFromLive: null,
        currentTime: 5
      })
    );

    await screen.rerender(tree(true, true, true));
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    expect(screen.getByText('0:05 / 0:20')).toBeTruthy();

    await screen.rerender(tree(false, true, true));
    await waitFor(() => expect(player.pause).toHaveBeenCalled());
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalled();
    await screen.rerender(tree(true, true, true));
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledTimes(1);

    await screen.unmount();
    expect(player.release).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1));
  });

  it('replays a finished Topic audio with the native player operation', async () => {
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 20;
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['audio-row']}>
        <TopicBodyMediaRowBoundary rowKey="audio-row">
          <NodeSeekCustomMediaHarness
            rendererKey={FORUM_AUDIO_TAG}
            attributes={{ src: 'https://cdn.example.com/finished-topic-audio.mp3' }}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await act(() => {
      player.emit('playToEnd');
      player.emit('statusChange', { status: 'idle' });
    });

    await fireEvent.press(screen.getByLabelText('播放音频'));

    expect(player.replay).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('暂停音频')).toBeTruthy();
    expect(screen.getByText('0:00 / 0:20')).toBeTruthy();
  });

  it('starts a finished audio at zero after playing another source', async () => {
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 20;
    const rows = ['finished-A', 'next-B'];
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} visibleRowKeys={rows} viewportRowKeys={rows}>
        {rows.map((rowKey) => (
          <TopicBodyMediaRowBoundary key={rowKey} rowKey={rowKey}>
            <NodeSeekCustomMediaHarness
              rendererKey={FORUM_AUDIO_TAG}
              attributes={{ src: `https://cdn.example.com/${rowKey}.mp3` }}
            />
          </TopicBodyMediaRowBoundary>
        ))}
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.currentTime = 20;
    await act(() => player.emit('playToEnd'));
    await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(2));
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(3));
    expect(player.currentTime).toBe(0);
    expect(screen.getByLabelText('暂停音频')).toBeTruthy();
  });

  it('replaces the still-loading audio when the body budget expires first and the reader retries', async () => {
    const mediaContext = { contentSource: 'nodeseek' as const, sessionIdentity: 'body-timeout' };
    const admission: Parameters<typeof useTopicAudioControl>[0]['admission'] = {
      admitted: true,
      attachmentKey: 'body',
      attemptId: 'initial',
      failure: null,
      progress: jest.fn(),
      retry: jest.fn(),
      settle: jest.fn()
    };
    function Probe({ lease }: { lease: typeof admission }) {
      const audio = useTopicAudioControl({
        admission: lease,
        id: 'audio-body-first',
        mediaContext,
        src: 'https://cdn.example.com/body-first.mp3'
      });
      return <ForumContentAudio {...audio} theme={theme} />;
    }
    const tree = (lease: typeof admission) => (
      <TopicAudioSessionProvider active paused={false} runtimeGeneration={0}>
        <Probe lease={lease} />
      </TopicAudioSessionProvider>
    );
    mockVideoStatus = 'loading';
    const screen = await render(tree(admission));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    await screen.rerender(tree({ ...admission, admitted: false, failure: 'timeout' }));
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    mockVideoStatus = 'readyToPlay';
    await screen.rerender(tree({ ...admission, attemptId: 'manual-retry' }));
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(2);
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
  });

  it('keeps one player for multiple Topic audios and restores each cached position', async () => {
    const firstAudioUrl = 'https://cdn.example.com/first-topic-audio.mp3';
    const secondAudioUrl = 'https://cdn.example.com/second-topic-audio.mp3';
    const firstRenders = jest.fn();
    const secondRenders = jest.fn();
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 60;
    const tree = () => (
      <TopicBodyMediaCoordinatorProvider
        active
        paused={false}
        visibleRowKeys={['first-audio-row', 'second-audio-row']}
        viewportRowKeys={['first-audio-row', 'second-audio-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="first-audio-row">
          <React.Profiler id="first-audio" onRender={firstRenders}>
            <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: firstAudioUrl }} />
          </React.Profiler>
        </TopicBodyMediaRowBoundary>
        <TopicBodyMediaRowBoundary rowKey="second-audio-row">
          <React.Profiler id="second-audio" onRender={secondRenders}>
            <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: secondAudioUrl }} />
          </React.Profiler>
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree());
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(1));
    expect(player.replaceAsync.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ uri: firstAudioUrl }));

    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.currentTime = 31;
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(2));
    expect(player.replaceAsync.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ uri: secondAudioUrl }));
    expect(player.pause).toHaveBeenCalled();

    firstRenders.mockClear();
    secondRenders.mockClear();
    await act(() =>
      player.emit('timeUpdate', {
        bufferedPosition: 12,
        currentLiveTimestamp: null,
        currentOffsetFromLive: null,
        currentTime: 8
      })
    );
    expect(firstRenders).not.toHaveBeenCalled();
    expect(secondRenders).toHaveBeenCalled();

    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(3));
    expect(player.replaceAsync.mock.calls[2]?.[0]).toEqual(expect.objectContaining({ uri: firstAudioUrl }));
    expect(player.currentTime).toBe(31);
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
  });

  it('keeps progress with its actual source when switching back while another audio is preparing', async () => {
    const firstAudioUrl = 'https://cdn.example.com/current.mp3';
    const secondAudioUrl = 'https://cdn.example.com/preparing.mp3';
    const rows = ['first-audio-row', 'second-audio-row'];
    const preparing = Promise.withResolvers<string>();
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 60;
    const screen = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} visibleRowKeys={rows} viewportRowKeys={rows}>
        <TopicBodyMediaRowBoundary rowKey={rows[0]}>
          <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: firstAudioUrl }} />
        </TopicBodyMediaRowBoundary>
        <TopicBodyMediaRowBoundary rowKey={rows[1]}>
          <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: secondAudioUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.currentTime = 47;

    mockGetDefaultUserAgent.mockImplementationOnce(() => preparing.promise);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2));
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await act(() => preparing.resolve('native-provider-user-agent'));
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(2));
    expect(player.currentTime).toBe(47);

    const secondPlay = screen.getByLabelText('播放音频');
    expect(secondPlay).toBeEnabled();
    await fireEvent.press(secondPlay);
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(3));
    expect(player.replaceAsync.mock.calls[2][0]).toEqual(expect.objectContaining({ uri: secondAudioUrl }));
    expect(player.currentTime).toBe(0);
  });

  it('keeps a healthy Topic audio on its retained generation', async () => {
    const audioUrl = 'https://cdn.example.com/rotated-topic-audio.mp3';
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 90;
    const tree = () => (
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={{ networkMediaCount: 1, plannedRowCount: 1, source: 'nodeseek', topicRef: 'topic-audio' }}
        paused={false}
        viewportRowKeys={['audio-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="audio-row">
          <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: audioUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await render(tree());
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(1));
    const retainedGeneration = mockRetainReadNetworkGeneration.mock.calls[0]?.[0];
    player.currentTime = 17;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(17);
    expect(player.play).not.toHaveBeenCalled();
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalledWith(retainedGeneration);
  });

  it.each([true, false])('preserves a pending explicit audio play through rotation when active=%s', async (active) => {
    const firstAudioUrl = 'https://cdn.example.com/current.mp3';
    const secondAudioUrl = 'https://cdn.example.com/preparing.mp3';
    const rows = ['first-audio-row', 'second-audio-row'];
    const preparing = Promise.withResolvers<string>();
    mockVideoStatus = 'readyToPlay';
    const tree = (routeActive: boolean) => (
      <TopicBodyMediaCoordinatorProvider
        active={routeActive}
        diagnosticSession={{ networkMediaCount: 2, plannedRowCount: 2, source: 'nodeseek', topicRef: 'audio-rotate' }}
        paused={false}
        visibleRowKeys={rows}
        viewportRowKeys={rows}
      >
        <TopicBodyMediaRowBoundary rowKey={rows[0]}>
          <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: firstAudioUrl }} />
        </TopicBodyMediaRowBoundary>
        <TopicBodyMediaRowBoundary rowKey={rows[1]}>
          <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: secondAudioUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.play.mockClear();

    mockGetDefaultUserAgent.mockImplementationOnce(() => preparing.promise);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2));
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);

    if (!active) await screen.rerender(tree(false));
    const before = getReadNetworkRuntimeSnapshot();
    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));
    if (!active) await screen.rerender(tree(true));
    await act(() => preparing.resolve('native-provider-user-agent'));

    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(2));
    expect(player.replaceAsync.mock.calls[1][0]).toEqual(expect.objectContaining({ uri: secondAudioUrl }));
    expect(player.play).toHaveBeenCalledTimes(active ? 1 : 0);
  });

  it('retries failed native Topic audio only after the user asks', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const audioUrl = 'https://cdn.example.com/retry-topic-audio.mp3';
    const tree = () => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['audio-row']}>
        <TopicBodyMediaRowBoundary rowKey="audio-row">
          <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src: audioUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    mockVideoStatus = 'error';
    const screen = await render(tree());
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]?.value as ReturnType<typeof createMockManualVideoPlayer>;
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy());
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);

    mockVideoStatus = 'readyToPlay';
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(2));
    expect(recordedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'player-load', mediaKind: 'audio', phase: 'finish', outcome: 'failure' }),
        expect.objectContaining({ operation: 'player-load', mediaKind: 'audio', phase: 'finish', outcome: 'success' })
      ])
    );
    expect(JSON.stringify(recordedEvents)).not.toContain(audioUrl);
  });

  it('follows intrinsic video ratio within its parent width', async () => {
    const videoUrl = 'https://cdn.example.com/portrait-topic.mp4';
    const mediaContext = { contentSource: 'yaohuo' as const, sessionIdentity: 'yaohuo:portrait' };
    const tree = () => <ForumContentVideo mediaContext={mediaContext} src={videoUrl} theme={theme} />;
    const screen = await render(tree());
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const initialFrameStyle = StyleSheet.flatten(screen.getByTestId('forum-content-video-frame').props.style);
    expect(initialFrameStyle).toMatchObject({ alignSelf: 'stretch', aspectRatio: 16 / 9 });
    expect(initialFrameStyle).not.toHaveProperty('width');

    mockVideoTrack = { size: { height: 1024, width: 576 } };
    await screen.rerender(tree());
    expect(StyleSheet.flatten(screen.getByTestId('forum-content-video-frame').props.style)).toMatchObject({
      aspectRatio: 9 / 16
    });
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);

    mockVideoTrack = { size: { height: 1000, width: 360 } };
    await screen.rerender(tree());
    expect(StyleSheet.flatten(screen.getByTestId('forum-content-video-frame').props.style)).toMatchObject({
      aspectRatio: 1 / 2
    });
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);

    mockVideoTrack = { size: { height: 0, width: 576 } };
    await screen.rerender(tree());
    expect(StyleSheet.flatten(screen.getByTestId('forum-content-video-frame').props.style)).toMatchObject({
      aspectRatio: 16 / 9
    });
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);
  });

  it('loads only after a nonzero video layout and keeps the source through equivalent renders and fullscreen events', async () => {
    mockVideoLayout = false;
    const mediaContext = { contentSource: 'yaohuo' as const, sessionIdentity: 'yaohuo:layout' };
    const tree = () => (
      <ForumContentVideo mediaContext={{ ...mediaContext }} src="https://cdn.example.com/layout.mp4" theme={theme} />
    );
    const screen = await render(tree());
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
    expect(player.replaceAsync).not.toHaveBeenCalled();
    const layout = (width: number, height: number) =>
      act(() => {
        const props = mockVideoView.mock.calls.at(-1)![0] as { onLayout: (event: unknown) => void };
        props.onLayout({ nativeEvent: { layout: { width, height } } });
      });
    await act(() => player.emit('playToEnd'));
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    await layout(0, 180);
    expect(player.replaceAsync).not.toHaveBeenCalled();
    await layout(320, 180);
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(1));
    await screen.rerender(tree());
    await layout(1080, 1920);
    await act(() => player.emit('fullscreenChange', { fullscreen: true }));
    await act(() => player.emit('fullscreenChange', { fullscreen: false }));
    await layout(320, 180);
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
  });

  it('shows loading until the first video frame and preserves the player through seek and replay', async () => {
    mockVideoDuration = 12;
    const videoUrl = 'https://cdn.example.com/poster-first.mp4';
    const mediaContext = { contentSource: 'yaohuo' as const, sessionIdentity: 'yaohuo:poster-first' };
    mockVideoStatus = 'loading';
    const tree = () => (
      <ForumContentVideo
        mediaContext={mediaContext}
        src={videoUrl}
        theme={theme}
        poster={<View testID="video-cover-probe" />}
      />
    );
    const screen = await render(tree());
    expect(screen.getByTestId('video-cover-probe')).toBeTruthy();
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));

    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    expect(screen.queryByLabelText('播放视频')).toBeNull();

    mockVideoStatus = 'readyToPlay';
    await screen.rerender(tree());
    expect(screen.getByTestId('video-cover-probe')).toBeTruthy();
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    const videoProps = mockVideoView.mock.calls.at(-1)?.[0] as { onFirstFrameRender?: () => void };
    await act(() => videoProps.onFirstFrameRender?.());
    expect(screen.queryByTestId('video-cover-probe')).toBeNull();
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    expect(mockVideoView.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ fullscreenOptions: { enable: true }, nativeControls: true })
    );
    expect(screen.queryByLabelText('播放视频')).toBeNull();
    expect(screen.queryByLabelText('全屏播放')).toBeNull();
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);

    const player = mockReplaceMediaSource.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
    await act(() => player.emit('playToEnd'));
    mockVideoStatus = 'idle';
    await screen.rerender(tree());
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);

    await act(() => player.emit('playingChange', { isPlaying: true }));
    mockVideoStatus = 'loading';
    await screen.rerender(tree());
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    mockVideoStatus = 'readyToPlay';
    await screen.rerender(tree());
    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);
  });

  it('requests the original HTML poster independently from the video', async () => {
    const posterUrl = 'https://cdn.example.com/html-video-poster.webp';
    const videoUrl = 'https://cdn.example.com/html-video.mp4';
    mockVideoStatus = 'readyToPlay';

    const screen = await render(
      <NodeSeekCustomMediaHarness
        attributes={{ poster: posterUrl, referrerpolicy: 'no-referrer', src: videoUrl }}
        mediaReferrer={{ documentUrl: 'https://www.nodeseek.com/post-857589-1' }}
        rendererKey={FORUM_VIDEO_TAG}
      />
    );
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalled());
    expect(
      mockExpoImageProps.mock.calls.some(([props]) => (props as MockExpoImageProps).source?.uri === posterUrl)
    ).toBe(true);
    expect(
      mockReplaceMediaSource.mock.calls.filter(([source]) => (source as { uri?: string }).uri === videoUrl)
    ).toHaveLength(1);

    await act(() => latestImageProps(posterUrl).onError?.({ error: 'poster unavailable' }));
    expect(mockVideoView.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ nativeControls: true }));
    expect(screen.queryByLabelText('播放视频')).toBeNull();
    expect(
      mockReplaceMediaSource.mock.calls.filter(([source]) => (source as { uri?: string }).uri === videoUrl)
    ).toHaveLength(1);
  });

  it('keeps the cover on video failure and ignores a prior account frame', async () => {
    const src = 'https://cdn.example.com/video-account.mp4';
    const tree = (identity: string) => (
      <ForumContentVideo
        mediaContext={{ contentSource: 'nodeseek', sessionIdentity: identity }}
        src={src}
        theme={theme}
        poster={<View testID={`cover-${identity}`} />}
      />
    );
    mockVideoStatus = 'loading';
    const screen = await render(tree('first'));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1));
    const frameForCurrentView = () =>
      (mockVideoView.mock.calls.at(-1)?.[0] as { onFirstFrameRender: () => void }).onFirstFrameRender;
    const oldFrame = frameForCurrentView();
    mockVideoStatus = 'error';
    await screen.rerender(tree('first'));
    expect(screen.getByTestId('cover-first')).toBeTruthy();
    expect(screen.getByText('视频加载失败')).toBeTruthy();

    mockVideoStatus = 'loading';
    await screen.rerender(tree('second'));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(2));
    await act(() => oldFrame());
    expect(screen.getByTestId('cover-second')).toBeTruthy();
    await act(() => frameForCurrentView()());
    expect(screen.queryByTestId('cover-second')).toBeNull();
  });

  it('applies the document and element policy to body images and native video', async () => {
    const onOpenImagePreview = jest.fn();
    const mediaReferrer = { documentUrl: 'https://yaohuo.me/bbs-1571096.html', documentPolicy: 'same-origin' } as const;
    const image = await render(
      <TopicImageHarness
        attributes={{ alt: '测试图片', referrerpolicy: 'no-referrer', src: imageUrl }}
        mediaReferrer={mediaReferrer}
        onOpenImagePreview={onOpenImagePreview}
      />
    );
    const imageProps = latestImageProps(imageUrl);
    expect(imageProps.source?.headers).not.toHaveProperty('Referer');
    await loadAndDisplayImage(imageProps);
    await fireEvent.press(image.getByLabelText('测试图片'));
    expect(onOpenImagePreview).toHaveBeenCalledWith(
      imageUrl,
      { height: 240, width: 320 },
      undefined,
      'no-referrer',
      undefined
    );

    const videoUrl = 'https://cdn.example.com/topic-policy.mp4';
    await render(
      <NodeSeekCustomMediaHarness
        attributes={{ referrerpolicy: 'no-referrer', src: videoUrl }}
        mediaReferrer={{ documentUrl: 'https://www.nodeseek.com/post-857589-1' }}
        rendererKey={FORUM_VIDEO_TAG}
      />
    );
    await waitFor(() =>
      expect(
        mockReplaceMediaSource.mock.calls.find(([source]) => (source as { uri?: string }).uri === videoUrl)?.[0]
      ).toEqual(
        expect.objectContaining({
          headers: expect.not.objectContaining({ Referer: expect.any(String) }),
          uri: videoUrl
        })
      )
    );
  });

  it('applies independent policies to link-card media and sticker WebView media', async () => {
    const mediaReferrer = { documentUrl: 'https://www.nodeseek.com/post-857589-1' } as const;
    await render(
      <NodeSeekCustomMediaHarness
        attributes={{
          href: 'https://example.com/card',
          'icon-referrerpolicy': 'no-referrer',
          'icon-src': linkCardIconUrl,
          'image-referrerpolicy': 'origin',
          'image-src': linkCardThumbnailUrl,
          title: 'card'
        }}
        mediaReferrer={mediaReferrer}
        rendererKey={FORUM_LINK_CARD_TAG}
      />
    );
    expect(latestImageProps(linkCardIconUrl).source?.headers).not.toHaveProperty('Referer');
    expect(latestImageProps(linkCardThumbnailUrl).source?.headers).toEqual(
      expect.objectContaining({ Referer: 'https://www.nodeseek.com/' })
    );

    const stickerUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.webm';
    await render(
      <NodeSeekCustomMediaHarness
        attributes={{ referrerpolicy: 'no-referrer', src: stickerUrl }}
        mediaReferrer={mediaReferrer}
        rendererKey={FORUM_VIDEO_STICKER_TAG}
      />
    );
    const stickerWebView = mockWebView.mock.calls.at(-1)?.[0] as { source?: { baseUrl?: string; html?: string } };
    expect(stickerWebView.source?.baseUrl).toBe(mediaReferrer.documentUrl);
    expect(stickerWebView.source?.html).toContain('<meta name="referrer" content="no-referrer">');
  });

  it('coordinates the same video URL separately when its effective Referer differs', async () => {
    const videoUrl = 'https://cdn.example.com/shared-policy-video.mp4';
    const mediaContext = {
      contentSource: 'v2ex' as const,
      sessionIdentity: 'public:referrer-policy',
      referrer: { documentUrl: 'https://www.v2ex.com/t/1233346' }
    };

    await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video-row']}>
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <ManagedTopicContentVideo
            mediaContext={mediaContext}
            referrerPolicy="no-referrer"
            src={videoUrl}
            theme={theme}
          />
          <ManagedTopicContentVideo mediaContext={mediaContext} referrerPolicy="origin" src={videoUrl} theme={theme} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() =>
      expect(
        mockReplaceMediaSource.mock.calls.filter(([source]) => (source as { uri?: string }).uri === videoUrl)
      ).toHaveLength(2)
    );
    const sources = mockReplaceMediaSource.mock.calls
      .map(([source]) => source as { headers?: Record<string, string>; uri?: string })
      .filter((source) => source.uri === videoUrl);
    expect(sources.map((source) => source.headers?.Referer)).toEqual(
      expect.arrayContaining([undefined, 'https://www.v2ex.com/'])
    );
  });

  it('does not recreate an Expo player until the user retries a failed native video', async () => {
    const videoUrl = 'https://cdn.example.com/no-auto-retry.mp4';
    const tree = () => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video-row']}>
        <TopicBodyMediaRowBoundary rowKey="video-row">
          <CoordinatedVideoHarness src={videoUrl} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree());
    const playerCalls = () =>
      mockReplaceMediaSource.mock.calls.filter(([source]) => (source as { uri?: string }).uri === videoUrl);
    await waitFor(() => expect(playerCalls()).toHaveLength(1));

    mockVideoStatus = 'error';
    await screen.rerender(tree());
    await waitFor(() => expect(screen.getByLabelText('视频加载失败，点按重试')).toBeTruthy());
    expect(playerCalls()).toHaveLength(1);

    const recoveryGeneration = getReadNetworkRuntimeSnapshot().generation + 1;
    await act(() => publishReadNetworkRuntimeRotation(recoveryGeneration, 'nodeseek'));
    mockVideoStatus = 'idle';
    await fireEvent.press(screen.getByLabelText('视频加载失败，点按重试'));
    await waitFor(() => expect(playerCalls()).toHaveLength(2));
    expect(playerCalls()[1][0]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-WZ-Read-Network-Generation': String(recoveryGeneration) })
      })
    );
  });

  it('lets Expo release an unmounted native player without later shared-object access', async () => {
    const videoUrl = 'https://cdn.example.com/unmount.mp4';
    const screen = await render(
      <ForumContentVideo
        mediaContext={{ contentSource: 'yaohuo', sessionIdentity: 'yaohuo:unmount' }}
        src={videoUrl}
        theme={theme}
      />
    );
    await waitFor(() =>
      expect(mockReplaceMediaSource.mock.calls.some(([source]) => (source as { uri?: string }).uri === videoUrl)).toBe(
        true
      )
    );

    const player = mockCreateVideoPlayer.mock.results[0]!.value as ReturnType<typeof createMockManualVideoPlayer>;
    await screen.unmount();
    expect(player.release.mock.invocationCallOrder[0]).toBeLessThan(
      mockReleaseReadNetworkGeneration.mock.invocationCallOrder[0]
    );
    expect(mockReleasedVideoPlayerAccesses).toBe(0);
  });

  it('renders transparent NodeSeek video stickers in Chromium without native player churn', async () => {
    const fallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';
    const screen = await render(<NodeSeekVideoStickerHarness />);

    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
    expect(latestImageProps(fallbackUrl).source?.uri).toBe(fallbackUrl);
    expect(mockWebView).toHaveBeenCalledTimes(1);
    const firstWebViewProps = mockWebView.mock.calls[0][0] as {
      mediaPlaybackRequiresUserAction?: boolean;
      onMessage?: (event: { nativeEvent: { data: string } }) => void;
      source?: { baseUrl?: string; html?: string };
      style?: import('react-native-webview').WebViewProps['style'];
      thirdPartyCookiesEnabled?: boolean;
    };
    expect(firstWebViewProps.mediaPlaybackRequiresUserAction).toBe(false);
    expect(firstWebViewProps.thirdPartyCookiesEnabled).toBe(false);
    expect(firstWebViewProps.source).toEqual(
      expect.objectContaining({
        baseUrl: 'https://www.nodeseek.com/',
        html: expect.stringContaining('https://www.nodeseek.com/static/image/sticker/emoji/13.webm')
      })
    );
    expect(StyleSheet.flatten(firstWebViewProps.style)).toEqual(
      expect.objectContaining({ backgroundColor: 'transparent', opacity: 0 })
    );

    await act(() => firstWebViewProps.onMessage?.({ nativeEvent: { data: 'wz-video-sticker-ready' } }));
    const readyWebViewProps = mockWebView.mock.calls.at(-1)?.[0] as {
      source?: unknown;
      style?: import('react-native-webview').WebViewProps['style'];
    };
    expect(readyWebViewProps.source).toBe(firstWebViewProps.source);
    expect(StyleSheet.flatten(readyWebViewProps.style)).toEqual(
      expect.objectContaining({ backgroundColor: 'transparent', opacity: 1 })
    );

    await screen.rerender(<NodeSeekVideoStickerHarness />);
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
    expect((mockWebView.mock.calls.at(-1)?.[0] as { source?: unknown }).source).toBe(firstWebViewProps.source);
  });

  it('sizes image stickers from decoded dimensions instead of folder guesses', async () => {
    const rectangularUrl = 'https://www.nodeseek.com/static/image/sticker/xhj/003.png';
    const squareUrl = 'https://www.nodeseek.com/static/image/sticker/xhj/015.gif';
    const screen = await render(<NodeSeekImageStickerHarness src={rectangularUrl} />);

    await act(() =>
      latestImageProps(rectangularUrl).onLoad?.({
        cacheType: 'none',
        source: { height: 48, mediaType: 'image/png', url: rectangularUrl, width: 57 }
      })
    );
    expect(StyleSheet.flatten(latestImageProps(rectangularUrl).style)).toEqual(
      expect.objectContaining({ height: 48, width: 57 })
    );

    await screen.rerender(<NodeSeekImageStickerHarness src={squareUrl} />);
    await act(() =>
      latestImageProps(squareUrl).onLoad?.({
        cacheType: 'none',
        source: { height: 82, mediaType: 'image/gif', url: squareUrl, width: 82 }
      })
    );
    expect(StyleSheet.flatten(latestImageProps(squareUrl).style)).toEqual(
      expect.objectContaining({ height: 82, width: 82 })
    );

    await screen.unmount();
    await render(<NodeSeekImageStickerHarness src={squareUrl} />);
    expect(StyleSheet.flatten(latestImageProps(squareUrl).style)).toEqual(
      expect.objectContaining({ height: 82, width: 82 })
    );
  });

  it('keeps sticker rows inside the local content width and preserves the page fallback', async () => {
    const stickerUrl = 'https://cdn.example.com/table-sticker.png';
    const screen = await render(<NodeSeekImageStickerHarness contentWidth={140} src={stickerUrl} stickerRow />);

    expect(StyleSheet.flatten(latestImageProps(stickerUrl).style)).toEqual(
      expect.objectContaining({ height: 77, width: 77 })
    );
    await screen.rerender(<NodeSeekImageStickerHarness src={stickerUrl} stickerRow />);
    expect(StyleSheet.flatten(latestImageProps(stickerUrl).style)).toEqual(
      expect.objectContaining({ height: 100, width: 100 })
    );
  });

  it('isolates sticker dimensions and recycling by final Referer', async () => {
    const sharedUrl = 'https://cdn.example.com/shared-sticker.png';
    const mediaReferrer = { documentUrl: 'https://www.nodeseek.com/post-859086-1' } as const;
    const first = await render(
      <NodeSeekImageStickerHarness mediaReferrer={mediaReferrer} referrerPolicy="no-referrer" src={sharedUrl} />
    );
    const firstProps = latestImageProps(sharedUrl);
    await act(() =>
      firstProps.onLoad?.({
        cacheType: 'none',
        source: { height: 48, mediaType: 'image/png', url: sharedUrl, width: 57 }
      })
    );
    await first.unmount();

    await render(<NodeSeekImageStickerHarness mediaReferrer={mediaReferrer} referrerPolicy="origin" src={sharedUrl} />);
    const secondProps = latestImageProps(sharedUrl);
    expect(StyleSheet.flatten(secondProps.style)).toEqual(expect.objectContaining({ height: 48, width: 48 }));
    expect(secondProps.recyclingKey).not.toBe(firstProps.recyclingKey);
  });

  it('rebuilds the native-managed video source when the media epoch changes', async () => {
    const videoUrl = 'https://yaohuo.me/media/private-topic.mp4';
    const controller = await renderHook(
      (props: { mediaSessionIdentity: string }) =>
        useHtmlRenderingController(htmlRenderingControllerProps(props.mediaSessionIdentity)),
      { initialProps: { mediaSessionIdentity: 'yaohuo:1' } }
    );
    const videoProps = { tnode: { attributes: { src: videoUrl } } };
    const firstRenderer = controller.result.current.htmlRenderers[FORUM_VIDEO_TAG] as unknown as (
      props: typeof videoProps
    ) => React.ReactElement<typeof ForumContentVideo>;

    const video = await render(React.createElement(firstRenderer, videoProps));
    expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-WZ-Forum-Media-Source': 'yaohuo',
          'X-WZ-Forum-Media-Identity': 'yaohuo:1'
        }),
        uri: videoUrl
      })
    );
    expect(mockReplaceMediaSource.mock.calls.at(-1)?.[0]).not.toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({ Cookie: expect.any(String) })
      })
    );

    await controller.rerender({ mediaSessionIdentity: 'yaohuo:2' });
    const secondRenderer = controller.result.current.htmlRenderers[FORUM_VIDEO_TAG] as unknown as (
      props: typeof videoProps
    ) => React.ReactElement<typeof ForumContentVideo>;
    expect(secondRenderer).not.toBe(firstRenderer);
    await video.rerender(React.createElement(secondRenderer, videoProps));
    await waitFor(() =>
      expect(mockReplaceMediaSource).toHaveBeenLastCalledWith(
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-WZ-Forum-Media-Source': 'yaohuo',
            'X-WZ-Forum-Media-Identity': 'yaohuo:2'
          }),
          uri: videoUrl
        })
      )
    );
  });

  it('ignores a stale image failure after the request headers change', async () => {
    mockSourceHeaders = { Cookie: 'session=one' };
    const fetchSpy = jest.spyOn(global, 'fetch');
    const screen = await render(<TopicImageHarness />);
    const staleImageProps = latestImageProps(imageUrl);

    mockSourceHeaders = { Cookie: 'session=two' };
    await screen.rerender(<TopicImageHarness />);
    const currentImageProps = latestImageProps(imageUrl);
    await act(() => staleImageProps.onError?.({ error: 'old request failed' }));

    expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
    expect(screen.queryByText('测试图片')).toBeNull();
    expect(currentImageProps.source?.headers).toEqual(expect.objectContaining({ Cookie: 'session=two' }));
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('reuses natural dimensions on the first frame when the same URL is rendered again', async () => {
    const cachedImageUrl = 'https://img.example.com/portrait-cache.png';
    const attributes = { alt: '纵向图片', src: cachedImageUrl };
    const firstScreen = await render(<TopicImageHarness attributes={attributes} />);
    expect(StyleSheet.flatten(firstScreen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 240,
      width: 320
    });

    await loadAndDisplayImage(latestImageProps(cachedImageUrl), { height: 600, width: 400 });
    expect(StyleSheet.flatten(firstScreen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 480,
      width: 320
    });
    await firstScreen.unmount();

    const secondScreen = await render(<TopicImageHarness attributes={attributes} />);
    expect(StyleSheet.flatten(secondScreen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 480,
      width: 320
    });
    expect(secondScreen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(
      1
    );
  });

  it('keeps decoded long-image geometry when its media lease is revoked before passive effects', async () => {
    const longImageUrl = 'https://img.example.com/lease-race-long-image.png';
    let revokeLease: () => void = () => undefined;
    function LongImageLeaseHarness() {
      const [active, setActive] = React.useState(true);
      React.useLayoutEffect(() => {
        revokeLease = () => setActive(false);
        return () => {
          revokeLease = () => undefined;
        };
      }, []);
      return (
        <TopicBodyMediaCoordinatorProvider active={active} paused={false} viewportRowKeys={['long-image-row']}>
          <TopicBodyMediaRowBoundary rowKey="long-image-row">
            <TopicImageHarness attributes={{ alt: '长图', src: longImageUrl }} />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
    }
    const screen = await render(<LongImageLeaseHarness />);
    const imageProps = latestImageProps(longImageUrl);

    await act(() => {
      imageProps.onLoad?.({
        cacheType: 'memory',
        source: { height: 5_000, mediaType: 'image/png', url: longImageUrl, width: 1_000 }
      });
      expect(cachedImageDisplayDimensions(String(imageProps.source?.cacheKey))).toEqual({
        height: 5_000,
        width: 1_000
      });
      revokeLease();
    });

    const idle = screen.getByTestId('topic-image-idle');
    expect(StyleSheet.flatten(idle.parent?.props.style)).toMatchObject({ justifyContent: 'flex-start' });
    expect(StyleSheet.flatten(idle.props.style)).toMatchObject({
      height: 1_600,
      width: 320
    });
  });

  it.each([
    {
      dimensions: { height: 500, width: 109 },
      expected: { height: 500, width: 109 },
      name: 'narrow portrait'
    },
    {
      dimensions: { height: 90, width: 160 },
      expected: { height: 90, width: 160 },
      name: 'small landscape'
    },
    {
      dimensions: { height: 900, width: 1_600 },
      expected: { height: 180, width: 320 },
      name: 'wide landscape'
    }
  ])('keeps $name pixels and geometry stable across viewport oscillation', async (testCase) => {
    const imageUrl = `https://img.example.com/${testCase.name.replace(' ', '-')}.png`;
    let setLeaseActive: (active: boolean) => void = () => undefined;
    function RecycledImageLeaseHarness() {
      const [active, setActive] = React.useState(true);
      React.useLayoutEffect(() => {
        setLeaseActive = setActive;
        return () => {
          setLeaseActive = () => undefined;
        };
      }, []);
      return (
        <TopicBodyMediaCoordinatorProvider active={active} paused={false} viewportRowKeys={['recycled-image-row']}>
          <TopicBodyMediaRowBoundary rowKey="recycled-image-row">
            <TopicImageHarness attributes={{ alt: testCase.name, src: imageUrl }} />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
    }
    const screen = await render(<RecycledImageLeaseHarness />);

    await loadAndDisplayImage(latestImageProps(imageUrl), testCase.dimensions, 'memory');
    expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject(testCase.expected);

    const recyclingKey = latestImageProps(imageUrl).recyclingKey;
    for (const active of Array.from({ length: 20 }, (_, index) => index % 2 === 1)) {
      await act(() => setLeaseActive(active));
      expect(screen.queryByTestId('topic-image-idle')).toBeNull();
      expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject(testCase.expected);
      expect(latestImageProps(imageUrl).recyclingKey).toBe(recyclingKey);
    }
  });

  it('notifies FlashList once when a cold long image establishes its row height', async () => {
    const longImageUrl = 'https://img.example.com/layout-state-long-image.png';
    const attributes = { alt: '长图', src: longImageUrl };
    const firstScreen = await render(<TopicImageHarness attributes={attributes} />);

    await loadAndDisplayImage(latestImageProps(longImageUrl), { height: 5_000, width: 1_000 }, 'memory');

    expect(mockFlashListLayout).toHaveBeenCalledTimes(1);
    expect(StyleSheet.flatten(firstScreen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 1_600,
      width: 320
    });
    await firstScreen.unmount();

    mockFlashListLayout.mockClear();
    const secondScreen = await render(<TopicImageHarness attributes={attributes} />);
    await loadAndDisplayImage(latestImageProps(longImageUrl), { height: 5_000, width: 1_000 }, 'memory');

    expect(mockFlashListLayout).not.toHaveBeenCalled();
    expect(StyleSheet.flatten(secondScreen.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 1_600,
      width: 320
    });
  });

  it('updates both mounted rows when the same image establishes its natural height', async () => {
    const url = 'https://img.example.com/mounted-duplicate-natural-height.png';
    const attributes = { alt: '长图', src: url };
    const first = await render(<TopicImageHarness attributes={attributes} />);
    const firstLoad = latestImageProps(url);
    const second = await render(<TopicImageHarness attributes={attributes} />);
    const secondLoad = latestImageProps(url);

    await loadAndDisplayImage(firstLoad, { height: 5_000, width: 1_000 });
    expect(StyleSheet.flatten(second.getByTestId('topic-image-frame').props.style)).toMatchObject({ height: 240 });
    mockFlashListLayout.mockClear();

    await loadAndDisplayImage(secondLoad, { height: 5_000, width: 1_000 });
    expect(StyleSheet.flatten(second.getByTestId('topic-image-frame').props.style)).toMatchObject({ height: 1_600 });
    expect(mockFlashListLayout).toHaveBeenCalledTimes(1);
    expect(StyleSheet.flatten(first.getByTestId('topic-image-frame').props.style)).toMatchObject({ height: 1_600 });
  });

  it('isolates natural geometry and one layout commit per image identity', async () => {
    const images = [
      {
        dimensions: { height: 5_000, width: 1_000 },
        expected: { height: 1_600, width: 320 },
        url: 'https://img.example.com/reg-topic-114-long.png'
      },
      {
        dimensions: { height: 500, width: 109 },
        expected: { height: 500, width: 109 },
        url: 'https://img.example.com/reg-topic-114-narrow.png'
      },
      {
        dimensions: { height: 90, width: 160 },
        expected: { height: 90, width: 160 },
        url: 'https://img.example.com/reg-topic-114-small.png'
      },
      {
        dimensions: { height: 900, width: 1_600 },
        expected: { height: 180, width: 320 },
        url: 'https://img.example.com/reg-topic-114-wide.png'
      }
    ];
    const renderImages = () => (
      <>
        {images.map((image) => (
          <TopicImageHarness
            key={image.url}
            attributes={{ alt: image.url, src: image.url }}
            originalImageUpgradeEnabled={false}
          />
        ))}
      </>
    );
    const firstScreen = await render(renderImages());
    const recyclingKeys = new Map(images.map(({ url }) => [url, latestImageProps(url).recyclingKey]));
    const loadedIndexes = new Set<number>();

    for (const index of [2, 0, 3, 1]) {
      const image = images[index]!;
      await loadAndDisplayImage(latestImageProps(image.url), image.dimensions, 'memory');
      loadedIndexes.add(index);

      expect(mockFlashListLayout).toHaveBeenCalledTimes(loadedIndexes.size);
      firstScreen.getAllByTestId('topic-image-frame').forEach((frame, frameIndex) => {
        expect(StyleSheet.flatten(frame.props.style)).toMatchObject(
          loadedIndexes.has(frameIndex) ? images[frameIndex]!.expected : { height: 240, width: 320 }
        );
      });
      expect(firstScreen.getAllByTestId('expo-image')).toHaveLength(images.length);
    }

    for (const image of images) {
      await loadAndDisplayImage(latestImageProps(image.url), image.dimensions, 'memory');
      expect(latestImageProps(image.url).recyclingKey).toBe(recyclingKeys.get(image.url));
    }
    expect(mockFlashListLayout).toHaveBeenCalledTimes(images.length);
    await firstScreen.unmount();

    mockFlashListLayout.mockClear();
    const secondScreen = await render(renderImages());
    secondScreen.getAllByTestId('topic-image-frame').forEach((frame, index) => {
      expect(StyleSheet.flatten(frame.props.style)).toMatchObject(images[index]!.expected);
    });
    for (const image of images.toReversed()) {
      await loadAndDisplayImage(latestImageProps(image.url), image.dimensions, 'memory');
      expect(latestImageProps(image.url).recyclingKey).toBe(recyclingKeys.get(image.url));
    }
    expect(mockFlashListLayout).not.toHaveBeenCalled();
    expect(secondScreen.getAllByTestId('expo-image')).toHaveLength(images.length);
  });

  it('stops loading and shows alt text when decoding fails', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      headers: { get: () => 'image/png' },
      ok: true
    } as unknown as Response);
    const screen = await render(<TopicImageHarness />);

    await act(() => latestImageProps(imageUrl).onError?.({ error: 'decode failed' }));

    try {
      await waitFor(() => expect(screen.getByText('测试图片')).toBeTruthy());
      expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
      expect(screen.queryByTestId('expo-image')).toBeNull();
      expect(recordedEvents).toContainEqual(
        expect.objectContaining({
          phase: 'finish',
          outcome: 'failure',
          imageFailure: 'decode_error'
        })
      );
    } finally {
      setDiagnosticWriter(null);
      fetchSpy.mockRestore();
    }
  });

  it('gives each stalled body-image attempt one 30 second no-progress budget', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const timeoutImageUrl = 'https://img.example.com/stalled-body-image.png';
    const onDiagnosticFinish = jest.fn((_aggregate: unknown) => undefined);
    jest.useFakeTimers();
    try {
      const screen = await render(
        <TopicBodyMediaCoordinatorProvider
          active
          diagnosticSession={{
            networkMediaCount: 1,
            plannedRowCount: 1,
            source: 'yaohuo',
            topicRef: 'topic-timeout-test'
          }}
          onDiagnosticFinish={onDiagnosticFinish}
          paused={false}
          viewportRowKeys={['timeout-row']}
        >
          <TopicBodyMediaRowBoundary rowKey="timeout-row">
            <TopicImageHarness attributes={{ alt: '超时图片', src: timeoutImageUrl }} />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const stalledImageProps = latestImageProps(timeoutImageUrl);

      expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
      expect(StyleSheet.flatten(screen.getByTestId('topic-image-frame').props.style)).toMatchObject({
        height: 240,
        width: 320
      });
      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
      expect(screen.getByText('图片加载失败，点按重试')).toBeTruthy();
      expect(screen.queryByTestId('expo-image')).toBeNull();
      await act(() =>
        stalledImageProps.onLoad?.({
          cacheType: 'none',
          source: { height: 400, mediaType: 'image/png', url: timeoutImageUrl, width: 1_600 }
        })
      );
      const retry = screen.getByLabelText('图片加载失败，点按重试');
      expect(StyleSheet.flatten(retry.parent?.props.style)).toMatchObject({ justifyContent: 'flex-start' });
      expect(StyleSheet.flatten(retry.props.style)).toMatchObject({
        height: 240,
        width: 320
      });
      expect(screen.getByText('图片加载失败，点按重试')).toBeTruthy();
      await screen.unmount();
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(
        expect.objectContaining({ retryCount: 1, timeoutCount: 2, timerHighWater: 1 })
      );
      const budgetEvents = recordedEvents.filter((event) => event.operation === 'image-budget');
      expect(budgetEvents).toHaveLength(2);
      expect(budgetEvents.every((event) => event.imageFailure === 'timeout' && event.timeoutMs === 30_000)).toBe(true);
      expect(new Set(budgetEvents.map((event) => event.mediaRef)).size).toBe(1);
      expect(JSON.stringify(recordedEvents)).not.toContain(timeoutImageUrl);
    } finally {
      setDiagnosticWriter(null);
      jest.useRealTimers();
    }
  });

  it('renders a Chromium poster after Android rejects an SVG response', async () => {
    const svgImageUrl = 'https://img.example.com/dynamic-report.png';
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text><a href="https://example.com"><tspan>report</tspan></a></text></svg>';
    const onOpenImagePreview = jest.fn();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(svg, {
        headers: { 'content-type': 'image/svg+xml; charset=utf-8' }
      })
    );
    try {
      const screen = await render(
        <TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} onOpenImagePreview={onOpenImagePreview} />
      );

      await act(() => latestImageProps(svgImageUrl).onError?.({ error: 'Cannot load SVG from stream' }));

      await waitFor(() => expect(latestImageProps('file:///cache/complex-svg-poster.png')).toBeTruthy());
      expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
      await loadAndDisplayImage(latestImageProps('file:///cache/complex-svg-poster.png'), { height: 1025, width: 920 });
      await fireEvent.press(screen.getByLabelText('测试图片'));
      const encodedSvg = String(mockRenderSvgPoster.mock.calls.at(-1)?.[0] || '');
      expect(Buffer.from(encodedSvg, 'base64').toString('utf8')).toBe(svg);
      expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1);
      expect(onOpenImagePreview).toHaveBeenCalledWith(
        svgImageUrl,
        { height: 1025, width: 920 },
        'file:///cache/complex-svg-poster.png',
        undefined,
        undefined
      );
      expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
      expect(screen.queryByText('测试图片')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('releases an in-flight SVG recovery when its body image unmounts', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const svgImageUrl = 'https://img.example.com/pending-complex.svg';
    let resolvePendingResponse!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => {
      resolvePendingResponse = resolve;
    });
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => pendingResponse);
    try {
      const screen = await render(<TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} />);
      await act(() => latestImageProps(svgImageUrl).onError?.({ error: 'native SVG failure' }));
      await screen.unmount();

      const terminalEvents = () => recordedEvents.filter((event) => event.phase === 'finish');
      expect(terminalEvents()).toHaveLength(1);
      await act(async () => {
        resolvePendingResponse(
          new Response('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>', {
            headers: { 'content-type': 'image/svg+xml' }
          })
        );
        await pendingResponse;
      });
      expect(mockRenderSvgPoster).not.toHaveBeenCalled();
      expect(terminalEvents()).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
      setDiagnosticWriter(null);
    }
  });

  it('stops an SVG recovery before poster work when its Topic route becomes inactive', async () => {
    const svgImageUrl = 'https://img.example.com/inactive-route-complex.svg';
    let resolvePendingResponse!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => {
      resolvePendingResponse = resolve;
    });
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => pendingResponse);
    const renderBody = (active: boolean) => (
      <TopicBodyMediaCoordinatorProvider active={active} paused={false} viewportRowKeys={['svg-row']}>
        <TopicBodyMediaRowBoundary rowKey="svg-row">
          <TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    try {
      const screen = await render(renderBody(true));
      await act(() => latestImageProps(svgImageUrl).onError?.({ error: 'native SVG failure' }));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      await screen.rerender(renderBody(false));
      await act(async () => {
        resolvePendingResponse(
          new Response('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>', {
            headers: { 'content-type': 'image/svg+xml' }
          })
        );
        await pendingResponse;
      });

      expect(screen.getByTestId('topic-image-idle')).toBeTruthy();
      expect(mockRenderSvgPoster).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('releases the old SVG consumer when runtime rotation replaces its body attempt', async () => {
    const svgImageUrl = 'https://img.example.com/replaced-attempt-complex.svg';
    let resolvePendingResponse!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => {
      resolvePendingResponse = resolve;
    });
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => pendingResponse);
    try {
      await render(
        <TopicBodyMediaCoordinatorProvider
          active
          diagnosticSession={{
            networkMediaCount: 1,
            plannedRowCount: 1,
            source: 'nodeseek',
            topicRef: 'topic-svg-attempt-owner'
          }}
          paused={false}
          viewportRowKeys={['svg-row']}
        >
          <TopicBodyMediaRowBoundary rowKey="svg-row">
            <TopicImageHarness
              attributes={{ alt: '测试图片', src: svgImageUrl }}
              mediaSessionIdentity="nodeseek:svg-attempt"
              topicSource="nodeseek"
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const oldAttempt = latestImageProps(svgImageUrl);
      await act(() => oldAttempt.onError?.({ error: 'native SVG failure' }));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      const before = getReadNetworkRuntimeSnapshot();

      await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));
      expect(latestImageProps(svgImageUrl).recyclingKey).toBe(oldAttempt.recyclingKey);
      expect(latestImageProps(svgImageUrl).source).not.toBe(oldAttempt.source);
      await act(async () => {
        resolvePendingResponse(
          new Response('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>', {
            headers: { 'content-type': 'image/svg+xml' }
          })
        );
        await pendingResponse;
      });

      expect(mockRenderSvgPoster).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps ten complex body images out of the React WebView tree', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><animate attributeName="opacity" /></svg>';
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      async () =>
        new Response(svg, {
          headers: { 'content-type': 'image/svg+xml' }
        })
    );
    try {
      await render(
        <>
          {Array.from({ length: 10 }, (_, index) => (
            <TopicImageHarness
              key={index}
              attributes={{ alt: `复杂图片 ${index + 1}`, src: `https://img.example.com/complex-${index}.svg` }}
            />
          ))}
        </>
      );
      const nativeErrors = mockExpoImageProps.mock.calls
        .map(([props]) => props as MockExpoImageProps)
        .filter((props) => props.source?.uri?.startsWith('https://img.example.com/complex-'))
        .map((props) => props.onError);
      expect(nativeErrors).toHaveLength(10);

      await act(() => {
        nativeErrors.forEach((onError) => onError?.({ error: 'native SVG failure' }));
      });
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(10));

      expect(mockWebView).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(10);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rebuilds one evicted poster and then settles if the rebuilt file also fails', async () => {
    const svgImageUrl = 'https://img.example.com/evicted-complex-report.svg';
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><animate attributeName="opacity" /></svg>';
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(svg, {
        headers: { 'content-type': 'image/svg+xml' }
      })
    );
    try {
      const screen = await render(<TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} />);

      await act(() => latestImageProps(svgImageUrl).onError?.({ error: 'native SVG failure' }));
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1));
      const firstPosterProps = latestImageProps('file:///cache/complex-svg-poster.png');

      await act(() => firstPosterProps.onError?.({ error: 'poster file was evicted' }));
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));
      const secondPosterProps = latestImageProps('file:///cache/complex-svg-poster.png');
      expect(firstPosterProps.source?.cacheKey).not.toBe(secondPosterProps.source?.cacheKey);
      expect(firstPosterProps.recyclingKey).not.toBe(secondPosterProps.recyclingKey);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await act(() => secondPosterProps.onError?.({ error: 'rebuilt poster still unreadable' }));
      await waitFor(() => expect(screen.getByText('测试图片')).toBeTruthy());
      expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2);
      expect(screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('releases the late SVG consumer from the previous media epoch before poster work', async () => {
    const svgImageUrl = 'https://img.example.com/epoch-complex-report.svg';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>';
    let resolveOldResponse!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => {
      resolveOldResponse = resolve;
    });
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => oldResponse)
      .mockResolvedValueOnce(new Response(svg, { headers: { 'content-type': 'image/svg+xml' } }));
    try {
      const screen = await render(
        <TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} mediaSessionIdentity="yaohuo:1" />
      );
      const oldImageProps = latestImageProps(svgImageUrl);
      await act(() => oldImageProps.onError?.({ error: 'old native SVG failure' }));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      await screen.rerender(
        <TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} mediaSessionIdentity="yaohuo:2" />
      );
      const currentImageProps = latestImageProps(svgImageUrl);
      await act(() => currentImageProps.onError?.({ error: 'current native SVG failure' }));
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          mockExpoImageProps.mock.calls.some(
            ([props]) =>
              String((props as MockExpoImageProps).source?.uri || '').startsWith('file://') &&
              String((props as MockExpoImageProps).recyclingKey || '').includes('yaohuo:2')
          )
        ).toBe(true)
      );

      await act(async () => {
        resolveOldResponse(new Response(svg, { headers: { 'content-type': 'image/svg+xml' } }));
        await oldResponse;
      });
      expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1);

      expect(
        mockExpoImageProps.mock.calls.some(
          ([props]) =>
            String((props as MockExpoImageProps).source?.uri || '').startsWith('file://') &&
            String((props as MockExpoImageProps).recyclingKey || '').includes('yaohuo:1')
        )
      ).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps inline emoji inside the native inline-view attachment without starting the block loader', async () => {
    const view = await render(
      <TopicImageHarness
        attributes={{
          alt: 'emoji',
          class: 'emoji',
          height: '24',
          src: 'https://img.example.com/emoji.png',
          width: '24'
        }}
      />
    );

    expect(mockUseImage).not.toHaveBeenCalled();
    expect(mockExpoImageProps).not.toHaveBeenCalled();
    expect(mockInlineImageGetSize).not.toHaveBeenCalled();
    expect(view.getByTestId('topic-inline-image-attachment')).toBeTruthy();
    expect(view.getByTestId('topic-inline-image')).toBeTruthy();
  });

  it('keeps standalone spacing across a physical continuation while the loader is waiting', async () => {
    const attributes = {
      [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone',
      alt: '等待普通图',
      src: 'https://img.example.com/waiting-flow.png'
    };
    const image = <TopicImageHarness attributes={attributes} continuation="middle" />;
    const tree = (paused: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={paused} viewportRowKeys={['waiting-flow-row']}>
        <TopicBodyMediaRowBoundary rowKey="waiting-flow-row">{image}</TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const view = await render(tree(true));

    expect(mockExpoImageProps).not.toHaveBeenCalled();
    expect(view.queryByTestId('topic-inline-image')).toBeNull();
    const idle = view.getByTestId('topic-image-idle');
    expect(StyleSheet.flatten(idle.parent?.props.style)).toMatchObject({ marginBottom: 8, marginTop: 6 });
    expect(StyleSheet.flatten(idle.props.style)).toMatchObject({
      borderRadius: readerRadii.content,
      height: 240,
      width: 320
    });

    await view.rerender(tree(false));
    expect(latestImageProps(attributes.src)).toMatchObject({ allowDownscaling: true, cachePolicy: 'disk' });
  });

  it('renders an ordinary flow GIF at its decoded size and keeps preview behavior', async () => {
    const src = 'https://pic2.ziyuan.wang/user/v2jun/2024/12/FpZEifxiFGs1BWtHjFsk5tJJNKSE_8b6f63437539d.gif';
    const onOpenImagePreview = jest.fn();
    const view = await render(
      <TopicImageHarness
        attributes={{ class: 'ubbimg', referrerpolicy: 'no-referrer', src }}
        contentWidth={320}
        onOpenImagePreview={onOpenImagePreview}
        rendererKey={INLINE_FORUM_IMAGE_TAG}
      />
    );

    expect(view.queryByText(src)).toBeNull();
    expect(StyleSheet.flatten(view.getByTestId('topic-inline-image').props.style)).toMatchObject({
      height: 20,
      width: 24
    });
    const requestGeneration = view.getByTestId('topic-inline-image').props.internal_analyticTag as string;
    await fireEvent(view.getByTestId('topic-inline-image'), 'load', {
      nativeEvent: { requestGeneration, source: { height: 30, uri: src, width: 30 } }
    });

    expect(StyleSheet.flatten(view.getByTestId('topic-inline-image').props.style)).toMatchObject({
      height: 30,
      width: 34
    });
    expect(StyleSheet.flatten(view.getByTestId('topic-inline-image-attachment').props.style)).not.toMatchObject({
      marginBottom: 8,
      marginTop: 6
    });
    await fireEvent.press(view.getByLabelText('查看图片'));
    expect(onOpenImagePreview).toHaveBeenCalledWith(
      src,
      { height: 30, width: 30 },
      undefined,
      'no-referrer',
      undefined
    );
  });

  it('routes compiler-trusted standalone geometry through the block owner and recovers a rejected SVG', async () => {
    const svgImageUrl = 'https://img.example.com/authored-flow.svg';
    const sanitized = sanitizeContentHtml(
      `<p><img alt="普通 SVG" src="${svgImageUrl}" data-forum-inline-sized="true" data-forum-flow-image-context="mixed"></p>`,
      'https://www.nodeseek.com/'
    );
    const compilation = compileForumContent({ html: sanitized, role: 'opening', source: 'nodeseek' });
    const imageNode = compilation.rows
      .map((row) => ('html' in row ? parseForumContentHtml(row.html).querySelector('img') : null))
      .find(Boolean);
    const attributes = { ...(imageNode?.attributes || {}) };
    const onOpenImagePreview = jest.fn();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text>report</text></svg>';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(svg, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } }));
    try {
      expect(sanitized).not.toContain('data-forum-inline-sized');
      expect(attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]).toBe('standalone');
      expect(compilation.previewImages).toEqual([expect.objectContaining({ source: svgImageUrl })]);
      const view = await render(
        <TopicImageHarness
          attributes={attributes}
          contentWidth={320}
          onOpenImagePreview={onOpenImagePreview}
          topicSource="nodeseek"
        />
      );
      expect(StyleSheet.flatten(view.getByLabelText('测试图片').props.style)).toMatchObject({
        marginBottom: 8,
        marginTop: 6
      });
      expect(StyleSheet.flatten(view.getByTestId('topic-image-frame').props.style)).toMatchObject({
        borderRadius: readerRadii.content,
        height: 240,
        width: 320
      });
      expect(latestImageProps(svgImageUrl)).toMatchObject({
        allowDownscaling: true,
        cachePolicy: 'disk',
        contentFit: 'contain'
      });
      await act(() => latestImageProps(svgImageUrl).onError?.({ error: 'native rejected SVG' }));
      await waitFor(() => expect(latestImageProps().source?.uri).toBe('file:///cache/complex-svg-poster.png'));
      await loadAndDisplayImage(latestImageProps('file:///cache/complex-svg-poster.png'), {
        height: 1025,
        width: 920
      });
      await fireEvent.press(view.getByLabelText('测试图片'));
      expect(onOpenImagePreview).toHaveBeenCalledWith(
        svgImageUrl,
        { height: 1025, width: 920 },
        'file:///cache/complex-svg-poster.png',
        undefined,
        undefined
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('progressively upgrades a standalone image without dropping its display layer on failure', async () => {
    const displayUrl = 'https://img.example.com/textual-display.png';
    const originalUrl = 'https://img.example.com/textual-original.png';
    const view = await render(
      <TopicImageHarness
        attributes={{
          [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone',
          'data-original': originalUrl,
          alt: '普通渐进图',
          src: displayUrl
        }}
        contentWidth={320}
      />
    );
    await loadAndDisplayImage(latestImageProps(displayUrl));

    await waitFor(() => expect(view.getByTestId('topic-image-original')).toBeTruthy());
    expect(latestImageProps(originalUrl).priority).toBe('low');
    await act(() => latestImageProps(originalUrl).onError?.({ error: 'original failed' }));
    await act(() => latestImageProps(originalUrl).onError?.({ error: 'original failed again' }));
    expect(view.getByTestId('topic-image-frame')).toBeTruthy();
  });

  it('keeps one standalone frame through failure, automatic retry, and explicit retry', async () => {
    const failedUrl = 'https://img.example.com/textual-failure.png';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('not svg', { headers: { 'content-type': 'image/png' } }));
    try {
      const view = await render(
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['textual-failure-row']}>
          <TopicBodyMediaRowBoundary rowKey="textual-failure-row">
            <TopicImageHarness
              attributes={{
                [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone',
                alt: '失败普通图',
                src: failedUrl
              }}
              contentWidth={320}
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const firstAttempt = latestImageProps(failedUrl);
      await act(() => firstAttempt.onError?.({ error: 'first attempt failed' }));
      await waitFor(() => expect(latestImageProps(failedUrl)).not.toBe(firstAttempt));
      const automaticRetry = latestImageProps(failedUrl);
      await act(() => automaticRetry.onError?.({ error: 'automatic retry failed' }));
      const errorFrame = await waitFor(() => view.getByLabelText('图片加载失败，点按重试'));
      expect(StyleSheet.flatten(errorFrame.parent?.props.style)).toMatchObject({ marginBottom: 8, marginTop: 6 });
      expect(StyleSheet.flatten(errorFrame.props.style)).toMatchObject({
        borderRadius: readerRadii.content,
        height: 240,
        width: 320
      });
      await fireEvent.press(errorFrame);
      await waitFor(() => expect(view.getByTestId('topic-image-frame')).toBeTruthy());
      expect(StyleSheet.flatten(view.getByTestId('topic-image-frame').props.style)).toMatchObject({
        borderRadius: readerRadii.content,
        height: 240,
        width: 320
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses the table-cell width and authored alignment for a narrow standalone image', async () => {
    const view = await render(
      <TopicImageHarness
        attributes={{
          [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone',
          alt: '表格窄图',
          height: '40',
          src: 'https://img.example.com/table-textual.png',
          width: '80'
        }}
        contentWidth={140}
        textAlign="center"
      />
    );

    expect(StyleSheet.flatten(view.getByLabelText('测试图片').props.style)).toMatchObject({
      justifyContent: 'center'
    });
    expect(StyleSheet.flatten(view.getByTestId('topic-image-frame').props.style)).toMatchObject({
      height: 40,
      width: 80
    });
  });

  it('aligns block images from authored text alignment and otherwise starts the row', async () => {
    const defaultView = await render(<TopicImageHarness />);
    expect(StyleSheet.flatten(defaultView.getByLabelText('测试图片').props.style)).toMatchObject({
      justifyContent: 'flex-start'
    });
    await defaultView.unmount();

    const centeredView = await render(<TopicImageHarness textAlign="center" />);
    expect(StyleSheet.flatten(centeredView.getByLabelText('测试图片').props.style)).toMatchObject({
      justifyContent: 'center'
    });
    await centeredView.unmount();

    const rightView = await render(<TopicImageHarness textAlign="right" />);
    expect(StyleSheet.flatten(rightView.getByLabelText('测试图片').props.style)).toMatchObject({
      justifyContent: 'flex-end'
    });
  });

  it('reserves real inline attachment width without moving the emoji baseline', async () => {
    const view = await render(
      <TopicImageHarness
        attributes={{
          alt: 'emoji',
          class: 'emoji',
          height: '20',
          src: 'https://img.example.com/emoji-spacing.png',
          width: '20'
        }}
      />
    );

    expect(StyleSheet.flatten(view.getByTestId('topic-inline-image').props.style)).toMatchObject({
      height: 20,
      width: 24
    });
    expect(StyleSheet.flatten(view.getByTestId('topic-inline-image-attachment').props.style)).toMatchObject({
      height: 20,
      transform: [{ translateY: 2 }],
      width: 24
    });
    expect(StyleSheet.flatten(view.getByTestId('topic-inline-image').props.style).marginHorizontal).toBeUndefined();
  });

  it('commits decoded geometry to every queued inline instance sharing one URL', async () => {
    const src = 'https://img.example.com/shared-inline-geometry.png';
    const view = await render(
      <>
        <TopicImageHarness attributes={{ alt: 'first', src }} contentWidth={320} rendererKey={INLINE_FORUM_IMAGE_TAG} />
        <TopicImageHarness
          attributes={{ alt: 'second', src }}
          contentWidth={320}
          rendererKey={INLINE_FORUM_IMAGE_TAG}
        />
      </>
    );
    const images = view.getAllByTestId('topic-inline-image');

    for (const image of images) {
      await fireEvent(image, 'load', {
        nativeEvent: {
          requestGeneration: image.props.internal_analyticTag,
          source: { height: 60, uri: src, width: 30 }
        }
      });
    }

    view.getAllByTestId('topic-inline-image').forEach((image) => {
      expect(StyleSheet.flatten(image.props.style)).toMatchObject({ height: 60, width: 34 });
    });
  });

  it('releases the fifth inline image only after a displayed Fabric attachment settles', async () => {
    const urls = Array.from({ length: 5 }, (_, index) => `https://img.example.com/emoji-${index}.png`);

    const view = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['inline-row']}>
        <TopicBodyMediaRowBoundary rowKey="inline-row">
          {urls.map((src) => (
            <TopicImageHarness
              key={src}
              attributes={{ alt: 'emoji', class: 'emoji', height: '24', src, width: '24' }}
            />
          ))}
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );

    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4));
    expect(view.getByTestId('topic-inline-image-waiting').props.source).toBeUndefined();
    const firstAttachment = view.getAllByTestId('topic-inline-image')[0];
    const requestGeneration = firstAttachment.props.internal_analyticTag as string;
    await fireEvent(firstAttachment, 'progress', {
      nativeEvent: { loaded: 12, requestGeneration, total: 24 }
    });
    expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4);
    await fireEvent(firstAttachment, 'load', {
      nativeEvent: { requestGeneration, source: { height: 24, uri: urls[0], width: 24 } }
    });
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(5));
    expect(view.queryByTestId('topic-inline-image-waiting')).toBeNull();
    expect(mockInlineImageGetSize).not.toHaveBeenCalled();
  });

  it('keeps one Fabric attachment across first permit and viewport preempt-resume', async () => {
    const attributes = {
      alt: 'stable permit emoji',
      class: 'emoji',
      height: '24',
      src: 'https://img.example.com/stable-permit-emoji.png',
      width: '24'
    };
    const inlineImage = <TopicImageHarness attributes={attributes} />;
    const tree = (paused: boolean, viewportRowKeys: readonly string[]) => (
      <TopicBodyMediaCoordinatorProvider active paused={paused} viewportRowKeys={viewportRowKeys}>
        <TopicBodyMediaRowBoundary rowKey="stable-inline-row">{inlineImage}</TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const view = await render(tree(true, ['stable-inline-row']));
    const waitingAttachment = view.getByTestId('topic-inline-image-waiting');
    expect(waitingAttachment.props.source).toBeUndefined();

    await view.rerender(tree(false, ['stable-inline-row']));
    const firstPermitAttachment = view.getByTestId('topic-inline-image');
    const stableUri = firstPermitAttachment.props.source.uri;
    expect(Object.is(firstPermitAttachment, waitingAttachment)).toBe(true);

    await view.rerender(tree(false, []));
    const preemptedAttachment = view.getByTestId('topic-inline-image-waiting');
    expect(Object.is(preemptedAttachment, firstPermitAttachment)).toBe(true);
    expect(preemptedAttachment.props.source).toBeUndefined();

    await view.rerender(tree(false, ['stable-inline-row']));
    const resumedAttachment = view.getByTestId('topic-inline-image');
    expect(Object.is(resumedAttachment, firstPermitAttachment)).toBe(true);
    expect(resumedAttachment.props.source.uri).toBe(stableUri);
  });

  it('rejects stale Native request events dispatched through the resumed Fabric props', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    try {
      const attributes = {
        alt: 'stale callback emoji',
        class: 'emoji',
        height: '24',
        src: 'https://img.example.com/stale-callback-emoji.png',
        width: '24'
      };
      const inlineImage = <TopicImageHarness attributes={attributes} />;
      const tree = (viewportRowKeys: readonly string[]) => (
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={viewportRowKeys}>
          <TopicBodyMediaRowBoundary rowKey="stale-callback-row">{inlineImage}</TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const view = await render(tree(['stale-callback-row']));
      const firstAttempt = view.getByTestId('topic-inline-image');
      const staleRequestGeneration = firstAttempt.props.internal_analyticTag as string;
      const stableUri = firstAttempt.props.source.uri;
      const queuedStaleProgress = {
        nativeEvent: { loaded: 12, requestGeneration: staleRequestGeneration }
      };
      const queuedStaleLoad = { nativeEvent: { requestGeneration: staleRequestGeneration } };
      const queuedStaleError = { nativeEvent: { requestGeneration: staleRequestGeneration } };

      await view.rerender(tree([]));
      await view.rerender(tree(['stale-callback-row']));
      const resumedAttempt = view.getByTestId('topic-inline-image');
      const currentLoad = resumedAttempt.props.onLoad as (event: {
        nativeEvent: { requestGeneration: string };
      }) => void;
      const currentError = resumedAttempt.props.onError as (event: {
        nativeEvent: { requestGeneration: string };
      }) => void;
      const currentProgress = resumedAttempt.props.onProgress as (event: {
        nativeEvent: { loaded: number; requestGeneration: string };
      }) => void;

      await act(() => jest.advanceTimersByTime(20_000));
      await act(() => {
        currentProgress(queuedStaleProgress);
        currentLoad(queuedStaleLoad);
        currentError(queuedStaleError);
      });
      expect(Object.is(view.getByTestId('topic-inline-image'), resumedAttempt)).toBe(true);

      await act(() => jest.advanceTimersByTime(10_001));
      const timeoutRetry = view.getByTestId('topic-inline-image');
      expect(Object.is(timeoutRetry, resumedAttempt)).toBe(false);
      expect(timeoutRetry.props.source.uri).toBe(stableUri);
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('remounts a failed attachment and ignores the old attempt completion', async () => {
    const urls = Array.from({ length: 5 }, (_, index) => `https://img.example.com/retry-emoji-${index}.png`);
    const view = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['inline-retry-row']}>
        <TopicBodyMediaRowBoundary rowKey="inline-retry-row">
          {urls.map((src) => (
            <TopicImageHarness
              key={src}
              attributes={{ alt: 'emoji', class: 'emoji', height: '24', src, width: '24' }}
            />
          ))}
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4));
    const failedSpan = view.getAllByTestId('topic-inline-image')[0];
    const failedRequestGeneration = failedSpan.props.internal_analyticTag as string;
    const staleLoad = failedSpan.props.onLoad as (event: { nativeEvent: { requestGeneration: string } }) => void;
    const stableUri = failedSpan.props.source.uri;

    await act(() => failedSpan.props.onError({ nativeEvent: { requestGeneration: failedRequestGeneration } }));
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')[0]).not.toBe(failedSpan));
    const retrySpan = view.getAllByTestId('topic-inline-image')[0];
    expect(retrySpan.props.source.uri).toBe(stableUri);

    await act(() => staleLoad({ nativeEvent: { requestGeneration: failedRequestGeneration } }));
    expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4);

    await act(() =>
      retrySpan.props.onLoad({ nativeEvent: { requestGeneration: retrySpan.props.internal_analyticTag as string } })
    );
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(5));
  });

  it('remounts one timed-out attachment without changing its cache URI', async () => {
    jest.useFakeTimers();
    try {
      const view = await render(
        <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['inline-timeout-row']}>
          <TopicBodyMediaRowBoundary rowKey="inline-timeout-row">
            <TopicImageHarness
              attributes={{
                alt: 'emoji',
                class: 'emoji',
                height: '24',
                src: 'https://img.example.com/timeout-emoji.png',
                width: '24'
              }}
            />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const firstSpan = view.getByTestId('topic-inline-image');
      const stableUri = firstSpan.props.source.uri;

      await act(async () => jest.advanceTimersByTime(30_001));
      const retrySpan = view.getByTestId('topic-inline-image');
      expect(retrySpan).not.toBe(firstSpan);
      expect(retrySpan.props.source.uri).toBe(stableUri);

      await act(async () => jest.advanceTimersByTime(30_001));
      expect(view.queryByTestId('topic-inline-image')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the same attachment instance across an equal parent rerender', async () => {
    const attributes = {
      alt: 'emoji',
      class: 'emoji',
      height: '24',
      src: 'https://img.example.com/stable-emoji.png',
      width: '24'
    };
    const view = await render(<TopicImageHarness attributes={attributes} />);
    const firstSpan = view.getByTestId('topic-inline-image');

    await view.rerender(<TopicImageHarness attributes={{ ...attributes }} />);

    expect(view.getByTestId('topic-inline-image')).toBe(firstSpan);
    expect(view.getByTestId('topic-inline-image').props.source.uri).toBe(firstSpan.props.source.uri);
  });

  it('isolates the inline Fresco cache by media session without changing the network URL', async () => {
    const url = 'https://img.example.com/session-emoji.png';
    const attributes = { alt: 'emoji', class: 'emoji', height: '24', src: url, width: '24' };
    const view = await render(<TopicImageHarness attributes={attributes} mediaSessionIdentity="linuxdo:41" />);
    const firstUri = String(view.getByTestId('topic-inline-image').props.source.uri);

    await view.rerender(<TopicImageHarness attributes={attributes} mediaSessionIdentity="linuxdo:42" />);
    const secondUri = String(view.getByTestId('topic-inline-image').props.source.uri);

    expect(firstUri).toMatch(/^https:\/\/img\.example\.com\/session-emoji\.png#wz-inline-[0-9a-f]{16}$/);
    expect(secondUri).toMatch(/^https:\/\/img\.example\.com\/session-emoji\.png#wz-inline-[0-9a-f]{16}$/);
    expect(secondUri).not.toBe(firstUri);
    expect(firstUri.split('#')[0]).toBe(url);
    expect(secondUri.split('#')[0]).toBe(url);
  });

  it('keeps a retired sticker document from marking its replacement ready', async () => {
    mockWebView.mockImplementation((props) => {
      if (!props || typeof props !== 'object') throw new Error('Expected WebView props');
      return <View {...props} />;
    });
    try {
      const view = await render(
        <TopicBodyMediaCoordinatorProvider
          active
          paused={false}
          viewportRowKeys={['sticker-owner-row']}
          diagnosticSession={{
            source: 'nodeseek',
            topicRef: 'topic-sticker-owner',
            networkMediaCount: 2,
            plannedRowCount: 1
          }}
        >
          <TopicBodyMediaRowBoundary rowKey="sticker-owner-row">
            <NodeSeekVideoStickerHarness />
          </TopicBodyMediaRowBoundary>
        </TopicBodyMediaCoordinatorProvider>
      );
      const fallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';
      await waitFor(() => expect(latestImageProps(fallbackUrl)).toBeTruthy());
      await act(() => latestImageProps(fallbackUrl).onDisplay?.());
      const sticker = () => view.getByTestId(/^topic-video-sticker-/);
      await waitFor(() => expect(sticker()).toBeTruthy());
      const retired = sticker().props.onMessage;
      const retiredId = sticker().props.testID;
      const generation = getReadNetworkRuntimeSnapshot().generation;
      await act(() => publishReadNetworkRuntimeRotation(generation + 1, 'nodeseek'));
      await waitFor(() => expect(sticker().props.testID).not.toBe(retiredId));
      expect(StyleSheet.flatten(sticker().props.style).opacity).toBe(0);
      await act(() => retired({ nativeEvent: { data: 'wz-video-sticker-ready' } }));
      expect(StyleSheet.flatten(sticker().props.style).opacity).toBe(0);
      await fireEvent(sticker(), 'message', { nativeEvent: { data: 'wz-video-sticker-ready' } });
      expect(StyleSheet.flatten(sticker().props.style).opacity).toBe(1);
      await view.unmount();
    } finally {
      mockWebView.mockImplementation(() => null);
    }
  });

  it('takes playback permission from the replacement route session without rebuilding the native video', async () => {
    mockVideoStatus = 'readyToPlay';
    mockVideoLayout = true;
    const player = createMockManualVideoPlayer(null);
    mockCreateVideoPlayer.mockReturnValueOnce(player);
    const first = new MediaPlaybackSession();
    const replacement = new MediaPlaybackSession();
    replacement.updateGate(false);
    const mediaContext = { contentSource: null, sessionIdentity: 'public:0' };
    const tree = (session: MediaPlaybackSession) => (
      <MediaPlaybackSessionContext.Provider value={session}>
        <ForumContentVideo src="https://cdn.example.com/current-owner.mp4" mediaContext={mediaContext} theme={theme} />
      </MediaPlaybackSessionContext.Provider>
    );
    const view = await render(tree(first));
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(player.replaceAsync).toHaveBeenCalledTimes(1));
    await view.rerender(tree(replacement));
    player.pause.mockClear();
    await act(() => player.emit('playWhenReadyChange', { playWhenReady: true }));
    expect(player.pause).toHaveBeenCalledTimes(1);
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it.each([false, true])('prepares the current standalone audio after effect setup strict=%s', async (strict) => {
    mockVideoStatus = 'readyToPlay';
    mockVideoDuration = 20;
    let setups = 0;
    const admission: Parameters<typeof useTopicAudioControl>[0]['admission'] = {
      admitted: true,
      attachmentKey: 'current-audio-attachment',
      attemptId: 'current-audio-attempt',
      failure: null,
      progress: jest.fn(),
      retry: jest.fn(),
      settle: jest.fn()
    };
    const mediaContext = { contentSource: 'nodeseek' as const, sessionIdentity: 'current-audio:0' };
    function Probe() {
      const audio = useTopicAudioControl({
        admission,
        id: 'current-audio',
        mediaContext,
        src: 'https://cdn.example.com/current-audio.mp3'
      });
      useLayoutEffect(() => {
        setups += 1;
      }, []);
      return <Text testID="current-audio-status">{audio.status}</Text>;
    }
    const root = createRoot({ isStrictMode: strict });
    try {
      await act(async () =>
        root.render(
          <TopicAudioSessionProvider active paused={false} runtimeGeneration={0}>
            <Probe />
          </TopicAudioSessionProvider>
        )
      );
      expect(setups).toBe(strict ? 2 : 1);
      expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
      const [element] = root.container.queryAll((node) => node.props.testID === 'current-audio-status');
      expect(element?.props.children).toBe('ready');
    } finally {
      await act(async () => root.unmount());
    }
  });
  it('starts the current unmanaged inline SVG consumer after effects rebuild', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      async () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><path d="M0 0" /></svg>', {
          headers: { 'content-type': 'image/svg+xml' }
        })
    );
    try {
      for (const strict of [false, true]) {
        let setups = 0;
        let retiredError: ((event: { error: string }) => void) | undefined;
        let currentError: typeof retiredError;
        const url = 'https://img.example.com/inline-replay-' + strict + '.png';
        function Harness() {
          useLayoutEffect(() => {
            setups += 1;
            if (!retiredError) retiredError = latestImageProps(url).onError;
          }, []);
          return (
            <TopicImageHarness attributes={{ alt: 'current inline', src: url }} originalImageUpgradeEnabled={false} />
          );
        }
        const root = createRoot({ isStrictMode: strict });
        try {
          await act(async () => root.render(<Harness />));
          expect(setups).toBe(strict ? 2 : 1);
          const count = fetchSpy.mock.calls.length;
          if (strict) {
            expect(retiredError).toEqual(expect.any(Function));
            await act(async () => retiredError?.({ error: 'Retired native callback' }));
            expect(fetchSpy).toHaveBeenCalledTimes(count);
          }
          currentError = latestImageProps(url).onError;
          await act(async () => {
            currentError?.({ error: 'SVG rejected by native image' });
            await Promise.resolve();
          });
          expect(fetchSpy).toHaveBeenCalledTimes(count + 1);
        } finally {
          await act(async () => root.unmount());
        }
        const completedFetches = fetchSpy.mock.calls.length;
        await act(async () => currentError?.({ error: 'Callback after unmount' }));
        expect(fetchSpy).toHaveBeenCalledTimes(completedFetches);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
