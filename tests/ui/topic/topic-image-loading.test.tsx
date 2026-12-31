import { AuthenticatedMedia } from '../../helpers/media';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { render as renderReader } from '../render';
import {
  VIDEO_STICKER_READY_MESSAGE,
  VIDEO_STICKER_ERROR_MESSAGE,
  VIDEO_STICKER_PROGRESS_MESSAGE
} from '@/features/topic/rendering/videoStickerDocument';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { transitionTargets } from '@/ui/navigation/transitionTargets';
import {
  projectTopicListItems,
  terminalImagePairs,
  topicListItemType,
  type TopicListItem
} from '@/features/topic/model/topicListModel';
import {
  TopicSplitDisclosureProvider,
  TopicSplitDisclosureScope,
  topicSemanticRowVisible,
  useTopicSplitDisclosureStore
} from '@/features/topic/rendering/TopicSplitDisclosure';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { createRoot } from 'test-renderer';
import { useTopicAudioControl, useTopicAudioSelection } from '@/features/topic/media/TopicAudioSession';
import { TopicListMediaProvider } from '@/features/topic/media/TopicMediaFlashList';
import { MediaPlaybackSession, MediaPlaybackSessionContext } from '@/platform/media/mediaPlaybackSession';
import { createImageTouch } from '../imageTouchFixture';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';
import React, { useLayoutEffect } from 'react';
import { AppState, DeviceEventEmitter, Image, NativeModules, StyleSheet, Text, UIManager, View } from 'react-native';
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
import type { MediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import type { MediaReferrerContext, TopicDetail } from '@/domain/forum/models';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
afterEach(() => setDiagnosticWriter(null));
import { recoverCompatibleSvgArtifact } from '@/platform/media/compatibleImageSources';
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
  FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE,
  FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE,
  FORUM_STICKER_TAG,
  INLINE_FORUM_IMAGE_TAG
} from '@/domain/forum/forumContentMedia';
import { sanitizeContentHtml } from '@/domain/forum/contentSanitizer';
import { compiledForumContent } from '../../helpers/forumContent';
import {
  markOriginalImageDisplayed,
  lastOriginalImageDisplay,
  OriginalImageUpgradeBoundary,
  originalImageDisplayIdentity
} from '@/platform/media/originalImageLoading';
import {
  currentReadNetworkRuntimeGeneration,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import { rotateNodeSeekRuntime, setupSvgRenderer, svgPosterUrl, withFakeMediaTimers } from './mediaFixture';
import { svgResponse } from '../svgDocumentFixture';
import {
  TopicBodyMediaCoordinatorProvider,
  TopicBodyMediaRowBoundary,
  useTopicBodyMediaLease,
  useTopicBodyMediaScroll
} from '@/features/topic/media/TopicBodyMediaCoordinator';
import { ManagedTopicContentVideo } from '@/features/topic/media/ManagedTopicContentVideo';
import { TopicContentPresentationProvider } from '@/features/topic/rendering/TopicContentPresentation';
import { expectCalledOnce, expectNoCalls, expectNoLabels } from '../checks';

type MockVideoPlayer = ReturnType<typeof createMockManualVideoPlayer>;
type HtmlOptions = Parameters<typeof useHtmlRenderingController>[0];

const imageUrl = 'https://img.example.com/topic.png';
let mockSourceHeaders: Record<string, string> | undefined;
const mockExpoImageProps = jest.fn<(props: MockExpoImageProps) => void>();
const mockFlashListLayout = jest.fn();
let mockVideoStatus = 'idle';
let mockVideoBufferedPosition = 0;
let mockVideoDuration = 0;
let mockVideoTrack: { size: { height: number; width: number } } | null = null;
let mockReleasedVideoPlayerAccesses = 0;
// Observe source replacement on the same real mock player for both audio and video.
const mockReplaceMediaSource = jest.fn(function (this: MockVideoPlayer, _source: unknown) {
  return this;
});
let mockVideoSurfaceReady = true;
function createMockManualVideoPlayer() {
  let released = false;
  function assertNotReleased() {
    if (released) {
      mockReleasedVideoPlayerAccesses += 1;
      throw new Error('Cannot use shared object that was already released');
    }
  }
  let interval = 0;
  let currentTime = 0;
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
      assertNotReleased();
      return currentTime;
    },
    set currentTime(value: number) {
      assertNotReleased();
      currentTime = value;
    },
    duration: mockVideoDuration,
    playbackRate: 1,
    playing: false,
    source: null as unknown,
    status: 'idle',
    emit,
    pause: jest.fn(() => setPlaying(false)),
    play: jest.fn(() => setPlaying(true)),
    replay: jest.fn(() => {
      player.currentTime = 0;
      setPlaying(true);
    }),
    get bufferedPosition() {
      return mockVideoBufferedPosition;
    },
    videoTrack: mockVideoTrack,
    release: jest.fn(() => {
      assertNotReleased();
      released = true;
    }),
    replaceAsync: jest.fn(async (nextSource: unknown) => {
      assertNotReleased();
      mockReplaceMediaSource.call(player, nextSource);
      player.source = nextSource;
      player.currentTime = 0;
      player.duration = mockVideoDuration;
      player.playing = false;
      player.status = mockVideoStatus;
      emit('statusChange', { status: player.status });
    }),
    staysActiveInBackground: false,
    get timeUpdateEventInterval() {
      assertNotReleased();
      return interval;
    },
    set timeUpdateEventInterval(value: number) {
      assertNotReleased();
      interval = value;
    }
  };
  function setPlaying(isPlaying: boolean): void {
    assertNotReleased();
    player.playing = isPlaying;
    emit('playingChange', { isPlaying });
  }
  return player;
}
const mockCreateVideoPlayer = jest.fn((source: unknown) => {
  const player = createMockManualVideoPlayer();
  if (source !== null) void player.replaceAsync(source);
  return player;
});
const mockRetainReadNetworkGeneration = jest.fn(async (generation: number) => ({ generation, retained: true }));
const mockReleaseReadNetworkGeneration = jest.fn(async (_generation: number) => true);
const mockGetDefaultUserAgent = jest.fn(async () => 'native-provider-user-agent');

jest.mock('@/platform/android/androidWebViewUserAgent', () => ({
  getDefaultAndroidWebViewUserAgent: () => mockGetDefaultUserAgent()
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
    source: { height: number; mediaType: string | null; url: string; width: number; svgAnimation?: string };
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

type MockWebViewProps = {
  mediaPlaybackRequiresUserAction?: boolean;
  onError?: (event: unknown) => void;
  onLoad?: () => void;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  source?: { baseUrl?: string; html?: string; uri?: string };
  style?: import('react-native-webview').WebViewProps['style'];
  testID?: string;
  thirdPartyCookiesEnabled?: boolean;
};

function latestImageProps(uri?: string) {
  const props = mockExpoImageProps.mock.calls.findLast(([image]) => !uri || image.source?.uri === uri)?.[0];
  if (!props) {
    throw new Error(`No ExpoImage render${uri ? ` for ${uri}` : ''}`);
  }
  return props;
}

function imageWasRendered(uri: string) {
  return mockExpoImageProps.mock.calls.some(([image]) => image.source?.uri === uri);
}

function expectImageRetry(uri: string, previous: MockExpoImageProps) {
  const current = latestImageProps(uri);
  expect(current.recyclingKey).toBe(previous.recyclingKey);
  expect(current.source).not.toBe(previous.source);
  return current;
}

function expectImagePreserved(
  view: Awaited<ReturnType<typeof render>>,
  node: ReturnType<typeof view.getByTestId>,
  previous: MockExpoImageProps,
  testID = 'expo-image'
) {
  const mounted = view.getByTestId(testID);
  expect(mounted).toBe(node);
  expect(mounted.props.nativeID).toBe(previous.source!.uri);
  const current = latestImageProps(previous.source!.uri);
  expect(current.recyclingKey).toBe(previous.recyclingKey);
  expect(current.source).toBe(previous.source);
}

function videoCalls(uri?: string) {
  return mockReplaceMediaSource.mock.calls
    .map(([source]) => source as { headers?: Record<string, string>; uri?: string })
    .filter((source) => !uri || source.uri === uri);
}

function videoSourceWasSet(uri: string) {
  return videoCalls(uri).length > 0;
}

function firstCreatedPlayer() {
  return mockCreateVideoPlayer.mock.results[0]!.value as MockVideoPlayer;
}
function waitForSources(count = 1, player?: MockVideoPlayer) {
  return waitFor(() => expect(player?.replaceAsync ?? mockReplaceMediaSource).toHaveBeenCalledTimes(count));
}
async function preparedPlayer() {
  await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
  const player = firstCreatedPlayer();
  await waitForSources(1, player);
  return player;
}
function readyMedia(duration: number) {
  mockVideoStatus = 'readyToPlay';
  mockVideoDuration = duration;
}

function replacedPlayer(index = 0) {
  return mockReplaceMediaSource.mock.results.at(index)!.value as MockVideoPlayer;
}

function expectLastMediaSource(expected: Record<string, unknown>) {
  expect(mockReplaceMediaSource.mock.calls.at(-1)?.[0]).toMatchObject(expected);
}

function expectDiagnosticFinish(spy: jest.Mock, expected: Record<string, unknown>) {
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith(expect.objectContaining(expected));
}

async function withTestRoot(
  strict: boolean,
  element: React.ReactElement,
  run: (root: ReturnType<typeof createRoot>) => Promise<void>
) {
  const root = createRoot({ isStrictMode: strict });
  try {
    await act(async () => root.render(element));
    await run(root);
  } finally {
    await act(async () => root.unmount());
  }
}

function latestVideoViewProps<
  T = { onFirstFrameRender?: () => void; onLayout?: (event: unknown) => void; onVideoSurfaceReady?: () => void }
>() {
  return mockVideoView.mock.calls.at(-1)?.[0] as T;
}

function webViewCalls() {
  return mockWebView.mock.calls.map(([props]) => props as MockWebViewProps);
}

function videoStickerWebViews() {
  return webViewCalls().filter((props) => typeof props.source?.html === 'string');
}

function iframeWebViews(part = 'aid=1') {
  return webViewCalls().filter((props) => String(props.source?.uri || '').includes(part));
}

function webViewUriIncluded(part: string) {
  return iframeWebViews(part).length > 0;
}

const flatStyle = (element: { props: { style?: unknown } } | { style?: unknown }) =>
  StyleSheet.flatten(('props' in element ? element.props.style : element.style) as never);

const frameStyle = (
  screen: { getByTestId: (id: string) => { props: { style?: unknown } } },
  testID = 'topic-image-frame'
) => flatStyle(screen.getByTestId(testID));

const progressBarCount = (screen: Awaited<ReturnType<typeof render>>) =>
  screen.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar').length ?? 0;

function pngLoadEvent(
  url: string,
  cacheType: 'none' | 'disk' | 'memory',
  { height, width }: { height: number; width: number }
) {
  return { cacheType, source: { height, mediaType: 'image/png', url, width } };
}

function displayImage(image: MockExpoImageProps | string) {
  return act(() => (typeof image === 'string' ? latestImageProps(image) : image).onDisplay?.());
}
function failImage(image: MockExpoImageProps | string, error: string) {
  return act(() => (typeof image === 'string' ? latestImageProps(image) : image).onError?.({ error }));
}

async function loadAndDisplayImage(
  props: MockExpoImageProps,
  dimensions = { height: 240, width: 320 },
  cacheType: 'none' | 'disk' | 'memory' = 'none'
) {
  await act(() => props.onLoad?.(pngLoadEvent(props.source?.uri || '', cacheType, dimensions)));
  await displayImage(props);
}

function emitTimeUpdate(player: MockVideoPlayer, currentTime: number, bufferedPosition: number) {
  return act(() => {
    mockVideoBufferedPosition = bufferedPosition;
    player.emit('timeUpdate', {
      bufferedPosition,
      currentLiveTimestamp: null,
      currentOffsetFromLive: null,
      currentTime
    });
  });
}

function pendingSvgResponse() {
  const { promise, resolve } = Promise.withResolvers<ReturnType<typeof svgResponse>>();
  return {
    promise,
    resolve: () =>
      act(async () => {
        resolve(svgResponse());
        await promise;
      })
  };
}

async function withMockWebView(run: () => Promise<void>) {
  mockWebView.mockImplementation((props) => {
    if (!props || typeof props !== 'object') throw new Error('Expected WebView props');
    return <View {...props} />;
  });
  try {
    await run();
  } finally {
    mockWebView.mockImplementation(() => null);
  }
}

function createTestAdmission(
  overrides: Partial<Parameters<typeof useTopicAudioControl>[0]['admission']> = {}
): Parameters<typeof useTopicAudioControl>[0]['admission'] {
  return {
    admitted: true,
    attemptId: 'test-attempt',
    canRetry: false,
    failure: null,
    progress: jest.fn(),
    retry: jest.fn(() => true),
    settle: jest.fn(),
    ...overrides
  };
}

jest.mock('expo-image', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    Image: (props: MockExpoImageProps) => {
      mockExpoImageProps(props);
      return ReactModule.createElement(View, {
        nativeID: props.source?.uri,
        testID: typeof props.testID === 'string' ? props.testID : 'expo-image'
      });
    }
  };
});

jest.mock('@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider', () => ({
  useRecyclerViewContext: () => ({ layout: mockFlashListLayout })
}));

jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  useEvent: jest.fn((player: MockVideoPlayer, eventName: string, initialValue: unknown) => {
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
        ? { isPlaying: false }
        : eventName === 'videoTrackChange'
          ? { videoTrack: mockVideoTrack }
          : eventName === 'timeUpdate'
            ? { bufferedPosition: mockVideoBufferedPosition, currentTime: 0 }
            : initialValue;
  })
}));

jest.mock('expo-video', () => ({
  createVideoPlayer: (source: unknown) => mockCreateVideoPlayer(source),
  VideoView: (props: { onVideoSurfaceReady?: () => void }) => {
    const ReactModule = require('react') as typeof React;
    ReactModule.useEffect(() => {
      if (mockVideoSurfaceReady) props.onVideoSurfaceReady?.();
    }, [props.onVideoSurfaceReady]);
    return mockVideoView(props);
  }
}));

jest.mock('@react-native-community/slider', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return { __esModule: true, default: (props: Record<string, unknown>) => ReactModule.createElement(View, props) };
});

jest.mock('react-native-webview', () => ({ WebView: (props: unknown) => mockWebView(props) }));

jest.mock('react-native-render-html', () => ({
  RenderHTMLSource: mockReportImage,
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

function mediaDiagnostics(source: 'nodeseek' | 'yaohuo', topicRef: string, networkMediaCount = 1) {
  return {
    diagnosticSession: { source, topicRef, networkMediaCount, plannedRowCount: 1 },
    onDiagnosticFinish: jest.fn((_aggregate: unknown) => undefined)
  };
}
function nodeSeekMediaSession(topicRef: string, networkMediaCount = 1) {
  return { source: 'nodeseek' as const, topicRef, networkMediaCount, plannedRowCount: 1 };
}

function advanceMediaTimers(milliseconds: number) {
  return act(async () => {
    jest.advanceTimersByTime(milliseconds);
  });
}

function MediaViewportRow({
  rowKey = 'media-row',
  children,
  viewportRowKeys = [rowKey],
  ...props
}: Pick<
  React.ComponentProps<typeof TopicBodyMediaCoordinatorProvider>,
  'children' | 'diagnosticSession' | 'onDiagnosticFinish' | 'visibleRowKeys'
> & {
  rowKey?: string;
  active?: boolean;
  paused?: boolean;
  viewportRowKeys?: readonly string[];
}) {
  return (
    <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={viewportRowKeys} {...props}>
      <TopicBodyMediaRowBoundary rowKey={rowKey}>{children}</TopicBodyMediaRowBoundary>
    </TopicBodyMediaCoordinatorProvider>
  );
}

function MediaCoordinatorRows({
  rows,
  ...props
}: Omit<React.ComponentProps<typeof MediaViewportRow>, 'children' | 'rowKey'> & {
  rows: readonly { content: React.ReactNode; rowKey: string }[];
}) {
  const keys = rows.map((row) => row.rowKey);
  return (
    <TopicBodyMediaCoordinatorProvider active paused={false} visibleRowKeys={keys} viewportRowKeys={keys} {...props}>
      {rows.map(({ content, rowKey }) => (
        <TopicBodyMediaRowBoundary key={rowKey} rowKey={rowKey}>
          {content}
        </TopicBodyMediaRowBoundary>
      ))}
    </TopicBodyMediaCoordinatorProvider>
  );
}

function renderMediaRow(
  rowKey: string,
  children: React.ReactNode,
  props?: Omit<React.ComponentProps<typeof MediaViewportRow>, 'children' | 'rowKey'>
) {
  return render(
    <MediaViewportRow rowKey={rowKey} {...props}>
      {children}
    </MediaViewportRow>,
    { wrapper: AuthenticatedMedia }
  );
}

const reportImages = ['network', 'route', 'third'].map((name) => `https://img.example.com/${name}.png`);

function mockReportImage({ source }: { source: { html: string } }) {
  const src = reportImages.find((url) => source.html.includes(url));
  if (!src) throw new Error('Missing report photo');
  return <TopicImageHarness topicSource="nodeseek" attributes={{ src, alt: src }} />;
}

async function imageReport(count = 3, caption = '', withCode = false) {
  const rows = compiledForumContent({
    source: 'nodeseek',
    role: 'opening',
    html:
      '<forum-terminal-report>' +
      (withCode
        ? '<forum-terminal-tab title="Tab C"><div class="forum-terminal-code">Basic</div></forum-terminal-tab>' +
          '<forum-terminal-tab title="Tab I"><div class="forum-terminal-code">IP</div></forum-terminal-tab>'
        : '') +
      reportImages
        .slice(0, count)
        .map(
          (src, i) =>
            `<forum-terminal-tab title="Tab ${i}"><p><img src="${src}">${i === 1 ? caption : ''}</p></forum-terminal-tab>`
        )
        .join('') +
      '</forum-terminal-report>'
  }).rows;
  const items: TopicListItem[] = rows.map((row) => {
    if (row.type !== 'terminalReportHeader' && row.type !== 'richText' && row.type !== 'codeBlock')
      throw new Error('Unexpected report body');
    return { type: 'topicContent', key: row.keySuffix, content: { type: 'content', key: row.keySuffix, row } };
  });
  const pairs = terminalImagePairs(items);
  function Report({ visible = true, paused = false }: { visible?: boolean; paused?: boolean }) {
    const store = useTopicSplitDisclosureStore('report', undefined, pairs);
    const projected = projectTopicListItems(
      items,
      (item) =>
        item.type === 'topicContent' &&
        item.content.type === 'content' &&
        topicSemanticRowVisible(item.content.row, 'opening', store)
    );
    return (
      <TopicSplitDisclosureProvider value={store}>
        <TopicSplitDisclosureScope scopeKey="opening">
          {projected.items.map(
            (item) =>
              item.type === 'topicContent' &&
              item.content.type === 'content' && (
                <MediaViewportRow
                  key={`${topicListItemType(item)}:${item.key}`}
                  rowKey={item.key}
                  paused={paused}
                  visibleRowKeys={visible ? [item.key] : []}
                >
                  <TopicContentBlock row={item.content.row} contentWidth={320} />
                </MediaViewportRow>
              )
          )}
        </TopicSplitDisclosureScope>
      </TopicSplitDisclosureProvider>
    );
  }
  const view = await renderReader(<Report />, { wrapper: AuthenticatedMedia });
  return {
    view,
    select: (index: 'C' | 'I' | number) => fireEvent.press(view.getByRole('tab', { name: `Tab ${index}` })),
    visible: () => view.getByTestId('expo-image').props.nativeID,
    mounted: () =>
      view.queryAllByTestId('expo-image', { includeHiddenElements: true }).map((node) => node.props.nativeID),
    setVisible: (visible: boolean) => view.rerender(<Report visible={visible} />),
    setPaused: (paused: boolean) => view.rerender(<Report paused={paused} />)
  };
}

function renderImageHarness(props?: React.ComponentProps<typeof TopicImageHarness>) {
  return render(<TopicImageHarness {...props} />, { wrapper: AuthenticatedMedia });
}

function renderImageInRow(
  rowKey: string,
  harnessProps?: React.ComponentProps<typeof TopicImageHarness>,
  rowProps?: Omit<React.ComponentProps<typeof MediaViewportRow>, 'children' | 'rowKey'>
) {
  return renderMediaRow(rowKey, <TopicImageHarness {...harnessProps} />, rowProps);
}

function NodeSeekAudio({
  src,
  ...rest
}: { src: string } & Omit<React.ComponentProps<typeof NodeSeekCustomMediaHarness>, 'attributes' | 'rendererKey'>) {
  return <NodeSeekCustomMediaHarness rendererKey={FORUM_AUDIO_TAG} attributes={{ src }} {...rest} />;
}

function NodeSeekVideo({
  attributes,
  src,
  ...rest
}: { attributes?: Record<string, string>; src: string } & Omit<
  React.ComponentProps<typeof NodeSeekCustomMediaHarness>,
  'attributes' | 'rendererKey'
>) {
  return <NodeSeekCustomMediaHarness rendererKey={FORUM_VIDEO_TAG} attributes={{ ...attributes, src }} {...rest} />;
}

function TopicVideo({
  id,
  source = 'nodeseek',
  src,
  ...rest
}: {
  id: string;
  source?: TopicDetail['source'] | null;
  src: string;
} & Omit<React.ComponentProps<typeof ForumContentVideo>, 'mediaContext' | 'src' | 'theme'>) {
  return (
    <ForumContentVideo
      mediaContext={{
        contentSource: source,
        readLane: source && source !== 'v2ex' ? 'authenticated' : 'public',
        sessionIdentity: `${source ?? 'public'}:${id}`
      }}
      src={src}
      theme={theme}
      {...rest}
    />
  );
}

function ControlledAudio(
  props: Partial<React.ComponentProps<typeof ForumContentAudio>> & { duration: number; position: number }
) {
  return (
    <ForumContentAudio
      playWhenReady={false}
      status="ready"
      theme={theme}
      onPause={noop}
      onPlay={noop}
      onRetry={noop}
      onSeek={noop}
      {...props}
    />
  );
}

function leaseImage(rowKey: string, src: string, alt: string) {
  let setLeaseActive: (active: boolean) => void = noop;
  function LeaseToggleImage() {
    const [active, setActive] = React.useState(true);
    useLayoutEffect(() => {
      setLeaseActive = setActive;
      return () => {
        setLeaseActive = noop;
      };
    }, []);
    return (
      <MediaViewportRow rowKey={rowKey} active={active}>
        <TopicImageHarness attributes={{ alt, src }} />
      </MediaViewportRow>
    );
  }
  return { image: <LeaseToggleImage />, setActive: (active: boolean) => setLeaseActive(active) };
}

function reportImageDimensions(
  headers: Record<string, string> | undefined,
  width: number,
  height: number,
  sessionId = headers?.['X-WZ-Image-Session']
) {
  return act(() =>
    DeviceEventEmitter.emit('forumImageDimensions', {
      sessionId,
      traceId: headers?.['X-WZ-Image-Trace'],
      width,
      height
    })
  );
}

function fireInlineLoad(
  node: { props: { requestGeneration?: string } },
  dimensions: { height: number; width: number },
  uri: string
) {
  return fireEvent(node as never, 'load', {
    nativeEvent: { requestGeneration: node.props.requestGeneration as string, source: { ...dimensions, uri } }
  });
}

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
    ...htmlRenderingControllerProps(resolvedMediaSessionIdentity, selectedTopic),
    onOpenImagePreview,
    webViewBlockMessage
  });
  const ImageRenderer = htmlRenderers[rendererKey] as unknown as React.ComponentType<{ tnode: object }> | undefined;
  const picture = picturePolicy && {
    tagName: 'img',
    attributes: { alt: picturePolicy, src: imageUrl, referrerpolicy: picturePolicy }
  };
  const tnode = {
    attributes,
    ...(picture && { type: 'block', classes: ['lightbox'], children: [{ tagName: 'picture', children: [picture] }] }),
    ...(textAlign && { styles: { nativeTextFlow: { textAlign } } })
  };
  const rendered = ImageRenderer ? (
    <TopicContentPresentationProvider continuation={continuation}>
      <OriginalImageUpgradeBoundary enabled={originalImageUpgradeEnabled}>
        <ImageRenderer tnode={tnode} />
      </OriginalImageUpgradeBoundary>
    </TopicContentPresentationProvider>
  ) : null;
  return contentWidth ? (
    <ForumContentWidthBoundary width={contentWidth}>{rendered}</ForumContentWidthBoundary>
  ) : (
    rendered
  );
}

function nodeSeekRenderingProps(mediaReferrer?: MediaReferrerContext) {
  return htmlRenderingControllerProps('nodeseek:4', {
    ...topic,
    id: '859086',
    source: 'nodeseek',
    url: 'https://www.nodeseek.com/post-859086-1',
    ...(mediaReferrer ? { mediaReferrer } : {})
  });
}

const videoStickerFallbackUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.png';

function MediaScrollProbe() {
  return (
    <View
      testID="media-scroll"
      onTouchStart={useTopicBodyMediaScroll('begin')}
      onTouchMove={useTopicBodyMediaScroll()}
      onTouchEnd={useTopicBodyMediaScroll('end')}
    />
  );
}

function NodeSeekVideoStickerHarness({
  preview = true,
  src = 'https://www.nodeseek.com/static/image/sticker/emoji/13.webm'
}: {
  preview?: boolean;
  src?: string;
}) {
  return (
    <NodeSeekCustomMediaHarness
      rendererKey={FORUM_VIDEO_STICKER_TAG}
      attributes={{
        alt: 'sticker',
        ...(preview ? { 'data-fallback-src': videoStickerFallbackUrl } : {}),
        height: '100',
        src,
        width: '100'
      }}
    />
  );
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
  return (
    <NodeSeekCustomMediaHarness
      contentWidth={contentWidth}
      mediaReferrer={mediaReferrer}
      rendererKey={FORUM_STICKER_TAG}
      attributes={{
        alt: 'sticker',
        class: 'sticker',
        src,
        ...(stickerRow ? { 'data-forum-sticker-row': 'true' } : {}),
        ...(referrerPolicy ? { referrerpolicy: referrerPolicy } : {})
      }}
    />
  );
}

function NodeSeekCustomMediaHarness({
  attributes,
  contentWidth,
  mediaSessionIdentity = 'nodeseek:4',
  mediaReferrer,
  nodeSeekMediaUserAgent,
  rendererKey,
  webViewBlockMessage = ''
}: {
  attributes: Record<string, string>;
  contentWidth?: number;
  mediaSessionIdentity?: string;
  mediaReferrer?: MediaReferrerContext;
  nodeSeekMediaUserAgent?: string;
  rendererKey: string;
  webViewBlockMessage?: string;
}) {
  const { htmlRenderers } = useHtmlRenderingController({
    ...nodeSeekRenderingProps(mediaReferrer),
    mediaSessionIdentity,
    nodeSeekMediaUserAgent,
    webViewBlockMessage
  });
  const Renderer = htmlRenderers[rendererKey] as unknown as React.ComponentType<Record<string, unknown>> | undefined;
  const rendered = Renderer ? React.createElement(Renderer, { tnode: { attributes } } as never) : null;
  return contentWidth ? (
    <ForumContentWidthBoundary width={contentWidth}>{rendered}</ForumContentWidthBoundary>
  ) : (
    rendered
  );
}

function MediaLeaseBlocker({ id }: { id: string }) {
  const lease = useTopicBodyMediaLease({ kind: 'poster', requestIdentity: `test-blocker:${id}` });
  return <Text testID={`media-blocker-${id}`}>{lease.admitted ? 'running' : 'waiting'}</Text>;
}

function MediaLeaseBlockers({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <MediaLeaseBlocker key={index} id={String(index + 1)} />
      ))}
    </>
  );
}

const nodeSeekVideoMediaContext = {
  contentSource: 'nodeseek' as const,
  readLane: 'authenticated' as const,
  sessionIdentity: 'nodeseek:video-test'
};

function CoordinatedVideoHarness({ src }: { src: string }) {
  return <ManagedTopicContentVideo mediaContext={nodeSeekVideoMediaContext} src={src} theme={theme} />;
}

