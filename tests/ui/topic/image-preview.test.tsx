import { authenticatedMediaLanes } from '../../helpers/media';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRoot as createObservedRoot } from 'test-renderer';
import { createEmptyReaderData as createObservedReaderData } from '@/domain/reader/readerData';
import { ReaderStyleProvider as ObservedReaderStyles } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme as createObservedTheme } from '@/ui/theme/tokens';
import { act, fireEvent, render, waitFor, within } from '../render';
import React, { useLayoutEffect as useObservedLayoutEffect } from 'react';
import { AppState, Dimensions, NativeModules, PixelRatio, Pressable, StyleSheet, Text } from 'react-native';
import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { compileForumContent } from '@/domain/forum/topicContentSplit';
import { createNotificationImagePreviewReader } from '@/features/notifications/notificationImagePreview';
import { prepareImagePreviewCatalog, projectImagePreviewCatalog } from '@/platform/media/imagePreviewCatalog';
import { ForumSessionEpochProvider, mediaSessionIdentityForSource } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import * as imageRequestSource from '@/platform/media/imageRequestSource';
import { originalImageDisplayRevision, originalImageDisplayIdentity } from '@/platform/media/originalImageLoading';
import {
  type FetchSpy,
  rotateNodeSeekRuntime,
  setupSvgRenderer,
  svgResponse,
  withFakeMediaTimers,
  withMockFetch
} from './mediaFixture';
import { expectCalledOnce, expectLabels, expectNoCalls, expectNoLabels, expectNoTexts } from '../checks';
import { privateConversationMessage } from '../../helpers/notificationFixtures';

type VisibleImageChange = NonNullable<React.ComponentProps<typeof ImagePreviewModal>['onVisibleImageChange']>;
type MockZoomState = {
  childSize: { height: number; width: number };
  containerSize: { height: number; width: number };
  maxScale: number;
  scale: number;
  translateX: number;
  translateY: number;
};

const mockGetImageCachePath = jest.fn(
  async (cacheKey: string): Promise<string | null> => `/cache/${encodeURIComponent(cacheKey)}`
);
let mockZoomScale = 1;
let mockZoomTranslateX = 0;
let mockZoomTranslateY = 0;
let mockZoomVisibleRect = { height: 100, width: 100, x: 0, y: 0 };
let mockGestureNextToken = 0;
let mockGestureHandlerTag = 0;
const mockGestureStateManagers = new Map<number, { activate: () => void; fail: () => void }>();
let mockDeferAnimations = false;
type DeferredPreviewAnimation = {
  (finished?: boolean): void;
  advance: (fraction: number) => void;
  position: () => number;
};
const mockDeferredAnimationCallbacks: DeferredPreviewAnimation[] = [];
let mockDeferRNCallbacks = false;
const mockDeferredRNCallbacks: (() => void)[] = [];
let mockZoomNextToken = 0;
let mockZoomRenders = 0;
const mockZoomResets = jest.fn<(index: string) => void>();
const mockZoomSetTransformState =
  jest.fn<
    (index: string, state: { scale: number; translateX: number; translateY: number }, animate?: boolean) => void
  >();
const mockPreviewImageUnmounts = jest.fn<(testID: string) => void>();
let mockPreviewImageNextToken = 0;
const mockCommittedPreviewImages = new Map<number, string | null>();
let mockWebViewMounts = 0;
let mockWebViewUnmounts = 0;
let mockWebViewNextToken = 0;
let mockReducedMotion = false;
const createMockZoomState = (
  scale = mockZoomScale,
  translateX = mockZoomTranslateX,
  translateY = mockZoomTranslateY
) => ({
  childSize: { height: 100, width: 100 },
  containerSize: { height: 100, width: 100 },
  maxScale: 20,
  scale,
  translateX,
  translateY
});
const mockPacketMessage = jest.fn<(message: string) => void>();

jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({
    assignToken: () => ++mockWebViewNextToken,
    handle: () => ({ postMessage: mockPacketMessage }),
    onMount: () => {
      mockWebViewMounts += 1;
      return () => {
        mockWebViewUnmounts += 1;
      };
    }
  })
);

jest.mock('expo-image', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const ExpoImageMock = NativeView as React.ComponentType<Record<string, unknown>>;
  const Image = ({
    contentFit,
    testID,
    ...props
  }: {
    contentFit?: string;
    onDisplay?: () => void;
    onError?: () => void;
    onLoad?: (event: {
      source: { height: number; isAnimated?: boolean; mediaType?: string | null; width: number };
    }) => void;
    onLoadStart?: () => void;
    source?: { uri?: string };
    testID?: string;
  }) => {
    const token = ReactModule.useRef(0);
    const latestTestID = ReactModule.useRef(testID);
    if (token.current === 0) {
      token.current = ++mockPreviewImageNextToken;
    }
    latestTestID.current = testID;
    ReactModule.useLayoutEffect(() => {
      if (!testID?.startsWith('preview-image-')) return;
      mockCommittedPreviewImages.set(token.current, props.source?.uri || null);
      return () => {
        mockCommittedPreviewImages.delete(token.current);
      };
    });
    ReactModule.useEffect(
      () => () => {
        if (latestTestID.current?.startsWith('preview-image-')) {
          mockPreviewImageUnmounts(latestTestID.current);
        }
      },
      []
    );
    ReactModule.useLayoutEffect(() => {
      if (props.source?.uri?.includes('fast-cache')) {
        props.onLoadStart?.();
        props.onLoad?.({ source: { height: 480, width: 640 } });
        props.onDisplay?.();
      } else if (props.source?.uri?.includes('fast-error')) {
        props.onLoadStart?.();
        props.onError?.();
      }
    }, [props.source?.uri]);
    return ReactModule.createElement(ExpoImageMock, {
      ...props,
      mockImageInstanceToken: token.current,
      testID: testID || (contentFit === 'contain' ? 'active-preview-image' : 'preview-thumbnail-image')
    });
  };
  Image.getCachePathAsync = (cacheKey: string) => mockGetImageCachePath(cacheKey);
  return { Image };
});

jest.mock('react-native-reanimated', () => {
  const ReactModule = require('react') as typeof React;
  const actual = jest.requireActual('react-native-reanimated/mock') as Record<string, unknown>;
  class Timing {
    readonly target: number;
    readonly finish: (finished: boolean) => void;

    constructor(target: number, finish: (finished: boolean) => void) {
      this.target = target;
      this.finish = finish;
    }
  }
  return {
    ...actual,
    useReducedMotion: () => mockReducedMotion,
    useSharedValue(initialValue: unknown) {
      const sharedValue = ReactModule.useRef<{ value: unknown } | null>(null);
      if (!sharedValue.current) {
        let current = initialValue;
        let active: Timing | undefined;
        sharedValue.current = {
          get value() {
            return current;
          },
          set value(next: unknown) {
            const previous = active;
            active = undefined;
            previous?.finish(false);
            if (!(next instanceof Timing)) {
              current = next;
              return;
            }
            if (!mockDeferAnimations) {
              current = next.target;
              next.finish(true);
              return;
            }
            const from = Number(current);
            active = next;
            mockDeferredAnimationCallbacks.push(
              Object.assign(
                (finished = true) => {
                  if (active === next) {
                    active = undefined;
                    if (finished) current = next.target;
                  }
                  next.finish(finished);
                },
                {
                  advance: (fraction: number) => {
                    if (active === next) current = from + (next.target - from) * fraction;
                  },
                  position: () => Number(current)
                }
              )
            );
          }
        };
      }
      return sharedValue.current;
    },
    cancelAnimation: (shared: { value: unknown }) => {
      shared.value = shared.value;
    },
    withTiming: (value: number, _config?: unknown, callback?: (finished: boolean) => void) =>
      callback ? new Timing(value, callback) : value
  };
});

jest.mock('react-native-worklets', () => ({
  ...(jest.requireActual('react-native-worklets') as Record<string, unknown>),
  scheduleOnRN: (callback: (...args: unknown[]) => unknown, ...args: unknown[]) => {
    if (mockDeferRNCallbacks) mockDeferredRNCallbacks.push(() => callback(...args));
    else callback(...args);
  }
}));

jest.mock('react-native-gesture-handler', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const GestureView = NativeView as React.ComponentType<Record<string, unknown>>;
  return {
    GestureStateManager: {
      activate: (handlerTag: number) => mockGestureStateManagers.get(handlerTag)?.activate(),
      fail: (handlerTag: number) => mockGestureStateManagers.get(handlerTag)?.fail()
    },
    usePanGesture: (config: Record<string, (...args: any[]) => void>) => ({
      config,
      handlerTag: ++mockGestureHandlerTag
    }),
    GestureDetector: ({
      children,
      gesture: value
    }: {
      children?: React.ReactNode;
      gesture?: { config: Record<string, (...args: any[]) => void>; handlerTag: number };
    }) => {
      const token = ReactModule.useRef(0);
      if (token.current === 0) {
        token.current = ++mockGestureNextToken;
      }
      const mockGesture = ({
        afterUpdate,
        holdRelease,
        pointers = 1,
        pointersOnMove = pointers,
        translationX = 0,
        translationY = 0,
        velocityX = 0,
        velocityY = 0,
        canceled = false
      }: PreviewGestureInput) => {
        let active = false;
        let failed = false;
        const state = {
          activate: () => {
            if (!failed) {
              active = true;
            }
          },
          fail: () => {
            failed = true;
            active = false;
          }
        };
        const touches = (count: number, moved: boolean) =>
          Array.from({ length: count }, (_, index) => ({
            absoluteX: 200 + (moved ? translationX : 0) + index * 40,
            absoluteY: 400 + (moved ? translationY : 0) + index * 40,
            id: index,
            x: 200 + (moved ? translationX : 0) + index * 40,
            y: 400 + (moved ? translationY : 0) + index * 40
          }));
        const touchEvent = (count: number, moved: boolean) => ({
          allTouches: touches(count, moved),
          changedTouches: touches(count, moved),
          handlerTag: value?.handlerTag,
          numberOfTouches: count
        });
        if (value) mockGestureStateManagers.set(value.handlerTag, state);
        value?.config.onTouchesDown?.(touchEvent(pointers, false));
        if (pointersOnMove !== pointers) {
          value?.config.onTouchesDown?.(touchEvent(pointersOnMove, false));
        }
        value?.config.onTouchesMove?.(touchEvent(pointersOnMove, true));
        const panEvent = {
          absoluteX: 200 + translationX,
          absoluteY: 400 + translationY,
          translationX,
          translationY,
          velocityX,
          velocityY
        };
        if (active && !failed) {
          value?.config.onActivate?.(panEvent);
          value?.config.onUpdate?.(panEvent);
          afterUpdate?.();
        }
        const release = () => {
          if (active && !failed) value?.config.onDeactivate?.({ ...panEvent, canceled });
          value?.config.onFinalize?.({ ...panEvent, canceled: canceled || !(active && !failed) });
        };
        if (holdRelease) holdRelease(release);
        else release();
        return { active, failed };
      };
      return ReactModule.createElement(
        GestureView,
        {
          mockGesture,
          mockGestureToken: token.current,
          testID: 'image-preview-gesture'
        },
        children
      );
    },
    GestureHandlerRootView: ({ children, ...props }: { children?: React.ReactNode }) =>
      ReactModule.createElement(NativeView, props, children)
  };
});

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ bottom: 24, left: 0, right: 0, top: 36 })
}));

jest.mock('react-native-zoom-toolkit', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const ZoomMockView = NativeView as React.ComponentType<Record<string, unknown>>;
  return {
    fitContainer: (ratio: number, size: { width: number; height: number }) => {
      if (size.width / size.height > ratio) {
        return { height: size.height, width: size.height * ratio };
      }
      return { height: size.width / ratio, width: size.width };
    },
    ResumableZoom: ReactModule.forwardRef(
      (
        {
          children,
          ...props
        }: {
          children: React.ReactElement<{ testID?: string }>;
        },
        ref: React.ForwardedRef<{
          getState: () => MockZoomState;
          getVisibleRect: () => typeof mockZoomVisibleRect;
          reset: () => void;
          setTransformState: (
            state: { scale: number; translateX: number; translateY: number },
            animate?: boolean
          ) => void;
        }>
      ) => {
        const token = ReactModule.useRef(0);
        if (token.current === 0) {
          token.current = ++mockZoomNextToken;
        }
        mockZoomRenders++;
        const index = children.props.testID?.replace('preview-zoom-content-', '') || 'unknown';
        ReactModule.useImperativeHandle(ref, () => ({
          getState: () => createMockZoomState(),
          getVisibleRect: () => mockZoomVisibleRect,
          reset: () => {
            mockZoomScale = 1;
            mockZoomTranslateX = 0;
            mockZoomTranslateY = 0;
            mockZoomResets(index);
          },
          setTransformState: (state, animate) => {
            mockZoomSetTransformState(index, state, animate);
            mockZoomScale = state.scale;
            mockZoomTranslateX = state.translateX;
            mockZoomTranslateY = state.translateY;
            (props as { onUpdate?: (next: MockZoomState) => void }).onUpdate?.(
              createMockZoomState(state.scale, state.translateX, state.translateY)
            );
          }
        }));
        return ReactModule.createElement(
          ZoomMockView,
          { ...props, mockZoomToken: token.current, testID: `preview-zoom-${index}` },
          children
        );
      }
    )
  };
});

function previewItem(originalUri: string, displayUri = originalUri) {
  return { displayUri, originalUri };
}

function previewItems(count: number, name: string, displayName?: string) {
  return Array.from({ length: count }, (_, index) =>
    previewItem(
      `https://example.com/${name}-${index}.png`,
      displayName ? `https://example.com/${displayName}-${index}.png` : undefined
    )
  );
}

function previewProps(items: ReturnType<typeof previewItem>[], index = 0) {
  return { contentSource: null, items, index } as const;
}

type PreviewModalProps = Partial<Omit<React.ComponentProps<typeof ImagePreviewModal>, 'preview'>>;
type PreviewInput =
  NonNullable<React.ComponentProps<typeof ImagePreviewModal>['preview']> | ReturnType<typeof previewItem>[] | null;

function callbacks(
  overrides: Partial<Pick<React.ComponentProps<typeof ImagePreviewModal>, 'onClose' | 'onSave' | 'onSelect'>> = {}
) {
  return {
    onClose: jest.fn<() => void>(),
    onSave: jest.fn<() => void>(),
    onSelect: jest.fn<(index: number) => void>(),
    ...overrides
  };
}

function toPreviewProp(input: PreviewInput, index = 0): React.ComponentProps<typeof ImagePreviewModal>['preview'] {
  return Array.isArray(input) ? previewProps(input, index) : input;
}

function renderPreview(input: PreviewInput, props: PreviewModalProps & { index?: number } = {}) {
  const { index = 0, ...modalProps } = props;
  return render(<ImagePreviewModal preview={toPreviewProp(input, index)} {...callbacks()} {...modalProps} />);
}

function createPreviewHost(
  items: ReturnType<typeof previewItem>[],
  options: PreviewModalProps & {
    contentSource?: NonNullable<React.ComponentProps<typeof ImagePreviewModal>['preview']>['contentSource'];
  } = {}
) {
  const { contentSource = null, ...overrides } = options;
  const sharedCallbacks = callbacks(overrides);
  const modal = (index = 0, nextItems = items) => (
    <ImagePreviewModal preview={{ contentSource, items: nextItems, index }} {...sharedCallbacks} {...overrides} />
  );
  return { callbacks: sharedCallbacks, modal };
}

