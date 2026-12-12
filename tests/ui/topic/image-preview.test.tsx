import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { mockFetchSvgDocument } from '../svgDocumentFixture';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRoot as createObservedRoot } from 'test-renderer';
import { createEmptyReaderData as createObservedReaderData } from '@/domain/reader/readerData';
import { ReaderStyleProvider as ObservedReaderStyles } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme as createObservedTheme } from '@/ui/theme/tokens';
import { act, fireEvent, render, waitFor, within } from '../render';
import React, { useLayoutEffect as useObservedLayoutEffect } from 'react';
import { Dimensions, NativeModules, PixelRatio, Pressable, StyleSheet, Text } from 'react-native';
import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { compileForumContent } from '@/domain/forum/topicContentSplit';
import { notificationImagePreviewDescriptors } from '@/features/notifications/notificationImagePreview';
import { prepareImagePreviewCatalog, projectImagePreviewCatalog } from '@/platform/media/imagePreviewCatalog';
import { ForumSessionEpochProvider, mediaSessionIdentityForSource } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import * as imageRequestSource from '@/platform/media/imageRequestSource';
import { originalImageDisplayRevision, originalImageDisplayIdentity } from '@/platform/media/originalImageLoading';
import {
  getReadNetworkRuntimeSnapshot,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';

const mockRenderSvgPoster = jest.fn(async (_svgBase64: string, _cacheKey: string) => ({
  documentHeight: 1025,
  documentWidth: 920,
  height: 1025,
  uri: 'file:///cache/complex-svg-poster.png',
  width: 920
}));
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
const mockPacketMessage = jest.fn<(message: string) => void>();

jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const WebViewMock = NativeView as React.ComponentType<Record<string, unknown>>;
  return {
    WebView: ({ ref, ...props }: Record<string, unknown>) => {
      ReactModule.useImperativeHandle(ref as React.Ref<{ postMessage: typeof mockPacketMessage }>, () => ({
        postMessage: mockPacketMessage
      }));
      const token = ReactModule.useRef(0);
      if (token.current === 0) {
        token.current = ++mockWebViewNextToken;
      }
      ReactModule.useEffect(() => {
        mockWebViewMounts += 1;
        return () => {
          mockWebViewUnmounts += 1;
        };
      }, []);
      return ReactModule.createElement(WebViewMock, { ...props, mockWebViewToken: token.current });
    }
  };
});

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
          getState: () => {
            childSize: { height: number; width: number };
            containerSize: { height: number; width: number };
            maxScale: number;
            scale: number;
            translateX: number;
            translateY: number;
          };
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
          getState: () => ({
            childSize: { height: 100, width: 100 },
            containerSize: { height: 100, width: 100 },
            maxScale: 20,
            scale: mockZoomScale,
            translateX: mockZoomTranslateX,
            translateY: mockZoomTranslateY
          }),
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
            (
              props as {
                onUpdate?: (next: {
                  childSize: { height: number; width: number };
                  containerSize: { height: number; width: number };
                  maxScale: number;
                  scale: number;
                  translateX: number;
                  translateY: number;
                }) => void;
              }
            ).onUpdate?.({
              childSize: { height: 100, width: 100 },
              containerSize: { height: 100, width: 100 },
              maxScale: 20,
              scale: state.scale,
              translateX: state.translateX,
              translateY: state.translateY
            });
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

jest.mock('lucide-react-native', () => ({ X: () => null }));

function previewItem(originalUri: string, displayUri = originalUri) {
  return { displayUri, originalUri };
}

function previewProps(items: ReturnType<typeof previewItem>[], index = 0) {
  return { contentSource: null, items, index } as const;
}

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

async function flushNextPreviewAnimation() {
  await act(() => mockDeferredAnimationCallbacks.shift()?.());
}

function svgReadyMessage(documentView: { props: Record<string, unknown> }) {
  const html = String((documentView.props.source as { html?: string } | undefined)?.html || '');
  const message = /ready\s*=\s*\(\)\s*=>[\s\S]*?post\('([^']+)'\)/.exec(html)?.[1];
  if (!message) throw new Error('Missing SVG ready message in WebView document');
  return message;
}