function playerRow(rendererKey: string, attributes: Record<string, string>, mediaSessionIdentity?: string) {
  return (
    <MediaViewportRow rowKey="media-row">
      <NodeSeekCustomMediaHarness
        rendererKey={rendererKey}
        attributes={attributes}
        mediaSessionIdentity={mediaSessionIdentity}
      />
    </MediaViewportRow>
  );
}

function renderManagedVideo(id: string) {
  return renderMediaRow('video-row', <CoordinatedVideoHarness src={`https://cdn.example.com/${id}.mp4`} />, {
    diagnosticSession: nodeSeekMediaSession(`topic-${id}`)
  });
}

const linkCardIconUrl = 'https://img.example.com/link-icon.png';
const linkCardThumbnailUrl = 'https://img.example.com/link-thumbnail.png';
const trailingStickerUrl = 'https://img.example.com/trailing-sticker.png';
const secondStickerUrl = 'https://img.example.com/second-sticker.png';
const firstBilibiliIframeUrl = 'https://player.bilibili.com/player.html?aid=1';
const secondBilibiliIframeUrl = 'https://player.bilibili.com/player.html?aid=2';

function renderBeforeTrailingSticker(children: React.ReactNode, rowKey = 'special-media-row') {
  return renderMediaRow(
    rowKey,
    <>
      <MediaLeaseBlockers count={3} />
      {children}
      <NodeSeekImageStickerHarness src={trailingStickerUrl} />
    </>
  );
}

async function loadingVideo(videoUrl: string, topicRef: string) {
  const diagnostics = mediaDiagnostics('nodeseek', topicRef);
  mockVideoStatus = 'loading';
  const screen = await renderMediaRow('video-row', <CoordinatedVideoHarness src={videoUrl} />, diagnostics);
  await waitFor(() => expect(videoSourceWasSet(videoUrl)).toBe(true));
  return { screen, onDiagnosticFinish: diagnostics.onDiagnosticFinish };
}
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

function htmlRenderingControllerProps(mediaSessionIdentity: string, selectedTopic: TopicDetail = topic) {
  return {
    mediaSessionIdentity,
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic,
    settings: readerData.settings,
    theme,
    topicDetail: selectedTopic,
    webViewBlockMessage: ''
  };
}

function emojiAttributes(src: string, alt = 'emoji', size = '24') {
  return { alt, class: 'emoji', height: size, src, width: size };
}

function queuedEmoji(prefix: string) {
  const urls = Array.from({ length: 5 }, (_, index) => `https://img.example.com/${prefix}-${index}.png`);
  const row = urls.map((src) => <TopicImageHarness key={src} attributes={emojiAttributes(src)} />);
  return { urls, row };
}

function audioRow(src: string, rowKey = 'audio-row') {
  return (
    <MediaViewportRow rowKey={rowKey}>
      <NodeSeekAudio src={src} />
    </MediaViewportRow>
  );
}

function recycledVideoTree(sessionIdentity: string, src: string) {
  const mediaContext = { contentSource: 'yaohuo' as const, readLane: 'authenticated' as const, sessionIdentity };
  const tree = (mounted: boolean) => (
    <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['video']}>
      {mounted ? (
        <TopicBodyMediaRowBoundary rowKey="video">
          <ManagedTopicContentVideo src={src} mediaContext={mediaContext} theme={theme} />
        </TopicBodyMediaRowBoundary>
      ) : null}
    </TopicBodyMediaCoordinatorProvider>
  );
  return tree;
}

async function expectVideoReattached(
  screen: Awaited<ReturnType<typeof render>>,
  tree: ReturnType<typeof recycledVideoTree>,
  video: MockVideoPlayer
) {
  mockVideoView.mockClear();
  await screen.rerender(tree(true));
  expect(mockVideoView).toHaveBeenCalled();
  expect(latestVideoViewProps<{ player: MockVideoPlayer }>().player).toBe(video);
}

const reportSize = { height: 1025, width: 920 };
const animatedSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><animate attributeName="opacity" /></svg>';

async function loadAndDisplayNativeSvg(image: MockExpoImageProps, height: number, svgAnimation = animatedSvg) {
  const source = { width: 320, height, url: image.source!.uri!, mediaType: 'image/svg+xml', svgAnimation };
  await act(() => image.onLoad?.({ cacheType: 'disk', source }));
  await displayImage(image);
}

function yaohuoImageIdentity(url: string, epoch: number) {
  const mediaContext = {
    contentSource: 'yaohuo',
    readLane: 'authenticated' as const,
    sessionIdentity: `yaohuo:${epoch}`
  } as const;
  return originalImageDisplayIdentity(imageSourceFromUrl(url, { mediaContext }));
}