async function renderGallery(items: ReturnType<typeof previewItems>, initialIndex = 0) {
  const onClose = jest.fn<() => void>();
  let selectedIndex = initialIndex;
  const savedIndices: number[] = [];
  const onSelect = jest.fn((index: number) => {
    selectedIndex = index;
  });
  const onSave = jest.fn(() => {
    savedIndices.push(selectedIndex);
  });

  const { modal } = createPreviewHost(items, { onSelect, onClose, onSave });
  const view = await render(modal(initialIndex));
  const syncSelection = (index = selectedIndex) => {
    selectedIndex = index;
    return view.rerender(modal(index));
  };
  return { view, onClose, onSelect, savedIndices, syncSelection };
}

const flatStyle = (element: { props: { style?: unknown } }) => StyleSheet.flatten(element.props.style as never);
const previewImage = (view: PreviewRender, index = 0) => view.getByTestId(`preview-image-${index}`);
const previewZoom = (view: PreviewRender, index = 0) => view.getByTestId(`preview-zoom-${index}`);
const selectedIndices = (onSelect: jest.Mock<(index: number) => void>) => onSelect.mock.calls.map(([index]) => index);
const svgContainerOpacity = (view: PreviewRender) =>
  flatStyle(view.getByTestId('compatible-svg-document-container')).opacity;
const svgPoster = (uri: string, width = 920, height = 460) => ({
  documentHeight: height,
  documentWidth: width,
  height,
  uri,
  width
});

type PreviewGestureInput = {
  afterUpdate?: () => void;
  holdRelease?: (release: () => void) => void;
  canceled?: boolean;
  pointers?: number;
  pointersOnMove?: number;
  translationX?: number;
  translationY?: number;
  velocityX?: number;
  velocityY?: number;
};

type PreviewRender = Awaited<ReturnType<typeof render>>;

async function performPreviewGesture(view: PreviewRender, input: PreviewGestureInput) {
  let result: { active: boolean; failed: boolean } | undefined;
  await act(() => {
    result = view.getByTestId('image-preview-gesture').props.mockGesture(input);
  });
  return result;
}

async function swipePreviewNext(view: PreviewRender) {
  return performPreviewGesture(view, { translationX: -500, translationY: 10, velocityX: -1_000 });
}

async function swipePreviewPrevious(view: PreviewRender) {
  return performPreviewGesture(view, { translationX: 500, translationY: 10, velocityX: 1_000 });
}

async function revisitFirstPreviewAfterSlotReuse(view: PreviewRender) {
  const slot = previewZoom(view, 0).props.mockZoomToken;
  await swipePreviewNext(view);
  await swipePreviewNext(view);
  expect(view.queryByTestId('preview-page-0')).toBeNull();
  expect(previewZoom(view, 3).props.mockZoomToken).toBe(slot);
  await displayPreviewImage(view, 3);
  await swipePreviewPrevious(view);
  await swipePreviewPrevious(view);
  expect(view.getByText('1/4')).toBeTruthy();
  expect(previewZoom(view, 0).props.mockZoomToken).toBe(slot);
}

async function pullPreviewDown(view: PreviewRender) {
  return performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
}

function loadPreviewImage(view: PreviewRender, index: number, source: Record<string, unknown>, cacheType?: string) {
  return fireEvent(previewImage(view, index), 'load', cacheType ? { cacheType, source } : { source });
}

function displayPreviewImage(view: PreviewRender, index = 0) {
  return fireEvent(previewImage(view, index), 'display');
}

async function loadAndDisplayPreview(
  view: PreviewRender,
  index: number,
  source: Record<string, unknown>,
  cacheType?: string
) {
  await loadPreviewImage(view, index, source, cacheType);
  await displayPreviewImage(view, index);
}

async function zoomPreview(
  view: PreviewRender,
  index: number,
  scale: number,
  startEvent?: 'doubleTapStart' | 'pinchStart'
) {
  const zoom = previewZoom(view, index);
  if (startEvent) await fireEvent(zoom, startEvent, {});
  mockZoomScale = scale;
  await fireEvent(zoom, 'update', { scale });
  await fireEvent(zoom, 'gestureEnd');
}

async function openSvgDocument(view: PreviewRender, index = 0) {
  await fireEvent(previewImage(view, index), 'error');
  return waitFor(() => view.getByTestId('compatible-svg-document-view'));
}

function firePreviewA11y(
  view: PreviewRender,
  currentOneBased: number,
  total: number,
  actionName: 'increment' | 'decrement'
) {
  return fireEvent(view.getByLabelText(`图片预览，第 ${currentOneBased} 张，共 ${total} 张`), 'accessibilityAction', {
    nativeEvent: { actionName }
  });
}

async function flushNextPreviewAnimation() {
  await act(() => mockDeferredAnimationCallbacks.shift()?.());
}

async function flushDeferredRNCallbacks() {
  while (mockDeferredRNCallbacks.length > 0) {
    await act(() => mockDeferredRNCallbacks.shift()?.());
  }
}

async function flushPreviewStep() {
  await flushNextPreviewAnimation();
  await flushDeferredRNCallbacks();
}

async function flushAllPreviewSteps() {
  while (mockDeferredAnimationCallbacks.length > 0 || mockDeferredRNCallbacks.length > 0) {
    if (mockDeferredAnimationCallbacks.length > 0) await flushNextPreviewAnimation();
    await flushDeferredRNCallbacks();
  }
}

function capturePendingPreviewCallbacks() {
  const animations = mockDeferredAnimationCallbacks.splice(0);
  const rnCallbacks = mockDeferredRNCallbacks.splice(0);
  expect(animations.length).toBeGreaterThan(0);
  expect(rnCallbacks.length).toBeGreaterThan(0);
  return async () => {
    for (const callback of animations) {
      await act(() => callback(true));
      await act(() => callback(false));
    }
    for (const callback of rnCallbacks) await act(() => callback());
    await flushDeferredRNCallbacks();
  };
}

const ANIMATED_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>';
const NATIVE_SVG_SOURCE = { width: 920, height: 460, mediaType: 'image/svg+xml', svgAnimation: ANIMATED_SVG };

function changeAppState(state: 'background' | 'active') {
  return act(() => {
    AppState.currentState = state;
    for (const [type, update] of jest.mocked(AppState.addEventListener).mock.calls) {
      if (type === 'change') update(state);
    }
  });
}

function withSvgFetch(svg: string, run: (spy: FetchSpy) => Promise<void>) {
  return withMockFetch((spy) => {
    spy.mockResolvedValue(svgResponse(svg));
    return run(spy);
  });
}

function withAnimatedSvgFetch(run: (spy: FetchSpy) => Promise<void>) {
  return withSvgFetch(ANIMATED_SVG, run);
}

function withFetch404(run: (spy: FetchSpy) => Promise<void>) {
  return withMockFetch((spy) => {
    spy.mockResolvedValue(new Response('', { status: 404 }));
    return run(spy);
  });
}

async function withDiagnostics(run: (events: ReturnType<typeof captureDiagnosticEvents>) => Promise<void>) {
  const recordedEvents = captureDiagnosticEvents();
  try {
    await run(recordedEvents);
  } finally {
    setDiagnosticWriter(null);
  }
}

function svgReadyMessage(documentView: { props: Record<string, unknown> }) {
  const html = String((documentView.props.source as { html?: string } | undefined)?.html || '');
  const message = /ready\s*=\s*\(\)\s*=>[\s\S]*?post\('([^']+)'\)/.exec(html)?.[1];
  if (!message) throw new Error('Missing SVG ready message in WebView document');
  return message;
}

function fireSvgReady(documentView: { props: Record<string, unknown> }, data = svgReadyMessage(documentView)) {
  return fireEvent(documentView as never, 'message', { nativeEvent: { data } });
}

function fireSvgCrash(documentView: { props: Record<string, unknown> }) {
  return fireEvent(documentView as never, 'renderProcessGone', { nativeEvent: { didCrash: true } });
}

async function captureSvgDocument(view: PreviewRender) {
  const firstDocument = await openSvgDocument(view);
  const firstToken = firstDocument.props.mockWebViewToken;
  const exit = firstDocument.props.onRenderProcessGone;
  const staleFirstReady = svgReadyMessage(firstDocument);
  const replayExit = () => act(() => exit({ nativeEvent: { didCrash: true } }));
  return { firstDocument, firstToken, staleFirstReady, replayExit };
}
async function seedCachedSvg(
  uri: string,
  readyTestId: 'compatible-svg-document-view' | 'preview-svg-poster-0' = 'preview-svg-poster-0',
  displayPoster = false
) {
  const seed = await renderPreview([previewItem(uri)]);
  await fireEvent(seed.getByTestId('preview-image-0'), 'error');
  const ready = await waitFor(() => seed.getByTestId(readyTestId));
  if (displayPoster) await fireEvent(ready, 'display');
  await seed.unmount();
}

async function withObservedRoot(
  strict: boolean,
  renderElement: (root: ReturnType<typeof createObservedRoot>) => React.ReactElement,
  run: (root: ReturnType<typeof createObservedRoot>) => Promise<void>
) {
  const settings = createObservedReaderData().settings;
  const root = createObservedRoot({ isStrictMode: strict });
  try {
    await act(async () =>
      root.render(
        <ObservedReaderStyles
          value={{ settings: resolveReaderStyleSettings(settings), theme: createObservedTheme(settings) }}
        >
          {renderElement(root)}
        </ObservedReaderStyles>
      )
    );
    await run(root);
  } finally {
    await act(async () => root.unmount());
  }
}