describe('Image preview', () => {
  let svgRendererDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    svgRendererDescriptor = Object.getOwnPropertyDescriptor(NativeModules, 'SvgRendererModule');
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
    mockRenderSvgPoster.mockClear();
    mockGetImageCachePath.mockClear();
    Object.defineProperty(NativeModules, 'SvgRendererModule', {
      configurable: true,
      enumerable: svgRendererDescriptor?.enumerable ?? true,
      writable: true,
      value: { fetchSvgDocument: mockFetchSvgDocument, renderPoster: mockRenderSvgPoster }
    });
  });
  afterEach(() => {
    if (svgRendererDescriptor) Object.defineProperty(NativeModules, 'SvgRendererModule', svgRendererDescriptor);
    else delete NativeModules.SvgRendererModule;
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

  it('reports only the displayed current image and real gesture activity for visible reading', async () => {
    const onVisibleImageChange =
      jest.fn<NonNullable<React.ComponentProps<typeof ImagePreviewModal>['onVisibleImageChange']>>();
    const onInteraction = jest.fn<() => void>();
    const first = previewItem('https://example.com/visible-reading-first.png');
    const second = previewItem('https://example.com/visible-reading-second.png');
    const replacement = previewItem('https://example.com/visible-reading-replacement.png');
    const sharedCallbacks = callbacks();
    const modal = (items = [first, second]) => (
      <ImagePreviewModal
        preview={previewProps(items)}
        {...sharedCallbacks}
        onVisibleImageChange={onVisibleImageChange}
        onInteraction={onInteraction}
      />
    );
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    let now = performance.now();
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const view = await render(modal());
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
      await fireEvent(view.getByTestId('preview-image-1'), 'display');
      await fireEvent(view.getByTestId('preview-image-0'), 'load', { source: { width: 640, height: 480 } });
      expect(onVisibleImageChange.mock.calls.every(([item]) => item === null)).toBe(true);
      await fireEvent(view.getByTestId('preview-image-0'), 'display');
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(first);
      expect(onInteraction).not.toHaveBeenCalled();
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 2 });
      expect(onInteraction).not.toHaveBeenCalled();
      await fireEvent(view.getByTestId('preview-zoom-0'), 'pinchStart');
      expect(onInteraction).toHaveBeenCalledTimes(1);
      now += 180_001;
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 2 });
      expect(onInteraction).toHaveBeenCalledTimes(2);
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 2.1 });
      expect(onInteraction).toHaveBeenCalledTimes(2);
      await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
      expect(onInteraction).toHaveBeenCalledTimes(3);
      now += 1500;
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 1 });
      expect(onInteraction).toHaveBeenCalledTimes(3);
      await fireEvent(view.getByTestId('preview-zoom-0'), 'panStart');
      await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
      await fireEvent(view.getByTestId('preview-zoom-0'), 'tap');
      expect(onInteraction).toHaveBeenCalledTimes(6);
      await swipePreviewNext(view);
      expect(onInteraction.mock.calls.length).toBeGreaterThan(6);
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(second);
      await view.rerender(modal([replacement]));
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
      await fireEvent.press(view.getByLabelText('重试加载图片'));
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
      await fireEvent(view.getByTestId('preview-image-0'), 'display');
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(replacement);
      await view.unmount();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
    } finally {
      fetchSpy.mockRestore();
      clock.mockRestore();
    }
  });

  it('applies the tapped-item override without replacing the logical catalog', async () => {
    const items = [
      previewItem('https://example.com/first.png'),
      previewItem('https://example.com/original.png', 'https://example.com/catalog-display.png'),
      previewItem('https://example.com/third.png')
    ];
    const view = await render(
      <ImagePreviewModal
        preview={{
          contentSource: null,
          index: 1,
          itemOverride: {
            displaySize: { height: 360, width: 640 },
            displayUri: 'https://example.com/tapped-display.png',
            originalUri: 'https://example.com/original.png'
          },
          itemOverrideIndex: 1,
          items
        }}
        {...callbacks()}
      />
    );

    expect(view.getByTestId('preview-display-underlay-1').props.source).toEqual(
      expect.objectContaining({ uri: 'https://example.com/tapped-display.png' })
    );
    expect(items[1]?.displayUri).toBe('https://example.com/catalog-display.png');
  });

  it('isolates raster recycling by final Referer', async () => {
    const sharedUrl = 'https://cdn.example.com/shared-preview.png';
    const sharedItem = previewItem(sharedUrl);
    const items = [
      { ...sharedItem, referrerPolicy: 'no-referrer' as const },
      { ...sharedItem, referrerPolicy: 'origin' as const }
    ];
    const view = await render(
      <ImagePreviewModal
        preview={{
          contentSource: 'v2ex',
          index: 0,
          items,
          referrer: { documentUrl: 'https://www.v2ex.com/t/1233346' }
        }}
        {...callbacks()}
      />
    );

    const noReferrerImage = view.getByTestId('preview-image-0');
    const originImage = view.getByTestId('preview-image-1');
    expect(noReferrerImage.props.source.headers).not.toHaveProperty('Referer');
    expect(originImage.props.source.headers).toEqual(expect.objectContaining({ Referer: 'https://www.v2ex.com/' }));
    expect(noReferrerImage.props.recyclingKey).not.toBe(originImage.props.recyclingKey);
  });

  it('retries only the current unhealthy preview page for the triggering source', async () => {
    const items = [
      previewItem('https://example.com/runtime-current.png'),
      previewItem('https://example.com/runtime-adjacent.png')
    ];
    const view = await render(
      <ImagePreviewModal preview={{ contentSource: 'nodeseek', items, index: 0 }} {...callbacks()} />
    );
    const currentKey = view.getByTestId('preview-image-0').props.recyclingKey;
    const adjacentKey = view.getByTestId('preview-image-1').props.recyclingKey;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(view.getByTestId('preview-image-0').props.recyclingKey).not.toBe(currentKey);
    expect(view.getByTestId('preview-image-1').props.recyclingKey).toBe(adjacentKey);
    await fireEvent(view.getByTestId('preview-image-0'), 'display');
    const displayedKey = view.getByTestId('preview-image-0').props.recyclingKey;
    const current = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(current.generation + 1, 'nodeseek'));

    expect(view.getByTestId('preview-image-0').props.recyclingKey).toBe(displayedKey);
  });

  it('defers an inactive loading preview retry until that page becomes active', async () => {
    const items = [
      previewItem('https://example.com/runtime-active.png'),
      previewItem('https://example.com/runtime-deferred.png')
    ];
    const sharedCallbacks = callbacks();
    const modal = (index: number) => (
      <ImagePreviewModal preview={{ contentSource: 'nodeseek', items, index }} {...sharedCallbacks} />
    );
    const view = await render(modal(0));
    const inactiveKey = view.getByTestId('preview-image-1').props.recyclingKey;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(view.getByTestId('preview-image-1').props.recyclingKey).toBe(inactiveKey);
    await swipePreviewNext(view);
    const retriedKey = await waitFor(() => {
      const key = view.getByTestId('preview-image-1').props.recyclingKey;
      expect(key).not.toBe(inactiveKey);
      return key;
    });
    await view.rerender(modal(1));

    expect(view.getByTestId('preview-image-1').props.recyclingKey).toBe(retriedKey);
  });

  it('keeps a loaded adjacent preview healthy across rotation and later activation', async () => {
    const items = [
      previewItem('https://example.com/runtime-active.png'),
      previewItem('https://example.com/runtime-loaded-adjacent.png')
    ];
    const sharedCallbacks = callbacks();
    const modal = (index: number) => (
      <ImagePreviewModal preview={{ contentSource: 'nodeseek', items, index }} {...sharedCallbacks} />
    );
    const view = await render(modal(0));
    const adjacentImage = view.getByTestId('preview-image-1');
    const loadedKey = adjacentImage.props.recyclingKey;

    await fireEvent(adjacentImage, 'display');
    const before = getReadNetworkRuntimeSnapshot();
    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(view.getByTestId('preview-image-1').props.recyclingKey).toBe(loadedKey);
    await swipePreviewNext(view);
    await view.rerender(modal(1));

    expect(view.getByTestId('preview-image-1').props.recyclingKey).toBe(loadedKey);
  });

  it('mounts only current and adjacent originals and promotes them without cross-dissolving', async () => {
    const items = Array.from({ length: 5 }, (_, index) =>
      previewItem(`https://example.com/original-${index}.png`, `https://example.com/display-${index}.png`)
    );
    const view = await render(<ImagePreviewModal preview={previewProps(items, 2)} {...callbacks()} />);

    expect(view.queryByTestId('preview-image-0')).toBeNull();
    expect(view.getByTestId('preview-image-1').props).toEqual(
      expect.objectContaining({
        allowDownscaling: true,
        cachePolicy: 'disk',
        priority: 'low',
        source: expect.objectContaining({ uri: items[1]?.originalUri })
      })
    );
    expect(view.getByTestId('preview-display-underlay-1').props).toEqual(
      expect.objectContaining({
        allowDownscaling: true,
        cachePolicy: 'disk',
        priority: 'low',
        source: expect.objectContaining({ uri: items[1]?.displayUri })
      })
    );
    expect(view.getByTestId('preview-image-2').props).toEqual(
      expect.objectContaining({
        allowDownscaling: true,
        cachePolicy: 'disk',
        priority: 'high',
        source: expect.objectContaining({ uri: items[2]?.originalUri })
      })
    );
    expect(view.getByTestId('preview-image-3').props.priority).toBe('low');
    expect(view.getByTestId('preview-image-1').props.transition).toBeUndefined();
    expect(view.getByTestId('preview-image-2').props.transition).toBeUndefined();
    expect(view.getByTestId('preview-image-3').props.transition).toBeUndefined();
    expect(view.queryByTestId('preview-image-4')).toBeNull();
    expect(view.queryByTestId('preview-thumbnail-image')).toBeNull();

    await swipePreviewNext(view);
    expect(view.getByTestId('preview-image-2').props.allowDownscaling).toBe(true);
    expect(view.getByTestId('preview-image-3').props.allowDownscaling).toBe(true);
    expect(view.getByTestId('preview-image-2').props.transition).toBeUndefined();
    expect(view.getByTestId('preview-image-3').props.transition).toBeUndefined();
  });

  it('gives cached full-resolution pixels only to the settled current page', async () => {
    const items = [
      previewItem('https://example.com/current-long.png'),
      previewItem('https://example.com/adjacent-long.png')
    ];
    const view = await render(<ImagePreviewModal preview={previewProps(items)} {...callbacks()} />);

    await fireEvent(view.getByTestId('preview-image-0'), 'load', {
      source: { height: 10_000, mediaType: 'image/png', width: 1_080 }
    });
    expect(view.queryByTestId('preview-region-0')).toBeNull();
    expect(mockGetImageCachePath).not.toHaveBeenCalled();
    await fireEvent(view.getByTestId('preview-image-0'), 'display');
    await fireEvent(view.getByTestId('preview-image-1'), 'load', {
      source: { height: 10_000, mediaType: 'image/png', width: 1_080 }
    });
    await fireEvent(view.getByTestId('preview-image-1'), 'display');

    await waitFor(() => expect(view.getByTestId('preview-region-0')).toBeTruthy());
    expect(view.queryByTestId('preview-region-1')).toBeNull();
    expect(mockGetImageCachePath).toHaveBeenCalledTimes(1);

    await fireEvent(view.getByTestId('preview-zoom-0'), 'pinchStart', {});
    expect(view.getByTestId('preview-region-0').props.suspended).toBe(true);
    mockZoomScale = 4;
    mockZoomVisibleRect = { height: 40, width: 50, x: 10, y: 20 };
    await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
    const settledRegion = view.getByTestId('preview-region-0').props;
    expect(settledRegion).toEqual(expect.objectContaining({ scale: 4, suspended: false }));
    expect(settledRegion.viewport).toEqual(expect.objectContaining({ width: 0.5, x: 0.1, y: 0.2 }));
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
    const view = await render(<ImagePreviewModal preview={previewProps([previewItem(uri)])} {...callbacks()} />);

    await fireEvent(view.getByTestId('preview-image-0'), 'load', { source });
    await fireEvent(view.getByTestId('preview-image-0'), 'display');

    expect(view.getByTestId('preview-image-0')).toBeTruthy();
    expect(view.queryByTestId('preview-region-0')).toBeNull();
    expect(mockGetImageCachePath).not.toHaveBeenCalled();
  });

  it('keeps the base image when the original cache file is unavailable', async () => {
    mockGetImageCachePath.mockResolvedValueOnce(null);
    const view = await render(
      <ImagePreviewModal preview={previewProps([previewItem('https://example.com/cache-miss.png')])} {...callbacks()} />
    );

    await fireEvent(view.getByTestId('preview-image-0'), 'load', {
      source: { height: 10_000, mediaType: 'image/png', width: 1_080 }
    });
    await fireEvent(view.getByTestId('preview-image-0'), 'display');

    await waitFor(() => expect(mockGetImageCachePath).toHaveBeenCalledTimes(1));
    expect(view.getByTestId('preview-image-0')).toBeTruthy();
    expect(view.queryByTestId('preview-region-0')).toBeNull();
  });

  it('keeps a 2000-image catalog to three disk-only downscaled pages', async () => {
    const items = Array.from({ length: 2_000 }, (_, index) => previewItem(`https://example.com/catalog-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const modal = (index: number) => (
      <ImagePreviewModal preview={previewProps(items, index)} {...callbacks({ onSelect })} />
    );
    const view = await render(modal(0));

    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(view.getAllByTestId(/^preview-image-/)).toHaveLength(2);

    await view.rerender(modal(1_379));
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

    const leavingSourceOwner = view.getByTestId('preview-image-1378').props;
    const currentOwner = view.getByTestId('preview-image-1379').props.mockImageInstanceToken;
    const targetOwner = view.getByTestId('preview-image-1380').props.mockImageInstanceToken;
    mockPreviewImageUnmounts.mockClear();

    await swipePreviewNext(view);
    expect(onSelect).toHaveBeenLastCalledWith(1_380);
    expect(view.getByText('1381/2000')).toBeTruthy();
    expect(view.getAllByTestId(/^preview-physical-slot-/)).toHaveLength(3);
    expect(view.getAllByTestId(/^preview-image-/)).toHaveLength(3);
    const reusedSourceOwner = view.getByTestId('preview-image-1381').props;
    expect(reusedSourceOwner.mockImageInstanceToken).toBe(leavingSourceOwner.mockImageInstanceToken);
    expect(reusedSourceOwner.source.uri).toBe(items[1_381]?.originalUri);
    expect(reusedSourceOwner.recyclingKey).not.toBe(leavingSourceOwner.recyclingKey);
    expect(view.getByTestId('preview-image-1379').props.mockImageInstanceToken).toBe(currentOwner);
    expect(view.getByTestId('preview-image-1380').props.mockImageInstanceToken).toBe(targetOwner);
    expect(mockPreviewImageUnmounts).not.toHaveBeenCalled();
  });

  it('reuses three native raster owners while their sources advance', async () => {
    const items = Array.from({ length: 100 }, (_, index) =>
      previewItem(`https://example.com/owner-original-${index}.png`, `https://example.com/owner-display-${index}.png`)
    );
    let selectedIndex = 20;
    const onSelect = jest.fn((index: number) => {
      selectedIndex = index;
    });
    const modal = () => <ImagePreviewModal preview={previewProps(items, selectedIndex)} {...callbacks({ onSelect })} />;
    const view = await render(modal());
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
      for (const image of view.getAllByTestId(/^preview-image-/)) {
        await fireEvent(image, 'display');
      }
    };

    rememberOwners();
    const initialMainOwners = ownerSources(/^preview-image-/);
    const initialUnderlayOwners = ownerSources(/^preview-display-underlay-/);
    await settleMountedOwners();

    for (let index = 21; index <= 30; index += 1) {
      await swipePreviewNext(view);
      await view.rerender(modal());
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
    for (const [token, source] of finalMainOwners) {
      expect(source).not.toEqual(initialMainOwners.get(token));
    }
    for (const [token, source] of finalUnderlayOwners) {
      expect(source).not.toEqual(initialUnderlayOwners.get(token));
      expect(underlaySourceHistory.get(token)?.size).toBeGreaterThan(1);
    }
  });

  it('resets logical load ownership when a stable native slot changes source', async () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      previewItem(`https://example.com/reset-original-${index}.png`, `https://example.com/reset-display-${index}.png`)
    );
    const view = await render(<ImagePreviewModal preview={previewProps(items, 2)} {...callbacks()} />);
    const leavingImage = view.getByTestId('preview-image-1');
    const leavingOwnerToken = leavingImage.props.mockImageInstanceToken;
    const targetOwnerToken = view.getByTestId('preview-image-3').props.mockImageInstanceToken;
    const lateLeavingDisplay = leavingImage.props.onDisplay as () => void;

    await fireEvent(leavingImage, 'display');
    expect(view.queryByTestId('preview-display-underlay-1')).toBeNull();

    await swipePreviewNext(view);
    const nextImage = view.getByTestId('preview-image-3');
    const recycledImage = view.getByTestId('preview-image-4');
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
    const view = await render(<ImagePreviewModal preview={previewProps(items)} {...callbacks()} />);

    expect(view.getByTestId('preview-image-0').props.placeholder).toBeUndefined();
    expect(view.queryByTestId('preview-display-underlay-0')).toBeNull();
    expect(view.getByTestId('preview-image-1').props.placeholder).toBeUndefined();
    expect(view.getByTestId('preview-display-underlay-1').props).toEqual(
      expect.objectContaining({
        allowDownscaling: true,
        cachePolicy: 'disk',
        source: expect.objectContaining({ uri: items[1]?.displayUri })
      })
    );
  });

  it('gives every mounted preview bitmap an explicit native decode ceiling', async () => {
    const items = [
      previewItem('https://example.com/huge-original-a.png', 'https://example.com/huge-display-a.png'),
      previewItem('https://example.com/huge-original-b.png', 'https://example.com/huge-display-b.png')
    ];
    const view = await render(<ImagePreviewModal preview={previewProps(items)} {...callbacks()} />);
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
    const items = Array.from({ length: 6 }, (_, index) => previewItem(`https://example.com/settle-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 2)} {...callbacks({ onSelect })} />);
    const currentOwner = view.getByTestId('preview-image-2').props.mockImageInstanceToken;
    const targetOwner = view.getByTestId('preview-image-3').props.mockImageInstanceToken;
    const recycledOwner = view.getByTestId('preview-image-1').props.mockImageInstanceToken;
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
    expect(view.getByTestId('preview-image-4').props.mockImageInstanceToken).toBe(recycledOwner);

    await swipePreviewPrevious(view);
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([3, 2]);
    expect(centeredImage().props.testID).toBe('preview-image-2');
    expect(centeredImage().props.mockImageInstanceToken).toBe(currentOwner);
  });

  it('gives pinch and a late second finger exclusive ownership of the index', async () => {
    const items = Array.from({ length: 3 }, (_, index) => previewItem(`https://example.com/pinch-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect })} />);

    await performPreviewGesture(view, { pointers: 2, translationX: -500, translationY: 80, velocityX: -1_000 });
    await performPreviewGesture(view, {
      pointers: 1,
      pointersOnMove: 2,
      translationX: -500,
      translationY: 10,
      velocityX: -1_000
    });
    mockZoomScale = 2;
    await fireEvent(view.getByTestId('preview-zoom-1'), 'update', { scale: 2 });
    await fireEvent(view.getByTestId('preview-zoom-1'), 'gestureEnd');
    await performPreviewGesture(view, { translationX: -500, translationY: 10, velocityX: -1_000 });

    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('2/3')).toBeTruthy();
  });

  it('commits a slow swipe only after the distance threshold', async () => {
    const items = Array.from({ length: 3 }, (_, index) => previewItem(`https://example.com/slow-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect })} />);

    await performPreviewGesture(view, { translationX: -50, translationY: 4, velocityX: -100 });
    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('2/3')).toBeTruthy();

    await performPreviewGesture(view, { translationX: -200, translationY: 4, velocityX: -200 });
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(view.getByText('3/3')).toBeTruthy();
  });

  it('rebuilds an idle non-adjacent external index without emitting a selection', async () => {
    const items = Array.from({ length: 6 }, (_, index) => previewItem(`https://example.com/window-${index}.png`));
    let selectedIndex = 2;
    const savedIndices: number[] = [];
    const onSelect = jest.fn((index: number) => {
      selectedIndex = index;
    });
    const onSave = jest.fn(() => {
      savedIndices.push(selectedIndex);
    });
    const modal = (index: number) => (
      <ImagePreviewModal preview={previewProps(items, index)} {...callbacks({ onSave, onSelect })} />
    );
    const view = await render(modal(selectedIndex));

    selectedIndex = 4;
    await view.rerender(modal(selectedIndex));
    await waitFor(() => expect(view.getByText('5/6')).toBeTruthy());
    expect(mockZoomResets).toHaveBeenCalledWith('2');
    mockZoomResets.mockClear();
    onSelect.mockClear();

    await fireEvent.press(view.getByLabelText('保存图片'));

    expect(view.getByText('5/6')).toBeTruthy();
    expect(view.getByTestId('preview-image-4')).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    expect(mockZoomResets).not.toHaveBeenCalled();
    expect(savedIndices).toEqual([4]);
  });

  it('keeps the ring usable after a non-adjacent external rebuild', async () => {
    const items = Array.from({ length: 6 }, (_, index) => previewItem(`https://example.com/fenced-${index}.png`));
    let selectedIndex = 2;
    const savedIndices: number[] = [];
    const onSelect = jest.fn((index: number) => {
      selectedIndex = index;
    });
    const onSave = jest.fn(() => {
      savedIndices.push(selectedIndex);
    });
    const modal = (index: number) => (
      <ImagePreviewModal preview={previewProps(items, index)} {...callbacks({ onSave, onSelect })} />
    );
    const view = await render(modal(selectedIndex));

    selectedIndex = 4;
    await view.rerender(modal(selectedIndex));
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
    const items = Array.from({ length: 7 }, (_, index) => previewItem(`https://example.com/ordered-${index}.png`));
    let selectedIndex = 0;
    const savedIndices: number[] = [];
    const onSelect = jest.fn((index: number) => {
      selectedIndex = index;
    });
    const onSave = jest.fn(() => {
      savedIndices.push(selectedIndex);
    });
    const view = await render(<ImagePreviewModal preview={previewProps(items)} {...callbacks({ onSave, onSelect })} />);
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
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1, 0]);
    expect(mockZoomResets.mock.calls.map(([index]) => Number(index))).toEqual([0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]);
  });

  it('settles an immediate cache hit when its native callbacks arrive during mount', async () => {
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([
          previewItem('https://example.com/fast-cache.png', 'https://example.com/fast-cache-thumb.png')
        ])}
        {...callbacks()}
      />
    );

    expect(view.getByTestId('preview-image-0')).toBeVisible();
    expect(view.queryByText('图片加载中...')).toBeNull();
    expect(view.queryByText('图片加载失败')).toBeNull();
  });

  it('keeps the same preview request through layout and unrelated renders without normalizing the URL again', async () => {
    const original = 'https://example.com/stable-request.png';
    const preview = previewProps([previewItem(original, 'https://example.com/stable-thumb.png')]);
    const modal = () => <ImagePreviewModal preview={preview} {...callbacks()} />;
    const normalize = jest.spyOn(imageRequestSource, 'normalizeImagePreviewUrl');
    try {
      const view = await render(modal());
      const first = view.getByTestId('preview-image-0');
      expect(normalize).toHaveBeenCalledWith(original);
      normalize.mockClear();
      await fireEvent(first, 'load', { source: { height: 900, width: 1_600 } });
      await view.rerender(modal());
      expect(view.getByTestId('preview-image-0').props.recyclingKey).toBe(first.props.recyclingKey);
      expect(normalize.mock.calls.filter(([url]) => url === original)).toHaveLength(0);
    } finally {
      normalize.mockRestore();
    }
  });

  it('publishes fullscreen readiness only after the original is displayed', async () => {
    const originalUrl = 'https://example.com/fullscreen-ready-original.png';
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([previewItem(originalUrl, 'https://example.com/fullscreen-ready-display.png')])}
        {...callbacks()}
      />
    );
    const image = view.getByTestId('preview-image-0');

    expect(view.getByText('图片加载中...')).toBeVisible();
    expect(originalImageDisplayRevision(originalImageDisplayIdentity(image.props.source))).toBe(0);
    await fireEvent(image, 'load', { source: { height: 900, width: 1_600 } });
    expect(view.getByText('图片加载中...')).toBeVisible();
    expect(originalImageDisplayRevision(originalImageDisplayIdentity(image.props.source))).toBe(0);
    await fireEvent(image, 'display');
    expect(view.queryByText('图片加载中...')).toBeNull();
    expect(view.getByTestId('preview-image-0')).toBeVisible();
    expect(originalImageDisplayRevision(originalImageDisplayIdentity(image.props.source))).toBe(1);
  });

  it('shows one active failure and retries only that page', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    try {
      const items = [
        previewItem('https://example.com/broken.png', 'https://example.com/broken-thumb.png'),
        previewItem('https://example.com/neighbor.png', 'https://example.com/neighbor-thumb.png')
      ];
      const view = await render(<ImagePreviewModal preview={previewProps(items)} {...callbacks()} />);
      const failedKey = view.getByTestId('preview-image-0').props.recyclingKey;
      const neighborKey = view.getByTestId('preview-image-1').props.recyclingKey;

      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());
      expect(view.queryByTestId('preview-image-0')).toBeNull();

      await fireEvent.press(view.getByLabelText('重试加载图片'));

      expect(view.getByText('图片加载中...')).toBeTruthy();
      expect(view.getByTestId('preview-image-0').props.recyclingKey).not.toBe(failedKey);
      expect(view.getByTestId('preview-image-1').props.recyclingKey).toBe(neighborKey);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('settles the retried preview while ignoring callbacks from the failed request', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([previewItem('https://example.com/retry-stale.png')])}
          {...callbacks()}
        />
      );
      const failedImage = view.getByTestId('preview-image-0');
      const lateDisplay = failedImage.props.onDisplay as () => void;
      const lateError: (() => void) | undefined = failedImage.props.onError;
      await fireEvent(failedImage, 'error');
      await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());
      const rendersBeforeRetry = mockZoomRenders;
      await fireEvent.press(view.getByLabelText('重试加载图片'));
      expect(mockZoomRenders - rendersBeforeRetry).toBe(1);

      await act(async () => lateDisplay());

      expect(view.getByText('图片加载中...')).toBeTruthy();
      await fireEvent(view.getByTestId('preview-image-0'), 'display');
      expect(view.queryByText('图片加载中...')).toBeNull();
      await act(async () => lateError?.());
      expect(view.queryByText('图片加载失败')).toBeNull();
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('handles a real horizontal gesture without looping and toggles the centered chrome on a single tap', async () => {
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(
      <ImagePreviewModal
        preview={previewProps(
          [
            previewItem('https://example.com/one.png'),
            previewItem('https://example.com/two.png'),
            previewItem('https://example.com/three.png')
          ],
          1
        )}
        {...callbacks({ onSelect })}
      />
    );

    expect(view.getByText('2/3')).toBeTruthy();
    const glass = view.getAllByTestId('navigation-glass-media');
    expect(glass).toHaveLength(3);
    expect(glass[0].props.blurTarget.current).toBeTruthy();
    for (const surface of glass) {
      expect(surface.props.blurTarget.current).toBe(glass[0].props.blurTarget.current);
    }
    expect(within(view.getByTestId('image-preview-glass-content')).queryByLabelText('关闭图片预览')).toBeNull();
    expect(view.queryByLabelText('上一张图片')).toBeNull();
    expect(view.queryByLabelText('下一张图片')).toBeNull();
    await swipePreviewNext(view);
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(view.getByText('3/3')).toBeTruthy();
    await swipePreviewNext(view);
    expect(onSelect).toHaveBeenCalledTimes(1);

    await fireEvent(view.getByTestId('preview-zoom-2'), 'tap', {});
    expect(view.queryByLabelText('关闭图片预览')).toBeNull();
    expect(view.queryByLabelText('保存图片')).toBeNull();
    expect(view.queryAllByTestId('navigation-glass-media')).toHaveLength(0);
    await fireEvent(view.getByTestId('preview-zoom-2'), 'tap', {});
    expect(view.getByLabelText('关闭图片预览')).toBeTruthy();
    expect(view.getByLabelText('保存图片')).toBeTruthy();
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
      expect(view.getByTestId('preview-image-0').props.source.uri).toBe(first.originalUri);
      await view.rerender(<PreviewCommitProbe preview={null} />);
      expect(view.queryByTestId('image-preview-ring')).toBeNull();
      await view.rerender(<PreviewCommitProbe preview={{ contentSource, items: [second], index: 0 }} />);
      const reopen = visibleCommits.at(-1);
      expect(view.getByTestId('preview-image-0').props.source.uri).toBe(second.originalUri);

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
    const lateDisplay = view.getByTestId('preview-image-0').props.onDisplay as () => void;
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
    expect(view.getByTestId('preview-image-0').props.source.uri).toBe(secondItem.originalUri);
    expect(view.getByText('图片加载中...')).toBeTruthy();
  });

  it('restores controls when a hidden preview is closed and opened again', async () => {
    const preview = previewProps([previewItem('https://example.com/reopen.png')]);
    const props = callbacks();
    const view = await render(<ImagePreviewModal preview={preview} {...props} />);
    await fireEvent(view.getByTestId('preview-zoom-0'), 'tap', {});
    expect(view.queryByLabelText('关闭图片预览')).toBeNull();

    await view.rerender(<ImagePreviewModal preview={null} {...props} />);
    await view.rerender(<ImagePreviewModal preview={preview} {...props} />);

    expect(view.getByLabelText('关闭图片预览')).toBeTruthy();
    expect(view.getByLabelText('保存图片')).toBeTruthy();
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
    await performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
    expect(mockDeferredRNCallbacks).toHaveLength(1);

    const [modal] = view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function');
    await fireEvent(modal, 'requestClose');
    expect(view.queryByTestId('image-preview-ring')).toBeNull();
    await fireEvent.press(view.getByLabelText('打开另一张图片'));
    expect(view.getByTestId('preview-image-0').props.source.uri).toBe(second.items[0].originalUri);
    await act(() => mockDeferredRNCallbacks.shift()?.());

    expect(view.getByTestId('preview-image-0').props.source.uri).toBe(second.items[0].originalUri);
    expect(view.getByLabelText('关闭图片预览')).toBeTruthy();
    await performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
    await performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
    expect(mockDeferredRNCallbacks).toHaveLength(1);
    await act(() => mockDeferredRNCallbacks.shift()?.());
    expect(view.queryByTestId('image-preview-ring')).toBeNull();
  });

  it('reopens a previously displayed original without restoring its spinner', async () => {
    jest.useFakeTimers();
    try {
      const preview = previewProps([previewItem('https://example.com/reopen-displayed.png')]);
      const props = callbacks();
      const view = await render(<ImagePreviewModal preview={preview} {...props} />);
      const firstImage = view.getByTestId('preview-image-0');
      const recyclingKey = firstImage.props.recyclingKey;

      expect(view.getByText('图片加载中...')).toBeTruthy();
      await fireEvent(firstImage, 'display');
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(originalImageDisplayRevision(originalImageDisplayIdentity(firstImage.props.source))).toBeGreaterThan(0);

      await view.rerender(<ImagePreviewModal preview={null} {...props} />);
      await view.rerender(<ImagePreviewModal preview={preview} {...props} />);

      const reopenedImage = view.getByTestId('preview-image-0');
      expect(reopenedImage.props.recyclingKey).toBe(recyclingKey);
      expect(view.queryByText('图片加载中...')).toBeNull();
      await fireEvent(reopenedImage, 'loadStart');
      expect(view.queryByText('图片加载中...')).toBeNull();

      await act(async () => jest.advanceTimersByTime(30_000));
      expect(view.getByText('图片加载失败')).toBeTruthy();
      await fireEvent.press(view.getByText('重试'));
      expect(view.getByText('图片加载中...')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows an already displayed adjacent page without restoring its spinner', async () => {
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([
          previewItem('https://example.com/current.png'),
          previewItem('https://example.com/preloaded.png')
        ])}
        {...callbacks()}
      />
    );
    await fireEvent(view.getByTestId('preview-image-0'), 'display');
    await fireEvent(view.getByTestId('preview-image-1'), 'display');
    await swipePreviewNext(view);

    expect(view.queryByText('图片加载中...')).toBeNull();
  });

  it('updates the active zoom ceiling from the original pixel dimensions', async () => {
    const view = await render(
      <ImagePreviewModal preview={previewProps([previewItem('https://example.com/resolution.png')])} {...callbacks()} />
    );
    expect(view.getByTestId('preview-zoom-0').props.maxScale).toBe(6);

    await fireEvent(view.getByTestId('preview-image-0'), 'load', {
      source: { height: 480, width: 640 }
    });

    expect(view.getByTestId('preview-zoom-0').props.maxScale).toBe(3);
  });

  it('alternates cached movement and sharp settled SVG detail with the controls visible', async () => {
    const view = await render(
      <ImagePreviewModal preview={previewProps([previewItem('https://example.com/vector')])} {...callbacks()} />
    );
    const image = () => view.getByTestId('preview-image-0');
    const zoom = () => view.getByTestId('preview-zoom-0');
    await fireEvent(image(), 'load', {
      cacheType: 'disk',
      source: { height: 480, width: 640, mediaType: 'image/svg+xml' }
    });

    expect(image().props.cacheSvgInHardwareLayer).toBe(true);
    await fireEvent(zoom(), 'pinchStart');
    mockZoomScale = 2;
    await fireEvent(zoom(), 'gestureEnd');
    expect(image().props.cacheSvgInHardwareLayer).toBe(false);
    expect(view.getByLabelText('关闭图片预览')).toBeTruthy();
    expect(view.getByLabelText('保存图片')).toBeTruthy();

    await fireEvent(zoom(), 'panStart');
    expect(image().props.cacheSvgInHardwareLayer).toBe(true);
    mockZoomScale = 1;
    await fireEvent(zoom(), 'gestureEnd');
    expect(image().props.cacheSvgInHardwareLayer).toBe(true);
  });

  it('fits the page to the original dimensions once they are known', async () => {
    const item = {
      displaySize: { height: 800, width: 400 },
      displayUri: 'https://example.com/stable-thumb.png',
      originalUri: 'https://example.com/stable-original.png'
    };
    const view = await render(
      <ImagePreviewModal preview={{ contentSource: null, items: [item], index: 0 }} {...callbacks()} />
    );
    const before = StyleSheet.flatten(view.getByTestId('preview-zoom-content-0').props.style);

    await fireEvent(view.getByTestId('preview-image-0'), 'load', {
      source: { height: 400, width: 1_600 }
    });

    const after = StyleSheet.flatten(view.getByTestId('preview-zoom-content-0').props.style);
    expect(after).not.toMatchObject({ height: before.height, width: before.width });
    expect(after.width / after.height).toBeCloseTo(4);
  });

  it.each(['topic', 'message'] as const)('reports both image descriptions from a %s gallery', async (entry) => {
    const html =
      '<img src="https://linux.do/one.png" alt="第一张说明"><img src="https://linux.do/two.png" alt="第二张说明">';
    const descriptors =
      entry === 'topic'
        ? compileForumContent({ html, role: 'opening', source: 'linuxdo' }).previewImages
        : notificationImagePreviewDescriptors(
            {
              title: '私信',
              notification: {
                source: 'linuxdo',
                id: 'fixture',
                kind: 'private-message',
                actor: { name: 'Fixture' },
                title: '私信',
                createdAt: null,
                unread: false,
                target: { type: 'private-conversation', conversationId: '201' }
              },
              contentHtml: html
            },
            'https://linux.do'
          );
    const { items } = projectImagePreviewCatalog(prepareImagePreviewCatalog(descriptors, 360, 1));
    const view = await render(<ImagePreviewModal preview={previewProps(items)} {...callbacks()} />);
    const firstPage = view.getByLabelText('图片预览，第 1 张，共 2 张');
    expect(firstPage.props.accessibilityValue.text).toBe('第一张说明，第 1 张，共 2 张');
    await fireEvent(firstPage, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    const secondPage = view.getByLabelText('图片预览，第 2 张，共 2 张');
    expect(secondPage.props.accessibilityValue.text).toBe('第二张说明，第 2 张，共 2 张');
  });

  it('exposes bounded adjustable page actions and Android Back closes the modal', async () => {
    const onClose = jest.fn<() => void>();
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([previewItem('https://example.com/one.png'), previewItem('https://example.com/two.png')])}
        {...callbacks({ onClose, onSelect })}
      />
    );
    const galleryAccessibility = view.getByLabelText('图片预览，第 1 张，共 2 张');

    await fireEvent(galleryAccessibility, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(onSelect).not.toHaveBeenCalled();
    expect(mockZoomResets).not.toHaveBeenCalled();
    await fireEvent(galleryAccessibility, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(onSelect).toHaveBeenLastCalledWith(1);
    expect(mockZoomResets.mock.calls).toEqual([['0']]);
    const secondAccessibility = view.getByLabelText('图片预览，第 2 张，共 2 张');
    expect(secondAccessibility.props.accessibilityValue.text).toBe('第 2 张，共 2 张');
    await fireEvent(secondAccessibility, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(mockZoomResets.mock.calls).toEqual([['0']]);
    const [modal] = view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function');
    await fireEvent(modal, 'requestClose');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('applies the latest requested index after the active transition settles', async () => {
    const items = Array.from({ length: 4 }, (_, index) => previewItem(`https://example.com/queued-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect })} />);
    const accessibility = view.getByLabelText('图片预览，第 2 张，共 4 张');
    mockDeferAnimations = true;

    await fireEvent(accessibility, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await fireEvent(accessibility, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(onSelect).not.toHaveBeenCalled();
    expect(mockZoomResets.mock.calls).toEqual([['1']]);

    await flushNextPreviewAnimation();
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
    await flushNextPreviewAnimation();

    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([2, 1]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
    expect(view.getByText('2/4')).toBeTruthy();
  });

  it('resets zoom once per accessibility step while preserving rapid consecutive paging', async () => {
    const items = Array.from({ length: 4 }, (_, index) => previewItem(`https://example.com/a11y-rapid-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 0)} {...callbacks({ onSelect })} />);
    mockZoomScale = 2.5;
    await fireEvent(view.getByTestId('preview-zoom-0'), 'pinchStart', {});
    await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 2.5 });
    await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
    expect(view.getByTestId('preview-zoom-0').props.panEnabled).toBe(true);

    const accessibility = view.getByLabelText('图片预览，第 1 张，共 4 张');
    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    await fireEvent(accessibility, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await fireEvent(accessibility, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await fireEvent(accessibility, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });

    expect(onSelect).not.toHaveBeenCalled();
    expect(mockZoomResets.mock.calls).toEqual([['0']]);
    expect(view.getByTestId('preview-zoom-0').props.panEnabled).toBe(false);

    const flushStep = async () => {
      await flushNextPreviewAnimation();
      while (mockDeferredRNCallbacks.length > 0) {
        await act(() => mockDeferredRNCallbacks.shift()?.());
      }
    };

    await flushStep();
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([1]);
    expect(mockZoomResets.mock.calls).toEqual([['0'], ['1']]);

    await flushStep();
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([1, 2]);
    expect(mockZoomResets.mock.calls).toEqual([['0'], ['1'], ['2']]);

    await flushStep();
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([1, 2, 3]);
    expect(mockZoomResets.mock.calls).toEqual([['0'], ['1'], ['2']]);
    expect(view.getByText('4/4')).toBeTruthy();
  });

  it('takes a turning page back under the finger, then catches its return without selecting the interrupted page', async () => {
    const items = Array.from({ length: 5 }, (_, index) => previewItem(`https://example.com/takeover-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect })} />);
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
    const items = Array.from({ length: 5 }, (_, index) => previewItem(`https://example.com/rapid-${index}.png`));
    let selected = 1;
    const onSelect = jest.fn((index: number) => {
      selected = index;
    });
    const saved: number[] = [];
    const onSave = jest.fn(() => {
      saved.push(selected);
    });
    const view = await render(
      <ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSave, onSelect })} />
    );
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
    expect(view.getByTestId('preview-image-3')).toBeTruthy();
    expect(view.getByLabelText('图片预览，第 2 张，共 5 张')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(saved).toEqual([1]);
    expect(onSelect).not.toHaveBeenCalled();
    await act(release);
    await flushNextPreviewAnimation();
    expect(onSelect.mock.calls).toEqual([[3]]);
    expect(view.getByLabelText('图片预览，第 4 张，共 5 张')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(saved).toEqual([1, 3]);
    expect(mockZoomResets.mock.calls).toEqual([['1']]);
  });

  it('returns to the selected image when an interrupted drag is canceled or becomes a pinch', async () => {
    const items = Array.from({ length: 4 }, (_, index) => previewItem(`https://example.com/cancel-turn-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(<ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect })} />);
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
    const items = Array.from({ length: 4 }, (_, index) => previewItem(`https://example.com/external-${index}.png`));
    const onSelect = jest.fn<(index: number) => void>();
    const modal = (index: number) => (
      <ImagePreviewModal preview={previewProps(items, index)} {...callbacks({ onSelect })} />
    );
    const view = await render(modal(1));
    mockDeferAnimations = true;

    await fireEvent(view.getByLabelText('图片预览，第 2 张，共 4 张'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    await view.rerender(modal(3));
    expect(view.getByText('2/4')).toBeTruthy();

    await flushNextPreviewAnimation();

    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('4/4')).toBeTruthy();
    expect(view.getByTestId('preview-image-3')).toBeTruthy();
  });

  it('shows a disabled save state until the save promise settles', async () => {
    let finishSave: (() => void) | undefined;
    const onSave = jest.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        })
    );
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([previewItem('https://example.com/save.png')])}
        {...callbacks({ onSave })}
      />
    );

    const button = view.getByLabelText('保存图片');
    await act(async () => {
      await fireEvent.press(button);
      await fireEvent.press(button);
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(view.getByText('保存中…')).toBeTruthy();
    const saveButton = StyleSheet.flatten(view.getByLabelText('保存图片').props.style);
    expect(saveButton.height).toBeUndefined();
    expect(saveButton.minHeight).toBeGreaterThanOrEqual(44);
    expect(view.getByLabelText('保存图片').props.accessibilityState).toEqual({ busy: true, disabled: true });
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(onSave).toHaveBeenCalledTimes(1);

    await act(async () => finishSave?.());
    expect(view.getByText('保存')).toBeTruthy();
  });

  it('settles a stalled active preview within the 30 second budget', async () => {
    const recordedEvents = captureDiagnosticEvents();
    jest.useFakeTimers();
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([
            previewItem('https://example.com/stalled.png'),
            previewItem('https://example.com/next.png')
          ])}
          {...callbacks()}
        />
      );
      const stalledImage = view.getByTestId('preview-image-0');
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
      expect(view.getByTestId('preview-image-1').props.allowDownscaling).toBe(true);
      expect(view.getByTestId('preview-image-1').props.cachePolicy).toBe('disk');
    } finally {
      setDiagnosticWriter(null);
      jest.useRealTimers();
    }
  });

  it('treats advancing bytes as progress and times out only after 30 seconds without progress', async () => {
    jest.useFakeTimers();
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([previewItem('https://example.com/slow-progress.png')])}
          {...callbacks()}
        />
      );
      const image = view.getByTestId('preview-image-0');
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
      expect(view.getByTestId('preview-image-0')).toBeTruthy();

      await act(async () => jest.advanceTimersByTime(1));

      expect(view.getByText('图片加载失败')).toBeTruthy();
      expect(view.queryByTestId('preview-image-0')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('summarizes active preview progress, cache and display timing without logging the URL', async () => {
    const privateUrl = 'https://secret.example/original.png?token=ULTRA_FAKE_SECRET_9';
    const recordedEvents = captureDiagnosticEvents();
    jest.useFakeTimers();
    jest.setSystemTime(1_000);
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([previewItem(privateUrl, 'https://secret.example/display.png')])}
          {...callbacks()}
        />
      );
      const image = view.getByTestId('preview-image-0');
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
      expect(events[0]).toEqual(
        expect.objectContaining({
          candidateKind: 'lightbox',
          mediaRef: expect.stringMatching(/^media-\d+$/),
          mediaRole: 'preview-active'
        })
      );
      expect(events.at(-1)).toEqual(
        expect.objectContaining({
          cacheType: 'disk',
          displayMs: 30,
          firstProgressMs: 10,
          loadedBytes: 2048,
          loadMs: 20,
          sourceHeight: 600,
          sourceWidth: 400,
          totalBytes: 8192
        })
      );
      expect(JSON.stringify(recordedEvents)).not.toContain(privateUrl);
      expect(JSON.stringify(recordedEvents)).not.toContain('ULTRA_FAKE_SECRET_9');
    } finally {
      setDiagnosticWriter(null);
      jest.useRealTimers();
    }
  });

  it('keeps adjacent preview warmup outside active media diagnostics', async () => {
    const recordedEvents = captureDiagnosticEvents();
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([
            previewItem('https://example.com/active.png'),
            previewItem('https://example.com/adjacent.png')
          ])}
          {...callbacks()}
        />
      );
      const intentCount = recordedEvents.filter((event) => event.phase === 'intent').length;
      const adjacent = view.getByTestId('preview-image-1');
      await fireEvent(adjacent, 'loadStart');
      await fireEvent(adjacent, 'progress', { loaded: 10, total: 20 });
      await fireEvent(adjacent, 'load', {
        cacheType: 'memory',
        source: { height: 200, mediaType: 'image/png', url: 'https://example.com/adjacent.png', width: 300 }
      });
      await fireEvent(adjacent, 'display');

      expect(recordedEvents.filter((event) => event.phase === 'intent')).toHaveLength(intentCount);
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('starts user-visible timing when a warming adjacent page becomes active', async () => {
    const recordedEvents = captureDiagnosticEvents();
    jest.useFakeTimers();
    jest.setSystemTime(1_000);
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([
            previewItem('https://example.com/timing-active.png'),
            previewItem('https://example.com/timing-adjacent.png')
          ])}
          {...callbacks()}
        />
      );
      await fireEvent(view.getByTestId('preview-image-0'), 'display');
      await fireEvent(view.getByTestId('preview-image-1'), 'loadStart');
      jest.setSystemTime(6_000);
      await swipePreviewNext(view);
      jest.setSystemTime(6_010);
      await fireEvent(view.getByTestId('preview-image-1'), 'load', {
        cacheType: 'disk',
        source: { height: 600, mediaType: 'image/png', url: '', width: 400 }
      });
      jest.setSystemTime(6_020);
      await fireEvent(view.getByTestId('preview-image-1'), 'display');

      const successes = recordedEvents.filter((event) => event.outcome === 'success');
      expect(successes.at(-1)).toEqual(expect.objectContaining({ displayMs: 20, loadMs: 10 }));
    } finally {
      setDiagnosticWriter(null);
      jest.useRealTimers();
    }
  });

  it('defers incompatible SVG recovery until the page is active', async () => {
    const secondUrl = 'https://example.com/dynamic-preview.svg';
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([previewItem('https://example.com/first.png'), previewItem(secondUrl)])}
          {...callbacks()}
        />
      );

      await fireEvent(view.getByTestId('preview-image-1'), 'error');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();

      await swipePreviewNext(view);
      expect(view.queryByTestId('preview-image-1')?.props.allowDownscaling).toBe(true);
      await act(async () =>
        resolveFetch?.(
          new Response(
            '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text><tspan>report</tspan></text><animate attributeName="opacity" /></svg>',
            { headers: { 'content-type': 'image/svg+xml' } }
          )
        )
      );
      const documentView = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await fireEvent(documentView, 'message', {
        nativeEvent: { data: svgReadyMessage(documentView) }
      });
      expect(view.queryByText('图片加载中...')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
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
      renderPoster: mockRenderSvgPoster
    };
    const items = [
      previewItem(imageUrl),
      previewItem('https://example.com/preview-window-1.png'),
      previewItem('https://example.com/preview-window-2.png'),
      previewItem('https://example.com/preview-window-3.png')
    ];
    const sharedCallbacks = callbacks();
    const modal = (index: number) => <ImagePreviewModal preview={previewProps(items, index)} {...sharedCallbacks} />;
    const view = await render(modal(0));

    await fireEvent(view.getByTestId('preview-image-0'), 'error');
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

  it('renders an active incompatible SVG in the isolated document view', async () => {
    const imageUrl = 'https://example.com/active-dynamic.svg';
    const bodyPosterUrl = 'file:///cache/complex-svg-poster.png';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><text><tspan>active</tspan></text><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(
        <ImagePreviewModal preview={previewProps([previewItem(imageUrl, bodyPosterUrl)])} {...callbacks()} />
      );
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());
      expect(view.getByTestId('preview-continuity-0').props.source).toEqual(
        expect.objectContaining({ uri: bodyPosterUrl })
      );
      expect(view.getByTestId('preview-continuity-0').props.allowDownscaling).toBe(true);
      expect(view.getByTestId('preview-continuity-0').props.cachePolicy).toBe('disk');
      const firstContinuityKey = view.getByTestId('preview-continuity-0').props.recyclingKey;
      await fireEvent(view.getByTestId('preview-continuity-0'), 'error');
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));
      expect(view.getByTestId('preview-continuity-0').props.recyclingKey).not.toBe(firstContinuityKey);
      expect(view.getByText('图片加载中...')).toBeTruthy();
      const documentView = view.getByTestId('compatible-svg-document-view');
      await fireEvent(documentView, 'message', {
        nativeEvent: { data: svgReadyMessage(documentView) }
      });

      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps Chromium fixed outside zoom and hides it behind the poster', async () => {
    const imageUrl = 'https://example.com/zoomed-dynamic.svg';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(<ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />);
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      const documentView = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      const documentToken = documentView.props.mockWebViewToken;
      expect(mockWebViewMounts).toBe(1);
      expect(mockWebViewUnmounts).toBe(0);
      expect(within(view.getByTestId('preview-zoom-0')).queryByTestId('compatible-svg-document-view')).toBeNull();
      const posterKey = view.getByTestId('preview-continuity-0').props.recyclingKey;
      await fireEvent(documentView, 'message', { nativeEvent: { data: svgReadyMessage(documentView) } });
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();

      await fireEvent(view.getByTestId('preview-zoom-0'), 'doubleTapStart', {});
      expect(view.getByTestId('compatible-svg-document-view').props.mockWebViewToken).toBe(documentToken);
      expect(mockWebViewMounts).toBe(1);
      expect(mockWebViewUnmounts).toBe(0);
      await fireEvent(view.getByTestId('preview-continuity-0'), 'display');
      expect(StyleSheet.flatten(view.getByTestId('compatible-svg-document-container').props.style).opacity).toBe(0);
      expect(view.getByTestId('preview-continuity-0').props.recyclingKey).toBe(posterKey);

      mockZoomScale = 3;
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 3 });
      await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
      expect(view.getByTestId('compatible-svg-document-view').props.mockWebViewToken).toBe(documentToken);
      expect(mockWebViewMounts).toBe(1);
      expect(mockWebViewUnmounts).toBe(0);
      expect(StyleSheet.flatten(view.getByTestId('compatible-svg-document-container').props.style).opacity).toBe(0);

      mockZoomScale = 1;
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 1 });
      await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
      await waitFor(() =>
        expect(StyleSheet.flatten(view.getByTestId('compatible-svg-document-container').props.style).opacity).not.toBe(
          0
        )
      );
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();
      expect(view.getByTestId('compatible-svg-document-view').props.mockWebViewToken).toBe(documentToken);
      expect(mockWebViewMounts).toBe(1);
      expect(mockWebViewUnmounts).toBe(0);

      await fireEvent(view.getByTestId('preview-zoom-0'), 'pinchStart', {});
      expect(StyleSheet.flatten(view.getByTestId('compatible-svg-document-container').props.style).opacity).toBe(0);
      expect(view.getByTestId('preview-continuity-0').props.recyclingKey).toBe(posterKey);
      await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
      expect((await waitFor(() => view.getByTestId('compatible-svg-document-view'))).props.mockWebViewToken).toBe(
        documentToken
      );
      expect(mockWebViewMounts).toBe(1);
      expect(mockWebViewUnmounts).toBe(0);
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps a rebuilt animation poster when the document settles and the page deactivates', async () => {
    const imageUrl = 'https://example.com/deferred-dynamic.svg';
    const items = [previewItem(imageUrl), previewItem('https://example.com/second.png')];
    const sharedCallbacks = callbacks();
    const modal = (index: number) => <ImagePreviewModal preview={previewProps(items, index)} {...sharedCallbacks} />;
    const initialPoster = {
      documentHeight: 460,
      documentWidth: 920,
      height: 460,
      uri: 'file:///cache/deferred-initial.png',
      width: 920
    };
    const refreshedPoster = { ...initialPoster, uri: 'file:///cache/deferred-refreshed.png' };
    let resolveRefresh: ((poster: typeof refreshedPoster) => void) | undefined;
    mockRenderSvgPoster.mockResolvedValueOnce(initialPoster).mockImplementationOnce(
      () =>
        new Promise<typeof refreshedPoster>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(modal(0));
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());
      const firstPosterKey = view.getByTestId('preview-continuity-0').props.recyclingKey;

      await fireEvent(view.getByTestId('preview-continuity-0'), 'error');
      await waitFor(() => expect(resolveRefresh).toBeDefined());
      const documentView = view.getByTestId('compatible-svg-document-view');
      await fireEvent(documentView, 'message', {
        nativeEvent: { data: svgReadyMessage(documentView) }
      });
      expect(view.queryByText('图片加载中...')).toBeNull();

      await view.rerender(modal(1));
      await waitFor(() => expect(view.queryByTestId('compatible-svg-document-view')).toBeNull());
      await act(async () => resolveRefresh?.(refreshedPoster));
      await view.rerender(modal(0));

      const continuity = await waitFor(() => view.getByTestId('preview-continuity-0'));
      expect(continuity.props.source).toEqual(
        expect.objectContaining({
          uri: refreshedPoster.uri
        })
      );
      expect(continuity.props.recyclingKey).not.toBe(firstPosterKey);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses the recovered artifact poster when no body poster was supplied', async () => {
    const imageUrl = 'https://example.com/catalog-dynamic.svg';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1025"><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(<ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />);
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());

      expect(view.getByTestId('preview-continuity-0').props.source).toEqual(
        expect.objectContaining({
          uri: 'file:///cache/complex-svg-poster.png'
        })
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('restores the body poster while an SVG document view remounts', async () => {
    const imageUrl = 'https://example.com/revisit-dynamic.svg';
    const bodyPosterUrl = 'file:///cache/revisit-body-poster.png';
    const items = [previewItem(imageUrl, bodyPosterUrl), previewItem('https://example.com/second.png')];
    const sharedCallbacks = callbacks();
    const modal = (index: number) => <ImagePreviewModal preview={previewProps(items, index)} {...sharedCallbacks} />;
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><text>revisit</text><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(modal(0));
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());
      const documentView = view.getByTestId('compatible-svg-document-view');
      await fireEvent(documentView, 'message', {
        nativeEvent: { data: svgReadyMessage(documentView) }
      });
      expect(view.queryByTestId('preview-continuity-0')).toBeNull();

      await view.rerender(modal(1));
      await waitFor(() => expect(view.queryByTestId('compatible-svg-document-view')).toBeNull());
      expect(view.queryByTestId('preview-image-0')).toBeNull();
      expect(view.getByTestId('preview-svg-poster-0').props.source).toEqual(
        expect.objectContaining({ uri: 'file:///cache/complex-svg-poster.png' })
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await view.rerender(modal(0));
      await waitFor(() => expect(view.getByTestId('compatible-svg-document-view')).toBeTruthy());

      expect(view.getByTestId('preview-continuity-0').props.source).toEqual(
        expect.objectContaining({ uri: 'file:///cache/complex-svg-poster.png' })
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('sizes a cached SVG preview from the artifact before mounting its document view', async () => {
    const imageUrl = 'https://example.com/cached-dynamic.svg';
    mockRenderSvgPoster.mockResolvedValueOnce({
      documentHeight: 4_600,
      documentWidth: 9_200,
      height: 4_600,
      uri: 'file:///cache/cached-dynamic-poster.png',
      width: 9_200
    });
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="9200" height="4600"><text>cached</text><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const first = await render(
        <ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />
      );
      await fireEvent(first.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(first.getByTestId('compatible-svg-document-view')).toBeTruthy());
      await first.unmount();

      const cached = await render(
        <ImagePreviewModal
          preview={{
            contentSource: null,
            index: 0,
            items: [
              {
                displaySize: { height: 100, width: 100 },
                displayUri: 'file:///cache/body-poster.png',
                originalUri: imageUrl
              }
            ]
          }}
          {...callbacks()}
        />
      );
      const pageStyle = StyleSheet.flatten(cached.getByTestId('preview-zoom-content-0').props.style);

      expect(pageStyle.width / pageStyle.height).toBeCloseTo(2);
      expect(cached.getByTestId('preview-zoom-0').props.maxScale).toBeCloseTo(
        9_200 / (pageStyle.width * PixelRatio.get())
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('exports only the selected displayed packet when save is pressed and cancels an export on close', async () => {
    const first = new URL('https://hb.lafi.sh/🧧/🍎/🖼.svg').href;
    const second = new URL('https://hb.lafi.sh/🧧/🌙/🖼.svg').href;
    const onSave = jest.fn<(image?: { cover: string; readPng: (signal: AbortSignal) => Promise<string> }) => void>();
    const view = await render(
      <ImagePreviewModal
        preview={{ contentSource: 'linuxdo', index: 0, items: [previewItem(first), previewItem(second)] }}
        {...callbacks({ onSave })}
      />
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
    const view = await render(
      <ImagePreviewModal
        preview={{
          contentSource: 'linuxdo',
          index: 0,
          items: [previewItem('https://example.com/first.jpg'), previewItem(cover)]
        }}
        {...callbacks()}
      />
    );
    await fireEvent(view.getByTestId('linuxdo-packet-cover'), 'error', {});
    await swipePreviewNext(view);
    await fireEvent.press(view.getByLabelText('重试加载图片'));
    await fireEvent(view.getByTestId('linuxdo-packet-cover'), 'message', { nativeEvent: { data: 'displayed' } });
    expect(view.queryByText('图片加载中...')).toBeNull();
    expect(view.queryByText('图片加载失败')).toBeNull();
  });

  it('keeps an adjacent static SVG poster failure for the selected slot and retries it there', async () => {
    const src = 'https://example.com/neighbor-poster.svg';
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response('<svg xmlns="http://www.w3.org/2000/svg" width="74" height="47"><text>neighbor</text></svg>', {
        headers: { 'content-type': 'image/svg+xml' }
      })
    );
    try {
      const first = await render(<ImagePreviewModal preview={previewProps([previewItem(src)])} {...callbacks()} />);
      await fireEvent(first.getByTestId('preview-image-0'), 'error');
      await waitFor(() => first.getByTestId('preview-svg-poster-0'));
      await first.unmount();
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([previewItem('https://example.com/first.jpg'), previewItem(src)])}
          {...callbacks()}
        />
      );
      await fireEvent(view.getByTestId('preview-svg-poster-1'), 'error');
      await swipePreviewNext(view);
      await fireEvent.press(view.getByLabelText('重试加载图片'));
      await fireEvent(view.getByTestId('preview-svg-poster-1'), 'display');
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(view.queryByText('图片加载失败')).toBeNull();
    } finally {
      fetch.mockRestore();
    }
  });

  it('keeps a static incompatible SVG on its poster without mounting Chromium', async () => {
    const imageUrl = 'https://example.com/static-report.svg';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="74ch" height="47em"><text>VPS Remaining Value</text></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const first = await render(
        <ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />
      );

      await fireEvent(first.getByTestId('preview-image-0'), 'error');
      await waitFor(() => first.getByTestId('preview-svg-poster-0'));
      await fireEvent(first.getByTestId('preview-svg-poster-0'), 'display');
      await first.unmount();

      const view = await render(<ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />);
      const poster = view.getByTestId('preview-svg-poster-0');

      expect(poster.props.source).toEqual(
        expect.objectContaining({
          uri: 'file:///cache/complex-svg-poster.png'
        })
      );
      expect(poster.props.allowDownscaling).toBe(true);
      expect(poster.props.cachePolicy).toBe('disk');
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
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('retries a failed static poster rebuild without refetching the SVG', async () => {
    const imageUrl = 'https://example.com/evicted-static-report.svg';
    mockRenderSvgPoster
      .mockResolvedValueOnce({
        documentHeight: 470,
        documentWidth: 740,
        height: 470,
        uri: 'file:///cache/evicted-static-report.png',
        width: 740
      })
      .mockRejectedValueOnce(new Error('poster file was evicted'))
      .mockResolvedValueOnce({
        documentHeight: 470,
        documentWidth: 740,
        height: 470,
        uri: 'file:///cache/refreshed-static-report.png',
        width: 740
      });
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="740" height="470"><text>static report</text></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const first = await render(
        <ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />
      );
      await fireEvent(first.getByTestId('preview-image-0'), 'error');
      await waitFor(() => first.getByTestId('preview-svg-poster-0'));
      await first.unmount();

      const view = await render(<ImagePreviewModal preview={previewProps([previewItem(imageUrl)])} {...callbacks()} />);
      await fireEvent(view.getByTestId('preview-svg-poster-0'), 'error');
      await waitFor(() => expect(view.getByText('重试')).toBeTruthy());
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await fireEvent.press(view.getByText('重试'));
      await fireEvent(view.getByTestId('preview-svg-poster-0'), 'error');
      await waitFor(() =>
        expect(view.getByTestId('preview-svg-poster-0').props.source).toEqual(
          expect.objectContaining({
            uri: 'file:///cache/refreshed-static-report.png'
          })
        )
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(view.getByText('图片加载中...')).toBeTruthy();

      await fireEvent(view.getByTestId('preview-svg-poster-0'), 'display');
      expect(view.queryByText('图片加载中...')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps NodeSeek request identity private and session-scoped', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/private-topic.png';
    const sessionIdentity = mediaSessionIdentityForSource('nodeseek', { ...initialForumSessionEpochs, nodeseek: 4 });
    const view = await render(
      <ForumSessionEpochProvider sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: 4 }}>
        <ImagePreviewModal
          preview={{ contentSource: 'nodeseek', items: [previewItem(imageUrl)], index: 0 }}
          nodeSeekMediaUserAgent="WZ-Preview-Test"
          {...callbacks()}
        />
      </ForumSessionEpochProvider>
    );

    expect(view.getByTestId('preview-image-0').props.source).toEqual(
      expect.objectContaining({
        cacheKey: `${sessionIdentity}:${imageUrl}`,
        headers: expect.objectContaining({
          'User-Agent': 'WZ-Preview-Test',
          'X-WZ-Forum-Media-Identity': sessionIdentity,
          'X-WZ-Forum-Media-Source': 'nodeseek'
        })
      })
    );
    expect(view.getByTestId('preview-image-0').props.source.headers).not.toHaveProperty('Cookie');
  });

  it('replaces the request and resets zoom when its media epoch changes', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/private-topic.png';
    const secondImageUrl = 'https://www.nodeseek.com/uploads/second-private-topic.png';
    const epochFourIdentity = mediaSessionIdentityForSource('nodeseek', { ...initialForumSessionEpochs, nodeseek: 4 });
    const epochFiveIdentity = mediaSessionIdentityForSource('nodeseek', { ...initialForumSessionEpochs, nodeseek: 5 });
    const sharedCallbacks = callbacks();
    const modal = (epoch: number) => (
      <ForumSessionEpochProvider sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: epoch }}>
        <ImagePreviewModal
          preview={{ contentSource: 'nodeseek', items: [previewItem(imageUrl), previewItem(secondImageUrl)], index: 0 }}
          nodeSeekMediaUserAgent="WZ-Preview-Test"
          {...sharedCallbacks}
        />
      </ForumSessionEpochProvider>
    );
    const view = await render(modal(4));
    const epochFourImage = view.getByTestId('preview-image-0');
    const epochFourSource = epochFourImage.props.source;
    const epochFourRecyclingKey = epochFourImage.props.recyclingKey;
    const epochFourGestureToken = view.getByTestId('image-preview-gesture').props.mockGestureToken;
    const epochFourZoomToken = view.getByTestId('preview-zoom-0').props.mockZoomToken;
    const staleNextPage = view.getByTestId('image-preview-gesture').props.mockGesture;
    expect(epochFourRecyclingKey).toEqual(expect.stringContaining(epochFourIdentity));
    await fireEvent(view.getByTestId('preview-zoom-0'), 'doubleTapStart', {});
    mockZoomScale = 3;
    await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 3 });
    await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
    expect(view.getByTestId('preview-zoom-0').props.panEnabled).toBe(true);

    await view.rerender(modal(5));

    const epochFiveImage = view.getByTestId('preview-image-0');
    expect(epochFiveImage.props.recyclingKey).toEqual(expect.stringContaining(epochFiveIdentity));
    expect(epochFiveImage.props.recyclingKey).not.toBe(epochFourRecyclingKey);
    expect(epochFiveImage.props.source).toEqual(
      expect.objectContaining({ cacheKey: `${epochFiveIdentity}:${imageUrl}` })
    );
    expect(epochFiveImage.props.source).not.toBe(epochFourSource);
    expect(view.getByTestId('preview-zoom-0').props.panEnabled).toBe(false);
    expect(view.getByTestId('image-preview-gesture').props.mockGestureToken).not.toBe(epochFourGestureToken);
    expect(view.getByTestId('preview-zoom-0').props.mockZoomToken).not.toBe(epochFourZoomToken);
    await act(() => staleNextPage?.({ translationX: -500, translationY: 10, velocityX: -1_000 }));
    expect(sharedCallbacks.onSelect).not.toHaveBeenCalled();
  });

  it('delivers one pull-to-close when the parent acknowledges a new index before JS receives the close', async () => {
    const items = [previewItem('https://example.com/a.png'), previewItem('https://example.com/b.png')];
    const onClose = jest.fn<() => void>();
    const modal = (index: number) => (
      <ImagePreviewModal preview={previewProps(items, index)} {...callbacks({ onClose })} />
    );
    const view = await render(modal(0));
    mockDeferRNCallbacks = true;
    await performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
    await view.rerender(modal(1));
    await performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
    for (const callback of mockDeferredRNCallbacks.splice(0)) await act(callback);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes only after a quarter-screen pull or a fast release', async () => {
    const onClose = jest.fn<() => void>();
    const view = await render(
      <ImagePreviewModal
        preview={previewProps([previewItem('https://example.com/pull.png')])}
        {...callbacks({ onClose })}
      />
    );
    await performPreviewGesture(view, { translationY: -1_000, velocityY: -2_000 });
    expect(onClose).not.toHaveBeenCalled();
    await performPreviewGesture(view, { translationY: 100, velocityY: 400 });
    expect(onClose).not.toHaveBeenCalled();
    await performPreviewGesture(view, { translationY: 100, velocityY: 1_200 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the current image open when an active swipe or pull is canceled', async () => {
    const onClose = jest.fn<() => void>();
    const onSelect = jest.fn<(index: number) => void>();
    const view = await render(
      <ImagePreviewModal
        preview={previewProps(
          [
            previewItem('https://example.com/previous.png'),
            previewItem('https://example.com/current.png'),
            previewItem('https://example.com/next.png')
          ],
          1
        )}
        {...callbacks({ onClose, onSelect })}
      />
    );

    await performPreviewGesture(view, { canceled: true, translationX: -500, translationY: 10, velocityX: -1_000 });
    await performPreviewGesture(view, { canceled: true, translationY: 300, velocityY: 1_200 });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(view.getByText('2/3')).toBeTruthy();
  });
  it('settles the current preview source after effects rebuild', async () => {
    for (const strict of [false, true]) {
      let setups = 0;
      let retiredDisplay: (() => void) | undefined;
      const settings = createObservedReaderData().settings;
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
      const root = createObservedRoot({ isStrictMode: strict });
      try {
        await act(async () =>
          root.render(
            <ObservedReaderStyles
              value={{ settings: resolveReaderStyleSettings(settings), theme: createObservedTheme(settings) }}
            >
              <Harness />
            </ObservedReaderStyles>
          )
        );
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
      } finally {
        await act(async () => root.unmount());
      }
    }
  });
  it('keeps the current animated poster ready when a retired replay owner reports an error', async () => {
    const url = 'https://example.com/replay-cached-animation.svg';
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      async () =>
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
          {
            headers: { 'content-type': 'image/svg+xml' }
          }
        )
    );
    try {
      const seed = await render(<ImagePreviewModal preview={previewProps([previewItem(url)])} {...callbacks()} />);
      await fireEvent(seed.getByTestId('preview-image-0'), 'error');
      await waitFor(() => expect(seed.getByTestId('compatible-svg-document-view')).toBeTruthy());
      await seed.unmount();
      let retiredError: (() => void) | undefined;
      let setups = 0;
      const settings = createObservedReaderData().settings;
      function Harness() {
        useObservedLayoutEffect(() => {
          setups += 1;
          const [poster] = root.container.queryAll((node) => node.props.testID === 'preview-continuity-0');
          if (!retiredError) retiredError = poster?.props.onError;
        }, []);
        return <ImagePreviewModal preview={previewProps([previewItem(url)])} {...callbacks()} />;
      }
      const root = createObservedRoot({ isStrictMode: true });
      try {
        await act(async () =>
          root.render(
            <ObservedReaderStyles
              value={{ settings: resolveReaderStyleSettings(settings), theme: createObservedTheme(settings) }}
            >
              <Harness />
            </ObservedReaderStyles>
          )
        );
        expect(setups).toBe(2);
        expect(retiredError).toEqual(expect.any(Function));
        const [poster] = root.container.queryAll((node) => node.props.testID === 'preview-continuity-0');
        const document = () =>
          root.container.queryAll((node) => node.props.testID === 'compatible-svg-document-view')[0];
        const documentContainer = () =>
          root.container.queryAll((node) => node.props.testID === 'compatible-svg-document-container')[0];
        const [zoom] = root.container.queryAll((node) => node.props.testID === 'preview-zoom-0');
        if (!poster || !zoom || !document() || !documentContainer())
          throw new Error('Expected current animated preview');
        await act(async () => poster.props.onDisplay());
        await act(async () => document().props.onMessage({ nativeEvent: { data: svgReadyMessage(document()) } }));
        await act(async () => zoom.props.onPinchStart({}));
        expect(StyleSheet.flatten(documentContainer().props.style).opacity).toBe(0);
        await act(async () => retiredError?.());
        expect(StyleSheet.flatten(documentContainer().props.style).opacity).toBe(0);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => root.unmount());
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('orders immediate next and prev accessibility actions after an in-flight swipe on the UI thread', async () => {
    const items = Array.from({ length: 5 }, (_, index) =>
      previewItem(`https://example.com/unified-order-${index}.png`)
    );
    const flushStep = async () => {
      await flushNextPreviewAnimation();
      while (mockDeferredRNCallbacks.length > 0) {
        await act(() => mockDeferredRNCallbacks.shift()?.());
      }
    };

    const nextSelect = jest.fn<(index: number) => void>();
    const nextView = await render(
      <ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect: nextSelect })} />
    );
    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    expect(await swipePreviewNext(nextView)).toEqual({ active: true, failed: false });
    await fireEvent(nextView.getByLabelText('图片预览，第 2 张，共 5 张'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    expect(nextSelect).not.toHaveBeenCalled();

    await flushStep();
    expect(nextSelect.mock.calls.map(([index]) => index)).toEqual([2]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);

    await flushStep();
    expect(nextSelect.mock.calls.map(([index]) => index)).toEqual([2, 3]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
    expect(nextView.getByText('4/5')).toBeTruthy();
    await nextView.unmount();

    mockZoomResets.mockClear();
    mockDeferredAnimationCallbacks.splice(0);
    mockDeferredRNCallbacks.splice(0);

    const prevSelect = jest.fn<(index: number) => void>();
    const prevView = await render(
      <ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect: prevSelect })} />
    );
    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    expect(await swipePreviewNext(prevView)).toEqual({ active: true, failed: false });
    await fireEvent(prevView.getByLabelText('图片预览，第 2 张，共 5 张'), 'accessibilityAction', {
      nativeEvent: { actionName: 'decrement' }
    });
    expect(prevSelect).not.toHaveBeenCalled();

    await flushStep();
    expect(prevSelect.mock.calls.map(([index]) => index)).toEqual([2]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);

    await flushStep();
    expect(prevSelect.mock.calls.map(([index]) => index)).toEqual([2, 1]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['2']]);
    expect(prevView.getByText('2/5')).toBeTruthy();
  });

  it('clamps start and end boundaries per step across interleaved swipes and accessibility actions', async () => {
    const items = Array.from({ length: 4 }, (_, index) =>
      previewItem(`https://example.com/boundary-clamp-${index}.png`)
    );
    const flushAllSteps = async () => {
      while (mockDeferredAnimationCallbacks.length > 0 || mockDeferredRNCallbacks.length > 0) {
        if (mockDeferredAnimationCallbacks.length > 0) {
          await flushNextPreviewAnimation();
        }
        while (mockDeferredRNCallbacks.length > 0) {
          await act(() => mockDeferredRNCallbacks.shift()?.());
        }
      }
    };

    const endSelect = jest.fn<(index: number) => void>();
    const endView = await render(
      <ImagePreviewModal preview={previewProps(items, 2)} {...callbacks({ onSelect: endSelect })} />
    );
    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    await swipePreviewNext(endView);
    const endPager = endView.getByLabelText('图片预览，第 3 张，共 4 张');
    await fireEvent(endPager, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await fireEvent(endPager, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await fireEvent(endPager, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    await flushAllSteps();

    expect(endSelect.mock.calls.map(([index]) => index)).toEqual([3, 2]);
    expect(mockZoomResets.mock.calls).toEqual([['2'], ['3']]);
    expect(endView.getByText('3/4')).toBeTruthy();
    await endView.unmount();

    mockZoomResets.mockClear();
    mockDeferredAnimationCallbacks.splice(0);
    mockDeferredRNCallbacks.splice(0);

    const startSelect = jest.fn<(index: number) => void>();
    const startView = await render(
      <ImagePreviewModal preview={previewProps(items, 1)} {...callbacks({ onSelect: startSelect })} />
    );
    mockDeferAnimations = true;
    mockDeferRNCallbacks = true;

    await swipePreviewPrevious(startView);
    const startPager = startView.getByLabelText('图片预览，第 2 张，共 4 张');
    await fireEvent(startPager, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    await fireEvent(startPager, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    await fireEvent(startPager, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await flushAllSteps();

    expect(startSelect.mock.calls.map(([index]) => index)).toEqual([0, 1]);
    expect(mockZoomResets.mock.calls).toEqual([['1'], ['0']]);
    expect(startView.getByText('2/4')).toBeTruthy();
  });

  it('commits each step once and isolates cancel, group change, and close/reopen stale callbacks', async () => {
    const groupA = Array.from({ length: 4 }, (_, index) => previewItem(`https://example.com/group-a-${index}.png`));
    const groupB = Array.from({ length: 2 }, (_, index) => previewItem(`https://example.com/group-b-${index}.png`));
    const groupC = Array.from({ length: 2 }, (_, index) => previewItem(`https://example.com/group-c-${index}.png`));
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
    while (mockDeferredRNCallbacks.length > 0) {
      await act(() => mockDeferredRNCallbacks.shift()?.());
    }
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([2]);
    expect(mockZoomResets.mock.calls).toEqual([['1']]);
    expect(view.getByText('3/4')).toBeTruthy();

    await swipePreviewNext(view);
    const canceledAnimation = mockDeferredAnimationCallbacks.shift();
    expect(canceledAnimation).toEqual(expect.any(Function));
    await act(() => canceledAnimation?.(false));
    while (mockDeferredRNCallbacks.length > 0) {
      await act(() => mockDeferredRNCallbacks.shift()?.());
    }
    expect(onSelect.mock.calls.map(([index]) => index)).toEqual([2]);
    expect(view.getByText('3/4')).toBeTruthy();

    await swipePreviewNext(view);
    await fireEvent(view.getByLabelText('图片预览，第 3 张，共 4 张'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    const staleGroupAnimations = mockDeferredAnimationCallbacks.splice(0);
    const staleGroupRNCallbacks = mockDeferredRNCallbacks.splice(0);
    expect(staleGroupAnimations.length).toBeGreaterThan(0);
    expect(staleGroupRNCallbacks.length).toBeGreaterThan(0);
    onSelect.mockClear();
    mockZoomResets.mockClear();

    await view.rerender(<ImagePreviewModal preview={previewProps(groupB, 0)} {...sharedCallbacks} />);
    expect(view.getByText('1/2')).toBeTruthy();
    expect(view.getByTestId('preview-image-0').props.source.uri).toBe(groupB[0].originalUri);

    for (const callback of staleGroupAnimations) {
      await act(() => callback(true));
      await act(() => callback(false));
    }
    for (const callback of staleGroupRNCallbacks) {
      await act(() => callback());
    }
    while (mockDeferredRNCallbacks.length > 0) {
      await act(() => mockDeferredRNCallbacks.shift()?.());
    }
    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('1/2')).toBeTruthy();
    expect(view.getByTestId('preview-image-0').props.source.uri).toBe(groupB[0].originalUri);

    await swipePreviewNext(view);
    const staleCloseAnimations = mockDeferredAnimationCallbacks.splice(0);
    const staleCloseRNCallbacks = mockDeferredRNCallbacks.splice(0);
    expect(staleCloseAnimations.length).toBeGreaterThan(0);
    expect(staleCloseRNCallbacks.length).toBeGreaterThan(0);
    await view.rerender(<ImagePreviewModal preview={null} {...sharedCallbacks} />);
    await view.rerender(<ImagePreviewModal preview={previewProps(groupC, 0)} {...sharedCallbacks} />);

    for (const callback of staleCloseAnimations) {
      await act(() => callback(true));
      await act(() => callback(false));
    }
    for (const callback of staleCloseRNCallbacks) {
      await act(() => callback());
    }
    while (mockDeferredRNCallbacks.length > 0) {
      await act(() => mockDeferredRNCallbacks.shift()?.());
    }
    expect(onSelect).not.toHaveBeenCalled();
    expect(view.getByText('1/2')).toBeTruthy();
    expect(view.getByTestId('preview-image-0').props.source.uri).toBe(groupC[0].originalUri);
  });

  it.each(['before', 'after'] as const)(
    'restores the static poster when an animated SVG renderer exits %s ready and isolates A -> B -> A callbacks',
    async (exitAt) => {
      const svgUrl = 'https://example.com/' + exitAt + '-ready-poster-exit.svg';
      const otherUrl = 'https://example.com/' + exitAt + '-ready-other.png';
      const items = [previewItem(svgUrl), previewItem(otherUrl)];
      const onVisibleImageChange =
        jest.fn<NonNullable<React.ComponentProps<typeof ImagePreviewModal>['onVisibleImageChange']>>();
      const sharedCallbacks = callbacks();
      const modal = (index: number) => (
        <ImagePreviewModal
          preview={previewProps(items, index)}
          {...sharedCallbacks}
          onVisibleImageChange={onVisibleImageChange}
        />
      );
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          new Response(
            '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
            { headers: { 'content-type': 'image/svg+xml' } }
          )
        );
      try {
        const view = await render(modal(0));
        await fireEvent(view.getByTestId('preview-image-0'), 'error');
        const firstDocument = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
        const firstToken = firstDocument.props.mockWebViewToken;
        const staleFirstExit = firstDocument.props.onRenderProcessGone as (event: {
          nativeEvent: { didCrash: boolean };
        }) => void;
        const staleFirstReady = svgReadyMessage(firstDocument);

        await fireEvent(view.getByTestId('preview-continuity-0'), 'display');
        if (exitAt === 'after') {
          await fireEvent(firstDocument, 'message', { nativeEvent: { data: staleFirstReady } });
          expect(view.queryByTestId('preview-continuity-0')).toBeNull();
          expect(onVisibleImageChange).toHaveBeenLastCalledWith(items[0]);
        }

        await fireEvent(firstDocument, 'renderProcessGone', { nativeEvent: { didCrash: true } });

        expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
        expect(view.queryByText('图片加载失败')).toBeNull();
        const restoredPoster = view.getByTestId('preview-continuity-0');
        expect(StyleSheet.flatten(restoredPoster.props.style).opacity).not.toBe(0);
        expect(onVisibleImageChange).toHaveBeenLastCalledWith(items[0]);

        await view.rerender(modal(1));
        await view.rerender(modal(0));
        const secondDocument = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
        expect(secondDocument.props.mockWebViewToken).not.toBe(firstToken);

        await act(() => staleFirstExit({ nativeEvent: { didCrash: true } }));
        await fireEvent(secondDocument, 'message', { nativeEvent: { data: staleFirstReady } });
        expect(view.getByTestId('compatible-svg-document-view').props.mockWebViewToken).toBe(
          secondDocument.props.mockWebViewToken
        );
        expect(StyleSheet.flatten(view.getByTestId('compatible-svg-document-container').props.style).opacity).toBe(0);

        await fireEvent(secondDocument, 'message', { nativeEvent: { data: svgReadyMessage(secondDocument) } });
        expect(StyleSheet.flatten(view.getByTestId('compatible-svg-document-container').props.style).opacity).not.toBe(
          0
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    }
  );

  it('keeps an existing SVG poster mounted until it displays after the renderer exits', async () => {
    const svgUrl = 'https://example.com/post-ready-pending-poster-exit.svg';
    const item = previewItem(svgUrl);
    const onVisibleImageChange =
      jest.fn<NonNullable<React.ComponentProps<typeof ImagePreviewModal>['onVisibleImageChange']>>();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([item])}
          {...callbacks()}
          onVisibleImageChange={onVisibleImageChange}
        />
      );
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      const document = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      const pendingPoster = view.getByTestId('preview-continuity-0');
      const pendingPosterKey = pendingPoster.props.recyclingKey;
      await fireEvent(document, 'message', { nativeEvent: { data: svgReadyMessage(document) } });
      await fireEvent(document, 'renderProcessGone', { nativeEvent: { didCrash: true } });

      expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
      const restoredPoster = view.getByTestId('preview-continuity-0');
      expect(restoredPoster.props.recyclingKey).toBe(pendingPosterKey);
      expect(restoredPoster.props.source.uri).toBe('file:///cache/complex-svg-poster.png');
      expect(view.getByText('图片加载中...')).toBeTruthy();
      expect(view.queryByText('图片加载失败')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);

      await fireEvent(restoredPoster, 'display');

      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(view.queryByText('图片加载失败')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(item);
      expect(mockRenderSvgPoster).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps a ready SVG visible if its hidden poster cannot be recovered', async () => {
    const svgUrl = 'https://example.com/ready-svg-with-unavailable-poster.svg';
    const item = previewItem(svgUrl);
    const onVisibleImageChange =
      jest.fn<NonNullable<React.ComponentProps<typeof ImagePreviewModal>['onVisibleImageChange']>>();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([item])}
          {...callbacks()}
          onVisibleImageChange={onVisibleImageChange}
        />
      );
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      const document = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      const poster = view.getByTestId('preview-continuity-0');
      await fireEvent(document, 'message', { nativeEvent: { data: svgReadyMessage(document) } });

      mockRenderSvgPoster.mockRejectedValueOnce(new Error('poster refresh failed'));
      await fireEvent(poster, 'error');
      await waitFor(() => expect(mockRenderSvgPoster).toHaveBeenCalledTimes(2));

      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(item);

      await fireEvent(document, 'renderProcessGone', { nativeEvent: { didCrash: true } });

      expect(view.getByText('图片加载失败')).toBeTruthy();
      expect(view.getByLabelText('重试加载图片')).toBeTruthy();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(null);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('settles a poster timeout or refresh failure after SVG renderer exit and remounts on retry', async () => {
    jest.useFakeTimers();
    const svgUrl = 'https://example.com/post-ready-unavailable-poster-exit.svg';
    const onVisibleImageChange =
      jest.fn<NonNullable<React.ComponentProps<typeof ImagePreviewModal>['onVisibleImageChange']>>();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="460"><animate attributeName="opacity" /></svg>',
          { headers: { 'content-type': 'image/svg+xml' } }
        )
      );
    try {
      const view = await render(
        <ImagePreviewModal
          preview={previewProps([previewItem(svgUrl)])}
          {...callbacks()}
          onVisibleImageChange={onVisibleImageChange}
        />
      );
      await fireEvent(view.getByTestId('preview-image-0'), 'error');
      const firstDocument = await waitFor(() => view.getByTestId('compatible-svg-document-view'));
      const firstToken = firstDocument.props.mockWebViewToken;
      const staleFirstExit = firstDocument.props.onRenderProcessGone as (event: {
        nativeEvent: { didCrash: boolean };
      }) => void;
      const staleFirstReady = svgReadyMessage(firstDocument);

      await fireEvent(firstDocument, 'message', { nativeEvent: { data: staleFirstReady } });
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(expect.objectContaining({ originalUri: svgUrl }));

      await fireEvent(firstDocument, 'renderProcessGone', { nativeEvent: { didCrash: true } });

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

      await act(() => staleFirstExit({ nativeEvent: { didCrash: true } }));
      await fireEvent(secondDocument, 'message', { nativeEvent: { data: staleFirstReady } });
      expect(view.getByText('图片加载中...')).toBeTruthy();
      expect(view.queryByText('图片加载失败')).toBeNull();

      await fireEvent(secondDocument, 'message', { nativeEvent: { data: svgReadyMessage(secondDocument) } });
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(onVisibleImageChange).toHaveBeenLastCalledWith(expect.objectContaining({ originalUri: svgUrl }));

      await fireEvent(secondDocument, 'renderProcessGone', { nativeEvent: { didCrash: true } });
      expect(view.queryByTestId('compatible-svg-document-view')).toBeNull();
      mockRenderSvgPoster.mockRejectedValueOnce(new Error('poster refresh failed'));
      await fireEvent(view.getByTestId('preview-continuity-0'), 'error');
      await waitFor(() => expect(view.getByText('图片加载失败')).toBeTruthy());

      await fireEvent.press(view.getByLabelText('重试加载图片'));
      const thirdDocument = view.getByTestId('compatible-svg-document-view');
      expect(thirdDocument.props.mockWebViewToken).not.toBe(secondToken);
      await fireEvent(thirdDocument, 'message', { nativeEvent: { data: svgReadyMessage(thirdDocument) } });
      expect(view.queryByText('图片加载中...')).toBeNull();
      expect(view.queryByText('图片加载失败')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('reenables a one-finger swipe and pull after a double-tap is interrupted by a same-index group reset', async () => {
    const actions = callbacks();
    const gallery = (name: string) => [
      previewItem(`https://example.com/${name}0.png`),
      previewItem(`https://example.com/${name}1.png`)
    ];
    const view = await render(<ImagePreviewModal preview={previewProps(gallery('first'))} {...actions} />);
    await fireEvent(view.getByTestId('preview-zoom-0'), 'doubleTapStart', {});
    expect((await swipePreviewNext(view))?.active).toBe(false);
    await view.rerender(<ImagePreviewModal preview={previewProps(gallery('second'))} {...actions} />);
    expect((await swipePreviewNext(view))?.active).toBe(true);
    expect(actions.onSelect).toHaveBeenCalledWith(1);
    await performPreviewGesture(view, { translationY: 300, velocityY: 1_200 });
    expect(actions.onClose).toHaveBeenCalled();
  });

  it('updates maxScale, bitmap decode targets, and clamps zoom when only window scale changes', async () => {
    const previousWindow = Dimensions.get('window');
    const previousScreen = Dimensions.get('screen');
    const pixelRatioSpy = jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
    try {
      await act(() => {
        Dimensions.set({
          screen: { fontScale: 1, height: 800, scale: 2, width: 400 },
          window: { fontScale: 1, height: 800, scale: 2, width: 400 }
        });
      });
      const items = [
        previewItem('https://example.com/density-4k-0.png', 'https://example.com/density-thumb-0.png'),
        previewItem('https://example.com/density-4k-1.png', 'https://example.com/density-thumb-1.png')
      ];
      const view = await render(<ImagePreviewModal preview={previewProps(items, 0)} {...callbacks()} />);

      await fireEvent(view.getByTestId('preview-image-0'), 'load', {
        source: { height: 8_000, mediaType: 'image/png', width: 4_000 }
      });
      await fireEvent(view.getByTestId('preview-image-0'), 'display');
      await waitFor(() => expect(view.getByTestId('preview-region-0')).toBeTruthy());

      expect(view.getByTestId('preview-zoom-0').props.maxScale).toBeCloseTo(5, 5);
      expect(view.getByTestId('preview-image-0').props.source).toEqual(
        expect.objectContaining({ height: 1_600, scale: 1, width: 800 })
      );
      expect(view.getByTestId('preview-display-underlay-1').props.source).toEqual(
        expect.objectContaining({ height: 1_600, scale: 1, width: 800 })
      );

      mockZoomScale = 4.5;
      mockZoomTranslateX = 12;
      mockZoomTranslateY = -18;
      await fireEvent(view.getByTestId('preview-zoom-0'), 'pinchStart', {});
      await fireEvent(view.getByTestId('preview-zoom-0'), 'update', { scale: 4.5 });
      await fireEvent(view.getByTestId('preview-zoom-0'), 'gestureEnd');
      expect(view.getByTestId('preview-region-0').props.scale).toBeCloseTo(4.5, 5);
      mockZoomSetTransformState.mockClear();

      await act(() => {
        Dimensions.set({
          screen: { fontScale: 1, height: 800, scale: 3, width: 400 },
          window: { fontScale: 1, height: 800, scale: 3, width: 400 }
        });
      });

      expect(view.getByTestId('preview-zoom-0').props.maxScale).toBeCloseTo(10 / 3, 5);
      expect(mockZoomSetTransformState).toHaveBeenCalledTimes(1);
      expect(mockZoomSetTransformState.mock.calls[0]?.[0]).toBe('0');
      expect(mockZoomSetTransformState.mock.calls[0]?.[1].scale).toBeCloseTo(10 / 3, 5);
      expect(mockZoomSetTransformState.mock.calls[0]?.[1].translateX).toBe(12);
      expect(mockZoomSetTransformState.mock.calls[0]?.[1].translateY).toBe(-18);
      expect(mockZoomSetTransformState.mock.calls[0]?.[2]).toBe(false);
      expect(mockZoomScale).toBeCloseTo(10 / 3, 5);
      expect(view.getByTestId('preview-region-0').props.scale).toBeCloseTo(10 / 3, 5);
      expect(view.getByTestId('preview-image-0').props.source).toEqual(
        expect.objectContaining({ height: 2_048, scale: 1, width: 1_024 })
      );
      expect(view.getByTestId('preview-display-underlay-1').props.source).toEqual(
        expect.objectContaining({ height: 2_048, scale: 1, width: 1_024 })
      );

      mockZoomScale = 2.5;
      mockZoomSetTransformState.mockClear();
      await act(() => {
        Dimensions.set({
          screen: { fontScale: 1, height: 800, scale: 2, width: 400 },
          window: { fontScale: 1, height: 800, scale: 2, width: 400 }
        });
      });
      await act(() => {
        Dimensions.set({
          screen: { fontScale: 1, height: 800, scale: 3, width: 400 },
          window: { fontScale: 1, height: 800, scale: 3, width: 400 }
        });
      });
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