describe('topic media', () => {
  const { fetchSvgDocument, renderPoster: mockRenderSvgPoster } = setupSvgRenderer();
  let networkProxyDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    AppState.currentState = 'active';
    networkProxyDescriptor = Object.getOwnPropertyDescriptor(NativeModules, 'NetworkProxyModule');
    defaultMediaSessionIdentity = `test:${expect.getState().currentTestName ?? 'topic-image'}`;
    mockSourceHeaders = undefined;
    mockExpoImageProps.mockClear();
    mockFlashListLayout.mockClear();
    mockInlineImageGetSize.mockClear();
    mockVideoSurfaceReady = true;
    mockReplaceMediaSource.mockClear();
    mockCreateVideoPlayer.mockClear();
    mockVideoStatus = 'idle';
    mockVideoBufferedPosition = 0;
    mockVideoDuration = 0;
    mockVideoTrack = null;
    mockReleasedVideoPlayerAccesses = 0;
    mockRetainReadNetworkGeneration.mockClear();
    mockReleaseReadNetworkGeneration.mockClear();
    mockGetDefaultUserAgent.mockReset();
    mockGetDefaultUserAgent.mockResolvedValue('native-provider-user-agent');
    mockWebView.mockClear();
    mockVideoView.mockClear();
    Object.defineProperty(NativeModules, 'NetworkProxyModule', {
      configurable: true,
      enumerable: networkProxyDescriptor?.enumerable ?? true,
      writable: true,
      value: {
        retainReadNetworkGeneration: mockRetainReadNetworkGeneration,
        releaseReadNetworkGeneration: mockReleaseReadNetworkGeneration
      }
    });
  });

  afterEach(() => {
    if (networkProxyDescriptor) Object.defineProperty(NativeModules, 'NetworkProxyModule', networkProxyDescriptor);
    else delete NativeModules.NetworkProxyModule;
  });

  it.each([
    ['block', 'img'],
    ['mixed', INLINE_FORUM_IMAGE_TAG]
  ])(
    'rejects a multi-touch %s image press without blocking later touch or accessibility activation',
    async (kind, rendererKey) => {
      const onOpenImagePreview = jest.fn<HtmlOptions['onOpenImagePreview']>();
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

  it('starts no image, player or browser work for a paused media row', async () => {
    await renderMediaRow(
      'special-media-row',
      <>
        <TopicImageHarness />
        <NodeSeekVideo src="https://cdn.example.com/paused-video.mp4" />
        <NodeSeekImageStickerHarness src={trailingStickerUrl} />
        <NodeSeekLinkCardHarness />
        <NodeSeekVideoStickerHarness />
        <NodeSeekIframeHarness />
      </>,
      { paused: true }
    );

    expectNoCalls({
      mockExpoImageProps,
      mockWebView,
      mockRetainReadNetworkGeneration,
      mockCreateVideoPlayer,
      mockReplaceMediaSource
    });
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
    await renderBeforeTrailingSticker(
      [' ', '\t', '\n', ' \t '].map((src, index) => (
        <NodeSeekCustomMediaHarness
          key={`blank-art-${index}`}
          rendererKey={FORUM_STICKER_TAG}
          attributes={{ alt: 'blank art', src }}
        />
      ))
    );

    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
  });

  it('gives link-card icon, thumbnail, and sticker independent image leases', async () => {
    await renderBeforeTrailingSticker(<NodeSeekLinkCardHarness />);

    await waitFor(() => expect(latestImageProps(linkCardIconUrl)).toBeTruthy());
    expect(imageWasRendered(linkCardThumbnailUrl)).toBe(false);
    expect(imageWasRendered(trailingStickerUrl)).toBe(false);
    const icon = latestImageProps(linkCardIconUrl);
    expect(icon).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      recyclingKey: expect.stringMatching(/\S/)
    });

    await displayImage(icon);
    await waitFor(() => expect(latestImageProps(linkCardThumbnailUrl)).toBeTruthy());
    const thumbnail = latestImageProps(linkCardThumbnailUrl);
    expect(thumbnail).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      recyclingKey: expect.stringMatching(/\S/)
    });
    expect(thumbnail.recyclingKey).not.toBe(icon.recyclingKey);
    expect(latestImageProps(linkCardIconUrl).recyclingKey).toBe(icon.recyclingKey);

    await failImage(thumbnail, 'thumbnail failed');
    await waitFor(() => expect(latestImageProps(linkCardThumbnailUrl).source).not.toBe(thumbnail.source));
    const retriedThumbnail = latestImageProps(linkCardThumbnailUrl);
    expect(retriedThumbnail.recyclingKey).toBe(thumbnail.recyclingKey);
    await failImage(retriedThumbnail, 'thumbnail retry failed');
    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
    expect(latestImageProps(trailingStickerUrl)).toMatchObject({ allowDownscaling: true, cachePolicy: 'disk' });
  });

  it('releases an admitted sticker lease when that renderer unmounts', async () => {
    const tree = (showFirst: boolean) => (
      <MediaViewportRow rowKey="special-media-row">
        <MediaLeaseBlockers count={3} />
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
      </MediaViewportRow>
    );
    const screen = await render(tree(true));

    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
    expect(imageWasRendered(secondStickerUrl)).toBe(false);

    await screen.rerender(tree(false));
    await waitFor(() => expect(latestImageProps(secondStickerUrl)).toBeTruthy());
  });

  it('prefetches only the preview of a video sticker until its reply becomes visible', async () => {
    const row = (visible: boolean) => (
      <MediaViewportRow rowKey="reply" visibleRowKeys={visible ? ['reply'] : []}>
        <NodeSeekVideoStickerHarness />
      </MediaViewportRow>
    );
    const view = await render(row(false));
    await waitFor(() => expect(latestImageProps(videoStickerFallbackUrl)).toBeTruthy());
    await displayImage(videoStickerFallbackUrl);
    expect(videoStickerWebViews()).toHaveLength(0);

    await view.rerender(row(true));
    await waitFor(() => expect(videoStickerWebViews()).toHaveLength(1));
  });

  async function renderScrollingStickers(extra?: React.ReactNode) {
    const row = (visible: boolean, paused = false, nearby = true) => (
      <MediaViewportRow
        rowKey="reply"
        visibleRowKeys={visible ? ['reply'] : []}
        viewportRowKeys={nearby ? ['reply'] : []}
        paused={paused}
      >
        <MediaScrollProbe />
        <NodeSeekVideoStickerHarness />
        {extra}
      </MediaViewportRow>
    );
    const view = await render(row(false));
    return {
      view,
      move: () => fireEvent(view.getByTestId('media-scroll'), 'touchMove'),
      show: (state: 'visible' | 'nearby' | 'paused' | 'outside') =>
        view.rerender(row(state === 'visible' || state === 'paused', state === 'paused', state !== 'outside'))
    };
  }

  it('starts only a settled, still visible sticker and keeps its player across another swipe', async () =>
    withFakeMediaTimers(async () => {
      const { view, move, show } = await renderScrollingStickers();
      await move();
      await show('visible');
      await displayImage(videoStickerFallbackUrl);
      await advanceMediaTimers(220);
      await move();
      await advanceMediaTimers(220);
      expect(videoStickerWebViews()).toHaveLength(0);
      await show('nearby');
      await advanceMediaTimers(500);
      expect(videoStickerWebViews()).toHaveLength(0);

      await move();
      await show('paused');
      await advanceMediaTimers(500);
      expect(videoStickerWebViews()).toHaveLength(0);
      await move();
      await show('visible');
      expect(videoStickerWebViews()).toHaveLength(0);
      await advanceMediaTimers(320);
      expect(videoStickerWebViews()).toHaveLength(1);
      const player = videoStickerWebViews()[0]!;
      await move();
      await act(() => player.onMessage?.({ nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } }));
      await advanceMediaTimers(500);
      expect(videoStickerWebViews().at(-1)?.testID).toBe(player.testID);
      expect(flatStyle(videoStickerWebViews().at(-1)!)).toMatchObject({ opacity: 1 });
      await view.unmount();
    }));

  it('keeps the original video path when a sticker has no preview', async () => {
    await renderMediaRow('reply', <NodeSeekVideoStickerHarness preview={false} />, { visibleRowKeys: [] });
    await waitFor(() => expect(videoStickerWebViews()).toHaveLength(1));
    expect(imageWasRendered(videoStickerFallbackUrl)).toBe(false);
  });

  it('settles video-sticker readiness and iframe load before admitting the next resource', async () => {
    await renderBeforeTrailingSticker(
      <>
        <NodeSeekVideoStickerHarness />
        <NodeSeekIframeHarness />
      </>
    );

    await waitFor(() => expect(latestImageProps(videoStickerFallbackUrl)).toBeTruthy());
    expect(mockWebView).not.toHaveBeenCalled();
    await displayImage(videoStickerFallbackUrl);
    await waitFor(() => expect(videoStickerWebViews()).toHaveLength(1));

    await act(() => videoStickerWebViews()[0]!.onMessage?.({ nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } }));
    await waitFor(() => expect(webViewUriIncluded('aid=1')).toBe(true));
    expect(imageWasRendered(trailingStickerUrl)).toBe(false);

    await act(() => iframeWebViews('aid=1')[0]!.onLoad?.());
    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
  });

  it('keeps a progressing video-sticker bootstrap alive beyond sixty seconds', async () =>
    withFakeMediaTimers(async () => {
      const diagnostics = mediaDiagnostics('nodeseek', 'topic-video-sticker-buffering', 2);
      const screen = await renderMediaRow('special-media-row', <NodeSeekVideoStickerHarness />, diagnostics);
      await waitFor(() => expect(latestImageProps(videoStickerFallbackUrl)).toBeTruthy());
      await displayImage(videoStickerFallbackUrl);
      await waitFor(() => expect(videoStickerWebViews().at(-1)).toBeTruthy());
      const latestSticker = () => videoStickerWebViews().at(-1)!;

      for (let index = 0; index < 4; index += 1) {
        await advanceMediaTimers(20_000);
        await act(() =>
          latestSticker().onMessage?.({ nativeEvent: { data: `${VIDEO_STICKER_PROGRESS_MESSAGE}:${index + 1}` } })
        );
      }

      await screen.unmount();
      expectDiagnosticFinish(diagnostics.onDiagnosticFinish, { retryCount: 0, timeoutCount: 0, timerHighWater: 1 });
    }, 10_000));

  it('remounts a failed video sticker once before releasing its slot', async () => {
    await renderBeforeTrailingSticker(<NodeSeekVideoStickerHarness />);
    await waitFor(() => expect(latestImageProps(videoStickerFallbackUrl)).toBeTruthy());
    await displayImage(videoStickerFallbackUrl);
    await waitFor(() => expect(videoStickerWebViews()).toHaveLength(1));
    const firstVideoSticker = videoStickerWebViews()[0]!;
    expect(imageWasRendered(trailingStickerUrl)).toBe(false);

    await act(() => firstVideoSticker.onError?.({ nativeEvent: {} }));
    await waitFor(() => expect(videoStickerWebViews()).toHaveLength(2));
    const retriedVideoSticker = videoStickerWebViews().at(-1)!;
    await act(() => firstVideoSticker.onMessage?.({ nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } }));
    expect(imageWasRendered(trailingStickerUrl)).toBe(false);

    await act(() => retriedVideoSticker.onMessage?.({ nativeEvent: { data: VIDEO_STICKER_ERROR_MESSAGE } }));
    await waitFor(() => expect(latestImageProps(trailingStickerUrl)).toBeTruthy());
  });

  it('detaches a displayed Bilibili browser off route and lets the reader retry a failed embed', async () =>
    withMockWebView(async () => {
      const tree = (active: boolean) => (
        <MediaViewportRow rowKey="embed" active={active}>
          <NodeSeekIframeHarness />
        </MediaViewportRow>
      );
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
    }));

  it('settles an iframe error before admitting a second iframe', async () => {
    await renderMediaRow(
      'special-media-row',
      <>
        <MediaLeaseBlockers count={3} />
        <NodeSeekIframeHarness src={firstBilibiliIframeUrl} />
        <NodeSeekIframeHarness src={secondBilibiliIframeUrl} />
      </>
    );

    await waitFor(() => expect(webViewUriIncluded('aid=1')).toBe(true));
    expect(webViewUriIncluded('aid=2')).toBe(false);

    await act(() => iframeWebViews('aid=1')[0]!.onError?.({ nativeEvent: {} }));
    await waitFor(() => expect(iframeWebViews('aid=1')).toHaveLength(2));
    await act(() => iframeWebViews('aid=1').at(-1)!.onError?.({ nativeEvent: {} }));
    await waitFor(() => expect(webViewUriIncluded('aid=2')).toBe(true));
  });

  it('removes the embed retry action after the automatic and user attempts fail (TOPIC-02)', async () =>
    withMockWebView(async () => {
      const screen = await renderMediaRow('embed', <NodeSeekIframeHarness />);
      const embed = () => screen.getByTestId(/^topic-video-embed-(?!frame)/);
      await fireEvent(embed(), 'error');
      await fireEvent(embed(), 'error');
      await fireEvent.press(screen.getByRole('button', { name: '视频加载失败，点按重试' }));
      await fireEvent(embed(), 'error');
      expect(screen.getByText('视频加载失败')).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByLabelText('视频加载失败，点按重试')).toBeNull();
      expect(screen.queryByTestId(/^topic-video-embed-(?!frame)/)).toBeNull();
    }));

  it('retains the exact native generation and creates a player only after video admission', async () => {
    const videoUrl = 'https://cdn.example.com/admitted-video.mp4';
    const tree = (blocked: boolean) => (
      <MediaViewportRow rowKey="video-row">
        <MediaLeaseBlockers count={blocked ? 4 : 3} />
        <NodeSeekVideo src={videoUrl} />
      </MediaViewportRow>
    );
    const screen = await render(tree(true));

    expectNoCalls({ mockRetainReadNetworkGeneration, mockCreateVideoPlayer, mockReplaceMediaSource });

    await screen.rerender(tree(false));
    const generation = currentReadNetworkRuntimeGeneration();
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledWith(generation));
    await preparedPlayer();
    expectLastMediaSource({ headers: { 'X-WZ-Read-Network-Generation': String(generation) }, uri: videoUrl });
  });

  it('releases a retained generation exactly once when video source preparation fails', async () => {
    mockGetDefaultUserAgent.mockRejectedValueOnce(new Error('user agent unavailable'));
    const screen = await renderMediaRow(
      'video',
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
    const admission = createTestAdmission({ attemptId: 'video-progress:1', progress });
    mockVideoStatus = 'loading';
    const tree = () => (
      <ForumContentVideo
        admission={admission}
        mediaContext={nodeSeekVideoMediaContext}
        src="https://cdn.example.com/progress-video.mp4"
        theme={theme}
      />
    );
    const screen = await render(tree(), { wrapper: MediaViewportRow });
    await waitForSources();

    expect(replacedPlayer()).toMatchObject({ timeUpdateEventInterval: 1 });
    expect(progress).not.toHaveBeenCalled();

    const player = replacedPlayer(-1);
    const currentTime = jest.spyOn(player, 'currentTime', 'get');
    const buffered = jest.spyOn(player, 'bufferedPosition', 'get');
    mockVideoView.mockClear();
    await emitTimeUpdate(player, 0, 1);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenLastCalledWith(1);

    await emitTimeUpdate(player, 0, 1);
    await emitTimeUpdate(player, 0, 0.5);
    expect(progress).toHaveBeenCalledTimes(1);

    await emitTimeUpdate(player, 0, 2);
    expect(progress).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenLastCalledWith(2);
    expect(mockVideoView).not.toHaveBeenCalled();
    await screen.rerender(tree());
    expectNoCalls({ currentTime, buffered });
  });

  it('keeps a continuously buffering native video alive beyond sixty seconds', async () =>
    withFakeMediaTimers(async () => {
      const { screen, onDiagnosticFinish } = await loadingVideo(
        'https://cdn.example.com/long-buffering-video.mp4',
        'topic-video-buffering'
      );

      for (const bufferedPosition of [1, 2, 3, 4]) {
        await advanceMediaTimers(20_000);
        await emitTimeUpdate(replacedPlayer(-1), 0, bufferedPosition);
      }

      await screen.unmount();
      expectDiagnosticFinish(onDiagnosticFinish, { retryCount: 0, timeoutCount: 0, timerHighWater: 1 });
    }, 10_000));

  it.each(['readyToPlay', 'error'] as const)(
    'settles %s before admitting the next body video',
    async (settledStatus) => {
      const recordedEvents = captureDiagnosticEvents();
      const firstVideoUrl = `https://cdn.example.com/${settledStatus}-first.mp4`;
      const secondVideoUrl = `https://cdn.example.com/${settledStatus}-second.mp4`;
      const tree = () => (
        <MediaViewportRow rowKey="video-row">
          <MediaLeaseBlockers count={3} />
          <NodeSeekVideo key="first-video" src={firstVideoUrl} />
          <NodeSeekVideo key="second-video" src={secondVideoUrl} />
        </MediaViewportRow>
      );
      const screen = await render(tree());

      await waitFor(() => expect(videoSourceWasSet(firstVideoUrl)).toBe(true));
      expect(videoSourceWasSet(secondVideoUrl)).toBe(false);

      mockVideoStatus = settledStatus;
      await screen.rerender(tree());
      await waitFor(() => expect(videoSourceWasSet(secondVideoUrl)).toBe(true));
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
      <MediaViewportRow rowKey="video-row">
        <MediaLeaseBlockers count={3} />
        {showFirst ? <NodeSeekVideo key="first-video" src={firstVideoUrl} /> : null}
        <NodeSeekVideo key="second-video" src={secondVideoUrl} />
      </MediaViewportRow>
    );
    const screen = await render(tree(true));
    const generation = currentReadNetworkRuntimeGeneration();

    await waitFor(() => expect(videoSourceWasSet(firstVideoUrl)).toBe(true));
    expect(videoSourceWasSet(secondVideoUrl)).toBe(false);

    await screen.rerender(tree(false));
    await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(generation));
    await waitFor(() => expect(videoSourceWasSet(secondVideoUrl)).toBe(true));
  });

  it('gives an unknown host the owning forum profile in the native image view', async () => {
    await renderImageHarness();

    expect(latestImageProps(imageUrl)).toMatchObject({
      cachePolicy: 'disk',
      priority: 'normal',
      source: {
        headers: {
          Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
          'Accept-Language': expect.any(String),
          Referer: 'https://www.yaohuo.me/',
          'X-WZ-Forum-Media-Source': 'yaohuo'
        },
        uri: imageUrl
      }
    });
  });

  it('restarts a same-source loading body image without changing visual identity', async () => {
    const view = await renderImageInRow(
      'body-image-row',
      { topicSource: 'nodeseek' },
      { diagnosticSession: nodeSeekMediaSession('topic-body-runtime-remount') }
    );
    const firstImage = latestImageProps(imageUrl);
    await rotateNodeSeekRuntime();

    const retriedImage = expectImageRetry(imageUrl, firstImage);
    await loadAndDisplayImage(firstImage, { height: 600, width: 400 });
    expect(progressBarCount(view)).toBe(1);
    await loadAndDisplayImage(retriedImage, { height: 600, width: 400 });
    expect(progressBarCount(view)).toBe(0);
  });

  it.each(['body', 'original'])(
    'resets the loading %s-image deadline before a runtime rotation remount',
    async (layer) =>
      withFakeMediaTimers(async () => {
        const displayUrl = 'https://cdn.example.com/runtime-deadline-display.png';
        const originalUrl = 'https://cdn.example.com/runtime-deadline-original.png';
        const attributes =
          layer === 'original' ? { alt: '运行时轮换原图', 'data-original': originalUrl, src: displayUrl } : undefined;
        const diagnostics = mediaDiagnostics('nodeseek', `topic-${layer}-runtime-deadline`, attributes ? 2 : 1);
        const screen = await renderImageInRow(
          `${layer}-image-row`,
          { attributes, topicSource: 'nodeseek' },
          diagnostics
        );
        if (attributes) await loadAndDisplayImage(latestImageProps(displayUrl));
        const url = attributes ? originalUrl : imageUrl;
        const firstImage = latestImageProps(url);
        await advanceMediaTimers(29_900);
        await rotateNodeSeekRuntime();

        expectImageRetry(url, firstImage);
        await advanceMediaTimers(200);
        await screen.unmount();
        expectDiagnosticFinish(diagnostics.onDiagnosticFinish, { retryCount: 0, timeoutCount: 0 });
      }, 10_000)
  );

  it('keeps an already displayed body image mounted across runtime rotation', async () => {
    const view = await renderImageInRow(
      'body-image-row',
      { topicSource: 'nodeseek' },
      { diagnosticSession: nodeSeekMediaSession('topic-body-runtime-displayed') }
    );
    const displayedImage = latestImageProps(imageUrl);
    await loadAndDisplayImage(displayedImage);
    const node = view.getByTestId('expo-image');
    await rotateNodeSeekRuntime();

    expectImagePreserved(view, node, displayedImage);
    expect(progressBarCount(view)).toBe(0);
  });

  it('ignores an original-image display callback after its renderer unmounts', async () => {
    const displayUrl = 'https://img.example.com/unmounted-display.png';
    const originalUrl = 'https://img.example.com/unmounted-original.png';
    const view = await renderImageHarness({ attributes: { src: displayUrl, 'data-original': originalUrl } });
    await loadAndDisplayImage(latestImageProps(displayUrl));
    const pending = latestImageProps(originalUrl);
    const source = pending.source!;
    const revision = lastOriginalImageDisplay(originalImageDisplayIdentity(source));
    await view.unmount();
    await displayImage(pending);
    expect(lastOriginalImageDisplay(originalImageDisplayIdentity(source))).toBe(revision);
  });

  it('retries only the still-loading original upgrade layer', async () => {
    const displayUrl = 'https://cdn.example.com/runtime-display.png';
    const originalUrl = 'https://cdn.example.com/runtime-original.png';
    const view = await renderImageInRow(
      'original-image-row',
      { attributes: { alt: '运行时轮换图片', 'data-original': originalUrl, src: displayUrl }, topicSource: 'nodeseek' },
      { diagnosticSession: nodeSeekMediaSession('topic-original-runtime-remount', 2) }
    );
    const displayImage = latestImageProps(displayUrl);
    await loadAndDisplayImage(displayImage);
    const displayNode = view.getByTestId('expo-image');
    const firstOriginal = latestImageProps(originalUrl);
    await rotateNodeSeekRuntime();

    const retriedOriginal = expectImageRetry(originalUrl, firstOriginal);
    const originalNode = view.getByTestId('topic-image-original');
    expectImagePreserved(view, displayNode, displayImage);
    await failImage(firstOriginal, 'stale old generation');
    expectImagePreserved(view, originalNode, retriedOriginal, 'topic-image-original');
  });

  it('does not let runtime rotation bypass an exhausted original-image retry budget', async () => {
    const displayUrl = 'https://cdn.example.com/failed-runtime-display.png';
    const originalUrl = 'https://cdn.example.com/failed-runtime-original.png';
    const view = await renderImageInRow(
      'failed-original-row',
      { attributes: { alt: '失败原图', 'data-original': originalUrl, src: displayUrl }, topicSource: 'nodeseek' },
      { diagnosticSession: nodeSeekMediaSession('topic-original-runtime-exhausted', 2) }
    );
    await loadAndDisplayImage(latestImageProps(displayUrl));
    const firstOriginal = latestImageProps(originalUrl);
    await failImage(firstOriginal, 'first original failure');
    const retriedOriginal = expectImageRetry(originalUrl, firstOriginal);
    await failImage(retriedOriginal, 'second original failure');
    expect(view.queryByTestId('topic-image-original')).toBeNull();
    const originalRenders = () => mockExpoImageProps.mock.calls.filter(([image]) => image.source?.uri === originalUrl);
    const originalRenderCount = originalRenders().length;
    await rotateNodeSeekRuntime();

    expect(originalRenders()).toHaveLength(originalRenderCount);
    expect(view.queryByTestId('topic-image-original')).toBeNull();
  });

  it('remounts bounded media on runtime rotation', async () => {
    const inlineUrl = 'https://img.example.com/runtime-inline.png';
    const view = await renderMediaRow(
      'special-media-row',
      <>
        <TopicImageHarness attributes={emojiAttributes(inlineUrl, 'inline')} topicSource="nodeseek" />
        <NodeSeekImageStickerHarness src={trailingStickerUrl} />
        <NodeSeekLinkCardHarness />
        <NodeSeekIframeHarness />
      </>,
      { diagnosticSession: nodeSeekMediaSession('topic-special-media-runtime', 5) }
    );
    const runningUrls = [trailingStickerUrl, linkCardIconUrl, linkCardThumbnailUrl];
    await waitFor(() => runningUrls.forEach((url) => expect(latestImageProps(url)).toBeTruthy()));
    const firstImages = runningUrls.map((url) => latestImageProps(url));
    const firstInlineImage = view.getByTestId('topic-inline-image');
    const firstInlineUri = firstInlineImage.props.source.uri;
    expect(webViewUriIncluded('aid=1')).toBe(false);
    await rotateNodeSeekRuntime();

    await waitFor(() => expect(view.getByTestId('topic-inline-image')).not.toBe(firstInlineImage));
    expect(view.getByTestId('topic-inline-image').props.source.uri).toBe(firstInlineUri);
    runningUrls.forEach((url, index) => expectImageRetry(url, firstImages[index]!));
    expect(webViewUriIncluded('aid=1')).toBe(false);
  });

  it('remounts an admitted iframe through the coordinator runtime attempt', async () => {
    await renderMediaRow('iframe-row', <NodeSeekIframeHarness />, {
      diagnosticSession: nodeSeekMediaSession('topic-iframe-runtime')
    });
    await waitFor(() => expect(iframeWebViews('aid=1')).toHaveLength(1));
    const firstAttemptId = iframeWebViews('aid=1')[0]?.testID;
    await rotateNodeSeekRuntime();

    await waitFor(() => expect(iframeWebViews('aid=1')).toHaveLength(2));
    expect(iframeWebViews('aid=1').at(-1)?.testID).not.toBe(firstAttemptId);
  });

  it('remounts only an unhealthy same-source video player', async () => {
    const videoUrl = 'https://cdn.example.com/runtime-video.mp4';
    const tree = () => (
      <MediaViewportRow rowKey="video-row" diagnosticSession={nodeSeekMediaSession('topic-video-runtime')}>
        <CoordinatedVideoHarness src={videoUrl} />
      </MediaViewportRow>
    );
    const before = currentReadNetworkRuntimeGeneration();
    const loadingVideo = await render(tree());
    await waitForSources();
    const loadingPlayerCount = mockReplaceMediaSource.mock.calls.length;

    await act(() => publishReadNetworkRuntimeRotation(before + 1, 'nodeseek'));
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(loadingPlayerCount + 1));
    await loadingVideo.unmount();
    mockRetainReadNetworkGeneration.mockClear();
    mockReleaseReadNetworkGeneration.mockClear();

    mockVideoStatus = 'readyToPlay';
    const healthyPlayerCountBeforeRender = mockReplaceMediaSource.mock.calls.length;
    const healthyVideo = await render(tree());
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCountBeforeRender + 1));
    const healthyPlayerCount = mockReplaceMediaSource.mock.calls.length;
    const current = currentReadNetworkRuntimeGeneration();
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenLastCalledWith(current));

    await act(() => publishReadNetworkRuntimeRotation(current + 1, 'nodeseek'));

    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCount);
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalledWith(current);

    await act(() => publishReadNetworkRuntimeRotation(current + 2, 'linuxdo'));

    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCount);
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalledWith(current);

    mockVideoStatus = 'error';
    await healthyVideo.rerender(tree());
    await waitFor(() => expect(healthyVideo.getByLabelText('视频加载失败，点按重试')).toBeTruthy());
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(healthyPlayerCount);
    await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(current));
    await healthyVideo.unmount();
  });

  it('resets the loading video deadline before a runtime rotation remount', async () =>
    withFakeMediaTimers(async () => {
      const { screen, onDiagnosticFinish } = await loadingVideo(
        'https://cdn.example.com/runtime-deadline-video.mp4',
        'topic-video-runtime-deadline'
      );
      const firstPlayerCount = mockReplaceMediaSource.mock.calls.length;
      await advanceMediaTimers(29_900);
      await rotateNodeSeekRuntime();

      await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalledTimes(firstPlayerCount + 1));
      await advanceMediaTimers(200);
      await screen.unmount();
      expectDiagnosticFinish(onDiagnosticFinish, { retryCount: 0, timeoutCount: 0 });
    }, 10_000));

  it.each([
    { kind: 'audio', path: 'channel.m3u8?radio=1' },
    { kind: 'audio', path: 'channel?radio=2', mime: 'application/vnd.apple.mpegurl; charset=utf-8', nested: true },
    { kind: 'video', path: 'live.mpd?stream=1' },
    { kind: 'video', path: 'channel?video=1', mime: 'application/x-mpegurl' }
  ])('keeps segment caching when Media3 opens $kind $path', async ({ kind, path, mime, nested }) => {
    const url = `https://www.nodeseek.com/${path}`;
    const mediaSource = `src="${url}"${mime ? ` type="${mime}"` : ''}`;
    const raw = nested ? `<${kind}><source ${mediaSource}></${kind}>` : `<${kind} ${mediaSource}></${kind}>`;
    const rendererKey = kind === 'video' ? FORUM_VIDEO_TAG : FORUM_AUDIO_TAG;
    const content = sanitizeContentHtml(raw, 'https://www.nodeseek.com/post-123-1');
    const node = parseForumContentHtml(content).querySelector(rendererKey)!;
    const screen = await render(playerRow(rendererKey, node.attributes));
    try {
      await waitForSources();
      expectLastMediaSource({
        uri: url,
        contentType: mime ? 'hls' : 'auto',
        useCaching: true,
        headers: {
          'X-WZ-Forum-Media-Kind': 'video',
          ...(mime ? { Accept: expect.stringContaining(mime.split(';')[0].toLowerCase()) } : {})
        }
      });
    } finally {
      await screen.unmount();
    }
  });

  const playerKinds = [
    { kind: 'audio', rendererKey: FORUM_AUDIO_TAG, extension: 'mp3', retryLabel: '音频加载失败，点按重试' },
    { kind: 'video', rendererKey: FORUM_VIDEO_TAG, extension: 'mp4', retryLabel: '视频加载失败，点按重试' }
  ];
  it.each(playerKinds.flatMap((kind) => ['unmount', 'epoch'].map((action) => ({ ...kind, action }))))(
    'isolates a pending $kind identity after $action',
    async ({ extension, rendererKey, action }) => {
      const { promise: userAgent, resolve: resolveUserAgent } = Promise.withResolvers<string>();
      mockGetDefaultUserAgent.mockImplementation(() => userAgent);
      const mediaUrl = `https://cdn.example.com/cancel-identity.${extension}`;
      const tree = (epoch: number) => playerRow(rendererKey, { src: mediaUrl }, `nodeseek:${epoch}`);
      const screen = await render(tree(4));
      try {
        await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1));
        expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
        if (action === 'unmount') await screen.unmount();
        else await screen.rerender(tree(5));
        await act(() => resolveUserAgent?.('resolved-browser-identity'));
        if (action === 'unmount') {
          expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
          await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1));
        } else {
          await preparedPlayer();
          expectLastMediaSource({
            uri: mediaUrl,
            useCaching: true,
            headers: { 'User-Agent': 'resolved-browser-identity', 'X-WZ-Forum-Media-Identity': 'player-v2:nodeseek:5' }
          });
        }
      } finally {
        if (action !== 'unmount') await screen.unmount();
        await act(() => resolveUserAgent?.('resolved-browser-identity'));
      }
    }
  );

  it.each(playerKinds)(
    'removes the $kind retry action after the final failed attempt (TOPIC-02)',
    async ({ extension, rendererKey, retryLabel }) => {
      const error = new Error('native provider unavailable');
      mockGetDefaultUserAgent.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      const screen = await render(playerRow(rendererKey, { src: `https://cdn.example.com/exhausted.${extension}` }));
      await fireEvent.press(await screen.findByRole('button', { name: retryLabel }));
      await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2));
      expect(await screen.findByText(retryLabel.split('，')[0])).toBeTruthy();
      expect(screen.queryByLabelText(retryLabel)).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
    }
  );

  it.each(playerKinds)(
    'settles a rejected $kind browser identity and prepares it again on explicit retry',
    async ({ extension, rendererKey, retryLabel }) => {
      mockGetDefaultUserAgent.mockRejectedValueOnce(new Error('native provider unavailable'));
      const mediaUrl = `https://cdn.example.com/retry-identity.${extension}`;
      const screen = await render(playerRow(rendererKey, { src: mediaUrl }));
      await waitFor(() => expect(screen.getByLabelText(retryLabel)).toBeTruthy());
      expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
      expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1);
      await fireEvent.press(screen.getByLabelText(retryLabel));
      await waitForSources();
      expectLastMediaSource({ uri: mediaUrl, headers: { 'User-Agent': 'native-provider-user-agent' } });
      expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2);
    }
  );

  it('rejects an audio browser identity arriving after the preparation deadline and allows explicit retry', async () =>
    withFakeMediaTimers(async () => {
      const { promise: userAgent, resolve: resolveUserAgent } = Promise.withResolvers<string>();
      mockGetDefaultUserAgent.mockImplementationOnce(() => userAgent);
      try {
        const screen = await render(audioRow('https://cdn.example.com/late-identity.mp3'));
        await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(1));
        await advanceMediaTimers(30_001);
        expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy();
        await act(() => resolveUserAgent?.('late-browser-identity'));
        expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
        await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
        await waitForSources();
        await screen.unmount();
      } finally {
        await act(() => resolveUserAgent?.('late-browser-identity'));
      }
    }));

  it('retries a loading unmanaged video when its source rotated before another source in one render', async () => {
    const generation = currentReadNetworkRuntimeGeneration();
    mockVideoStatus = 'loading';
    const video = await render(<TopicVideo id="coalesced-video" src="https://cdn.example.com/coalesced-video.mp4" />, {
      wrapper: MediaViewportRow
    });
    await waitForSources();
    await act(() => {
      publishReadNetworkRuntimeRotation(generation + 1, 'nodeseek');
      publishReadNetworkRuntimeRotation(generation + 2, 'linuxdo');
    });
    await waitForSources(2);
    expect(mockRetainReadNetworkGeneration).toHaveBeenLastCalledWith(generation + 2);
    await video.unmount();
  });

  it('creates no video player until its native generation lease is acquired', async () => {
    const leasedGeneration = currentReadNetworkRuntimeGeneration();
    const { promise, resolve: resolveRetain } = Promise.withResolvers<{ generation: number; retained: boolean }>();
    mockRetainReadNetworkGeneration.mockImplementationOnce(() => promise);

    const video = await render(<TopicVideo id="lease-gate" src="https://cdn.example.com/lease-gated-video.mp4" />, {
      wrapper: MediaViewportRow
    });

    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(1));
    expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });

    await act(() => publishReadNetworkRuntimeRotation(leasedGeneration + 1, 'linuxdo'));
    await act(() => resolveRetain({ generation: leasedGeneration, retained: true }));
    await preparedPlayer();
    expectLastMediaSource({ headers: { 'X-WZ-Read-Network-Generation': String(leasedGeneration) } });
    await video.unmount();
  });

  it.each(['managed', 'standalone'])(
    'reacquires the current native generation for %s video while JS is stale',
    async (kind) => {
      const staleGeneration = currentReadNetworkRuntimeGeneration();
      const nativeCurrentGeneration = staleGeneration + 1;
      mockRetainReadNetworkGeneration.mockResolvedValueOnce({ generation: nativeCurrentGeneration, retained: false });
      const video =
        kind === 'managed'
          ? await renderManagedVideo('managed-native-publish-window')
          : await render(
              <TopicVideo
                source="yaohuo"
                id="native-publish-window"
                src="https://cdn.example.com/native-publish-window.mp4"
              />,
              { wrapper: MediaViewportRow }
            );
      await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenNthCalledWith(1, staleGeneration));
      await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenNthCalledWith(2, nativeCurrentGeneration));
      await preparedPlayer();
      expectLastMediaSource({ headers: { 'X-WZ-Read-Network-Generation': String(nativeCurrentGeneration) } });
      expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(2);
      await video.unmount();
    }
  );

  it('settles a managed video lease rejected at the same native generation without looping', async () => {
    const generation = currentReadNetworkRuntimeGeneration();
    mockRetainReadNetworkGeneration
      .mockResolvedValueOnce({ generation, retained: false })
      .mockResolvedValueOnce({ generation, retained: false });

    const video = await renderManagedVideo('managed-native-lease-failure');

    await waitFor(() => expect(video.getByLabelText('视频加载失败，点按重试')).toBeTruthy());
    expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(1);
    expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
    await fireEvent.press(video.getByLabelText('视频加载失败，点按重试'));
    await waitFor(() => expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(2));
    expectNoCalls({ mockCreateVideoPlayer, mockReplaceMediaSource });
    await video.unmount();
  });

  it('requests the smallest responsive candidate that fits the body pixels', async () => {
    const selectedUrl = 'https://img.example.com/body-640.png';
    await renderImageHarness({
      attributes: {
        alt: '响应式图片',
        src: 'https://img.example.com/fallback-original.png',
        srcset: `https://img.example.com/body-320.png 320w, ${selectedUrl} 640w, https://img.example.com/original-2000.png 2000w`
      }
    });

    expect(latestImageProps(selectedUrl).source).toMatchObject({ uri: selectedUrl });
    expect(imageWasRendered('https://img.example.com/original-2000.png')).toBe(false);
  });

  it('hands the original slot to the next image as soon as a restored upgrade exhausts its retry', async () => {
    const first = 'https://img.example.com/restored-preview.png';
    const firstFull = 'https://img.example.com/restored-original.png';
    const next = 'https://img.example.com/queued-preview.png';
    const nextFull = 'https://img.example.com/queued-original.png';
    const diagnostics = mediaDiagnostics('yaohuo', 'topic-original-slot', 4);
    const firstImage = <TopicImageHarness attributes={{ src: first, 'data-original': firstFull }} />;
    const nextImage = <TopicImageHarness attributes={{ src: next, 'data-original': nextFull }} />;
    const tree = (enabled: boolean) => (
      <MediaViewportRow rowKey="original-slot" {...diagnostics}>
        <OriginalImageUpgradeBoundary enabled={enabled}>{firstImage}</OriginalImageUpgradeBoundary>
        {nextImage}
      </MediaViewportRow>
    );
    const view = await render(tree(true));
    await loadAndDisplayImage(latestImageProps(first));
    await displayImage(firstFull);
    await view.rerender(tree(false));
    expect(view.getAllByTestId('expo-image')).toHaveLength(2);
    expect(view.queryByTestId('topic-image-original')).toBeNull();
    await view.rerender(tree(true));
    expect(view.getByTestId('topic-image-original')).toBeTruthy();
    await loadAndDisplayImage(latestImageProps(next));
    expect(imageWasRendered(nextFull)).toBe(false);

    await failImage(firstFull, 'restore failed');
    await failImage(firstFull, 'restore retry failed');
    expect(imageWasRendered(nextFull)).toBe(true);
    expect(view.getAllByTestId('expo-image')).toHaveLength(2);
    await displayImage(nextFull);
    await view.unmount();
    expectDiagnosticFinish(diagnostics.onDiagnosticFinish, { errorCount: 2, retryCount: 1, timeoutCount: 0 });
  });

  it.each(['block', 'mixed', 'emoji'])(
    'shows a static image failure after the reader uses the available %s manual retry',
    async (kind) =>
      withFakeMediaTimers(async () => {
        const src = `https://img.example.com/${kind}-retry-exhausted.png`;
        const view = await renderImageInRow('manual-retry-exhausted', {
          attributes: kind === 'emoji' ? emojiAttributes(src) : { src },
          rendererKey: kind === 'mixed' ? INLINE_FORUM_IMAGE_TAG : 'img'
        });
        await advanceMediaTimers(60_000);
        await fireEvent.press(view.getByRole('button', { name: '图片加载失败，点按重试' }));
        expect(view.getByTestId(kind === 'block' ? 'expo-image' : 'topic-inline-image')).toBeTruthy();
        await advanceMediaTimers(30_000);

        expect(view.getByLabelText('图片加载失败')).toBeTruthy();
        if (kind !== 'emoji') expect(view.getByText('图片加载失败')).toBeTruthy();
        expect(view.queryByRole('button')).toBeNull();
      })
  );

  it.each([
    ['img', 'times out'],
    [INLINE_FORUM_IMAGE_TAG, 'times out'],
    ['img', 'fails to decode'],
    [INLINE_FORUM_IMAGE_TAG, 'fails to decode']
  ])('keeps a displayed %s original visible and openable when its thumbnail later %s', async (rendererKey, outcome) =>
    withFakeMediaTimers(async () => {
      const src = `https://img.example.com/${rendererKey}-slow-preview.png`;
      const full = `https://img.example.com/${rendererKey}-fast-original.png`;
      const open = jest.fn<OpenImagePreview>();
      const view = await renderImageInRow('fast-original', {
        rendererKey,
        attributes: { alt: '测试图片', src, 'data-original': full },
        onOpenImagePreview: open
      });
      await fireEvent.press(view.getByLabelText('测试图片'));
      await displayImage(full);
      const original = view.getByTestId('topic-image-original');
      const frame = rendererKey === 'img' ? 'topic-image-frame' : 'topic-inline-image-attachment';
      const geometry = frameStyle(view, frame);
      if (outcome === 'times out') {
        await advanceMediaTimers(60_000);
      } else {
        const fail = () => {
          if (rendererKey === 'img') return act(() => latestImageProps(src).onError?.({ error: 'decode failed' }));
          const { props } = view.getByTestId('topic-inline-image');
          return act(() => props.onError({ nativeEvent: { requestGeneration: props.requestGeneration } }));
        };
        const thumbnail = rendererKey === 'img' ? 'expo-image' : 'topic-inline-image';
        const attempt = () => (rendererKey === 'img' ? latestImageProps(src).source : view.getByTestId(thumbnail));
        const first = attempt();
        await fail();
        await waitFor(() => expect(attempt()).not.toBe(first));
        await fail();
        await waitFor(() => expect(view.queryByTestId(thumbnail)).toBeNull());
      }

      expect(view.getByTestId('topic-image-original')).toBe(original);
      expect(frameStyle(view, frame)).toEqual(geometry);
      await fireEvent.press(view.getByLabelText('测试图片'));
      expect(open.mock.calls[1]?.[4]).toBe(full);
    })
  );

  it.each(['first display', 'after eviction'])(
    'restores a recycled original only after a new successful preview (%s)',
    async (history) => {
      const id = history === 'first display' ? 'first' : 'evicted';
      const src = `https://img.example.com/recycled-${id}-thumbnail.png`;
      const full = `https://img.example.com/recycled-${id}-original.png`;
      const tree = (visible: boolean) => (
        <MediaViewportRow rowKey="recycled-original">
          {visible && <TopicImageHarness attributes={{ src, 'data-original': full }} />}
        </MediaViewportRow>
      );
      const view = await render(tree(true));
      await loadAndDisplayImage(latestImageProps(src));
      const identity = originalImageDisplayIdentity(latestImageProps(full).source!);
      if (history === 'after eviction') await act(() => markOriginalImageDisplayed(identity));
      await failImage(full, 'decode failed');
      await failImage(full, 'retry failed');
      await view.rerender(tree(false));
      await view.rerender(tree(true));
      await loadAndDisplayImage(latestImageProps(src));
      expect(view.queryByTestId('topic-image-original')).toBeNull();

      await view.rerender(tree(false));
      if (history === 'after eviction') {
        for (let index = 0; index < 512; index++) markOriginalImageDisplayed(`other-preview-${index}`);
        expect(lastOriginalImageDisplay(identity)).toBeUndefined();
        await view.rerender(tree(true));
        await loadAndDisplayImage(latestImageProps(src));
        expect(view.queryByTestId('topic-image-original')).toBeNull();
        await view.rerender(tree(false));
      }
      await act(() => markOriginalImageDisplayed(identity));
      const revision = lastOriginalImageDisplay(identity);
      await view.rerender(tree(true));
      await loadAndDisplayImage(latestImageProps(src));
      expect(view.getByTestId('topic-image-original')).toBeTruthy();
      await displayImage(full);
      expect(lastOriginalImageDisplay(identity)).toBeDefined();
      expect(lastOriginalImageDisplay(identity)).not.toBe(revision);
    }
  );

  it('shares one automatic original retry across a successful upgrade and its later restoration', async () => {
    const src = 'https://img.example.com/retry-budget-thumbnail.png';
    const full = 'https://img.example.com/retry-budget-original.png';
    const diagnostics = mediaDiagnostics('yaohuo', 'topic-original-budget', 2);
    const image = <TopicImageHarness attributes={{ src, 'data-original': full }} />;
    const tree = (enabled: boolean) => (
      <MediaViewportRow rowKey="original-budget" {...diagnostics}>
        <OriginalImageUpgradeBoundary enabled={enabled}>{image}</OriginalImageUpgradeBoundary>
      </MediaViewportRow>
    );
    const view = await render(tree(true));
    await loadAndDisplayImage(latestImageProps(src));
    const first = latestImageProps(full);
    await failImage(first, 'first attempt failed');
    const retry = expectImageRetry(full, first);
    await displayImage(retry);
    await view.rerender(tree(false));
    await view.rerender(tree(true));
    expect(view.getByTestId('topic-image-original')).toBeTruthy();
    await failImage(full, 'restore failed');

    expect(view.getByTestId('expo-image')).toBeTruthy();
    expect(view.queryByTestId('topic-image-original')).toBeNull();
    await view.unmount();
    expectDiagnosticFinish(diagnostics.onDiagnosticFinish, { errorCount: 2, retryCount: 1, timeoutCount: 0 });
  });

  it('accepts only the current original layer after a gate closes and reopens for the same image', async () => {
    const src = 'https://img.example.com/gate-thumbnail.png';
    const full = 'https://img.example.com/gate-original.png';
    const image = <TopicImageHarness attributes={{ src, 'data-original': full }} />;
    const tree = (enabled: boolean) => (
      <MediaViewportRow rowKey="reopened-original">
        <OriginalImageUpgradeBoundary enabled={enabled}>{image}</OriginalImageUpgradeBoundary>
      </MediaViewportRow>
    );
    const view = await render(tree(true));
    await loadAndDisplayImage(latestImageProps(src));
    const retired = latestImageProps(full);
    const identity = originalImageDisplayIdentity(retired.source!);
    const revision = lastOriginalImageDisplay(identity);
    await view.rerender(tree(false));
    await view.rerender(tree(true));
    const current = latestImageProps(full);

    await displayImage(retired);
    expect(lastOriginalImageDisplay(identity)).toBe(revision);
    await displayImage(current);
    expect(lastOriginalImageDisplay(identity)).toBeDefined();
    expect(lastOriginalImageDisplay(identity)).not.toBe(revision);
    await fireEvent.press(view.getByLabelText('测试图片'));
    expect(latestImageProps(full).source).toBe(current.source);
  });

  it('starts the low-priority original only after the display image is shown', async () => {
    const displayUrl = 'https://img.example.com/progressive-display.png';
    const originalUrl = 'https://img.example.com/progressive-original.png';
    mockSourceHeaders = { Referer: 'https://img.example.com/topic' };
    const screen = await renderImageHarness({
      attributes: { alt: '渐进图片', 'data-original': originalUrl, src: displayUrl }
    });
    const displayProps = latestImageProps(displayUrl);

    expect(imageWasRendered(originalUrl)).toBe(false);
    await act(() => displayProps.onLoad?.(pngLoadEvent(displayUrl, 'none', { height: 600, width: 400 })));
    expect(imageWasRendered(originalUrl)).toBe(false);

    await displayImage(displayProps);
    const originalProps = latestImageProps(originalUrl);
    expect(originalProps).toMatchObject({
      priority: 'low',
      source: { headers: { Referer: 'https://www.yaohuo.me/' }, uri: originalUrl },
      testID: 'topic-image-original'
    });
    expect(flatStyle(originalProps).opacity).toBe(0);
    expect(originalProps.placeholder).toBeUndefined();
    expect(screen.getByTestId('expo-image')).toBeTruthy();
    expect(progressBarCount(screen)).toBe(0);
    const dimensionsBeforeUpgrade = frameStyle(screen);

    await displayImage(originalProps);

    expect(frameStyle(screen)).toMatchObject(dimensionsBeforeUpgrade);
    expect(screen.getByTestId('expo-image')).toBeTruthy();
    expect(screen.getByTestId('topic-image-original')).toBeTruthy();
    expect(latestImageProps(originalUrl).recyclingKey).toBe(originalProps.recyclingKey);
    expect(latestImageProps(originalUrl).source).toBe(originalProps.source);
  });

  it.each(['load first', 'display first'])(
    'replaces a cropped thumbnail with the entire tall original (%s)',
    async (order) => {
      const name = order === 'load first' ? 'tall' : 'late';
      const src = `https://images.example.com/${name}-crop.jpg`;
      const full = `https://images.example.com/${name}-original.jpg`;
      const screen = await renderImageInRow(name, {
        topicSource: 'linuxdo',
        attributes: { src, 'data-forum-original-src': full, width: '690', height: '500' }
      });
      await loadAndDisplayImage(latestImageProps(src), { width: 690, height: 500 });
      expect(frameStyle(screen)).toMatchObject({ width: 320, height: 232 });
      const original = latestImageProps(full);
      const load = () => act(() => original.onLoad?.(pngLoadEvent(full, 'disk', { width: 1080, height: 5670 })));
      if (order === 'load first') {
        await load();
        expect(frameStyle(screen)).toMatchObject({ width: 320, height: 232 });
        expect(flatStyle(latestImageProps(src)).opacity).not.toBe(0);
        await displayImage(original);
      } else {
        await displayImage(original);
        await load();
      }
      expect(frameStyle(screen)).toMatchObject({ width: 320, height: 1680 });
      expect(flatStyle(latestImageProps(src)).opacity).toBe(0);
      expect(flatStyle(latestImageProps(full)).opacity).not.toBe(0);
    }
  );

  it('preserves the original height offscreen without sharing it across images with the same thumbnail', async () => {
    const src = 'https://images.example.com/shared-crop.png';
    const first = 'https://images.example.com/tall-first.png';
    const second = 'https://images.example.com/square-second.png';
    const tree = (url: string, enabled: boolean) => (
      <TopicImageHarness attributes={{ src, 'data-original': url }} originalImageUpgradeEnabled={enabled} />
    );
    const screen = await render(tree(first, true));
    await loadAndDisplayImage(latestImageProps(src), { width: 312, height: 500 });
    const firstImage = latestImageProps(first);
    await loadAndDisplayImage(firstImage, { width: 1080, height: 3375 });
    expect(frameStyle(screen)).toMatchObject({ width: 320, height: 1000 });
    await screen.rerender(tree(first, false));
    expect(screen.queryByTestId('topic-image-original')).toBeNull();
    expect(flatStyle(latestImageProps(src)).opacity).not.toBe(0);
    expect(frameStyle(screen)).toMatchObject({ width: 320, height: 1000 });
    await screen.rerender(tree(second, true));
    expect(frameStyle(screen)).toMatchObject({ width: 312, height: 500 });
    await loadAndDisplayImage(latestImageProps(second), { width: 1080, height: 1080 });
    await loadAndDisplayImage(firstImage, { width: 400, height: 100 });
    expect(frameStyle(screen)).toMatchObject({ width: 320, height: 320 });
  });

  it.each([500, 1000])('upgrades without an unnecessary parent layout at height %i', async (height) => {
    const src = 'https://img.example.com/preview-size-' + height + '.png';
    const original = src + '.full.png';
    const onOpenImagePreview = jest.fn();
    const screen = await renderImageHarness({ attributes: { src, 'data-original': original }, onOpenImagePreview });
    await loadAndDisplayImage(latestImageProps(src), { width: 312, height: 500 });
    mockFlashListLayout.mockClear();
    await loadAndDisplayImage(latestImageProps(original), { width: 312, height });
    expect(frameStyle(screen)).toMatchObject({ width: 312, height });
    expect(mockFlashListLayout).toHaveBeenCalledTimes(height === 500 ? 0 : 1);
    await fireEvent.press(screen.getByLabelText('测试图片'));
    expect(onOpenImagePreview).toHaveBeenCalledWith(src, { width: 312, height }, undefined, undefined, original);
  });

  it('ignores cached block dimensions when reusing a URL as an ordinary emoji', async () => {
    const src = 'https://img.example.com/reused-emoji.png';
    const block = await renderImageHarness({ attributes: { src } });
    await loadAndDisplayImage(latestImageProps(src), { width: 400, height: 400 });
    await block.unmount();
    const emoji = await renderImageHarness({ attributes: { src, class: 'emoji', alt: 'emoji' } });
    expect(frameStyle(emoji, 'topic-inline-image-attachment')).toMatchObject({ width: 24, height: 20 });
  });

  it('uses the SVG document size when a restored original has a high-resolution poster', async () => {
    const src = 'https://img.example.com/tiny-preview.png';
    const original = 'https://img.example.com/tiny-original.svg';
    const source = imageSourceFromUrl(original, {
      mediaContext: { contentSource: 'yaohuo', readLane: 'authenticated', sessionIdentity: 'yaohuo:2' }
    });
    fetchSvgDocument.mockResolvedValue(
      svgResponse('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>')
    );
    mockRenderSvgPoster.mockResolvedValueOnce({
      uri: svgPosterUrl,
      documentWidth: 120,
      documentHeight: 80,
      width: 1080,
      height: 720
    });
    const artifact = await recoverCompatibleSvgArtifact(source);
    expect(artifact?.dimensions).toEqual({ width: 120, height: 80 });
    markOriginalImageDisplayed(originalImageDisplayIdentity(source));
    const screen = await renderImageHarness({
      attributes: { src, 'data-original': original },
      mediaSessionIdentity: 'yaohuo:2'
    });
    await loadAndDisplayImage(latestImageProps(svgPosterUrl), { width: 1080, height: 720 });
    expect(frameStyle(screen)).toMatchObject({ width: 120, height: 80 });
  });

  it('does not duplicate a request when display and original URLs match', async () => {
    const sharedUrl = 'https://img.example.com/already-original.png';
    const screen = await renderImageHarness({ attributes: { 'data-original': sharedUrl, src: sharedUrl } });

    await loadAndDisplayImage(latestImageProps(sharedUrl));

    expect(screen.queryByTestId('topic-image-original')).toBeNull();
  });

  it('keeps fullscreen readiness scoped by media epoch without bypassing a closed viewport gate', async () => {
    const displayUrl = 'https://img.example.com/gated-display.png';
    const originalUrl = 'https://img.example.com/gated-original.png';
    const props = { attributes: { 'data-original': originalUrl, src: displayUrl }, mediaSessionIdentity: 'yaohuo:2' };
    const screen = await renderImageHarness({ ...props, originalImageUpgradeEnabled: false });

    await act(() => markOriginalImageDisplayed(yaohuoImageIdentity(originalUrl, 1)));
    await screen.rerender(<TopicImageHarness {...props} originalImageUpgradeEnabled />);
    expect(screen.queryByTestId('topic-image-original')).toBeNull();

    await act(() => markOriginalImageDisplayed(yaohuoImageIdentity(originalUrl, 2)));
    await waitFor(() => expect(screen.getByTestId('topic-image-original')).toBeTruthy());
    expect(latestImageProps(originalUrl).source).toMatchObject({
      uri: originalUrl,
      headers: { 'X-WZ-Forum-Media-Identity': props.mediaSessionIdentity }
    });
    await screen.rerender(<TopicImageHarness {...props} originalImageUpgradeEnabled={false} />);
    await loadAndDisplayImage(latestImageProps(displayUrl));
    expect(screen.queryByTestId('topic-image-original')).toBeNull();
  });

  it('opens the tapped original when different topic images share one display thumbnail', async () => {
    const display = 'https://images.example.com/card-thumbnail.png';
    const first = 'https://images.example.com/image-first.png';
    const second = 'https://images.example.com/image-second.png';
    const content = [
      `<p><img src="${display}" data-original="${first}" alt="第一张" width="320" height="240"></p>`,
      `<p><img src="${display}" data-original="${second}" alt="第二张" width="320" height="240"></p>`
    ].join('');
    const compiled = compiledForumContent({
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
            onOpenImagePreview={(...tap) => {
              const preview = imagePreviewListFromCatalog(catalog, 'linuxdo', ...tap);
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
    const screen = await renderImageHarness({
      attributes: { alt: '渐进失败图片', 'data-original': originalUrl, src: displayUrl },
      mediaSessionIdentity: 'yaohuo:2',
      originalImageUpgradeEnabled: false,
      onOpenImagePreview
    });

    await fireEvent.press(screen.getByLabelText('测试图片'));
    expect(latestImageProps(originalUrl).priority).toBe('high');
    expect(onOpenImagePreview).toHaveBeenCalledWith(displayUrl, undefined, undefined, undefined, originalUrl);
    await loadAndDisplayImage(latestImageProps(displayUrl));
    const failed = latestImageProps(originalUrl);
    await act(() => failed.onLoad?.(pngLoadEvent(originalUrl, 'none', { width: 1080, height: 5670 })));
    await failImage(failed, 'background failed');
    await displayImage(failed);

    expect(screen.queryByTestId('topic-image-original')).toBeNull();
    expect(frameStyle(screen)).toMatchObject({ width: 320, height: 240 });
    expect(flatStyle(latestImageProps(displayUrl)).opacity).not.toBe(0);
    expect(screen.queryByText('测试图片')).toBeNull();
    expect(progressBarCount(screen)).toBe(0);

    await act(() => markOriginalImageDisplayed(yaohuoImageIdentity(originalUrl, 2)));
    await waitFor(() => expect(screen.getByTestId('topic-image-original')).toBeTruthy());
  });

  it.each(['img', INLINE_FORUM_IMAGE_TAG])(
    'keeps an exhausted %s original separate from a later successful preview',
    async (rendererKey) => {
      const src = `https://img.example.com/${rendererKey}-tap.png`;
      const url = `https://img.example.com/${rendererKey}-full.png`;
      const open = jest.fn<OpenImagePreview>();
      const screen = await renderImageHarness({
        rendererKey,
        attributes: { alt: '测试图片', 'data-original': url, src },
        mediaSessionIdentity: 'yaohuo:2',
        originalImageUpgradeEnabled: false,
        onOpenImagePreview: open
      });
      await fireEvent.press(screen.getByLabelText('测试图片'));
      expect(open.mock.calls[0]?.[4]).toBe(url);
      const failed = latestImageProps(url);
      const identity = originalImageDisplayIdentity(failed.source!);
      await failImage(failed, 'original rejected');
      expect(screen.queryByTestId('topic-image-original')).toBeNull();
      await act(() => markOriginalImageDisplayed(identity));
      await waitFor(() => expect(screen.getByTestId('topic-image-original')).toBeTruthy());
      const recovered = latestImageProps(url);
      const revision = lastOriginalImageDisplay(identity);
      await displayImage(failed);
      expect(lastOriginalImageDisplay(identity)).toBe(revision);
      await displayImage(recovered);
      const success = lastOriginalImageDisplay(identity);
      expect(success).toBeDefined();
      expect(success).not.toBe(revision);
      await displayImage(recovered);
      expect(lastOriginalImageDisplay(identity)).toBe(success);
    }
  );

  it('accepts a displayed image with zero size and updates its layout when the decoder supplies dimensions', async () => {
    const src = 'https://img.example.com/late-dimensions.png';
    const screen = await renderImageHarness({ attributes: { src } });
    const image = latestImageProps(src);
    await loadAndDisplayImage(image, { width: 0, height: 0 });
    expect(progressBarCount(screen)).toBe(0);
    await act(() => image.onLoad?.(pngLoadEvent(src, 'none', { width: 320, height: 600 })));
    expect(frameStyle(screen)).toMatchObject({ width: 320, height: 600 });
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
      const screen = await renderMediaRow(
        'video',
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
    const screen = await renderImageHarness();
    expect(progressBarCount(screen)).toBe(1);
    expect(frameStyle(screen)).toMatchObject({ height: 48, width: 320 });
    const imageProps = latestImageProps(imageUrl);
    await act(() => imageProps.onLoad?.(pngLoadEvent(imageUrl, 'none', { height: 600, width: 400 })));
    expect(frameStyle(screen)).toMatchObject({ height: 480, width: 320 });
    expect(progressBarCount(screen)).toBe(1);
    await displayImage(imageProps);
    expect(progressBarCount(screen)).toBe(0);
  });

  it('bounds a large cooked image to its table-cell content width', async () => {
    const tableImageUrl = 'https://img.example.com/table-cell.png';
    const screen = await renderImageHarness({
      attributes: { alt: '表格图片', height: '1080', src: tableImageUrl, width: '1920' },
      contentWidth: 140
    });

    expect(frameStyle(screen)).toMatchObject({ height: 79, width: 140 });
    await loadAndDisplayImage(latestImageProps(tableImageUrl), { height: 1080, width: 1920 });
    expect(frameStyle(screen)).toMatchObject({ height: 79, width: 140 });
  });

  it('keeps a displayed image mounted when only the WebView block message changes', async () => {
    const view = await renderImageHarness();
    await loadAndDisplayImage(latestImageProps(imageUrl));
    const image = view.getByTestId('topic-image-frame');
    await view.rerender(<TopicImageHarness webViewBlockMessage="代理状态切换中" />);
    expect(view.getByTestId('topic-image-frame') === image).toBe(true);
    expect(progressBarCount(view)).toBe(0);
  });

  it.each([
    { rendererKey: FORUM_AUDIO_TAG, testID: 'forum-content-audio-frame', src: 'https://cdn.example.com/stable.mp3' },
    { rendererKey: FORUM_VIDEO_TAG, testID: 'forum-content-video-frame', src: 'https://cdn.example.com/stable.mp4' }
  ])(
    'keeps $rendererKey playback mounted through WebView blocking and recovery',
    async ({ rendererKey, testID, src }) => {
      mockVideoStatus = 'readyToPlay';
      const tree = (webViewBlockMessage = '') => (
        <MediaViewportRow rowKey="stable-media">
          <NodeSeekCustomMediaHarness
            attributes={{ src }}
            rendererKey={rendererKey}
            webViewBlockMessage={webViewBlockMessage}
          />
        </MediaViewportRow>
      );
      const view = await render(tree());
      const player = await preparedPlayer();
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
    const screen = await renderImageHarness({ onOpenImagePreview: firstPreviewAction });

    await loadAndDisplayImage(latestImageProps(imageUrl));
    expect(progressBarCount(screen)).toBe(0);

    const displayedSource = latestImageProps(imageUrl).source;
    await screen.rerender(<TopicImageHarness onOpenImagePreview={latestPreviewAction} />);
    expect(latestImageProps(imageUrl).source).toBe(displayedSource);

    expect(progressBarCount(screen)).toBe(0);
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

  it('keeps the shared HTML settings on bookmark updates and routes through the latest actions', async () => {
    const makeActions = () => ({
      onOpenExternalUrl: jest.fn<HtmlOptions['onOpenExternalUrl']>(),
      onOpenImagePreview: jest.fn<HtmlOptions['onOpenImagePreview']>(),
      onOpenTopic: jest.fn<HtmlOptions['onOpenTopic']>(),
      onOpenUser: jest.fn<HtmlOptions['onOpenUser']>()
    });
    const firstActions = makeActions();
    const latestActions = makeActions();
    const initialProps = { ...htmlRenderingControllerProps('yaohuo:2'), ...firstActions };
    const controller = await renderHook((props: HtmlOptions) => useHtmlRenderingController(props), { initialProps });
    const { htmlRenderers, htmlRenderersProps } = controller.result.current;
    await controller.rerender({
      ...initialProps,
      ...latestActions,
      topicDetail: { ...topic, bookmarked: true, bookmarkId: 987 }
    });
    // These values feed the shared HTML provider. Replacing either invalidates every mounted article.
    expect(controller.result.current.htmlRenderers).toBe(htmlRenderers);
    expect(controller.result.current.htmlRenderersProps).toBe(htmlRenderersProps);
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
    const onOpenUser = jest.fn<HtmlOptions['onOpenUser']>();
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

  it('applies article typography, night mode and source changes to mounted HTML', async () => {
    const initialProps = htmlRenderingControllerProps('yaohuo:2');
    const controller = await renderHook((props: HtmlOptions) => useHtmlRenderingController(props), { initialProps });
    const original = controller.result.current.htmlBaseStyle;
    expect(controller.result.current.htmlClassesStyles['forum-callout-title']).toBeUndefined();
    const family = { ...readerData.settings, fontFamily: 'system' as const };
    await controller.rerender({ ...initialProps, settings: family });
    expect(controller.result.current.htmlBaseStyle.fontFamily).toBe('sans-serif');
    const settings = { ...family, fontScale: 1.2 };
    await controller.rerender({ ...initialProps, settings });
    const enlarged = controller.result.current.htmlBaseStyle;
    expect(enlarged.fontSize).toBeGreaterThan(Number(original.fontSize));
    const loose = { ...settings, lineHeight: 'loose' as const };
    await controller.rerender({ ...initialProps, settings: loose });
    expect(controller.result.current.htmlBaseStyle.lineHeight).toBeGreaterThan(Number(enlarged.lineHeight));
    const dark = createTheme({ ...readerData.settings, theme: 'dark' });
    await controller.rerender({ ...initialProps, settings: loose, theme: dark });
    expect(controller.result.current.htmlBaseStyle.color).toBe(dark.ink);
    const discourse = { ...topic, source: 'linuxdo' as const, url: 'https://linux.do/t/topic/123' };
    await controller.rerender({
      ...htmlRenderingControllerProps('linuxdo:2', discourse),
      settings: loose,
      theme: dark
    });
    expect(controller.result.current.htmlClassesStyles['forum-callout-title']).toBeDefined();
  });

  it('prefetches one report image from the code tab and finishes its request across a quick reversal', async () => {
    const { view, select, visible, mounted, setVisible } = await imageReport(2, '', true);
    const [network, route] = reportImages;
    expect(mounted()).toEqual([]);
    await select('I');
    expect(mounted()).toEqual([network]);
    const pending = latestImageProps(network);
    await select(0);
    await select('I');
    await loadAndDisplayImage(pending);
    expect(mounted()).toEqual([network]);
    await select(0);
    expect(visible()).toBe(network);
    expect(progressBarCount(view)).toBe(0);
    expect(mounted()).toEqual([network, route]);
    await loadAndDisplayImage(latestImageProps(route));
    await select('I');
    expect(mounted()).toEqual([network]);
    await setVisible(false);
    expect(mounted()).toEqual([]);
  });

  it('does not request a known oversized report image again when switching back to code', async () => {
    const { select, mounted } = await imageReport(2, '', true);
    await select('I');
    await select(0);
    await loadAndDisplayImage(latestImageProps(reportImages[0]), { width: 320, height: 24000 });
    await select('I');
    expect(mounted()).toEqual([]);
  });

  it('keeps the second tab visible until the third tab report image is actually on screen', async () => {
    const { view, select, visible } = await imageReport(2, '', true);
    await select('I');
    expect(view.getByTestId('topic-code-frame')).toBeTruthy();
    await select(0);
    expect(view.queryByTestId('topic-code-frame')).toBeTruthy();
    expect(progressBarCount(view)).toBe(0);
    const photo = latestImageProps(reportImages[0]);
    await act(() => photo.onLoad?.(pngLoadEvent(reportImages[0], 'disk', { width: 1312, height: 3350 })));
    expect(view.queryByTestId('topic-code-frame')).toBeTruthy();
    await displayImage(photo);
    expect(visible()).toBe(reportImages[0]);
    expect(view.queryByTestId('topic-code-frame')).toBeNull();
  });

  it('promotes a pending paired report image without dropping the visible tab or restarting its request', async () => {
    const { view, visible, mounted, select, setVisible } = await imageReport(2);
    const [a, b] = reportImages;
    expect(mounted()).toEqual([a]);
    await loadAndDisplayImage(latestImageProps(a));
    expect(mounted()).toEqual([a, b]);
    const pending = latestImageProps(b);
    await select(1);
    expect(visible()).toBe(a);
    expect(progressBarCount(view)).toBe(0);
    await loadAndDisplayImage(pending);
    expect(visible()).toBe(b);
    await select(0);
    expect(visible()).toBe(a);
    await setVisible(false);
    expect(mounted()).toEqual([a]);
  });

  it('plays a preloaded report SVG only while its tab is shown', async () =>
    withFakeMediaTimers(async () =>
      withMockWebView(async () => {
        const { view, select, mounted } = await imageReport(2);
        const [a, b] = reportImages;
        await loadAndDisplayImage(latestImageProps(a));
        await loadAndDisplayNativeSvg(latestImageProps(b), 240);
        const player = () => view.queryByTestId('compatible-svg-document-view', { includeHiddenElements: true });
        await advanceMediaTimers(450);
        expect(mounted()).toEqual([a, b]);
        expect(player()).toBeNull();
        await select(1);
        await advanceMediaTimers(450);
        expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy();
        await select(0);
        await advanceMediaTimers(450);
        expect(player()).toBeNull();
      })
    ));

  it('cancels a pending report image when media is paused without scrolling', async () => {
    const { mounted, setPaused, visible } = await imageReport(2);
    const [a, b] = reportImages;
    await loadAndDisplayImage(latestImageProps(a));
    const pending = latestImageProps(b);
    expect(mounted()).toEqual([a, b]);
    await setPaused(true);
    expect(mounted()).toEqual([a]);
    await loadAndDisplayImage(pending);
    await setPaused(false);
    expect(visible()).toBe(a);
    expect(mounted()).toEqual([a]);
  });

  it('does not preload a report image embedded in a paragraph with other content', async () => {
    const { select, mounted } = await imageReport(2, 'See details below');
    const [a, b] = reportImages;
    await loadAndDisplayImage(latestImageProps(a));
    expect(mounted()).toEqual([a]);
    expect(imageWasRendered(b)).toBe(false);
    await select(1);
    expect(mounted()).toEqual([b]);
  });

  it('keeps the displayed report image until the next image is presented and reuses both on return', async () => {
    const { view, select, visible, mounted, setVisible } = await imageReport();
    const [a, b, c] = reportImages;
    await loadAndDisplayImage(latestImageProps(a), { width: 640, height: 1600 });
    expect(imageWasRendered(b)).toBe(false);
    expect(visible()).toBe(a);
    await select(1);
    expect(visible()).toBe(a);
    const next = latestImageProps(b);
    await act(() => next.onLoad?.(pngLoadEvent(b, 'disk', { width: 640, height: 1920 })));
    expect(visible()).toBe(a);
    await displayImage(next);
    expect(visible()).toBe(b);
    await select(0);
    expect(visible()).toBe(a);
    await select(1);
    expect(visible()).toBe(b);
    expect(progressBarCount(view)).toBe(0);
    await select(2);
    expect(mounted()).toEqual([b, c]);
    await loadAndDisplayImage(latestImageProps(c));
    await setVisible(false);
    expect(mounted()).toEqual([c]);
    await setVisible(true);
    expect(mounted()).toEqual([c]);
    expect(visible()).toBe(c);
  });

  it('discards superseded report images and ignores late callbacks after a rapid reversal', async () => {
    const { select, visible, mounted } = await imageReport();
    const [a, b, c] = reportImages;
    await loadAndDisplayImage(latestImageProps(a));
    await select(1);
    const stale = latestImageProps(b);
    await select(0);
    expect(mounted()).toEqual([a]);
    await select(2);
    await loadAndDisplayImage(stale);
    expect(visible()).toBe(a);
    const latest = latestImageProps(c);
    await displayImage(latest);
    expect(visible()).toBe(a);
    await act(() => latest.onLoad?.(pngLoadEvent(c, 'disk', { width: 640, height: 1800 })));
    expect(visible()).toBe(c);
    expect(mounted()).toEqual([a, c]);
  });

  it('keeps the report image during automatic retry and exposes a real failure once retries finish', async () => {
    const { view, select, visible, mounted } = await imageReport();
    const [a, b] = reportImages;
    await loadAndDisplayImage(latestImageProps(a));
    await select(1);
    const first = latestImageProps(b);
    await failImage(first, 'first attempt failed');
    await waitFor(() => expect(latestImageProps(b).onLoad).not.toBe(first.onLoad));
    expect(visible()).toBe(a);
    await failImage(b, 'automatic retry failed');
    const retry = await waitFor(() => view.getByLabelText('图片加载失败，点按重试'));
    expect(mounted()).toEqual([]);
    await fireEvent.press(retry);
    await loadAndDisplayImage(latestImageProps(b));
    await select(0);
    expect(visible()).toBe(b);
  });

  it('keeps an oversized report image only until the next photo reaches the display', async () => {
    const { select, visible, mounted } = await imageReport();
    const [a, b] = reportImages;
    await loadAndDisplayImage(latestImageProps(a), { width: 320, height: 24000 });
    await select(1);
    expect(visible()).toBe(a);
    await loadAndDisplayImage(latestImageProps(b));
    expect(mounted()).toEqual([b]);
  });

  it('waits for a matching late onLoad after onDisplay without accepting an older request', async () => {
    const lateImageUrl = 'https://img.example.com/android-display-before-load.png';
    mockSourceHeaders = { Cookie: 'session=one' };
    const screen = await renderImageHarness({ attributes: { alt: 'Android 事件顺序图片', src: lateImageUrl } });
    const firstImageProps = latestImageProps(lateImageUrl);

    await displayImage(firstImageProps);
    expect(frameStyle(screen)).toMatchObject({ height: 48, width: 320 });
    expect(progressBarCount(screen)).toBe(1);
    await act(() => firstImageProps.onLoad?.(pngLoadEvent(lateImageUrl, 'memory', { height: 600, width: 400 })));
    expect(frameStyle(screen)).toMatchObject({ height: 480, width: 320 });
    expect(progressBarCount(screen)).toBe(0);

    mockSourceHeaders = { Cookie: 'session=two' };
    await screen.rerender(<TopicImageHarness attributes={{ alt: 'Android 事件顺序图片', src: lateImageUrl }} />);
    await act(() => firstImageProps.onLoad?.(pngLoadEvent(lateImageUrl, 'none', { height: 400, width: 1_600 })));

    expect(frameStyle(screen)).toMatchObject({ height: 480, width: 320 });
  });

  it('replaces block thumbnail dimensions with the same request natural dimensions', async () => {
    const thumbnailImageUrl = 'https://img.example.com/block-thumbnail-dimensions.png';
    const screen = await renderImageHarness({
      attributes: { alt: '带缩略尺寸的正文图', height: '100', src: thumbnailImageUrl, width: '200' }
    });
    expect(frameStyle(screen)).toMatchObject({ height: 100, width: 200 });

    const thumbnail = latestImageProps(thumbnailImageUrl);
    await act(() => thumbnail.onLoad?.(pngLoadEvent(thumbnailImageUrl, 'none', { height: 400, width: 1_600 })));

    expect(frameStyle(screen)).toMatchObject({ height: 80, width: 320 });
    expect(progressBarCount(screen)).toBe(1);
  });

  it('keeps an explicitly small square when the decoded block image has the same aspect ratio', async () => {
    const src = 'https://img.example.com/explicit-small-square.png';
    const screen = await renderImageHarness({ attributes: { alt: '小图', height: '48', src, width: '48' } });
    const image = latestImageProps(src);
    await act(() => image.onLoad?.(pngLoadEvent(src, 'none', { height: 144, width: 144 })));
    expect(frameStyle(screen)).toMatchObject({ height: 48, width: 48 });
  });

  it('isolates block-image dimensions by final Referer', async () => {
    const sharedUrl = 'https://cdn.example.com/referrer-dimensions.png';
    const mediaReferrer = { documentUrl: 'https://www.v2ex.com/t/1233346' } as const;
    const first = await renderImageHarness({
      attributes: { referrerpolicy: 'no-referrer', src: sharedUrl },
      mediaReferrer,
      topicSource: 'v2ex'
    });
    await act(() => latestImageProps(sharedUrl).onLoad?.(pngLoadEvent(sharedUrl, 'none', { height: 600, width: 400 })));
    expect(frameStyle(first)).toMatchObject({ height: 480, width: 320 });
    await first.unmount();

    const second = await renderImageHarness({
      attributes: { referrerpolicy: 'origin', src: sharedUrl },
      mediaReferrer,
      topicSource: 'v2ex'
    });
    expect(frameStyle(second)).toMatchObject({ height: 48, width: 320 });
  });

  it('records the body image attempt through decoding and display without logging its URL', async () =>
    withFakeMediaTimers(async () => {
      const events = captureDiagnosticEvents();
      await renderImageHarness();
      const imageProps = latestImageProps(imageUrl);
      await act(() => imageProps.onLoadStart?.());
      jest.setSystemTime(1_010);
      await act(() => imageProps.onProgress?.({ loaded: 4096, total: 8192 }));
      jest.setSystemTime(1_020);
      await act(() => imageProps.onLoad?.(pngLoadEvent(imageUrl, 'disk', { height: 600, width: 400 })));
      jest.setSystemTime(1_030);
      await displayImage(imageProps);

      expect(events.map((event) => event.phase)).toEqual(['intent', 'parse', 'finish']);
      expect(new Set(events.map((event) => event.traceId)).size).toBe(1);
      expect(events.at(-1)).toMatchObject({ outcome: 'success', state: 'displayed' });
      expect(JSON.stringify(events)).not.toContain(imageUrl);
    }, 1_000));

  it('does not show the previous image while changed request headers are loading', async () => {
    mockSourceHeaders = { Cookie: 'session=one' };
    const screen = await renderImageHarness();
    const firstImageProps = latestImageProps(imageUrl);
    await loadAndDisplayImage(firstImageProps);
    expect(progressBarCount(screen)).toBe(0);

    mockExpoImageProps.mockClear();
    mockSourceHeaders = { Cookie: 'session=two' };
    await screen.rerender(<TopicImageHarness />);

    const secondImageProps = latestImageProps(imageUrl);
    expect(secondImageProps.source?.headers).toMatchObject({ Cookie: 'session=two' });
    expect(secondImageProps.recyclingKey).not.toBe(firstImageProps.recyclingKey);
    expect(progressBarCount(screen)).toBe(1);
    await loadAndDisplayImage(firstImageProps, { height: 240, width: 320 });
    expect(progressBarCount(screen)).toBe(1);
    await loadAndDisplayImage(secondImageProps, { height: 300, width: 320 });
    expect(progressBarCount(screen)).toBe(0);
  });

  it('changes the same image request identity when the media epoch changes', async () => {
    const screen = await renderImageHarness({ mediaSessionIdentity: 'yaohuo:1' });
    const epochOneProps = latestImageProps(imageUrl);
    expect(epochOneProps.source).toMatchObject({ cacheKey: expect.stringMatching(/\S/), uri: imageUrl });
    await screen.rerender(<TopicImageHarness mediaSessionIdentity="yaohuo:2" />);
    const epochTwoProps = latestImageProps(imageUrl);
    expect(epochTwoProps.source).toMatchObject({ cacheKey: expect.stringMatching(/\S/), uri: imageUrl });
    expect(epochTwoProps.source?.cacheKey).not.toBe(epochOneProps.source?.cacheKey);
    expect(epochTwoProps.recyclingKey).not.toBe(epochOneProps.recyclingKey);

    await loadAndDisplayImage(epochTwoProps, { height: 300, width: 320 });
    expect(frameStyle(screen)).toMatchObject({ height: 300, width: 320 });
    await loadAndDisplayImage(epochOneProps, { height: 600, width: 320 });
    expect(frameStyle(screen)).toMatchObject({ height: 300, width: 320 });
  });

  it('keeps a video Accept header when the shared media profile is applied', async () => {
    const videoUrl = 'https://cdn.example.com/topic.mp4';

    const tree = (agent: string) => (
      <MediaViewportRow rowKey="video-row">
        <NodeSeekVideo nodeSeekMediaUserAgent={agent} src={videoUrl} />
      </MediaViewportRow>
    );
    const screen = await render(tree('first-node-agent'));
    await waitFor(() => expectLastMediaSource({ headers: { 'User-Agent': 'first-node-agent' } }));
    await screen.rerender(tree('saved-node-agent'));

    await waitFor(() =>
      expectLastMediaSource({
        headers: {
          Accept: 'video/webm,video/mp4,video/*,*/*;q=0.8',
          'User-Agent': 'saved-node-agent',
          'X-WZ-Forum-Media-Kind': 'video'
        },
        uri: videoUrl
      })
    );
    expectNoCalls({ mockExpoImageProps, mockGetDefaultUserAgent });
  });

  it('keeps player ticks out of a controlled audio drag and seeks once when it completes', async () => {
    const onPause = jest.fn();
    const onPlay = jest.fn();
    const onSeek = jest.fn();
    const tree = (playWhenReady = false, position = 0) => (
      <ControlledAudio
        duration={258.312}
        playWhenReady={playWhenReady}
        position={position}
        onPause={onPause}
        onPlay={onPlay}
        onSeek={onSeek}
      />
    );
    const screen = await render(tree());

    expect(screen.getByText('0:00 / 4:18')).toBeTruthy();
    expect(frameStyle(screen, 'forum-content-audio-frame')).toMatchObject({
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.surface,
      gap: 8,
      minHeight: 60,
      paddingHorizontal: 10,
      paddingVertical: 6
    });
    expect(flatStyle(screen.getByLabelText('播放音频'))).toMatchObject({ height: 48, width: 48 });
    expect(
      flatStyle(screen.getByTestId('forum-content-audio-play-glyph', { includeHiddenElements: true }))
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
          <ControlledAudio duration={60} position={10} status={status} onSeek={onSeek} />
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
      <ControlledAudio duration={duration} status={status} position={position} onSeek={onSeek} />
    );
    const screen = await render(tree(120, 'ready', 3));
    const slider = () => screen.getByTestId('forum-content-audio-progress');
    await fireEvent(slider(), 'slidingStart', 3);
    await fireEvent(slider(), 'valueChange', 90);
    await screen.rerender(tree(50, 'ready', 8));
    expect(slider().props.value).toBe(50);
    await screen.rerender(tree(50, 'error', 12));
    expect(screen.getByText('音频加载失败')).toBeVisible();
    // Deliver a native event queued just before the slider was disabled.
    await act(async () => slider().props.onSlidingStart(42));
    await screen.rerender(tree(50, 'ready', 13));
    expect(slider().props.value).toBe(13);
    expect(onSeek).not.toHaveBeenCalled();
    await fireEvent(slider(), 'valueChange', 25);
    expect(onSeek.mock.calls).toEqual([[25]]);
  });

  it('keeps pause and seek available while an already loaded audio buffers', async () => {
    readyMedia(90);
    const screen = await render(audioRow('https://cdn.example.com/buffer.mp3'));
    await waitFor(() => expect(screen.getByLabelText('播放音频')).toBeTruthy());
    await fireEvent.press(screen.getByLabelText('播放音频'));
    const player = firstCreatedPlayer();
    await emitTimeUpdate(player, 9, 36);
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
    await emitTimeUpdate(player, 25, -1);
    expect(screen.getByTestId('forum-content-audio-progress')).toHaveProp('secondaryProgressFraction', 0);
    const plays = player.play.mock.calls.length;
    await act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(player.play).toHaveBeenCalledTimes(plays);
  });

  it('pauses audio when native video controls request playback and pauses video when audio starts', async () => {
    readyMedia(90);
    const screen = await renderMediaRow(
      'mixed',
      <>
        <NodeSeekAudio src="https://cdn.example.com/mutual.mp3" />
        <ManagedTopicContentVideo
          src="https://cdn.example.com/mutual.mp4"
          mediaContext={{
            contentSource: 'nodeseek',
            readLane: 'authenticated' as const,
            sessionIdentity: 'nodeseek:mutual'
          }}
          theme={theme}
        />
      </>
    );
    await waitForSources(2);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    const players = mockCreateVideoPlayer.mock.results.map((result) => result.value as MockVideoPlayer);
    const playerFor = (file: string) =>
      players.find((player) => (player.source as { uri?: string })?.uri?.endsWith(file))!;
    const audio = playerFor('mutual.mp3');
    const video = playerFor('mutual.mp4');
    expect(audio.playing).toBe(true);
    audio.pause.mockClear();
    await act(() => video.emit('playWhenReadyChange', { playWhenReady: true }));
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.playing).toBe(false);
    expect(screen.getByLabelText('播放音频')).toBeTruthy();
    video.pause.mockClear();
    await fireEvent.press(screen.getByLabelText('播放音频'));
    expect(video.pause).toHaveBeenCalled();
  });

  it.each(['resolving', 'attached'])(
    'keeps a later video playing when an earlier %s audio becomes ready (TOPIC-02)',
    async (stage) => {
      readyMedia(60);
      const screen = await renderMediaRow(
        'mixed',
        <>
          <NodeSeekAudio src="https://cdn.example.com/first.mp3" />
          <NodeSeekAudio src="https://cdn.example.com/next.mp3" />
          <NodeSeekVideo src="https://cdn.example.com/latest.mp4" />
        </>
      );
      await waitForSources(2);
      const players = mockCreateVideoPlayer.mock.results.map((result) => result.value as MockVideoPlayer);
      const video = players.find((player) => (player.source as { uri: string }).uri.endsWith('latest.mp4'))!;
      const audio = players.find((player) => player !== video)!;
      const identity = Promise.withResolvers<string>();
      if (stage === 'resolving') mockGetDefaultUserAgent.mockImplementationOnce(() => identity.promise);
      else mockVideoStatus = 'loading';
      await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
      if (stage === 'attached') await waitForSources(2, audio);
      else expect(audio.replaceAsync).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('暂停音频')).toBeEnabled();
      await act(() => video.play());
      expect(screen.queryByLabelText('暂停音频')).toBeNull();
      if (stage === 'resolving') {
        await act(() => identity.resolve('native-provider-user-agent'));
        await waitForSources(2, audio);
      } else {
        await act(() => audio.emit('statusChange', { status: 'readyToPlay' }));
      }
      expect(audio.play).not.toHaveBeenCalled();
      expect(video.playing).toBe(true);
      await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
      expect(audio.playing).toBe(true);
      expect(video.playing).toBe(false);
    }
  );

  it('times out post-ready audio buffering but never counts paused time as a stall', async () =>
    withFakeMediaTimers(async () => {
      readyMedia(90);
      const screen = await render(audioRow('https://cdn.example.com/stall.mp3', 'audio'));
      await waitFor(() => expect(screen.getByLabelText('播放音频')).toBeTruthy());
      const player = firstCreatedPlayer();
      await fireEvent.press(screen.getByLabelText('播放音频'));
      await act(() => player.emit('statusChange', { status: 'loading' }));
      await fireEvent.press(screen.getByLabelText('暂停音频'));
      await advanceMediaTimers(60_000);
      expect(screen.queryByLabelText('音频加载失败，点按重试')).toBeNull();
      await fireEvent.press(screen.getByLabelText('播放音频'));
      player.currentTime = 17;
      await advanceMediaTimers(30_001);
      expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy();
      const plays = player.play.mock.calls.length;
      await act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy();
      expect(player.play).toHaveBeenCalledTimes(plays);
      await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
      await waitForSources(2, player);
      expect(player.currentTime).toBe(17);
    }));

  it.each(['preview', 'stall'])('releases a recycled video only on fullscreen exit after a %s (TOPIC-02)', (event) =>
    withFakeMediaTimers(async () => {
      readyMedia(90);
      const tree = recycledVideoTree('yaohuo:fullscreen', 'https://cdn.example.com/full.mp4');
      const screen = await render(tree(true));
      const video = await preparedPlayer();
      await act(() => video.emit('fullscreenChange', { fullscreen: true }));
      await screen.rerender(tree(false));
      if (event === 'stall') {
        await act(() => video.play());
        await act(() => video.emit('statusChange', { status: 'loading' }));
        await advanceMediaTimers(30_001);
        expect(video.playing).toBe(false);
      }
      expectNoCalls({ release: video.release, mockReleaseReadNetworkGeneration });
      await act(() => video.emit('fullscreenChange', { fullscreen: false }));
      expectCalledOnce({ release: video.release, mockReleaseReadNetworkGeneration });
    })
  );

  it('reuses the original network generation through repeated returns without preparing the source again', async () => {
    readyMedia(120);
    const tree = recycledVideoTree('yaohuo:played', 'https://cdn.example.com/return.mp4');
    const screen = await render(tree(true));
    const video = await preparedPlayer();
    const original = mockRetainReadNetworkGeneration.mock.calls[0]![0];
    await act(() => video.play());
    video.currentTime = 13;
    for (let i = 0; i < 3; i++) {
      await screen.rerender(tree(false));
      if (i === 1) await act(() => publishReadNetworkRuntimeRotation(original + 1, 'yaohuo'));
      await expectVideoReattached(screen, tree, video);
      expect(video.currentTime).toBe(13);
      expect(video.playing).toBe(false);
    }
    expectCalledOnce({
      mockCreateVideoPlayer,
      mockRetainReadNetworkGeneration,
      mockReplaceMediaSource,
      mockGetDefaultUserAgent
    });
    expectNoCalls({ release: video.release, mockReleaseReadNetworkGeneration });
    await screen.unmount();
    expectCalledOnce({ release: video.release, mockReleaseReadNetworkGeneration });
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(original);
  });

  it('shows an ended video after recycling and clears the end state when replay starts', async () => {
    readyMedia(12);
    const tree = recycledVideoTree('yaohuo:ended', 'https://cdn.example.com/ended.mp4');
    const screen = await render(tree(true));
    const video = await preparedPlayer();
    await act(() => video.play());
    video.currentTime = 12;
    mockVideoStatus = 'idle';
    await act(() => {
      video.pause();
      video.emit('playToEnd');
      video.emit('statusChange', { status: 'idle' });
    });
    await screen.rerender(tree(false));
    await expectVideoReattached(screen, tree, video);
    expect(progressBarCount(screen)).toBe(0);
    expect(video.currentTime).toBe(12);
    await act(() => video.replay());
    await screen.rerender(tree(true));
    expect(progressBarCount(screen)).toBe(1);
    mockVideoStatus = 'readyToPlay';
    await act(() => latestVideoViewProps().onFirstFrameRender?.());
    expect(progressBarCount(screen)).toBe(0);
    expect(video.replaceAsync).toHaveBeenCalledTimes(1);
    await screen.unmount();
  });

  it('keeps a played video usable when a new network lease would fail, but isolates a different account', async () => {
    readyMedia(120);
    const src = 'https://cdn.example.com/account.mp4';
    const tree = recycledVideoTree('yaohuo:first', src);
    const screen = await render(tree(true));
    const video = await preparedPlayer();
    await act(() => video.play());
    await screen.rerender(tree(false));
    mockRetainReadNetworkGeneration.mockRejectedValueOnce(new Error('new lease unavailable'));
    await expectVideoReattached(screen, tree, video);
    expect(screen.queryByLabelText('视频加载失败，点按重试')).toBeNull();
    await act(() => video.play());
    expect(video.playing).toBe(true);
    await screen.rerender(recycledVideoTree('yaohuo:second', src)(true));
    await waitFor(() => expect(screen.getByLabelText('视频加载失败，点按重试')).toBeTruthy());
    expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(2);
    expect(video.playing).toBe(false);
    await screen.unmount();
    expectCalledOnce({ release: video.release, mockReleaseReadNetworkGeneration });
  });

  it('keeps the two most recently played videos across row recycling and restores evicted progress', async () => {
    readyMedia(120);
    const tree = (name: string) => (
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={[name]}>
        <TopicBodyMediaRowBoundary rowKey={name}>
          <ManagedTopicContentVideo
            mediaContext={nodeSeekVideoMediaContext}
            src={`https://cdn.example.com/${name}`}
            contentType={name === 'b.m3u8' ? 'hls' : undefined}
            theme={theme}
          />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree('a.mp4'));
    const visit = async (name: string, expected?: MockVideoPlayer) => {
      const previous = latestVideoViewProps<{ player: MockVideoPlayer }>().player;
      await screen.rerender(tree(name));
      const player = latestVideoViewProps<{ player: MockVideoPlayer }>().player;
      expect(player).not.toBe(previous);
      if (expected) expect(player).toBe(expected);
      expect(player.playing).toBe(false);
      expect(player.replaceAsync).toHaveBeenCalledTimes(1);
      return player;
    };
    const a = await preparedPlayer();
    await act(() => a.play());
    a.currentTime = 23;
    a.playbackRate = 1.5;
    const b = await visit('b.m3u8');
    expect(a.playing).toBe(false);
    expect(a.release).not.toHaveBeenCalled();
    expect(b.source).toMatchObject({ contentType: 'hls' });
    await act(() => b.play());
    b.currentTime = 42;
    const preview = await visit('preview.mp4');
    await act(() => preview.emit('playWhenReadyChange', { playWhenReady: true }));
    await visit('a.mp4', a);
    expect(preview.release).toHaveBeenCalledTimes(1);
    expect(a.currentTime).toBe(23);
    await visit('b.m3u8', b);
    expect(b.currentTime).toBe(42);
    await visit('a.mp4', a);
    // Rebinding A without playing it must not move it ahead of B.
    const c = await visit('c.mp4');
    expectNoCalls({ a: a.release, b: b.release });
    await act(() => c.play());
    expect(a.release).toHaveBeenCalledTimes(1);
    expect(b.release).not.toHaveBeenCalled();
    await visit('b.m3u8', b);
    const restored = await visit('a.mp4');
    expect(restored).not.toBe(a);
    expect(restored.currentTime).toBe(23);
    expect(restored.playbackRate).toBe(1.5);
    expect(restored.play).not.toHaveBeenCalled();
    await screen.unmount();
    for (const player of [a, b, c, preview, restored]) expect(player.release).toHaveBeenCalledTimes(1);
    expect(mockRetainReadNetworkGeneration).toHaveBeenCalledTimes(5);
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(5);
  });

  it('rebinds a played fullscreen video after its row disappears and ignores a late inline play event', async () => {
    readyMedia(120);
    const tree = recycledVideoTree('yaohuo:played', 'https://cdn.example.com/played.mp4');
    const screen = await render(tree(true));
    const video = await preparedPlayer();
    await act(() => video.emit('fullscreenChange', { fullscreen: true }));
    await screen.rerender(tree(false));
    await act(() => video.play());
    video.currentTime = 41;
    await act(() => video.emit('fullscreenChange', { fullscreen: false }));
    expect(video.playing).toBe(false);
    await act(() => video.play());
    expect(video.playing).toBe(false);
    await expectVideoReattached(screen, tree, video);
    expect(video.replaceAsync).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(41);
    await screen.unmount();
    expect(video.release).toHaveBeenCalledTimes(1);
  });

  it('routes canonical audio through the shared native Topic media renderer', async () => {
    const audioUrl = 'https://cdn.example.com/topic-audio.mp3';
    readyMedia(12);

    const screen = await renderMediaRow(
      'audio-row',
      <NodeSeekAudio src={audioUrl} nodeSeekMediaUserAgent="saved-node-agent" />
    );

    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = firstCreatedPlayer();
    expect(player.replaceAsync.mock.calls.at(-1)?.[0]).toMatchObject({
      headers: {
        Accept: 'audio/mpeg,audio/*,*/*;q=0.8',
        'User-Agent': 'saved-node-agent',
        Referer: 'https://www.nodeseek.com/',
        'X-WZ-Forum-Media-Kind': 'video',
        'X-WZ-Forum-Media-Source': 'nodeseek'
      },
      uri: audioUrl
    });
    expect(screen.getByTestId('forum-content-audio-frame')).toBeTruthy();
    expect(mockGetDefaultUserAgent).not.toHaveBeenCalled();
  });

  it('keeps settled audio alive outside visible rows and pauses it without releasing on an inactive route', async () => {
    const audioUrl = 'https://cdn.example.com/recycled-topic-audio.mp3';
    readyMedia(20);
    const tree = (active: boolean, mounted: boolean, visible: boolean) => (
      <MediaCoordinatorRows
        active={active}
        visibleRowKeys={visible ? ['audio-row'] : []}
        viewportRowKeys={['audio-row']}
        rows={mounted ? [{ rowKey: 'audio-row', content: <NodeSeekAudio src={audioUrl} /> }] : []}
      />
    );
    const screen = await render(tree(true, true, true));
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText('播放音频')).toBeTruthy());
    const player = firstCreatedPlayer();
    await fireEvent.press(screen.getByLabelText('播放音频'));
    expect(player.play).toHaveBeenCalledTimes(1);

    await screen.rerender(tree(true, false, false));
    expect(player.playing).toBe(true);
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalled();
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    expect(player.release).not.toHaveBeenCalled();
    await emitTimeUpdate(player, 5, 10);

    await screen.rerender(tree(true, true, true));
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
    expect(screen.getByText('0:05 / 0:20')).toBeTruthy();
    expect(player.playing).toBe(true);
    player.pause.mockClear();
    await screen.rerender(tree(false, true, true));
    expect(player.pause).toHaveBeenCalledTimes(1);
    expect(player.playing).toBe(false);
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalled();
    await screen.rerender(tree(true, true, true));
    expectCalledOnce({ mockCreateVideoPlayer, play: player.play });
    expect(player.playing).toBe(false);

    await screen.unmount();
    expect(player.release).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1));
  });

  it('clears audio playback intent and the stall timer when route deactivation cannot pause the native player', async () =>
    withFakeMediaTimers(async () => {
      readyMedia(30);
      const tree = (active: boolean) => (
        <MediaViewportRow active={active} rowKey="audio">
          <NodeSeekAudio src="https://cdn.example.com/pause-failure.mp3" />
        </MediaViewportRow>
      );
      const screen = await render(tree(true));
      const player = await preparedPlayer();
      await fireEvent.press(screen.getByLabelText('播放音频'));
      await act(() => player.emit('statusChange', { status: 'loading' }));
      expect(screen.getByLabelText('暂停音频')).toBeTruthy();
      player.pause.mockClear().mockImplementationOnce(() => {
        throw new Error('native pause failed');
      });
      await screen.rerender(tree(false));
      expect(player.pause).toHaveBeenCalledTimes(1);
      await screen.rerender(tree(true));
      await advanceMediaTimers(60_000);
      expect(screen.getByLabelText('播放音频')).toBeTruthy();
      expect(player.play).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText('音频加载失败，点按重试')).toBeNull();
    }));

  it.each(['remove', 'pause', 'release'] as const)(
    'finishes audio teardown when native %s throws',
    async (operation) => {
      readyMedia(30);
      const screen = await render(audioRow('https://cdn.example.com/teardown.mp3'));
      const player = await preparedPlayer();
      await fireEvent.press(screen.getByLabelText('播放音频'));
      const removals = player.addListener.mock.results.map((result) => {
        if (result.type !== 'return') throw new Error('missing player subscription');
        return jest.spyOn(result.value, 'remove');
      });
      const fail = () => {
        throw new Error('native cleanup failed');
      };
      if (operation === 'remove') removals[0].mockImplementationOnce(fail);
      else player[operation].mockImplementation(fail);
      const events = captureDiagnosticEvents();

      await screen.unmount();
      for (const remove of removals) expect(remove).toHaveBeenCalledTimes(1);
      expect(player.pause).toHaveBeenCalled();
      expect(player.release).toHaveBeenCalledTimes(1);
      expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(1);
      expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledWith(mockRetainReadNetworkGeneration.mock.calls[0][0]);
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'player-error', mediaKind: 'audio', outcome: 'failure' })
      );
    }
  );

  it('releases recycled audio and retained video on a media identity change without remounting the list (TOPIC-02)', async () => {
    readyMedia(20);
    const admission = createTestAdmission();
    const mediaContext = {
      contentSource: 'nodeseek' as const,
      readLane: 'authenticated' as const,
      sessionIdentity: 'nodeseek:first'
    };
    function Audio() {
      const audio = useTopicAudioControl({
        admission,
        audio: useTopicAudioSelection('audio', mediaContext, true),
        mediaContext,
        src: 'https://cdn.example.com/a.mp3'
      });
      return <ForumContentAudio {...audio} theme={theme} />;
    }
    const tree = (identity: string, row?: React.ReactNode) => (
      <TopicListMediaProvider active paused={false} items={[]} sessionIdentity={identity}>
        <View testID="list">{row}</View>
      </TopicListMediaProvider>
    );
    const first = mediaContext.sessionIdentity;
    const screen = await render(tree(first, <TopicVideo id="first" src="https://cdn.example.com/a.mp4" />));
    const list = screen.getByTestId('list');
    const video = await preparedPlayer();
    await act(() => video.play());
    await screen.rerender(tree(first, <Audio />));
    await fireEvent.press(await screen.findByLabelText('播放音频'));
    const audio = replacedPlayer(1);
    await screen.rerender(tree(first));
    expect(audio.playing).toBe(true);
    expectNoCalls({ audio: audio.release, video: video.release, mockReleaseReadNetworkGeneration });

    await screen.rerender(tree('nodeseek:second'));
    expect(screen.getByTestId('list')).toBe(list);
    expect(audio.playing).toBe(false);
    expectCalledOnce({ audio: audio.release, video: video.release });
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(2);
    await screen.unmount();
    expect(mockReleaseReadNetworkGeneration).toHaveBeenCalledTimes(2);
  });

  it('replays a finished Topic audio with the native player operation', async () => {
    readyMedia(20);
    const screen = await render(audioRow('https://cdn.example.com/finished-topic-audio.mp3'));
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = firstCreatedPlayer();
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
    readyMedia(20);
    const screen = await render(
      <MediaCoordinatorRows
        rows={['finished-A', 'next-B'].map((rowKey) => ({
          rowKey,
          content: <NodeSeekAudio src={`https://cdn.example.com/${rowKey}.mp3`} />
        }))}
      />
    );
    await waitForSources();
    const player = firstCreatedPlayer();
    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.currentTime = 20;
    await act(() => player.emit('playToEnd'));
    await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
    await waitForSources(2, player);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitForSources(3, player);
    expect(player.currentTime).toBe(0);
    expect(screen.getByLabelText('暂停音频')).toBeTruthy();
  });

  it('replaces the still-loading audio when the body budget expires first and the reader retries', async () => {
    const mediaContext = {
      contentSource: 'nodeseek' as const,
      readLane: 'authenticated' as const,
      sessionIdentity: 'body-timeout'
    };
    const admission = createTestAdmission({ attemptId: 'initial' });
    function Probe({ lease }: { lease: typeof admission }) {
      const audio = useTopicAudioControl({
        admission: lease,
        audio: useTopicAudioSelection('audio-body-first', mediaContext, true),
        mediaContext,
        src: 'https://cdn.example.com/body-first.mp3'
      });
      return <ForumContentAudio {...audio} theme={theme} />;
    }
    const tree = (lease: typeof admission) => (
      <MediaViewportRow rowKey="audio">
        <Probe lease={lease} />
      </MediaViewportRow>
    );
    mockVideoStatus = 'loading';
    const screen = await render(tree(admission));
    await waitForSources();
    await screen.rerender(tree({ ...admission, admitted: false, canRetry: true, failure: 'timeout' }));
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    mockVideoStatus = 'readyToPlay';
    await screen.rerender(tree({ ...admission, attemptId: 'manual-retry' }));
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(2);
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
  });

  const track = (rowKey: string, name = rowKey) => ({
    rowKey,
    content: <NodeSeekAudio src={`https://cdn.example.com/${name}.mp3`} />
  });

  it.each([500, 1100])('keeps the new audio pause action when A → B → A takes %i ms to prepare (TOPIC-02)', (ms) =>
    withFakeMediaTimers(async () => {
      mockVideoStatus = 'loading';
      const diagnostics = mediaDiagnostics('nodeseek', 'topic-audio-switch', 2);
      const screen = await render(<MediaCoordinatorRows rows={[track('a'), track('b')]} {...diagnostics} />);
      const player = await preparedPlayer();
      readyMedia(90);
      await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
      await waitForSources(2, player);
      expect(player.playing).toBe(true);
      await advanceMediaTimers(29_000);
      mockVideoStatus = 'loading';
      mockVideoDuration = 0;
      await fireEvent.press(screen.getByLabelText('播放音频'));
      await waitForSources(3, player);
      await advanceMediaTimers(ms);
      await act(() => {
        player.duration = 60;
        player.status = 'readyToPlay';
        player.emit('statusChange', { status: 'readyToPlay' });
      });
      expect(player.playing).toBe(true);
      await fireEvent.press(screen.getByLabelText('暂停音频'));
      expect(player.playing).toBe(false);
      expect(player.replaceAsync.mock.calls.map(([source]) => (source as { uri: string }).uri)).toEqual(
        ['a', 'b', 'a'].map((name) => `https://cdn.example.com/${name}.mp3`)
      );
      expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
      await screen.unmount();
      expect(diagnostics.onDiagnosticFinish).toHaveBeenCalledWith(
        expect.objectContaining({ cancelCount: 1, timeoutCount: 0, displayCount: 2, runningHighWater: 1 })
      );
    })
  );

  it('keeps a queued audio switch cancelable without starting a fifth request (TOPIC-02)', async () => {
    readyMedia(60);
    const tree = (count: number) => (
      <MediaCoordinatorRows
        rows={[{ rowKey: 'occupied', content: <MediaLeaseBlockers count={count} /> }, track('a'), track('b')]}
      />
    );
    const screen = await render(tree(4));
    await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
    expectNoCalls({ mockCreateVideoPlayer, mockRetainReadNetworkGeneration, mockReplaceMediaSource });
    await fireEvent.press(screen.getByLabelText('暂停音频'));
    await screen.rerender(tree(3));
    const player = await preparedPlayer();
    expectLastMediaSource({ uri: 'https://cdn.example.com/b.mp3' });
    expect(player.play).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('暂停音频')).toBeNull();
  });

  it('stops pending audio preparation when a requested original takes its slot (TOPIC-02)', async () => {
    function RequestedPhoto() {
      useTopicBodyMediaLease({ kind: 'original', priority: 'user', requestIdentity: 'user-photo' });
      return null;
    }
    readyMedia(60);
    const tree = (original: boolean) => (
      <MediaCoordinatorRows
        rows={[
          { rowKey: 'occupied', content: <MediaLeaseBlockers count={3} /> },
          track('a'),
          track('b'),
          { rowKey: 'photo', content: original && <RequestedPhoto /> }
        ]}
      />
    );
    const screen = await render(tree(false));
    const player = await preparedPlayer();
    const preparing = Promise.withResolvers<string>();
    mockGetDefaultUserAgent.mockImplementationOnce(() => preparing.promise);
    await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
    await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2));
    await screen.rerender(tree(true));
    await act(() => preparing.resolve('native-provider-user-agent'));
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('暂停音频')).toBeVisible();
    await screen.rerender(tree(false));
    await waitForSources(2, player);
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it('prepares just the selected visible audio and shares the ready track across mounts (TOPIC-02)', async () => {
    readyMedia(60);
    const diagnostics = mediaDiagnostics('nodeseek', 'topic-audio-copies', 4);
    const rows = [track('prefetch'), track('a'), track('copy', 'a'), track('b')];
    const tree = (visible: string[]) => <MediaCoordinatorRows {...diagnostics} rows={rows} visibleRowKeys={visible} />;
    const screen = await render(tree(['a', 'copy', 'b']));
    const player = await preparedPlayer();
    expectLastMediaSource({ uri: 'https://cdn.example.com/a.mp3' });
    expect(player.play).not.toHaveBeenCalled();
    await fireEvent.press(screen.getAllByLabelText('播放音频')[1]);
    await emitTimeUpdate(player, 8, 12);
    await screen.rerender(tree(['copy', 'b']));
    expect(screen.getAllByText('0:08 / 1:00')).toHaveLength(2);
    expect(player.playing).toBe(true);
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    await screen.unmount();
    expect(diagnostics.onDiagnosticFinish).toHaveBeenCalledWith(
      expect.objectContaining({ runningHighWater: 1, displayCount: 2 })
    );
  });

  it('keeps a failed audio and its single manual retry across switches and remounts (TOPIC-02)', async () => {
    mockVideoStatus = 'error';
    const tree = (includeA: boolean) => (
      <MediaCoordinatorRows rows={includeA ? [track('a'), track('b')] : [track('b')]} />
    );
    const screen = await render(tree(true));
    const player = await preparedPlayer();
    readyMedia(60);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitForSources(2, player);
    await screen.rerender(tree(false));
    await screen.rerender(tree(true));
    mockVideoStatus = 'error';
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    await waitForSources(3, player);
    await screen.rerender(tree(false));
    await screen.rerender(tree(true));
    expect(screen.queryByLabelText('音频加载失败，点按重试')).toBeNull();
    expect(screen.getByText('音频加载失败')).toBeVisible();
    expect(player.replaceAsync).toHaveBeenCalledTimes(3);
  });

  it.each(['offscreen', 'waiting for a slot'])(
    'does not automatically retry audio that failed while %s (TOPIC-02)',
    async (phase) => {
      readyMedia(60);
      const diagnostics = mediaDiagnostics('nodeseek', 'topic-audio-return', 5);
      const row = <MediaCoordinatorRows {...diagnostics} rows={[track('a')]} />;
      const screen = await render(row);
      const player = await preparedPlayer();
      await fireEvent.press(screen.getByLabelText('播放音频'));
      await screen.rerender(<MediaCoordinatorRows {...diagnostics} rows={[]} />);
      if (phase === 'waiting for a slot') {
        await screen.rerender(
          <MediaCoordinatorRows
            {...diagnostics}
            rows={[{ rowKey: 'occupied', content: <MediaLeaseBlockers count={4} /> }, track('a')]}
          />
        );
        expect(screen.getAllByText('running')).toHaveLength(4);
      }
      expect(player.playing).toBe(true);
      await act(() => player.emit('statusChange', { status: 'error' }));
      await screen.rerender(row);
      expect(player.replaceAsync).toHaveBeenCalledTimes(1);
      await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
      await waitForSources(2, player);
      expect(screen.queryByLabelText('音频加载失败，点按重试')).toBeNull();
      await screen.unmount();
      expect(diagnostics.onDiagnosticFinish).toHaveBeenCalledWith(
        expect.objectContaining({ errorCount: 1, retryCount: 1 })
      );
    }
  );

  it.each(['removed', 'prefetch', 'stall', 'visible'])(
    'keeps one audio retry after A fails while %s and the user plays B (TOPIC-02)',
    (variant) =>
      withFakeMediaTimers(async () => {
        readyMedia(90);
        const tree = (away: boolean) => (
          <MediaCoordinatorRows
            rows={away && (variant === 'removed' || variant === 'stall') ? [track('b')] : [track('a'), track('b')]}
            visibleRowKeys={away && variant !== 'visible' ? ['b'] : ['a', 'b']}
          />
        );
        const screen = await render(tree(false));
        const player = await preparedPlayer();
        await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
        await screen.rerender(tree(true));
        expect(player.playing).toBe(true);
        if (variant === 'stall') {
          await act(() => player.emit('statusChange', { status: 'loading' }));
          await advanceMediaTimers(30_001);
        } else {
          await act(() => player.emit('statusChange', { status: 'error' }));
        }
        expect(player.playing).toBe(false);
        await fireEvent.press(screen.getByLabelText('播放音频'));
        await waitForSources(2, player);
        await screen.rerender(tree(false));
        expect(player.playing).toBe(true);
        expect(player.replaceAsync).toHaveBeenCalledTimes(2);
        expect(screen.getByLabelText('暂停音频')).toBeVisible();
        expect(screen.getByText('音频加载失败')).toBeVisible();
        mockVideoStatus = 'error';
        await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
        await waitForSources(3, player);
        expectLastMediaSource({ uri: 'https://cdn.example.com/a.mp3' });
        expect(screen.queryByLabelText('音频加载失败，点按重试')).toBeNull();
        expect(screen.getByText('音频加载失败')).toBeVisible();
      })
  );

  it('shares one player and resumes an inactive audio at its latest slider position (TOPIC-02)', async () => {
    const firstAudioUrl = 'https://cdn.example.com/first-topic-audio.mp3';
    const secondAudioUrl = 'https://cdn.example.com/second-topic-audio.mp3';
    const firstRenders = jest.fn();
    const secondRenders = jest.fn();
    readyMedia(60);
    const screen = await render(
      <MediaCoordinatorRows
        rows={[
          { id: 'first-audio', url: firstAudioUrl, onRender: firstRenders },
          { id: 'second-audio', url: secondAudioUrl, onRender: secondRenders }
        ].map(({ id, url, onRender }) => ({
          rowKey: id + '-row',
          content: (
            <React.Profiler id={id} onRender={onRender}>
              <NodeSeekAudio src={url} />
            </React.Profiler>
          )
        }))}
      />
    );
    const player = await preparedPlayer();
    expect(player.replaceAsync.mock.calls[0]?.[0]).toMatchObject({ uri: firstAudioUrl });

    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.currentTime = 31;
    player.pause.mockClear();
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitForSources(2, player);
    expect(player.replaceAsync.mock.calls[1]?.[0]).toMatchObject({ uri: secondAudioUrl });
    expect(player.pause).toHaveBeenCalledTimes(1);

    firstRenders.mockClear();
    secondRenders.mockClear();
    player.currentTime = 8;
    await emitTimeUpdate(player, 8, 12);
    expect(firstRenders).not.toHaveBeenCalled();
    expect(secondRenders).toHaveBeenCalled();

    const firstProgress = screen.getAllByTestId('forum-content-audio-progress')[0];
    expect(firstProgress.props.value).toBe(31);
    await fireEvent(firstProgress, 'slidingComplete', 43);
    expect(player.currentTime).toBe(8);

    player.pause.mockClear().mockImplementationOnce(() => {
      throw new Error('native pause failed during switch');
    });
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitForSources(3, player);
    expect(player.pause).toHaveBeenCalledTimes(1);
    expect(player.replaceAsync.mock.calls[2]?.[0]).toMatchObject({ uri: firstAudioUrl });
    expect(player.currentTime).toBe(43);
    expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
  });

  async function playWhilePreparingNext(
    position: number,
    diagnosticSession?: React.ComponentProps<typeof MediaViewportRow>['diagnosticSession']
  ) {
    const firstAudioUrl = 'https://cdn.example.com/current.mp3';
    const secondAudioUrl = 'https://cdn.example.com/preparing.mp3';
    const preparing = Promise.withResolvers<string>();
    const tree = (active: boolean) => (
      <MediaCoordinatorRows
        active={active}
        diagnosticSession={diagnosticSession}
        rows={[
          { rowKey: 'first-audio-row', content: <NodeSeekAudio src={firstAudioUrl} /> },
          { rowKey: 'second-audio-row', content: <NodeSeekAudio src={secondAudioUrl} /> }
        ]}
      />
    );
    const screen = await render(tree(true));
    await waitForSources();
    const player = firstCreatedPlayer();
    await fireEvent.press(screen.getAllByLabelText('播放音频')[0]);
    player.currentTime = position;
    player.play.mockClear();
    mockGetDefaultUserAgent.mockImplementationOnce(() => preparing.promise);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await waitFor(() => expect(mockGetDefaultUserAgent).toHaveBeenCalledTimes(2));
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    return { screen, player, secondAudioUrl, tree, preparing };
  }
  it('keeps progress with its actual source when switching back while another audio is preparing', async () => {
    readyMedia(60);
    const { screen, player, secondAudioUrl, preparing } = await playWhilePreparingNext(47);
    await fireEvent.press(screen.getByLabelText('播放音频'));
    await act(() => preparing.resolve('native-provider-user-agent'));
    await waitForSources(2, player);
    expect(player.currentTime).toBe(47);

    const secondPlay = screen.getByLabelText('播放音频');
    expect(secondPlay).toBeEnabled();
    await fireEvent.press(secondPlay);
    await waitForSources(3, player);
    expect(player.replaceAsync.mock.calls[2][0]).toMatchObject({ uri: secondAudioUrl });
    expect(player.currentTime).toBe(0);
  });

  it('lets the reader cancel a pending play before the new audio is attached (TOPIC-02)', async () => {
    readyMedia(60);
    const { screen, player, preparing } = await playWhilePreparingNext(0);
    await fireEvent.press(screen.getByLabelText('暂停音频'));
    await act(() => preparing.resolve('native-provider-user-agent'));
    await waitForSources(2, player);
    expect(player.play).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('暂停音频')).toBeNull();
  });

  it('keeps a healthy Topic audio on its retained generation', async () => {
    const audioUrl = 'https://cdn.example.com/rotated-topic-audio.mp3';
    readyMedia(90);
    await renderMediaRow('audio-row', <NodeSeekAudio src={audioUrl} />, {
      diagnosticSession: nodeSeekMediaSession('topic-audio')
    });
    const player = await preparedPlayer();
    const retainedGeneration = mockRetainReadNetworkGeneration.mock.calls[0]?.[0];
    player.currentTime = 17;
    await rotateNodeSeekRuntime();

    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(17);
    expect(player.play).not.toHaveBeenCalled();
    expect(mockReleaseReadNetworkGeneration).not.toHaveBeenCalledWith(retainedGeneration);
  });

  it.each([true, false])('preserves a pending explicit audio play through rotation when active=%s', async (active) => {
    readyMedia(0);
    const { screen, player, tree, preparing, secondAudioUrl } = await playWhilePreparingNext(0, {
      networkMediaCount: 2,
      plannedRowCount: 2,
      source: 'nodeseek',
      topicRef: 'audio-rotate'
    });

    if (!active) await screen.rerender(tree(false));
    await rotateNodeSeekRuntime();
    if (!active) await screen.rerender(tree(true));
    await act(() => preparing.resolve('native-provider-user-agent'));

    await waitForSources(2, player);
    expect(player.replaceAsync.mock.calls[1][0]).toMatchObject({ uri: secondAudioUrl });
    expect(player.play).toHaveBeenCalledTimes(active ? 1 : 0);
  });

  it('retries failed native Topic audio only after the user asks', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const audioUrl = 'https://cdn.example.com/retry-topic-audio.mp3';
    mockVideoStatus = 'error';
    const screen = await render(audioRow(audioUrl));
    const player = await preparedPlayer();

    await waitFor(() => expect(screen.getByLabelText('音频加载失败，点按重试')).toBeTruthy());
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    expect(screen.getByText('音频加载失败')).toBeVisible();

    mockVideoStatus = 'readyToPlay';
    await fireEvent.press(screen.getByLabelText('音频加载失败，点按重试'));
    await waitForSources(2, player);
    expect(recordedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'player-load', mediaKind: 'audio', phase: 'finish', outcome: 'failure' }),
        expect.objectContaining({ operation: 'player-load', mediaKind: 'audio', phase: 'finish', outcome: 'success' })
      ])
    );
    expect(JSON.stringify(recordedEvents)).not.toContain(audioUrl);
  });

  it('follows intrinsic video ratio within its parent width', async () => {
    const tree = () => <TopicVideo source="yaohuo" id="portrait" src="https://cdn.example.com/portrait-topic.mp4" />;
    const screen = await render(tree(), { wrapper: MediaViewportRow });
    await waitForSources();
    const initialFrameStyle = frameStyle(screen, 'forum-content-video-frame');
    expect(initialFrameStyle).toMatchObject({ alignSelf: 'stretch', aspectRatio: 16 / 9 });
    expect(initialFrameStyle).not.toHaveProperty('width');

    for (const [size, aspectRatio] of [
      [{ height: 1024, width: 576 }, 9 / 16],
      [{ height: 240, width: 1440 }, 6],
      [{ height: 1000, width: 360 }, 1 / 2],
      [{ height: 0, width: 576 }, 16 / 9]
    ] as const) {
      mockVideoTrack = { size };
      await screen.rerender(tree());
      const frame = frameStyle(screen, 'forum-content-video-frame');
      expect(frame).toMatchObject({ aspectRatio });
      if (aspectRatio === 6) expect(frame.minHeight).toBeGreaterThanOrEqual(88 + 48);
      expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);
    }
  });

  it('waits for the native video surface and keeps the source through resize and fullscreen events', async () => {
    mockVideoSurfaceReady = false;
    const tree = () => <TopicVideo source="yaohuo" id="layout" src="https://cdn.example.com/layout.mp4" />;
    const screen = await render(tree(), { wrapper: MediaViewportRow });
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    const player = firstCreatedPlayer();
    expect(player).toMatchObject({ preservesPitch: true });
    expect(player.replaceAsync).not.toHaveBeenCalled();
    await act(() => player.emit('playToEnd'));
    expect(progressBarCount(screen)).toBe(1);
    // Fabric can measure the row before the player is connected to its TextureView.
    await act(() => latestVideoViewProps().onLayout?.({ nativeEvent: { layout: { width: 320, height: 180 } } }));
    expect(player.replaceAsync).not.toHaveBeenCalled();
    await act(() => latestVideoViewProps().onVideoSurfaceReady?.());
    await waitForSources(1, player);
    await screen.rerender(tree());
    await act(() => latestVideoViewProps().onVideoSurfaceReady?.());
    await act(() => player.emit('fullscreenChange', { fullscreen: true }));
    await act(() => player.emit('fullscreenChange', { fullscreen: false }));
    await act(() => latestVideoViewProps().onVideoSurfaceReady?.());
    expectCalledOnce({ mockCreateVideoPlayer, replaceAsync: player.replaceAsync });
  });

  it('shows loading until the first video frame and preserves the player through seek and replay', async () => {
    mockVideoDuration = 12;
    mockVideoStatus = 'loading';
    const tree = () => (
      <TopicVideo
        source="yaohuo"
        id="poster-first"
        src="https://cdn.example.com/poster-first.mp4"
        poster={<View testID="video-cover-probe" />}
      />
    );
    const screen = await render(tree(), { wrapper: MediaViewportRow });
    expect(screen.getByTestId('video-cover-probe')).toBeTruthy();
    await waitForSources();

    expect(progressBarCount(screen)).toBe(1);
    expect(screen.queryByLabelText('播放视频')).toBeNull();

    const player = replacedPlayer(0);
    const changeStatus = (status: 'loading' | 'readyToPlay' | 'idle') =>
      act(() => {
        mockVideoStatus = status;
        player.status = status;
        player.emit('statusChange', { status });
      });

    await changeStatus('readyToPlay');
    expect(screen.getByTestId('video-cover-probe')).toBeTruthy();
    expect(progressBarCount(screen)).toBe(1);
    await act(() => latestVideoViewProps().onFirstFrameRender?.());
    expect(screen.queryByTestId('video-cover-probe')).toBeNull();
    expect(progressBarCount(screen)).toBe(0);
    expect(latestVideoViewProps()).toMatchObject({
      buttonOptions: { showSettings: true, showBottomBar: true },
      fullscreenOptions: { enable: true },
      nativeControls: true
    });
    expectNoLabels(screen, '播放视频', '全屏播放');
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);

    await act(() => player.emit('playToEnd'));
    await changeStatus('idle');
    expect(progressBarCount(screen)).toBe(0);
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);

    await act(() => player.emit('playingChange', { isPlaying: true }));
    await changeStatus('loading');
    expect(progressBarCount(screen)).toBe(1);
    await changeStatus('readyToPlay');
    expect(progressBarCount(screen)).toBe(0);
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);
  });

  it('requests the original HTML poster independently from the video', async () => {
    const posterUrl = 'https://cdn.example.com/html-video-poster.webp';
    const videoUrl = 'https://cdn.example.com/html-video.mp4';
    mockVideoStatus = 'readyToPlay';

    const screen = await renderMediaRow(
      'video',
      <NodeSeekVideo
        attributes={{ poster: posterUrl, referrerpolicy: 'no-referrer' }}
        mediaReferrer={{ documentUrl: 'https://www.nodeseek.com/post-857589-1' }}
        src={videoUrl}
      />
    );
    await waitFor(() => expect(mockReplaceMediaSource).toHaveBeenCalled());
    expect(imageWasRendered(posterUrl)).toBe(true);
    expect(videoCalls(videoUrl)).toHaveLength(1);

    await failImage(posterUrl, 'poster unavailable');
    expect(latestVideoViewProps()).toMatchObject({ nativeControls: true });
    expect(screen.queryByLabelText('播放视频')).toBeNull();
    expect(videoCalls(videoUrl)).toHaveLength(1);
  });

  it('keeps the cover on video failure and ignores a prior account frame', async () => {
    const tree = (identity: string) => (
      <TopicVideo
        id={identity}
        src="https://cdn.example.com/video-account.mp4"
        poster={<View testID={`cover-${identity}`} />}
      />
    );
    mockVideoStatus = 'loading';
    const screen = await render(tree('first'), { wrapper: MediaViewportRow });
    await waitForSources();
    const oldView = latestVideoViewProps();
    mockVideoStatus = 'error';
    await screen.rerender(tree('first'));
    expect(screen.getByTestId('cover-first')).toBeTruthy();
    expect(screen.getByText('视频加载失败')).toBeTruthy();

    mockVideoStatus = 'loading';
    mockVideoSurfaceReady = false;
    await screen.rerender(tree('second'));
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(2));
    await act(() => oldView.onVideoSurfaceReady?.());
    await act(() => latestVideoViewProps().onFirstFrameRender?.());
    expect(mockReplaceMediaSource).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('cover-second')).toBeTruthy();
    await act(() => latestVideoViewProps().onVideoSurfaceReady?.());
    await waitForSources(2);
    await act(() => oldView.onFirstFrameRender?.());
    expect(screen.getByTestId('cover-second')).toBeTruthy();
    await act(() => latestVideoViewProps().onFirstFrameRender?.());
    expect(screen.queryByTestId('cover-second')).toBeNull();
  });

  it('applies the document and element policy to body images and native video', async () => {
    const onOpenImagePreview = jest.fn();
    const mediaReferrer = { documentUrl: 'https://yaohuo.me/bbs-1571096.html', documentPolicy: 'same-origin' } as const;
    const image = await renderImageHarness({
      attributes: { alt: '测试图片', referrerpolicy: 'no-referrer', src: imageUrl },
      mediaReferrer,
      onOpenImagePreview
    });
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
    await renderMediaRow(
      'video',
      <NodeSeekVideo
        attributes={{ referrerpolicy: 'no-referrer' }}
        mediaReferrer={{ documentUrl: 'https://www.nodeseek.com/post-857589-1' }}
        src={videoUrl}
      />
    );
    await waitFor(() =>
      expect(videoCalls(videoUrl)[0]).toEqual(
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
    expect(latestImageProps(linkCardThumbnailUrl).source?.headers).toMatchObject({
      Referer: 'https://www.nodeseek.com/'
    });

    const stickerUrl = 'https://www.nodeseek.com/static/image/sticker/emoji/13.webm';
    await render(
      <NodeSeekCustomMediaHarness
        attributes={{ referrerpolicy: 'no-referrer', src: stickerUrl }}
        mediaReferrer={mediaReferrer}
        rendererKey={FORUM_VIDEO_STICKER_TAG}
      />
    );
    const stickerWebView = webViewCalls().at(-1)!;
    expect(stickerWebView.source?.baseUrl).toBe(mediaReferrer.documentUrl);
    expect(stickerWebView.source?.html).toContain('<meta name="referrer" content="no-referrer">');
  });

  it('coordinates the same video URL separately when its effective Referer differs', async () => {
    const videoUrl = 'https://cdn.example.com/shared-policy-video.mp4';
    const mediaContext = {
      contentSource: 'v2ex' as const,
      readLane: 'public' as const,
      sessionIdentity: 'public:referrer-policy',
      referrer: { documentUrl: 'https://www.v2ex.com/t/1233346' }
    };

    await renderMediaRow(
      'video-row',
      <>
        <ManagedTopicContentVideo
          mediaContext={mediaContext}
          referrerPolicy="no-referrer"
          src={videoUrl}
          theme={theme}
        />
        <ManagedTopicContentVideo mediaContext={mediaContext} referrerPolicy="origin" src={videoUrl} theme={theme} />
      </>
    );

    await waitFor(() => expect(videoCalls(videoUrl)).toHaveLength(2));
    expect(videoCalls(videoUrl).map((source) => source.headers?.Referer)).toEqual(
      expect.arrayContaining([undefined, 'https://www.v2ex.com/'])
    );
  });

  it.each(['error', 'timeout'])('reloads a played video on manual retry after %s (TOPIC-02)', (failure) =>
    withFakeMediaTimers(async () => {
      readyMedia(90);
      const videoUrl = 'https://cdn.example.com/no-auto-retry.mp4';
      const screen = await renderMediaRow('video-row', <NodeSeekVideo src={videoUrl} />);
      const player = await preparedPlayer();
      await act(() => player.play());
      player.currentTime = 17;
      mockVideoStatus = failure === 'error' ? 'error' : 'loading';
      await act(() => {
        player.status = mockVideoStatus;
        player.emit('statusChange', { status: player.status });
      });
      if (failure === 'timeout') await advanceMediaTimers(30_001);
      const retry = screen.getByLabelText('视频加载失败，点按重试');
      expectCalledOnce({ release: player.release, mockReleaseReadNetworkGeneration });
      if (failure === 'timeout') await rotateNodeSeekRuntime();
      const recoveryGeneration = currentReadNetworkRuntimeGeneration();
      expect(videoCalls(videoUrl)).toHaveLength(1);
      readyMedia(90);
      await fireEvent.press(retry);
      await waitForSources(2);
      expect(videoCalls(videoUrl)[1]).toMatchObject({
        headers: { 'X-WZ-Read-Network-Generation': String(recoveryGeneration) }
      });
      expect(replacedPlayer(1)).not.toBe(player);
      expect(replacedPlayer(1).currentTime).toBe(17);
      expect(screen.queryByText('视频加载失败')).toBeNull();
    })
  );

  it('lets Expo release an unmounted native player without later shared-object access', async () => {
    const videoUrl = 'https://cdn.example.com/unmount.mp4';
    readyMedia(120);
    const screen = await render(<TopicVideo source="yaohuo" id="unmount" src={videoUrl} />, {
      wrapper: MediaViewportRow
    });
    const player = await preparedPlayer();
    await act(() => player.play());
    player.currentTime = 12;
    await screen.unmount();
    expectCalledOnce({ release: player.release, mockReleaseReadNetworkGeneration });
    expect(player.release.mock.invocationCallOrder[0]).toBeLessThan(
      mockReleaseReadNetworkGeneration.mock.invocationCallOrder[0]
    );
    expect(mockReleasedVideoPlayerAccesses).toBe(0);
  });

  const browserSticker = 'https://www.nodeseek.com/static/image/sticker/other/13.webm';
  const stickerStops = [
    { reason: 'moving into the prefetch area', gate: { visibleRowKeys: [] } },
    { reason: 'leaving the media window', gate: { visibleRowKeys: [], viewportRowKeys: [] } },
    { reason: 'opening the image preview', gate: { paused: true } },
    { reason: 'leaving the active route', gate: { active: false } }
  ] as const;

  describe('native WebM stickers', () => {
    let available: jest.SpiedFunction<typeof UIManager.hasViewManagerConfig>;
    beforeEach(() => {
      available = jest.spyOn(UIManager, 'hasViewManagerConfig').mockImplementation((name) => name === 'WzWebmSticker');
    });
    afterEach(() => available.mockRestore());
    it.each(stickerStops)('plays a native sticker only while eligible, including after $reason', async ({ gate }) => {
      const row = (stopped: boolean) => (
        <MediaViewportRow rowKey="reply" {...(stopped ? gate : {})}>
          <View testID="retained-sticker-row">
            <NodeSeekVideoStickerHarness />
          </View>
        </MediaViewportRow>
      );
      const view = await render(row(false));
      const retainedRow = view.getByTestId('retained-sticker-row');
      const sticker = () => view.getByTestId(/^topic-native-sticker-/);
      await displayImage(videoStickerFallbackUrl);
      await fireEvent(sticker(), 'stickerReady');
      expect(sticker().props.playing).toBe(true);
      const oldReady = sticker().props.onStickerReady;
      const oldUnsupported = sticker().props.onStickerUnsupported;

      await view.rerender(row(true));
      expect(view.getByTestId('retained-sticker-row')).toBe(retainedRow);
      const held = view.queryAllByTestId(/^topic-native-sticker-/);
      expect(held.filter((item) => item.props.playing)).toHaveLength(0);
      if ('viewportRowKeys' in gate) expect(held).toHaveLength(0);

      await view.rerender(row(false));
      if ('viewportRowKeys' in gate) {
        await act(() => {
          oldReady();
          oldUnsupported();
        });
        expect(sticker().props.playing).toBe(false);
      }
      await fireEvent(sticker(), 'stickerReady');
      expect(sticker().props.playing).toBe(true);
      await view.unmount();
    });
    it('prepares a nearby native sticker but starts playback only once the visible row stops moving', async () =>
      withFakeMediaTimers(async () => {
        const { view, move, show } = await renderScrollingStickers(
          <NodeSeekVideoStickerHarness src={browserSticker} />
        );
        const native = view.getByTestId(/^topic-native-sticker-/);
        await fireEvent(native, 'stickerReady');
        await advanceMediaTimers(400);
        expect(native.props.playing).toBe(false);
        await move();
        await show('visible');
        await advanceMediaTimers(45);
        await move();
        await advanceMediaTimers(45);
        expect(native.props.playing).toBe(false);
        await show('paused');
        await advanceMediaTimers(100);
        expect(native.props.playing).toBe(false);
        await move();
        await show('visible');
        await advanceMediaTimers(90);
        expect(native.props.playing).toBe(true);
        await move();
        expect(view.getByTestId(/^topic-native-sticker-/)).toBe(native);
        expect(native.props.playing).toBe(true);
        expect(videoStickerWebViews()).toHaveLength(0);
        await advanceMediaTimers(320);
        expect(videoStickerWebViews()).toHaveLength(1);
        await view.unmount();
      }));

    it('drops a prepared sticker outside the window and defers browser fallback until a real stop', async () =>
      withFakeMediaTimers(async () => {
        const { view, move, show } = await renderScrollingStickers();
        const first = view.getByTestId(/^topic-native-sticker-/);
        const stale = first.props.onStickerUnsupported;
        await fireEvent(first, 'stickerReady');
        await show('outside');
        expect(view.queryByTestId(/^topic-native-sticker-/)).toBeNull();
        await act(() => stale());
        await show('nearby');
        const next = view.getByTestId(/^topic-native-sticker-/);
        await act(() => stale());
        expect(view.getByTestId(/^topic-native-sticker-/)).toBe(next);
        await fireEvent(next, 'stickerUnsupported');
        await advanceMediaTimers(320);
        expect(videoStickerWebViews()).toHaveLength(0);
        await move();
        await show('visible');
        await advanceMediaTimers(200);
        expect(videoStickerWebViews()).toHaveLength(0);
        await advanceMediaTimers(120);
        expect(videoStickerWebViews()).toHaveLength(1);
        await view.unmount();
      }));

    it('bounds prepared sticker views and makes room for a newly visible image', async () => {
      const nearby = ['next', 'farther', 'behind'];
      const rows = [
        ...nearby.map((rowKey) => ({
          rowKey,
          content: [0, 1, 2].map((index) => <NodeSeekVideoStickerHarness key={index} />)
        })),
        { rowKey: 'incoming', content: <NodeSeekImageStickerHarness src={trailingStickerUrl} /> }
      ];
      const tree = (visible: string[], viewport = visible) => (
        <MediaCoordinatorRows rows={rows} visibleRowKeys={visible} viewportRowKeys={viewport} />
      );
      const view = await render(tree([], nearby));
      const stickers = () => view.queryAllByTestId(/^topic-native-sticker-/);
      // All nine copies share one preview URL and one clip URL. Each can prepare only after its predecessor.
      for (let i = 0; i < 9; i++) await displayImage(videoStickerFallbackUrl);
      expect(view.getAllByTestId('expo-image')).toHaveLength(9);
      for (let i = 0; i < 8; i++) {
        expect(stickers()).toHaveLength(i + 1);
        await fireEvent(stickers()[i]!, 'stickerReady');
      }
      expect(stickers()).toHaveLength(8);
      expect(stickers().every((item) => !item.props.playing)).toBe(true);
      const first = stickers()[0];
      expect(imageWasRendered(trailingStickerUrl)).toBe(false);

      await view.rerender(tree(['incoming'], ['incoming', ...nearby]));
      expect(view.getAllByTestId('expo-image')).toHaveLength(10);
      expect(stickers()).toHaveLength(7);
      await displayImage(trailingStickerUrl);
      expect(stickers()).toHaveLength(8);

      await view.rerender(tree(['next']));
      expect(stickers()).toHaveLength(3);
      expect(stickers()[0]).toBe(first);
      expect(stickers().every((item) => item.props.playing)).toBe(true);
      await view.unmount();
    });

    it('reuses the same native sticker source while each reply has its own playback and lifetime', async () => {
      const rows = (keys: string[], visible: string[]) => (
        <MediaCoordinatorRows
          rows={keys.map((rowKey) => ({ rowKey, content: <NodeSeekVideoStickerHarness /> }))}
          visibleRowKeys={visible}
        />
      );
      const keys = ['one', 'two', 'three'];
      const view = await render(rows(keys, ['one', 'two']));
      const animations = () => view.getAllByTestId(/^topic-native-sticker-/);
      for (let i = 0; i < keys.length; i++) {
        await waitFor(() => expect(animations()).toHaveLength(i + 1));
        await fireEvent(animations()[i]!, 'stickerReady');
      }
      const [first, second, third] = animations();
      expect(second!.props.source).toEqual(first!.props.source);
      expect(third!.props.source).toEqual(first!.props.source);
      expect(animations().map((row) => row.props.playing)).toEqual([true, true, false]);
      await view.rerender(rows(['two', 'three'], ['two', 'three']));
      expect(animations()[0]).toBe(second);
      expect(animations()[1]).toBe(third);
      expect(animations().map((row) => row.props.playing)).toEqual([true, true]);
      expect(videoStickerWebViews()).toHaveLength(0);
      await view.unmount();
    });

    it('plays a supported transparent sticker natively and releases its media slot on the first frame', async () => {
      const view = await renderBeforeTrailingSticker(<NodeSeekVideoStickerHarness />, 'native-sticker');
      await displayImage(videoStickerFallbackUrl);
      const animation = view.getByTestId(/^topic-native-sticker-/);
      expect(animation.props.source.uri).toBe('https://www.nodeseek.com/static/image/sticker/emoji/13.webm');
      expect(animation.props.source.headers.Accept).toContain('video/webm');
      expect(imageWasRendered(trailingStickerUrl)).toBe(false);
      await fireEvent(animation, 'stickerReady');
      await waitFor(() => expect(imageWasRendered(trailingStickerUrl)).toBe(true));
      expect(view.getByTestId(/^topic-native-sticker-/)).toBe(animation);
      expectNoCalls({ mockWebView, mockReplaceMediaSource });
    });

    it('sends other sticker paths directly to Chromium even when the native decoder is available', async () => {
      const view = await render(<NodeSeekVideoStickerHarness src={browserSticker} />);
      expect(view.queryByTestId(/^topic-native-sticker-/)).toBeNull();
      expect(videoStickerWebViews()).toHaveLength(1);
    });

    it('keeps the preview and switches to Chromium if the native sticker decoder declines the clip', async () => {
      const view = await render(<NodeSeekVideoStickerHarness />);
      const preview = latestImageProps(videoStickerFallbackUrl);
      const native = view.getByTestId(/^topic-native-sticker-/);
      const staleReady = native.props.onStickerReady;
      await fireEvent(native, 'stickerUnsupported');
      expect(view.queryByTestId(/^topic-native-sticker-/)).toBeNull();
      expect(latestImageProps(videoStickerFallbackUrl).source).toBe(preview.source);
      await act(() => staleReady());
      expect(flatStyle(videoStickerWebViews().at(-1)!)).toMatchObject({ opacity: 0 });
      await act(() =>
        videoStickerWebViews()
          .at(-1)!
          .onMessage?.({ nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } })
      );
      expect(flatStyle(videoStickerWebViews().at(-1)!)).toMatchObject({ opacity: 1 });
    });
  });
  it.each(stickerStops)('restores the browser sticker from a fresh first frame after $reason', async ({ gate }) =>
    withMockWebView(async () => {
      const row = (stopped: boolean) => (
        <MediaViewportRow rowKey="reply" {...(stopped ? gate : {})}>
          <View testID="retained-sticker-row">
            <NodeSeekVideoStickerHarness src={browserSticker} />
          </View>
        </MediaViewportRow>
      );
      const view = await render(row(false));
      const retainedRow = view.getByTestId('retained-sticker-row');
      const sticker = () => view.getByTestId(/^topic-video-sticker-/);
      const ready = { nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } };
      await displayImage(videoStickerFallbackUrl);
      await fireEvent(sticker(), 'message', ready);
      expect(flatStyle(sticker()).opacity).toBe(1);
      const oldMessage = sticker().props.onMessage;

      await view.rerender(row(true));
      expect(view.getByTestId('retained-sticker-row')).toBe(retainedRow);
      expect(view.queryAllByTestId(/^topic-video-sticker-/)).toHaveLength(0);

      await view.rerender(row(false));
      await act(() => oldMessage(ready));
      expect(flatStyle(sticker()).opacity).toBe(0);
      await fireEvent(sticker(), 'message', ready);
      expect(flatStyle(sticker()).opacity).toBe(1);
      await view.unmount();
    })
  );

  it('releases a browser-only sticker without a poster outside the media window', async () =>
    withMockWebView(async () => {
      const row = (inside: boolean) => (
        <MediaViewportRow rowKey="reply" visibleRowKeys={[]} viewportRowKeys={inside ? ['reply'] : []}>
          <NodeSeekVideoStickerHarness preview={false} />
        </MediaViewportRow>
      );
      const view = await render(row(true));
      const sticker = () => view.getByTestId(/^topic-video-sticker-/);
      await fireEvent(sticker(), 'message', { nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } });
      expect(flatStyle(sticker()).opacity).toBe(1);
      await view.rerender(row(false));
      expect(view.queryAllByTestId(/^topic-video-sticker-/)).toHaveLength(0);
      await view.rerender(row(true));
      expect(flatStyle(sticker()).opacity).toBe(0);
    }));

  it.each(['', '微笑'])('exposes the video sticker label to screen readers with title "%s"', async (title) => {
    const screen = await render(
      <NodeSeekCustomMediaHarness
        rendererKey={FORUM_VIDEO_STICKER_TAG}
        attributes={{
          title,
          src: 'https://www.nodeseek.com/static/image/sticker/emoji/13.webm',
          'data-fallback-src': videoStickerFallbackUrl
        }}
      />
    );
    expect(screen.getByRole('image', { name: title || '表情' })).toBeTruthy();
  });

  it('renders transparent NodeSeek video stickers in Chromium without native player churn', async () => {
    const screen = await render(<NodeSeekVideoStickerHarness />);

    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
    expect(latestImageProps(videoStickerFallbackUrl).source?.uri).toBe(videoStickerFallbackUrl);
    expect(mockWebView).toHaveBeenCalledTimes(1);
    const firstWebViewProps = webViewCalls()[0]!;
    expect(firstWebViewProps.mediaPlaybackRequiresUserAction).toBe(false);
    expect(firstWebViewProps.thirdPartyCookiesEnabled).toBe(false);
    expect(firstWebViewProps.source).toMatchObject({
      baseUrl: 'https://www.nodeseek.com/',
      html: expect.stringContaining('https://www.nodeseek.com/static/image/sticker/emoji/13.webm')
    });
    expect(flatStyle(firstWebViewProps)).toMatchObject({ backgroundColor: 'transparent', opacity: 0 });

    await act(() => firstWebViewProps.onMessage?.({ nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } }));
    const readyWebViewProps = webViewCalls().at(-1)!;
    expect(readyWebViewProps.source).toBe(firstWebViewProps.source);
    expect(flatStyle(readyWebViewProps)).toMatchObject({ backgroundColor: 'transparent', opacity: 1 });

    await screen.rerender(<NodeSeekVideoStickerHarness />);
    expect(mockReplaceMediaSource).not.toHaveBeenCalled();
    expect(webViewCalls().at(-1)?.source).toBe(firstWebViewProps.source);
  });

  it('sizes image stickers from decoded dimensions instead of folder guesses', async () => {
    const rectangularUrl = 'https://www.nodeseek.com/static/image/sticker/xhj/003.png';
    const squareUrl = 'https://www.nodeseek.com/static/image/sticker/xhj/015.gif';
    const screen = await render(<NodeSeekImageStickerHarness src={rectangularUrl} />);

    await act(() =>
      latestImageProps(rectangularUrl).onLoad?.(pngLoadEvent(rectangularUrl, 'none', { height: 48, width: 57 }))
    );
    expect(flatStyle(latestImageProps(rectangularUrl))).toMatchObject({ height: 48, width: 57 });

    await screen.rerender(<NodeSeekImageStickerHarness src={squareUrl} />);
    await act(() =>
      latestImageProps(squareUrl).onLoad?.({
        cacheType: 'none',
        source: { height: 82, mediaType: 'image/gif', url: squareUrl, width: 82 }
      })
    );
    expect(flatStyle(latestImageProps(squareUrl))).toMatchObject({ height: 82, width: 82 });

    await screen.unmount();
    await render(<NodeSeekImageStickerHarness src={squareUrl} />);
    expect(flatStyle(latestImageProps(squareUrl))).toMatchObject({ height: 82, width: 82 });
  });

  it('keeps sticker rows inside the local content width and preserves the page fallback', async () => {
    const stickerUrl = 'https://cdn.example.com/table-sticker.png';
    const screen = await render(<NodeSeekImageStickerHarness contentWidth={140} src={stickerUrl} stickerRow />);

    expect(flatStyle(latestImageProps(stickerUrl))).toMatchObject({ height: 77, width: 77 });
    await screen.rerender(<NodeSeekImageStickerHarness src={stickerUrl} stickerRow />);
    expect(flatStyle(latestImageProps(stickerUrl))).toMatchObject({ height: 100, width: 100 });
  });

  it('isolates sticker dimensions and recycling by final Referer', async () => {
    const sharedUrl = 'https://cdn.example.com/shared-sticker.png';
    const mediaReferrer = { documentUrl: 'https://www.nodeseek.com/post-859086-1' } as const;
    const first = await render(
      <NodeSeekImageStickerHarness mediaReferrer={mediaReferrer} referrerPolicy="no-referrer" src={sharedUrl} />
    );
    const firstProps = latestImageProps(sharedUrl);
    await act(() => firstProps.onLoad?.(pngLoadEvent(sharedUrl, 'none', { height: 48, width: 57 })));
    await first.unmount();

    await render(<NodeSeekImageStickerHarness mediaReferrer={mediaReferrer} referrerPolicy="origin" src={sharedUrl} />);
    const secondProps = latestImageProps(sharedUrl);
    expect(flatStyle(secondProps)).toMatchObject({ height: 48, width: 48 });
    expect(secondProps.recyclingKey).not.toBe(firstProps.recyclingKey);
  });

  it('rebuilds the native-managed video source when the media epoch changes', async () => {
    const videoUrl = 'https://yaohuo.me/media/private-topic.mp4';
    function Video({ identity }: { identity: string }) {
      const { htmlRenderers } = useHtmlRenderingController(htmlRenderingControllerProps(identity));
      const Renderer = htmlRenderers[FORUM_VIDEO_TAG] as React.ComponentType<{ tnode: object }>;
      return (
        <MediaViewportRow rowKey="video">
          <Renderer tnode={{ attributes: { src: videoUrl } }} />
        </MediaViewportRow>
      );
    }
    const view = await render(<Video identity="yaohuo:1" />, { wrapper: AuthenticatedMedia });
    await waitForSources();
    const identity = () => videoCalls(videoUrl).at(-1)?.headers?.['X-WZ-Forum-Media-Identity'];
    const first = identity();
    expect(first).toEqual(expect.stringMatching(/\S/));
    expectLastMediaSource({ uri: videoUrl, headers: { 'X-WZ-Forum-Media-Source': 'yaohuo' } });
    expect(videoCalls(videoUrl).at(-1)?.headers).not.toHaveProperty('Cookie');
    await view.rerender(<Video identity="yaohuo:2" />);
    await waitForSources(2);
    expect(identity()).toEqual(expect.stringMatching(/\S/));
    expect(identity()).not.toBe(first);
  });

  it('ignores a stale image failure after the request headers change', async () => {
    mockSourceHeaders = { Cookie: 'session=one' };
    const screen = await renderImageHarness();
    const staleImageProps = latestImageProps(imageUrl);

    mockSourceHeaders = { Cookie: 'session=two' };
    await screen.rerender(<TopicImageHarness />);
    const currentImageProps = latestImageProps(imageUrl);
    await failImage(staleImageProps, 'old request failed');

    expect(progressBarCount(screen)).toBe(1);
    expect(screen.queryByText('测试图片')).toBeNull();
    expect(currentImageProps.source?.headers).toMatchObject({ Cookie: 'session=two' });
    expect(fetchSvgDocument).not.toHaveBeenCalled();
  });

  const longImage = { dimensions: { height: 5_000, width: 1_000 }, expected: { height: 1_600, width: 320 } };
  const viewportImages = [
    { name: 'narrow portrait', dimensions: { height: 500, width: 109 }, expected: { height: 500, width: 109 } },
    { name: 'small landscape', dimensions: { height: 90, width: 160 }, expected: { height: 90, width: 160 } },
    { name: 'wide landscape', dimensions: { height: 900, width: 1_600 }, expected: { height: 180, width: 320 } }
  ];

  it('keeps decoded long-image geometry when its media lease is revoked before passive effects', async () => {
    const longImageUrl = 'https://img.example.com/lease-race-long-image.png';
    const lease = leaseImage('long-image-row', longImageUrl, '长图');
    const screen = await render(lease.image);
    const imageProps = latestImageProps(longImageUrl);

    await act(() => {
      imageProps.onLoad?.(pngLoadEvent(longImageUrl, 'memory', longImage.dimensions));
      expect(cachedImageDisplayDimensions(String(imageProps.source?.cacheKey))).toEqual(longImage.dimensions);
      lease.setActive(false);
    });

    const idle = screen.getByTestId('topic-image-idle');
    expect(flatStyle(idle.parent!)).toMatchObject({ justifyContent: 'flex-start' });
    expect(flatStyle(idle)).toMatchObject(longImage.expected);
  });

  it.each(viewportImages)('keeps $name pixels and geometry stable across viewport oscillation', async (testCase) => {
    const imageUrl = `https://img.example.com/${testCase.name.replace(' ', '-')}.png`;
    const lease = leaseImage('recycled-image-row', imageUrl, testCase.name);
    const screen = await render(lease.image);

    await loadAndDisplayImage(latestImageProps(imageUrl), testCase.dimensions, 'memory');
    expect(frameStyle(screen)).toMatchObject(testCase.expected);

    const recyclingKey = latestImageProps(imageUrl).recyclingKey;
    for (const active of [false, true]) {
      await act(() => lease.setActive(active));
      expect(screen.queryByTestId('topic-image-idle')).toBeNull();
      expect(frameStyle(screen)).toMatchObject(testCase.expected);
      expect(latestImageProps(imageUrl).recyclingKey).toBe(recyclingKey);
    }
  });

  it('lays out the header once without completing, caching, or restarting the download', async () => {
    const src = 'https://img.example.com/tall-header.png';
    const screen = await renderImageHarness({ attributes: { src } });
    const initial = latestImageProps(src);
    const headers = initial.source?.headers;
    await reportImageDimensions(headers, 20, 80, 'other-session');
    await reportImageDimensions(headers, 0, 8);
    expect(mockFlashListLayout).not.toHaveBeenCalled();
    await reportImageDimensions(headers, 1000, 5000);
    expect(frameStyle(screen)).toMatchObject(longImage.expected);
    expect(progressBarCount(screen)).toBe(1);
    expect(cachedImageDisplayDimensions(String(initial.source?.cacheKey))).toBeUndefined();
    const pending = latestImageProps(src);
    expect(StyleSheet.flatten(pending.style)).toEqual(StyleSheet.flatten(initial.style));
    expect(pending.source).toBe(initial.source);
    expect(pending.recyclingKey).toBe(initial.recyclingKey);
    await loadAndDisplayImage(pending, longImage.dimensions);
    await reportImageDimensions(headers, 200, 100);
    expect(frameStyle(screen)).toMatchObject(longImage.expected);
    expect(mockFlashListLayout).toHaveBeenCalledTimes(1);
    expect(progressBarCount(screen)).toBe(0);
  });

  it('corrects a provisional aspect ratio when the decoder returns a different orientation', async () => {
    const src = 'https://img.example.com/rotated-header.jpg';
    const screen = await renderImageHarness({ attributes: { src } });
    const { headers } = latestImageProps(src).source!;
    await reportImageDimensions(headers, 600, 400);
    expect(frameStyle(screen).height).toBe(Math.round((320 * 400) / 600));
    await loadAndDisplayImage(latestImageProps(src), { width: 400, height: 600 });
    expect(frameStyle(screen)).toMatchObject({ height: 480, width: 320 });
  });

  it('updates both mounted rows when the same image establishes its natural height', async () => {
    const url = 'https://img.example.com/mounted-duplicate-natural-height.png';
    const attributes = { alt: '长图', src: url };
    const first = await renderImageHarness({ attributes });
    const firstLoad = latestImageProps(url);
    const second = await renderImageHarness({ attributes });
    const secondLoad = latestImageProps(url);

    await loadAndDisplayImage(firstLoad, longImage.dimensions);
    expect(frameStyle(second)).toMatchObject({ height: 48 });
    mockFlashListLayout.mockClear();

    await loadAndDisplayImage(secondLoad, longImage.dimensions);
    expect(frameStyle(second)).toMatchObject({ height: 1_600 });
    expect(mockFlashListLayout).toHaveBeenCalledTimes(1);
    expect(frameStyle(first)).toMatchObject({ height: 1_600 });
  });

  it('isolates natural geometry and one layout commit per image identity', async () => {
    const images = [{ name: 'long', ...longImage }, ...viewportImages].map(({ name, ...size }) => ({
      ...size,
      url: `https://img.example.com/reg-topic-114-${name.split(' ')[0]}.png`
    }));
    const renderImages = () => (
      <>
        {images.map(({ url }) => (
          <TopicImageHarness key={url} attributes={{ alt: url, src: url }} originalImageUpgradeEnabled={false} />
        ))}
      </>
    );
    const firstScreen = await render(renderImages());
    const recyclingKeys = new Map(images.map(({ url }) => [url, latestImageProps(url).recyclingKey]));
    const expectedFrames = images.map(() => ({ height: 48, width: 320 }));

    for (const [step, index] of [2, 0, 3, 1].entries()) {
      const image = images[index]!;
      await loadAndDisplayImage(latestImageProps(image.url), image.dimensions, 'memory');
      expectedFrames[index] = image.expected;

      expect(mockFlashListLayout).toHaveBeenCalledTimes(step + 1);
      firstScreen.getAllByTestId('topic-image-frame').forEach((frame, frameIndex) => {
        expect(flatStyle(frame)).toMatchObject(expectedFrames[frameIndex]);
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
      expect(flatStyle(frame)).toMatchObject(images[index]!.expected);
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
    const screen = await renderImageHarness();
    await failImage(imageUrl, 'decode failed');

    await waitFor(() => expect(screen.getByText('测试图片')).toBeTruthy());
    expect(progressBarCount(screen)).toBe(0);
    expect(screen.queryByTestId('expo-image')).toBeNull();
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({ phase: 'finish', outcome: 'failure', imageFailure: 'decode_error' })
    );
  });

  it('gives each stalled body-image attempt one 30 second no-progress budget', async () =>
    withFakeMediaTimers(async () => {
      const recordedEvents = captureDiagnosticEvents();
      const timeoutImageUrl = 'https://img.example.com/stalled-body-image.png';
      const diagnostics = mediaDiagnostics('yaohuo', 'topic-timeout-test');
      const screen = await renderImageInRow(
        'timeout-row',
        { attributes: { alt: '超时图片', src: timeoutImageUrl } },
        diagnostics
      );
      const stalledImageProps = latestImageProps(timeoutImageUrl);

      expect(progressBarCount(screen)).toBe(1);
      expect(frameStyle(screen)).toMatchObject({ height: 48, width: 320 });
      await advanceMediaTimers(60_000);
      expect(progressBarCount(screen)).toBe(0);
      expect(screen.getByText('图片加载失败，点按重试')).toBeTruthy();
      expect(screen.queryByTestId('expo-image')).toBeNull();
      await act(() => stalledImageProps.onLoad?.(pngLoadEvent(timeoutImageUrl, 'none', { height: 400, width: 1_600 })));
      const retry = screen.getByLabelText('图片加载失败，点按重试');
      expect(flatStyle(retry.parent!)).toMatchObject({ justifyContent: 'flex-start' });
      expect(flatStyle(retry)).toMatchObject({ height: 48, width: 320 });
      expect(screen.getByText('图片加载失败，点按重试')).toBeTruthy();
      await screen.unmount();
      expectDiagnosticFinish(diagnostics.onDiagnosticFinish, { retryCount: 1, timeoutCount: 2, timerHighWater: 1 });
      const budgetEvents = recordedEvents.filter((event) => event.operation === 'image-budget');
      expect(budgetEvents).toHaveLength(2);
      expect(budgetEvents.every((event) => event.imageFailure === 'timeout' && event.timeoutMs === 30_000)).toBe(true);
      expect(budgetEvents[0]!.mediaRef).toMatch(/^media-\d+$/);
      expect(new Set(budgetEvents.map((event) => event.mediaRef)).size).toBe(1);
      expect(JSON.stringify(recordedEvents)).not.toContain(timeoutImageUrl);
    }));

  it.each(['decoding', 'reappearing', 'paused'] as const)(
    'plays a natively decoded animated SVG only after the drag ends or the topic leaves (%s)',
    async (during) =>
      withFakeMediaTimers(async () =>
        withMockWebView(async () => {
          const url = 'https://img.example.com/without-extension';
          const svg =
            '<svg xmlns="http://www.w3.org/2000/svg"><style>@keyframes blink{to{opacity:0}}rect{animation:blink 2s infinite}</style><rect width="5" height="5"/></svg>';
          const row = (visible = true, paused = false) => (
            <MediaViewportRow rowKey="body" visibleRowKeys={visible ? ['body'] : []} paused={paused}>
              <MediaScrollProbe />
              <TopicImageHarness attributes={{ src: url }} />
            </MediaViewportRow>
          );
          const view = await render(row(), { wrapper: AuthenticatedMedia });
          const image = latestImageProps(url);
          const player = () => view.queryByTestId('compatible-svg-document-view');
          const drag = (event: 'touchStart' | 'touchMove' | 'touchEnd') =>
            fireEvent(view.getByTestId('media-scroll'), event);
          if (during === 'decoding') await drag('touchStart');
          await drag('touchMove');
          await loadAndDisplayNativeSvg(image, 240, svg);
          await advanceMediaTimers(180);
          expect(player()).toBeNull();
          await advanceMediaTimers(350);
          if (during === 'decoding') {
            expect(player()).toBeNull();
            await drag('touchEnd');
            await advanceMediaTimers(350);
          }
          expect(player()?.props.source.html).toContain(Buffer.from(svg).toString('base64'));
          const ready = player()?.props.source.html.match(/wz-svg-ready:\d+/)?.[0];
          await fireEvent(view.getByTestId('compatible-svg-document-view'), 'message', {
            nativeEvent: { data: ready }
          });
          expect(flatStyle(latestImageProps(url)).opacity).toBe(0);
          expect(latestImageProps(url)).toMatchObject({ nativeID: transitionTargets.topicSvgPoster });
          const overlay = view.getByTestId('compatible-svg-document-container').parent!;
          expect(overlay.props).toMatchObject({ nativeID: transitionTargets.topicSvgOverlay, collapsable: false });
          if (during === 'reappearing') await drag('touchStart');
          await drag('touchMove');
          expect(flatStyle(latestImageProps(url)).opacity).not.toBe(0);
          expect(latestImageProps(url)).not.toMatchObject({ nativeID: transitionTargets.topicSvgPoster });
          expect(overlay.props.nativeID).toBeUndefined();
          expect(player()).toBeNull();
          await view.rerender(row(false));
          await advanceMediaTimers(450);
          expect(player()).toBeNull();
          await view.rerender(row());
          await advanceMediaTimers(450);
          if (during === 'reappearing') {
            expect(player()).toBeNull();
            await drag('touchEnd');
            await advanceMediaTimers(350);
          }
          expect(player()).toBeTruthy();
          if (during === 'paused') await drag('touchStart');
          await view.rerender(row(true, true));
          expect(player()).toBeNull();
          await view.rerender(row());
          await advanceMediaTimers(450);
          await fireEvent(view.getByTestId('compatible-svg-document-view'), 'renderProcessGone', {
            nativeEvent: { didCrash: true }
          });
          await advanceMediaTimers(450);
          expect(player()).toBeNull();
          expect(flatStyle(latestImageProps(url)).opacity).not.toBe(0);
          expect(mockRenderSvgPoster).not.toHaveBeenCalled();
        })
      )
  );

  it('keeps a displayed native SVG when sharing caches a poster for the next load', async () =>
    withMockWebView(async () => {
      fetchSvgDocument.mockResolvedValue(svgResponse(animatedSvg));
      const url = 'https://images.example.com/shared-native-drawing.svg';
      const row = (paused = false) => (
        <MediaViewportRow rowKey="body" visibleRowKeys={['body']} paused={paused}>
          <TopicImageHarness attributes={{ src: url }} />
        </MediaViewportRow>
      );
      const view = await render(row(), { wrapper: AuthenticatedMedia });
      const image = latestImageProps(url);
      await loadAndDisplayNativeSvg(image, 180);
      expect(progressBarCount(view)).toBe(0);

      await view.rerender(row(true));
      const artifact = await recoverCompatibleSvgArtifact(image.source!);
      expect(artifact?.posterSource.uri).toBe(svgPosterUrl);
      await view.rerender(row());
      expect(progressBarCount(view)).toBe(0);
      expect(latestImageProps().source?.uri).toBe(url);
      await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());

      await view.unmount();
      const next = await render(row(), { wrapper: AuthenticatedMedia });
      await loadAndDisplayImage(latestImageProps(svgPosterUrl));
      expect(progressBarCount(next)).toBe(0);
      expect(fetchSvgDocument).toHaveBeenCalledTimes(1);
    }));

  it('can play a recovered animated SVG without fetching it again or replacing its poster', async () =>
    withMockWebView(async () => {
      fetchSvgDocument.mockResolvedValue(svgResponse(animatedSvg));
      const url = 'https://images.example.com/recovered-drawing.svg';
      const view = await renderImageInRow('recovered-animation', { attributes: { src: url } });
      await failImage(url, 'unsupported by AndroidSVG');
      const poster = await waitFor(() => latestImageProps(svgPosterUrl));
      const node = view.getByTestId('expo-image');
      await loadAndDisplayImage(poster);
      const player = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      expect(player.props.source.html).toContain(Buffer.from(animatedSvg).toString('base64'));
      const ready = player.props.source.html.match(/wz-svg-ready:\d+/)?.[0];
      expect(ready).toBeDefined();
      await fireEvent(player, 'message', { nativeEvent: { data: ready } });
      expect(fetchSvgDocument).toHaveBeenCalledTimes(1);
      expectImagePreserved(view, node, poster);
    }));

  it('renders a Chromium poster after Android rejects an SVG response', async () => {
    const svgImageUrl = 'https://img.example.com/dynamic-report.png';
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text><a href="https://example.com"><tspan>report</tspan></a></text></svg>';
    fetchSvgDocument.mockResolvedValue(svgResponse(svg));
    const onOpenImagePreview = jest.fn();
    const screen = await renderImageHarness({
      attributes: { alt: '测试图片', src: svgImageUrl },
      onOpenImagePreview
    });

    await failImage(svgImageUrl, 'Cannot load SVG from stream');

    await waitFor(() => expect(latestImageProps(svgPosterUrl)).toBeTruthy());
    expect(progressBarCount(screen)).toBe(1);
    await loadAndDisplayImage(latestImageProps(svgPosterUrl), reportSize);
    await fireEvent.press(screen.getByLabelText('测试图片'));
    const encodedSvg = String(mockRenderSvgPoster.mock.calls.at(-1)?.[0] || '');
    expect(Buffer.from(encodedSvg, 'base64').toString('utf8')).toBe(svg);
    expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1);
    expect(onOpenImagePreview).toHaveBeenCalledWith(svgImageUrl, reportSize, svgPosterUrl, undefined, undefined);
    expect(progressBarCount(screen)).toBe(0);
    expect(screen.queryByText('测试图片')).toBeNull();
    expect(fetchSvgDocument).toHaveBeenCalledTimes(1);
  });

  it('releases an in-flight SVG recovery when its body image unmounts', async () => {
    const { promise, resolve } = pendingSvgResponse();
    fetchSvgDocument.mockReturnValue(promise);
    const recordedEvents = captureDiagnosticEvents();
    const svgImageUrl = 'https://img.example.com/pending-complex.svg';
    const screen = await renderImageHarness({ attributes: { alt: '测试图片', src: svgImageUrl } });
    await failImage(svgImageUrl, 'native SVG failure');
    await waitFor(() => expect(fetchSvgDocument).toHaveBeenCalledTimes(1));
    await screen.unmount();

    const terminalEvents = () => recordedEvents.filter((event) => event.phase === 'finish');
    expect(terminalEvents()).toHaveLength(1);
    await resolve();
    expect(mockRenderSvgPoster).not.toHaveBeenCalled();
    expect(terminalEvents()).toHaveLength(1);
  });

  it('stops an SVG recovery before poster work when its Topic route becomes inactive', async () => {
    const { promise, resolve } = pendingSvgResponse();
    fetchSvgDocument.mockReturnValue(promise);
    const svgImageUrl = 'https://img.example.com/inactive-route-complex.svg';
    const renderBody = (active: boolean) => (
      <MediaViewportRow rowKey="svg-row" active={active}>
        <TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} />
      </MediaViewportRow>
    );
    const screen = await render(renderBody(true));
    await failImage(svgImageUrl, 'native SVG failure');
    await waitFor(() => expect(fetchSvgDocument).toHaveBeenCalledTimes(1));

    await screen.rerender(renderBody(false));
    await resolve();

    expect(screen.getByTestId('topic-image-idle')).toBeTruthy();
    expect(mockRenderSvgPoster).not.toHaveBeenCalled();
  });

  it('releases the old SVG consumer when runtime rotation replaces its body attempt', async () => {
    const { promise, resolve } = pendingSvgResponse();
    fetchSvgDocument.mockReturnValue(promise);
    const svgImageUrl = 'https://img.example.com/replaced-attempt-complex.svg';
    await renderImageInRow(
      'svg-row',
      {
        attributes: { alt: '测试图片', src: svgImageUrl },
        mediaSessionIdentity: 'nodeseek:svg-attempt',
        topicSource: 'nodeseek'
      },
      { diagnosticSession: nodeSeekMediaSession('topic-svg-attempt-owner') }
    );
    const oldAttempt = latestImageProps(svgImageUrl);
    await failImage(oldAttempt, 'native SVG failure');
    await waitFor(() => expect(fetchSvgDocument).toHaveBeenCalledTimes(1));
    await rotateNodeSeekRuntime();
    expectImageRetry(svgImageUrl, oldAttempt);
    await resolve();

    expect(mockRenderSvgPoster).not.toHaveBeenCalled();
  });

  it('keeps ten complex body images out of the React WebView tree', async () => {
    fetchSvgDocument.mockResolvedValue(svgResponse(animatedSvg));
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
      .filter(([image]) => image.source?.uri?.startsWith('https://img.example.com/complex-'))
      .map(([image]) => image.onError);
    expect(nativeErrors).toHaveLength(10);

    await act(() => nativeErrors.forEach((onError) => onError?.({ error: 'native SVG failure' })));
    await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(10));

    expect(mockWebView).not.toHaveBeenCalled();
    expect(fetchSvgDocument).toHaveBeenCalledTimes(10);
  });

  it('rebuilds one evicted poster and then settles if the rebuilt file also fails', async () => {
    fetchSvgDocument.mockResolvedValue(svgResponse(animatedSvg));
    const svgImageUrl = 'https://img.example.com/evicted-complex-report.svg';
    const screen = await renderImageHarness({ attributes: { alt: '测试图片', src: svgImageUrl } });

    await failImage(svgImageUrl, 'native SVG failure');
    await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1));
    const firstPosterProps = latestImageProps(svgPosterUrl);

    await failImage(firstPosterProps, 'poster file was evicted');
    await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));
    const secondPosterProps = latestImageProps(svgPosterUrl);
    expect(firstPosterProps.source?.cacheKey).not.toBe(secondPosterProps.source?.cacheKey);
    expect(firstPosterProps.recyclingKey).not.toBe(secondPosterProps.recyclingKey);
    expect(fetchSvgDocument).toHaveBeenCalledTimes(1);

    await failImage(secondPosterProps, 'rebuilt poster still unreadable');
    await waitFor(() => expect(screen.getByText('测试图片')).toBeTruthy());
    expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2);
    expect(progressBarCount(screen)).toBe(0);
  });

  it('releases the late SVG consumer from the previous media epoch before poster work', async () => {
    const svgImageUrl = 'https://img.example.com/epoch-complex-report.svg';
    const pending = pendingSvgResponse();
    fetchSvgDocument.mockImplementationOnce(() => pending.promise).mockResolvedValueOnce(svgResponse());
    const screen = await renderImageHarness({
      attributes: { alt: '测试图片', src: svgImageUrl },
      mediaSessionIdentity: 'yaohuo:1'
    });
    const oldImageProps = latestImageProps(svgImageUrl);
    await failImage(oldImageProps, 'old native SVG failure');
    await waitFor(() => expect(fetchSvgDocument).toHaveBeenCalledTimes(1));

    await screen.rerender(
      <TopicImageHarness attributes={{ alt: '测试图片', src: svgImageUrl }} mediaSessionIdentity="yaohuo:2" />
    );
    const currentImageProps = latestImageProps(svgImageUrl);
    await failImage(currentImageProps, 'current native SVG failure');
    await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1));
    const poster = () => screen.getByTestId('expo-image').props.nativeID;
    await waitFor(() => expect(poster()).toMatch(/^file:\/\//));
    const currentPoster = poster();
    await pending.resolve();
    expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1);
    expect(poster()).toBe(currentPoster);
  });

  it('keeps inline emoji inside the native inline-view attachment without starting the block loader', async () => {
    const view = await renderImageHarness({ attributes: emojiAttributes('https://img.example.com/emoji.png') });

    expectNoCalls({ mockExpoImageProps, mockInlineImageGetSize });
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
      <MediaViewportRow rowKey="waiting-flow-row" paused={paused}>
        {image}
      </MediaViewportRow>
    );
    const view = await render(tree(true));

    expect(mockExpoImageProps).not.toHaveBeenCalled();
    expect(view.queryByTestId('topic-inline-image')).toBeNull();
    const idle = view.getByTestId('topic-image-idle');
    expect(flatStyle(idle.parent!)).toMatchObject({ marginBottom: 8, marginTop: 6 });
    expect(flatStyle(idle)).toMatchObject({ borderRadius: readerRadii.content, height: 48, width: 320 });

    await view.rerender(tree(false));
    expect(latestImageProps(attributes.src)).toMatchObject({ allowDownscaling: true, cachePolicy: 'disk' });
  });

  it('renders an ordinary flow GIF at its decoded size and keeps preview behavior', async () => {
    const src = 'https://pic2.ziyuan.wang/user/v2jun/2024/12/FpZEifxiFGs1BWtHjFsk5tJJNKSE_8b6f63437539d.gif';
    const onOpenImagePreview = jest.fn();
    const view = await renderImageHarness({
      attributes: { class: 'ubbimg', referrerpolicy: 'no-referrer', src },
      contentWidth: 320,
      onOpenImagePreview,
      rendererKey: INLINE_FORUM_IMAGE_TAG
    });

    expect(view.queryByText(src)).toBeNull();
    expect(frameStyle(view, 'topic-inline-image')).toMatchObject({ height: 20, width: 24 });
    await fireInlineLoad(view.getByTestId('topic-inline-image'), { height: 30, width: 30 }, src);

    expect(frameStyle(view, 'topic-inline-image')).toMatchObject({ height: 30, width: 34 });
    expect(frameStyle(view, 'topic-inline-image-attachment')).not.toMatchObject({ marginBottom: 8, marginTop: 6 });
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
    const compilation = compiledForumContent({ html: sanitized, role: 'opening', source: 'nodeseek' });
    const imageNode = compilation.rows
      .map((row) => ('html' in row ? parseForumContentHtml(row.html).querySelector('img') : null))
      .find(Boolean);
    const attributes = { ...(imageNode?.attributes || {}) };
    const onOpenImagePreview = jest.fn();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text>report</text></svg>';
    fetchSvgDocument.mockResolvedValue(svgResponse(svg));
    expect(sanitized).not.toContain('data-forum-inline-sized');
    expect(attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]).toBe('standalone');
    expect(compilation.previewImages).toEqual([expect.objectContaining({ source: svgImageUrl })]);
    const view = await renderImageHarness({
      attributes,
      contentWidth: 320,
      onOpenImagePreview,
      topicSource: 'nodeseek'
    });
    expect(flatStyle(view.getByLabelText('测试图片'))).toMatchObject({ marginBottom: 8, marginTop: 6 });
    expect(frameStyle(view)).toMatchObject({ borderRadius: readerRadii.content, height: 48, width: 320 });
    expect(latestImageProps(svgImageUrl)).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      contentFit: 'contain'
    });
    await failImage(svgImageUrl, 'native rejected SVG');
    await waitFor(() => expect(latestImageProps().source?.uri).toBe(svgPosterUrl));
    await loadAndDisplayImage(latestImageProps(svgPosterUrl), reportSize);
    await fireEvent.press(view.getByLabelText('测试图片'));
    expect(onOpenImagePreview).toHaveBeenCalledWith(svgImageUrl, reportSize, svgPosterUrl, undefined, undefined);
  });

  it('progressively upgrades a standalone image without dropping its display layer on failure', async () => {
    const displayUrl = 'https://img.example.com/textual-display.png';
    const originalUrl = 'https://img.example.com/textual-original.png';
    const view = await renderImageHarness({
      attributes: {
        [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone',
        'data-original': originalUrl,
        alt: '普通渐进图',
        src: displayUrl
      },
      contentWidth: 320
    });
    const thumbnail = latestImageProps(displayUrl);
    await loadAndDisplayImage(thumbnail);
    const node = view.getByTestId('expo-image');
    await waitFor(() => expect(view.getByTestId('topic-image-original')).toBeTruthy());
    expect(latestImageProps(originalUrl).priority).toBe('low');
    await failImage(originalUrl, 'original failed');
    expect(view.queryByTestId('topic-image-original')).toBeNull();
    expectImagePreserved(view, node, thumbnail);
    expect(flatStyle(latestImageProps(displayUrl)).opacity ?? 1).toBeGreaterThan(0);
  });

  it('keeps a compact inline retry and ignores header and load events from earlier attempts', async () => {
    const src = 'https://img.example.com/photo-retry.jpg';
    const view = await renderMediaRow(
      'unsized-photo',
      <TopicImageHarness
        attributes={{ class: 'embedded_image', src }}
        contentWidth={320}
        rendererKey={INLINE_FORUM_IMAGE_TAG}
      />
    );
    const frame = () => frameStyle(view, 'topic-inline-image-attachment');
    const first = view.getByTestId('topic-inline-image');
    const stale = first.props.onLoad;
    const requestGeneration = first.props.requestGeneration;
    const headers = first.props.source.headers;
    expect(frame()).toMatchObject({ width: 24, height: 20 });
    await act(() => first.props.onError({ nativeEvent: { requestGeneration } }));
    await waitFor(() => expect(view.getByTestId('topic-inline-image')).not.toBe(first));
    expect(frame().height).toBe(20);
    const retry = view.getByTestId('topic-inline-image');
    await act(() => retry.props.onError({ nativeEvent: { requestGeneration: retry.props.requestGeneration } }));
    const failure = await waitFor(() => view.getByLabelText('图片加载失败，点按重试'));
    expect(flatStyle(failure).height).toBeGreaterThanOrEqual(48);
    await fireEvent.press(failure);
    await reportImageDimensions(headers, 600, 700);
    await act(() => stale({ nativeEvent: { requestGeneration, source: { width: 10, height: 10, uri: src } } }));
    expect(frame().height).toBe(20);
    await fireInlineLoad(view.getByTestId('topic-inline-image'), { width: 800, height: 400 }, src);
    expect(frame()).toMatchObject({ width: 320, height: 158 });
  });

  it('keeps one standalone frame through failure, automatic retry, and explicit retry', async () => {
    const failedUrl = 'https://img.example.com/textual-failure.png';
    const view = await renderImageInRow('textual-failure-row', {
      attributes: { [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone', alt: '失败普通图', src: failedUrl },
      contentWidth: 320
    });
    const firstAttempt = latestImageProps(failedUrl);
    await failImage(firstAttempt, 'first attempt failed');
    await waitFor(() => expect(latestImageProps(failedUrl)).not.toBe(firstAttempt));
    await failImage(failedUrl, 'automatic retry failed');
    const errorFrame = await waitFor(() => view.getByLabelText('图片加载失败，点按重试'));
    expect(flatStyle(errorFrame.parent!)).toMatchObject({ marginBottom: 8, marginTop: 6 });
    expect(flatStyle(errorFrame)).toMatchObject({ borderRadius: readerRadii.content, height: 48, width: 320 });
    await fireEvent.press(errorFrame);
    await waitFor(() => expect(view.getByTestId('topic-image-frame')).toBeTruthy());
    expect(frameStyle(view)).toMatchObject({ borderRadius: readerRadii.content, height: 48, width: 320 });
  });

  it('uses the table-cell width and authored alignment for a narrow standalone image', async () => {
    const view = await renderImageHarness({
      attributes: {
        [FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE]: 'standalone',
        alt: '表格窄图',
        height: '40',
        src: 'https://img.example.com/table-textual.png',
        width: '80'
      },
      contentWidth: 140,
      textAlign: 'center'
    });

    expect(flatStyle(view.getByLabelText('测试图片'))).toMatchObject({ justifyContent: 'center' });
    expect(frameStyle(view)).toMatchObject({ height: 40, width: 80 });
  });

  it('aligns block images from authored text alignment and otherwise starts the row', async () => {
    for (const [textAlign, justifyContent] of [
      [undefined, 'flex-start'],
      ['center', 'center'],
      ['right', 'flex-end']
    ] as const) {
      const view = await renderImageHarness(textAlign ? { textAlign } : undefined);
      expect(flatStyle(view.getByLabelText('测试图片'))).toMatchObject({ justifyContent });
      await view.unmount();
    }
  });

  it('fits a Yaohuo face from its GIF header without enlarging it or moving the line at decode', async () => {
    const src = 'https://www.yaohuo.me/face/frown.gif';
    const view = await renderImageHarness({
      attributes: { [FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE]: 'true', class: 'ubbimg', src },
      rendererKey: INLINE_FORUM_IMAGE_TAG,
      contentWidth: 320
    });
    const image = view.getByTestId('topic-inline-image');
    const { headers } = image.props.source;
    await reportImageDimensions(headers, 70, 92);
    expect(frameStyle(view, 'topic-inline-image-attachment')).toMatchObject({ width: 74, height: 92 });
    await fireInlineLoad(image, { width: 70, height: 92 }, src);
    expect(frameStyle(view, 'topic-inline-image-attachment')).toMatchObject({ width: 74, height: 92 });
    expect(mockFlashListLayout).toHaveBeenCalledTimes(1);
  });

  it('reserves real inline attachment width without moving the emoji baseline', async () => {
    const view = await renderImageHarness({
      attributes: emojiAttributes('https://img.example.com/emoji-spacing.png', 'emoji', '20')
    });

    expect(frameStyle(view, 'topic-inline-image')).toMatchObject({ height: 20, width: 24 });
    expect(frameStyle(view, 'topic-inline-image-attachment')).toMatchObject({
      height: 20,
      transform: [{ translateY: 2 }],
      width: 24
    });
    expect(frameStyle(view, 'topic-inline-image').marginHorizontal).toBeUndefined();
  });

  it('commits decoded geometry to every queued inline instance sharing one URL', async () => {
    const src = 'https://img.example.com/shared-inline-geometry.png';
    const props = { contentWidth: 320, rendererKey: INLINE_FORUM_IMAGE_TAG };
    const view = await render(
      <>
        <TopicImageHarness {...props} attributes={{ alt: 'first', src }} />
        <TopicImageHarness {...props} attributes={{ alt: 'second', src }} />
      </>
    );

    for (const image of view.getAllByTestId('topic-inline-image')) {
      await fireInlineLoad(image, { height: 60, width: 30 }, src);
    }

    view.getAllByTestId('topic-inline-image').forEach((image) => {
      expect(flatStyle(image)).toMatchObject({ height: 60, width: 34 });
    });
  });

  function inlineEmojiRow(rowKey: string, file: string, alt: string) {
    const image = <TopicImageHarness attributes={emojiAttributes(`https://img.example.com/${file}.png`, alt)} />;
    return function renderRow(state: 'paused' | 'visible' | 'hidden') {
      const viewportRowKeys = state === 'hidden' ? [] : [rowKey];
      return (
        <MediaViewportRow rowKey={rowKey} paused={state === 'paused'} viewportRowKeys={viewportRowKeys}>
          {image}
        </MediaViewportRow>
      );
    };
  }

  it('releases the fifth inline image only after a displayed Fabric attachment settles', async () => {
    const { urls, row } = queuedEmoji('emoji');
    const view = await renderMediaRow('inline-row', row);

    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4));
    expect(view.getByTestId('topic-inline-image-waiting').props.source).toBeUndefined();
    const firstAttachment = view.getAllByTestId('topic-inline-image')[0];
    const requestGeneration = firstAttachment.props.requestGeneration as string;
    await fireEvent(firstAttachment, 'progress', { nativeEvent: { loaded: 12, requestGeneration, total: 24 } });
    expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4);
    await fireInlineLoad(firstAttachment, { height: 24, width: 24 }, urls[0]!);
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(5));
    expect(view.queryByTestId('topic-inline-image-waiting')).toBeNull();
    expect(mockInlineImageGetSize).not.toHaveBeenCalled();
  });

  it('keeps one Fabric attachment across first permit and viewport preempt-resume', async () => {
    const tree = inlineEmojiRow('stable-inline-row', 'stable-permit-emoji', 'stable permit emoji');
    const view = await render(tree('paused'));
    const waitingAttachment = view.getByTestId('topic-inline-image-waiting');
    expect(waitingAttachment.props.source).toBeUndefined();

    await view.rerender(tree('visible'));
    const firstPermitAttachment = view.getByTestId('topic-inline-image');
    const stableUri = firstPermitAttachment.props.source.uri;
    expect(Object.is(firstPermitAttachment, waitingAttachment)).toBe(true);

    await view.rerender(tree('hidden'));
    const preemptedAttachment = view.getByTestId('topic-inline-image-waiting');
    expect(Object.is(preemptedAttachment, firstPermitAttachment)).toBe(true);
    expect(preemptedAttachment.props.source).toBeUndefined();

    await view.rerender(tree('visible'));
    const resumedAttachment = view.getByTestId('topic-inline-image');
    expect(Object.is(resumedAttachment, firstPermitAttachment)).toBe(true);
    expect(resumedAttachment.props.source.uri).toBe(stableUri);
  });

  it('rejects stale Native request events dispatched through the resumed Fabric props', async () =>
    withFakeMediaTimers(async () => {
      const tree = inlineEmojiRow('stale-callback-row', 'stale-callback-emoji', 'stale callback emoji');
      const view = await render(tree('visible'));
      const firstAttempt = view.getByTestId('topic-inline-image');
      const staleRequestGeneration = firstAttempt.props.requestGeneration as string;
      const stableUri = firstAttempt.props.source.uri;

      await view.rerender(tree('hidden'));
      await view.rerender(tree('visible'));
      const resumedAttempt = view.getByTestId('topic-inline-image');

      await advanceMediaTimers(20_000);
      await act(() => {
        resumedAttempt.props.onProgress({ nativeEvent: { loaded: 12, requestGeneration: staleRequestGeneration } });
        resumedAttempt.props.onLoad({ nativeEvent: { requestGeneration: staleRequestGeneration } });
        resumedAttempt.props.onError({ nativeEvent: { requestGeneration: staleRequestGeneration } });
      });
      expect(Object.is(view.getByTestId('topic-inline-image'), resumedAttempt)).toBe(true);

      await advanceMediaTimers(10_001);
      const timeoutRetry = view.getByTestId('topic-inline-image');
      expect(Object.is(timeoutRetry, resumedAttempt)).toBe(false);
      expect(timeoutRetry.props.source.uri).toBe(stableUri);
      await view.unmount();
    }, 0));

  it('remounts a failed attachment and ignores the old attempt completion', async () => {
    const { row } = queuedEmoji('retry-emoji');
    const view = await renderMediaRow('inline-retry-row', row);
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4));
    const failedSpan = view.getAllByTestId('topic-inline-image')[0];
    const failedRequestGeneration = failedSpan.props.requestGeneration as string;
    const staleLoad = failedSpan.props.onLoad as (event: { nativeEvent: { requestGeneration: string } }) => void;
    const stableUri = failedSpan.props.source.uri;

    await act(() => failedSpan.props.onError({ nativeEvent: { requestGeneration: failedRequestGeneration } }));
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')[0]).not.toBe(failedSpan));
    const retrySpan = view.getAllByTestId('topic-inline-image')[0];
    expect(retrySpan.props.source.uri).toBe(stableUri);

    await act(() => staleLoad({ nativeEvent: { requestGeneration: failedRequestGeneration } }));
    expect(view.getAllByTestId('topic-inline-image')).toHaveLength(4);

    await act(() =>
      retrySpan.props.onLoad({ nativeEvent: { requestGeneration: retrySpan.props.requestGeneration as string } })
    );
    await waitFor(() => expect(view.getAllByTestId('topic-inline-image')).toHaveLength(5));
  });

  it('remounts one timed-out attachment without changing its cache URI', async () =>
    withFakeMediaTimers(async () => {
      const view = await renderImageInRow('inline-timeout-row', {
        attributes: emojiAttributes('https://img.example.com/timeout-emoji.png')
      });
      const geometry = frameStyle(view, 'topic-inline-image-attachment');
      const firstSpan = view.getByTestId('topic-inline-image');
      const stableUri = firstSpan.props.source.uri;

      await advanceMediaTimers(30_001);
      const retrySpan = view.getByTestId('topic-inline-image');
      expect(retrySpan).not.toBe(firstSpan);
      expect(retrySpan.props.source.uri).toBe(stableUri);

      await advanceMediaTimers(30_001);
      expect(view.queryByTestId('topic-inline-image')).toBeNull();
      expect(frameStyle(view, 'topic-inline-image-attachment')).toEqual(geometry);
      await fireEvent.press(view.getByRole('button', { name: '图片加载失败，点按重试' }));
      expect(view.getByTestId('topic-inline-image').props.source.uri).toBe(stableUri);
      expect(frameStyle(view, 'topic-inline-image-attachment')).toEqual(geometry);
    }));

  it('isolates the inline Fresco cache by media session without changing the network URL', async () => {
    const url = 'https://img.example.com/session-emoji.png';
    const attributes = emojiAttributes(url);
    const view = await renderImageHarness({ attributes, mediaSessionIdentity: 'linuxdo:41' });
    const first = view.getByTestId('topic-inline-image');
    const firstUri = String(first.props.source.uri);
    await view.rerender(<TopicImageHarness attributes={attributes} mediaSessionIdentity="linuxdo:41" />);
    expect(view.getByTestId('topic-inline-image')).toBe(first);

    await view.rerender(<TopicImageHarness attributes={attributes} mediaSessionIdentity="linuxdo:42" />);
    const secondUri = String(view.getByTestId('topic-inline-image').props.source.uri);

    for (const uri of [firstUri, secondUri]) {
      expect(uri.split('#')[0]).toBe(url);
      expect(uri).not.toContain('linuxdo:');
    }
    expect(secondUri).not.toBe(firstUri);
  });

  it('keeps a retired sticker document from marking its replacement ready', async () =>
    withMockWebView(async () => {
      const view = await renderMediaRow('sticker-owner-row', <NodeSeekVideoStickerHarness />, {
        diagnosticSession: nodeSeekMediaSession('topic-sticker-owner', 2)
      });
      await waitFor(() => expect(latestImageProps(videoStickerFallbackUrl)).toBeTruthy());
      await displayImage(videoStickerFallbackUrl);
      const sticker = () => view.getByTestId(/^topic-video-sticker-/);
      await waitFor(() => expect(sticker()).toBeTruthy());
      const previous = sticker();
      const retired = previous.props.onMessage;
      await rotateNodeSeekRuntime();
      await waitFor(() => expect(sticker()).not.toBe(previous));
      expect(flatStyle(sticker()).opacity).toBe(0);
      await act(() => retired({ nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } }));
      expect(flatStyle(sticker()).opacity).toBe(0);
      await fireEvent(sticker(), 'message', { nativeEvent: { data: VIDEO_STICKER_READY_MESSAGE } });
      expect(flatStyle(sticker()).opacity).toBe(1);
      await view.unmount();
    }));

  it('takes playback permission from the replacement route session without rebuilding the native video', async () => {
    mockVideoStatus = 'readyToPlay';
    const player = createMockManualVideoPlayer();
    mockCreateVideoPlayer.mockReturnValueOnce(player);
    const first = new MediaPlaybackSession();
    const replacement = new MediaPlaybackSession();
    replacement.updateGate(false);
    const tree = (session: MediaPlaybackSession) => (
      <MediaPlaybackSessionContext.Provider value={session}>
        <TopicVideo source={null} id="0" src="https://cdn.example.com/current-owner.mp4" />
      </MediaPlaybackSessionContext.Provider>
    );
    const view = await render(tree(first));
    await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));
    await waitForSources(1, player);
    await view.rerender(tree(replacement));
    player.pause.mockClear();
    await act(() => player.emit('playWhenReadyChange', { playWhenReady: true }));
    expectCalledOnce({ pause: player.pause, mockCreateVideoPlayer });
    await view.unmount();
  });

  it.each([false, true])('prepares the current standalone audio after effect setup strict=%s', async (strict) => {
    readyMedia(20);
    let setups = 0;
    const admission = createTestAdmission({
      attemptId: 'current-audio-attempt'
    });
    const mediaContext = {
      contentSource: 'nodeseek' as const,
      readLane: 'authenticated' as const,
      sessionIdentity: 'current-audio:0'
    };
    function Probe() {
      const audio = useTopicAudioControl({
        admission,
        audio: useTopicAudioSelection('current-audio', mediaContext, true),
        mediaContext,
        src: 'https://cdn.example.com/current-audio.mp3'
      });
      useLayoutEffect(() => {
        setups += 1;
      }, []);
      return <Text testID="current-audio-status">{audio.status}</Text>;
    }
    await withTestRoot(
      strict,
      <MediaViewportRow rowKey="audio">
        <Probe />
      </MediaViewportRow>,
      async (root) => {
        expect(setups).toBe(strict ? 2 : 1);
        expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1);
        const [element] = root.container.queryAll((node) => node.props.testID === 'current-audio-status');
        expect(element?.props.children).toBe('ready');
      }
    );
  });

  it('starts the current unmanaged inline SVG consumer after effects rebuild', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><path d="M0 0" /></svg>';
    fetchSvgDocument.mockResolvedValue(svgResponse(svg));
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
      await withTestRoot(strict, <Harness />, async () => {
        expect(setups).toBe(strict ? 2 : 1);
        const count = fetchSvgDocument.mock.calls.length;
        if (strict) {
          expect(retiredError).toEqual(expect.any(Function));
          await act(async () => retiredError?.({ error: 'Retired native callback' }));
          expect(fetchSvgDocument).toHaveBeenCalledTimes(count);
        }
        currentError = latestImageProps(url).onError;
        await act(async () => {
          currentError?.({ error: 'SVG rejected by native image' });
          await Promise.resolve();
        });
        expect(fetchSvgDocument).toHaveBeenCalledTimes(count + 1);
      });
      const completedFetches = fetchSvgDocument.mock.calls.length;
      await act(async () => currentError?.({ error: 'Callback after unmount' }));
      expect(fetchSvgDocument).toHaveBeenCalledTimes(completedFetches);
    }
  });
});