describe('Image preview', () => {
  const mockRenderSvgPoster = setupSvgRenderer();
  beforeEach(() => {
    AppState.currentState = 'active';
    jest.mocked(AppState.addEventListener).mockClear();
    mockReducedMotion = false;
    mockZoomScale = 1;
    mockZoomTranslateX = 0;
    mockZoomTranslateY = 0;
    mockZoomVisibleRect = { height: 100, width: 100, x: 0, y: 0 };
    mockGestureNextToken = 0;
    mockGestureHandlerTag = 0;
    mockGestureStateManagers.clear();
    mockDeferAnimations = false;
    mockDeferredAnimationCallbacks.splice(0);
    mockDeferRNCallbacks = false;
    mockDeferredRNCallbacks.splice(0);
    mockZoomNextToken = 0;
    mockZoomResets.mockClear();
    mockZoomSetTransformState.mockClear();
    mockPreviewImageUnmounts.mockClear();
    mockPreviewImageNextToken = 0;
    mockCommittedPreviewImages.clear();
    mockWebViewMounts = 0;
    mockWebViewUnmounts = 0;
    mockWebViewNextToken = 0;
    mockGetImageCachePath.mockClear();
  });

  it('keeps preview navigation and close available when the caller has no save action', async () => {
    const onClose = jest.fn();
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([previewItem('https://example.com/message.png')])}
        onClose={onClose}
        onSelect={jest.fn()}
      />
    );
    expect(view.getByLabelText('图片预览，第 1 张，共 1 张')).toBeTruthy();
    expect(view.queryByLabelText('保存图片')).toBeNull();
    await fireEvent.press(view.getByLabelText('关闭图片预览'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reports only the displayed current image and real gesture activity for visible reading', async () =>
    withFetch404(async () => {
      const onVisibleImageChange = jest.fn<VisibleImageChange>();
      const onInteraction = jest.fn<() => void>();
      const first = previewItem('https://example.com/visible-reading-first.png');
      const second = previewItem('https://example.com/visible-reading-second.png');
      const replacement = previewItem('https://example.com/visible-reading-replacement.png');
      const { modal } = createPreviewHost([first, second], { onInteraction, onVisibleImageChange });
      let now = performance.now();
      const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
      try {
        const view = await render(modal());
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
        await displayPreviewImage(view, 1);
        await loadPreviewImage(view, 0, { width: 640, height: 480 });
        expect(onVisibleImageChange.mock.calls.every(([item]) => item === null)).toBe(true);
        await displayPreviewImage(view, 0);
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(first);
        expect(onInteraction).not.toHaveBeenCalled();
        const zoom0 = () => previewZoom(view, 0);
        await fireEvent(zoom0(), 'update', { scale: 2 });
        expect(onInteraction).not.toHaveBeenCalled();
        await fireEvent(zoom0(), 'pinchStart');
        expect(onInteraction).toHaveBeenCalledTimes(1);
        now += 180_001;
        await fireEvent(zoom0(), 'update', { scale: 2 });
        expect(onInteraction).toHaveBeenCalledTimes(2);
        await fireEvent(zoom0(), 'update', { scale: 2.1 });
        expect(onInteraction).toHaveBeenCalledTimes(2);
        await fireEvent(zoom0(), 'gestureEnd');
        expect(onInteraction).toHaveBeenCalledTimes(3);
        now += 1500;
        await fireEvent(zoom0(), 'update', { scale: 1 });
        expect(onInteraction).toHaveBeenCalledTimes(3);
        await fireEvent(zoom0(), 'panStart');
        await fireEvent(zoom0(), 'gestureEnd');
        await fireEvent(zoom0(), 'tap');
        expect(onInteraction).toHaveBeenCalledTimes(6);
        await swipePreviewNext(view);
        expect(onInteraction.mock.calls.length).toBeGreaterThan(6);
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(second);
        await view.rerender(modal(0, [replacement]));
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
        await fireEvent(previewImage(view), 'error');
        await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
        await fireEvent.press(view.getByLabelText('重试加载图片'));
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
        await displayPreviewImage(view);
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(replacement);
        await view.unmount();
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
      } finally {
        clock.mockRestore();
      }
    }));

  it('applies the tapped-item override without replacing the logical catalog', async () => {
    const items = [
      previewItem('https://example.com/first.png'),
      previewItem('https://example.com/original.png', 'https://example.com/catalog-display.png'),
      previewItem('https://example.com/third.png')
    ];
    const view = await renderPreview({
      contentSource: null,
      index: 1,
      displayOverride: {
        index: 1,
        item: {
          displaySize: { height: 360, width: 640 },
          displayUri: 'https://example.com/tapped-display.png',
          originalUri: 'https://example.com/original.png'
        }
      },
      items
    });

    expect(view.getByTestId('preview-display-underlay-1').props.source).toMatchObject({
      uri: 'https://example.com/tapped-display.png'
    });
    expect(items[1]?.displayUri).toBe('https://example.com/catalog-display.png');
  });

  it('isolates raster recycling by final Referer', async () => {
    const sharedItem = previewItem('https://cdn.example.com/shared-preview.png');
    const items = [
      { ...sharedItem, referrerPolicy: 'no-referrer' as const },
      { ...sharedItem, referrerPolicy: 'origin' as const }
    ];
    const view = await renderPreview({
      contentSource: 'v2ex',
      index: 0,
      items,
      referrer: { documentUrl: 'https://www.v2ex.com/t/1233346' }
    });

    const noReferrerImage = previewImage(view, 0);
    const originImage = previewImage(view, 1);
    expect(noReferrerImage.props.source.headers).not.toHaveProperty('Referer');
    expect(originImage.props.source.headers).toMatchObject({ Referer: 'https://www.v2ex.com/' });
    expect(noReferrerImage.props.recyclingKey).not.toBe(originImage.props.recyclingKey);
  });

  it('retries only the current unhealthy preview page for the triggering source', async () => {
    const items = [
      previewItem('https://example.com/runtime-current.png'),
      previewItem('https://example.com/runtime-adjacent.png')
    ];
    const view = await renderPreview({ contentSource: 'nodeseek', items, index: 0 });
    const currentKey = previewImage(view, 0).props.recyclingKey;
    const adjacentKey = previewImage(view, 1).props.recyclingKey;

    await rotateNodeSeekRuntime();

    expect(previewImage(view, 0).props.recyclingKey).not.toBe(currentKey);
    expect(previewImage(view, 1).props.recyclingKey).toBe(adjacentKey);
    await displayPreviewImage(view, 0);
    const displayedKey = previewImage(view, 0).props.recyclingKey;

    await rotateNodeSeekRuntime();

    expect(previewImage(view, 0).props.recyclingKey).toBe(displayedKey);
  });

  it.each([
    ['defers an inactive loading preview retry until that page becomes active', 'deferred', false, 'retry'],
    ['keeps a loaded adjacent preview healthy across rotation and later activation', 'loaded-adjacent', true, 'keep']
  ] as const)('%s', async (_name, adjacent, displayed, expectedAction) => {
    const items = ['active', adjacent].map((name) => previewItem(`https://example.com/runtime-${name}.png`));
    const { modal } = createPreviewHost(items, { contentSource: 'nodeseek' });
    const view = await render(modal(0));
    const adjacentKey = () => previewImage(view, 1).props.recyclingKey;
    const before = adjacentKey();
    if (displayed) await displayPreviewImage(view, 1);

    await rotateNodeSeekRuntime();
    expect(adjacentKey()).toBe(before);
    await swipePreviewNext(view);

    function retriedKey() {
      const current = adjacentKey();
      expect(current).not.toBe(before);
      return current;
    }
    const expected = expectedAction === 'keep' ? before : await waitFor(retriedKey);
    await view.rerender(modal(1));
    expect(adjacentKey()).toBe(expected);
  });

  it('mounts only current and adjacent originals and promotes them without cross-dissolving', async () => {
    const items = previewItems(5, 'original', 'display');
    const view = await renderPreview(items, { index: 2 });

    expect(view.queryByTestId('preview-image-0')).toBeNull();
    expect(previewImage(view, 1).props).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      priority: 'low',
      source: { uri: items[1]?.originalUri }
    });
    expect(view.getByTestId('preview-display-underlay-1').props).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      priority: 'low',
      source: { uri: items[1]?.displayUri }
    });
    expect(previewImage(view, 2).props).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      priority: 'high',
      source: { uri: items[2]?.originalUri }
    });
    expect(previewImage(view, 3).props.priority).toBe('low');
    for (const index of [1, 2, 3]) expect(previewImage(view, index).props.transition).toBeUndefined();
    expect(view.queryByTestId('preview-image-4')).toBeNull();
    expect(view.queryByTestId('preview-thumbnail-image')).toBeNull();

    await swipePreviewNext(view);
    for (const index of [2, 3]) {
      expect(previewImage(view, index).props.allowDownscaling).toBe(true);
      expect(previewImage(view, index).props.transition).toBeUndefined();
    }
  });

  it('gives cached full-resolution pixels only to the settled current page', async () => {
    const items = [
      previewItem('https://example.com/current-long.png'),
      previewItem('https://example.com/adjacent-long.png')
    ];
    const longSource = { height: 10_000, mediaType: 'image/png', width: 1_080 };
    const view = await renderPreview(items);

    await loadPreviewImage(view, 0, longSource);
    expect(view.queryByTestId('preview-region-0')).toBeNull();
    expect(mockGetImageCachePath).not.toHaveBeenCalled();
    await displayPreviewImage(view, 0);
    await loadAndDisplayPreview(view, 1, longSource);

    await waitFor(() => expect(view.getByTestId('preview-region-0')).toBeTruthy());
    expect(view.queryByTestId('preview-region-1')).toBeNull();
    expect(mockGetImageCachePath).toHaveBeenCalledTimes(1);

    await fireEvent(previewZoom(view, 0), 'pinchStart', {});
    expect(view.getByTestId('preview-region-0').props.suspended).toBe(true);
    mockZoomScale = 4;
    mockZoomVisibleRect = { height: 40, width: 50, x: 10, y: 20 };
    await fireEvent(previewZoom(view, 0), 'gestureEnd');
    const settledRegion = view.getByTestId('preview-region-0').props;
    expect(settledRegion).toMatchObject({ scale: 4, suspended: false, viewport: { width: 0.5, x: 0.1, y: 0.2 } });
    expect(settledRegion.viewport.height).toBeCloseTo(0.4);

    mockDeferAnimations = true;
    await swipePreviewNext(view);

    expect(view.getByTestId('preview-region-0')).toBeTruthy();
    expect(view.queryByTestId('preview-region-1')).toBeNull();
    expect(mockGetImageCachePath).toHaveBeenCalledTimes(1);

    await flushNextPreviewAnimation();

    await waitFor(() => expect(view.getByTestId('preview-region-1')).toBeTruthy());
    expect(view.queryByTestId('preview-region-0')).toBeNull();
    expect(mockGetImageCachePath).toHaveBeenCalledTimes(2);
    expect(view.getAllByTestId(/^preview-image-/)).toHaveLength(2);
  });

  it.each([
    {
      label: 'animated raster',
      source: { height: 1_000, isAnimated: true, mediaType: 'image/webp', width: 800 },
      uri: 'https://example.com/animated.webp'
    },
    {
      label: 'SVG',
      source: { height: 1_000, isAnimated: false, mediaType: null, width: 800 },
      uri: 'https://example.com/static.svg'
    }
  ])('keeps $label on the existing base path', async ({ source, uri }) => {
    const view = await renderPreview([previewItem(uri)]);

    await loadAndDisplayPreview(view, 0, source);

    expect(previewImage(view)).toBeTruthy();
    expect(view.queryByTestId('preview-region-0')).toBeNull();
    expect(mockGetImageCachePath).not.toHaveBeenCalled();
  });

  it('waits for the current full-resolution file after another image occupied the same slot', async () => {
    const view = await renderPreview(previewItems(4, 'rebound-region'));
    const source = { height: 10_000, mediaType: 'image/png', width: 1_080 };
    mockGetImageCachePath.mockResolvedValueOnce('/cache/previous.png');
    await loadAndDisplayPreview(view, 0, source);
    await waitFor(() => expect(view.getByTestId('preview-region-0').props.filePath).toBe('/cache/previous.png'));
    await revisitFirstPreviewAfterSlotReuse(view);

    let resolvePath!: (path: string) => void;
    const path = new Promise<string>((resolve) => {
      resolvePath = resolve;
    });
    mockGetImageCachePath.mockReturnValueOnce(path);
    await loadAndDisplayPreview(view, 0, source);
    expect(view.queryByTestId('preview-region-0')).toBeNull();
    await act(async () => {
      resolvePath('/cache/current.png');
      await path;
    });
    expect(view.getByTestId('preview-region-0').props.filePath).toBe('/cache/current.png');
  });

  it('keeps the base image when the original cache file is unavailable', async () => {
    mockGetImageCachePath.mockResolvedValueOnce(null);
    const view = await renderPreview([previewItem('https://example.com/cache-miss.png')]);

    await loadAndDisplayPreview(view, 0, { height: 10_000, mediaType: 'image/png', width: 1_080 });

    await waitFor(() => expect(mockGetImageCachePath).toHaveBeenCalledTimes(1));
    expect(previewImage(view)).toBeTruthy();
    expect(view.queryByTestId('preview-region-0')).toBeNull();
  });

  it('keeps a 2000-image catalog to three disk-only downscaled pages', async () => {
    const items = previewItems(2_000, 'catalog');
    const { view, onSelect, syncSelection } = await renderGallery(items);

    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(view.getAllByTestId(/^preview-image-/)).toHaveLength(2);

    await syncSelection(1379);
    await waitFor(() => expect(view.getByText('1380/2000')).toBeTruthy());
    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(view.getAllByTestId(/^preview-image-/)).toHaveLength(3);
    expect(view.getAllByTestId(/^preview-image-/)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ props: expect.objectContaining({ allowDownscaling: true, cachePolicy: 'disk' }) })
      ])
    );
    for (const image of view.getAllByTestId(/^preview-image-/)) {
      expect(image.props.allowDownscaling).toBe(true);
      expect(image.props.cachePolicy).toBe('disk');
    }

    const leavingSourceOwner = previewImage(view, 1378).props;
    const currentOwner = previewImage(view, 1379).props.mockImageInstanceToken;
    const targetOwner = previewImage(view, 1380).props.mockImageInstanceToken;
    mockPreviewImageUnmounts.mockClear();

    await swipePreviewNext(view);
    expect(onSelect).toHaveBeenLastCalledWith(1_380);
    expect(view.getByText('1381/2000')).toBeTruthy();
    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(view.getAllByTestId(/^preview-image-/)).toHaveLength(3);
    const reusedSourceOwner = previewImage(view, 1381).props;
    expect(reusedSourceOwner.mockImageInstanceToken).toBe(leavingSourceOwner.mockImageInstanceToken);
    expect(reusedSourceOwner.source.uri).toBe(items[1_381]?.originalUri);
    expect(reusedSourceOwner.recyclingKey).not.toBe(leavingSourceOwner.recyclingKey);
    expect(previewImage(view, 1379).props.mockImageInstanceToken).toBe(currentOwner);
    expect(previewImage(view, 1380).props.mockImageInstanceToken).toBe(targetOwner);
    expect(mockPreviewImageUnmounts).not.toHaveBeenCalled();
  });

  it('reuses three native raster owners while their sources advance', async () => {
    const items = previewItems(100, 'owner-original', 'owner-display');
    const { view, syncSelection } = await renderGallery(items, 20);
    const mainTokens = new Set<number>();
    const underlayTokens = new Set<number>();
    const underlaySourceHistory = new Map<number, Set<string>>();
    const ownerSources = (pattern: RegExp) =>
      new Map<number, { recyclingKey: string; uri: string | null }>(
        view
          .getAllByTestId(pattern)
          .map((image) => [
            image.props.mockImageInstanceToken,
            { recyclingKey: image.props.recyclingKey, uri: image.props.source?.uri ?? null }
          ])
      );
    const rememberOwners = () => {
      for (const image of view.getAllByTestId(/^preview-image-/)) {
        mainTokens.add(image.props.mockImageInstanceToken);
      }
      for (const image of view.getAllByTestId(/^preview-display-underlay-/)) {
        const token = image.props.mockImageInstanceToken as number;
        underlayTokens.add(token);
        const history = underlaySourceHistory.get(token) ?? new Set<string>();
        history.add(`${image.props.recyclingKey}\u0000${image.props.source.uri}`);
        underlaySourceHistory.set(token, history);
      }
    };
    const settleMountedOwners = async () => {
      for (const image of view.getAllByTestId(/^preview-image-/)) await fireEvent(image, 'display');
    };

    rememberOwners();
    const initialMainOwners = ownerSources(/^preview-image-/);
    const initialUnderlayOwners = ownerSources(/^preview-display-underlay-/);
    await settleMountedOwners();

    for (let index = 21; index <= 30; index += 1) {
      await swipePreviewNext(view);
      await syncSelection();
      expect(view.getByText(`${index + 1}/100`)).toBeTruthy();
      rememberOwners();
      await settleMountedOwners();
    }

    expect(mainTokens.size).toBeLessThanOrEqual(3);
    expect(underlayTokens.size).toBeLessThanOrEqual(3);
    const finalMainOwners = ownerSources(/^preview-image-/);
    const finalUnderlayOwners = ownerSources(/^(?:preview-display-underlay|preview-hidden-underlay-owner)-/);
    expect([...finalMainOwners.keys()].sort()).toEqual([...initialMainOwners.keys()].sort());
    expect([...finalUnderlayOwners.keys()].sort()).toEqual([...initialUnderlayOwners.keys()].sort());
    for (const [token, source] of finalMainOwners) expect(source).not.toEqual(initialMainOwners.get(token));
    for (const [token, source] of finalUnderlayOwners) {
      expect(source).not.toEqual(initialUnderlayOwners.get(token));
      expect(underlaySourceHistory.get(token)?.size).toBeGreaterThan(1);
    }
  });

  it('resets logical load ownership when a stable native slot changes source', async () => {
    const view = await renderPreview(previewItems(6, 'reset-original', 'reset-display'), { index: 2 });
    const leavingImage = previewImage(view, 1);
    const leavingOwnerToken = leavingImage.props.mockImageInstanceToken;
    const targetOwnerToken = previewImage(view, 3).props.mockImageInstanceToken;
    const lateLeavingDisplay = leavingImage.props.onDisplay as () => void;

    await fireEvent(leavingImage, 'display');
    expect(view.queryByTestId('preview-display-underlay-1')).toBeNull();

    await swipePreviewNext(view);
    const nextImage = previewImage(view, 3);
    const recycledImage = previewImage(view, 4);
    expect(nextImage.props.mockImageInstanceToken).toBe(targetOwnerToken);
    expect(recycledImage.props.mockImageInstanceToken).toBe(leavingOwnerToken);
    expect(view.getByTestId('preview-display-underlay-4')).toBeTruthy();

    await act(lateLeavingDisplay);
    expect(view.getByTestId('preview-display-underlay-4')).toBeTruthy();

    await fireEvent(recycledImage, 'display');
    await waitFor(() => expect(view.queryByTestId('preview-display-underlay-4')).toBeNull());
  });

  it('never routes a remote continuity image through the Expo placeholder decoder', async () => {
    const items = [
      previewItem('https://example.com/same-original.png'),
      previewItem('https://example.com/distinct-original.png', 'https://example.com/distinct-display.png')
    ];
    const view = await renderPreview(items);

    expect(previewImage(view, 0).props.placeholder).toBeUndefined();
    expect(view.queryByTestId('preview-display-underlay-0')).toBeNull();
    expect(previewImage(view, 1).props.placeholder).toBeUndefined();
    expect(view.getByTestId('preview-display-underlay-1').props).toMatchObject({
      allowDownscaling: true,
      cachePolicy: 'disk',
      source: { uri: items[1]?.displayUri }
    });
  });

  it('gives every mounted preview bitmap an explicit native decode ceiling', async () => {
    const view = await renderPreview(previewItems(2, 'huge-original', 'huge-display'));
    const rasterImages = [
      ...view.getAllByTestId(/^preview-image-/),
      ...view.getAllByTestId(/^preview-display-underlay-/)
    ];

    expect(rasterImages).toHaveLength(4);
    for (const image of rasterImages) {
      const source = image.props.source as { height?: number; scale?: number; width?: number };
      expect(source.width).toEqual(expect.any(Number));
      expect(source.height).toEqual(expect.any(Number));
      expect(source.scale).toBe(1);
      expect(source.width!).toBeLessThanOrEqual(2_048);
      expect(source.height!).toBeLessThanOrEqual(2_048);
      expect(source.width! * source.height!).toBeLessThanOrEqual(4_194_304);
    }
  });

  it('keeps the selected target centered through page settlement', async () => {
    const { view, onSelect } = await renderGallery(previewItems(6, 'settle'), 2);
    const currentOwner = previewImage(view, 2).props.mockImageInstanceToken;
    const targetOwner = previewImage(view, 3).props.mockImageInstanceToken;
    const recycledOwner = previewImage(view, 1).props.mockImageInstanceToken;
    const centeredImage = () => {
      const selectedSlot = view
        .getAllByTestId(/^preview-physical-slot-/)
        .find((slot) => slot.props.pointerEvents === 'auto');
      expect(selectedSlot).toBeTruthy();
      return within(selectedSlot!).getByTestId(/^preview-image-/);
    };

    expect(centeredImage().props.mockImageInstanceToken).toBe(currentOwner);
    expect(await swipePreviewNext(view)).toEqual({ active: true, failed: false });

    expect(onSelect).toHaveBeenLastCalledWith(3);
    expect(centeredImage().props.testID).toBe('preview-image-3');
    expect(centeredImage().props.mockImageInstanceToken).toBe(targetOwner);
    expect(previewImage(view, 4).props.mockImageInstanceToken).toBe(recycledOwner);

    await swipePreviewPrevious(view);
    expect(selectedIndices(onSelect)).toEqual([3, 2]);
    expect(centeredImage().props.testID).toBe('preview-image-2');
    expect(centeredImage().props.mockImageInstanceToken).toBe(currentOwner);
  });

  it('gives pinch and a late second finger exclusive ownership of the index', async () => {
    const { view, onSelect } = await renderGallery(previewItems(3, 'pinch'), 1);

    await performPreviewGesture(view, { pointers: 2, translationX: -500, translationY: 80, velocityX: -1_000 });
    await performPreviewGesture(view, {
      pointers: 1,
      pointersOnMove: 2,
      translationX: -500,
      translationY: 10,
      velocityX: -1_000
    });
    await zoomPreview(view, 1, 2);
    await swipePreviewNext(view);

    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('2/3')).toBeTruthy();
  });

  it('commits a slow swipe only after the distance threshold', async () => {
    const { view, onSelect } = await renderGallery(previewItems(3, 'slow'), 1);

    await performPreviewGesture(view, { translationX: -50, translationY: 4, velocityX: -100 });
    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('2/3')).toBeTruthy();

    await performPreviewGesture(view, { translationX: -200, translationY: 4, velocityX: -200 });
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(view.getByText('3/3')).toBeTruthy();
  });

  it('rebuilds an idle non-adjacent external index without emitting a selection', async () => {
    const { view, onSelect, savedIndices, syncSelection } = await renderGallery(previewItems(6, 'window'), 2);
    await syncSelection(4);
    await waitFor(() => expect(view.getByText('5/6')).toBeTruthy());
    expect(mockZoomResets).toHaveBeenCalledWith('2');
    mockZoomResets.mockClear();
    onSelect.mockClear();

    await fireEvent.press(view.getByLabelText('保存图片'));

    expect(view.getByText('5/6')).toBeTruthy();
    expect(previewImage(view, 4)).toBeTruthy();
    expectNoCalls({ onSelect, mockZoomResets });
    expect(savedIndices).toEqual([4]);
  });

  it('keeps the ring usable after a non-adjacent external rebuild', async () => {
    const { view, onSelect, savedIndices, syncSelection } = await renderGallery(previewItems(6, 'fenced'), 2);
    await syncSelection(4);
    await waitFor(() => expect(view.getByText('5/6')).toBeTruthy());
    onSelect.mockClear();

    await fireEvent.press(view.getByLabelText('保存图片'));

    expect(view.getByText('5/6')).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    expect(savedIndices).toEqual([4]);

    await swipePreviewNext(view);
    await waitFor(() => expect(view.getByText('6/6')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('保存图片'));

    expect(onSelect).toHaveBeenLastCalledWith(5);
    expect(savedIndices).toEqual([4, 5]);
  });

  it('owns continuous middle transitions and both ring edges without losing logical order', async () => {
    const { view, onSelect, savedIndices } = await renderGallery(previewItems(7, 'ordered'));
    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    await swipePreviewNext(view);
    for (let logicalIndex = 2; logicalIndex <= 6; logicalIndex += 1) {
      await swipePreviewNext(view);
      expect(view.getByText(`${logicalIndex + 1}/7`)).toBeTruthy();
    }
    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    await swipePreviewNext(view);
    expect(view.getByText('7/7')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(savedIndices).toEqual([6]);

    await swipePreviewPrevious(view);
    expect(view.getByText('6/7')).toBeTruthy();
    for (let logicalIndex = 4; logicalIndex >= 0; logicalIndex -= 1) {
      await swipePreviewPrevious(view);
      expect(view.getByText(`${logicalIndex + 1}/7`)).toBeTruthy();
    }

    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(selectedIndices(onSelect)).toEqual([1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1, 0]);
    expect(mockZoomResets.mock.calls.map(([index]) => Number(index))).toEqual([0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]);
  });

  it('settles an immediate cache hit when its native callbacks arrive during mount', async () => {
    const view = await renderPreview([
      previewItem('https://example.com/fast-cache.png', 'https://example.com/fast-cache-thumb.png')
    ]);

    expect(previewImage(view)).toBeVisible();
    expectNoTexts(view, '图片加载中...', '图片加载失败');
  });

  it('keeps the same preview request through layout and unrelated renders without normalizing the URL again', async () => {
    const original = 'https://example.com/stable-request.png';
    const preview = previewProps([previewItem(original, 'https://example.com/stable-thumb.png')]);
    const modal = () => <ImagePreviewModal preview={preview} {...callbacks()} />;
    const normalize = jest.spyOn(imageRequestSource, 'normalizeImagePreviewUrl');
    try {
      const view = await render(modal());
      const first = previewImage(view);
      expect(normalize).toHaveBeenCalledWith(original);
      normalize.mockClear();
      await fireEvent(first, 'load', { source: { height: 900, width: 1_600 } });
      await view.rerender(modal());
      expect(previewImage(view).props.recyclingKey).toBe(first.props.recyclingKey);
      expect(normalize.mock.calls.filter(([url]) => url === original)).toHaveLength(0);
    } finally {
      normalize.mockRestore();
    }
  });

  it('publishes fullscreen readiness only after the original is displayed', async () => {
    const view = await renderPreview([
      previewItem(
        'https://example.com/fullscreen-ready-original.png',
        'https://example.com/fullscreen-ready-display.png'
      )
    ]);
    const image = previewImage(view);

    expect(view.getByText('图片加载中...')).toBeVisible();
    expect(originalImageDisplayRevision(originalImageDisplayIdentity(image.props.source))).toBe(0);
    await fireEvent(image, 'load', { source: { height: 900, width: 1_600 } });
    expect(view.getByText('图片加载中...')).toBeVisible();
    expect(originalImageDisplayRevision(originalImageDisplayIdentity(image.props.source))).toBe(0);
    await fireEvent(image, 'display');
    expect(view.queryByText('图片加载中...')).toBeNull();
    expect(previewImage(view)).toBeVisible();
    expect(originalImageDisplayRevision(originalImageDisplayIdentity(image.props.source))).toBe(1);
  });

  it('shows one active failure and retries only that page', async () =>
    withFetch404(async () => {
      const view = await renderPreview([
        previewItem('https://example.com/broken.png', 'https://example.com/broken-thumb.png'),
        previewItem('https://example.com/neighbor.png', 'https://example.com/neighbor-thumb.png')
      ]);
      const failedKey = previewImage(view).props.recyclingKey;
      const neighborKey = previewImage(view, 1).props.recyclingKey;

      await fireEvent(previewImage(view), 'error');
      await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());
      expect(view.queryByTestId('preview-image-0')).toBeNull();

      await fireEvent.press(view.getByLabelText('重试加载图片'));

      expect(view.getByText('图片加载中...')).toBeTruthy();
      expect(previewImage(view).props.recyclingKey).not.toBe(failedKey);
      expect(previewImage(view, 1).props.recyclingKey).toBe(neighborKey);
    }));

  it('settles the retried preview while ignoring callbacks from the failed request', async () =>
    withFetch404(async (fetchSpy) => {
      const view = await renderPreview([previewItem('https://example.com/retry-stale.png')]);
      const failedImage = previewImage(view);
      const lateDisplay = failedImage.props.onDisplay as () => void;
      const lateError: (() => void) | undefined = failedImage.props.onError;
      await fireEvent(failedImage, 'error');
      await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());
      const rendersBeforeRetry = mockZoomRenders;
      await fireEvent.press(view.getByLabelText('重试加载图片'));
      expect(mockZoomRenders - rendersBeforeRetry).toBe(1);

      await act(async () => lateDisplay());

      expect(view.getByText('图片加载中...')).toBeTruthy();
      await fireEvent(previewImage(view), 'display');
      expect(view.queryByText('图片加载中...')).toBeNull();
      await act(async () => lateError?.());
      expectNoTexts(view, '图片加载失败', '图片加载中...');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }));

  it('handles a real horizontal gesture without looping and toggles the centered chrome on a single tap', async () => {
    const { view, onSelect } = await renderGallery(previewItems(3, 'tap-chrome'), 1);

    expect(view.getByText('2/3')).toBeTruthy();
    const glass = view.getAllByTestId('navigation-glass-media');
    expect(glass).toHaveLength(3);
    expect(glass[0].props.blurTarget.current).toBeTruthy();
    for (const surface of glass) {
      expect(surface.props.blurTarget.current).toBe(glass[0].props.blurTarget.current);
    }
    expect(within(view.getByTestId('image-preview-glass-content')).queryByLabelText('关闭图片预览')).toBeNull();
    expectNoLabels(view, '上一张图片', '下一张图片');
    await swipePreviewNext(view);
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(view.getByText('3/3')).toBeTruthy();
    await swipePreviewNext(view);
    expect(onSelect).toHaveBeenCalledTimes(1);

    await fireEvent(previewZoom(view, 2), 'tap', {});
    expectNoLabels(view, '关闭图片预览', '保存图片');
    expect(view.queryAllByTestId('navigation-glass-media')).toHaveLength(0);
    await fireEvent(previewZoom(view, 2), 'tap', {});
    expectLabels(view, '关闭图片预览', '保存图片');
    expect(view.getAllByTestId('navigation-glass-media')).toHaveLength(3);
  });

  it.each(['v2ex', null] as const)(
    'commits only the requested images when opening and reopening a %s preview',
    async (contentSource) => {
      const first = previewItem('https://example.com/first-visible-a.png');
      const second = previewItem('https://example.com/first-visible-b.png');
      const visibleCommits: (string | null)[][] = [];
      const props = callbacks();
      function PreviewCommitProbe({ preview }: Pick<React.ComponentProps<typeof ImagePreviewModal>, 'preview'>) {
        React.useLayoutEffect(() => {
          if (preview) visibleCommits.push([...mockCommittedPreviewImages.values()]);
        });
        return <ImagePreviewModal preview={preview} {...props} />;
      }
      const view = await render(<PreviewCommitProbe preview={null} />);

      await view.rerender(<PreviewCommitProbe preview={{ contentSource, items: [first], index: 0 }} />);
      const firstOpen = visibleCommits.at(-1);
      expect(previewImage(view).props.source.uri).toBe(first.originalUri);
      await view.rerender(<PreviewCommitProbe preview={null} />);
      expect(view.queryByTestId('image-preview-ring')).toBeNull();
      await view.rerender(<PreviewCommitProbe preview={{ contentSource, items: [second], index: 0 }} />);
      const reopen = visibleCommits.at(-1);
      expect(previewImage(view).props.source.uri).toBe(second.originalUri);

      expect({ firstOpen, reopen }).toEqual({ firstOpen: [first.originalUri], reopen: [second.originalUri] });
    }
  );

  it('ignores queued page and image callbacks after a preview closes and reopens', async () => {
    mockDeferAnimations = true;
    const props = callbacks();
    const firstItems = [
      previewItem('https://example.com/closed-page-a.png'),
      previewItem('https://example.com/closed-page-adjacent.png')
    ];
    const secondItem = previewItem('https://example.com/reopened-page-b.png');
    const view = await render(<ImagePreviewModal preview={previewProps(firstItems)} {...props} />);
    const lateDisplay = previewImage(view).props.onDisplay as () => void;
    await swipePreviewNext(view);
    expect(mockDeferredAnimationCallbacks).toHaveLength(1);

    await fireEvent.press(view.getByLabelText('关闭图片预览'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await view.rerender(<ImagePreviewModal preview={null} {...props} />);
    expect(mockPreviewImageUnmounts.mock.calls.map(([testID]) => testID).sort()).toEqual([
      'preview-image-0',
      'preview-image-1'
    ]);
    await view.rerender(<ImagePreviewModal preview={previewProps([secondItem])} {...props} />);
    await flushNextPreviewAnimation();
    await act(lateDisplay);

    expect(props.onSelect).not.toHaveBeenCalled();
    expect(previewImage(view).props.source.uri).toBe(secondItem.originalUri);
    expect(view.getByText('图片加载中...')).toBeTruthy();
  });

  it('restores controls when a hidden preview is closed and opened again', async () => {
    const preview = previewProps([previewItem('https://example.com/reopen.png')]);
    const props = callbacks();
    const view = await render(<ImagePreviewModal preview={preview} {...props} />);
    await fireEvent(previewZoom(view), 'tap', {});
    expect(view.queryByLabelText('关闭图片预览')).toBeNull();

    await view.rerender(<ImagePreviewModal preview={null} {...props} />);
    await view.rerender(<ImagePreviewModal preview={preview} {...props} />);

    expectLabels(view, '关闭图片预览', '保存图片');
  });

  it('keeps a reopened preview visible when the previous pull-close reaches RN late', async () => {
    const first = previewProps([previewItem('https://example.com/old-pull.png')]);
    const second = previewProps([previewItem('https://example.com/new-opening.png')]);
    function PreviewHost() {
      const [preview, setPreview] = React.useState<typeof first | null>(first);
      return (
        <>
          <Pressable accessibilityLabel="打开另一张图片" onPress={() => setPreview(second)}>
            <Text>打开另一张图片</Text>
          </Pressable>
          <ImagePreviewModal preview={preview} onClose={() => setPreview(null)} onSelect={() => undefined} />
        </>
      );
    }
    const view = await render(<PreviewHost />);
    mockDeferRNCallbacks = true;
    await pullPreviewDown(view);
    expect(mockDeferredRNCallbacks).toHaveLength(1);

    const [modal] = view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function');
    await fireEvent(modal, 'requestClose');
    expect(view.queryByTestId('image-preview-ring')).toBeNull();
    await fireEvent.press(view.getByLabelText('打开另一张图片'));
    expect(previewImage(view).props.source.uri).toBe(second.items[0].originalUri);
    await act(() => mockDeferredRNCallbacks.shift()?.());

    expect(previewImage(view).props.source.uri).toBe(second.items[0].originalUri);
    expect(view.getByLabelText('关闭图片预览')).toBeTruthy();
    await pullPreviewDown(view);
    await pullPreviewDown(view);
    expect(mockDeferredRNCallbacks).toHaveLength(1);
    await act(() => mockDeferredRNCallbacks.shift()?.());
    expect(view.queryByTestId('image-preview-ring')).toBeNull();
  });

  it('reopens a previously displayed original without restoring its spinner', async () =>
    withFakeMediaTimers(async () => {
      const preview = previewProps([previewItem('https://example.com/reopen-displayed.png')]);
      const props = callbacks();
      const view = await render(<ImagePreviewModal preview={preview} {...props} />);
      const firstImage = previewImage(view);
      const recyclingKey = firstImage.props.recyclingKey;

      expect(view.getByText('图片加载中...')).toBeTruthy();
      await fireEvent(firstImage, 'display');
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(originalImageDisplayRevision(originalImageDisplayIdentity(firstImage.props.source))).toBeGreaterThan(0);

      await view.rerender(<ImagePreviewModal preview={null} {...props} />);
      await view.rerender(<ImagePreviewModal preview={preview} {...props} />);

      const reopenedImage = previewImage(view);
      expect(reopenedImage.props.recyclingKey).toBe(recyclingKey);
      expect(view.queryByText('图片加载中...')).toBeNull();
      await fireEvent(reopenedImage, 'loadStart');
      expect(view.queryByText('图片加载中...')).toBeNull();

      await act(async () => jest.advanceTimersByTime(30_000));
      expect(view.getByText('图片加载失败')).toBeTruthy();
      await fireEvent.press(view.getByText('重试'));
      expect(view.getByText('图片加载中...')).toBeTruthy();
    }));

  it('shows an already displayed adjacent page without restoring its spinner', async () => {
    const view = await renderPreview([
      previewItem('https://example.com/current.png'),
      previewItem('https://example.com/preloaded.png')
    ]);
    await displayPreviewImage(view, 0);
    await displayPreviewImage(view, 1);
    await swipePreviewNext(view);

    expect(view.queryByText('图片加载中...')).toBeNull();
  });

  it('updates the active zoom ceiling from the original pixel dimensions', async () => {
    const view = await renderPreview([previewItem('https://example.com/resolution.png')]);
    expect(previewZoom(view).props.maxScale).toBe(6);

    await loadPreviewImage(view, 0, { height: 480, width: 640 });

    expect(previewZoom(view).props.maxScale).toBe(3);
  });

  it('plays a natively decoded animated SVG only on the selected preview page and retains its bitmap on failure', async () => {
    const view = await renderPreview([
      previewItem('https://example.com/plain'),
      previewItem('https://example.com/drawing')
    ]);
    await loadAndDisplayPreview(view, 1, NATIVE_SVG_SOURCE);
    expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
    await swipePreviewNext(view);
    const player = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
    expect(player.props.source.html).toContain(Buffer.from(ANIMATED_SVG).toString('base64'));
    expect(flatStyle(previewImage(view, 1)).opacity).not.toBe(0);
    await fireSvgReady(player);
    expect(flatStyle(previewImage(view, 1)).opacity).toBe(0);
    await fireSvgCrash(player);
    expect(flatStyle(previewImage(view, 1)).opacity).not.toBe(0);
    expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
    expect(previewImage(view, 1)).toBeTruthy();
  });

  it.each([true, false])(
    'holds the native SVG bitmap through the first compositor callback (ready=%s)',
    async (ready) => {
      const pending = Promise.withResolvers<boolean>();
      const waitForAnimationFrame = jest.fn<(target: number) => Promise<boolean>>(() => pending.promise);
      NativeModules.SvgRendererModule = { ...NativeModules.SvgRendererModule, waitForAnimationFrame };
      const view = await renderPreview([previewItem('https://example.com/frame')]);
      await loadAndDisplayPreview(view, 0, NATIVE_SVG_SOURCE);
      const player = view.getByTestId('compatible-svg-document-view');
      await fireEvent(player, 'message', { nativeEvent: { target: 45, data: svgReadyMessage(player) } });
      expect(waitForAnimationFrame).toHaveBeenCalledWith(45);
      expect(flatStyle(previewImage(view)).opacity).not.toBe(0);
      await act(async () => pending.resolve(ready));
      expect(flatStyle(previewImage(view)).opacity === 0).toBe(ready);
      expect(Boolean(view.queryByTestId('compatible-svg-document-view'))).toBe(ready);
    }
  );

  it('releases the SVG document in the background and holds the bitmap until the new player is ready', async () => {
    const view = await renderPreview([previewItem('https://example.com/svg-background')]);
    await loadAndDisplayPreview(view, 0, NATIVE_SVG_SOURCE);
    const first = view.getByTestId('compatible-svg-document-view');
    await fireSvgReady(first);
    expect(flatStyle(previewImage(view, 0)).opacity).toBe(0);
    await changeAppState('background');
    expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
    expect(flatStyle(previewImage(view, 0)).opacity).not.toBe(0);
    await changeAppState('active');
    const second = view.getByTestId('compatible-svg-document-view');
    expect(flatStyle(previewImage(view, 0)).opacity).not.toBe(0);
    await fireSvgReady(second);
    expect(flatStyle(previewImage(view, 0)).opacity).toBe(0);
  });

  it('alternates cached movement and sharp settled SVG detail with the controls visible', async () => {
    const view = await renderPreview([previewItem('https://example.com/vector')]);
    await loadPreviewImage(view, 0, { height: 480, width: 640, mediaType: 'image/svg+xml' }, 'disk');

    expect(previewImage(view).props.svgPreview.scale).toBe(1);
    await fireEvent(previewZoom(view), 'pinchStart');
    mockZoomScale = 2;
    mockZoomVisibleRect = { x: 25, y: 50, width: 50, height: 50 };
    await fireEvent(previewZoom(view), 'gestureEnd');
    expect(previewImage(view).props.svgPreview).toEqual({ scale: 2, x: 0.25, y: 0.5, width: 0.5, height: 0.5 });
    expectLabels(view, '关闭图片预览', '保存图片');

    await fireEvent(previewZoom(view), 'panStart');
    expect(previewImage(view).props.svgPreview.scale).toBe(1);
    mockZoomScale = 1;
    await fireEvent(previewZoom(view), 'gestureEnd');
    expect(previewImage(view).props.svgPreview.scale).toBe(1);
  });

  it('fits the page to the original dimensions once they are known', async () => {
    const view = await renderPreview({
      contentSource: null,
      items: [
        {
          displaySize: { height: 800, width: 400 },
          displayUri: 'https://example.com/stable-thumb.png',
          originalUri: 'https://example.com/stable-original.png'
        }
      ],
      index: 0
    });
    const before = flatStyle(view.getByTestId('preview-zoom-content-0'));

    await fireEvent(previewImage(view), 'load', { source: { height: 400, width: 1_600 } });

    const after = flatStyle(view.getByTestId('preview-zoom-content-0'));
    expect(after).not.toMatchObject({ height: before.height, width: before.width });
    expect(after.width / after.height).toBeCloseTo(4);
  });

  it.each(['topic', 'message'] as const)('reports both image descriptions from a %s gallery', async (entry) => {
    const html =
      '<img src="https://linux.do/one.png" alt="第一张说明"><img src="https://linux.do/two.png" alt="第二张说明">';
    const descriptors =
      entry === 'topic'
        ? compileForumContent({ html, role: 'opening', source: 'linuxdo' }).previewImages
        : createNotificationImagePreviewReader('https://linux.do')({
            title: '私信',
            notification: privateConversationMessage('201', {
              source: 'linuxdo',
              id: 'fixture',
              actor: { name: 'Fixture' },
              title: '私信',
              unread: false
            }),
            contentHtml: html
          });
    const { items } = projectImagePreviewCatalog(prepareImagePreviewCatalog(descriptors, 360, 1));
    const view = await renderPreview(items);
    const firstPage = view.getByLabelText('图片预览，第 1 张，共 2 张');
    expect(firstPage.props.accessibilityValue.text).toBe('第一张说明，第 1 张，共 2 张');
    await firePreviewA11y(view, 1, 2, 'increment');
    const secondPage = view.getByLabelText('图片预览，第 2 张，共 2 张');
    expect(secondPage.props.accessibilityValue.text).toBe('第二张说明，第 2 张，共 2 张');
  });

  it('exposes bounded adjustable page actions and Android Back closes the modal', async () => {
    const { view, onClose, onSelect } = await renderGallery(previewItems(2, 'a11y-bounded'));

    await firePreviewA11y(view, 1, 2, 'decrement');
    expectNoCalls({ onSelect, mockZoomResets });
    await firePreviewA11y(view, 1, 2, 'increment');
    expect(onSelect).toHaveBeenLastCalledWith(1);
    expect(mockZoomResets.mock.calls).toEqual([['0']]);
    const secondAccessibility = view.getByLabelText('图片预览，第 2 张，共 2 张');
    expect(secondAccessibility.props.accessibilityValue.text).toBe('第 2 张，共 2 张');
    await firePreviewA11y(view, 2, 2, 'increment');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(mockZoomResets.mock.calls).toEqual([['0']]);
    const [modal] = view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function');
    await fireEvent(modal, 'requestClose');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('applies the latest requested index after the active transition settles', async () => {
    const { view, onSelect } = await renderGallery(previewItems(4, 'queued'), 1);
    mockDeferAnimations = true;

    await firePreviewA11y(view, 2, 4, 'increment');
    await firePreviewA11y(view, 2, 4, 'decrement');
    expect(onSelect).not.toHaveBeenCalled();
    expect(mockZoomResets.mock.calls).toEqual([['1']]);

    await flushNextPreviewAnimation();
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
    await flushNextPreviewAnimation();

    expect(selectedIndices(onSelect)).toEqual([2, 1]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
    expect(view.getByText('2/4')).toBeTruthy();
  });

  it('resets zoom once per accessibility step while preserving rapid consecutive paging', async () => {
    const { view, onSelect } = await renderGallery(previewItems(4, 'a11y-rapid'));
    await zoomPreview(view, 0, 2.5, 'pinchStart');
    expect(previewZoom(view).props.panEnabled).toBe(true);

    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    for (let step = 0; step < 3; step += 1) await firePreviewA11y(view, 1, 4, 'increment');

    expect(onSelect).not.toHaveBeenCalled();
    expect(mockZoomResets.mock.calls).toEqual([['0']]);
    expect(previewZoom(view).props.panEnabled).toBe(false);

    await flushPreviewStep();
    expect(selectedIndices(onSelect)).toEqual([1]);
    expect(mockZoomResets.mock.calls).toEqual([['0'], ['1']]);

    await flushPreviewStep();
    expect(selectedIndices(onSelect)).toEqual([1, 2]);
    expect(mockZoomResets.mock.calls).toEqual([['0'], ['1'], ['2']]);

    await flushPreviewStep();
    expect(selectedIndices(onSelect)).toEqual([1, 2, 3]);
    expect(mockZoomResets.mock.calls).toEqual([['0'], ['1'], ['2']]);
    expect(view.getByText('4/4')).toBeTruthy();
  });

  it('takes a turning page back under the finger, then catches its return without selecting the interrupted page', async () => {
    const { view, onSelect } = await renderGallery(previewItems(5, 'takeover'), 1);
    const width = Dimensions.get('window').width;
    mockDeferAnimations = true;

    await performPreviewGesture(view, { translationX: -0.2 * width });
    const turning = mockDeferredAnimationCallbacks.shift()!;
    turning.advance(0.5);
    expect(turning.position()).toBeCloseTo(-0.6 * width);

    await performPreviewGesture(view, {
      translationX: 0.42 * width,
      afterUpdate: () => expect(turning.position()).toBeCloseTo(-0.18 * width)
    });
    const returning = mockDeferredAnimationCallbacks.shift()!;
    await act(() => turning(true));
    expect(onSelect).not.toHaveBeenCalled();
    returning.advance(0.5);

    await performPreviewGesture(view, {
      translationX: -0.22 * width,
      afterUpdate: () => expect(returning.position()).toBeCloseTo(-0.31 * width)
    });
    await act(() => returning(true));
    expect(onSelect).not.toHaveBeenCalled();
    await flushNextPreviewAnimation();

    expect(onSelect.mock.calls).toEqual([[2]]);
    expect(view.getByText('3/5')).toBeTruthy();
    expect(mockZoomResets.mock.calls).toEqual([['1']]);
  });

  it('continues across the next page when a second same-direction swipe starts nearer that page', async () => {
    const { view, onSelect, savedIndices } = await renderGallery(previewItems(5, 'rapid'), 1);
    const width = Dimensions.get('window').width;
    mockDeferAnimations = true;
    await performPreviewGesture(view, { translationX: -0.24 * width });
    const interrupted = mockDeferredAnimationCallbacks.shift()!;
    interrupted.advance(0.7);
    let release!: () => void;
    await performPreviewGesture(view, {
      translationX: -0.53 * width,
      holdRelease: (finish) => {
        release = finish;
      }
    });

    await act(() => interrupted(true));
    expect(interrupted.position()).toBeCloseTo(-0.302 * width);
    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(previewImage(view, 3)).toBeTruthy();
    expect(view.getByLabelText('图片预览，第 2 张，共 5 张')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(savedIndices).toEqual([1]);
    expect(onSelect).not.toHaveBeenCalled();
    await act(release);
    await flushNextPreviewAnimation();
    expect(onSelect.mock.calls).toEqual([[3]]);
    expect(view.getByLabelText('图片预览，第 4 张，共 5 张')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(savedIndices).toEqual([1, 3]);
    expect(mockZoomResets.mock.calls).toEqual([['1']]);
  });

  it('returns to the selected image when an interrupted drag is canceled or becomes a pinch', async () => {
    const { view, onSelect } = await renderGallery(previewItems(4, 'cancel-turn'), 1);
    mockDeferAnimations = true;
    for (const input of [{ canceled: true }, { pointersOnMove: 2 }]) {
      await swipePreviewNext(view);
      const interrupted = mockDeferredAnimationCallbacks.shift()!;
      interrupted.advance(0.4);
      await performPreviewGesture(view, { ...input, translationX: 100 });
      await act(() => interrupted(true));
      await flushNextPreviewAnimation();
      expect(onSelect).not.toHaveBeenCalled();
      expect(view.getByText('2/4')).toBeTruthy();
      expect(interrupted.position()).toBe(0);
    }
  });

  it('rebuilds to the latest external index only after the active transition settles', async () => {
    const { view, onSelect, syncSelection } = await renderGallery(previewItems(4, 'external'), 1);
    mockDeferAnimations = true;

    await firePreviewA11y(view, 2, 4, 'increment');
    await syncSelection(3);
    expect(view.getByText('2/4')).toBeTruthy();

    await flushNextPreviewAnimation();

    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('4/4')).toBeTruthy();
    expect(previewImage(view, 3)).toBeTruthy();
  });

  it('shows a disabled save state until the save promise settles', async () => {
    const saving = Promise.withResolvers<void>();
    const onSave = jest.fn(() => saving.promise);
    const view = await renderPreview([previewItem('https://example.com/save.png')], { onSave });

    const button = view.getByLabelText('保存图片');
    await act(async () => {
      await fireEvent.press(button);
      await fireEvent.press(button);
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(view.getByText('保存中…')).toBeTruthy();
    const saveButton = flatStyle(view.getByLabelText('保存图片'));
    expect(saveButton.height).toBeUndefined();
    expect(saveButton.minHeight).toBeGreaterThanOrEqual(44);
    expect(view.getByLabelText('保存图片').props.accessibilityState).toEqual({ busy: true, disabled: true });
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(onSave).toHaveBeenCalledTimes(1);

    await act(async () => saving.resolve());
    expect(view.getByText('保存')).toBeTruthy();
  });

  it('settles a stalled active preview within the 30 second budget', async () =>
    withDiagnostics((recordedEvents) =>
      withFakeMediaTimers(async () => {
        const view = await renderPreview([
          previewItem('https://example.com/stalled.png'),
          previewItem('https://example.com/next.png')
        ]);
        const stalledImage = previewImage(view);
        const lateDisplay = stalledImage.props.onDisplay as () => void;
        await fireEvent(stalledImage, 'loadStart');
        await act(async () => jest.advanceTimersByTime(30_000));

        expect(view.getByText('图片加载失败')).toBeTruthy();
        expect(view.queryByTestId('preview-image-0')).toBeNull();
        expect(mockPreviewImageUnmounts).toHaveBeenCalledWith('preview-image-0');
        await act(lateDisplay);
        expect(view.getByText('图片加载失败')).toBeTruthy();
        expect(view.queryByTestId('preview-image-0')).toBeNull();
        const events = recordedEvents.filter((event) => event.operation === 'load');
        expect(events).toContainEqual(expect.objectContaining({ area: 'media', phase: 'intent', surface: 'preview' }));
        const timeoutEvent = events.find((event) => event.outcome === 'failure' && event.terminalReason === 'timeout');
        expect(timeoutEvent).toBeTruthy();
        expect(timeoutEvent).not.toHaveProperty('displayMs');
        await swipePreviewNext(view);
        expect(previewImage(view, 1).props.allowDownscaling).toBe(true);
        expect(previewImage(view, 1).props.cachePolicy).toBe('disk');
      })
    ));

  it('treats advancing bytes as progress and times out only after 30 seconds without progress', async () =>
    withFakeMediaTimers(async () => {
      const view = await renderPreview([previewItem('https://example.com/slow-progress.png')]);
      const image = previewImage(view);
      await fireEvent(image, 'loadStart');

      await act(async () => jest.advanceTimersByTime(20_000));
      const rendersBeforeProgress = mockZoomRenders;
      await fireEvent(image, 'progress', { loaded: 1_024, total: 8_192 });
      expect(mockZoomRenders).toBe(rendersBeforeProgress);
      await act(async () => jest.advanceTimersByTime(20_000));
      expect(view.queryByText('图片加载失败')).toBeNull();

      await fireEvent(image, 'progress', { loaded: 2_048, total: 8_192 });
      await act(async () => jest.advanceTimersByTime(20_000));
      expect(view.queryByText('图片加载失败')).toBeNull();

      await fireEvent(image, 'progress', { loaded: 3_072, total: 8_192 });
      await act(async () => jest.advanceTimersByTime(10_000));
      await fireEvent(image, 'loadStart');
      await fireEvent(image, 'progress', { loaded: 1_024, total: 8_192 });
      await fireEvent(image, 'progress', { loaded: 3_072, total: 8_192 });
      await act(async () => jest.advanceTimersByTime(19_999));

      expect(view.queryByText('图片加载失败')).toBeNull();
      expect(previewImage(view)).toBeTruthy();

      await act(async () => jest.advanceTimersByTime(1));

      expect(view.getByText('图片加载失败')).toBeTruthy();
      expect(view.queryByTestId('preview-image-0')).toBeNull();
    }));

  it('summarizes active preview progress, cache and display timing without logging the URL', async () =>
    withDiagnostics((recordedEvents) =>
      withFakeMediaTimers(async () => {
        const privateUrl = 'https://secret.example/original.png?token=ULTRA_FAKE_SECRET_9';
        const view = await renderPreview([previewItem(privateUrl, 'https://secret.example/display.png')]);
        const image = previewImage(view);
        await fireEvent(image, 'loadStart');
        jest.setSystemTime(1_010);
        await fireEvent(image, 'progress', { loaded: 4096, total: 8192 });
        await fireEvent(image, 'progress', { loaded: 2048, total: 8192 });
        jest.setSystemTime(1_020);
        await fireEvent(image, 'load', {
          cacheType: 'disk',
          source: { height: 600, mediaType: 'image/png', url: privateUrl, width: 400 }
        });
        jest.setSystemTime(1_030);
        await fireEvent(image, 'display');

        const events = recordedEvents.filter((event) => event.operation === 'load');
        expect(events[0]).toMatchObject({
          candidateKind: 'lightbox',
          mediaRef: expect.stringMatching(/^media-\d+$/),
          mediaRole: 'preview-active'
        });
        expect(events.at(-1)).toMatchObject({
          cacheType: 'disk',
          displayMs: 30,
          firstProgressMs: 10,
          loadedBytes: 2048,
          loadMs: 20,
          sourceHeight: 600,
          sourceWidth: 400,
          totalBytes: 8192
        });
        expect(JSON.stringify(recordedEvents)).not.toContain(privateUrl);
        expect(JSON.stringify(recordedEvents)).not.toContain('ULTRA_FAKE_SECRET_9');
      }, 1_000)
    ));

  it('keeps adjacent preview warmup outside active media diagnostics', async () =>
    withDiagnostics(async (recordedEvents) => {
      const view = await renderPreview([
        previewItem('https://example.com/active.png'),
        previewItem('https://example.com/adjacent.png')
      ]);
      const intentCount = recordedEvents.filter((event) => event.phase === 'intent').length;
      const adjacent = previewImage(view, 1);
      await fireEvent(adjacent, 'loadStart');
      await fireEvent(adjacent, 'progress', { loaded: 10, total: 20 });
      await loadAndDisplayPreview(
        view,
        1,
        { height: 200, mediaType: 'image/png', url: 'https://example.com/adjacent.png', width: 300 },
        'memory'
      );

      expect(recordedEvents.filter((event) => event.phase === 'intent')).toHaveLength(intentCount);
    }));

  it('starts user-visible timing when a warming adjacent page becomes active', async () =>
    withDiagnostics((recordedEvents) =>
      withFakeMediaTimers(async () => {
        const view = await renderPreview([
          previewItem('https://example.com/timing-active.png'),
          previewItem('https://example.com/timing-adjacent.png')
        ]);
        await displayPreviewImage(view, 0);
        await fireEvent(previewImage(view, 1), 'loadStart');
        jest.setSystemTime(6_000);
        await swipePreviewNext(view);
        jest.setSystemTime(6_010);
        await loadPreviewImage(view, 1, { height: 600, mediaType: 'image/png', url: '', width: 400 }, 'disk');
        jest.setSystemTime(6_020);
        await displayPreviewImage(view, 1);

        const successes = recordedEvents.filter((event) => event.outcome === 'success');
        expect(successes.at(-1)).toMatchObject({ displayMs: 20, loadMs: 10 });
      }, 1_000)
    ));

  it('defers incompatible SVG recovery until the page is active', async () => {
    const secondUrl = 'https://example.com/dynamic-preview.svg';
    const fetchResult = Promise.withResolvers<Response>();
    await withMockFetch(async (fetchSpy) => {
      fetchSpy.mockImplementation(() => fetchResult.promise);
      const view = await renderPreview([previewItem('https://example.com/first.png'), previewItem(secondUrl)]);

      await fireEvent(previewImage(view, 1), 'error');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();

      await swipePreviewNext(view);
      expect(view.queryByTestId('preview-image-1')?.props.allowDownscaling).toBe(true);
      await act(async () =>
        fetchResult.resolve(
          svgResponse(
            '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text><tspan>report</tspan></text><animate attributeName="opacity" /></svg>'
          )
        )
      );
      const documentView = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await fireSvgReady(documentView);
      expect(view.queryByText('图片加载中...')).toBeNull();
    });
  });

  it('releases SVG artifact work when its logical page leaves the physical window', async () => {
    const imageUrl = 'https://example.com/preview-unmounted-native-late.svg';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><text>late</text></svg>';
    let resolveNativeDocument: ((value: { base64: string }) => void) | undefined;
    const fetchSvgDocument = jest.fn(
      () =>
        new Promise<{ base64: string }>((resolve) => {
          resolveNativeDocument = resolve;
        })
    );
    NativeModules.SvgRendererModule = {
      fetchSvgDocument,
      renderPoster: mockRenderSvgPoster,
      cancelSvgRequest: jest.fn()
    };
    const { modal } = createPreviewHost([previewItem(imageUrl), ...previewItems(3, 'preview-window')]);
    const view = await render(modal(0));

    await fireEvent(previewImage(view), 'error');
    await waitFor(() => expect(fetchSvgDocument).toHaveBeenCalledTimes(1));

    await view.rerender(modal(3));
    await waitFor(() => expect(view.queryByTestId('preview-page-0')).toBeNull());
    await act(async () => {
      resolveNativeDocument?.({ base64: Buffer.from(svg).toString('base64') });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRenderSvgPoster).not.toHaveBeenCalled();
    expect(view.queryByTestId('preview-svg-poster-0')).toBeNull();
    expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
  });

  it.each([
    { noStore: true, animated: false },
    { noStore: false, animated: false },
    { noStore: true, animated: true },
    { noStore: false, animated: true }
  ])(
    'honors SVG storage policy after slot reuse (noStore=$noStore, animated=$animated)',
    async ({ noStore, animated }) => {
      const svg = animated ? ANIMATED_SVG : '<svg xmlns="http://www.w3.org/2000/svg"><text>status</text></svg>';
      const fetchSvgDocument = jest.fn(async () => ({ base64: Buffer.from(svg).toString('base64'), noStore }));
      const firstPoster = svgPoster(noStore ? 'data:image/png;base64,AA==' : 'file:///cache/stored.png');
      const newPoster = svgPoster('data:image/png;base64,AQ==');
      const renderPoster = jest
        .fn<() => Promise<typeof firstPoster>>()
        .mockResolvedValueOnce(firstPoster)
        .mockResolvedValueOnce(newPoster);
      NativeModules.SvgRendererModule = { fetchSvgDocument, renderPoster, cancelSvgRequest: jest.fn() };
      const url = `https://images.invalid/reused-slot-${noStore}-${animated}.svg`;
      const view = await renderPreview([previewItem(url), ...previewItems(3, 'rebind')]);
      const posterId = animated ? 'preview-continuity-0' : 'preview-svg-poster-0';
      await fireEvent(previewImage(view), 'error');
      const first = await waitFor(() => view.getByTestId(posterId));
      expect(first.props.cachePolicy).toBe(noStore ? 'none' : 'disk');
      // A quick return before the first frame still owns this page's decoded SVG.
      await swipePreviewNext(view);
      await swipePreviewPrevious(view);
      expect(fetchSvgDocument).toHaveBeenCalledTimes(1);
      expect(renderPoster).toHaveBeenCalledTimes(1);
      await fireEvent(view.getByTestId(posterId), 'display');
      if (animated) await fireSvgReady(view.getByTestId('compatible-svg-document-view'));
      await revisitFirstPreviewAfterSlotReuse(view);

      if (noStore) {
        expect(view.queryByTestId(posterId)).toBeNull();
        expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
        await fireEvent(previewImage(view), 'error');
      }
      const latest = await waitFor(() => view.getByTestId(posterId));
      expect(latest.props.source.uri).toBe(noStore ? newPoster.uri : firstPoster.uri);
      expect(fetchSvgDocument).toHaveBeenCalledTimes(noStore ? 2 : 1);
      expect(renderPoster).toHaveBeenCalledTimes(noStore ? 2 : 1);
      await fireEvent(latest, 'display');
      if (animated) await fireSvgReady(view.getByTestId('compatible-svg-document-view'));
      expect(view.queryByText('图片加载中...')).toBeNull();
    }
  );

  it('renders an active incompatible SVG in the isolated document view', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text><tspan>active</tspan></text><animate attributeName="opacity" /></svg>',
      async (fetchSpy) => {
        const bodyPosterUrl = 'file:///cache/complex-svg-poster.png';
        const view = await renderPreview([previewItem('https://example.com/active-dynamic.svg', bodyPosterUrl)]);
        const documentView = await openSvgDocument(view);
        expect(view.getByTestId('preview-continuity-0').props).toMatchObject({
          allowDownscaling: true,
          cachePolicy: 'disk',
          source: { uri: bodyPosterUrl }
        });
        const firstContinuityKey = view.getByTestId('preview-continuity-0').props.recyclingKey;
        await fireEvent(view.getByTestId('preview-continuity-0'), 'error');
        await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));
        expect(view.getByTestId('preview-continuity-0').props.recyclingKey).not.toBe(firstContinuityKey);
        expect(view.getByText('图片加载中...')).toBeTruthy();
        await fireSvgReady(documentView);

        expect(view.queryByText('图片加载中...')).toBeNull();
        expect(view.queryByTestId('preview-continuity-0')).toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      }
    ));

  it('keeps Chromium fixed outside zoom and hides it behind the poster', async () =>
    withAnimatedSvgFetch(async (fetchSpy) => {
      const view = await renderPreview([previewItem('https://example.com/zoomed-dynamic.svg')]);
      const documentView = await openSvgDocument(view);
      const documentToken = documentView.props.mockWebViewToken;
      const expectSingleWebView = () => {
        expect(view.getByTestId('compatible-svg-document-view').props.mockWebViewToken).toBe(documentToken);
        expect(mockWebViewMounts).toBe(1);
        expect(mockWebViewUnmounts).toBe(0);
      };
      expectSingleWebView();
      expect(within(previewZoom(view)).queryByTestId('compatible-svg-document-view')).toBeNull();
      const posterKey = view.getByTestId('preview-continuity-0').props.recyclingKey;
      await fireSvgReady(documentView);
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();

      await fireEvent(previewZoom(view), 'doubleTapStart', {});
      expectSingleWebView();
      await fireEvent(view.getByTestId('preview-continuity-0'), 'display');
      expect(svgContainerOpacity(view)).toBe(0);
      expect(view.getByTestId('preview-continuity-0').props.recyclingKey).toBe(posterKey);

      await zoomPreview(view, 0, 3);
      expectSingleWebView();
      expect(svgContainerOpacity(view)).toBe(0);

      await zoomPreview(view, 0, 1);
      await waitFor(() => expect(svgContainerOpacity(view)).not.toBe(0));
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();
      expectSingleWebView();

      await fireEvent(previewZoom(view), 'pinchStart', {});
      expect(svgContainerOpacity(view)).toBe(0);
      expect(view.getByTestId('preview-continuity-0').props.recyclingKey).toBe(posterKey);
      await fireEvent(previewZoom(view), 'gestureEnd');
      await waitFor(() => expectSingleWebView());
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();
      expectCalledOnce({ fetchSpy, mockRenderSvgPoster });
    }));

  it('keeps a rebuilt animation poster when the document settles and the page deactivates', async () =>
    withAnimatedSvgFetch(async (fetchSpy) => {
      const { modal } = createPreviewHost([
        previewItem('https://example.com/deferred-dynamic.svg'),
        previewItem('https://example.com/second.png')
      ]);
      const initialPoster = svgPoster('file:///cache/deferred-initial.png');
      const refreshedPoster = svgPoster('file:///cache/deferred-refreshed.png');
      let resolveRefresh: ((poster: typeof refreshedPoster) => void) | undefined;
      mockRenderSvgPoster.mockResolvedValueOnce(initialPoster).mockImplementationOnce(
        () =>
          new Promise<typeof refreshedPoster>((resolve) => {
            resolveRefresh = resolve;
          })
      );
      const view = await render(modal(0));
      const documentView = await openSvgDocument(view);
      const firstPosterKey = view.getByTestId('preview-continuity-0').props.recyclingKey;

      await fireEvent(view.getByTestId('preview-continuity-0'), 'error');
      await waitFor(() => expect(resolveRefresh).toBeDefined());
      await fireSvgReady(documentView);
      expect(view.queryByText('图片加载中...')).toBeNull();

      await view.rerender(modal(1));
      await waitFor(() => expect(view.queryByTestId('compatible-svg-document-view')).toBeNull());
      await act(async () => resolveRefresh?.(refreshedPoster));
      await view.rerender(modal(0));

      const continuity = await waitFor(() => view.getByTestId('preview-continuity-0'));
      expect(continuity.props.source).toMatchObject({ uri: refreshedPoster.uri });
      expect(continuity.props.recyclingKey).not.toBe(firstPosterKey);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }));

  it('uses the recovered artifact poster when no body poster was supplied', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><animate attributeName="opacity" /></svg>',
      async () => {
        const view = await renderPreview([previewItem('https://example.com/catalog-dynamic.svg')]);
        await openSvgDocument(view);

        expect(view.getByTestId('preview-continuity-0').props.source).toMatchObject({
          uri: 'file:///cache/complex-svg-poster.png'
        });
      }
    ));

  it('restores the body poster while an SVG document view remounts', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><text>revisit</text><animate attributeName="opacity" /></svg>',
      async (fetchSpy) => {
        const { modal } = createPreviewHost([
          previewItem('https://example.com/revisit-dynamic.svg', 'file:///cache/revisit-body-poster.png'),
          previewItem('https://example.com/second.png')
        ]);
        const view = await render(modal(0));
        await fireSvgReady(await openSvgDocument(view));
        expect(view.queryByTestId('preview-continuity-0')).toBeNull();

        await view.rerender(modal(1));
        await waitFor(() => expect(view.queryByTestId('compatible-svg-document-view')).toBeNull());
        expect(view.queryByTestId('preview-image-0')).toBeNull();
        expect(view.getByTestId('preview-svg-poster-0').props.source).toMatchObject({
          uri: 'file:///cache/complex-svg-poster.png'
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        await view.rerender(modal(0));
        await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());

        expect(view.getByTestId('preview-continuity-0').props.source).toMatchObject({
          uri: 'file:///cache/complex-svg-poster.png'
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      }
    ));

  it('sizes a cached SVG preview from the artifact before mounting its document view', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="9200" height="4600"><text>cached</text><animate attributeName="opacity" /></svg>',
      async (fetchSpy) => {
        const imageUrl = 'https://example.com/cached-dynamic.svg';
        mockRenderSvgPoster.mockResolvedValueOnce(svgPoster('file:///cache/cached-dynamic-poster.png', 9_200, 4_600));
        await seedCachedSvg(imageUrl, 'compatible-svg-document-view');

        const cached = await renderPreview({
          contentSource: null,
          index: 0,
          items: [
            {
              displaySize: { height: 100, width: 100 },
              displayUri: 'file:///cache/body-poster.png',
              originalUri: imageUrl
            }
          ]
        });
        const pageStyle = flatStyle(cached.getByTestId('preview-zoom-content-0'));

        expect(pageStyle.width / pageStyle.height).toBeCloseTo(2);
        expect(previewZoom(cached).props.maxScale).toBeCloseTo(9_200 / (pageStyle.width * PixelRatio.get()));
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      }
    ));

  it('exports only the selected displayed packet when save is pressed and cancels an export on close', async () => {
    const first = new URL('https://hb.lafi.sh/🧧/🍎/🖼.svg').href;
    const second = new URL('https://hb.lafi.sh/🧧/🌙/🖼.svg').href;
    const onSave = jest.fn<(image?: { cover: string; readPng: (signal: AbortSignal) => Promise<string> }) => void>();
    const view = await renderPreview(
      { contentSource: 'linuxdo', index: 0, items: [previewItem(first), previewItem(second)] },
      { onSave }
    );
    await swipePreviewNext(view);
    const selected = within(view.getByTestId('preview-page-1')).getByTestId('linuxdo-packet-cover');
    await fireEvent(selected, 'message', { nativeEvent: { data: 'displayed' } });
    await fireEvent.press(view.getByLabelText('保存图片'));
    const image = onSave.mock.calls[0]?.[0];
    expect(image?.cover).toBe(second);
    const signal = new AbortController().signal;
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const pending = image!.readPng(signal);
    const command = mockPacketMessage.mock.calls.at(-1)![0];
    await fireEvent(selected, 'message', { nativeEvent: { data: command + ':' + png } });
    await expect(pending).resolves.toBe(png);
    const canceled = expect(image!.readPng(signal)).rejects.toThrow();
    await view.unmount();
    await canceled;
  });

  it('keeps an adjacent packet cover failure until the reader reopens it successfully', async () => {
    const cover = 'https://hb.lafi.sh/🧧/🌙/🖼.svg';
    const view = await renderPreview({
      contentSource: 'linuxdo',
      index: 0,
      items: [previewItem('https://example.com/first.jpg'), previewItem(cover)]
    });
    await fireEvent(view.getByTestId('linuxdo-packet-cover'), 'error', {});
    await swipePreviewNext(view);
    await fireEvent.press(view.getByLabelText('重试加载图片'));
    await fireEvent(view.getByTestId('linuxdo-packet-cover'), 'message', { nativeEvent: { data: 'displayed' } });
    expectNoTexts(view, '图片加载中...', '图片加载失败');
  });

  it('keeps an adjacent static SVG poster failure for the selected slot and retries it there', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="74" height="47"><text>neighbor</text></svg>',
      async () => {
        const src = 'https://example.com/neighbor-poster.svg';
        await seedCachedSvg(src);
        const view = await renderPreview([previewItem('https://example.com/first.jpg'), previewItem(src)]);
        await fireEvent(view.getByTestId('preview-svg-poster-1'), 'error');
        await swipePreviewNext(view);
        await fireEvent.press(view.getByLabelText('重试加载图片'));
        await fireEvent(view.getByTestId('preview-svg-poster-1'), 'display');
        expectNoTexts(view, '图片加载中...', '图片加载失败');
      }
    ));

  it('keeps a static incompatible SVG on its poster without mounting Chromium', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="74ch" height="47em"><text>VPS Remaining Value</text></svg>',
      async (fetchSpy) => {
        const imageUrl = 'https://example.com/static-report.svg';
        await seedCachedSvg(imageUrl, 'preview-svg-poster-0', true);

        const view = await renderPreview([previewItem(imageUrl)]);
        const poster = view.getByTestId('preview-svg-poster-0');

        expect(poster.props).toMatchObject({
          allowDownscaling: true,
          cachePolicy: 'disk',
          source: expect.objectContaining({ uri: 'file:///cache/complex-svg-poster.png' })
        });
        expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(view.getByText('图片加载中...')).toBeTruthy();

        await fireEvent(poster, 'display');
        expect(view.queryByText('图片加载中...')).toBeNull();

        const firstPosterKey = poster.props.recyclingKey;
        await fireEvent(poster, 'error');
        await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));
        const refreshedPoster = view.getByTestId('preview-svg-poster-0');
        expect(refreshedPoster.props.recyclingKey).not.toBe(firstPosterKey);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(view.getByText('图片加载中...')).toBeTruthy();

        await fireEvent(refreshedPoster, 'display');
        expect(view.queryByText('图片加载中...')).toBeNull();
      }
    ));

  it('retries a failed static poster rebuild without refetching the SVG', async () =>
    withSvgFetch(
      '<svg xmlns="http://www.w3.org/2000/svg" width="740" height="470"><text>static report</text></svg>',
      async (fetchSpy) => {
        const imageUrl = 'https://example.com/evicted-static-report.svg';
        mockRenderSvgPoster
          .mockResolvedValueOnce(svgPoster('file:///cache/evicted-static-report.png', 740, 470))
          .mockRejectedValueOnce(new Error('poster file was evicted'))
          .mockResolvedValueOnce(svgPoster('file:///cache/refreshed-static-report.png', 740, 470));
        await seedCachedSvg(imageUrl);

        const view = await renderPreview([previewItem(imageUrl)]);
        await fireEvent(view.getByTestId('preview-svg-poster-0'), 'error');
        await waitFor(() => expect(view.getByText('重试')).toBeTruthy());
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        await fireEvent.press(view.getByText('重试'));
        await fireEvent(view.getByTestId('preview-svg-poster-0'), 'error');
        await waitFor(() =>
          expect(view.getByTestId('preview-svg-poster-0').props.source).toMatchObject({
            uri: 'file:///cache/refreshed-static-report.png'
          })
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(view.getByText('图片加载中...')).toBeTruthy();

        await fireEvent(view.getByTestId('preview-svg-poster-0'), 'display');
        expect(view.queryByText('图片加载中...')).toBeNull();
      }
    ));

  it('keeps NodeSeek request identity private and session-scoped', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/private-topic.png';
    const sessionIdentity = mediaSessionIdentityForSource(
      'nodeseek',
      { ...initialForumSessionEpochs, nodeseek: 4 },
      'ready',
      'authenticated'
    );
    const view = await render(
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: 4 }}
      >
        <ImagePreviewModal
          preview={{ contentSource: 'nodeseek', items: [previewItem(imageUrl)], index: 0 }}
          nodeSeekMediaUserAgent="WZ-Preview-Test"
          {...callbacks()}
        />
      </ForumSessionEpochProvider>
    );

    expect(previewImage(view).props.source).toMatchObject({
      cacheKey: `${sessionIdentity}:${imageUrl}`,
      headers: {
        'User-Agent': 'WZ-Preview-Test',
        'X-WZ-Forum-Media-Identity': sessionIdentity,
        'X-WZ-Forum-Media-Source': 'nodeseek'
      }
    });
    expect(previewImage(view).props.source.headers).not.toHaveProperty('Cookie');
  });

  it('replaces the request and resets zoom when its media epoch changes', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/private-topic.png';
    const secondImageUrl = 'https://www.nodeseek.com/uploads/second-private-topic.png';
    const epochFourIdentity = mediaSessionIdentityForSource(
      'nodeseek',
      { ...initialForumSessionEpochs, nodeseek: 4 },
      'ready',
      'authenticated'
    );
    const epochFiveIdentity = mediaSessionIdentityForSource(
      'nodeseek',
      { ...initialForumSessionEpochs, nodeseek: 5 },
      'ready',
      'authenticated'
    );
    const sharedCallbacks = callbacks();
    const modal = (epoch: number) => (
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: epoch }}
      >
        <ImagePreviewModal
          preview={{ contentSource: 'nodeseek', items: [previewItem(imageUrl), previewItem(secondImageUrl)], index: 0 }}
          nodeSeekMediaUserAgent="WZ-Preview-Test"
          {...sharedCallbacks}
        />
      </ForumSessionEpochProvider>
    );
    const view = await render(modal(4));
    const epochFourImage = previewImage(view);
    const epochFourSource = epochFourImage.props.source;
    const epochFourRecyclingKey = epochFourImage.props.recyclingKey;
    const epochFourGestureToken = view.getByTestId('image-preview-gesture').props.mockGestureToken;
    const epochFourZoomToken = previewZoom(view).props.mockZoomToken;
    const staleNextPage = view.getByTestId('image-preview-gesture').props.mockGesture;
    expect(epochFourRecyclingKey).toEqual(expect.stringContaining(epochFourIdentity));
    await zoomPreview(view, 0, 3, 'doubleTapStart');
    expect(previewZoom(view).props.panEnabled).toBe(true);

    await view.rerender(modal(5));

    const epochFiveImage = previewImage(view);
    expect(epochFiveImage.props.recyclingKey).toEqual(expect.stringContaining(epochFiveIdentity));
    expect(epochFiveImage.props.recyclingKey).not.toBe(epochFourRecyclingKey);
    expect(epochFiveImage.props.source).toMatchObject({ cacheKey: `${epochFiveIdentity}:${imageUrl}` });
    expect(epochFiveImage.props.source).not.toBe(epochFourSource);
    expect(previewZoom(view).props.panEnabled).toBe(false);
    expect(view.getByTestId('image-preview-gesture').props.mockGestureToken).not.toBe(epochFourGestureToken);
    expect(previewZoom(view).props.mockZoomToken).not.toBe(epochFourZoomToken);
    await act(() => staleNextPage?.({ translationX: -500, translationY: 10, velocityX: -1_000 }));
    expect(sharedCallbacks.onSelect).not.toHaveBeenCalled();
  });

  it('delivers one pull-to-close when the parent acknowledges a new index before JS receives the close', async () => {
    const { view, onClose, syncSelection } = await renderGallery(previewItems(2, 'pull-ack'));
    mockDeferRNCallbacks = true;
    await pullPreviewDown(view);
    await syncSelection(1);
    await pullPreviewDown(view);
    await flushDeferredRNCallbacks();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes only after a quarter-screen pull or a fast release', async () => {
    const { view, onClose } = await renderGallery([previewItem('https://example.com/pull.png')]);
    await performPreviewGesture(view, { translationY: -1_000, velocityY: -2_000 });
    expect(onClose).not.toHaveBeenCalled();
    await performPreviewGesture(view, { translationY: 100, velocityY: 400 });
    expect(onClose).not.toHaveBeenCalled();
    await pullPreviewDown(view);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the current image open when an active swipe or pull is canceled', async () => {
    const { view, onSelect, onClose } = await renderGallery(previewItems(3, 'cancel-gesture'), 1);

    await performPreviewGesture(view, { canceled: true, translationX: -500, translationY: 10, velocityX: -1_000 });
    await performPreviewGesture(view, { canceled: true, translationY: 300, velocityY: 1_200 });

    expectNoCalls({ onSelect, onClose });
    expect(view.getByText('2/3')).toBeTruthy();
  });

  it('settles the current preview source after effects rebuild', async () => {
    for (const strict of [false, true]) {
      let setups = 0;
      let retiredDisplay: (() => void) | undefined;
      await withObservedRoot(
        strict,
        (root) => {
          function Harness() {
            useObservedLayoutEffect(() => {
              setups += 1;
              const [image] = root.container.queryAll((node) => node.props.testID === 'preview-image-0');
              if (!retiredDisplay) retiredDisplay = image?.props.onDisplay;
            }, []);
            return (
              <ImagePreviewModal
                preview={previewProps([previewItem('https://img.example.com/preview-replay-' + strict + '.png')])}
                {...callbacks()}
              />
            );
          }
          return <Harness />;
        },
        async (root) => {
          expect(setups).toBe(strict ? 2 : 1);
          const loading = () => root.container.queryAll((node) => node.props.children === '图片加载中...');
          expect(loading()).toHaveLength(1);
          if (strict) {
            expect(retiredDisplay).toEqual(expect.any(Function));
            await act(async () => retiredDisplay?.());
            expect(loading()).toHaveLength(1);
          }
          const [image] = root.container.queryAll((node) => node.props.testID === 'preview-image-0');
          if (!image) throw new Error('Expected current preview image');
          await act(async () => image.props.onDisplay());
          expect(loading()).toHaveLength(0);
        }
      );
    }
  });

  it('keeps the current animated poster ready when a retired replay owner reports an error', async () =>
    withMockFetch(async (fetchSpy) => {
      fetchSpy.mockImplementation(async () => svgResponse(ANIMATED_SVG));
      const url = 'https://example.com/replay-cached-animation.svg';
      await seedCachedSvg(url, 'compatible-svg-document-view');
      let retiredError: (() => void) | undefined;
      let setups = 0;
      await withObservedRoot(
        true,
        (root) => {
          function Harness() {
            useObservedLayoutEffect(() => {
              setups += 1;
              const [poster] = root.container.queryAll((node) => node.props.testID === 'preview-continuity-0');
              if (!retiredError) retiredError = poster?.props.onError;
            }, []);
            return <ImagePreviewModal preview={previewProps([previewItem(url)])} {...callbacks()} />;
          }
          return <Harness />;
        },
        async (root) => {
          expect(setups).toBe(2);
          expect(retiredError).toEqual(expect.any(Function));
          const byId = (id: string) => root.container.queryAll((node) => node.props.testID === id)[0];
          const poster = byId('preview-continuity-0');
          const zoom = byId('preview-zoom-0');
          if (!poster || !zoom || !byId('compatible-svg-document-view') || !byId('compatible-svg-document-container')) {
            throw new Error('Expected current animated preview');
          }
          await act(async () => poster.props.onDisplay());
          await act(async () =>
            byId('compatible-svg-document-view').props.onMessage({
              nativeEvent: { data: svgReadyMessage(byId('compatible-svg-document-view')) }
            })
          );
          await act(async () => zoom.props.onPinchStart({}));
          expect(flatStyle(byId('compatible-svg-document-container')).opacity).toBe(0);
          await act(async () => retiredError?.());
          expect(flatStyle(byId('compatible-svg-document-container')).opacity).toBe(0);
          expect(fetchSpy).toHaveBeenCalledTimes(1);
        }
      );
    }));

  it('orders immediate next and prev accessibility actions after an in-flight swipe on the UI thread', async () => {
    const items = previewItems(5, 'unified-order');
    for (const scenario of [
      { action: 'increment' as const, finalIndex: 3, finalLabel: '4/5' },
      { action: 'decrement' as const, finalIndex: 1, finalLabel: '2/5' }
    ]) {
      mockZoomResets.mockClear();
      mockDeferredAnimationCallbacks.splice(0);
      mockDeferredRNCallbacks.splice(0);
      const { view, onSelect } = await renderGallery(items, 1);
      mockDeferAnimations = true;
      mockDeferRNCallbacks = true;

      expect(await swipePreviewNext(view)).toEqual({ active: true, failed: false });
      await firePreviewA11y(view, 2, 5, scenario.action);
      expect(onSelect).not.toHaveBeenCalled();

      await flushPreviewStep();
      expect(selectedIndices(onSelect)).toEqual([2]);
      expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);

      await flushPreviewStep();
      expect(selectedIndices(onSelect)).toEqual([2, scenario.finalIndex]);
      expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
      expect(view.getByText(scenario.finalLabel)).toBeTruthy();
      await view.unmount();
    }
  });

  it('clamps start and end boundaries per step across interleaved swipes and accessibility actions', async () => {
    const items = previewItems(4, 'boundary-clamp');
    for (const scenario of [
      {
        actions: ['increment', 'increment', 'decrement'] as const,
        expectedResets: [['2'], ['3']],
        expectedSelections: [3, 2],
        finalLabel: '3/4',
        initialIndex: 2,
        swipe: swipePreviewNext
      },
      {
        actions: ['decrement', 'decrement', 'increment'] as const,
        expectedResets: [['1'], ['0']],
        expectedSelections: [0, 1],
        finalLabel: '2/4',
        initialIndex: 1,
        swipe: swipePreviewPrevious
      }
    ]) {
      mockZoomResets.mockClear();
      mockDeferredAnimationCallbacks.splice(0);
      mockDeferredRNCallbacks.splice(0);
      const { view, onSelect } = await renderGallery(items, scenario.initialIndex);
      mockDeferAnimations = true;
      mockDeferRNCallbacks = true;

      await scenario.swipe(view);
      for (const action of scenario.actions) await firePreviewA11y(view, scenario.initialIndex + 1, 4, action);
      await flushAllPreviewSteps();

      expect(selectedIndices(onSelect)).toEqual(scenario.expectedSelections);
      expect(mockZoomResets.mock.calls).toEqual(scenario.expectedResets);
      expect(view.getByText(scenario.finalLabel)).toBeTruthy();
      await view.unmount();
    }
  });

  it('commits each step once and isolates cancel, group change, and close/reopen stale callbacks', async () => {
    const groupA = previewItems(4, 'group-a');
    const groupB = previewItems(2, 'group-b');
    const groupC = previewItems(2, 'group-c');
    const onSelect = jest.fn<(index: number) => void>();
    const sharedCallbacks = callbacks({ onSelect });
    const view = await render(<ImagePreviewModal preview={previewProps(groupA, 1)} {...sharedCallbacks} />);
    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    await swipePreviewNext(view);
    const duplicateAnimation = mockDeferredAnimationCallbacks.shift();
    expect(duplicateAnimation).toEqual(expect.any(Function));
    await act(() => {
      duplicateAnimation?.(true);
      duplicateAnimation?.(true);
    });
    await flushDeferredRNCallbacks();
    expect(selectedIndices(onSelect)).toEqual([2]);
    expect(mockZoomResets.mock.calls).toEqual([['1']]);
    expect(view.getByText('3/4')).toBeTruthy();

    await swipePreviewNext(view);
    const canceledAnimation = mockDeferredAnimationCallbacks.shift();
    expect(canceledAnimation).toEqual(expect.any(Function));
    await act(() => canceledAnimation?.(false));
    await flushDeferredRNCallbacks();
    expect(selectedIndices(onSelect)).toEqual([2]);
    expect(view.getByText('3/4')).toBeTruthy();

    await swipePreviewNext(view);
    await firePreviewA11y(view, 3, 4, 'increment');
    const flushOldGroup = capturePendingPreviewCallbacks();
    onSelect.mockClear();
    mockZoomResets.mockClear();

    await view.rerender(<ImagePreviewModal preview={previewProps(groupB, 0)} {...sharedCallbacks} />);
    expect(view.getByText('1/2')).toBeTruthy();
    expect(previewImage(view).props.source.uri).toBe(groupB[0].originalUri);

    await flushOldGroup();
    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('1/2')).toBeTruthy();
    expect(previewImage(view).props.source.uri).toBe(groupB[0].originalUri);

    await swipePreviewNext(view);
    const flushAfterClose = capturePendingPreviewCallbacks();
    await view.rerender(<ImagePreviewModal preview={null} {...sharedCallbacks} />);
    await view.rerender(<ImagePreviewModal preview={previewProps(groupC, 0)} {...sharedCallbacks} />);

    await flushAfterClose();
    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('1/2')).toBeTruthy();
    expect(previewImage(view).props.source.uri).toBe(groupC[0].originalUri);
  });

  it.each(['before', 'after'] as const)(
    'restores the static poster when an animated SVG renderer exits %s ready and isolates A -> B -> A callbacks',
    async (exitAt) =>
      withAnimatedSvgFetch(async (fetchSpy) => {
        const items = [
          previewItem(`https://example.com/${exitAt}-ready-poster-exit.svg`),
          previewItem(`https://example.com/${exitAt}-ready-other.png`)
        ];
        const onVisibleImageChange = jest.fn<VisibleImageChange>();
        const { modal } = createPreviewHost(items, { onVisibleImageChange });
        const view = await render(modal(0));
        const { firstDocument, firstToken, staleFirstReady, replayExit } = await captureSvgDocument(view);

        await fireEvent(view.getByTestId('preview-continuity-0'), 'display');
        if (exitAt === 'after') {
          await fireSvgReady(firstDocument, staleFirstReady);
          expect(view.queryByTestId('preview-continuity-0')).toBeNull();
          expect(onVisibleImageChange).toHaveBeenLastCalledWith(items[0]);
        }

        await fireSvgCrash(firstDocument);

        expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
        expect(view.queryByText('图片加载失败')).toBeNull();
        expect(flatStyle(view.getByTestId('preview-continuity-0')).opacity).not.toBe(0);
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(items[0]);

        await view.rerender(modal(1));
        await view.rerender(modal(0));
        const secondDocument = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
        expect(secondDocument.props.mockWebViewToken).not.toBe(firstToken);

        await replayExit();
        await fireSvgReady(secondDocument, staleFirstReady);
        expect(view.getByTestId('compatible-svg-document-view').props.mockWebViewToken).toBe(
          secondDocument.props.mockWebViewToken
        );
        expect(svgContainerOpacity(view)).toBe(0);

        await fireSvgReady(secondDocument);
        expect(svgContainerOpacity(view)).not.toBe(0);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      })
  );

  it.each(['native', 'fallback'])('keeps a static SVG preview with reduced motion (%s)', async (decoder) =>
    withAnimatedSvgFetch(async () => {
      mockReducedMotion = true;
      const view = await renderPreview([previewItem(`https://example.com/reduced-${decoder}.svg`)]);
      if (decoder === 'native') {
        await loadAndDisplayPreview(view, 0, { mediaType: 'image/svg+xml', svgAnimation: ANIMATED_SVG });
      } else {
        await fireEvent(previewImage(view), 'error');
        await fireEvent(await waitFor(() => view.getByTestId(/^preview-(?:continuity|svg-poster)-0$/)), 'display');
      }
      expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
      expectNoTexts(view, '图片加载中...', '图片加载失败');
    })
  );

  it.each(['background', 'background-before-poster', 'first-frame'] as const)(
    'keeps the fallback poster through %s interruption',
    async (interruption) =>
      withFakeMediaTimers(() =>
        withAnimatedSvgFetch(async () => {
          const view = await renderPreview([previewItem('https://example.com/animated-' + interruption + '.svg')]);
          const player = await openSvgDocument(view);
          if (interruption !== 'first-frame') await changeAppState('background');
          const poster = view.getByTestId('preview-continuity-0');
          if (interruption !== 'background-before-poster') await fireEvent(poster, 'display');
          await act(() => jest.advanceTimersByTime(30_001));
          if (interruption !== 'background-before-poster') expectNoTexts(view, '图片加载中...', '图片加载失败');
          if (interruption !== 'first-frame') {
            await changeAppState('active');
            expect(view.queryByText('图片加载失败')).toBeNull();
            if (interruption === 'background-before-poster') await fireEvent(poster, 'display');
            const resumed = view.getByTestId('compatible-svg-document-view');
            await fireSvgReady(resumed);
            await fireEvent(previewZoom(view), 'pinchStart');
            expect(svgContainerOpacity(view)).toBe(0);
            await fireSvgCrash(resumed);
          } else {
            NativeModules.SvgRendererModule = {
              ...NativeModules.SvgRendererModule,
              waitForAnimationFrame: async () => false
            };
            await fireEvent(player, 'message', { nativeEvent: { target: 45, data: svgReadyMessage(player) } });
          }
          expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
          expectNoTexts(view, '图片加载中...', '图片加载失败');
          expect(flatStyle(view.getByTestId('preview-continuity-0')).opacity).not.toBe(0);
        })
      )
  );

  it('keeps an existing SVG poster mounted until it displays after the renderer exits', async () =>
    withAnimatedSvgFetch(async (fetchSpy) => {
      const item = previewItem('https://example.com/post-ready-pending-poster-exit.svg');
      const onVisibleImageChange = jest.fn<VisibleImageChange>();
      const view = await renderPreview([item], { onVisibleImageChange });
      const document = await openSvgDocument(view);
      const pendingPosterKey = view.getByTestId('preview-continuity-0').props.recyclingKey;
      await fireSvgReady(document);
      await fireSvgCrash(document);

      expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
      const restoredPoster = view.getByTestId('preview-continuity-0');
      expect(restoredPoster.props.recyclingKey).toBe(pendingPosterKey);
      expect(restoredPoster.props.source.uri).toBe('file:///cache/complex-svg-poster.png');
      expect(view.getByText('图片加载中...')).toBeTruthy();
      expect(view.queryByText('图片加载失败')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);

      await fireEvent(restoredPoster, 'display');

      expectNoTexts(view, '图片加载中...', '图片加载失败');
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(item);
      expectCalledOnce({ mockRenderSvgPoster, fetchSpy });
    }));

  it('keeps a ready SVG visible if its hidden poster cannot be recovered', async () =>
    withAnimatedSvgFetch(async () => {
      const item = previewItem('https://example.com/ready-svg-with-unavailable-poster.svg');
      const onVisibleImageChange = jest.fn<VisibleImageChange>();
      const view = await renderPreview([item], { onVisibleImageChange });
      const document = await openSvgDocument(view);
      const poster = view.getByTestId('preview-continuity-0');
      await fireSvgReady(document);

      mockRenderSvgPoster.mockRejectedValueOnce(new Error('poster refresh failed'));
      await fireEvent(poster, 'error');
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));

      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(item);

      await fireSvgCrash(document);

      expect(view.getByText('图片加载失败')).toBeTruthy();
      expect(view.getByLabelText('重试加载图片')).toBeTruthy();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
    }));

  it('settles a poster timeout or refresh failure after SVG renderer exit and remounts on retry', async () =>
    withFakeMediaTimers(() =>
      withAnimatedSvgFetch(async (fetchSpy) => {
        const svgUrl = 'https://example.com/post-ready-unavailable-poster-exit.svg';
        const onVisibleImageChange = jest.fn<VisibleImageChange>();
        const view = await renderPreview([previewItem(svgUrl)], { onVisibleImageChange });
        const { firstDocument, firstToken, staleFirstReady, replayExit } = await captureSvgDocument(view);

        await fireSvgReady(firstDocument, staleFirstReady);
        expect(view.queryByText('图片加载中...')).toBeNull();
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(expect.objectContaining({ originalUri: svgUrl }));

        await fireSvgCrash(firstDocument);

        expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
        expect(view.getByText('图片加载中...')).toBeTruthy();
        expect(view.queryByText('图片加载失败')).toBeNull();
        await act(() => jest.advanceTimersByTime(30_000));
        expect(view.getByText('图片加载失败')).toBeTruthy();
        expect(view.getByLabelText('重试加载图片')).toBeTruthy();
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);

        await fireEvent.press(view.getByLabelText('重试加载图片'));
        const secondDocument = view.getByTestId('compatible-svg-document-view');
        const secondToken = secondDocument.props.mockWebViewToken;
        expect(secondToken).not.toBe(firstToken);
        expect(view.getByText('图片加载中...')).toBeTruthy();

        await replayExit();
        await fireSvgReady(secondDocument, staleFirstReady);
        expect(view.getByText('图片加载中...')).toBeTruthy();
        expect(view.queryByText('图片加载失败')).toBeNull();

        await fireSvgReady(secondDocument);
        expect(view.queryByText('图片加载中...')).toBeNull();
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(expect.objectContaining({ originalUri: svgUrl }));

        await fireSvgCrash(secondDocument);
        expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
        mockRenderSvgPoster.mockRejectedValueOnce(new Error('poster refresh failed'));
        await fireEvent(view.getByTestId('preview-continuity-0'), 'error');
        await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());

        await fireEvent.press(view.getByLabelText('重试加载图片'));
        const thirdDocument = view.getByTestId('compatible-svg-document-view');
        expect(thirdDocument.props.mockWebViewToken).not.toBe(secondToken);
        await fireSvgReady(thirdDocument);
        expectNoTexts(view, '图片加载中...', '图片加载失败');
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      })
    ));

  it('reenables a one-finger swipe and pull after a double-tap is interrupted by a same-index group reset', async () => {
    const actions = callbacks();
    const view = await render(<ImagePreviewModal preview={previewProps(previewItems(2, 'first'))} {...actions} />);
    await fireEvent(previewZoom(view), 'doubleTapStart', {});
    expect((await swipePreviewNext(view))?.active).toBe(false);
    await view.rerender(<ImagePreviewModal preview={previewProps(previewItems(2, 'second'))} {...actions} />);
    expect((await swipePreviewNext(view))?.active).toBe(true);
    expect(actions.onSelect).toHaveBeenCalledWith(1);
    await performPreviewGesture(view, { translationY: 300, velocityY: 1_200 });
    expect(actions.onClose).toHaveBeenCalled();
  });

  it('updates maxScale, bitmap decode targets, and clamps zoom when only window scale changes', async () => {
    const previousWindow = Dimensions.get('window');
    const previousScreen = Dimensions.get('screen');
    const pixelRatioSpy = jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
    const setWindowScale = (scale: number) =>
      act(() => {
        const metrics = { fontScale: 1, height: 800, scale, width: 400 };
        Dimensions.set({ screen: metrics, window: metrics });
      });
    try {
      await setWindowScale(2);
      const view = await renderPreview(previewItems(2, 'density-4k', 'density-thumb'));

      await loadAndDisplayPreview(view, 0, { height: 8_000, mediaType: 'image/png', width: 4_000 });
      await waitFor(() => expect(view.getByTestId('preview-region-0')).toBeTruthy());

      expect(previewZoom(view).props.maxScale).toBeCloseTo(5, 5);
      expect(previewImage(view).props.source).toMatchObject({ height: 1_600, scale: 1, width: 800 });
      expect(view.getByTestId('preview-display-underlay-1').props.source).toMatchObject({
        height: 1_600,
        scale: 1,
        width: 800
      });

      mockZoomTranslateX = 12;
      mockZoomTranslateY = -18;
      await zoomPreview(view, 0, 4.5, 'pinchStart');
      expect(view.getByTestId('preview-region-0').props.scale).toBeCloseTo(4.5, 5);
      mockZoomSetTransformState.mockClear();

      await setWindowScale(3);

      expect(previewZoom(view).props.maxScale).toBeCloseTo(10 / 3, 5);
      expect(mockZoomSetTransformState).toHaveBeenCalledTimes(1);
      expect(mockZoomSetTransformState.mock.calls[0]?.[0]).toBe('0');
      expect(mockZoomSetTransformState.mock.calls[0]?.[1].scale).toBeCloseTo(10 / 3, 5);
      expect(mockZoomSetTransformState.mock.calls[0]?.[1].translateX).toBe(12);
      expect(mockZoomSetTransformState.mock.calls[0]?.[1].translateY).toBe(-18);
      expect(mockZoomSetTransformState.mock.calls[0]?.[2]).toBe(false);
      expect(mockZoomScale).toBeCloseTo(10 / 3, 5);
      expect(view.getByTestId('preview-region-0').props.scale).toBeCloseTo(10 / 3, 5);
      expect(previewImage(view).props.source).toMatchObject({ height: 2_048, scale: 1, width: 1_024 });
      expect(view.getByTestId('preview-display-underlay-1').props.source).toMatchObject({
        height: 2_048,
        scale: 1,
        width: 1_024
      });

      mockZoomScale = 2.5;
      mockZoomSetTransformState.mockClear();
      await setWindowScale(2);
      await setWindowScale(3);
      expect(mockZoomSetTransformState).not.toHaveBeenCalled();
      expect(mockZoomScale).toBe(2.5);
    } finally {
      pixelRatioSpy.mockRestore();
      await act(() => {
        Dimensions.set({ screen: previousScreen, window: previousWindow });
      });
    }
  });
});
