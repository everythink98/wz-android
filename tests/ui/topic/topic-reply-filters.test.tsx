import { inactiveReadingDependencies } from '../../helpers/reading';
import { queryPlan } from '../../helpers/readPlans';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { nativeHostMocks } from '../nativeHostMocks';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { inactiveTopicActions } from '../topicInteractionFixture';
import { composerHostMessages } from '../composerHostMessages';
import * as keyboardHandoff from '@/ui/hooks/useKeyboardHandoff';
import { createStardustPayments } from '@/features/topic/actions/stardustPayments';
import {
  confirmedSessionSnapshot,
  createLoggedInSession,
  projectTestAccountSessions,
  testAccountUser,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { reportSettledViewability } from '../flashListMock';
import { pressLabels, act, fireEvent, render, waitFor, within } from '../render';
import { parseYaohuoTopicHtml, yaohuoOpeningPageHtml } from '../../helpers/yaohuoHtml';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { finishReplyLongPress } from './replyCopyGesture';
import { nonEmptyRichSnapshot } from './replySnapshot';
import React, { useRef, useState } from 'react';
import {
  PixelRatio,
  Dimensions,
  Keyboard,
  DeviceEventEmitter,
  StyleSheet,
  ToastAndroid,
  type ViewInstance
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import type {
  Reply,
  SourceErrorInfo,
  Topic,
  TopicDetail,
  TopicPoll,
  ReplyLocationTarget,
  TopicLocationTarget
} from '@/domain/forum/models';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import { useTopicSessionController, type TopicSessionController } from '@/features/topic/useTopicSessionController';
import * as forumText from '@/domain/forum/text';
import * as forumHtml from '@/domain/forum/html';
import type { ForumContentVideo } from '@/ui/content/ForumContentVideo';
import type { DetailActionButton } from '@/features/topic/components/TopicActionBar';
import type { ReplyComposerSheet } from '@/features/topic/components/ReplyComposerSheet';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import {
  discoursePollPlaceholder,
  prepareRepliesContent,
  prepareReplyContent,
  prepareTopicContent
} from '@/domain/forum/topicContentSplit';
import { sanitizeLinuxDoContentHtml } from '@/sources/linuxdo/parser';
import { buildHtmlRenderingStyles } from '@/ui/content/forumHtmlStyles';
import { TOPIC_DETAIL_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { TopicScreen } from '@/features/topic/TopicScreen';
import { emojiRequestKey } from '@/platform/query/emojiCatalog';
import { readEmojiCatalogOnce } from '@/forum/emojiCatalog';
import { NavigationBackdropProvider } from '@/ui/navigation/NavigationGlass';
import { resolveReaderStyleSettings, createTheme, readerRadii } from '@/ui/theme/tokens';
import { decideTopicAction, type TopicActionDecisionFor } from '@/features/topic/actions/topicActionDecision';
import type { TopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { useTopicLocationRequest } from '@/features/topic/useTopicLocationRequest';
import { replyKey } from '@/domain/forum/feed';
import { replyCursor } from '@/features/topic/model/replyPagination';
import {
  topicListItemKey,
  topicListItemType,
  topicListReadingFloor,
  type TopicListItem
} from '@/features/topic/model/topicListModel';
import { createDiscourseReadingRuntime } from '../../../src/sources/discourseReadingRuntime';
import { QueryClient } from '@tanstack/react-query';
import {
  quotedPostReferenceKey,
  replyQuotedPostInstanceKey,
  topicQuotedPostInstanceKey,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';
import type { DiscourseSource } from '@/domain/forum/sourceCatalog';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { createReadGateway } from '@/sources/readGateway';
import { ReadingProbe } from './ReadingProbe';
import type { FlashListProps, FlashListRef } from '@shopify/flash-list';
import { RequestCanceledError } from '@/platform/network/request';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { renderHook } from '@testing-library/react-native';
import { ViewHolder, type ViewHolderProps } from '@shopify/flash-list/dist/recyclerview/ViewHolder';
import { layoutRows, measuredList, mountScroller } from '../shared/nativeScrollAnchor';
import { prepareReplyRecycler } from './replyRecycler';
import { createTestTopic, createTestReply } from '../../helpers/topicFixtures';
import { layoutEvent, webViewMessage } from '../../helpers/nativeEvents';
import { expectCalledOnce, expectLabels, expectNoCalls, expectNoLabels, expectNoTexts, expectTexts } from '../checks';

const mockStartSweep = jest.fn((value: unknown) => value);
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated'),
  withRepeat: (value: unknown) => mockStartSweep(value),
  withTiming: (value: unknown) => value
}));

const getEmptyDiscourseEmojiUrls = async () => ({});
const mockReplyComposerSheet = jest.fn<(_props: React.ComponentProps<typeof ReplyComposerSheet>) => null>(() => null);
const mockScrollToIndex = jest.fn();
const mockScrollToOffset = jest.fn();
const mockGetLayout = jest.fn<FlashListRef<TopicListItem>['getLayout']>();
const mockComputeVisibleIndices = jest.fn<FlashListRef<TopicListItem>['computeVisibleIndices']>();
const mockGetFirstItemOffset = jest.fn<() => number>();
const mockRecomputeViewableItems = jest.fn<() => void>();
const mockMeasureTopicViewport = jest.fn<ViewInstance['measureInWindow']>();
const mockNativeTopicViewport = { measureInWindow: mockMeasureTopicViewport };
const mockTopicScrollView = { getNativeScrollRef: () => mockNativeTopicViewport };
const mockAvatarLifecycle = jest.fn<(event: 'mount' | 'unmount', uri: string | undefined) => void>();
const mockAvatarRender = jest.fn<(uri: string | undefined) => void>();
type MockActualReplyItemProps = React.ComponentProps<
  typeof import('@/features/topic/components/ReplyItem').MemoizedReplyItem
>;
type MockHolderRefs = ViewHolderProps<TopicListItem>['refHolder'];
const mockViewportAdmissions = new Map<string, boolean>();

let lastFlashListItemTypes: string[] = [];
let lastFlashListItemKeys: string[] = [];
let lastFlashListProps: Record<string, any> = {};
let mockFlashListLayoutReady = true;
let mockRecycledReplySlot = false;
let mockRealViewportCells = false;
let mockRealRichText = false;
beforeEach(() => {
  // Topic rendering starts with an available emoji catalog. Catalog lifecycle cases configure their own cache.
  appQueryClient.setQueryData(forumQueryKeys.emojiUrls('linuxdo'), {});
  mockScrollToIndex.mockReset();
  mockScrollToOffset.mockReset();
  mockGetLayout.mockReset();
  mockComputeVisibleIndices.mockReset();
  mockGetFirstItemOffset.mockReset();
  mockRecomputeViewableItems.mockReset();
  mockFlashListLayoutReady = true;
  lastFlashListProps = {};
  lastFlashListItemKeys = [];
  lastFlashListItemTypes = [];
  mockBodyMediaViewportRowKeys = [];
  mockOriginalImageUpgradeStates = [];
  jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => callback(220, 200, 80, 36));
  mockRecycledReplySlot = false;
  mockRealViewportCells = false;
  mockRealRichText = false;
  mockViewportAdmissions.clear();
  mockAvatarLifecycle.mockClear();
});

afterEach(() => {
  jest.mocked(nativeHostMocks.view.measureInWindow).mockRestore();
});
const replyListDragEvent = {
  nativeEvent: {
    contentOffset: { x: 0, y: 0 },
    contentSize: { width: 320, height: 10000 },
    layoutMeasurement: { width: 320, height: 800 }
  }
};

function mockReplyListScrollEvent(y: number, correction = 0, cycleId?: number, contentHeight = 10000) {
  return {
    nativeEvent: {
      ...replyListDragEvent.nativeEvent,
      contentSize: { width: 320, height: contentHeight },
      contentOffset: { x: 0, y },
      contentOffsetCorrection: { x: 0, y: correction },
      scrollCorrectionCycle: cycleId
    }
  };
}

function scrollWithViewport(y: number, height: number, width = 320, contentHeight = 10000) {
  const { nativeEvent } = mockReplyListScrollEvent(y, 0, undefined, contentHeight);
  lastFlashListProps.onScroll({ nativeEvent: { ...nativeEvent, layoutMeasurement: { width, height } } });
}

// Some native acknowledgements carry no correction or gesture cycle.
function uncorrectedScroll(y: number) {
  return { nativeEvent: { ...replyListDragEvent.nativeEvent, contentOffset: { x: 0, y } } };
}

function reportVisibleIndices(rows: readonly TopicListItem[], ...indices: number[]) {
  reportSettledViewability(lastFlashListProps, {
    viewableItems: indices.map((index) => ({ item: rows[index], index, isViewable: true }))
  });
}

function expectJumpToFloor(floor: number) {
  const index = lastReplyListIndex(floor);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(mockScrollToIndex).toHaveBeenLastCalledWith(
    expect.objectContaining({ animated: true, index, viewPosition: 0 })
  );
}

function floorLabel(view: Awaited<ReturnType<typeof renderTopic>>) {
  return view.getByLabelText('跳到楼层', { includeHiddenElements: true }).props.accessibilityValue?.text;
}
const beginReplyDrag = (...args: Parameters<typeof mockReplyListScrollEvent>) =>
  act(() => lastFlashListProps.onScrollBeginDrag(mockReplyListScrollEvent(...args)));
const scrollReplies = (...args: Parameters<typeof mockReplyListScrollEvent>) =>
  act(() => lastFlashListProps.onScroll(mockReplyListScrollEvent(...args)));
function dragReplies(start: number, ...offsets: number[]) {
  lastFlashListProps.onScrollBeginDrag(mockReplyListScrollEvent(start));
  for (const y of offsets) lastFlashListProps.onScroll(mockReplyListScrollEvent(y));
}
function endReplyDrag(y: number, velocity: number) {
  lastFlashListProps.onScrollEndDrag({
    nativeEvent: { ...mockReplyListScrollEvent(y).nativeEvent, velocity: { x: 0, y: velocity } }
  });
}
function windowStartY(height: number, top = 0) {
  mockGetLayout.mockImplementation((index) => ({ x: 0, y: top + index * height, width: 320, height }));
  return top + lastFlashListItemTypes.indexOf('replyWindowStart') * height;
}
function loadReplyViewport(height: number) {
  return act(() => {
    lastFlashListProps.onLayout(layoutEvent(320, height));
    lastFlashListProps.onLoad({ elapsedTimeInMs: 0 });
  });
}

function replyLayouts(heightFor: (index: number) => number, reportMeasurement = true) {
  return () => {
    let y = 0;
    return lastFlashListItemKeys.map((_, index) => {
      const height = heightFor(index);
      const layout = { x: 0, y, width: 320, height, ...(reportMeasurement ? { isHeightMeasured: height > 0 } : {}) };
      y += height;
      return layout;
    });
  };
}

// Read the current list on every callback. Navigating or resizing can replace it between native frames.
function replyScrollManager(layouts: ReturnType<typeof replyLayouts>, readOffset: () => number, firstItemOffset = 0) {
  return {
    get props() {
      return { data: currentRows(), horizontal: false };
    },
    firstItemOffset,
    getDataLength: () => currentRows().length,
    getDataKey: (index: number) => lastFlashListItemKeys[index],
    getIsFirstLayoutComplete: () => true,
    shouldMaintainVisibleContentPosition: () => true,
    hasStableDataKeys: () => true,
    getLayout: (index: number) => layouts()[index],
    getWindowSize: () => ({ width: 320, height: 800 }),
    getAbsoluteLastScrollOffset: readOffset,
    getLastScrollOffset: () => readOffset() - firstItemOffset,
    getMaxScrollOffset: () => {
      const last = layouts().at(-1)!;
      return firstItemOffset + last.y + last.height - 800;
    },
    setOffsetProjectionEnabled: noop,
    setScrollDirection: noop
  };
}

function reportVisibleItems(items: readonly unknown[]) {
  reportSettledViewability(lastFlashListProps, { viewableItems: items.map((item) => ({ isViewable: true, item })) });
}
let mockBodyMediaViewportRowKeys: readonly string[] = [];
let mockOriginalImageUpgradeStates: { enabled: boolean; html: string }[] = [];

function currentRows(): TopicListItem[] {
  return lastFlashListProps.data;
}

function replyHeader(
  rows: TopicListItem[],
  type: 'replyContent' | 'replySignatureContent' = 'replyContent',
  title?: string
) {
  const row = rows.find(
    (item) =>
      item.type === type &&
      item.content.type === 'disclosureHeader' &&
      (title === undefined || item.content.titleLabel === title)
  );
  if (!row) throw new Error(`Missing ${type} disclosure ${title ?? 'header'}`);
  return row;
}

function replyImage(
  rows: TopicListItem[],
  type: 'replyContent' | 'replySignatureContent' | 'replyQuoteContent' = 'replyContent'
) {
  const row = rows.find((item) => item.type === type && item.content.networkMediaCount === 1);
  if (!row) throw new Error(`Missing ${type} image row`);
  return row;
}

function showRows(items: readonly TopicListItem[], ...rows: TopicListItem[]) {
  return act(() =>
    reportSettledViewability(lastFlashListProps, {
      viewableItems: rows.map((item) => ({ index: items.indexOf(item), isViewable: true, item }))
    })
  );
}
function lastReplyListIndex(floor: number) {
  return ((lastFlashListProps.data || []) as { reply?: Reply }[]).findIndex((item) => item.reply?.floor === floor);
}

function mockViewHolder(
  props: Record<string, any>,
  refHolder: MockHolderRefs,
  index: number,
  item: TopicListItem,
  key?: string
) {
  return (
    <ViewHolder
      key={key}
      extraData={props.extraData}
      hidden={false}
      index={index}
      item={item}
      layout={{ x: 0, y: index * 120, height: 120, width: 320 }}
      refHolder={refHolder}
      renderItem={props.renderItem}
      target="Cell"
      trailingItem={undefined}
    />
  );
}

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return require('../flashListMock').createFlashListMock({
    onRender: (props: Record<string, any>) => {
      const data: TopicListItem[] = props.data ?? [];
      const { keyExtractor, renderItem } = props;
      const oracleRefs = ReactModule.useRef<MockHolderRefs>(new Map());
      lastFlashListItemTypes = data.map((row) => row.type);
      lastFlashListItemKeys = data.map((item, index) => keyExtractor?.(item, index) ?? String(index));
      const didLoad = ReactModule.useRef(false);
      const layoutReady = mockFlashListLayoutReady;
      lastFlashListProps = {
        ...props,
        data,
        onLoad: (event: unknown) => {
          didLoad.current = true;
          if (typeof props.onLoad === 'function') props.onLoad(event);
        }
      };
      ReactModule.useEffect(() => {
        if (!didLoad.current && data.length > 0 && layoutReady) {
          didLoad.current = true;
          if (typeof props.onLayout === 'function')
            props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 800 } } });
          if (typeof props.onLoad === 'function') props.onLoad({ elapsedTimeInMs: 0 });
        }
      }, [data.length, props.onLoad, layoutReady]);
      const cells = layoutReady || didLoad.current ? data.map((item, index) => ({ item, index })) : [];
      const replies =
        mockRealViewportCells || mockRecycledReplySlot ? cells.filter(({ item }) => item.type === 'reply') : cells;
      return {
        cells: mockRecycledReplySlot ? replies.slice(0, 1) : replies,
        containerProps: {
          accessibilityLabel: props.accessibilityLabel,
          testID: props.testID,
          style: props.style,
          importantForAccessibility: props.importantForAccessibility,
          accessibilityElementsHidden: props.accessibilityElementsHidden,
          onTouchStart: props.onTouchStart
        },
        handle: {
          scrollToIndex: (options: { index: number; viewOffset?: number }) => {
            const result = mockScrollToIndex(options);
            if (!mockScrollToIndex.getMockImplementation()) {
              const { index, viewOffset = 0 } = options;
              const y = (mockGetLayout(index)?.y ?? index * 900) + (mockGetFirstItemOffset() || 0) + viewOffset;
              props.onScroll?.(mockReplyListScrollEvent(y));
            }
            return result;
          },
          scrollToOffset: (options: { offset: number }) => {
            const result = mockScrollToOffset(options);
            if (!mockScrollToOffset.getMockImplementation()) props.onScroll?.(mockReplyListScrollEvent(options.offset));
            return result;
          },
          getLayout: (index: number) =>
            mockGetLayout(index) ?? { x: 0, y: index * 900, width: 320, height: 900, isHeightMeasured: true },
          getFirstItemOffset: () => mockGetFirstItemOffset(),
          computeVisibleIndices: mockComputeVisibleIndices,
          recomputeViewableItems: mockRecomputeViewableItems,
          getNativeScrollRef: () => mockTopicScrollView
        },
        renderCell: ({ index, item, slot }: { index: number; item: TopicListItem; slot: number }) =>
          mockRealViewportCells
            ? mockViewHolder(props, oracleRefs.current, index, item, `viewport-slot-${slot}`)
            : ReactModule.createElement(
                NativeView,
                {
                  key: mockRecycledReplySlot ? 'physical-reply-slot' : (keyExtractor?.(item, index) ?? index),
                  testID: `topic-cell-${index}`
                },
                renderItem?.({ item, index }),
                props.ItemSeparatorComponent && data[index + 1]
                  ? ReactModule.createElement(props.ItemSeparatorComponent, {
                      leadingItem: item,
                      trailingItem: data[index + 1]
                    })
                  : null
              )
      };
    }
  });
});

jest.mock('@/features/topic/selection/TopicSelectionSurface', () => {
  const ReactModule = require('react') as typeof React;
  const RowContext = ReactModule.createContext(false);
  const DocumentContext = ReactModule.createContext<readonly { rowKey: string }[]>([]);
  return {
    TopicSelectionSurface: ({ children, items }: { children?: React.ReactNode; items: { rowKey: string }[] }) =>
      ReactModule.createElement(DocumentContext.Provider, { value: items }, children),
    TopicSelectionRowProvider: ({ active, children }: { active: boolean; children?: React.ReactNode }) =>
      ReactModule.createElement(RowContext.Provider, { value: active }, children),
    useTopicSelectionCancel: () => null,
    useTopicSelectionHorizontalTarget: () => undefined,
    useTopicSelectionRowActive: () => ReactModule.useContext(RowContext),
    useTopicSelectionRowRef: (key?: string) => ({
      active: ReactModule.useContext(DocumentContext).some((item) => item.rowKey === key),
      nativeID: undefined,
      ref: { current: null }
    })
  };
});

jest.mock('@/features/topic/media/TopicBodyMediaCoordinator', () => {
  const ReactModule = require('react') as typeof React;
  const actual = jest.requireActual<typeof import('@/features/topic/media/TopicBodyMediaCoordinator')>(
    '@/features/topic/media/TopicBodyMediaCoordinator'
  );
  return {
    ...actual,
    TopicBodyMediaCoordinatorProvider: (
      props: React.ComponentProps<typeof actual.TopicBodyMediaCoordinatorProvider>
    ) => {
      mockBodyMediaViewportRowKeys = props.viewportRowKeys;
      return ReactModule.createElement(actual.TopicBodyMediaCoordinatorProvider, props);
    }
  };
});

jest.mock('expo-image', () => ({ Image: require('react-native').View }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(() => Promise.resolve()) }));

jest.mock('react-native-render-html', () =>
  require('../renderHtmlMock').createRenderHtmlMock({
    contentWidth: 720,
    includeSourceRenderer: true
  })
);

jest.mock('@/ui/avatar/Avatar', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const { useTopicSelectionRowActive } =
    require('@/features/topic/selection/TopicSelectionSurface') as typeof import('@/features/topic/selection/TopicSelectionSurface');
  function UpgradeProbe({ uri, children }: { uri?: string; children: React.ReactNode }) {
    const enabled = (
      require('@/platform/media/originalImageLoading') as typeof import('@/platform/media/originalImageLoading')
    ).useOriginalImageUpgradeEnabled();
    ReactModule.useLayoutEffect(() => {
      if (uri) mockViewportAdmissions.set(uri, enabled);
    }, [enabled, uri]);
    return ReactModule.createElement(ReactModule.Fragment, null, children);
  }
  return {
    Avatar: ({ contentSource, uri }: { contentSource?: string; uri?: string }) => {
      if (mockRealViewportCells) mockAvatarRender(uri);
      const selectionActive = useTopicSelectionRowActive();
      ReactModule.useEffect(() => {
        mockAvatarLifecycle('mount', uri);
        return () => mockAvatarLifecycle('unmount', uri);
      }, [uri]);
      const avatar = ReactModule.createElement(NativeView, {
        accessibilityHint: uri,
        accessibilityLabel: `avatar source ${contentSource || 'missing'}`,
        accessibilityState: { selected: selectionActive }
      });
      return mockRealViewportCells ? ReactModule.createElement(UpgradeProbe, { uri, children: avatar }) : avatar;
    }
  };
});
jest.mock('@/ui/content/ForumContentVideo', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable: NativePressable } = require('react-native') as typeof import('react-native');
  return {
    ForumContentVideo: ({ admission, boundarySpacing, src }: React.ComponentProps<typeof ForumContentVideo>) =>
      ReactModule.createElement(NativePressable, {
        accessibilityLabel: `mock forum video ${src}`,
        onPress: () => admission?.settle('displayed'),
        style: boundarySpacing,
        testID: admission?.admitted === false ? 'topic-managed-video-waiting' : 'topic-managed-video-admitted'
      })
  };
});
jest.mock('@/features/topic/components/TopicActionBar', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable: NativePressable, Text: NativeText } = require('react-native') as typeof import('react-native');
  return {
    DetailActionButton: ({
      accessibilityLabel,
      active,
      pending,
      disabled,
      label,
      onPress,
      tone
    }: React.ComponentProps<typeof DetailActionButton>) =>
      ReactModule.createElement(
        NativePressable,
        {
          accessibilityLabel,
          accessibilityRole: 'button',
          accessibilityState: { busy: pending, disabled: Boolean(disabled), selected: Boolean(active) },
          disabled,
          onPress,
          testID: `detail-action-${tone || 'primary'}`
        },
        ReactModule.createElement(NativeText, null, label)
      )
  };
});
jest.mock('@/features/topic/components/TopicContentBlock', () => {
  const ReactModule = require('react') as typeof React;
  const { Text: NativeText, View: NativeView } = require('react-native') as typeof import('react-native');
  const actual = jest.requireActual<typeof import('@/features/topic/components/TopicContentBlock')>(
    '@/features/topic/components/TopicContentBlock'
  );
  return {
    MemoizedTopicContentBlock: (props: React.ComponentProps<typeof actual.TopicContentBlock>) => {
      const { row, query = '' } = props;
      const originalImageUpgradeEnabled = (
        require('@/platform/media/originalImageLoading') as typeof import('@/platform/media/originalImageLoading')
      ).useOriginalImageUpgradeEnabled();
      if (
        (row.type === 'richText' && mockRealRichText) ||
        row.type === 'codeBlock' ||
        row.type === 'disclosureHeader' ||
        row.type === 'terminalReportHeader' ||
        row.ancestorFrames.some((frame) => frame.kind === 'terminalTab')
      ) {
        return ReactModule.createElement(actual.TopicContentBlock, props);
      }
      const continuation = row.ancestorFrames[0]?.part || row.part;
      const { highlightHtml } = jest.requireActual<typeof import('@/ui/text/highlight')>('@/ui/text/highlight');
      const resolvedHtml = 'html' in row ? highlightHtml(row.html, query) : '';
      mockOriginalImageUpgradeStates.push({ enabled: originalImageUpgradeEnabled, html: resolvedHtml });
      return ReactModule.createElement(
        NativeView,
        {
          accessibilityLabel: `content-continuation-${continuation}`,
          testID: `topic-html-block-${originalImageUpgradeEnabled ? 'ready' : 'deferred'}`
        },
        ReactModule.createElement(NativeText, null, resolvedHtml)
      );
    }
  };
});
jest.mock('@/features/topic/components/ReplyComposerSheet', () => ({
  ReplyComposerSheet: (props: React.ComponentProps<typeof ReplyComposerSheet>) => mockReplyComposerSheet(props)
}));
jest.mock('@/features/topic/components/ReplyItem', () => {
  const ReactModule = require('react') as typeof React;
  const {
    Pressable: NativePressable,
    Text: NativeText,
    View: NativeView
  } = require('react-native') as typeof import('react-native');
  const actual = jest.requireActual<typeof import('@/features/topic/components/ReplyItem')>(
    '@/features/topic/components/ReplyItem'
  );
  return {
    DiscourseReactionPill: ({ stat }: React.ComponentProps<typeof actual.DiscourseReactionPill>) =>
      ReactModule.createElement(
        NativeText,
        { testID: `reaction-${stat.id}` },
        `${stat.label} ${stat.value}${stat.imageUrl ? ` ${stat.imageUrl}` : ''}`
      ),
    MemoizedReplyItem: (props: MockActualReplyItemProps) => {
      const { isTerminal, row } = props;
      const { reply } = row;
      if (mockRealViewportCells) {
        return ReactModule.createElement(actual.MemoizedReplyItem, props);
      }
      if (
        (row.type === 'reply' && row.bodyContent?.type === 'codeBlock') ||
        row.type === 'replyContent' ||
        row.type === 'replySignatureContent' ||
        row.type === 'replyQuoteContent'
      ) {
        return ReactModule.createElement(actual.ReplyItem, props);
      }
      if (row.type === 'replyEnd') {
        return isTerminal ? ReactModule.createElement(NativeView, { testID: 'terminal-reply' }) : null;
      }
      if (row.type === 'replyQuoteSummary') return null;
      return ReactModule.createElement(
        NativeView,
        isTerminal ? { testID: 'terminal-reply' } : undefined,
        ReactModule.createElement(
          NativeText,
          { testID: `reply-floor-${reply.floor}` },
          `reply-${reply.floor}-${reply.author}`
        ),
        reply.replyTarget?.floor
          ? ReactModule.createElement(
              NativePressable,
              {
                accessibilityLabel: `定位回复目标，第 ${reply.replyTarget.floor} 楼`,
                accessibilityRole: 'link',
                onPress: () => props.actions.onLocateReply({ floor: reply.replyTarget!.floor })
              },
              ReactModule.createElement(NativeText, null, `#${reply.replyTarget.floor}`)
            )
          : null
      );
    },
    NodeSeekStatPill: actual.NodeSeekStatPill,
    nodeSeekTopicReactionStats: actual.nodeSeekTopicReactionStats
  };
});

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const htmlStyles = buildHtmlRenderingStyles({ settings: readerData.settings, theme });
const noop = () => undefined;
const sourceReplies: Reply[] = [
  createTestReply(1, 'alice', '<p>first answer</p>', { createdAt: '2026-07-14T00:01:00.000Z' }),
  createTestReply(2, 'bob', '<p>second needle</p><img src="https://img.example.com/2.png">', {
    createdAt: '2026-07-14T00:02:00.000Z'
  }),
  createTestReply(3, 'alice', '<p>third needle</p>', { createdAt: '2026-07-14T00:03:00.000Z' })
];
const topic: TopicDetail = {
  ...createTestTopic('v2ex', 'topic-1', {
    title: '筛选测试主题',
    authorId: 'alice',
    createdAt: '2026-07-14T00:00:00.000Z',
    replyCount: sourceReplies.length
  }),
  contentHtml: '',
  replies: sourceReplies
};
const topicPoll: TopicPoll = {
  id: 'source-poll',
  title: '来源投票',
  options: [
    { id: 'yes', label: '赞成', count: 3 },
    { id: 'no', label: '反对', count: 1 }
  ]
};

function topicAt<S extends 'nodeseek' | 'linuxdo'>(
  source: S,
  id: string,
  url = source === 'nodeseek' ? `https://www.nodeseek.com/post-${id}-1` : `https://linux.do/t/topic/${id}`
) {
  return { ...topic, source, id, url };
}

function createYaohuoTopic(): TopicDetail {
  return { ...topic, source: 'yaohuo', id: '123', url: 'https://www.yaohuo.me/bbs-123.html' };
}

function topicWithReplies(source: 'nodeseek' | 'linuxdo', id: string, replies: Reply[], url?: string): TopicDetail {
  return { ...topicAt(source, id, url), contentHtml: '<p>opening body</p>', replies, replyCount: replies.length };
}

const collectionSize = 2000;
function imageCollection(urlFor: (index: number) => string) {
  return `<p>${Array.from({ length: collectionSize }, (_, index) => `<img src="${urlFor(index)}">`).join('')}</p>`;
}

function expectImageCollection(rows: TopicListItem[], type: 'topicContent' | 'topicQuoteContent' | 'replyContent') {
  const counts = rows.map((item) => {
    if (item.type === type) {
      if (item.type === 'replyContent') return item.content.networkMediaCount;
      if (item.content.type === 'content') return item.content.row.networkMediaCount;
    }
    throw new Error(`Expected a direct ${type} image row, got ${item.type}`);
  });
  expect(Math.min(...counts)).toBeGreaterThan(0);
  expect(Math.max(...counts)).toBeLessThanOrEqual(4);
  expect(counts.reduce((total, count) => total + count, 0)).toBe(collectionSize);
}

const acceptedFloor = 42;
function renderAcceptedAnswer(detail: TopicDetail, contentHtml: string, createdAt = '2026-08-09T00:00:00.000Z') {
  const answer = {
    ...createTestReply(acceptedFloor, 'accepted-author', contentHtml, { createdAt }),
    acceptedAnswer: true
  };
  return renderTopic({
    topicDetail: { ...detail, acceptedAnswerFloor: acceptedFloor, replies: [], solved: true },
    topicReplies: [],
    loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost(detail.id, acceptedFloor))]: answer }
  });
}

const linuxDoPost = (topicId: string, postNumber: number) => ({ source: 'linuxdo' as const, topicId, postNumber });
const replyQuote = linuxDoPost('342888', 1);
const quotedPostKey = quotedPostReferenceKey(replyQuote);
const quotingReply = createTestReply(2, 'reader', '', { commentId: 222, createdAt: '2026-07-31T00:00:00.000Z' });
const replyQuoteInstanceKey = replyQuotedPostInstanceKey(replyKey(quotingReply), replyQuote);
function quotedReplyScreen(
  id: string,
  {
    body,
    quote,
    signatureHtml,
    author = 'quoted-author'
  }: { body: string; quote: string; signatureHtml?: string; author?: string }
) {
  const quotedReply = createTestReply(1, author, quote, { createdAt: '2026-02-17T00:00:00.000Z' });
  const reply: Reply = {
    ...quotingReply,
    contentHtml: body,
    quotedPosts: [
      {
        author: { label: author },
        preview: 'quote preview',
        reference: replyQuote
      }
    ],
    ...(signatureHtml === undefined ? {} : { signatureHtml })
  };
  const topicDetail = topicWithReplies('linuxdo', id, [reply]);
  return { loadedQuotedReplies: { [quotedPostKey]: quotedReply }, topicDetail, topicReplies: [reply] };
}
function pendingReadingEntry(location: TopicLocationTarget | undefined, onViewportConfirmed?: () => void) {
  return {
    ready: true,
    canShowTopic: false,
    canResolveTarget: true,
    anchor: undefined,
    location,
    onViewportConfirmed: onViewportConfirmed ?? jest.fn(),
    failed: jest.fn()
  };
}

function linuxDoTopicWithHeart(): TopicDetail {
  return {
    ...topic,
    source: 'linuxdo',
    reactionSummary: [{ id: 'heart', count: 1 }],
    url: 'https://linux.do/t/topic-1'
  };
}

function writableLinuxDoTopic(): TopicDetail {
  return { ...topic, source: 'linuxdo', url: 'https://linux.do/t/1', canCreatePost: true };
}

function mockMeasuredReplyRows() {
  mockGetLayout.mockImplementation((index) => ({
    x: 0,
    y: index * 100,
    width: 320,
    height: 100,
    isHeightMeasured: true
  }));
}

type ScreenRead = React.ComponentProps<typeof TopicScreen>['read'];
function TopicScreenHarness({
  active = true,
  decisionForOverride,
  accountCheck,
  signedIn = false,
  filteredCommentQuery,
  expandedQuotes,
  getDiscourseEmojiUrls = getEmptyDiscourseEmojiUrls,
  loadedQuotedReplies = {},
  loadingQuotedFloors = {},
  authorOnlyQuotedReferences,
  loadingMoreReplies = false,
  mediaSessionIdentity,
  readingEntry,
  nodeSeekUserId = null,
  onLocateReply = async () => 'completed',
  onCancelReplyLocation = noop,
  onOpenTopic = noop,
  location,
  onLoadMoreReplies = noop,
  onLoadPreviousReplies = noop,
  onImagePreviewDescriptors = noop,
  onRefreshWholeTopic = noop,
  onRefreshReplies = noop,
  onRetryReplies = noop,
  onReplyComposerOpenChange,
  onToggleFavorite = noop,
  onYaohuoFavorite = noop,
  onVerifyOpening,
  composerRouteFocused = active,
  uploadReplyImageMarkup = async () => undefined,
  onDiscourseBookmark = noop,
  onToggleTopicBodyQuote = noop,
  showVisibleQuoteAuthors = () => true,
  preparedTopic,
  sessionOverride,
  screenKey,
  topicDetail = preparedTopic ?? topic,
  selectedTopic = topicDetail ?? topic,
  topicReplies = sourceReplies,
  topicError = null,
  topicFavorite = false,
  topicBusy = false,
  targetReply,
  targetReplyRequestId,
  yaohuoVisualBookmarked,
  ...windowState
}: Partial<
  Pick<
    ScreenRead,
    | 'loginYaohuo'
    | 'openingPage'
    | 'readingRuntime'
    | 'replyFloorMenuQuery'
    | 'replyPreviousCursor'
    | 'replyNextCursor'
    | 'newReplyFloorStart'
    | 'replyEndError'
    | 'replyStartError'
    | 'replyRowsPartial'
    | 'repliesError'
    | 'repliesLoading'
    | 'unreadReplyCount'
  >
> & {
  active?: boolean;
  decisionForOverride?: TopicActionDecisionFor;
  accountCheck?: React.ComponentProps<typeof TopicScreen>['chrome']['accountCheck'];
  signedIn?: boolean;
  filteredCommentQuery?: string;
  expandedQuotes?: Record<string, boolean>;
  getDiscourseEmojiUrls?: (options: { signal?: AbortSignal; source: DiscourseSource }) => Promise<DiscourseEmojiUrlMap>;
  loadedQuotedReplies?: Record<string, Reply>;
  loadingQuotedFloors?: ScreenRead['loadingQuotedFloors'];
  authorOnlyQuotedReferences?: ScreenRead['authorOnlyQuotedReferences'];
  loadingMoreReplies?: boolean;
  mediaSessionIdentity?: string;
  nodeSeekUserId?: number | null;
  onLoadMoreReplies?: (options?: { silent?: boolean }) => void | Promise<void>;
  onLoadPreviousReplies?: (options?: { silent?: boolean }) => void | Promise<void>;
  onImagePreviewDescriptors?: (descriptors: readonly ForumImagePreviewDescriptor[]) => void;
  onLocateReply?: (target: { commentId?: number; floor?: number; pageHint?: number }) => Promise<string>;
  onCancelReplyLocation?: () => void;
  onOpenTopic?: (topic: Topic, location?: TopicLocationTarget) => void;
  location?: TopicLocationTarget;
  onRefreshWholeTopic?: () => void;
  onRefreshReplies?: () => void;
  onRetryReplies?: (edge?: 'start' | 'end') => void;
  onReplyComposerOpenChange?: (open: boolean) => void;
  onToggleFavorite?: () => void;
  onYaohuoFavorite?: () => void;
  onVerifyOpening?: ScreenRead['verifyOpening'];
  composerRouteFocused?: boolean;
  uploadReplyImageMarkup?: TopicActionsController['uploadReplyImageMarkup'];
  onDiscourseBookmark?: () => void;
  onToggleTopicBodyQuote?: (options: ToggleTopicBodyQuoteOptions) => void;
  showVisibleQuoteAuthors?: ScreenRead['showVisibleQuoteAuthors'];
  preparedTopic?: ReturnType<typeof prepareTopicContent>;
  readingEntry?: Omit<ScreenRead['readingEntry'], 'command' | 'targetReplyKey' | 'ownsPosition'>;
  sessionOverride?: TopicSessionController;
  screenKey?: string;
  selectedTopic?: Topic;
  topicReplies?: Reply[];
  topicDetail?: TopicDetail | null;
  topicError?: SourceErrorInfo | null;
  topicFavorite?: boolean;
  topicBusy?: boolean;
  targetReply?: Extract<TopicLocationTarget, { kind: 'reply' }>['target'];
  targetReplyRequestId?: number;
  yaohuoVisualBookmarked?: boolean;
} = {}) {
  const localSession = useTopicSessionController({ topic: selectedTopic, notify: noop });
  const [stardustPayments] = useState(createStardustPayments);
  const topicScrollRef = useRef(null);
  const session = sessionOverride ?? {
    state: {
      ...localSession.state,
      debouncedCommentQuery: filteredCommentQuery ?? localSession.state.debouncedCommentQuery
    },
    commands: {
      ...localSession.commands,
      composer: {
        ...localSession.commands.composer,
        toggle: onReplyComposerOpenChange ?? localSession.commands.composer.toggle
      }
    }
  };
  const prepareContent = !preparedTopic;
  const preparedTopicDetail = React.useMemo(
    () => preparedTopic ?? (topicDetail && prepareTopicContent(topicDetail)),
    [preparedTopic, topicDetail]
  );
  const contentSource = preparedTopicDetail?.source || selectedTopic?.source || 'v2ex';
  const effectiveMediaSessionIdentity = mediaSessionIdentity || `${preparedTopicDetail?.source || 'public'}:0`;
  const preparedTopicReplies = React.useMemo(
    () => (prepareContent ? topicReplies.map((reply) => prepareReplyContent(reply, contentSource)) : topicReplies),
    [contentSource, prepareContent, topicReplies]
  );
  const preparedLoadedQuotedReplies = React.useMemo(
    () =>
      Object.fromEntries(
        Object.entries(loadedQuotedReplies).map(([key, reply]) => [
          key,
          prepareContent ? prepareReplyContent(reply, contentSource, 'quoted-reply') : reply
        ])
      ),
    [contentSource, loadedQuotedReplies, prepareContent]
  );
  const accountStates = createSiteSessionStates();
  if (contentSource !== 'v2ex' && signedIn) {
    accountStates[contentSource] = {
      ...accountStates[contentSource],
      status: 'logged-in',
      currentUser: testAccountUser(contentSource)
    };
  }
  const account =
    accountCheck?.session ??
    (contentSource === 'v2ex' ? undefined : projectTestAccountSessions(accountStates)[contentSource]);
  const decisionFor = ((request) =>
    decideTopicAction({ ...request, account, topic: topicDetail })) satisfies TopicActionDecisionFor;
  const actions = {
    ...inactiveTopicActions(stardustPayments, decisionForOverride || decisionFor),
    bookmarkOnDiscourseSite: async () => onDiscourseBookmark(),
    favoriteOnYaohuoSite: async () => onYaohuoFavorite(),
    uploadReplyImageMarkup
  } satisfies TopicActionsController;
  const destination = location || (targetReply ? { kind: 'reply' as const, target: targetReply } : undefined);
  const position = useTopicLocationRequest({
    input: {
      scope: effectiveMediaSessionIdentity,
      entry: JSON.stringify([selectedTopic.id, targetReplyRequestId, destination])
    },
    session,
    active,
    focused: active,
    ownsVisit: () => active,
    detail: preparedTopicDetail,
    replies: preparedTopicReplies,
    firstWindowReady: !windowState.repliesLoading && !windowState.repliesError,
    choose: () => ({ location: destination }),
    async load(target) {
      return (await onLocateReply(target)) === 'completed' ? 'completed' : 'failed';
    }
  });
  const unexpectedRead = (): never => {
    throw new Error('Unexpected topic controller command');
  };
  const read = {
    topicDetail: preparedTopicDetail,
    topicError,
    topicFavorite,
    topicBusy,
    topicQueryKey: forumQueryKeys.topic(queryPlan(selectedTopic.source, 'topic'), selectedTopic.id),
    wholeTopicRevision: 0,
    verifyOpening: onVerifyOpening,
    refreshTopicReplies: unexpectedRead,
    refreshWholeTopic: unexpectedRead,
    refreshFromMenu: unexpectedRead,
    openTopic: unexpectedRead,
    readingEntry: { ...position.entry, ...readingEntry },
    readingRuntime: undefined,
    unreadReplyCount: 0,
    hasNewReplies: false,
    continueReplySearch: undefined,
    newReplyFloorStart: undefined,
    replyFloorMenuQuery: undefined,
    replyPreviousCursor: undefined,
    replyNextCursor: undefined,
    replyEndError: null,
    replyStartError: null,
    replyRowsPartial: false,
    repliesError: null,
    repliesLoading: false,
    ...windowState,
    loadPreviousReplies: async (options?: { silent?: boolean }) => {
      await onLoadPreviousReplies(options);
      return 'completed';
    },
    loadMoreReplies: async (options?: { silent?: boolean }) => {
      await onLoadMoreReplies(options);
      return 'completed';
    },
    expandedQuotes: expandedQuotes ?? {},
    loadedQuotedReplies: preparedLoadedQuotedReplies,
    authorOnlyQuotedReferences,
    loadingMoreReplies,
    loadingPreviousReplies: false,
    loadingQuotedFloors,
    retryReplies: async (edge?: 'start' | 'end') => {
      onRetryReplies(edge);
      return 'completed';
    },
    requestLocation: position.requestLocation,
    cancelReplyLocation() {
      position.cancel();
      onCancelReplyLocation();
    },
    toggleReplyQuote: async () => 'completed' as const,
    showVisibleQuoteAuthors,
    toggleTopicBodyQuote: async (options) => {
      await onToggleTopicBodyQuote(options);
      return 'completed';
    },
    topicReplies: preparedTopicReplies
  } satisfies ScreenRead;

  return (
    <QueryTestWrapper>
      <NavigationBackdropProvider key={screenKey}>
        <TopicScreen
          active={active}
          composerRouteFocused={composerRouteFocused}
          actions={actions}
          article={{
            busy: topicBusy,
            error: topicError,
            topic: preparedTopicDetail,
            yaohuoBookmarked: yaohuoVisualBookmarked ?? preparedTopicDetail?.bookmarked
          }}
          chrome={{
            accountCheck,
            back: noop,
            favorite: topicFavorite,
            getDiscourseEmojiUrls,
            openOriginal: noop,
            openReadingSettings: noop,
            openTopic: onOpenTopic,
            openUser: noop,
            refreshReplies: onRefreshReplies,
            refreshTopic: onRefreshWholeTopic,
            share: noop,
            toggleFavorite: onToggleFavorite
          }}
          html={
            {
              contentWidth: 720,
              ...htmlStyles,
              htmlRenderers: {},
              htmlRenderersProps: {},
              mediaContext: {
                contentSource: preparedTopicDetail?.source || null,
                sessionIdentity: effectiveMediaSessionIdentity
              },
              mediaSessionIdentity: effectiveMediaSessionIdentity,
              nodeSeekMediaUserAgent: undefined
            } as ReturnType<typeof useHtmlRenderingController> & {
              contentWidth: number;
              mediaSessionIdentity: string;
            }
          }
          nodeSeekUserId={nodeSeekUserId}
          onImagePreviewDescriptors={onImagePreviewDescriptors}
          read={read}
          session={session}
          topicScrollRef={topicScrollRef}
        />
      </NavigationBackdropProvider>
    </QueryTestWrapper>
  );
}

type ScreenProps = NonNullable<React.ComponentProps<typeof TopicScreenHarness>>;
type TopicView = Awaited<ReturnType<typeof renderTopic>>;
function renderTopic(props: ScreenProps = {}) {
  return render(<TopicScreenHarness {...props} />);
}

// Match renderTopic: each render supplies the complete props. Dropped values return to harness defaults.
function rerenderTopic(view: TopicView, props: ScreenProps = {}) {
  return view.rerender(<TopicScreenHarness {...props} />);
}
async function showNewestRepliesFirst(view: TopicView) {
  await pressLabels(view, '回复排序，当前正序', '倒序');
}

function spyOnReplyItem() {
  const replies = jest.requireMock<typeof import('@/features/topic/components/ReplyItem')>(
    '@/features/topic/components/ReplyItem'
  );
  const actual = jest.requireActual<typeof import('@/features/topic/components/ReplyItem')>(
    '@/features/topic/components/ReplyItem'
  );
  return jest.spyOn(replies, 'MemoizedReplyItem').mockImplementation(actual.ReplyItem);
}

function replyTargetLink(view: TopicView, floor: number) {
  const links = view
    .getAllByTestId('reply-content-area')
    .flatMap((area) => within(area).queryAllByRole('link', { name: `#${floor}` }));
  expect(links).toHaveLength(1);
  return links[0];
}

function replyHighlight(view: TopicView, floor: number) {
  // A reference in the body also says #N. Measure the full reply column containing the real header.
  for (const number of view.getAllByText(`#${floor}`, { includeHiddenElements: true })) {
    for (let row = number.parent; row; row = row.parent) {
      if (row.props.testID === 'reply-content-area') break;
      const style = StyleSheet.flatten(row.props.style);
      if (style?.alignSelf === 'center' && typeof style.width === 'number') return style.backgroundColor;
    }
  }
  throw new Error(`Missing reply row #${floor}`);
}

async function renderPreviousWindow(props: ScreenProps = {}) {
  const onLoadPreviousReplies = props.onLoadPreviousReplies ?? jest.fn<() => void>();
  const windowProps = { ...props, onLoadPreviousReplies };
  const view = await renderTopic({ ...windowProps, replyPreviousCursor: replyCursor(3, 60) });
  function receivePrevious(topicReplies = props.topicReplies) {
    return rerenderTopic(view, { ...windowProps, replyPreviousCursor: replyCursor(2, 30), topicReplies });
  }
  return { receivePrevious, onLoadPreviousReplies };
}

describe('NodeSeek reply count availability', () => {
  it('omits an unavailable NodeSeek total instead of showing the loaded window size', async () => {
    const nodeSeekTopic = {
      ...topic,
      source: 'nodeseek' as const,
      url: 'https://www.nodeseek.com/post-topic-1-1',
      replyCount: undefined as unknown as number
    };
    const view = await renderTopic({ topicDetail: nodeSeekTopic, topicReplies: sourceReplies });

    expect(view.getByTestId('topic-detail-loaded')).toBeTruthy();
    expect(view.queryByText('3 条')).toBeNull();
  });
});

describe('topic screen and reply list', () => {
  it('identifies the loaded topic independently of its title', async () => {
    const first = topicAt('nodeseek', '863650');
    const next = { ...first, id: '928562', url: 'https://www.nodeseek.com/post-928562-1' };
    const view = await renderTopic({ selectedTopic: next, topicDetail: null, topicBusy: true });
    expect(view.queryByTestId('topic-screen-nodeseek-928562')).toBeNull();

    await rerenderTopic(view, { topicDetail: first });
    const firstScreen = within(view.getByTestId('topic-screen-nodeseek-863650'));
    expect(firstScreen.getByTestId('topic-detail-loaded')).toBeTruthy();
    expect(firstScreen.getByTestId('topic-opening-title')).toHaveTextContent(first.title);

    await rerenderTopic(view, { topicDetail: next });
    const nextScreen = within(view.getByTestId('topic-screen-nodeseek-928562'));
    expect(nextScreen.getByTestId('topic-detail-loaded')).toBeTruthy();
    expect(nextScreen.getByTestId('topic-opening-title')).toHaveTextContent(next.title);
    expect(view.queryByTestId('topic-screen-nodeseek-863650')).toBeNull();
  });

  it.each([
    ['standalone', '<br>\n'],
    ['inline', '']
  ])('retains the opening rich-text host when FlashList recycles a %s image row', async (_kind, separator) => {
    mockRealRichText = true;
    const images = Array.from({ length: 8 }, (_, index) => `<img src="https://images.example/${index}.jpg">`);
    const detail = { ...topic, contentHtml: `<p>${images.join(separator)}</p>`, replyCount: 0, replies: [] };
    const screen = await renderTopic({ topicDetail: detail, topicReplies: [] });
    const data = currentRows();
    const rows = data.flatMap((item, index) =>
      item.type === 'topicContent' && item.content.type === 'content' && item.content.row.type === 'richText'
        ? [index]
        : []
    );
    expect(rows.length).toBeGreaterThan(1);
    const refHolder: MockHolderRefs = new Map();
    const holder = (index: number) => mockViewHolder(lastFlashListProps, refHolder, index, data[index]);
    const cell = await render(holder(rows[0]));
    const textHost = cell.getByTestId('html-source');
    expect(textHost.props.accessibilityHint).toContain('images.example/0.jpg');
    await cell.rerender(holder(rows.at(-1)!));
    expect(cell.getByTestId('html-source')).toBe(textHost);
    expect(textHost.props.accessibilityHint).not.toContain('images.example/0.jpg');
    expect(textHost.props.accessibilityHint).toContain('images.example/7.jpg');
    await cell.rerender(holder(rows[0]));
    expect(cell.getByTestId('html-source')).toBe(textHost);
    expect(textHost.props.accessibilityHint).toContain('images.example/0.jpg');
    expect(textHost.props.accessibilityHint).not.toContain('images.example/7.jpg');
    await cell.unmount();
    await screen.unmount();
  });

  it.each([false, true])(
    'scrolls to the sorted replies only while that gesture is current (dragged: %s)',
    async (dragged) => {
      const loaded = { ...topicAt('nodeseek', '200'), replyCount: 12, replies: sourceReplies };
      const page = (loading: boolean) => (
        <TopicScreenHarness topicDetail={loaded} topicReplies={loading ? [] : sourceReplies} repliesLoading={loading} />
      );
      const view = await render(page(true));
      await act(() => lastFlashListProps.onLoad());
      await showNewestRepliesFirst(view);
      mockScrollToIndex.mockClear();
      if (dragged) await act(() => dragReplies(3000, 200));
      await view.rerender(page(false));
      expect(mockScrollToIndex).toHaveBeenCalledTimes(dragged ? 0 : 1);
    }
  );

  it('updates image eligibility without repeatedly rendering stationary avatars', async () => {
    const names = ['X', 'A', 'B', 'C', 'D', 'Y'];
    const replies = names.map((name, index): Reply => ({
      ...createTestReply(index + 2, `viewport-author-${name}`, `<pre><code>viewport body ${name}</code></pre>`, {
        commentId: index + 2
      }),
      authorAvatar: `https://img.example.com/viewport-${name}.png`
    }));
    const detail: TopicDetail = { ...topic, source: 'linuxdo', contentHtml: '', replies: [], replyCount: 6 };
    mockRealViewportCells = true;
    const view = await renderTopic({ topicDetail: detail, topicReplies: replies });
    try {
      const data = currentRows();
      const cells = data.filter((item): item is Extract<TopicListItem, { type: 'reply' }> => item.type === 'reply');
      expect(cells).toHaveLength(6);
      const observe = (floors: number[]) =>
        act(async () => {
          const visible = cells.filter((item) => floors.includes(item.reply.floor!));
          reportVisibleIndices(data, ...visible.map((item) => data.indexOf(item)));
        });
      await observe([3, 4]);
      const admitted = (reply: Reply) => mockViewportAdmissions.get(reply.authorAvatar!);
      expect(admitted(replies[0])).toBe(true);
      expect(admitted(replies[5])).toBe(false);
      const stationary = replies.slice(1, 3);
      for (const reply of stationary) {
        expect(admitted(reply)).toBe(true);
        expect(mockAvatarRender).toHaveBeenCalledWith(reply.authorAvatar);
      }
      mockAvatarRender.mockClear();
      mockAvatarLifecycle.mockClear();

      await observe([4, 5]);
      expect(admitted(replies[0])).toBe(false);
      expect(admitted(replies[3])).toBe(true);
      expect(admitted(replies[5])).toBe(true);
      for (const reply of stationary) {
        expect(mockAvatarRender).not.toHaveBeenCalledWith(reply.authorAvatar);
      }
      mockAvatarRender.mockClear();
      await observe([4, 5]);
      expectNoCalls({ mockAvatarRender, mockAvatarLifecycle });
    } finally {
      await view.unmount();
      mockRealViewportCells = false;
    }
  });

  it('rebinds a recycled reply without reloading the same avatar', async () => {
    const avatar = 'https://img.example.com/recycled-author.png';
    const replacementAvatar = 'https://img.example.com/rebound-author.png';
    const [firstReply, secondReply] = ['A', 'B'].map((label, index) => ({
      ...createTestReply(
        index + 2,
        `recycled-author-${label.toLowerCase()}`,
        `<pre><code>recycled body ${label}</code></pre>`,
        { commentId: index + 2 }
      ),
      authorAvatar: avatar
    }));
    const detail: TopicDetail = { ...topic, source: 'linuxdo', contentHtml: '', replies: [], replyCount: 2 };
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const tree = (reply: Reply) => (
      <TopicScreenHarness onLocateReply={onLocateReply} topicDetail={detail} topicReplies={[reply]} />
    );
    mockRecycledReplySlot = true;
    const view = await render(tree(firstReply));
    try {
      expect(lastFlashListItemTypes.filter((type) => type === 'reply')).toHaveLength(1);
      expectTexts(view, 'recycled-author-a', 'recycled body A');
      expect(mockAvatarLifecycle).toHaveBeenCalledWith('mount', avatar);
      await fireEvent.press(view.getByText('#2'));
      expect(onLocateReply).toHaveBeenLastCalledWith({ floor: 2 });
      mockAvatarLifecycle.mockClear();

      await view.rerender(tree(secondReply));
      expectNoTexts(view, 'recycled-author-a', 'recycled body A');
      expectTexts(view, 'recycled-author-b', 'recycled body B');
      expect(view.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(avatar);
      await fireEvent.press(view.getByText('#3'));
      expect(onLocateReply).toHaveBeenLastCalledWith({ floor: 3 });

      expect(mockAvatarLifecycle).not.toHaveBeenCalled();
      await view.rerender(tree({ ...secondReply, authorAvatar: replacementAvatar }));
      expect(view.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(replacementAvatar);
      expect(mockAvatarLifecycle.mock.calls).toEqual([
        ['unmount', avatar],
        ['mount', replacementAvatar]
      ]);
    } finally {
      await view.unmount();
      mockRecycledReplySlot = false;
    }
  });

  const topicSources = ['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const;

  function searchViewport(view: Awaited<ReturnType<typeof renderTopic>>) {
    const viewport = () => view.getByTestId('topic-keyboard-viewport');
    return {
      height: () => StyleSheet.flatten(viewport().props.style).height,
      layout: (height: number) =>
        fireEvent(viewport(), 'layout', {
          persist: noop,
          nativeEvent: { layout: { x: 0, y: 80, width: 400, height } }
        })
    };
  }

  function showKeyboard(screenY = 500) {
    return act(() =>
      DeviceEventEmitter.emit('keyboardDidShow', {
        duration: 0,
        easing: 'keyboard',
        endCoordinates: { height: 800 - screenY, width: 400, screenX: 0, screenY }
      })
    );
  }

  const hideKeyboard = () => act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
  const searchContentChanged = () => act(() => lastFlashListProps.onContentSizeChange(400, 800));
  it.each(topicSources)(
    'filters %s replies without horizontal scrolling or reordering the server results',
    async (source) => {
      const replies = sourceReplies.map((reply) => ({ ...reply, authorId: reply.author }));
      const view = await renderTopic({ topicDetail: { ...topic, source, replies }, topicReplies: replies });
      let ancestor = view.getByLabelText('全部，已选择').parent;
      while (ancestor) {
        expect(ancestor.props.horizontal).not.toBe(true);
        ancestor = ancestor.parent;
      }
      const visibleReplies = () => view.getAllByText(/^reply-/).map((node) => node.props.children);
      expect(view.getByText('3 条')).toBeTruthy();
      await pressLabels(view, '只看楼主');
      await showNewestRepliesFirst(view);
      expectLabels(view, '只看楼主，已选择', '回复排序，当前倒序');
      expect(visibleReplies()).toEqual(['reply-1-alice', 'reply-3-alice']);
      expect(view.getByText('2 条')).toBeTruthy();

      await pressLabels(view, '只看带图');
      expect(view.getByLabelText('只看带图，已选择')).toBeTruthy();
      expect(visibleReplies()).toEqual(['reply-2-bob']);
      expect(view.getByText('1 条')).toBeTruthy();

      await pressLabels(view, '全部');
      expect(view.getByLabelText('全部，已选择')).toBeTruthy();
      expect(visibleReplies()).toEqual(['reply-1-alice', 'reply-2-bob', 'reply-3-alice']);
    }
  );

  it('keeps reply search above the keyboard through empty results and repeated keyboard layouts', async () => {
    const view = await renderTopic();
    const { layout, height } = searchViewport(view);
    try {
      await layout(720);
      await fireEvent(view.getByLabelText('评论内查找'), 'focus');
      for (let cycle = 0; cycle < 2; cycle += 1) {
        await showKeyboard(500);
        expect(80 + height()).toBe(500);
        await layout(420);
        await fireEvent.changeText(view.getByLabelText('评论内查找'), 'no-matching-reply-zz123');
        await waitFor(() => expect(view.queryAllByText(/^reply-/)).toHaveLength(0));
        expect(80 + height()).toBe(500);
        await showKeyboard(450);
        expect(80 + height()).toBe(450);
        await layout(370);
        await pressLabels(view, '清空查找');
        await waitFor(() => expect(view.getAllByText(/^reply-/)).toHaveLength(3));
        expect(80 + height()).toBe(450);
        await hideKeyboard();
        expect(height()).toBeUndefined();
        await layout(720);
      }
      await fireEvent(view.getByLabelText('评论内查找'), 'blur');
      await showKeyboard(500);
      expect(height()).toBeUndefined();
    } finally {
      await hideKeyboard();
    }
  });

  it('delivers uploaded Markdown from TopicScreen to the requesting reply editor', async () => {
    const detail = { ...topic, source: 'nodeseek' as const };
    const markdown = '![photo](https://example.invalid/photo.png)';
    const upload = jest.fn(async () => markdown);
    const screen = await renderTopic({ topicDetail: detail, signedIn: true, uploadReplyImageMarkup: upload });
    await fireEvent.press(screen.getByLabelText('写回复'));
    const props = mockReplyComposerSheet.mock.lastCall?.[0];
    if (!props?.visible) throw new Error('Reply editor did not open');
    const { ReplyComposerSheet: ActualSheet } = jest.requireActual<
      typeof import('@/features/topic/components/ReplyComposerSheet')
    >('@/features/topic/components/ReplyComposerSheet');
    const keyboard = jest.spyOn(keyboardHandoff, 'useKeyboardHandoff').mockReturnValue(async () => {});
    try {
      const sheet = await render(<ActualSheet {...props} />);
      const editor = sheet.getByTestId('structured-composer-webview');
      const message = (type: string, payload: object) =>
        fireEvent(editor, 'message', webViewMessage({ type, payload }));
      await fireEvent(editor, 'loadEnd');
      await message('READY', { documentEpoch: 0, revision: 0 });
      await message('REQUEST_HOST_ACTION', {
        requestId: 'reply-photo',
        action: 'upload-image',
        documentEpoch: 0,
        data: { uploadId: 'photo' }
      });
      await waitFor(() =>
        expect(composerHostMessages(sheet)).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'begin-image-upload', uploadId: 'photo', documentEpoch: 0 }
        })
      );
      await message('UPLOAD_COMMAND_RESULT', {
        command: 'begin-image-upload',
        uploadId: 'photo',
        documentEpoch: 0,
        accepted: true
      });
      await waitFor(() =>
        expect(composerHostMessages(sheet)).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'finish-image-upload', uploadId: 'photo', documentEpoch: 0, markdown }
        })
      );
      await message('UPLOAD_COMMAND_RESULT', {
        command: 'finish-image-upload',
        uploadId: 'photo',
        documentEpoch: 0,
        accepted: true
      });
      expect(composerHostMessages(sheet)).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: 'reply-photo' }
      });
      expect(upload).toHaveBeenCalledTimes(1);
    } finally {
      keyboard.mockRestore();
    }
  });

  it('leaves keyboard avoidance to the reply editor after opening it from a still-focused search', async () => {
    const detail = { ...topic, source: 'nodeseek' as const };
    const view = await renderTopic({ topicDetail: detail, signedIn: true });
    const { layout, height } = searchViewport(view);
    try {
      await layout(720);
      await fireEvent(view.getByLabelText('评论内查找'), 'focus');
      await pressLabels(view, '写回复');
      expect(mockReplyComposerSheet.mock.lastCall?.[0].visible).toBe(true);
      mockScrollToOffset.mockClear();
      await showKeyboard();
      expect(height()).toBeUndefined();
      await searchContentChanged();
      expect(mockScrollToOffset).not.toHaveBeenCalled();
    } finally {
      await hideKeyboard();
    }
  });

  it('reveals search with no replies after the keyboard viewport settles', async () => {
    const detail = { ...topic, replyCount: 0, replies: [] };
    const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
    jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => measurements.push(callback));
    const measureLayout = jest
      .spyOn(nativeHostMocks.view, 'measureLayout')
      .mockImplementation((_relative, callback) => callback(0, 640, 368, 52));
    mockMeasureTopicViewport.mockImplementation((callback) => callback(0, 80, 400, 420));
    mockScrollToOffset.mockImplementation(() => undefined);
    const view = await renderTopic({ topicDetail: detail, topicReplies: [] });
    const layoutList = (height: number) => act(() => lastFlashListProps.onLayout(layoutEvent(400, height)));
    const scrollList = (offset: number, height: number) => act(() => scrollWithViewport(offset, height, 400));
    const measureSearch = (y: number, height = 52) =>
      act(() => measurements.splice(0).forEach((measure) => measure(16, y, 368, height)));
    try {
      expect(view.getByText('暂无回复')).toBeTruthy();
      await layoutList(720);
      await scrollList(180, 720);
      await fireEvent(view.getByLabelText('评论内查找'), 'focus');
      mockScrollToOffset.mockClear();
      await showKeyboard();
      await layoutList(420);
      // Focus has moved native content to 240 while the list still reports 190.
      await scrollList(190, 420);
      await measureSearch(480);
      expect(mockScrollToOffset).toHaveBeenCalledTimes(1);
      expect(mockScrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 284 });

      mockScrollToOffset.mockClear();
      await searchContentChanged();
      await measureSearch(400);
      expect(mockScrollToOffset).not.toHaveBeenCalled();

      await hideKeyboard();
      await layoutList(720);
      expect(measurements).toHaveLength(0);
      await showKeyboard();
      await layoutList(420);
      await measureSearch(480);
      expect(mockScrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 284 });

      mockScrollToOffset.mockClear();
      await searchContentChanged();
      await fireEvent(view.getByLabelText('评论内查找'), 'blur');
      await measureSearch(480);
      expect(mockScrollToOffset).not.toHaveBeenCalled();

      await fireEvent(view.getByLabelText('评论内查找'), 'focus');
      // A viewport measurement from a previous focus must not move the new search.
      const pendingViewport: Parameters<ViewInstance['measureInWindow']>[0][] = [];
      mockMeasureTopicViewport.mockImplementationOnce((callback) => pendingViewport.push(callback));
      await measureSearch(480);
      expect(pendingViewport).toHaveLength(1);
      await fireEvent(view.getByLabelText('评论内查找'), 'blur');
      await fireEvent(view.getByLabelText('评论内查找'), 'focus');
      await act(() => pendingViewport[0](0, 80, 400, 420));
      expect(mockScrollToOffset).not.toHaveBeenCalled();

      await searchContentChanged();
      await rerenderTopic(view, { active: false, topicDetail: detail, topicReplies: [] });
      await measureSearch(480);
      expect(mockScrollToOffset).not.toHaveBeenCalled();
      await rerenderTopic(view, { topicDetail: detail, topicReplies: [] });
      measureLayout.mockImplementation((_relative, callback) => callback(0, 640, 368, 60));
      await measureSearch(480, 60);
      expect(mockScrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 292 });
    } finally {
      measureLayout.mockRestore();
      mockMeasureTopicViewport.mockReset();
      mockScrollToOffset.mockReset();
      await hideKeyboard();
    }
  });

  it('reuses search text through debounced input and releases it on route and account changes', async () => {
    jest.useFakeTimers();
    const source = 'linuxdo' as const;
    const detail = { ...topic, source };
    const replies = sourceReplies.map((reply) => prepareReplyContent({ ...reply, authorId: reply.author }, source));
    const searchedHtml = new Set(replies.map((reply) => reply.contentHtml));
    const normalize = jest.spyOn(forumText, 'stripHtml');
    const bodyCalls = () => normalize.mock.calls.filter(([html]) => searchedHtml.has(html || '')).length;
    function Harness({
      active = true,
      epoch = 0,
      id = detail.id,
      window = replies
    }: {
      active?: boolean;
      epoch?: number;
      id?: string;
      window?: Reply[];
    }) {
      const selected = React.useMemo(() => prepareTopicContent({ ...detail, id }), [id]);
      return (
        <TopicScreenHarness
          active={active}
          preparedTopic={selected}
          topicReplies={window}
          mediaSessionIdentity={`${source}:${epoch}`}
        />
      );
    }
    const view = await render(<Harness />);
    const blur = jest.spyOn(nativeHostMocks.textInput, 'blur').mockImplementation(() => undefined);
    try {
      expect(lastFlashListProps.keyboardShouldPersistTaps).toBe('handled');
      expect(lastFlashListProps.keyboardDismissMode).toBe('on-drag');
      expect(view.getByRole('search', { name: '评论内查找' })).toBeTruthy();
      expect(view.queryByLabelText('清空查找')).toBeNull();
      const query = async (value: string) => {
        await fireEvent.changeText(view.getByLabelText('评论内查找'), value);
        await act(async () => jest.advanceTimersByTime(180));
      };
      const start = bodyCalls();
      await fireEvent.changeText(view.getByLabelText('评论内查找'), 'first');
      await act(async () => jest.advanceTimersByTime(100));
      await fireEvent.changeText(view.getByLabelText('评论内查找'), 'needle');
      await act(async () => jest.advanceTimersByTime(100));
      expect(view.getAllByText(/^reply-/)).toHaveLength(3);
      expect(bodyCalls()).toBe(start);
      await act(async () => jest.advanceTimersByTime(80));
      expect(bodyCalls() - start).toBe(replies.length);
      expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual(['reply-2-bob', 'reply-3-alice']);
      expect(view.getByText('2 条')).toBeTruthy();
      await query('Needle -ignored');
      expect(bodyCalls() - start).toBe(replies.length);
      await pressLabels(view, '只看楼主');
      expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual(['reply-3-alice']);
      await pressLabels(view, '全部');
      await view.rerender(<Harness window={replies.slice(0, 2)} />);
      await view.rerender(<Harness />);
      expect(bodyCalls() - start).toBe(replies.length + 1);
      const beforeScope = bodyCalls();
      await view.rerender(<Harness epoch={1} />);
      expect(bodyCalls() - beforeScope).toBe(replies.length);
      const beforeTopic = bodyCalls();
      await view.rerender(<Harness epoch={1} id="another-topic" />);
      expect(bodyCalls() - beforeTopic).toBe(replies.length);
      await view.rerender(<Harness epoch={1} id="another-topic" active={false} />);
      const beforeReturn = bodyCalls();
      await view.rerender(<Harness epoch={1} id="another-topic" />);
      expect(bodyCalls() - beforeReturn).toBe(replies.length);
      expect(view.getByLabelText('评论内查找').props.value).toBe('Needle -ignored');
      blur.mockClear();
      const list = view.getByTestId('topic-detail-loaded');
      // RNTL dispatches one handler. Bubble the very same event from each search control to the list.
      for (const [label, identifier] of [
        ['评论内查找', 1],
        ['清空查找', 2]
      ] as const) {
        const event = { nativeEvent: { identifier } };
        await fireEvent(view.getByLabelText(label), 'touchStart', event);
        await fireEvent(list, 'touchStart', event);
        expect(blur).not.toHaveBeenCalled();
      }
      await fireEvent(list, 'touchStart', { nativeEvent: { identifier: 3 } });
      expect(blur).toHaveBeenCalledTimes(1);
      expect(view.getByLabelText('评论内查找').props.value).toBe('Needle -ignored');
      await pressLabels(view, '清空查找');
      expect(view.getByLabelText('评论内查找').props.value).toBe('');
      expect(view.getAllByText(/^reply-/)).toHaveLength(2);
      expect(view.getByText('2 条')).toBeTruthy();
      await act(async () => jest.advanceTimersByTime(180));
      expect(view.getAllByText(/^reply-/)).toHaveLength(3);
      expect(view.getByText('3 条')).toBeTruthy();
    } finally {
      blur.mockRestore();
      await view.unmount();
      normalize.mockRestore();
      jest.useRealTimers();
    }
  });
  it('marks new rows using the fixed entry watermark across arbitrary windows and never infers it from the count', async () => {
    const renderer = spyOnReplyItem();
    try {
      const detail = { ...topicAt('nodeseek', '100'), replyCount: 100 };
      const rows = (floors: number[]) => floors.map((floor) => ({ ...sourceReplies[0], commentId: floor, floor }));
      const tree = (floors: number[], boundary?: number) => (
        <TopicScreenHarness
          topicDetail={detail}
          topicReplies={rows(floors)}
          unreadReplyCount={5}
          newReplyFloorStart={boundary}
        />
      );
      const view = await render(tree([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 98));
      const expectMarkedFloors = (...floors: number[]) => {
        const badges = view.queryAllByText('新增');
        expect(badges).toHaveLength(floors.length);
        floors.forEach((floor, index) => expect(within(badges[index].parent!).getByText(`#${floor}`)).toBeTruthy());
      };
      expect(view.queryAllByText('新增')).toHaveLength(0);
      expect(view.getByText('较上次多 5 条回复')).toBeTruthy();
      await view.rerender(tree([94, 95, 96, 98, 100], 98));
      expectMarkedFloors(98, 100);
      await view.rerender(tree([100, 98, 96, 95, 94], 98));
      expectMarkedFloors(100, 98);
      await view.rerender(tree([94, 95, 96, 98, 100]));
      expect(view.queryAllByText('新增')).toHaveLength(0);
    } finally {
      renderer.mockRestore();
    }
  });
  it.each([1, 6])('preserves the destination of an opening-body cross-topic quote to post %s', async (postNumber) => {
    const onOpenTopic = jest.fn();
    const onLocateReply = jest.fn(async () => 'completed');
    const quoteTopic: TopicDetail = {
      ...topicAt('linuxdo', '2885866', 'https://linux.do/t/2885866'),
      contentHtml: `<aside class="quote" data-post="${postNumber}" data-topic="2686247" data-username="alice"><div class="title"><img width="24" height="24" src="https://example.com/alice.png"><a href="https://linux.do/t/2686247/${postNumber}">引用主题</a></div><blockquote>preview</blockquote></aside>`
    };
    const view = await renderTopic({ topicDetail: quoteTopic, onOpenTopic, onLocateReply });
    const quoteCard = within(view.getByTestId(`topic-quote-2686247-${postNumber}`));
    expect(quoteCard.getByText('引用主题').props.numberOfLines).toBe(2);
    expect(quoteCard.getByText('alice').props.numberOfLines).toBe(1);
    expect(quoteCard.getByLabelText(`alice，打开引用楼层，第 ${postNumber} 楼`)).toBeTruthy();
    expect(quoteCard.getByText(`引用 #${postNumber}`)).toBeTruthy();
    expect(quoteCard.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(
      'https://example.com/alice.png'
    );
    await fireEvent.press(quoteCard.getByText('引用主题'));
    expect(onOpenTopic).toHaveBeenCalledWith(
      expect.objectContaining({ id: '2686247', source: 'linuxdo' }),
      postNumber === 1 ? { kind: 'opening' } : { kind: 'reply', target: { floor: 6 } }
    );
    expect(onLocateReply).not.toHaveBeenCalled();
  });

  it('scrolls an explicit opening independently of replies and repeats only for new commands', async () => {
    const onLocateReply = jest.fn(async () => 'completed');
    const opening = { ...topic, source: 'linuxdo' as const, commentId: 100, replies: [], replyCount: 0 };
    const tree = (requestId: number, location?: TopicLocationTarget) => (
      <TopicScreenHarness
        topicDetail={opening}
        topicReplies={[]}
        location={location}
        targetReplyRequestId={requestId}
        onLocateReply={onLocateReply}
      />
    );
    const view = await render(tree(0));
    expect(mockScrollToOffset).not.toHaveBeenCalled();
    await scrollReplies(4000);
    await view.rerender(tree(1, { kind: 'opening' }));
    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledWith({ animated: false, index: 0, viewOffset: 0 }));
    expect(mockScrollToOffset).not.toHaveBeenCalled();
    const count = mockScrollToIndex.mock.calls.length;
    await view.rerender(tree(1, { kind: 'opening' }));
    expect(mockScrollToIndex).toHaveBeenCalledTimes(count);
    await view.rerender(tree(2, { kind: 'opening' }));
    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(count + 1));
    expect(onLocateReply).not.toHaveBeenCalled();
  });
  it('offers login in place of the inaccessible Yaohuo Topic and keeps back available', async () => {
    const loginYaohuo = jest.fn<() => void>();
    const view = await renderTopic({
      selectedTopic: { ...topic, source: 'yaohuo' },
      topicDetail: null,
      topicReplies: [],
      topicError: { kind: 'login-expired', message: '登录妖火后查看', loginRequired: true },
      loginYaohuo
    });
    expectTexts(view, '登录妖火后查看');
    expect(view.getByLabelText('返回')).toBeTruthy();
    expect(view.queryByTestId('topic-author')).toBeNull();
    expect(view.queryByText(topic.title)).toBeNull();
    expectNoLabels(view, '写回复', '重试');
    expect(loginYaohuo).not.toHaveBeenCalled();
    await pressLabels(view, '登录妖火');
    expect(loginYaohuo).toHaveBeenCalledTimes(1);
  });

  it('shows a Yaohuo site notice without fabricated content or reply tools', async () => {
    const view = await renderTopic({
      selectedTopic: { ...topic, source: 'yaohuo' },
      topicDetail: null,
      topicReplies: [],
      topicError: { kind: 'ordinary', message: '妖火提示：正在审核中！', reason: 'site-notice' }
    });
    expectTexts(view, '妖火提示：正在审核中！', '重试');
    expect(view.queryByTestId('topic-author')).toBeNull();
    expect(view.queryByText(topic.title)).toBeNull();
    expectNoLabels(view, '写回复', '评论内查找');
    expect(view.queryByText('重试评论')).toBeNull();
  });

  it('shows an ended empty Yaohuo topic without reply tools or an error state', async () => {
    const ended: TopicDetail = { ...topic, source: 'yaohuo', closed: true, replyCount: 0, replies: [] };
    const view = await renderTopic({ topicDetail: ended, topicReplies: [] });
    expectTexts(view, '已结束', '暂无回复');
    expect(view.queryByLabelText('写回复')).toBeNull();
    expect(view.queryByText('只看楼主')).toBeNull();
    expectNoLabels(view, '评论内查找', '回复排序，当前正序');
    expect(view.queryByText('重试评论')).toBeNull();
  });

  it('keeps existing replies and reading tools visible after a Yaohuo topic ends', async () => {
    const ended: TopicDetail = { ...topic, source: 'yaohuo', closed: true, replyCount: sourceReplies.length };
    const view = await renderTopic({ topicDetail: ended, topicReplies: sourceReplies });
    expect(view.getByText('已结束')).toBeTruthy();
    expectLabels(view, '评论内查找', '回复排序，当前正序');
    expect(view.queryByLabelText('写回复')).toBeNull();
    expect(view.queryByText('暂无回复')).toBeNull();
  });
  it('shows the badges supplied by NodeSeek for the opening author and reply authors', async () => {
    const renderer = spyOnReplyItem();
    const topicDetail: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      authorId: '17',
      authorLevelLabel: '管理',
      url: 'https://www.nodeseek.com/post-42-1',
      contentHtml: '<p>Opening text</p>'
    };
    const topicReplies = [{ ...sourceReplies[0], authorId: '20', authorLevelLabel: '活跃' }];
    try {
      const view = await renderTopic({ topicDetail, topicReplies });
      expect(await view.findByTestId('topic-detail-loaded')).toBeTruthy();
      expectTexts(view, '管理', '活跃');
      expect(view.queryByText(/Lv\d+/)).toBeNull();
    } finally {
      renderer.mockRestore();
    }
  });

  it.each([
    { source: 'linuxdo', url: 'https://linux.do/t/topic/42' },
    { source: 'nodeseek', url: 'https://www.nodeseek.com/post-42-1' }
  ] as const)(
    'hides new-reply controls when a $source topic closes while preserving reading and reopening',
    async ({ source, url }) => {
      const renderer = spyOnReplyItem();
      try {
        const opening: TopicDetail = {
          ...topic,
          source,
          url,
          pinned: true,
          closed: false,
          canCreatePost: true,
          contentHtml: '<p>Still readable opening</p>'
        };
        const tree = (closed: boolean) => (
          <TopicScreenHarness
            signedIn
            selectedTopic={opening}
            topicDetail={{ ...opening, closed, canCreatePost: !closed }}
            topicReplies={sourceReplies}
          />
        );
        const view = await render(tree(false));
        expect(view.getByText('置顶')).toBeTruthy();
        expect(view.getByLabelText('写回复')).toBeTruthy();
        expect(
          within(view.getByLabelText('写回复')).getByTestId('navigation-glass').props.blurTarget.current
        ).toBeTruthy();
        expect(within(view.getByTestId('topic-glass-content')).queryByLabelText('写回复')).toBeNull();
        expect(within(view.getByLabelText('跳到楼层')).getByTestId('navigation-glass-control')).toBeTruthy();
        expect(within(view.getByTestId('topic-glass-content')).queryByTestId('navigation-glass-control')).toBeNull();
        expect(view.getAllByLabelText('回复')).toHaveLength(sourceReplies.length);

        await view.rerender(tree(true));

        expectTexts(view, '置顶', '已关闭');
        expect(view.queryByLabelText('写回复')).toBeNull();
        expect(view.queryByTestId('navigation-glass')).toBeNull();
        expect(view.queryAllByLabelText('回复')).toHaveLength(0);
        expect(view.getByText(/Still readable opening/)).toBeTruthy();
        expect(view.getByText(/second needle/)).toBeTruthy();
        expectLabels(view, '评论内查找', '回复排序，当前正序');

        await view.rerender(tree(false));

        expect(view.queryByText('已关闭')).toBeNull();
        expect(view.getByLabelText('写回复')).toBeTruthy();
        expect(view.getAllByLabelText('回复')).toHaveLength(sourceReplies.length);
      } finally {
        renderer.mockRestore();
      }
    }
  );
  it.each(['linuxdo', 'nodeseek'] as const)('keeps an authorized %s edit visible on a closed topic', async (source) => {
    const closedTopic: TopicDetail = { ...topic, source, closed: true, canLike: false, liked: false };
    const editableReply: Reply = { ...sourceReplies[0], commentId: 101, canEdit: true, contentMarkdown: 'edit draft' };
    const accountStates = createSiteSessionStates();
    accountStates[source] = {
      ...accountStates[source],
      status: 'logged-in',
      currentUser: testAccountUser(source)
    };
    const decisionFor: TopicActionDecisionFor = (request) =>
      decideTopicAction({
        ...request,
        account: projectTestAccountSessions(accountStates)[source],
        objectAllowed: request.action !== 'like',
        topic: closedTopic
      });
    const ticket = { source, identityKey: `${source}:123`, sessionEpoch: 0 };
    const hook = await renderHook(() => useTopicSessionController({ notify: jest.fn(), topic: closedTopic }), {
      wrapper: QueryTestWrapper
    });
    await act(async () =>
      hook.result.current.commands.composer.editReply({
        commentId: 101,
        contentMarkdown: 'edit draft',
        topicId: closedTopic.id,
        ticket
      })
    );
    expect(decisionFor({ action: 'reply' }).allowed).toBe(false);
    expect(decisionFor({ action: 'like', target: closedTopic }).allowed).toBe(false);
    expect(decisionFor({ action: 'edit-reply', reply: editableReply }).allowed).toBe(true);
    const view = await renderTopic({
      decisionForOverride: decisionFor,
      sessionOverride: hook.result.current,
      topicDetail: closedTopic,
      topicReplies: [editableReply]
    });
    expect(view.queryByLabelText('写回复')).toBeNull();
    const composer = mockReplyComposerSheet.mock.lastCall?.[0];
    expect(composer?.visible).toBe(true);
    expect(composer?.intent.kind).toBe('edit');
    expect(composer?.replyContent).toBe('edit draft');
  });
  it('copies the complete accepted answer from any visible accepted content row', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);
    copy.mockClear();

    const view = await renderAcceptedAnswer(
      { ...topicAt('linuxdo', topic.id, 'https://linux.do/t/topic/accepted-copy'), replyCount: 0 },
      '<p>accepted preview</p><pre>accepted code</pre>',
      '2026-07-14T00:42:00.000Z'
    );
    await fireEvent.press(view.getByLabelText(`查看完整解决方案，第 ${acceptedFloor} 楼`));
    const preview = view.getByText(/accepted preview/);
    await fireEvent(preview, 'pressIn');
    await finishReplyLongPress(preview, false);
    expect(copy).not.toHaveBeenCalled();
    await fireEvent(preview, 'pressIn');
    await finishReplyLongPress(preview);

    await waitFor(() => expect(copy).toHaveBeenCalledWith('accepted preview\naccepted code'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('评论已复制', ToastAndroid.SHORT));
    toast.mockRestore();
  });

  it('shows supplied NodeSeek counts including zero and omits unknown stats in read-only mode', async () => {
    const view = await renderTopic({
      topicDetail: {
        ...topic,
        source: 'nodeseek',
        url: 'https://www.nodeseek.com/post-topic-1-1',
        upvoteCount: 7,
        collectionCount: 0,
        dislikeCount: undefined
      },
      topicReplies: []
    });
    expectTexts(view, '点赞 7', '收藏 0');
    expect(view.queryByText(/^反对(?: |$)/)).toBeNull();
  });

  it('keeps the ready preview catalog independent of filtering and reply order', async () => {
    const quoteInstanceKey = topicQuotedPostInstanceKey('preview-catalog-owner', linuxDoPost('quoted-topic', 9));
    const replies: Reply[] = [
      {
        ...createTestReply(2, 'first', '<p>needle</p><img src="https://img.example/reply-1.webp">', {
          createdAt: '2026-08-14T00:01:00.000Z'
        }),
        signatureHtml: '<img src="https://img.example/signature-1.webp">'
      },
      createTestReply(3, 'second', '<img src="https://img.example/reply-2.webp">', {
        createdAt: '2026-08-14T00:02:00.000Z'
      })
    ];
    const quotedReply = {
      ...createTestReply(9, 'quoted', '<img src="https://img.example/quoted.webp">', {
        createdAt: '2026-08-14T00:03:00.000Z'
      }),
      signatureHtml: '<img src="https://img.example/quoted-signature.webp">'
    } satisfies Reply;
    const loadedQuotedReplies = {
      [quotedPostReferenceKey(linuxDoPost('quoted-topic', 9))]: prepareReplyContent(
        quotedReply,
        'linuxdo',
        'quoted-reply'
      )
    };
    const imageTopic = {
      ...topicAt('linuxdo', 'preview-catalog-owner', 'https://linux.do/t/preview-catalog-owner'),
      contentHtml:
        '<img src="https://img.example/opening.webp"><aside class="quote" data-post="9" data-topic="quoted-topic" data-username="quoted"><div class="title">quoted:</div><blockquote>preview</blockquote></aside>',
      replies
    };
    const onImagePreviewDescriptors = jest.fn<(descriptors: readonly ForumImagePreviewDescriptor[]) => void>();
    const preparedTopic = prepareTopicContent(imageTopic);
    const harnessProps = {
      loadedQuotedReplies,
      onImagePreviewDescriptors,
      selectedTopic: imageTopic,
      preparedTopic,
      topicReplies: preparedTopic.replies
    };
    const parser = jest.spyOn(forumHtml, 'parseForumContentHtml');
    try {
      const view = await renderTopic({ ...harnessProps, expandedQuotes: { [quoteInstanceKey]: true } });

      await waitFor(() => expect(onImagePreviewDescriptors).toHaveBeenCalled());
      expect(onImagePreviewDescriptors.mock.calls.at(-1)?.[0].map((descriptor) => descriptor.source)).toEqual([
        'https://img.example/opening.webp',
        'https://img.example/reply-1.webp',
        'https://img.example/signature-1.webp',
        'https://img.example/reply-2.webp',
        'https://img.example/quoted.webp',
        'https://img.example/quoted-signature.webp'
      ]);
      expect(lastFlashListItemTypes).toContain('topicQuoteContent');
      expect(parser).not.toHaveBeenCalledWith(quotedReply.contentHtml);
      const registrationCount = onImagePreviewDescriptors.mock.calls.length;

      await fireEvent.changeText(view.getByLabelText('评论内查找'), 'needle');
      await waitFor(() =>
        expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual(['reply-2-first'])
      );
      await showNewestRepliesFirst(view);
      await act(() => reportVisibleItems([]));
      await rerenderTopic(view, { ...harnessProps, expandedQuotes: {} });
      expect(lastFlashListItemTypes).not.toContain('topicQuoteContent');
      await rerenderTopic(view, { ...harnessProps, expandedQuotes: { [quoteInstanceKey]: true } });

      expect(onImagePreviewDescriptors).toHaveBeenCalledTimes(registrationCount);
      expect(parser).not.toHaveBeenCalledWith(quotedReply.contentHtml);
      const openingDescriptor = onImagePreviewDescriptors.mock.calls.at(-1)?.[0][0];
      await rerenderTopic(view, {
        ...harnessProps,
        expandedQuotes: { [quoteInstanceKey]: true },
        topicReplies: [
          prepareReplyContent(
            createTestReply(4, 'earlier', '<img src="https://img.example/earlier.webp">', {
              createdAt: '2026-08-14T00:00:30.000Z'
            }),
            'linuxdo',
            'reply',
            imageTopic.id
          ),
          ...preparedTopic.replies
        ]
      });
      expect(onImagePreviewDescriptors.mock.calls.length).toBeGreaterThan(registrationCount);
      const updated = onImagePreviewDescriptors.mock.calls.at(-1)![0];
      expect(updated.map((descriptor) => descriptor.source)).toContain('https://img.example/earlier.webp');
      expect(updated[0]).toBe(openingDescriptor);
      expect(openingDescriptor?.readingOrigin).toEqual({ topicId: imageTopic.id, floor: 1 });
    } finally {
      parser.mockRestore();
    }
  });

  it('scrolls an atomically anchored notification window without chasing pages', async () => {
    const windowReplies = [
      createTestReply(21, 'decoy', '<p>同楼层但不是目标</p>', {
        commentId: 999,
        createdAt: '2026-08-01T00:01:00.000Z'
      }),
      createTestReply(99, 'target', '<p>目标评论</p>', { commentId: 11640077, createdAt: '2026-08-01T00:02:00.000Z' })
    ];
    const targetTopic: TopicDetail = {
      ...topicAt('nodeseek', '852804'),
      replies: [
        createTestReply(1, 'first', '<p>第一页</p>', { commentId: 101, createdAt: '2026-08-01T00:00:00.000Z' })
      ],
      replyCount: 3
    };
    const loadMore = jest.fn<() => void>();

    const view = await renderTopic({
      onLoadMoreReplies: loadMore,
      replyNextCursor: replyCursor(2, null),
      targetReply: { commentId: 11640077, floor: 21 },
      topicDetail: targetTopic,
      topicReplies: windowReplies
    });

    await waitFor(() => expect(view.getByTestId('reply-floor-99')).toBeTruthy());
    expect(view.getByTestId('reply-floor-21')).toBeTruthy();
    expect(loadMore).not.toHaveBeenCalled();
    expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    expectJumpToFloor(99);
  });

  it.each(topicSources)(
    'highlights a %s location across virtual rows and their gaps without reflowing the reply',
    async (source) => {
      const body = `<p>${'长回复内容。'.repeat(1500)}</p><pre>code</pre><p>正文末尾</p>`;
      const replies: Reply[] = [
        {
          ...createTestReply(3, 'target', body, { commentId: 103, createdAt: '2026-08-01T00:00:00.000Z' }),
          ...(source === 'linuxdo'
            ? {
                quotedPosts: [
                  {
                    author: { label: 'other' },
                    preview: '引用内容',
                    reference: { postNumber: 1, source, topicId: '342888' }
                  }
                ]
              }
            : {}),
          signatureHtml: '<p>签名</p>'
        },
        createTestReply(4, 'other', '<p>下一楼</p>', { commentId: 104, createdAt: '2026-08-01T00:01:00.000Z' })
      ];
      const settings = {
        ...readerData.settings,
        theme: source === 'nodeseek' || source === 'yaohuo' ? ('dark' as const) : ('light' as const),
        fontScale: 1.3,
        uiFontScale: 1.3
      };
      const value = { settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) };
      const topicDetail: TopicDetail = {
        ...createTestTopic(source, '852804', { replyCount: replies.length }),
        contentHtml: '<p>主楼</p>',
        replies
      };
      const destination = (floor: number) => (
        <ReaderStyleProvider value={value}>
          <TopicScreenHarness
            topicDetail={topicDetail}
            topicReplies={replies}
            targetReply={source === 'yaohuo' || source === 'linuxdo' ? { floor } : { commentId: 100 + floor }}
          />
        </ReaderStyleProvider>
      );
      const renderer = spyOnReplyItem();
      jest.useFakeTimers();
      try {
        const view = await render(destination(3));
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
        const rows = currentRows();
        const start = lastReplyListIndex(3);
        const next = lastReplyListIndex(4);
        const group = rows.slice(start, next);
        expect(group[0].type).toBe('replyStart');
        expect(group.at(-1)?.type).toBe('replyEnd');
        if (source === 'linuxdo') expect(group.some((row) => row.type === 'replyQuoteSummary')).toBe(true);
        expect(group.some((row) => row.type === 'replySignatureContent')).toBe(true);
        expect(group.filter((row) => row.type === 'replyContent').length).toBeGreaterThan(1);

        const cell = (index: number) => {
          const [frame, gap] = view.getByTestId(`topic-cell-${index}`).children;
          const column = typeof frame === 'string' ? null : frame.children[0];
          if (!column || typeof column === 'string' || typeof gap === 'string') throw new Error('Missing reply column');
          return { style: StyleSheet.flatten(column.props.style), gap: StyleSheet.flatten(gap?.props.style) };
        };
        const { backgroundColor, width, paddingHorizontal } = cell(start).style;
        expect(backgroundColor).toBeTruthy();
        expect(paddingHorizontal).toBeGreaterThan(0);
        const contentWidth = cell(next).style.width;
        expect(width - 2 * paddingHorizontal).toBe(contentWidth);
        expect(cell(next).style.backgroundColor).toBeUndefined();
        expect(cell(start).gap.height).toBeGreaterThan(0);
        expect(cell(next - 2).gap.height).toBeGreaterThan(0);
        for (let index = start; index < next; index++) {
          const { style, gap } = cell(index);
          expect(style).toMatchObject({ backgroundColor, width, paddingHorizontal });
          expect(style.borderRadius).toBeUndefined();
          expect(style.borderTopLeftRadius).toBe(index === start ? readerRadii.content : undefined);
          expect(style.borderTopRightRadius).toBe(style.borderTopLeftRadius);
          expect(style.borderBottomLeftRadius).toBe(index === next - 1 ? readerRadii.content : undefined);
          expect(style.borderBottomRightRadius).toBe(style.borderBottomLeftRadius);
          if (gap && index < next - 1) expect(gap).toMatchObject({ backgroundColor, width });
        }
        expect(cell(next - 1).gap.backgroundColor).toBeUndefined();
        await act(async () => jest.advanceTimersByTimeAsync(1_799));
        expect(cell(start).style.backgroundColor).toBe(backgroundColor);
        renderer.mockClear();
        await act(async () => jest.advanceTimersByTimeAsync(1));
        expect(renderer).not.toHaveBeenCalled();
        for (let index = start; index < next; index++) {
          const { style, gap } = cell(index);
          expect(style.width).toBe(contentWidth);
          expect(style.backgroundColor).toBeUndefined();
          expect(gap?.backgroundColor).toBeUndefined();
        }
        // The final scroll sample and momentum end can arrive before React commits confirmation.
        mockScrollToIndex.mockImplementation(() => undefined);
        await view.rerender(destination(4));
        await waitFor(() => expectJumpToFloor(4));
        expect(cell(next).style.backgroundColor).toBeUndefined();
        await act(() => {
          const event = mockReplyListScrollEvent(next * 900);
          lastFlashListProps.onScroll(event);
          lastFlashListProps.onMomentumScrollEnd(event);
        });
        await waitFor(() =>
          expect(cell(next).style).toMatchObject({
            backgroundColor,
            width,
            borderTopLeftRadius: readerRadii.content,
            borderTopRightRadius: readerRadii.content,
            borderBottomLeftRadius: readerRadii.content,
            borderBottomRightRadius: readerRadii.content
          })
        );
        expect(cell(next - 1).gap.backgroundColor).toBeUndefined();
        await act(async () => jest.advanceTimersByTimeAsync(1_799));
        expect(cell(next).style.backgroundColor).toBe(backgroundColor);
        await act(async () => jest.advanceTimersByTimeAsync(1));
        expect(cell(next).style.backgroundColor).toBeUndefined();
      } finally {
        renderer.mockRestore();
        jest.useRealTimers();
      }
    }
  );

  it('keeps linux.do reply permissions when a username matches the NodeSeek member ID', async () => {
    const reply = { ...sourceReplies[0], author: '42', authorId: '42', commentId: 101, canLike: true, canEdit: true };
    const props = { signedIn: true, nodeSeekUserId: 42, topicReplies: [reply] };
    const renderedReply = () => currentRows().find((row) => row.type === 'reply')?.reply;
    const view = await renderTopic({ ...props, topicDetail: topicWithReplies('nodeseek', '101', [reply]) });
    expect(renderedReply()).toMatchObject({ authorId: '42', canLike: false });

    await rerenderTopic(view, { ...props, topicDetail: topicWithReplies('linuxdo', '101', [reply]) });
    expect(renderedReply()).toMatchObject({ authorId: '42', canLike: true, canEdit: true });
  });

  it.each([null, 42])(
    'reissues a loaded reply location after the current user projection (%s)',
    async (nodeSeekUserId) => {
      const replies: Reply[] = [
        {
          ...createTestReply(3, 'target', '<p>目标回复</p>', { createdAt: '2026-08-01T00:00:00.000Z' }),
          authorId: '42'
        },
        {
          ...createTestReply(10, 'caller', '<p>回复关系</p>', { createdAt: '2026-08-01T00:01:00.000Z' }),
          replyTarget: { floor: 3 }
        },
        createTestReply(4, 'other-target', '<p>另一个目标</p>', { createdAt: '2026-08-01T00:02:00.000Z' }),
        {
          ...createTestReply(11, 'other-caller', '<p>另一条回复关系</p>', { createdAt: '2026-08-01T00:03:00.000Z' }),
          replyTarget: { floor: 4 }
        }
      ];
      const targetTopic: TopicDetail = {
        ...topicAt('nodeseek', 'repeat-location-topic', 'https://www.nodeseek.com/post-859086-2'),
        replies,
        replyCount: replies.length
      };
      const locateReply = jest.fn(async () => 'completed');
      const renderer = spyOnReplyItem();
      jest.useFakeTimers();
      try {
        const view = await renderTopic({
          nodeSeekUserId,
          onLocateReply: locateReply,
          topicDetail: targetTopic,
          topicReplies: replies
        });
        const target = replyTargetLink(view, 3);
        const otherTarget = replyTargetLink(view, 4);

        await fireEvent.press(target);
        await waitFor(() => {
          expectCalledOnce({ locateReply, mockScrollToIndex });
        });
        expect(replyHighlight(view, 3)).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(1_799));
        expect(replyHighlight(view, 3)).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(51));
        expect(replyHighlight(view, 3)).toBeUndefined();
        await fireEvent.press(target);
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(2));
        expect(replyHighlight(view, 3)).toBeTruthy();
        await fireEvent.press(otherTarget);
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(3));
        expect(replyHighlight(view, 3)).toBeUndefined();
        expect(replyHighlight(view, 4)).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(500));
        await fireEvent.press(target);
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(4));

        expect(locateReply).toHaveBeenCalledTimes(4);
        expectJumpToFloor(3);
        expect(replyHighlight(view, 4)).toBeUndefined();
        await act(async () => jest.advanceTimersByTimeAsync(1_300));
        expect(replyHighlight(view, 3)).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(500));
        expect(replyHighlight(view, 3)).toBeUndefined();
      } finally {
        renderer.mockRestore();
        jest.useRealTimers();
      }
    }
  );

  it.each(['cold', 'cached', 'positioning'] as const)(
    'keeps the normal topic header visible during %s reading entry',
    async (stage) => {
      mockStartSweep.mockClear();
      const targetTopic: TopicDetail = {
        ...topic,
        source: 'linuxdo',
        title: '续读时也显示完整标题',
        category: '开发调优'
      };
      const entry = {
        ...pendingReadingEntry(stage === 'cached' ? undefined : { kind: 'reply', target: { floor: 2 } }),
        ready: stage === 'positioning',
        canResolveTarget: false
      };
      const view = await renderTopic({
        selectedTopic: targetTopic,
        topicDetail: stage === 'cold' ? null : targetTopic,
        readingEntry: entry
      });
      const titleStyle = view.getByText(targetTopic.title).props.style;
      expect(view.getByTestId('topic-author')).toBeVisible();
      const progress = stage === 'positioning' ? '正在定位阅读位置' : '正在加载正文';
      expect(mockStartSweep).toHaveBeenCalled();
      expect(view.getByLabelText(progress)).toBeVisible();
      expect(view.getByTestId('content-loading-placeholder')).toHaveProp('accessibilityLabel', progress);
      expect(view.queryByText(progress)).toBeNull();
      expect(view.getAllByLabelText(progress, { includeHiddenElements: true })).toHaveLength(1);
      expect(view.getByText('linux.do · 开发调优')).toBeVisible();
      expect(view.queryByText('开发调优')).toBeNull();
      expect(view.queryByTestId('topic-detail-loaded')).toBeNull();
      await rerenderTopic(view, {
        topicDetail: targetTopic,
        readingEntry: { ...entry, ready: true, canShowTopic: true, canResolveTarget: true }
      });
      expect(view.getByText(targetTopic.title)).toHaveStyle(titleStyle);
      expect(view.getByTestId('topic-author')).toBeVisible();
      expect(view.queryByLabelText(progress)).toBeNull();
      expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
    }
  );

  function readingGateway(site: 'nodeseek' | 'linuxdo') {
    const unexpected = async () => {
      throw new Error('Unexpected reading probe transport');
    };
    return createReadGateway({
      ...inactiveReadingDependencies(),
      beforeRequest: async () => undefined,
      fetcher: unexpected,
      anonymousFetcher: unexpected,
      nodeSeekUserAgent: () => 'isolated-reading-probe',
      getVisibleContentSources: () => [site],
      readSessionRuntimeSnapshot: (source) => confirmedSessionSnapshot(source, `${source}:reading-probe`, 0)
    });
  }

  it.each(['', 'match'])(
    '[TOPIC-03] waits for the opening window on switching back from a jump (query: %s)',
    async (query) => {
      const row = (floor: number) =>
        createTestReply(floor, 'reader', floor === 2 || floor === 86 ? '<p>match</p>' : '<p>other</p>', {
          commentId: floor + 100
        });
      const detail = prepareTopicContent({
        ...topicAt('linuxdo', '42'),
        contentHtml: '<p>body</p>',
        replies: [row(2)],
        replyHasMore: true,
        replyNextPage: 1,
        replyNextOffset: 1,
        replyCount: 85,
        replyCompleteness: 'complete'
      });
      const opening = Promise.withResolvers<void>();
      const gateway = readingGateway('linuxdo');
      const getReplies = jest.fn<typeof gateway.getReplies>(async ({ position, order }) => {
        const target = position.kind === 'target';
        const newest = order === 'newest';
        if (!target && !newest) await opening.promise;
        return prepareRepliesContent(
          {
            items: target ? [row(31), row(40)] : [row(newest ? 86 : 2)],
            currentPage: target ? 2 : newest ? 3 : 1,
            previousPage: target ? 1 : null,
            nextPage: target ? 3 : 2,
            hasMore: true,
            completeness: 'complete'
          },
          'linuxdo',
          detail.id
        );
      });
      let observation!: import('./ReadingProbe').ReadingObservation;
      const view = await render(
        <ReadingProbe
          observe={(value) => {
            observation = value;
          }}
          detail={detail}
          gateway={{ ...gateway, getTopic: async () => detail, getReplies }}
          list={React.createRef<FlashListRef<TopicListItem>>()}
        />,
        { wrapper: QueryTestWrapper }
      );
      await view.findByTestId('reply-floor-2');
      await actAndWait(() => observation.read.requestLocation({ kind: 'reply', target: { floor: 40 } }));
      await view.findByTestId('reply-floor-40');
      if (query) {
        await act(() => observation.session.commands.view.changeCommentQuery(query));
        await waitFor(() => expect(observation.session.state.debouncedCommentQuery).toBe(query));
      }
      await showNewestRepliesFirst(view);
      await view.findByTestId('reply-floor-86');
      await waitFor(() => expect(observation.read.readingEntry.command).toBeUndefined());
      mockScrollToIndex.mockClear();
      await pressLabels(view, '回复排序，当前倒序', '正序');
      await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(3));
      expect(mockScrollToIndex).not.toHaveBeenCalled();
      await act(() => opening.resolve());
      await view.findByTestId('reply-floor-2');
      await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
      expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: lastReplyListIndex(2) }));
    }
  );

  it.each([2, 12])('[TOPIC-03] positions the first reverse NodeSeek row after a %i-reply opening', async (count) => {
    const replies = Array.from({ length: count }, (_, i) =>
      createTestReply(i + 1, 'reader', '<p>reply</p>', { commentId: i + 101 })
    );
    const detail = prepareTopicContent({
      ...topic,
      source: 'nodeseek',
      id: 'reverse-' + count,
      contentHtml: '<p>body</p>',
      replies: replies.slice(0, 10),
      replyHasMore: count > 10,
      replyNextPage: count > 10 ? 2 : null,
      replyCount: count,
      replyCompleteness: 'complete'
    });
    const gateway = {
      ...readingGateway('nodeseek'),
      getTopic: async () => detail,
      getReplies: async () =>
        prepareRepliesContent(
          {
            items: replies.slice(count > 10 ? 10 : 0).reverse(),
            currentPage: count > 10 ? 2 : 1,
            nextPage: count > 10 ? 1 : null,
            hasMore: count > 10,
            completeness: 'complete'
          },
          'nodeseek',
          detail.id
        )
    };
    let controller!: ScreenRead;
    const view = await render(
      <ReadingProbe
        observe={({ read }) => {
          controller = read;
        }}
        detail={detail}
        gateway={gateway}
        list={React.createRef<FlashListRef<TopicListItem>>()}
      />,
      { wrapper: QueryTestWrapper }
    );
    await view.findByTestId('reply-floor-1');
    await showNewestRepliesFirst(view);
    await waitFor(() => expect(lastReplyListIndex(count)).toBeGreaterThan(-1));
    expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: lastReplyListIndex(count) }));
    expect(view.getByTestId('reply-floor-' + count)).toBeVisible();
    const floor = count - 1;
    await act(() => controller.refreshFromMenu('replies', { floor, commentId: 100 + floor, offset: 17 }));
    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(2));
    expect(mockScrollToIndex).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: lastReplyListIndex(floor), viewOffset: 17, animated: false })
    );
    await act(() => controller.refreshFromMenu('topic', { floor, commentId: 100 + floor, offset: 17 }));
    expect(await view.findByTestId('reply-floor-' + floor)).toBeVisible();
    expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
  });

  it.each(['cold', 'cached', 'partial', 'deleted'] as const)(
    '[TOPIC-01, TOPIC-03] waits for the confirmed %s resume window before scrolling and acknowledging',
    async (mode) => {
      const replies = (start: number, count: number) =>
        Array.from({ length: count }, (_, i) => createTestReply(start + i, 'reader', '<p>reply</p>'));
      const opening = mode === 'partial' || mode === 'deleted' ? replies(2, 19) : [];
      const detail = prepareTopicContent({
        ...topic,
        source: 'linuxdo',
        id: `reading-probe-${mode}`,
        contentHtml: '<p>probe opening</p>',
        replies: opening,
        replyHasMore: true,
        replyNextOffset: opening.length,
        replyNextPage: 1,
        replyCount: 199,
        replyCompleteness: 'partial'
      });
      const reading = createDiscourseReadingRuntime({
        onVerificationRequired: () => undefined,
        queryClient: appQueryClient,
        scope: () => `reading-probe-${mode}`,
        send: async () => undefined
      });
      const snapshot = { topicId: detail.id, lastReadPostNumber: 180, highestPostNumber: 200 };
      const observeReading = () => reading.observe([snapshot], reading.startRequest());
      let releaseWindow!: () => void;
      const window = new Promise<void>((resolve) => {
        releaseWindow = resolve;
      });
      const base = readingGateway('linuxdo');
      const getReplies = jest.fn<typeof base.getReplies>(async () => {
        await window;
        return prepareRepliesContent(
          {
            items: replies(171, 30).filter((row) => mode !== 'deleted' || row.floor !== 181),
            hasMore: false,
            nextPage: null,
            nextOffset: null,
            previousPage: 5,
            previousOffset: 139,
            currentPage: 6,
            currentOffset: 169,
            streamEndOffset: 199,
            completeness: 'complete',
            totalCount: detail.replyCount
          },
          'linuxdo',
          detail.id
        );
      });
      const gateway = {
        ...base,
        reading,
        getTopic: async () => {
          observeReading();
          return detail;
        },
        getTopicReading: async () => {
          observeReading();
          return snapshot;
        },
        getReplies
      };
      const queryKey = forumQueryKeys.topic(gateway.getReadPlan('linuxdo', 'topic'), detail.id);
      if (mode === 'cached') {
        observeReading();
        appQueryClient.setQueryData(queryKey, detail);
      }
      const list = React.createRef<FlashListRef<TopicListItem>>();
      const view = await render(<ReadingProbe detail={detail} gateway={gateway} list={list} />, {
        wrapper: QueryTestWrapper
      });
      try {
        await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(1));
        expect(mockScrollToIndex).not.toHaveBeenCalled();
        expect(view.queryByTestId('topic-detail-loaded')).toBeNull();
        expect(getReplies.mock.calls[0][0].position).toEqual({
          kind: 'target',
          target: { floor: 181, readingResume: true }
        });
        await act(async () => releaseWindow());
        expect(await view.findByTestId('topic-detail-loaded')).toBeVisible();
        expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
        expect(mockScrollToIndex).toHaveBeenCalledWith(
          expect.objectContaining({ index: lastReplyListIndex(mode === 'deleted' ? 182 : 181), animated: false })
        );
      } finally {
        releaseWindow();
        await view.unmount();
        reading.dispose();
        await appQueryClient.cancelQueries({ queryKey });
        appQueryClient.removeQueries({ queryKey });
      }
    }
  );

  it('does not jump again when a settled reader remounts its list (TOPIC-03)', async () => {
    const tree = (screenKey: string, request: number) => (
      <TopicScreenHarness screenKey={screenKey} targetReply={{ floor: 3 }} targetReplyRequestId={request} />
    );
    const view = await render(tree('first', 1));
    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
    await view.rerender(tree('second', 1));
    expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    expect(lastFlashListProps.initialScrollIndex).toBeUndefined();
    await view.rerender(tree('second', 2));
    expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
    expectJumpToFloor(3);
  });

  it.each(['opening', 'reply'] as const)(
    'draws a cached %s at its native starting row without a loading cover',
    async (target) => {
      mockFlashListLayoutReady = false;
      try {
        const view = await renderTopic({ targetReply: target === 'reply' ? { floor: 3 } : undefined });
        expectNoLabels(view, '正在加载正文', '正在定位阅读位置');
        if (target === 'reply') expect(lastFlashListProps.initialScrollIndex).toBe(lastReplyListIndex(3));
        expect(mockScrollToIndex).not.toHaveBeenCalled();
        await act(() => lastFlashListProps.onLoad({ elapsedTimeInMs: 10 }));
        expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
      } finally {
        mockFlashListLayoutReady = true;
      }
    }
  );

  it('waits for the list layout before applying the latest initial reply target', async () => {
    mockFlashListLayoutReady = false;
    try {
      const view = await renderTopic({ targetReply: { floor: 3 }, targetReplyRequestId: 1 });
      expect(mockScrollToIndex).not.toHaveBeenCalled();
      await rerenderTopic(view, { targetReply: { floor: 2 }, targetReplyRequestId: 2 });
      expect(mockScrollToIndex).not.toHaveBeenCalled();
      await act(() => lastFlashListProps.onLoad({ elapsedTimeInMs: 12 }));
      expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
      expect(mockScrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: lastReplyListIndex(2) }));
      await act(() => lastFlashListProps.onLoad({ elapsedTimeInMs: 12 }));
      expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    } finally {
      mockFlashListLayoutReady = true;
    }
  });

  it('locates an already visible route target once at its unfiltered row index', async () => {
    const view = await renderTopic();
    await pressLabels(view, '只看楼主');
    expect(lastReplyListIndex(2)).toBe(-1);
    await rerenderTopic(view, { targetReply: { floor: 3 }, targetReplyRequestId: 2 });
    expectLabels(view, '全部，已选择');
    expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    expectJumpToFloor(3);
  });

  it('rejects a late measurement in the same batch as a new search', async () => {
    const renderer = spyOnReplyItem();
    let measured = false;
    mockGetLayout.mockImplementation((index) => ({
      x: 0,
      y: index * 900,
      width: 320,
      height: 900,
      isHeightMeasured: measured
    }));
    try {
      const view = await renderTopic({ targetReply: { floor: 3 } });
      expectJumpToFloor(3);
      expect(replyHighlight(view, 3)).toBeUndefined();
      const input = view.getByLabelText('评论内查找');
      await act(() => {
        input.props.onChangeText('needle');
        measured = true;
        lastFlashListProps.onContentSizeChange(320, 10000);
      });
      expect(replyHighlight(view, 3)).toBeUndefined();
    } finally {
      renderer.mockRestore();
    }
  });

  it('keeps new filters after a missing floor request has finished', async () => {
    const replies = [...sourceReplies, { ...sourceReplies[0], floor: 10, replyTarget: { floor: 181 } }];
    const selected = { ...topic, source: 'nodeseek' as const, replies, replyCount: 250 };
    const locate = jest.fn(async (_target: ReplyLocationTarget) => 'failed');
    const view = await renderTopic({ topicDetail: selected, topicReplies: replies, onLocateReply: locate });
    await fireEvent.press(view.getByRole('link', { name: '定位回复目标，第 181 楼' }));
    expect(locate).toHaveBeenCalledWith({ floor: 181 });
    await fireEvent.changeText(view.getByLabelText('评论内查找'), '新的查找词');
    expect(view.getByLabelText('评论内查找').props.value).toBe('新的查找词');
  });

  it.each(['none', 'drag', 'query', 'filter'])('keeps a late reply location subordinate to %s', async (action) => {
    const targetWindow = Promise.withResolvers<string>();
    const locateReply = jest.fn(() => targetWindow.promise);
    const cancelReplyLocation = jest.fn();
    const replies: Reply[] = [...sourceReplies, { ...sourceReplies[0], floor: 10, replyTarget: { floor: 181 } }];
    const lateTarget: Reply = { ...sourceReplies[0], floor: 181, contentHtml: '<p>late target</p>' };
    const targetTopic: TopicDetail = {
      ...topicAt('nodeseek', 'late-location-after-drag', 'https://www.nodeseek.com/post-101-1'),
      replies,
      replyCount: 250
    };
    const tree = (items: Reply[]) => (
      <TopicScreenHarness
        topicDetail={targetTopic}
        topicReplies={items}
        onLocateReply={locateReply}
        onCancelReplyLocation={cancelReplyLocation}
      />
    );
    const renderer = spyOnReplyItem();
    try {
      const view = await render(tree(replies));
      await fireEvent.press(replyTargetLink(view, 181));
      expect(locateReply).toHaveBeenCalledTimes(1);
      expect(mockScrollToIndex).not.toHaveBeenCalled();
      expect(lastFlashListProps.pointerEvents).toBe('auto');
      if (action === 'drag') await act(() => dragReplies(900, 1200));
      if (action === 'query') await fireEvent.changeText(view.getByLabelText('评论内查找'), 'late target');
      if (action === 'filter') await pressLabels(view, '只看楼主');
      if (action === 'drag') expect(cancelReplyLocation).toHaveBeenCalledTimes(1);
      await actResolveAndWait(targetWindow, () => targetWindow.promise, 'completed');
      await view.rerender(tree([...replies, lateTarget]));
      await act(() => {
        lastFlashListProps.onContentSizeChange(320, 10000);
        lastFlashListProps.onScroll(mockReplyListScrollEvent(1400));
      });
      if (action === 'query') expect(view.getByLabelText('评论内查找').props.value).toBe('late target');
      if (action === 'filter') expectLabels(view, '只看楼主，已选择');
      expect(mockScrollToIndex).toHaveBeenCalledTimes(action === 'none' ? 1 : 0);
      expect(mockScrollToOffset).not.toHaveBeenCalled();
      if (action !== 'none') {
        expect(replyHighlight(view, 181)).toBeUndefined();
        if (action === 'query') await fireEvent.changeText(view.getByLabelText('评论内查找'), '');
        if (action === 'filter') await pressLabels(view, '全部');
        await fireEvent.press(await waitFor(() => replyTargetLink(view, 181)));
        expect(locateReply).toHaveBeenCalledTimes(2);
        expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
      }
      expectJumpToFloor(181);
    } finally {
      renderer.mockRestore();
      targetWindow.resolve('completed');
      await targetWindow.promise;
    }
  });

  it.each(['opening', 'compact reply', 'split reply'])(
    'restores the same content position after leaving and reopening a tall %s',
    async (content) => {
      jest.useFakeTimers({ doNotFake: ['performance'] });
      let clock = 0;
      const reading = createDiscourseReadingRuntime({
        onVerificationRequired: () => undefined,
        queryClient: new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } }),
        scope: () => 'reading-position',
        send: async () => undefined,
        now: () => clock
      });
      const imageHtml = '<p>tall image caption<br><img src="https://images.invalid/tall.png"></p>';
      const bodyHtml = content === 'split reply' ? `<p>before image</p><pre>code</pre>${imageHtml}` : imageHtml;
      const replies = [
        { ...sourceReplies[0], floor: 2, contentHtml: bodyHtml },
        { ...sourceReplies[1], floor: 3 },
        { ...sourceReplies[2], floor: 4 }
      ];
      const tallTopic: TopicDetail = {
        ...topicAt('linuxdo', '76291', 'https://linux.do/t/76291'),
        contentHtml: content === 'opening' ? bodyHtml : '<p>opening</p>',
        replies
      };
      let targetIndex = -1;
      let headerHeight = 128;
      let nativeOffset = 0;
      const layouts = replyLayouts((index) => (index === targetIndex ? 1800 : 240));
      mockGetLayout.mockImplementation((index) => layouts()[index]);
      mockGetFirstItemOffset.mockImplementation(() => headerHeight);
      try {
        const view = await renderTopic({ topicDetail: tallTopic, topicReplies: replies, readingRuntime: reading });
        const floor = content === 'opening' ? 1 : 2;
        const items = currentRows();
        const candidates = items.flatMap((item, index) => (topicListReadingFloor(item) === floor ? [index] : []));
        targetIndex = candidates.at(-1)!;
        expect(items[targetIndex].type).toBe(
          content === 'opening' ? 'topicContent' : content === 'split reply' ? 'replyContent' : 'reply'
        );
        if (content === 'split reply') expect(candidates.length).toBeGreaterThan(1);
        const stoppedOffset = headerHeight + layouts()[targetIndex].y + 520;
        await act(async () => {
          reportVisibleIndices(items, targetIndex);
          lastFlashListProps.onScroll(uncorrectedScroll(stoppedOffset));
          clock += 1000;
          await jest.advanceTimersByTimeAsync(1000);
        });
        const anchor = reading.state()[tallTopic.id]?.anchor;
        expect(anchor).toEqual(expect.objectContaining({ floor, rowKey: items[targetIndex].key, offset: 520 }));
        await view.unmount();
        reading.dispose();
        jest.useRealTimers();

        // A new route may have a different header height; only the content-relative offset survives.
        headerHeight = 236;
        mockScrollToIndex.mockClear();
        const location: TopicLocationTarget =
          floor === 1 ? { kind: 'opening' } : { kind: 'reply', target: { floor, readingResume: true } };
        const reopened = await renderTopic({
          topicDetail: tallTopic,
          topicReplies: replies,
          location,
          readingEntry: { ...pendingReadingEntry(location), anchor }
        });
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
        const manager = Object.assign(
          replyScrollManager(layouts, () => nativeOffset, headerHeight),
          {
            updateScrollOffset: noop,
            computeVisibleIndices: () => ({ startIndex: targetIndex, endIndex: targetIndex })
          }
        );
        const { hook } = await mountScroller(manager, {
          scrollTo: ({ y }) => {
            nativeOffset = Math.max(0, Math.min(manager.getMaxScrollOffset(), y));
          }
        });
        const command = mockScrollToIndex.mock.calls[0][0] as Parameters<
          typeof hook.result.current.handlerMethods.scrollToIndex
        >[0];
        await act(async () => hook.result.current.handlerMethods.scrollToIndex(command));
        expect(headerHeight + layouts()[targetIndex].y - nativeOffset).toBe(-520);
        await reopened.unmount();
        await hook.unmount();
      } finally {
        reading.dispose();
        mockGetLayout.mockReset();
        mockGetFirstItemOffset.mockReset();
        jest.useRealTimers();
      }
    }
  );

  it.each(['target', 'order', 'target-late-measurement', 'target-layout-before-ack', 'target-ack-before-layout'])(
    'keeps a reply header visible after cold and warm %s navigation',
    async (navigation) => {
      const replies = [
        { ...sourceReplies[0], contentHtml: '<p>short text<br><img src="https://example.com/tall.png"></p>' },
        { ...sourceReplies[1], replyTarget: { floor: 1 } },
        sourceReplies[2]
      ];
      const tallTopic: TopicDetail = { ...topicAt('nodeseek', '856117'), replies };
      let targetIndex = 0;
      let targetHeight = 240;
      let prefixHeight = 800;
      let resizeBeforeRelease = false;
      let deferNativeAck = false;
      let pendingNativeTarget = 0;
      let offset = 0;
      let nativeOffset = 0;
      let timestamp = 0;
      const layouts = replyLayouts(
        (index) => (index === targetIndex ? targetHeight : index === 0 ? prefixHeight : 800),
        false
      );
      const manager = Object.assign(
        replyScrollManager(layouts, () => offset),
        {
          updateScrollOffset: (value: number) => {
            offset = value;
          },
          computeVisibleIndices: () => {
            const visible = layouts().flatMap((layout, index) =>
              layout.y + layout.height > offset && layout.y < offset + 800 ? [index] : []
            );
            return { startIndex: visible[0] ?? -1, endIndex: visible.at(-1) ?? -1 };
          }
        }
      );
      const nativeScrollTo = ({ y, animated }: { y: number; animated?: boolean }) => {
        if (animated && deferNativeAck) {
          pendingNativeTarget = y;
          return;
        }
        nativeOffset = Math.max(0, Math.min(manager.getMaxScrollOffset(), y));
        if (hook.result.current.acceptScrollOffset(nativeOffset, ++timestamp, manager.getMaxScrollOffset())) {
          offset = nativeOffset;
          hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        }
        if (animated && resizeBeforeRelease) {
          resizeBeforeRelease = false;
          prefixHeight -= 600;
          hook.result.current.applyOffsetCorrection();
        }
      };
      const { hook } = await mountScroller(manager, { scrollTo: nativeScrollTo }, (delta) => {
        nativeOffset += delta;
      });
      const view = await renderTopic({ topicDetail: tallTopic, topicReplies: replies });
      targetIndex = lastReplyListIndex(1);
      expect(lastFlashListItemTypes[targetIndex]).toBe('reply');
      for (const height of [240, 1800]) {
        targetHeight = height;
        prefixHeight = 800;
        resizeBeforeRelease = navigation === 'target-late-measurement' && height === 1800;
        deferNativeAck = navigation.startsWith('target-') && navigation.includes('ack') && height === 1800;
        mockScrollToIndex.mockClear();
        if (navigation !== 'order') {
          await fireEvent.press(view.getByRole('link', { name: '定位回复目标，第 1 楼' }));
        } else {
          await fireEvent.press(view.getByLabelText(`回复排序，当前${height === 240 ? '正序' : '倒序'}`));
          await fireEvent.press(view.getByLabelText(height === 240 ? '倒序' : '正序'));
        }
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
        const command = mockScrollToIndex.mock.calls[0][0] as Parameters<
          typeof hook.result.current.handlerMethods.scrollToIndex
        >[0];
        expect(command.index).toBe(targetIndex);
        await act(async () => {
          jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
          try {
            hook.result.current.handlerMethods.scrollToOffset({ offset: 0, animated: false });
            const scroll = hook.result.current.handlerMethods.scrollToIndex(command);
            if (deferNativeAck) {
              prefixHeight -= 600;
              if (navigation === 'target-ack-before-layout') nativeScrollTo({ y: pendingNativeTarget });
              hook.result.current.applyOffsetCorrection();
              nativeScrollTo({ y: pendingNativeTarget });
            }
            await jest.runAllTimersAsync();
            await scroll;
          } finally {
            jest.useRealTimers();
          }
        });
        const headerY = layouts()[targetIndex].y - nativeOffset;
        expect(headerY).toBeGreaterThanOrEqual(0);
        expect(headerY).toBeLessThan(800);
      }
    }
  );

  it.each([
    'late acknowledgement',
    'new target',
    'inactive route',
    'interrupted native scroll',
    'bottom clamp',
    'cached startup scroll',
    'already aligned',
    'projected position',
    'late row layout'
  ])('confirms only the current visible reply after %s', async (change) => {
    const renderer = spyOnReplyItem();
    jest.useFakeTimers({ doNotFake: ['performance'] });
    mockFlashListLayoutReady = false;
    const onViewportConfirmed = jest.fn();
    let nativeOffset = 0;
    let logicalOffset = 0;
    let pendingNativeTarget = 0;
    let timestamp = 0;
    let precedingHeightChange = 0;
    let targetMeasured = change !== 'late row layout';
    const cachedStartup = change === 'cached startup scroll';
    const shortTail = change === 'bottom clamp' || cachedStartup;
    const layouts = replyLayouts((index) =>
      !targetMeasured && index === lastReplyListIndex(2)
        ? 0
        : shortTail && index >= lastReplyListIndex(2)
          ? 100
          : 900 + (index === 0 ? precedingHeightChange : 0)
    );
    const tree = (floor: number, requestId: number, active = true) => (
      <TopicScreenHarness
        active={active}
        targetReply={{ floor, readingResume: change === 'projected position' }}
        targetReplyRequestId={requestId}
        readingEntry={pendingReadingEntry(
          { kind: 'reply', target: { floor, readingResume: change === 'projected position' } },
          onViewportConfirmed
        )}
      />
    );
    try {
      const view = await render(tree(2, 1));
      const manager = Object.assign(
        replyScrollManager(layouts, () => logicalOffset),
        {
          isInitialScrollComplete: !cachedStartup,
          getInitialScrollIndex: () => lastFlashListProps.initialScrollIndex,
          updateScrollOffset: (offset: number) => {
            logicalOffset = offset;
          },
          computeVisibleIndices: () => ({
            startIndex: layouts().findIndex((row) => row.y + row.height > logicalOffset),
            endIndex: layouts().findLastIndex((row) => row.y < logicalOffset + 800)
          })
        }
      );
      const { hook } = await mountScroller(manager, {
        scrollTo: ({ y }) => {
          pendingNativeTarget = y;
        }
      });
      mockGetLayout.mockImplementation((index) => layouts()[index]);
      mockGetFirstItemOffset.mockReturnValue(0);
      mockScrollToIndex.mockImplementation((command) =>
        hook.result.current.handlerMethods.scrollToIndex(
          command as Parameters<typeof hook.result.current.handlerMethods.scrollToIndex>[0]
        )
      );
      if (change === 'already aligned') {
        await act(() => {
          nativeOffset = layouts()[lastReplyListIndex(2)].y;
          logicalOffset = nativeOffset;
          hook.result.current.acceptScrollOffset(nativeOffset, ++timestamp, manager.getMaxScrollOffset());
          lastFlashListProps.onScroll(uncorrectedScroll(nativeOffset));
        });
      }
      if (cachedStartup) await act(() => hook.result.current.applyInitialScrollIndex());
      await act(() => lastFlashListProps.onLoad({ elapsedTimeInMs: 0 }));
      const issuedTarget = pendingNativeTarget;
      if (cachedStartup) await act(() => hook.result.current.applyInitialScrollIndex());
      if (change === 'already aligned') {
        expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
        await view.rerender(tree(2, 2));
        expect(onViewportConfirmed).toHaveBeenCalledTimes(2);
        expect(layouts()[lastReplyListIndex(2)].y - nativeOffset).toBe(0);
        await view.unmount();
        await hook.unmount();
        return;
      }
      if (change === 'new target') await view.rerender(tree(3, 2));
      if (change === 'inactive route' || change === 'interrupted native scroll') await view.rerender(tree(2, 1, false));
      await actAndWait(() => jest.advanceTimersByTimeAsync(1000));
      if (change === 'interrupted native scroll') {
        pendingNativeTarget = 0;
        await view.rerender(tree(2, 1));
        expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
        await actAndWait(() => jest.advanceTimersByTimeAsync(1000));
      }
      const floor = change === 'new target' ? 3 : 2;
      const targetIndex = lastReplyListIndex(floor);
      if (change === 'projected position') {
        await act(() => {
          precedingHeightChange = 1000;
          nativeOffset = pendingNativeTarget;
          if (hook.result.current.acceptScrollOffset(nativeOffset, ++timestamp, manager.getMaxScrollOffset())) {
            logicalOffset = nativeOffset;
            hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
            lastFlashListProps.onScroll(uncorrectedScroll(nativeOffset));
          }
          hook.result.current.applyOffsetCorrection();
        });
        expect(pendingNativeTarget).toBe(layouts()[targetIndex].y);
      }
      expect(layouts()[targetIndex].y - nativeOffset).toBeGreaterThanOrEqual(800);
      expect(onViewportConfirmed).not.toHaveBeenCalled();
      expect(replyHighlight(view, floor)).toBeUndefined();
      await act(() => {
        // The native bounds include the footer, while the index command clamps to the data rows.
        const nativeMax = manager.getMaxScrollOffset() + (cachedStartup ? 800 : 0);
        nativeOffset = Math.max(0, Math.min(nativeMax, cachedStartup ? issuedTarget : pendingNativeTarget));
        if (hook.result.current.acceptScrollOffset(nativeOffset, ++timestamp, nativeMax)) {
          logicalOffset = nativeOffset;
          lastFlashListProps.onScroll(uncorrectedScroll(nativeOffset));
        }
      });
      const headerY = layouts()[targetIndex].y - nativeOffset;
      expect(headerY).toBeGreaterThanOrEqual(0);
      expect(headerY).toBeLessThan(800);
      if (shortTail) expect(headerY).toBeGreaterThan(0);
      if (change === 'late row layout') {
        expect(onViewportConfirmed).not.toHaveBeenCalled();
        await act(() => {
          targetMeasured = true;
          lastFlashListProps.onContentSizeChange(320, layouts().at(-1)!.y + layouts().at(-1)!.height);
        });
      }
      expect(onViewportConfirmed).toHaveBeenCalledTimes(change === 'inactive route' ? 0 : 1);
      if (change === 'inactive route') {
        await view.rerender(tree(2, 1));
        expectCalledOnce({ onViewportConfirmed, mockScrollToIndex });
      }
      if (change !== 'inactive route' && change !== 'projected position')
        expect(replyHighlight(view, floor)).toBeTruthy();
      await view.unmount();
      await hook.unmount();
    } finally {
      renderer.mockRestore();
      mockScrollToIndex.mockReset();
      mockGetLayout.mockReset();
      mockGetFirstItemOffset.mockReset();
      mockFlashListLayoutReady = true;
      jest.useRealTimers();
    }
  });

  it.each([0, 1400])(
    'confirms a visible reply after its first real measurement with %i dp of opening growth',
    async (growth) => {
      const { location, entry, onViewportConfirmed } = prepareReplyResume();
      const detail: TopicDetail = { ...topic, source: 'linuxdo', contentHtml: '<p>Opening before the target</p>' };
      try {
        const view = await renderTopic({
          topicDetail: detail,
          topicReplies: [sourceReplies[1]],
          location,
          readingEntry: entry
        });
        const items = currentRows();
        const index = lastReplyListIndex(2);
        const initial = {
          data: items.slice(0, 1),
          keyExtractor: topicListItemKey,
          getItemType: topicListItemType,
          renderItem: () => null
        };
        const manager = layoutRows(initial, { width: 320, height: 800 }, 192);
        expect(manager.getIsFirstLayoutComplete()).toBe(true);
        manager.isFirstPaintOnUiComplete = true;
        manager.updateProps({ ...initial, data: items });
        manager.processDataUpdate();
        mockGetLayout.mockImplementation((row) => manager.tryGetLayout(row));
        const estimate = manager.getLayout(index);
        expect(estimate.height).toBeGreaterThan(0);
        expect(estimate.isHeightMeasured).toBeFalsy();
        const viewportHeight = Math.ceil(estimate.y) + 100;
        await loadReplyViewport(viewportHeight);
        expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index }));
        expect(onViewportConfirmed).not.toHaveBeenCalled();

        const measured = items.map((item, row) => ({
          index: row,
          dimensions: {
            width: 320,
            height: manager.getLayout(row).height + (item.type === 'topicContent' ? growth : 0)
          }
        }));
        manager.modifyChildrenLayout(measured, items.length);
        expect(manager.getLayout(index).isHeightMeasured).toBe(true);
        await act(() => lastFlashListProps.onCommitLayoutEffect());
        if (growth) {
          expect(manager.getLayout(index).y).toBeGreaterThan(viewportHeight);
          expect(onViewportConfirmed).not.toHaveBeenCalled();
          await scrollReplies(manager.getLayout(index).y);
        }
        expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
        await view.unmount();
      } finally {
        mockScrollToIndex.mockReset();
        mockGetLayout.mockReset();
        mockFlashListLayoutReady = true;
      }
    }
  );

  it.each(['replaced', 'removed'] as const)(
    'settles a pending resume when its row is %s during refresh',
    async (change) => {
      const { location, entry } = prepareReplyResume();
      const view = await renderTopic({ location, readingEntry: entry });
      await loadReplyViewport(700);
      expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
      const next =
        change === 'removed'
          ? []
          : sourceReplies.map((reply) => (reply.floor === 2 ? { ...reply, commentId: 202 } : reply));
      await rerenderTopic(view, { location, readingEntry: entry, topicReplies: next });
      if (change === 'removed') {
        expect(entry.failed).toHaveBeenCalledTimes(1);
      } else {
        expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
        const index = lastReplyListIndex(2);
        await scrollReplies(index * 900);
        expect(entry.onViewportConfirmed).toHaveBeenCalledTimes(1);
      }
    }
  );

  function prepareReplyResume() {
    mockFlashListLayoutReady = false;
    mockScrollToIndex.mockImplementation(() => undefined);
    const onViewportConfirmed = jest.fn();
    const location: TopicLocationTarget = { kind: 'reply', target: { floor: 2, readingResume: true } };
    return { location, onViewportConfirmed, entry: pendingReadingEntry(location, onViewportConfirmed) };
  }

  async function resumeSecondReply(offset: number, viewportHeight: number) {
    let now = 0;
    const reading = createDiscourseReadingRuntime({
      queryClient: new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } }),
      scope: () => 'reading-resume',
      now: () => now,
      onVerificationRequired: () => undefined,
      send: async () => undefined
    });
    const detail = { ...topic, source: 'linuxdo' as const };
    const first = await renderTopic({ topicDetail: detail, readingRuntime: reading });
    const index = lastReplyListIndex(2);
    await act(() => {
      reportVisibleIndices(currentRows(), index);
      lastFlashListProps.onScroll(mockReplyListScrollEvent(mockGetLayout(index)!.y + mockGetFirstItemOffset()));
    });
    now += 1200;
    await first.unmount();
    const saved = reading.state()[detail.id]?.anchor;
    expect(saved?.floor).toBe(2);
    const anchor = { ...saved!, offset };
    reading.dispose();
    const { location, onViewportConfirmed, entry } = prepareReplyResume();
    const view = await renderTopic({ topicDetail: detail, location, readingEntry: { ...entry, anchor } });
    await loadReplyViewport(viewportHeight);
    return { index, onViewportConfirmed, view };
  }
  it('finishes a resume at the native pixel boundary of a reply', async () => {
    mockGetFirstItemOffset.mockReturnValue(17.904762268066406);
    mockGetLayout.mockReturnValue({
      x: 0,
      y: 1787.047619047619,
      width: 320,
      height: 240.38095238095238,
      isHeightMeasured: true
    });
    const round = jest
      .spyOn(PixelRatio, 'roundToNearestPixel')
      .mockImplementation((value) => Math.round(value * 2.625) / 2.625);
    try {
      const { onViewportConfirmed, view } = await resumeSecondReply(240.380940391904, 798.09521484375);
      expect(onViewportConfirmed).not.toHaveBeenCalled();
      await scrollReplies(2046.3333740234375);
      expect(onViewportConfirmed).not.toHaveBeenCalled();
      await scrollReplies(2045.3333740234375);
      expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
      await view.unmount();
    } finally {
      round.mockRestore();
    }
  });

  it('repositions a saved reading offset when the reply measures shorter', async () => {
    mockGetFirstItemOffset.mockReturnValue(0);
    const layout = { x: 0, y: 1200, width: 320, height: 240, isHeightMeasured: true };
    mockGetLayout.mockImplementation(() => layout);
    const { index, onViewportConfirmed, view } = await resumeSecondReply(210, 780);
    expect(mockScrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index, viewOffset: 210 }));
    layout.height = 140;
    await scrollReplies(1410);
    expect(onViewportConfirmed).not.toHaveBeenCalled();
    expect(mockScrollToIndex).toHaveBeenLastCalledWith({ animated: false, index, viewPosition: 0, viewOffset: 139 });
    await scrollReplies(1410);
    expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
    expect(onViewportConfirmed).not.toHaveBeenCalled();
    await scrollReplies(1339);
    expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it('confirms an opening at native zero without another scroll event', async () => {
    const onViewportConfirmed = jest.fn();
    mockScrollToIndex.mockImplementation(() => undefined);
    const view = await renderTopic({
      location: { kind: 'opening' },
      readingEntry: pendingReadingEntry({ kind: 'opening' }, onViewportConfirmed)
    });
    expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0, animated: false }));
    expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it('waits for the native zero acknowledgement when opening from a scrolled position', async () => {
    const view = await renderTopic();
    await scrollReplies(900);
    mockScrollToIndex.mockImplementation(() => undefined);
    const onViewportConfirmed = jest.fn();
    await rerenderTopic(view, {
      location: { kind: 'opening' },
      readingEntry: pendingReadingEntry({ kind: 'opening' }, onViewportConfirmed)
    });
    expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0, animated: false }));
    expect(onViewportConfirmed).not.toHaveBeenCalled();
    await scrollReplies(0);
    expect(onViewportConfirmed).toHaveBeenCalledTimes(1);
  });

  it.each([
    'overlapping acknowledgements',
    'rounded boundary',
    'zero boundary',
    'opening before correction acknowledgement'
  ])('preserves content through native layout commits (%s)', async (eventOrder) => {
    const data = [{ key: 'before' }, { key: 'target' }, { key: 'tail' }];
    let beforeHeight = eventOrder === 'zero boundary' ? 200 : 1000;
    let logicalOffset = eventOrder === 'zero boundary' ? 0 : 1000;
    let nativeOffset = logicalOffset;
    let viewportHeight = 1000;
    let timestamp = 0;
    let anchorDelta = 0;
    let mountedAnchorDelta = 0;
    let mountedRequestId = 0;
    const acknowledgements: { offset: number; timestamp: number; maxOffset: number; requestId: number }[] = [];
    const nativeScroll = jest.fn<(options: { y: number; animated?: boolean }) => void>();
    const layouts = () => [
      { x: 0, y: 0, width: 320, height: beforeHeight },
      { x: 0, y: beforeHeight, width: 320, height: 400 },
      { x: 0, y: beforeHeight + 400, width: 320, height: 600 }
    ];
    const manager = {
      props: {
        data,
        horizontal: false,
        maintainVisibleContentPosition: {
          shouldAnchorItem: (_: unknown, index: number) => index > 0
        }
      },
      firstItemOffset: 0,
      getDataLength: () => data.length,
      getDataKey: (index: number) => data[index].key,
      getLayout: (index: number) => layouts()[index],
      getWindowSize: () => ({ width: 320, height: viewportHeight }),
      getIsFirstLayoutComplete: () => true,
      shouldMaintainVisibleContentPosition: () => true,
      hasStableDataKeys: () => true,
      getAbsoluteLastScrollOffset: () => logicalOffset,
      getLastScrollOffset: () => logicalOffset,
      getMaxScrollOffset: () => beforeHeight + 1000 - viewportHeight,
      updateScrollOffset: (value: number) => {
        logicalOffset = value;
      },
      setOffsetProjectionEnabled: () => undefined,
      computeVisibleIndices: () => {
        const visible = layouts().flatMap((layout, index) =>
          layout.y + layout.height > logicalOffset && layout.y < logicalOffset + viewportHeight ? [index] : []
        );
        return { startIndex: visible[0], endIndex: visible.at(-1) };
      }
    };
    const { hook, nativeAnchor } = await mountScroller(manager, { scrollTo: nativeScroll }, (delta) => {
      anchorDelta += delta;
    });
    const commitLayout = (height: number) => {
      beforeHeight = height;
      hook.result.current.applyOffsetCorrection();
      hook.result.current.onContentSizeChange(320, beforeHeight + 1000);
      // ReactScrollView clamps to the mounted content bounds before MVCP runs.
      const maxOffset = PixelRatio.roundToNearestPixel(manager.getMaxScrollOffset());
      const commitOffset = (next: number, requestId: number) => {
        if (next !== nativeOffset || requestId !== mountedRequestId) {
          nativeOffset = next;
          acknowledgements.push({ offset: next, maxOffset, timestamp: ++timestamp, requestId });
          mountedRequestId = requestId;
        }
      };
      commitOffset(Math.max(0, Math.min(maxOffset, nativeOffset)), mountedRequestId);
      commitOffset(
        Math.max(0, Math.min(maxOffset, nativeOffset + anchorDelta - mountedAnchorDelta)),
        nativeAnchor.requestId
      );
      mountedAnchorDelta = anchorDelta;
    };
    const deliverAcknowledgements = () => {
      for (const event of acknowledgements.splice(0)) {
        if (
          hook.result.current.acceptScrollOffset(
            event.offset,
            event.timestamp,
            event.maxOffset,
            nativeAnchor.stamp(event.requestId)
          )
        ) {
          logicalOffset = event.offset;
          hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        }
      }
    };
    const acceptNativeOffset = (requestId?: number) =>
      hook.result.current.acceptScrollOffset(
        nativeOffset,
        ++timestamp,
        manager.getMaxScrollOffset(),
        nativeAnchor.stamp(requestId)
      );
    acceptNativeOffset(0);
    hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
    if (eventOrder === 'opening before correction acknowledgement') {
      expect(acceptNativeOffset(0)).toBe(true);
      beforeHeight += 300;
      hook.result.current.applyOffsetCorrection();
      expect(anchorDelta).toBe(300);
      const target = 0;
      hook.result.current.handlerMethods.scrollToOffset({ offset: target, animated: false });
      expect(nativeScroll).toHaveBeenLastCalledWith(expect.objectContaining({ y: target, animated: false }));
      nativeOffset = target;
      if (acceptNativeOffset(0)) {
        logicalOffset = nativeOffset;
      }
      nativeScroll.mockClear();
      nativeOffset += anchorDelta;
      acceptNativeOffset();
      expect(nativeScroll).toHaveBeenLastCalledWith(expect.objectContaining({ y: target, animated: false }));
      nativeOffset = nativeScroll.mock.calls.at(-1)![0].y;
      expect(acceptNativeOffset()).toBe(true);
      logicalOffset = nativeOffset;
      expect(nativeOffset).toBe(target);
      expect(hook.result.current.getPendingScroll()).toBeUndefined();
      return;
    }
    if (eventOrder === 'zero boundary') {
      commitLayout(0);
      expect(acknowledgements).toHaveLength(1);
      expect(acknowledgements[0].offset).toBe(0);
      deliverAcknowledgements();
      expect(hook.result.current.getPendingScroll()).toBeUndefined();
      commitLayout(1000);
      deliverAcknowledgements();
      expect(nativeOffset).toBe(1000);
    } else {
      commitLayout(2000);
      if (eventOrder === 'rounded boundary') {
        deliverAcknowledgements();
        viewportHeight = 1799.8;
      }
      commitLayout(3000);
      deliverAcknowledgements();
      expect(beforeHeight - nativeOffset).toBe(eventOrder === 'rounded boundary' ? 800 : 0);
    }
    expect(logicalOffset).toBeCloseTo(nativeOffset);
    expect(hook.result.current.getPendingScroll()).toBeUndefined();
    expect(nativeScroll).not.toHaveBeenCalled();
  });

  it.each([
    'new offset',
    'reader drag',
    'late momentum',
    'projection move',
    'projection removal',
    'pending move',
    'content size move',
    'command clamp before size',
    'command clamp after size',
    'pending removal',
    'ack removal'
  ])('keeps the current target owner through asynchronous layout: %s', async (change) => {
    let data = Array.from({ length: 10 }, (_, index) => ({ key: `reply-${index}` }));
    let offset = 0;
    const nativeScroll = jest.fn<(options: { y: number; animated?: boolean }) => void>();
    const nativeEnd = jest.fn();
    const nativeCorrection = jest.fn();
    const manager = {
      get props() {
        return { data, horizontal: false };
      },
      firstItemOffset: 0,
      getDataLength: () => data.length,
      getDataKey: (index: number) => data[index].key,
      getLayout: (index: number) => {
        if (!data[index]) throw new Error('layout index is out of bounds');
        return { x: 0, y: index * 400, width: 320, height: 400 };
      },
      getIsFirstLayoutComplete: () => true,
      shouldMaintainVisibleContentPosition: () => true,
      hasStableDataKeys: () => true,
      getWindowSize: () => ({ width: 320, height: 800 }),
      getAbsoluteLastScrollOffset: () => offset,
      getLastScrollOffset: () => offset,
      getMaxScrollOffset: () => Math.max(0, data.length * 400 - 800),
      updateScrollOffset: (value: number) => {
        if (value === offset) return;
        offset = value;
        return true;
      },
      setOffsetProjectionEnabled: jest.fn(),
      setScrollDirection: () => undefined,
      getEngagedIndices: () => [],
      computeVisibleIndices: () => ({ startIndex: Math.floor(offset / 400), endIndex: Math.floor(offset / 400) })
    };
    const { hook } = await mountScroller(manager, { scrollTo: nativeScroll, scrollToEnd: nativeEnd }, nativeCorrection);
    let scroll: Promise<void>;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await act(() => {
        scroll = hook.result.current.handlerMethods.scrollToIndex({ index: 8, animated: true, viewPosition: 0 });
      });
      expect(nativeScroll).not.toHaveBeenCalled();
      if (change === 'new offset' || change === 'reader drag') {
        await act(() => {
          if (change === 'new offset') hook.result.current.handlerMethods.scrollToOffset({ offset: 40 });
          else {
            expect(hook.result.current.beginScrollInteraction('drag', 1)).toBe(true);
            offset = 40;
          }
          data = data.slice(0, 2);
          hook.result.current.applyOffsetCorrection();
        });
        expect(offset).toBe(40);
        expect(nativeScroll).toHaveBeenCalledTimes(change === 'new offset' ? 1 : 0);
      } else {
        await act(() => {
          if (change === 'late momentum') expect(hook.result.current.beginScrollInteraction('momentum', 1)).toBe(false);
          if (change === 'projection move') data = [{ key: 'prepended' }, ...data];
          if (change === 'projection removal') data = data.slice(0, 2);
          // Real updates queue a callback until a layout commit, unlike a synchronous no-op manager.
          for (let commit = 0; commit < 12; commit++) hook.result.current.applyOffsetCorrection();
        });
        if (change === 'projection removal') {
          expect(nativeScroll).toHaveBeenLastCalledWith(expect.objectContaining({ y: 0, animated: false }));
        } else {
          expect(nativeScroll).toHaveBeenLastCalledWith(
            expect.objectContaining({ y: change === 'projection move' ? 3600 : 3200, animated: true })
          );
          if (change === 'pending move' || change === 'content size move') {
            data = [{ key: 'prepended' }, ...data];
            await act(() => {
              if (change === 'content size move') hook.result.current.onContentSizeChange(320, data.length * 400);
              else hook.result.current.applyOffsetCorrection();
            });
            expect(nativeScroll).toHaveBeenLastCalledWith(expect.objectContaining({ y: 3600, animated: true }));
          }
          if (change === 'pending removal' || change === 'ack removal') {
            expect(hook.result.current.acceptScrollOffset(1200, 1, manager.getMaxScrollOffset())).toBe(true);
            manager.updateScrollOffset(1200);
            const previousOffset = manager.getAbsoluteLastScrollOffset();
            const commandCount = nativeScroll.mock.calls.length;
            data = data.filter((item) => item.key !== 'reply-8');
            await act(() => {
              if (change === 'ack removal')
                expect(hook.result.current.acceptScrollOffset(1600, 2, manager.getMaxScrollOffset())).toBe(false);
              else hook.result.current.applyOffsetCorrection();
            });
            expect(nativeScroll).toHaveBeenCalledTimes(commandCount + 1);
            expect(nativeScroll).toHaveBeenLastCalledWith(
              expect.objectContaining({ y: previousOffset, animated: false })
            );
            expect(hook.result.current.getPendingScroll()).toBe('command');
            expect(hook.result.current.acceptScrollOffset(previousOffset, 3, manager.getMaxScrollOffset())).toBe(true);
            expect(hook.result.current.getPendingScroll()).toBeUndefined();
          }
          if (change.startsWith('command clamp')) {
            await act(() => {
              if (change === 'command clamp after size') hook.result.current.onContentSizeChange(320, 4000);
              expect(hook.result.current.acceptScrollOffset(1200, 1, 1200)).toBe(false);
              hook.result.current.onContentSizeChange(320, 4000);
              const command = nativeScroll.mock.calls.at(-1)![0];
              // Android's immediate scrollTo does not stop an in-flight animated scroll.
              const nativeOffset = command.animated ? 1600 : command.y;
              if (hook.result.current.acceptScrollOffset(nativeOffset, 2, 3200)) offset = nativeOffset;
              hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
            });
            expect(hook.result.current.getPendingScroll()).toBe('command');
            await act(() => {
              if (hook.result.current.acceptScrollOffset(3200, 3, 3200)) offset = 3200;
              hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
              data = [{ key: 'prepended' }, ...data];
              hook.result.current.applyOffsetCorrection();
            });
            expect(nativeCorrection).toHaveBeenCalledWith(400);
            expect(offset).toBe(3600);
          }
        }
      }
      await act(async () => {
        await jest.runAllTimersAsync();
        await scroll!;
      });
    } finally {
      jest.useRealTimers();
    }
    expect(nativeEnd).not.toHaveBeenCalled();
  });

  it('shows the default report body if a refreshed post removes the selected tab (TOPIC-01)', async () => {
    const post = topicWithReplies('nodeseek', '812712', []);
    const report = (titles: string[]) => ({
      ...post,
      contentHtml: `<forum-terminal-report>${titles
        .map((title) => `<forum-terminal-tab title="${title}"><p>${title} body</p></forum-terminal-tab>`)
        .join('')}</forum-terminal-report>`
    });
    const view = await renderTopic({ topicDetail: report(['First', 'Second', 'Third']), topicReplies: [] });
    await fireEvent.press(view.getByRole('tab', { name: 'Third' }));
    expect(view.getByText(/Third body/)).toBeTruthy();
    await rerenderTopic(view, { topicDetail: report(['First', 'Second', 'Third', 'Fourth']), topicReplies: [] });
    expect(view.getByText(/Third body/)).toBeTruthy();
    await rerenderTopic(view, { topicDetail: report(['First', 'Second']), topicReplies: [] });
    expect(view.getByText(/First body/)).toBeTruthy();
    expect(view.getByRole('tab', { name: 'First', selected: true })).toBeTruthy();
  });

  it('keeps a disclosure on a transport change but not for replacement content at the same path (TOPIC-01)', async () => {
    const details = (text: string) => ({
      ...topicWithReplies('nodeseek', '889473', []),
      contentHtml: `<details><summary>Summary</summary><p>${text}</p></details>`
    });
    const view = await renderTopic({ topicDetail: details('original body'), topicReplies: [] });
    await fireEvent.press(view.getByText('Summary'));
    const next = { mediaSessionIdentity: 'nodeseek:new-transport', topicReplies: [] };
    await rerenderTopic(view, { ...next, topicDetail: details('original body') });
    expect(view.getByText(/original body/)).toBeTruthy();
    await rerenderTopic(view, { ...next, topicDetail: details('replacement body') });
    expect(view.queryByText(/replacement body/)).toBeNull();
    await fireEvent.press(view.getByText('Summary'));
    expect(view.getByText(/replacement body/)).toBeTruthy();
  });

  it('admits the terminal-tab image without scrolling and keeps code visible until the photo is displayed', async () => {
    const terminalTopic: TopicDetail = {
      ...topicAt('nodeseek', 'terminal-tab-long-image', 'https://www.nodeseek.com/post-812712-1'),
      contentHtml:
        '<forum-terminal-report>' +
        '<forum-terminal-tab title="Long image"><p><img src="https://img.example.com/long.png" width="630" height="1450"></p></forum-terminal-tab>' +
        '<forum-terminal-tab title="Code"><div class="forum-terminal-code">second tab</div></forum-terminal-tab>' +
        '</forum-terminal-report>'
    };
    const compiledRow = (item: TopicListItem) =>
      item.type === 'topicContent' && item.content.type !== 'accessNotice' ? item.content.row : null;
    const view = await renderTopic({ topicDetail: terminalTopic, topicReplies: [] });
    const initialItems = currentRows();
    const headerItem = initialItems.find((item) => compiledRow(item)?.type === 'terminalReportHeader');
    const headerRow = headerItem ? compiledRow(headerItem) : null;
    if (!headerItem || headerRow?.type !== 'terminalReportHeader') throw new Error('terminal header missing');
    const codeTabId = headerRow.tabs.find((tab) => tab.title === 'Code')?.id;
    const imageItem = initialItems.find((item) =>
      compiledRow(item)?.ancestorFrames.some(
        (frame) => frame.kind === 'terminalTab' && frame.tabId === headerRow.defaultTabId
      )
    );
    if (!imageItem || !codeTabId) throw new Error('terminal body missing');
    expect(compiledRow(imageItem)?.networkMediaCount).toBe(1);

    await showRows(initialItems, headerItem, imageItem);
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);

    await fireEvent.press(view.getByRole('tab', { name: 'Code' }));
    const codeItems = currentRows();
    const codeHeaderItem = codeItems.find((item) => compiledRow(item)?.type === 'terminalReportHeader');
    const codeItem = codeItems.find((item) =>
      compiledRow(item)?.ancestorFrames.some((frame) => frame.kind === 'terminalTab' && frame.tabId === codeTabId)
    );
    if (!codeHeaderItem || !codeItem) throw new Error('selected code body missing');
    await showRows(codeItems, codeHeaderItem, codeItem);
    expect(mockBodyMediaViewportRowKeys).toContain(codeItem.key);
    expect(view.getByTestId('topic-code-frame')).toBeTruthy();

    await fireEvent.press(view.getByRole('tab', { name: 'Long image' }));
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
    // This renderer has not reported a displayed photo yet. Replacing any ancestor
    // of the panel here would drop the previous page while the new one is loading.
    expect(view.queryByTestId('topic-code-frame')).toBeTruthy();
    expect(view.getByTestId('html-source', { includeHiddenElements: true })).toBeTruthy();
  });

  async function expectExpandedReplyImage(
    topicDetail: TopicDetail,
    section: 'replyContent' | 'replySignatureContent',
    ...titles: string[]
  ) {
    const view = await renderTopic({ topicDetail, topicReplies: topicDetail.replies });
    for (const title of titles) {
      const items = currentRows();
      const header = replyHeader(items, section, title);
      expect(items.some((item) => item.type === section && item.content.networkMediaCount === 1)).toBe(false);
      await showRows(items, header);
      await fireEvent.press(view.getByRole('button', { name: title }));
    }
    expect(mockBodyMediaViewportRowKeys).toContain(replyImage(currentRows(), section).key);
  }
  it('admits a signature image on first expansion without a viewport callback', async () => {
    const signatureReply: Reply = {
      ...createTestReply(14, 'signature-author', '<p>reply body</p>', {
        commentId: 88947314,
        createdAt: '2026-08-23T07:19:00.000Z'
      }),
      signatureHtml:
        '<details><summary>Signature media</summary><p><img src="https://img.example.com/signature.png"></p></details>'
    };
    const signatureTopic = topicWithReplies(
      'linuxdo',
      'signature-first-expansion',
      [signatureReply],
      'https://linux.do/t/signature-first-expansion'
    );
    await expectExpandedReplyImage(signatureTopic, 'replySignatureContent', 'Signature media');
  });

  it('keeps exact-region media rows stable across unrelated insert and reply reorder', async () => {
    const detailsReply: Reply = createTestReply(
      12,
      '80hou',
      '<details><summary>哼</summary><p>collapsed body</p></details>',
      { commentId: 88947312, createdAt: '2026-08-23T07:17:00.000Z' }
    );
    const initialTopic = topicWithReplies(
      'nodeseek',
      '889473-stable-media-window',
      [detailsReply],
      'https://www.nodeseek.com/post-889473-1'
    );
    const view = await renderTopic({ topicDetail: initialTopic, topicReplies: [detailsReply] });
    const initialItems = currentRows();
    const headerItem = replyHeader(initialItems);
    const initialHeaderIndex = initialItems.indexOf(headerItem);

    await showRows(initialItems, headerItem);
    const stableRowKeys = [...mockBodyMediaViewportRowKeys];
    expect(stableRowKeys).toContain(headerItem.key);

    const insertedReply: Reply = createTestReply(11, 'earlier', '<p>ordinary inserted reply</p>', {
      commentId: 88947311,
      createdAt: '2026-08-23T07:16:00.000Z'
    });
    const updatedTopic = { ...initialTopic, replies: [insertedReply, detailsReply], replyCount: 2 };
    await rerenderTopic(view, { topicDetail: updatedTopic, topicReplies: [insertedReply, detailsReply] });

    const updatedItems = currentRows();
    const updatedHeaderIndex = updatedItems.findIndex((item) => item.key === headerItem.key);
    expect(updatedHeaderIndex).toBeGreaterThan(initialHeaderIndex);
    expect(mockBodyMediaViewportRowKeys).toEqual(stableRowKeys);

    await showNewestRepliesFirst(view);
    const reorderedTopic = { ...updatedTopic, replies: [detailsReply, insertedReply] };
    await rerenderTopic(view, { topicDetail: reorderedTopic, topicReplies: [detailsReply, insertedReply] });

    const reorderedKeys = currentRows().map((item) => item.key);
    expect(reorderedKeys.filter((key) => key === headerItem.key)).toEqual([headerItem.key]);
    expect(reorderedKeys.indexOf(headerItem.key)).toBeLessThan(updatedHeaderIndex);
    expect(mockBodyMediaViewportRowKeys).toEqual(stableRowKeys);
  });

  it('admits an opening callout image on the first expansion', async () => {
    const calloutTopic: TopicDetail = {
      ...topicWithReplies('linuxdo', 'callout-first-expansion', []),
      contentHtml:
        '<blockquote data-forum-callout="true" data-forum-callout-type="warning" data-forum-callout-fold="collapsed">' +
        '<div class="forum-callout-title">Warning</div>' +
        '<div class="forum-callout-content"><p><img src="https://img.example.com/callout.png"></p></div>' +
        '</blockquote>'
    };
    const view = await renderTopic({ topicDetail: calloutTopic, topicReplies: [] });
    const collapsedItems = currentRows();
    const headerItem = collapsedItems.find(
      (item) =>
        item.type === 'topicContent' && item.content.type === 'content' && item.content.row.type === 'disclosureHeader'
    );
    if (!headerItem) throw new Error('callout header missing');

    await showRows(collapsedItems, headerItem);
    await fireEvent.press(view.getByRole('button', { name: 'Warning' }));

    const imageItem = currentRows().find(
      (item) =>
        item.type === 'topicContent' && item.content.type === 'content' && item.content.row.networkMediaCount === 1
    );
    if (!imageItem) throw new Error('callout image row missing');
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
  });

  it('admits a nested details image only after its visible inner header expands', async () => {
    const nestedReply: Reply = createTestReply(
      13,
      'nested-author',
      '<details><summary>Outer</summary><details><summary>Inner</summary>' +
        '<p><img src="https://img.example.com/nested.png"></p></details></details>',
      { commentId: 88947313, createdAt: '2026-08-23T07:18:00.000Z' }
    );
    const nestedTopic = topicWithReplies('nodeseek', 'nested-first-expansion', [nestedReply]);
    await expectExpandedReplyImage(nestedTopic, 'replyContent', 'Outer', 'Inner');
  });

  it('projects a visible opening quote into its first expanded media row and keeps visible images above it', async () => {
    const instanceKey = topicQuotedPostInstanceKey('opening-quote-viewport', linuxDoPost('quoted-topic', 8));
    const quotedReply: Reply = createTestReply(
      8,
      'quoted-author',
      '<p><img src="https://img.example.com/opening-quote.png"></p>' +
        Array.from({ length: 12 }, (_, i) => `<pre><code>quoted line ${i}</code></pre>`).join(''),
      { createdAt: '2026-08-09T00:00:00.000Z' }
    );
    const quoteTopic: TopicDetail = {
      ...topicWithReplies('linuxdo', 'opening-quote-viewport', []),
      contentHtml:
        '<p><img src="https://img.example.com/above-1.jpg"></p><pre><code>between the visible images</code></pre>' +
        '<p><img src="https://img.example.com/above-2.jpg"></p>' +
        '<aside class="quote" data-post="8" data-topic="quoted-topic" data-username="quoted-author">' +
        '<div class="title">quoted-author:</div><blockquote>preview</blockquote></aside>' +
        '<p><img src="https://img.example.com/below.jpg"></p>'
    };
    const props = {
      loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost('quoted-topic', 8))]: quotedReply },
      selectedTopic: quoteTopic,
      topicDetail: quoteTopic,
      topicReplies: [] as Reply[]
    };
    const view = await renderTopic({ expandedQuotes: {}, ...props });
    const collapsedItems = currentRows();
    const summaryItem = collapsedItems.find((item) => item.type === 'topicQuoteSummary');
    if (!summaryItem) throw new Error('opening quote summary missing');
    const summaryIndex = collapsedItems.indexOf(summaryItem);
    const hasOpeningImage = (item: TopicListItem) =>
      item.type === 'topicContent' && item.content.type === 'content' && item.content.row.networkMediaCount > 0;
    const imagesAbove = collapsedItems.slice(0, summaryIndex).filter(hasOpeningImage);
    expect(imagesAbove).toHaveLength(2);
    const imageBelow = collapsedItems.slice(summaryIndex + 1).find(hasOpeningImage);
    if (!imageBelow) throw new Error('opening image below the quote missing');
    const firstIndex = collapsedItems.indexOf(imagesAbove[0]);
    const lastIndex = collapsedItems.indexOf(imageBelow);

    await showRows(collapsedItems, ...collapsedItems.slice(firstIndex, lastIndex + 1));
    await rerenderTopic(view, { expandedQuotes: { [instanceKey]: true }, ...props });

    const expandedItems = currentRows();
    expect(expandedItems.findIndex((item) => item.key === imageBelow.key)).toBeGreaterThan(lastIndex + 2);
    const imageItem = expandedItems.find(
      (item) =>
        item.type === 'topicQuoteContent' && item.content.type === 'content' && item.content.row.networkMediaCount === 1
    );
    if (!imageItem) throw new Error('opening quote image row missing');
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
    for (const item of imagesAbove) expect(mockBodyMediaViewportRowKeys).toContain(item.key);
    expect(mockBodyMediaViewportRowKeys).not.toContain(imageBelow.key);
  });

  it('projects a visible reply quote into its first expanded media row', async () => {
    const props = quotedReplyScreen('reply-quote-viewport', {
      body: '<p>after quote</p>',
      quote: '<p><img src="https://img.example.com/reply-quote.png"></p>'
    });
    const view = await renderTopic({ expandedQuotes: {}, ...props });
    const collapsedItems = currentRows();
    const summaryItem = collapsedItems.find((item) => item.type === 'replyQuoteSummary');
    if (!summaryItem) throw new Error('reply quote summary missing');

    await showRows(collapsedItems, summaryItem);
    await rerenderTopic(view, { expandedQuotes: { [replyQuoteInstanceKey]: true }, ...props });

    const imageItem = replyImage(currentRows(), 'replyQuoteContent');
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
  });

  it('keeps accepted-answer media on the same visible card when reopening', async () => {
    const view = await renderAcceptedAnswer(
      { ...topicAt('linuxdo', 'accepted-answer-viewport'), replyCount: 0 },
      '<p><img src="https://img.example.com/accepted-answer.png"></p>'
    );
    await pressLabels(view, '收起已采纳答案');
    const collapsedItems = currentRows();
    const headerItem = collapsedItems.find((item) => item.type === 'topicAcceptedAnswer');
    if (!headerItem) throw new Error('accepted-answer header missing');

    await showRows(collapsedItems, headerItem);
    await pressLabels(view, '展开已采纳答案');

    const imageItem = currentRows().find(
      (item) =>
        item.type === 'topicAcceptedAnswer' &&
        item.content.some((content) => content.type === 'content' && content.row.networkMediaCount === 1)
    );
    if (!imageItem) throw new Error('accepted-answer image row missing');
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
    const currentGate = () =>
      mockOriginalImageUpgradeStates.filter(({ html }) => html.includes('accepted-answer.png')).at(-1)?.enabled;
    expect(currentGate()).toBe(true);
    await showRows(currentRows());
    expect(currentGate()).toBe(false);
    await showRows(currentRows(), imageItem);
    expect(currentGate()).toBe(true);
  });

  it('never lets ordinary list mutations claim the recorded media window', async () => {
    const anchorReply: Reply = createTestReply(20, 'anchor', '<p><img src="https://img.example.com/anchor.png"></p>', {
      commentId: 920,
      createdAt: '2026-08-23T08:00:00.000Z'
    });
    const trailingReply: Reply = createTestReply(30, 'trailing', '<p>trailing reply</p>', {
      commentId: 930,
      createdAt: '2026-08-23T08:01:00.000Z'
    });
    const extraReply = (floor: number): Reply =>
      createTestReply(floor, `extra-${floor}`, `<p>ordinary ${floor}</p>`, {
        commentId: 900 + floor,
        createdAt: '2026-08-23T07:59:00.000Z'
      });
    const baseTopic = topicWithReplies('nodeseek', 'ordinary-media-window-mutations', [anchorReply, trailingReply]);
    const mutations = ['insert', 'prepend', 'append', 'pagination', 'reorder', 'delete'] as const;

    for (const mutation of mutations) {
      mockBodyMediaViewportRowKeys = [];
      const view = await renderTopic({ topicDetail: baseTopic, topicReplies: [anchorReply, trailingReply] });
      const initialItems = currentRows();
      const anchorItem = initialItems.find((item) => 'reply' in item && item.reply.commentId === anchorReply.commentId);
      if (!anchorItem) throw new Error(`anchor row missing for ${mutation}`);
      await showRows(initialItems, anchorItem);
      const stableRowKeys = [...mockBodyMediaViewportRowKeys];
      expect(stableRowKeys).toContain(anchorItem.key);

      if (mutation === 'reorder') {
        await showNewestRepliesFirst(view);
      } else {
        const nextReplies =
          mutation === 'prepend'
            ? [extraReply(10), anchorReply, trailingReply]
            : mutation === 'insert'
              ? [anchorReply, extraReply(25), trailingReply]
              : mutation === 'append'
                ? [anchorReply, trailingReply, extraReply(40)]
                : mutation === 'delete'
                  ? [trailingReply]
                  : [anchorReply, trailingReply];
        const nextTopic = { ...baseTopic, replies: nextReplies, replyCount: nextReplies.length };
        await rerenderTopic(view, {
          replyNextCursor: mutation === 'pagination' ? replyCursor(3, null) : undefined,
          replyPreviousCursor: mutation === 'pagination' ? replyCursor(1, null) : undefined,
          topicDetail: nextTopic,
          topicReplies: nextReplies
        });
      }

      const currentKeys = new Set(currentRows().map((item) => item.key));
      const expectedKeys = mutation === 'delete' ? stableRowKeys.filter((key) => currentKeys.has(key)) : stableRowKeys;
      if (mutation === 'delete') expect(mockBodyMediaViewportRowKeys).not.toContain(anchorItem.key);
      expect(mockBodyMediaViewportRowKeys).toEqual(expectedKeys);
      await view.unmount();
    }
  });

  it('fails closed when the media session epoch changes without new viewability', async () => {
    const epochReply: Reply = createTestReply(
      50,
      'epoch-author',
      '<p><img src="https://img.example.com/epoch.png"></p>',
      { commentId: 950, createdAt: '2026-08-23T08:10:00.000Z' }
    );
    const epochTopic = topicWithReplies('nodeseek', 'media-session-epoch', [epochReply]);
    const tree = (mediaSessionIdentity: string) => (
      <TopicScreenHarness
        mediaSessionIdentity={mediaSessionIdentity}
        topicDetail={epochTopic}
        topicReplies={[epochReply]}
      />
    );
    const view = await render(tree('nodeseek:epoch-1'));
    const initialItems = currentRows();
    const epochItem = initialItems.find((item) => 'reply' in item && item.reply.commentId === epochReply.commentId);
    if (!epochItem) throw new Error('epoch media row missing');
    await showRows(initialItems, epochItem);
    expect(mockBodyMediaViewportRowKeys).toContain(epochItem.key);

    await view.rerender(tree('nodeseek:epoch-2'));

    expect(mockBodyMediaViewportRowKeys).toEqual([]);
  });

  it('keeps mixed Markdown semantics in one continuous opening article', async () => {
    const article: TopicDetail = {
      ...topic,
      contentHtml:
        '<blockquote><p>quoted intro</p></blockquote>' +
        '<hr>'.repeat(5) +
        '<h2>TGBot</h2>' +
        '<hr>'.repeat(4) +
        '<h2>1.更新推送格式</h2>' +
        '<p>正文说明</p>' +
        '<pre><code>echo ready</code></pre>',
      replies: [],
      replyCount: 0,
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-890382-1'
    };
    await renderTopic({ topicDetail: article, topicReplies: [] });
    const openingItems = currentRows().filter(
      (item): item is Extract<TopicListItem, { type: 'topicContent' }> => item.type === 'topicContent'
    );
    const openingRows = openingItems.flatMap((item) => (item.content.type === 'content' ? [item.content.row] : []));
    expect(openingRows.map((row) => row.type)).toEqual(['richText', 'richText', 'codeBlock']);
    expect(openingRows[0]?.ancestorFrames).toEqual([expect.objectContaining({ kind: 'blockquote', part: 'only' })]);
    expect('html' in openingRows[1] ? openingRows[1].html : '').toBe(
      '<hr><hr><hr><hr><hr><h2>TGBot</h2><hr><hr><hr><hr><h2>1.更新推送格式</h2><p>正文说明</p>'
    );
    expect(openingRows[2]).toMatchObject({ text: 'echo ready', type: 'codeBlock' });
  });

  it('gives a 2000-image reply to FlashList as direct bounded content rows', async () => {
    const imageReply: Reply = createTestReply(
      2,
      'image-poster',
      imageCollection((index) => `https://img.example.com/${index}.jpg`),
      { commentId: 863650, createdAt: '2026-08-09T00:00:00.000Z' }
    );
    const imageTopic = topicWithReplies('nodeseek', '863650', [imageReply]);

    await renderTopic({ topicDetail: imageTopic, topicReplies: [imageReply] });

    const replyStartIndex = lastFlashListItemTypes.indexOf('replyStart');
    const replyEndIndex = lastFlashListItemTypes.indexOf('replyEnd', replyStartIndex + 1);
    expect(replyStartIndex).toBeGreaterThan(0);
    expect(replyEndIndex).toBeGreaterThan(replyStartIndex);
    expectImageCollection(currentRows().slice(replyStartIndex + 1, replyEndIndex), 'replyContent');
    const directRowKeys = lastFlashListItemKeys.slice(replyStartIndex, replyEndIndex + 1);
    expect(new Set(directRowKeys).size).toBe(directRowKeys.length);
    expect(lastFlashListItemTypes).not.toContain('reply');
  });

  it('shares split details within one entrance without crossing main, reply, or signature', async () => {
    const oversizedDetails = (label: string) =>
      `<details><summary>${label} header</summary>${Array.from({ length: 3 }, (_, part) => {
        const imageCount = part < 2 ? 4 : 1;
        return `<p>${label} body ${part + 1}${Array.from(
          { length: imageCount },
          (_, image) => `<img src="https://img.example.com/${label}-${part}-${image}.jpg">`
        ).join('')}</p>`;
      }).join('')}</details>`;
    const detailsReply: Reply = {
      ...createTestReply(2, 'details-author', oversizedDetails('Reply'), {
        commentId: 902,
        createdAt: '2026-08-09T00:00:00.000Z'
      }),
      signatureHtml: oversizedDetails('Signature')
    };
    const detailsTopic: TopicDetail = {
      ...topicWithReplies('linuxdo', 'split-details', [detailsReply], 'https://linux.do/t/split-details'),
      contentHtml: oversizedDetails('Main')
    };
    const view = await renderTopic({ topicDetail: detailsTopic, topicReplies: [detailsReply] });

    expect(view.getAllByText('Main header')).toHaveLength(1);
    expect(view.getAllByText('Reply header')).toHaveLength(1);
    expect(view.getAllByText('Signature header')).toHaveLength(1);
    expect(view.queryByText('详情')).toBeNull();
    const mainBodies = [/Main body 1/, /Main body 2/, /Main body 3/];
    for (const body of mainBodies) expect(view.queryByText(body)).toBeNull();

    await fireEvent.press(view.getByText('Main header'));

    for (const body of mainBodies) expect(view.getByText(body)).toBeTruthy();
    expect(view.queryByText(/Reply body 1/)).toBeNull();
    expect(view.queryByText(/Signature body 1/)).toBeNull();

    await fireEvent.press(view.getByText('Reply header'));

    expect(view.getByText(/Reply body 1/)).toBeTruthy();
    expect(view.getByText(/Reply body 2/)).toBeTruthy();
    expect(view.getByText(/Reply body 3/)).toBeTruthy();
    expect(view.queryByText(/Signature body 1/)).toBeNull();
    await fireEvent.press(view.getByText('Reply header'));
    expect(view.queryByText(/Reply body/)).toBeNull();
    for (const body of mainBodies) expect(view.getByText(body)).toBeTruthy();
    await rerenderTopic(view, { topicDetail: { ...detailsTopic, id: 'another-topic' }, topicReplies: [detailsReply] });
    expect(view.getByText('Main header')).toBeTruthy();
    expect(view.queryByText(/Main body/)).toBeNull();
  });

  it('carries one sanitized code owner through the real FlashList reply path', async () => {
    const codeLines = Array.from(
      { length: 52 },
      (_, index) =>
        `${String(index + 1).padStart(2, '0')}.${' '.repeat(50)}code-line-${String(index + 1).padStart(2, '0')}\n`
    ).join('');
    const codeReply: Reply = {
      ...createTestReply(
        9,
        'code-author',
        sanitizeLinuxDoContentHtml(`<pre><code class="lang-auto">${codeLines}</code></pre>`, []),
        { commentId: 909, createdAt: '2026-08-09T00:00:00.000Z' }
      ),
      replyTarget: { author: { name: 'target-author' }, floor: 5 }
    };
    const replies = [sourceReplies[0], codeReply];
    const codeTopic = topicWithReplies('linuxdo', '2556285', replies);
    const view = await renderTopic({ topicDetail: codeTopic, topicReplies: replies });

    const rowsByType = currentRows().filter((item) => item.type === 'reply');
    expect(rowsByType).toHaveLength(2);
    expect(lastFlashListProps.getItemType(rowsByType[0])).not.toBe(lastFlashListProps.getItemType(rowsByType[1]));
    const target = view.getByText(/target-author/);
    const code = view.getByTestId('topic-code-frame');
    expect(within(code).getByText(/code-line-01[\s\S]*code-line-52/)).toBeVisible();
    const rows = view.root?.queryAll((node) => node === target || node === code);
    expect(rows?.map((node) => (node === target ? 'target' : 'code'))).toEqual(['target', 'code']);

    await rerenderTopic(view, {
      topicDetail: codeTopic,
      topicReplies: replies,
      filteredCommentQuery: 'code-line-01 code-line-52 -code-line-02'
    });
    const filteredCode = within(view.getByTestId('topic-code-frame'));
    for (const match of ['code-line-01', 'code-line-52']) {
      expect(StyleSheet.flatten(filteredCode.getByText(match).props.style)?.backgroundColor).toBeTruthy();
    }
  });

  it('records sparse scroll jumps, explicit commands and reply window changes', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const events = (operation: string) =>
      recordedEvents.filter((event) => event.operation === operation && event.phase === 'finish');
    try {
      const view = await renderTopic();
      expect(events('scroll-window')).toEqual([
        expect.objectContaining({
          itemCount: sourceReplies.length,
          firstFloor: sourceReplies[0].floor,
          lastFloor: sourceReplies.at(-1)?.floor
        })
      ]);
      await scrollReplies(2000);
      await scrollReplies(1900);
      expect(events('scroll-position')).toHaveLength(0);
      await scrollReplies(24);
      await scrollReplies(0);
      await scrollReplies(0);
      expect(events('scroll-position')).toEqual([
        expect.objectContaining({
          previousOffset: 1900,
          offset: 24,
          contentHeight: 10000,
          viewportHeight: 800,
          correction: 0,
          scrollPhase: 'idle'
        })
      ]);
      await rerenderTopic(view);
      expect(events('scroll-window')).toHaveLength(1);
      const extendedReplies = [...sourceReplies, { ...sourceReplies[0], floor: 4, contentHtml: '<p>next reply</p>' }];
      await rerenderTopic(view, { topicReplies: extendedReplies });
      expect(events('scroll-window')).toHaveLength(2);
      expect(events('scroll-window').at(-1)).toEqual(expect.objectContaining({ itemCount: 4, lastFloor: 4 }));

      await rerenderTopic(view, {
        topicReplies: extendedReplies,
        location: { kind: 'opening' },
        targetReplyRequestId: 1
      });
      await rerenderTopic(view, {
        topicReplies: extendedReplies,
        location: { kind: 'reply', target: { floor: 2 } },
        targetReplyRequestId: 2
      });
      await waitFor(() =>
        expect(events('scroll-command')).toEqual([
          expect.objectContaining({ scrollReason: 'opening', offset: 0 }),
          expect.objectContaining({ scrollReason: 'reply-location', targetIndex: lastReplyListIndex(2) })
        ])
      );
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('emits one route aggregate with the actual bounded opening-post plan', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const imageTopic: TopicDetail = {
      ...topicWithReplies('nodeseek', '863650', []),
      contentHtml: imageCollection((index) => `https://secret.example/${index}.jpg?token=private`)
    };

    try {
      const view = await renderTopic({ topicDetail: imageTopic, topicReplies: [] });
      const photoRows = currentRows().filter((row) => row.type === 'topicContent');
      expectImageCollection(photoRows, 'topicContent');
      await view.unmount();

      const aggregateEvents = recordedEvents.filter((event) => event.operation === 'topic-body-media');
      expect(aggregateEvents).toEqual([
        expect.objectContaining({ phase: 'intent', source: 'nodeseek' }),
        expect.objectContaining({
          phase: 'finish',
          outcome: 'success',
          plannedRowCount: photoRows.length,
          networkMediaCount: collectionSize
        })
      ]);
      expect(JSON.stringify(aggregateEvents)).not.toContain('secret.example');
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('records the first opening row layout from the response-ready monotonic epoch once', async () => {
    let now = 1_000;
    const nowSpy = jest.spyOn(globalThis.performance, 'now').mockImplementation(() => now);
    const recordedEvents = captureDiagnosticEvents();

    try {
      const layoutTopic: TopicDetail = { ...topic, contentHtml: '<p>opening body</p>' };
      const view = await renderTopic({ topicDetail: layoutTopic, topicReplies: sourceReplies });
      now = 1_100;
      await rerenderTopic(view, {
        selectedTopic: layoutTopic,
        topicDetail: { ...layoutTopic },
        topicReplies: sourceReplies
      });
      now = 1_250;
      await fireEvent(view.getAllByTestId(/^topic-html-block-/)[0], 'layout', layoutEvent(720, 100));
      now = 1_900;
      await fireEvent(view.getAllByTestId(/^topic-html-block-/)[0], 'layout', layoutEvent(720, 100));
      await view.unmount();

      const finish = recordedEvents.find((event) => event.operation === 'topic-body-media' && event.phase === 'finish');
      expect(finish).toEqual(expect.objectContaining({ firstRowElapsedMs: 250 }));
    } finally {
      nowSpy.mockRestore();
      setDiagnosticWriter(null);
    }
  });

  it('admits at most four atomic opening videos before one settles', async () => {
    const videoTopic: TopicDetail = {
      ...topic,
      id: 'bounded-video-topic',
      contentHtml: Array.from(
        { length: 5 },
        (_, index) => `<forum-video src="https://media.example.com/${index}.mp4"></forum-video>`
      ).join(''),
      replies: [],
      replyCount: 0
    };
    const recordedEvents = captureDiagnosticEvents();

    try {
      const view = await renderTopic({ topicDetail: videoTopic, topicReplies: [] });
      expect(view.queryAllByTestId('topic-managed-video-admitted')).toHaveLength(0);
      expect(view.getAllByTestId('topic-managed-video-waiting')).toHaveLength(5);

      const videoRows = currentRows().filter((item) => item.type === 'topicContent');
      expect(videoRows).toHaveLength(5);
      await act(async () => reportVisibleIndices(videoRows, ...videoRows.keys()));
      await waitFor(() => expect(view.getAllByTestId('topic-managed-video-admitted')).toHaveLength(4));

      await fireEvent.press(view.getAllByTestId('topic-managed-video-admitted')[0]);
      await waitFor(() => expect(view.getAllByTestId('topic-managed-video-admitted')).toHaveLength(5));
      await view.unmount();

      const finish = recordedEvents.find((event) => event.operation === 'topic-body-media' && event.phase === 'finish');
      expect(finish).toEqual(expect.objectContaining({ runningHighWater: 4 }));
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('lets only the expanded excerpt show a pending shared read and allows collapsing it (TOPIC-02)', async () => {
    const reference = linuxDoPost('42', 9);
    const quote = '<aside class="quote" data-post="9" data-topic="42"><blockquote>摘要</blockquote></aside>';
    const owner = { ...topicWithReplies('linuxdo', '88', []), contentHtml: quote + '<p>正文</p>' + quote };
    const onToggleTopicBodyQuote = jest.fn<(options: ToggleTopicBodyQuoteOptions) => void>();
    const props = {
      selectedTopic: owner,
      topicDetail: owner,
      topicReplies: [],
      loadingQuotedFloors: { [quotedPostReferenceKey(reference)]: true },
      onToggleTopicBodyQuote
    };
    const view = await renderTopic(props);
    expect(view.queryByText('读取中')).toBeNull();
    const key = topicQuotedPostInstanceKey(owner.id, reference, 1);
    await rerenderTopic(view, { ...props, expandedQuotes: { [key]: true } });
    const [first, second] = view.getAllByTestId('topic-quote-42-9');
    expect(within(first).getByText('展开')).toBeTruthy();
    expect(within(second).getByText('读取中')).toBeTruthy();
    await fireEvent.press(within(second).getByLabelText('收起'));
    expect(onToggleTopicBodyQuote).toHaveBeenCalledWith(expect.objectContaining({ instanceKey: key }));
    await rerenderTopic(view, props);
    expect(view.queryByText('读取中')).toBeNull();
  });

  it('keeps an opening quote header mounted while its preview selection follows expansion', async () => {
    const avatar = 'https://img.example.com/stable-opening-quote-author.png';
    const replyAvatar = 'https://img.example.com/unselected-comment-author.png';
    const quoteInstanceKey = topicQuotedPostInstanceKey('stable-quote-owner', linuxDoPost('42', 1));
    const quotedReply: Reply = {
      ...createTestReply(1, 'alice', '<p>complete quoted body</p>', { createdAt: '2026-08-09T00:00:00.000Z' }),
      authorAvatar: avatar
    };
    const comment: Reply = {
      ...createTestReply(2, 'bob', '<pre><code>unselected comment</code></pre>', {
        createdAt: '2026-08-09T00:01:00.000Z'
      }),
      authorAvatar: replyAvatar
    };
    const quoteTopic: TopicDetail = {
      ...topicWithReplies('linuxdo', 'stable-quote-owner', [comment]),
      contentHtml:
        '<aside class="quote" data-post="1" data-topic="42" data-username="alice">' +
        `<div class="title"><img src="${avatar}" width="24" height="24">` +
        '<a href="https://linux.do/t/42">Quoted topic</a></div>' +
        '<blockquote>quoted preview</blockquote></aside>'
    };
    const props = {
      loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost('42', 1))]: quotedReply },
      selectedTopic: quoteTopic,
      topicDetail: quoteTopic,
      topicReplies: [comment]
    };
    const view = await renderTopic(props);
    const quoteAvatar = () => within(view.getByTestId('topic-quote-42-1')).getByLabelText('avatar source linuxdo');
    const authorLifecycle = () => mockAvatarLifecycle.mock.calls.filter(([, uri]) => uri === avatar);
    const commentAvatar = () =>
      view.getAllByLabelText('avatar source linuxdo').find((node) => node.props.accessibilityHint === replyAvatar);
    const summaryKey = lastFlashListItemKeys[lastFlashListItemTypes.indexOf('topicQuoteSummary')];

    expect(quoteAvatar().props.accessibilityState.selected).toBe(true);
    expect(commentAvatar()?.props.accessibilityState.selected).toBe(false);
    expect(authorLifecycle()).toEqual([['mount', avatar]]);
    expect(view.getByText('quoted preview')).toBeTruthy();

    await rerenderTopic(view, { expandedQuotes: { [quoteInstanceKey]: true }, ...props });
    expect(lastFlashListItemKeys[lastFlashListItemTypes.indexOf('topicQuoteSummary')]).toBe(summaryKey);
    expect(quoteAvatar().props.accessibilityState.selected).toBe(false);
    expect(commentAvatar()?.props.accessibilityState.selected).toBe(false);
    expect(view.queryByText('quoted preview')).toBeNull();
    expect(lastFlashListItemTypes).toContain('topicQuoteContent');
    expect(authorLifecycle()).toEqual([['mount', avatar]]);

    await rerenderTopic(view, props);
    expect(quoteAvatar().props.accessibilityState.selected).toBe(true);
    expect(commentAvatar()?.props.accessibilityState.selected).toBe(false);
    expect(view.getByText('quoted preview')).toBeTruthy();
    expect(lastFlashListItemTypes).not.toContain('topicQuoteContent');
    expect(authorLifecycle()).toEqual([['mount', avatar]]);
  });

  it('keeps expanded opening quotes read-only when the quoted post has a poll', async () => {
    const quotedReply: Reply = {
      ...createTestReply(8, 'quoted-author', discoursePollPlaceholder('choice')),
      commentId: 303,
      polls: [{ ...topicPoll, name: 'choice', postId: '303', title: '引用投票' }]
    };
    const topicDetail: TopicDetail = {
      ...topicWithReplies('linuxdo', '101', []),
      commentId: 111,
      contentHtml:
        discoursePollPlaceholder('choice') +
        '<aside class="quote" data-post="8" data-topic="202" data-username="quoted-author"><div class="title">quoted-author:</div><blockquote>preview</blockquote></aside>',
      polls: [{ ...topicPoll, id: 'owner', name: 'choice', postId: '111' }]
    };
    const view = await renderTopic({
      signedIn: true,
      selectedTopic: topicDetail,
      topicDetail,
      topicReplies: [],
      loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost('202', 8))]: quotedReply },
      expandedQuotes: { [topicQuotedPostInstanceKey(topicDetail.id, linuxDoPost('202', 8))]: true }
    });
    expectTexts(view, '引用投票', '来源投票');
    expect(view.getAllByText('提交投票')).toHaveLength(1);
    expect(view.getByText('只读结果')).toBeTruthy();
    expect(view.getAllByRole('radio').map((option) => option.props.accessibilityState.disabled)).toEqual([
      false,
      false,
      true,
      true
    ]);
  });

  it('inserts expanded opening-post quote content as direct FlashList rows', async () => {
    const quoteInstanceKey = topicQuotedPostInstanceKey('opening-quote-owner', linuxDoPost('quoted-topic', 8));
    const quotedReply: Reply = createTestReply(
      8,
      'quoted-author',
      imageCollection((index) => `https://img.example.com/quote-${index}.jpg`),
      { createdAt: '2026-08-09T00:00:00.000Z' }
    );
    const quoteTopic: TopicDetail = {
      ...topicWithReplies('linuxdo', 'opening-quote-owner', []),
      contentHtml:
        '<p>before</p><aside class="quote" data-post="8" data-topic="quoted-topic" data-username="quoted-author"><div class="title">quoted-author:</div><blockquote>preview</blockquote></aside><p>after</p>'
    };

    const quoteProps = {
      loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost('quoted-topic', 8))]: quotedReply },
      selectedTopic: quoteTopic,
      topicDetail: quoteTopic,
      topicReplies: [] as Reply[]
    };
    const view = await renderTopic({ expandedQuotes: { [quoteInstanceKey]: true }, ...quoteProps });

    const summaryIndex = lastFlashListItemTypes.indexOf('topicQuoteSummary');
    expect(summaryIndex).toBeGreaterThan(0);
    const afterQuote = lastFlashListItemTypes.indexOf('topicContent', summaryIndex + 1);
    expect(afterQuote).toBeGreaterThan(summaryIndex);
    expectImageCollection(currentRows().slice(summaryIndex + 1, afterQuote), 'topicQuoteContent');
    expect(lastFlashListItemTypes.indexOf('replyControls')).toBe(afterQuote + 1);
    expect(view.queryByText('preview')).toBeNull();

    await rerenderTopic(view, { expandedQuotes: {}, ...quoteProps });
    expect(lastFlashListItemTypes.filter((type) => type === 'topicQuoteContent')).toHaveLength(0);
    expect(view.getByText('preview')).toBeTruthy();
  });

  it('reads an unresolved visible quote author once while the quote stays collapsed', async () => {
    const reference = { source: 'linuxdo' as const, topicId: '2686247', postNumber: 1 };
    const quoted = { ...sourceReplies[1], quotedPosts: [{ reference, author: { label: 'alice' } }] };
    const known = {
      ...quoted,
      floor: 3,
      quotedPosts: [{ reference: { ...reference, postNumber: 5 }, author: { label: '山月', username: 'bob' } }]
    };
    const rows = [quoted, known];
    const discussion = { ...topic, source: 'linuxdo' as const, id: '2885866', replies: rows };
    const prefetch = jest.fn<ScreenRead['showVisibleQuoteAuthors']>(() => true);
    const view = await renderTopic({ topicDetail: discussion, topicReplies: rows, showVisibleQuoteAuthors: prefetch });
    const items = currentRows();
    const headers = items.filter((item) => item.type === 'replyQuoteSummary');
    expect(headers).toHaveLength(2);
    expect(prefetch).not.toHaveBeenCalled();
    for (let pass = 0; pass < 2; pass++) await showRows(items, ...headers);
    expect(prefetch).toHaveBeenCalledTimes(1);
    expect(prefetch).toHaveBeenCalledWith([reference]);
    expect(lastFlashListItemTypes).not.toContain('replyQuoteContent');
    await showRows(items, headers[1]);
    expect(prefetch).toHaveBeenLastCalledWith([]);
    await showRows(items, ...headers);
    expect(prefetch).toHaveBeenLastCalledWith([reference]);
    const nextSessionPrefetch = jest.fn<ScreenRead['showVisibleQuoteAuthors']>(() => true);
    await rerenderTopic(view, {
      topicDetail: discussion,
      topicReplies: rows,
      mediaSessionIdentity: 'linuxdo:next',
      showVisibleQuoteAuthors: nextSessionPrefetch
    });
    expect(nextSessionPrefetch).toHaveBeenCalledTimes(1);
    expect(nextSessionPrefetch).toHaveBeenCalledWith([reference]);
    let admitted = false;
    const recovering = jest.fn<ScreenRead['showVisibleQuoteAuthors']>(() => admitted);
    await rerenderTopic(view, { topicDetail: discussion, topicReplies: rows, showVisibleQuoteAuthors: recovering });
    const rejected = recovering.mock.calls.length;
    expect(rejected).toBeGreaterThan(0);
    admitted = true;
    const current = currentRows();
    const visible = current.filter((item) => item.type === 'replyQuoteSummary');
    for (let pass = 0; pass < 2; pass++) await showRows(current, ...visible);
    expect(recovering).toHaveBeenCalledTimes(rejected + 1);
    expect(recovering).toHaveBeenLastCalledWith([reference]);
    const catalog = jest.fn<(descriptors: readonly ForumImagePreviewDescriptor[]) => void>();
    const key = quotedPostReferenceKey(reference);
    const remoteImage = 'https://img.example/foreign.png';
    const prepared = {
      selectedTopic: discussion,
      topicDetail: discussion,
      topicReplies: rows,
      onImagePreviewDescriptors: catalog,
      loadedQuotedReplies: {
        [key]: { ...quoted, author: '原作者昵称', authorId: 'alice', contentHtml: '<img src="' + remoteImage + '">' }
      }
    };
    await rerenderTopic(view, { ...prepared, authorOnlyQuotedReferences: new Set([key]) });
    expect(
      currentRows().some(
        (item) => item.type === 'replyQuoteSummary' && item.quotedReply?.author === '原作者昵称' && !item.expanded
      )
    ).toBe(true);
    expect(catalog.mock.lastCall?.[0].map((image) => image.source)).not.toContain(remoteImage);
    await rerenderTopic(view, prepared);
    expect(catalog.mock.lastCall?.[0].map((image) => image.source)).toContain(remoteImage);
  });

  it('expands a same-topic opening quote from the current reply instead of stale quote cache', async () => {
    const topicId = 'same-topic-quote-owner';
    const currentReply: Reply = {
      ...createTestReply(2, '当前昵称', '<p>current same-topic body</p>', { createdAt: '2026-08-15T00:00:00.000Z' }),
      authorId: 'current-author'
    };
    const cachedReply: Reply = {
      ...currentReply,
      author: 'cached-author',
      contentHtml: '<p>stale cached body</p>'
    };
    const quoteTopic: TopicDetail = {
      ...topicWithReplies('linuxdo', topicId, [currentReply]),
      contentHtml: `<aside class="quote" data-post="2" data-topic="${topicId}" data-username="current-author"><div class="title">current-author:</div><blockquote>preview</blockquote></aside>`
    };
    const view = await renderTopic({
      expandedQuotes: { [topicQuotedPostInstanceKey(topicId, linuxDoPost(topicId, 2))]: true },
      loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost(topicId, 2))]: cachedReply },
      topicDetail: quoteTopic,
      topicReplies: [currentReply]
    });

    expect(view.getByText(/current same-topic body/)).toBeVisible();
    expect(view.queryByText(/stale cached body/)).toBeNull();
    expect(within(view.getByTestId(`topic-quote-${topicId}-2`)).getByText('当前昵称')).toBeTruthy();
  });

  it.each([
    { name: 'short answer', contentHtml: '<p>accepted preview</p>' },
    { name: 'mixed answer', contentHtml: '<p>accepted preview</p><pre>accepted code</pre><p>accepted ending</p>' },
    { name: 'long paragraph', contentHtml: `<p>${'accepted preview '.repeat(1000)}</p>` },
    {
      name: 'nested disclosure',
      contentHtml: '<p>accepted preview</p><details><summary>Accepted details</summary><p>hidden answer</p></details>'
    }
  ])('keeps the accepted-answer region in one list item: $name', async ({ name, contentHtml }) => {
    const acceptedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: 4,
      replies: [],
      source: 'linuxdo'
    };
    const acceptedReply: Reply = createTestReply(4, 'accepted-author', contentHtml, {
      createdAt: '2026-10-16T00:00:00.000Z'
    });
    const view = await renderTopic({
      loadedQuotedReplies: { [quotedPostReferenceKey(linuxDoPost(acceptedTopic.id, 4))]: acceptedReply },
      topicDetail: acceptedTopic,
      topicReplies: []
    });
    const checkCard = () => {
      expect(view.getByTestId('topic-accepted-answer')).toHaveStyle({
        borderRadius: readerRadii.content,
        borderBottomWidth: StyleSheet.hairlineWidth
      });
      expect(lastFlashListItemTypes.filter((type) => type.startsWith('topicAcceptedAnswer'))).toEqual([
        'topicAcceptedAnswer'
      ]);
      expect(within(view.getByTestId('topic-accepted-answer')).getByText(/accepted preview/)).toBeTruthy();
      expect(view.root?.queryAll((node) => StyleSheet.flatten(node.props.style)?.borderLeftWidth === 3)).toHaveLength(
        1
      );
    };
    checkCard();
    await pressLabels(view, '查看完整解决方案，第 4 楼');
    checkCard();
    if (name === 'nested disclosure') {
      expect(view.queryByText(/hidden answer/)).toBeNull();
      await fireEvent.press(view.getByText('Accepted details'));
      expect(within(view.getByTestId('topic-accepted-answer')).getByText(/hidden answer/)).toBeTruthy();
      checkCard();
      await fireEvent.press(view.getByText('Accepted details'));
      expect(view.queryByText(/hidden answer/)).toBeNull();
      checkCard();
    }
    await pressLabels(view, '收起已采纳答案');
    expect(view.getByTestId('topic-accepted-answer')).toHaveStyle({
      borderRadius: readerRadii.content,
      borderBottomWidth: StyleSheet.hairlineWidth
    });
    expect(view.queryByText(/accepted preview/)).toBeNull();
    await pressLabels(view, '展开已采纳答案');
    checkCard();
  });

  it('keeps a giant accepted answer in one card while revealing its full content explicitly', async () => {
    const view = await renderAcceptedAnswer(
      topicAt('linuxdo', 'accepted-image-owner'),
      imageCollection((index) => `https://img.example.com/accepted-${index}.jpg`)
    );

    expect(lastFlashListItemTypes.filter((type) => type.startsWith('topicAcceptedAnswer'))).toEqual([
      'topicAcceptedAnswer'
    ]);
    expect(view.getByLabelText('content-continuation-first')).toBeTruthy();
    expect(view.queryByLabelText('content-continuation-only')).toBeNull();

    await fireEvent.press(view.getByLabelText(`查看完整解决方案，第 ${acceptedFloor} 楼`));
    expect(lastFlashListItemTypes.filter((type) => type.startsWith('topicAcceptedAnswer'))).toEqual([
      'topicAcceptedAnswer'
    ]);
    expectLabels(view, 'content-continuation-first', 'content-continuation-last');
  });

  it('measures a staged quote row before materializing the complete post', async () => {
    const pendingFrames: FrameRequestCallback[] = [];
    let nextFrameId = 0;
    const requestFrame = jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrames.push(callback);
      return ++nextFrameId;
    });
    const cancelFrame = jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => undefined);
    const props = {
      ...quotedReplyScreen('2685882', {
        author: 'quoted author',
        body: '<p>reply body after quote</p>',
        quote: Array.from({ length: 6 }, (_, index) => `<p>quote ${index} ${'safe text '.repeat(260)}</p>`).join('')
      }),
      expandedQuotes: { [replyQuoteInstanceKey]: true }
    };
    const quotedReply = props.loadedQuotedReplies[quotedPostKey];

    try {
      const view = await renderTopic(props);
      const quoteContentKeys = () =>
        lastFlashListItemKeys.filter((_key, index) => lastFlashListItemTypes[index] === 'replyQuoteContent');
      const quoteContentRows = () =>
        currentRows().filter(
          (item): item is Extract<TopicListItem, { type: 'replyQuoteContent' }> => item.type === 'replyQuoteContent'
        );

      expect(lastFlashListItemTypes.filter((type) => type === 'replyStart' || type === 'replyControls')).toEqual([
        'replyControls',
        'replyStart'
      ]);
      expect(lastFlashListItemTypes.filter((type) => type === 'replyQuoteContent')).toHaveLength(2);
      const coldKeys = quoteContentKeys();
      expect(quoteContentRows().map(({ last }) => last)).toEqual([false, false]);
      const measuredRows = view.getAllByTestId(/^reply-quote-materialization-/);
      expect(measuredRows).toHaveLength(2);
      expect(within(measuredRows[0]).getByLabelText('content-continuation-first')).toBeTruthy();
      expect(within(measuredRows[1]).getByLabelText('content-continuation-middle')).toBeTruthy();
      expect(within(measuredRows[1]).queryByLabelText('content-continuation-last')).toBeNull();

      await fireEvent(measuredRows[0], 'layout', layoutEvent(720, 300));
      expect(lastFlashListItemTypes.filter((type) => type === 'replyQuoteContent')).toHaveLength(2);

      await act(async () => pendingFrames.splice(0).forEach((callback) => callback(16)));
      await waitFor(() =>
        expect(lastFlashListItemTypes.filter((type) => type === 'replyQuoteContent')).toHaveLength(6)
      );
      expect(quoteContentKeys().slice(0, 2)).toEqual(coldKeys);
      expect(
        quoteContentRows()
          .slice(0, 2)
          .map(({ last }) => last)
      ).toEqual([false, false]);
      expect(quoteContentRows().filter(({ last }) => last)).toHaveLength(1);
      expect(quoteContentRows().at(-1)?.last).toBe(true);
      expect(view.queryAllByTestId(/^reply-quote-materialization-/)).toHaveLength(0);
      expect(view.getAllByLabelText('content-continuation-middle')).toHaveLength(4);
      expect(view.getAllByLabelText('content-continuation-last')).toHaveLength(1);

      const fullKeys = quoteContentKeys();
      await rerenderTopic(view, { ...props, topicFavorite: true });
      expect(quoteContentKeys()).toEqual(fullKeys);

      await rerenderTopic(view, { ...props, expandedQuotes: {} });
      expect(quoteContentKeys()).toHaveLength(0);
      await rerenderTopic(view, props);
      expect(quoteContentKeys()).toEqual(fullKeys);

      const changedReply = { ...quotedReply, contentHtml: `${quotedReply.contentHtml}<p>changed content</p>` };
      await rerenderTopic(view, { ...props, loadedQuotedReplies: { [quotedPostKey]: changedReply } });
      expect(quoteContentKeys()).toHaveLength(2);
      const framesBeforeLayout = pendingFrames.length;
      await fireEvent(view.getAllByTestId(/^reply-quote-materialization-/)[0], 'layout', layoutEvent(720, 300));
      const obsoleteFrames = pendingFrames.splice(framesBeforeLayout);
      expect(obsoleteFrames).toHaveLength(1);
      const replacementReply = { ...quotedReply, contentHtml: `${quotedReply.contentHtml}<p>current replacement</p>` };
      await rerenderTopic(view, { ...props, loadedQuotedReplies: { [quotedPostKey]: replacementReply } });
      await fireEvent(view.getAllByTestId(/^reply-quote-materialization-/)[0], 'layout', layoutEvent(720, 300));
      expect(cancelFrame).toHaveBeenCalled();
      await act(async () => pendingFrames.splice(0).forEach((callback) => callback(32)));
      await waitFor(() => expect(quoteContentKeys().length).toBeGreaterThan(2));
      const replacementKeys = quoteContentKeys();

      await act(async () => obsoleteFrames.forEach((callback) => callback(48)));
      expect(quoteContentKeys()).toEqual(replacementKeys);
    } finally {
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
    }
  });

  it('never compiles opening content after it reaches the UI', async () => {
    const openingTopic = prepareTopicContent({
      ...topic,
      source: 'linuxdo',
      contentHtml: '<p>opening body</p>',
      polls: []
    });
    const parser = jest.spyOn(forumHtml, 'parseForumContentHtml');
    try {
      const view = await renderTopic({ preparedTopic: openingTopic, topicReplies: [] });
      expect(parser).not.toHaveBeenCalledWith(openingTopic.contentHtml);

      const likedTopic = { ...openingTopic, liked: true };
      await rerenderTopic(view, { preparedTopic: likedTopic, topicReplies: [] });
      expect(parser).not.toHaveBeenCalledWith(openingTopic.contentHtml);

      const changedBodyTopic = prepareTopicContent({ ...likedTopic, contentHtml: '<p>changed opening body</p>' });
      parser.mockClear();
      await rerenderTopic(view, { preparedTopic: changedBodyTopic, topicReplies: [] });
      expect(parser).not.toHaveBeenCalledWith(changedBodyTopic.contentHtml);
    } finally {
      parser.mockRestore();
    }
  });

  it('limits automatic original-image upgrades to the current FlashList viewport window', async () => {
    const topicWithImage = {
      ...topic,
      contentHtml: '<p>opening post <img src="https://img.example.com/opening.png"></p>'
    };
    const view = await renderTopic({ topicDetail: topicWithImage, topicReplies: [] });
    const imageItem = currentRows().find(
      (item) =>
        item.type === 'topicContent' && item.content.type === 'content' && item.content.row.networkMediaCount === 1
    );
    if (!imageItem) throw new Error('opening image row missing');
    expect(view.getByTestId('topic-html-block-deferred')).toBeTruthy();

    await showRows(currentRows(), imageItem);
    expect(view.getByTestId('topic-html-block-ready')).toBeTruthy();

    await act(() => reportVisibleItems([]));
    expect(view.getByTestId('topic-html-block-deferred')).toBeTruthy();
  });

  it('gates reply body, signature, and quoted content with their shared viewport row', async () => {
    const view = await renderTopic({
      ...quotedReplyScreen('reply-original-viewport', {
        body: '<p>reply image <img src="https://img.example.com/reply.png"></p>',
        quote: '<p>quoted image <img src="https://img.example.com/quoted.png"></p>',
        signatureHtml: '<p>signature image <img src="https://img.example.com/signature.png"></p>'
      }),
      expandedQuotes: { [replyQuoteInstanceKey]: true }
    });
    const urls = ['reply.png', 'signature.png', 'quoted.png'];
    const latestGate = (url: string) =>
      mockOriginalImageUpgradeStates.filter(({ html }) => html.includes(url)).at(-1)?.enabled;
    const mediaRows = currentRows().filter((item) => {
      if (item.type === 'reply') {
        return Boolean(item.bodyContent?.networkMediaCount || item.signatureContent?.networkMediaCount);
      }
      return (
        (item.type === 'replyContent' || item.type === 'replySignatureContent' || item.type === 'replyQuoteContent') &&
        item.content.networkMediaCount > 0
      );
    });

    expect(urls.map(latestGate)).toEqual([false, false, false]);
    expect(mediaRows.length).toBeGreaterThan(0);

    await showRows(currentRows(), ...mediaRows);
    expect(urls.map(latestGate)).toEqual([true, true, true]);

    await act(() => reportVisibleItems([]));
    expect(urls.map(latestGate)).toEqual([false, false, false]);
    expect(view.getByText(/reply image/)).toBeTruthy();
  });

  it('renders the accepted linux.do answer inside the opening post before the reply list', async () => {
    const source = 'linuxdo' as const;
    const acceptedReply: Reply = {
      ...sourceReplies[1],
      acceptedAnswer: true,
      author: 'CyrilXu',
      quotedPosts: [
        {
          reference: { source, topicId: `${source}-solved-topic`, postNumber: 1 },
          author: { label: 'alice', username: 'alice' }
        }
      ],
      contentHtml: '<p>采纳答案正文</p>'
    };
    const topicReplies = [acceptedReply, sourceReplies[2]];
    const solvedTopic: TopicDetail = {
      ...topic,
      author: '楼主昵称',
      authorId: 'alice',
      acceptedAnswerFloor: 2,
      contentHtml: '<p>提问正文</p>',
      id: `${source}-solved-topic`,
      replies: topicReplies,
      solved: true,
      source,
      url: 'https://linux.do/t/topic/206'
    };
    const view = await renderTopic({ topicDetail: solvedTopic, topicReplies });

    const answerCard = within(view.getByTestId('topic-accepted-answer'));
    expect(answerCard.getByText('楼主昵称')).toBeTruthy();
    expectTexts(view, '已采纳答案', 'CyrilXu');
    expect(answerCard.getByText(/采纳答案正文/)).toBeTruthy();
    expect(view.getByText('查看完整答案 · #2')).toBeTruthy();
    const opening = view.getByText(/提问正文/);
    const accepted = view.getByTestId('topic-accepted-answer');
    const replies = view.getByText(/^回复列表(?:\s+\d+ 条)?$/);
    const sections = new Map([
      [opening, 'opening'],
      [accepted, 'accepted'],
      [replies, 'replies']
    ]);
    expect(view.root?.queryAll((node) => sections.has(node)).map((node) => sections.get(node))).toEqual([
      'opening',
      'accepted',
      'replies'
    ]);

    await pressLabels(view, '收起已采纳答案');
    expect(answerCard.queryByText(/采纳答案正文/)).toBeNull();
    expect(view.getByLabelText('展开已采纳答案')).toBeTruthy();

    await pressLabels(view, '展开已采纳答案', '查看完整解决方案，第 2 楼');
    const acceptedReplyIndex = lastReplyListIndex(2);
    expect(acceptedReplyIndex).toBeGreaterThan(-1);
    expect(mockScrollToIndex).toHaveBeenCalledWith(
      expect.objectContaining({
        animated: true,
        index: acceptedReplyIndex
      })
    );
  });

  it('loads the accepted linux.do answer by floor when it is outside the current reply page', async () => {
    const source = 'linuxdo' as const;
    const solvedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: acceptedFloor,
      id: `${source}-paged-solved-topic`,
      replies: [sourceReplies[0]],
      solved: true,
      source,
      url: 'https://linux.do/t/topic/208'
    };
    const reference = linuxDoPost(solvedTopic.id, acceptedFloor);
    const onToggleTopicBodyQuote = jest.fn<(options: ToggleTopicBodyQuoteOptions) => void>();
    const view = await renderTopic({
      onToggleTopicBodyQuote,
      topicDetail: solvedTopic,
      topicReplies: [sourceReplies[0]]
    });

    expect(view.getByTestId('topic-accepted-answer')).toBeTruthy();
    await waitFor(() =>
      expect(onToggleTopicBodyQuote).toHaveBeenCalledWith({
        instanceKey: expect.any(String),
        prefetch: 'accepted-answer',
        reference
      })
    );

    await rerenderTopic(view, {
      onToggleTopicBodyQuote,
      topicDetail: solvedTopic,
      topicReplies: [sourceReplies[0]],
      loadingQuotedFloors: { [quotedPostReferenceKey(reference)]: true }
    });
    expect(view.getByText('正在读取解决方案')).toBeTruthy();
    expect(view.getByLabelText(`读取已采纳答案，第 ${acceptedFloor} 楼`)).toBeDisabled();
    await pressLabels(view, '收起已采纳答案', '展开已采纳答案');
    expect(onToggleTopicBodyQuote).toHaveBeenCalledTimes(1);

    const loadedAnswer: Reply = {
      ...sourceReplies[1],
      acceptedAnswer: true,
      contentHtml: `<p>后分页采纳答案正文</p>${discoursePollPlaceholder('accepted-answer-poll')}`,
      floor: acceptedFloor,
      polls: [{ ...topicPoll, name: 'accepted-answer-poll' }],
      quotedPosts: [7, 8, 9, 10].map((postNumber) => ({
        reference: { source, topicId: solvedTopic.id, postNumber },
        author: { label: 'quoted-user', username: 'quoted-user' },
        preview: '采纳答案引用摘要' + postNumber
      }))
    };
    await rerenderTopic(view, {
      loadedQuotedReplies: { [quotedPostReferenceKey(reference)]: loadedAnswer },
      onToggleTopicBodyQuote,
      topicDetail: solvedTopic,
      topicReplies: [sourceReplies[0]]
    });

    expect(view.getByText(/后分页采纳答案正文/)).toBeTruthy();
    expectTexts(view, '采纳答案引用摘要7', '采纳答案引用摘要8', '采纳答案引用摘要9', '另有 1 条引用', '只读结果');
    expect(view.queryByText('采纳答案引用摘要10')).toBeNull();
    expect(view.queryByText('提交投票')).toBeNull();
    expect(view.getByText(`查看完整答案 · #${acceptedFloor}`)).toBeTruthy();
    await fireEvent.press(view.getByLabelText(`查看完整解决方案，第 ${acceptedFloor} 楼`));
    expect(view.queryByText(`查看完整答案 · #${acceptedFloor}`)).toBeNull();
    expect(view.getByText(/后分页采纳答案正文/)).toBeTruthy();
  });

  it('offers a comment refresh only when the loaded topic is readable', async () => {
    const props = { selectedTopic: topic, topicReplies: [] };
    const view = await renderTopic({ ...props, topicDetail: null });
    await pressLabels(view, '更多操作');
    expect(view.queryByLabelText('刷新评论')).toBeNull();
    expect(view.getByLabelText('刷新全文')).toBeTruthy();

    await rerenderTopic(view, { ...props, topicDetail: topic });
    expect(view.getByLabelText('刷新评论')).toBeTruthy();
  });

  it('does not load an accepted answer hidden behind an access notice', async () => {
    const restrictedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: 42,
      accessRequirement: {
        type: 'permission',
        label: '需权限',
        detail: '暂无权限查看此内容'
      },
      contentHtml: '<p>暂无权限查看此内容</p>',
      id: 'linuxdo-restricted-solved-topic',
      replies: [],
      solved: true,
      source: 'linuxdo'
    };
    const onToggleTopicBodyQuote = jest.fn<(options: ToggleTopicBodyQuoteOptions) => void>();
    const view = await renderTopic({ onToggleTopicBodyQuote, topicDetail: restrictedTopic, topicReplies: [] });

    expect(view.queryByTestId('topic-accepted-answer')).toBeNull();
    expect(onToggleTopicBodyQuote).not.toHaveBeenCalled();
    expect(view.queryByLabelText('加载更多回复')).toBeNull();
    await pressLabels(view, '更多操作');
    expect(view.queryByLabelText('刷新评论')).toBeNull();
    expect(view.getByLabelText('刷新全文')).toBeTruthy();
  });

  it('restores the reply list before locating an accepted answer hidden by filters', async () => {
    const acceptedReply: Reply = {
      ...sourceReplies[1],
      acceptedAnswer: true,
      commentId: 202,
      contentHtml: '<p>被筛选隐藏的采纳答案</p>'
    };
    const topicReplies = [sourceReplies[0], acceptedReply, sourceReplies[2]];
    const solvedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: 2,
      id: 'linuxdo-filtered-solved-topic',
      replies: topicReplies,
      solved: true,
      source: 'linuxdo'
    };
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const view = await renderTopic({ onLocateReply, topicDetail: solvedTopic, topicReplies });

    await pressLabels(view, '回复排序，当前正序');
    await fireEvent.press(view.getByText('倒序'));
    mockScrollToIndex.mockClear();
    await pressLabels(view, '只看楼主');
    await fireEvent.changeText(view.getByLabelText('评论内查找'), '不会命中答案');
    await waitFor(() => expect(view.getByText('已加载的回复中没有匹配项')).toBeTruthy());
    expectLabels(view, '只看楼主，已选择', '查看完整解决方案，第 2 楼');

    await pressLabels(view, '查看完整解决方案，第 2 楼');

    await waitFor(() => expect(view.getByLabelText('全部，已选择')).toBeTruthy());
    await waitFor(() => expect(view.getByLabelText('评论内查找').props.value).toBe(''));
    expect(view.getByLabelText('回复排序，当前倒序')).toBeTruthy();
    expect(onLocateReply).toHaveBeenCalledWith({ commentId: 202, floor: 2 });
    await waitFor(() => {
      const acceptedReplyIndex = lastReplyListIndex(2);
      expect(acceptedReplyIndex).toBeGreaterThan(-1);
      expect(mockScrollToIndex).toHaveBeenCalledWith({
        animated: true,
        index: acceptedReplyIndex,
        viewPosition: 0,
        viewOffset: 0
      });
    });
  });

  it('does not scroll on a later search change after sorting produced no matching replies', async () => {
    const view = await renderTopic();
    await fireEvent.changeText(view.getByLabelText('评论内查找'), '无匹配的查找词');
    await waitFor(() => expect(view.queryByTestId('reply-floor-2')).toBeNull());
    mockScrollToIndex.mockClear();
    await showNewestRepliesFirst(view);
    expect(view.getByLabelText('回复排序，当前倒序')).toBeTruthy();
    expect(mockScrollToIndex).not.toHaveBeenCalled();

    await fireEvent.changeText(view.getByLabelText('评论内查找'), 'needle');
    await waitFor(() => expect(view.getByTestId('reply-floor-2')).toBeTruthy());
    expect(mockScrollToIndex).not.toHaveBeenCalled();
  });

  const emojiQuery = forumQueryKeys.emojiUrls('linuxdo');
  const clearEmojiCatalog = () => appQueryClient.removeQueries({ queryKey: emojiQuery });
  const reactionHeart = (view: TopicView) => view.getByTestId('reaction-heart').props.children;

  function reactionPage(
    getDiscourseEmojiUrls: ScreenProps['getDiscourseEmojiUrls'],
    topicDetail = linuxDoTopicWithHeart()
  ) {
    return { getDiscourseEmojiUrls, topicDetail };
  }
  it('copies the original emoji shortcode from a failed topic entry cover', async () => {
    const title = '暂时打不开 :bili_057:';
    appQueryClient.setQueryData(forumQueryKeys.emojiUrls('linuxdo'), {
      bili_057: 'https://cdn3.ldstatic.com/bili.png'
    });
    const screen = await renderTopic({
      topicDetail: { ...topicWithReplies('linuxdo', '3371881', []), title },
      readingEntry: { ...pendingReadingEntry(undefined), ready: false, canResolveTarget: false },
      topicReplies: [],
      topicError: { kind: 'ordinary', message: '暂时无法加载', retryable: true }
    });
    expect(screen.getByText('暂时无法加载')).toBeVisible();
    const header = screen.getByTestId('topic-opening-title');
    expect(within(header).getByLabelText(':bili_057:')).toBeTruthy();
    expect(header.props.selectable).toBe(false);
    const copy = jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true);
    await fireEvent(header, 'longPress');
    expect(copy).toHaveBeenCalledWith(title);
  });

  it('renders the custom emoji in the linux.do opening title when the catalog arrives', async () => {
    const title = '招行万事达撬开龟壳了，纪念一下 :bili_057:';
    const catalog = Promise.withResolvers<DiscourseEmojiUrlMap>();
    clearEmojiCatalog();
    const screen = await renderTopic({
      topicDetail: { ...topicWithReplies('linuxdo', '3371881', []), title },
      getDiscourseEmojiUrls: () => catalog.promise
    });
    const header = () => screen.getByTestId('topic-opening-title');
    expect(header()).toHaveTextContent(title);
    const url = 'https://cdn3.ldstatic.com/bili.png';
    await act(async () => catalog.resolve({ bili_057: url }));
    await waitFor(() => expect(header()).toHaveTextContent('招行万事达撬开龟壳了，纪念一下'));
    expect(header().props.selectable).toBe(false);
    expect(header().props.accessibilityLabel).toBe(title);
    const image = within(header()).getByLabelText(':bili_057:');
    expect(image.props.source.uri).toBe(url);
    await fireEvent(image, 'error');
    expect(header()).toHaveTextContent(title);
    expect(header().props.selectable).toBe(true);
  });

  it('retries the emoji catalog after a same-topic refresh', async () => {
    const linuxdoTopic = linuxDoTopicWithHeart();
    const recovered = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const getDiscourseEmojiUrls = jest
      .fn(() => recovered.promise)
      .mockRejectedValueOnce(new Error('temporary emoji failure'));
    const onRefreshWholeTopic = jest.fn();
    clearEmojiCatalog();
    const view = await renderTopic({
      getDiscourseEmojiUrls,
      onRefreshWholeTopic,
      topicDetail: linuxdoTopic,
      topicError: { kind: 'ordinary', message: 'temporary topic failure', retryable: true }
    });
    try {
      await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1));

      await fireEvent.press(view.getByText('重试'));

      expect(onRefreshWholeTopic).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2));
      expect(reactionHeart(view)).not.toContain('https://linux.do/heart.png');
      await act(async () => recovered.resolve({ heart: 'https://linux.do/heart.png' }));
      await waitFor(() => expect(reactionHeart(view)).toContain('https://linux.do/heart.png'));
    } finally {
      await view.unmount();
      clearEmojiCatalog();
    }
  });

  it('shows an independent catalog success despite a simultaneous challenge and keeps it on refresh', async () => {
    clearEmojiCatalog();
    const subscription = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const action = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const getDiscourseEmojiUrls = jest
      .fn(async (): Promise<DiscourseEmojiUrlMap> => ({ heart: 'https://linux.do/late.png' }))
      .mockReturnValueOnce(subscription.promise)
      .mockReturnValueOnce(action.promise);
    const onRefreshWholeTopic = jest.fn();
    const view = await renderTopic({
      ...reactionPage(getDiscourseEmojiUrls),
      onRefreshWholeTopic,
      topicError: { kind: 'ordinary', message: 'temporary topic failure', retryable: true }
    });
    try {
      await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1));
      const accepted = 'https://linux.do/heart.png';
      await act(async () => {
        const direct = readEmojiCatalogOnce(appQueryClient, getDiscourseEmojiUrls);
        subscription.reject(Object.assign(new Error('验证'), { kind: 'verification-required' }));
        action.resolve({ heart: accepted });
        await direct;
      });
      await waitFor(() => expect(reactionHeart(view)).toContain(accepted));
      await fireEvent.press(view.getByText('重试'));
      expect(onRefreshWholeTopic).toHaveBeenCalledTimes(1);
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
      expect(reactionHeart(view)).toContain(accepted);
    } finally {
      await view.unmount();
      clearEmojiCatalog();
    }
  });

  it('keeps cached Topic reaction icons while backgrounded and on return without another request', async () => {
    const getDiscourseEmojiUrls = jest.fn(async () => ({ heart: 'https://linux.do/network-heart.png' }));
    appQueryClient.setQueryData(emojiQuery, { heart: 'https://linux.do/cached-heart.png' });
    try {
      const page = reactionPage(getDiscourseEmojiUrls);
      const view = await renderTopic({ ...page, active: true });

      expect(reactionHeart(view)).toContain('https://linux.do/cached-heart.png');
      await rerenderTopic(view, { ...page, active: false });
      expect(reactionHeart(view)).toContain('https://linux.do/cached-heart.png');
      await rerenderTopic(view, { ...page, active: true });
      expect(reactionHeart(view)).toContain('https://linux.do/cached-heart.png');
      expect(getDiscourseEmojiUrls).not.toHaveBeenCalled();
    } finally {
      clearEmojiCatalog();
    }
  });

  it('keeps a loaded linux.do emoji catalog for the App process', async () => {
    const getDiscourseEmojiUrls = jest.fn(async () => ({ heart: 'https://linux.do/session-heart.png' }));
    const page = reactionPage(getDiscourseEmojiUrls);
    const defaultOptions = appQueryClient.getDefaultOptions();
    appQueryClient.setDefaultOptions({
      ...defaultOptions,
      queries: { ...defaultOptions.queries, gcTime: 1 }
    });
    clearEmojiCatalog();
    try {
      const first = await renderTopic(page);
      await waitFor(() => expect(reactionHeart(first)).toContain('https://linux.do/session-heart.png'));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      jest.useFakeTimers();
      try {
        await first.unmount();
        await act(() => jest.advanceTimersByTime(2));
      } finally {
        jest.useRealTimers();
      }

      const second = await renderTopic(page);
      expect(reactionHeart(second)).toContain('https://linux.do/session-heart.png');
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      await second.unmount();
    } finally {
      appQueryClient.setDefaultOptions(defaultOptions);
      clearEmojiCatalog();
    }
  });

  it('automatically retries the active emoji catalog and discards an inactive request', async () => {
    const linuxDoTopic: TopicDetail = { ...topic, source: 'linuxdo', reactionSummary: [{ id: 'heart', count: 1 }] };
    const first = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const previous = Promise.withResolvers<DiscourseEmojiUrlMap>();
    let attempts = 0;
    const getDiscourseEmojiUrls = jest.fn(
      async (_options: { signal?: AbortSignal; source: DiscourseSource }): Promise<DiscourseEmojiUrlMap> => {
        attempts += 1;
        if (attempts === 1) return first.promise;
        if (attempts < 8) throw new Error('still offline');
        if (attempts === 8) return previous.promise;
        return { heart: 'https://linux.do/recovered-heart.png' };
      }
    );
    clearEmojiCatalog();
    const page = reactionPage(getDiscourseEmojiUrls, linuxDoTopic);
    const view = await renderTopic(page);
    await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1));
    jest.useFakeTimers();
    try {
      await act(async () => first.reject(new Error('offline')));
      await act(async () => jest.advanceTimersByTimeAsync(999));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
      await act(async () => jest.advanceTimersByTimeAsync(2_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(3);
      for (const delay of [4_000, 8_000, 16_000, 30_000, 30_000]) {
        const calls = getDiscourseEmojiUrls.mock.calls.length;
        await act(async () => jest.advanceTimersByTimeAsync(delay - 1));
        expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(calls);
        await act(async () => jest.advanceTimersByTimeAsync(1));
        expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(calls + 1);
      }
      const previousSignal = getDiscourseEmojiUrls.mock.calls[7]![0].signal;
      await rerenderTopic(view, { ...page, active: false });
      expect(previousSignal?.aborted).toBe(true);
      await act(async () => previous.resolve({ heart: 'https://linux.do/obsolete-heart.png' }));
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(8);
      expect(appQueryClient.getQueryData(emojiQuery)).toBeUndefined();
      await rerenderTopic(view, page);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(reactionHeart(view)).toContain('https://linux.do/recovered-heart.png');
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(9);
    } finally {
      first.resolve({});
      previous.resolve({});
      await view.unmount();
      jest.useRealTimers();
      clearEmojiCatalog();
    }
  });

  it('does not revive a canceled emoji catalog read', async () => {
    const linuxDoTopic: TopicDetail = { ...topic, source: 'linuxdo' };
    const getDiscourseEmojiUrls = jest.fn(async () => {
      throw new RequestCanceledError();
    });
    clearEmojiCatalog();
    const view = await renderTopic({ getDiscourseEmojiUrls, topicDetail: linuxDoTopic });
    await waitFor(() =>
      expect(appQueryClient.getQueryState(emojiRequestKey('linuxdo', 'foreground'))?.status).toBe('error')
    );
    jest.useFakeTimers();
    try {
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      expect(appQueryClient.getQueryData(emojiQuery)).toBeUndefined();
    } finally {
      await view.unmount();
      jest.useRealTimers();
      clearEmojiCatalog();
    }
  });

  it('restarts an unfinished emoji catalog after leaving and reentering the topic', async () => {
    const getDiscourseEmojiUrls = jest
      .fn(async () => ({ heart: 'https://linux.do/recovered-heart.png' }))
      .mockRejectedValueOnce(new Error('offline'));
    const page = reactionPage(getDiscourseEmojiUrls);
    clearEmojiCatalog();
    try {
      const first = await renderTopic(page);
      await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1));
      await first.unmount();

      const second = await renderTopic(page);
      await waitFor(() => expect(reactionHeart(second)).toContain('https://linux.do/recovered-heart.png'));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
      await second.unmount();
    } finally {
      clearEmojiCatalog();
    }
  });

  it('renders a NodeSeek poll at its marker between body blocks', async () => {
    const nodeSeekTopic: TopicDetail = {
      ...topicAt('nodeseek', 'nodeseek-poll-topic', 'https://www.nodeseek.com/post-2-1'),
      contentHtml:
        '<p>投票前正文<br><forum-nodeseek-poll id="source-poll"></forum-nodeseek-poll><br>投票后正文 <img class="sticker" src="/sticker.png"></p>',
      polls: [topicPoll]
    };
    const view = await renderTopic({ signedIn: true, topicDetail: nodeSeekTopic });

    const blocks = view.getAllByText(/投票前正文|来源投票|投票后正文/);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toHaveTextContent(/投票前正文/);
    expect(blocks[1]).toHaveTextContent('来源投票');
    expect(blocks[2]).toHaveTextContent(/投票后正文/);
  });

  it('shows the V2EX topic vote count without exposing a vote action', async () => {
    const v2exTopic: TopicDetail = { ...topic, contentHtml: '<p>正文</p>', upvoteCount: 336 };
    const view = await renderTopic({ topicDetail: v2exTopic });

    const count = view.getByText('UP 票 336');
    for (let node: typeof count | null = count; node; node = node.parent) {
      expect(node.props.accessibilityRole).not.toBe('button');
      expect(node.props.role).not.toBe('button');
      expect(node.props.onPress).toBeUndefined();
    }
  });

  it.each([0, 6])('keeps a title-only V2EX topic with %s votes compact above its replies', async (upvoteCount) => {
    const titleOnly: TopicDetail = { ...topic, contentHtml: '', upvoteCount };
    const view = await renderTopic({ selectedTopic: titleOnly, topicDetail: null });
    const heading = () => view.getByRole('header', { name: topic.title });
    const titleStyle = StyleSheet.flatten(heading().props.style);
    const lineWrapping = heading().props.textBreakStrategy;
    const authorStyle = StyleSheet.flatten(view.getByTestId('topic-author').props.style);
    await rerenderTopic(view, { topicDetail: titleOnly });

    expect(StyleSheet.flatten(heading().props.style)).toEqual(titleStyle);
    expect(heading().props.textBreakStrategy).toBe(lineWrapping);
    expect(StyleSheet.flatten(view.getByTestId('topic-author').props.style)).toEqual(authorStyle);
    expect(view.getAllByText('V2EX')).toHaveLength(1);
    expect(view.getByTestId('topic-author')).toBeVisible();
    expect(view.getByLabelText('评论内查找')).toBeTruthy();
    expect(view.queryByText(/^UP 票 \d+$/)).toBeNull();
    expect(lastFlashListItemTypes).not.toContain('topicPostlude');
    if (upvoteCount) expect(view.getByText(/ · 6 UP 票/)).toBeTruthy();
    else expect(view.queryByText(/UP 票/)).toBeNull();
  });

  it('keeps the opening mounted through the menu and removes the bookmark action on loss of access', async () => {
    mockRealRichText = true;
    const detail = topicWithReplies('nodeseek', '2', []);
    const tree = (decisionFor: TopicActionDecisionFor) => (
      <TopicScreenHarness topicDetail={detail} topicReplies={[]} decisionForOverride={decisionFor} />
    );
    const view = await render(tree(() => ({ allowed: true, reason: 'allowed' })));
    expect(view.getByLabelText('收藏')).toBeEnabled();
    const opening = view.getByText('opening body');
    await pressLabels(view, '更多操作');
    expect(view.getByLabelText('刷新全文')).toBeTruthy();
    await pressLabels(view, '关闭更多操作');
    expect(view.getByText('opening body')).toBe(opening);
    await view.rerender(tree(() => ({ allowed: false, reason: 'login-required' })));
    expect(view.queryByLabelText('收藏')).toBeNull();
    expect(view.getByText('opening body')).toBe(opening);
  });

  it('checks a remembered account only on request and waits for a separate reply tap (ACCOUNT-01)', async () => {
    const topicDetail = topicAt('nodeseek', 'public', 'https://www.nodeseek.com/post-2-1');
    const confirmed = projectTestAccountSessions(
      createSiteSessionStates({ nodeseek: createLoggedInSession('nodeseek') })
    ).nodeseek;
    const remembered = { ...confirmed, identityTrust: 'unknown' as const, hasConfirmedAccount: false };
    const reconcile = jest.fn(async () => undefined);
    const onReplyComposerOpenChange = jest.fn<(open: boolean) => void>();
    const screenFor = (session: typeof confirmed) => ({
      topicDetail,
      accountCheck: { session, reconcile },
      onReplyComposerOpenChange
    });
    const view = await renderTopic(screenFor(remembered));
    expect(view.queryByLabelText('写回复')).toBeNull();
    expect(reconcile).not.toHaveBeenCalled();
    await pressLabels(view, '核对账号');
    expect(reconcile).toHaveBeenCalledTimes(1);
    await rerenderTopic(view, screenFor({ ...remembered, isVerifying: true }));
    expect(view.getByLabelText('核对账号')).toBeDisabled();
    await rerenderTopic(view, screenFor({ ...remembered, lastError: 'offline' }));
    expect(view.getByLabelText('核对账号')).toBeEnabled();
    expect(view.getByText('重试核对')).toBeTruthy();
    expect(reconcile).toHaveBeenCalledTimes(1);
    await pressLabels(view, '核对账号');
    await rerenderTopic(view, screenFor(confirmed));
    expect(reconcile.mock.calls).toEqual([
      ['nodeseek', 'initial'],
      ['nodeseek', 'retry']
    ]);
    expect(view.queryByLabelText('核对账号')).toBeNull();
    expect(onReplyComposerOpenChange).not.toHaveBeenCalled();
    await pressLabels(view, '写回复');
    expect(onReplyComposerOpenChange).toHaveBeenCalledWith(true);
  });

  it('keeps a remembered account unavailable during handoff, logout and failed restoration (ACCOUNT-01)', async () => {
    const topicDetail = topicAt('linuxdo', 'public', 'https://linux.do/t/topic-1');
    const session = projectTestAccountSessions(
      createSiteSessionStates({ linuxdo: createLoggedInSession('linuxdo') })
    ).linuxdo;
    const remembered = { ...session, identityTrust: 'unknown' as const, hasConfirmedAccount: false };
    const reconcile = jest.fn(async () => undefined);
    const view = await renderTopic({ topicDetail, accountCheck: { session: remembered, reconcile } });
    expect(view.getByLabelText('核对账号')).toBeEnabled();
    for (const blocked of [
      { handoffPending: true },
      { logoutPending: true },
      { loggingOut: true },
      { restoreFailed: true },
      { currentUser: undefined }
    ] as const) {
      await rerenderTopic(view, { topicDetail, accountCheck: { session: { ...remembered, ...blocked }, reconcile } });
      expectNoLabels(view, '核对账号', '写回复');
    }
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('keeps V2EX read-only and exposes reply composition only for an authorized writable source', async () => {
    const onReplyComposerOpenChange = jest.fn<(open: boolean) => void>();
    const view = await renderTopic();
    expect(view.getByLabelText('跳到楼层')).toBeEnabled();
    expect(view.queryByLabelText('写回复')).toBeNull();
    await rerenderTopic(view, { signedIn: true, onReplyComposerOpenChange });
    expect(view.queryByLabelText('写回复')).toBeNull();

    const nodeSeekTopic: TopicDetail = topicAt('nodeseek', 'nodeseek-writable', 'https://www.nodeseek.com/post-2-1');
    await rerenderTopic(view, { signedIn: true, selectedTopic: nodeSeekTopic, topicDetail: null, topicBusy: true });
    expect(view.queryByLabelText('写回复')).toBeNull();
    await rerenderTopic(view, { signedIn: true, topicDetail: nodeSeekTopic, onReplyComposerOpenChange });
    expect(view.getAllByLabelText('写回复')).toHaveLength(1);
    expect(within(view.getByTestId('topic-detail-loaded')).queryByLabelText('写回复')).toBeNull();
    await pressLabels(view, '写回复');
    expect(onReplyComposerOpenChange).toHaveBeenCalledWith(true);
  });

  it('opens the floor picker above its left footer and sends typed floors to the in-page locator', async () => {
    const buttonTop = 650;
    const layerHeight = 800;
    jest
      .mocked(nativeHostMocks.view.measureInWindow)
      .mockImplementation((callback) => callback(16, buttonTop, 112, 56));
    const writableTopic = writableLinuxDoTopic();
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const view = await renderTopic({ signedIn: true, onLocateReply, topicDetail: writableTopic });
    const button = view.getByLabelText('跳到楼层');
    const reply = view.getByLabelText('写回复');
    const footer = view.getByTestId('topic-reply-actions');
    expect(StyleSheet.flatten(footer.props.style)).toMatchObject({
      left: 16,
      right: 16,
      justifyContent: 'space-between'
    });
    expect(within(button).getByTestId('navigation-glass-control').props.blurTarget.current).toBe(
      within(reply).getByTestId('navigation-glass').props.blurTarget.current
    );

    await fireEvent.changeText(view.getByLabelText('评论内查找'), '原有筛选');
    const keyboard = jest.spyOn(Keyboard, 'metrics').mockReturnValue(undefined);
    try {
      await fireEvent.press(button);
    } finally {
      keyboard.mockRestore();
    }
    await fireEvent(view.getByTestId('topic-reply-floor-menu').parent!, 'layout', layoutEvent(360, layerHeight));
    expect(StyleSheet.flatten(view.getByTestId('topic-reply-floor-menu').props.style)).toMatchObject({
      left: 16,
      bottom: layerHeight - buttonTop + 8,
      width: 116
    });
    const jump = view.getByRole('button', { name: '跳转' });
    await fireEvent.changeText(view.getByLabelText('楼层编号'), '0');
    expect(jump).toBeDisabled();
    await fireEvent.press(jump);
    expect(onLocateReply).not.toHaveBeenCalled();

    await fireEvent.changeText(view.getByLabelText('楼层编号'), '128');
    await fireEvent.press(jump);
    expect(onLocateReply).toHaveBeenCalledTimes(1);
    expect(onLocateReply).toHaveBeenCalledWith({ floor: 128 });
    expect(view.getByLabelText('评论内查找').props.value).toBe('');
    expect(view.queryByLabelText('楼层编号')).toBeNull();
  });

  it('loads the NodeSeek menu extent on demand, cancels on close and retains the confirmed last floor', async () => {
    jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => callback(16, 650, 112, 56));
    const replies = Array.from({ length: 10 }, (_, index) => createTestReply(index + 1, 'reader', '<p>正文</p>'));
    const detail: TopicDetail = {
      ...topicWithReplies('nodeseek', '856117', replies),
      replyCount: undefined,
      replyWatermark: undefined,
      nodeSeekLastPage: 4,
      replyHasMore: true
    };
    type MenuQuery = NonNullable<ScreenRead['replyFloorMenuQuery']>;
    type MenuResult = Awaited<ReturnType<MenuQuery['queryFn']>>;
    const pending = Promise.withResolvers<MenuResult>();
    const tail: MenuResult = {
      order: 'oldest',
      pages: [
        {
          items: [createTestReply(32, 'reader', '<p>末楼</p>')],
          position: { kind: 'cursor', page: 4, offset: null },
          replyWatermark: 32,
          currentOffset: 30,
          currentPage: 4,
          hasMore: false,
          nextPage: null
        }
      ]
    };
    let signal: AbortSignal | undefined;
    const queryFn = jest
      .fn<MenuQuery['queryFn']>()
      .mockImplementationOnce((context) => {
        signal = context.signal;
        return pending.promise;
      })
      .mockImplementationOnce(async () => {
        throw new Error('原站未确认末楼');
      })
      .mockImplementation(async () => tail);
    const view = await renderTopic({
      topicDetail: detail,
      selectedTopic: { ...detail, replyCount: 96 },
      topicReplies: replies,
      replyFloorMenuQuery: { queryKey: ['menu', detail.id], queryFn }
    });
    expect(queryFn).not.toHaveBeenCalled();
    await pressLabels(view, '跳到楼层');
    expect(signal?.aborted).toBe(false);
    expect(view.getByLabelText('正在读取末楼')).toBeTruthy();
    const range = () => view.getByLabelText('选择楼层').props.accessibilityValue?.text;
    expect(range()).toBe('可选至第 10 楼');
    await pressLabels(view, '关闭楼层菜单');
    await waitFor(() => expect(signal?.aborted).toBe(true));
    pending.resolve(tail);
    await pressLabels(view, '跳到楼层');
    await waitFor(() => expect(view.getByLabelText('重试末楼')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('楼层编号'), '31');
    await pressLabels(view, '重试末楼');
    await waitFor(() => expect(range()).toBe('可选至第 32 楼'));
    expect(view.getByLabelText('楼层编号').props.value).toBe('31');
    await pressLabels(view, '关闭楼层菜单', '跳到楼层');
    expect(range()).toBe('可选至第 32 楼');
    expect(queryFn).toHaveBeenCalledTimes(3);
  });

  it('fits a five-digit floor label at a doubled system font scale', async () => {
    const original = Dimensions.get('window');
    await act(async () => Dimensions.set({ window: { ...original, width: 360, fontScale: 2 } }));
    try {
      jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => callback(16, 650, 112, 56));
      const largeTopic: TopicDetail = { ...topic, source: 'linuxdo', replyWatermark: 90_000 };
      const view = await renderTopic({ topicDetail: largeTopic });
      await pressLabels(view, '跳到楼层');
      const width = StyleSheet.flatten(view.getByTestId('topic-reply-floor-menu').props.style).width;
      expect(width).toBeGreaterThanOrEqual(24 + 28 * (2 + 5 / 2));
      expect(width).toBeLessThanOrEqual(344);
    } finally {
      await act(async () => Dimensions.set({ window: original }));
    }
  });

  it('shows the last visible floor at the end and lets the reader select a floor directly', async () => {
    mockMeasuredReplyRows();
    const writableTopic: TopicDetail = { ...writableLinuxDoTopic(), replyWatermark: 120 };
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const screen = (canShowTopic: boolean) => (
      <TopicScreenHarness
        signedIn
        onLocateReply={onLocateReply}
        topicDetail={writableTopic}
        readingEntry={{
          ready: canShowTopic,
          canShowTopic,
          canResolveTarget: canShowTopic,
          anchor: undefined,
          location: undefined,
          onViewportConfirmed: noop,
          failed: noop
        }}
      />
    );
    const view = await render(screen(false));
    const rows = currentRows();
    const opening = rows.findIndex((row) => row.type === 'topicHeader');
    const second = lastReplyListIndex(2);
    const third = lastReplyListIndex(3);
    const report = (...indices: number[]) => act(() => reportVisibleIndices(rows, ...indices));
    const footerValue = () => floorLabel(view);
    await report(third, second);
    expect(footerValue()).toBe('楼层');
    expect(view.getByLabelText('跳到楼层')).toBeDisabled();
    await view.rerender(screen(true));
    await report(opening);
    expect(footerValue()).toBe('主楼');

    const viewportHeight = (third - second) * 100 + 60;
    const contentHeight = (third + 1) * 100;
    const scroll = (y: number) => act(() => scrollWithViewport(y, viewportHeight, 320, contentHeight));
    await scroll(third * 100 - viewportHeight);
    // Retain a pending token for a row that currently starts outside the viewport.
    await report(third, second);
    expect(footerValue()).toBe('第 2 楼');
    const thirdFloorEdge = third * 100 - viewportHeight;
    await scroll(thirdFloorEdge + 0.25 / PixelRatio.get());
    expect(footerValue()).toBe('第 2 楼');
    await scroll(thirdFloorEdge + 0.75 / PixelRatio.get());
    expect(footerValue()).toBe('第 3 楼');
    await scroll(contentHeight - viewportHeight);
    expect(footerValue()).toBe('第 3 楼');
    await report();
    expect(footerValue()).toBe('第 3 楼');
    await scroll(contentHeight - viewportHeight - 20);
    await report(second, third);

    await pressLabels(view, '跳到楼层');
    const picker = view.getByTestId('topic-reply-floor-menu');
    expect(within(picker).getByRole('menuitem', { name: '第 3 楼', selected: true })).toBeTruthy();
    await fireEvent.press(within(picker).getByRole('menuitem', { name: '第 4 楼' }));
    expect(onLocateReply).toHaveBeenCalledTimes(1);
    expect(onLocateReply).toHaveBeenCalledWith({ floor: 4 });
    expect(view.queryByTestId('topic-reply-floor-menu')).toBeNull();
    expect(view.getByLabelText('跳到楼层')).toBeEnabled();
    expect(view.getByLabelText('写回复')).toBeEnabled();
    await beginReplyDrag(third * 100);
    await scrollReplies(third * 100);
    await scrollReplies(third * 100 + 20);
    expect(view.queryByLabelText('跳到楼层')).toBeNull();
    await scrollReplies(third * 100);
    expect(view.getByLabelText('跳到楼层')).toBeEnabled();
  });

  it('reports the lowest on-screen reply in descending order even when its floor number is smaller', async () => {
    mockMeasuredReplyRows();
    const view = await renderTopic();
    await showNewestRepliesFirst(view);
    await rerenderTopic(view, { topicReplies: sourceReplies.toReversed() });
    const rows = currentRows();
    const higher = lastReplyListIndex(3);
    const lower = lastReplyListIndex(2);
    expect(higher).toBeGreaterThanOrEqual(0);
    expect(lower).toBeGreaterThan(higher);
    await act(() => {
      const offset = higher * 100 + 20;
      scrollWithViewport(offset, (lower + 1) * 100 - offset);
      reportVisibleIndices(rows, lower, higher);
    });
    expect(floorLabel(view)).toBe('第 2 楼');
  });

  it.each(['menu', 'reference', 'automatic'] as const)(
    '[TOPIC-01, TOPIC-03] wakes idle reading only for user jumps (%s)',
    async (action) => {
      let now = 0;
      const queryClient = new QueryClient();
      const send = jest.fn(async (_batch: { timings: Record<number, number> }) => undefined);
      const reading = createDiscourseReadingRuntime({
        onVerificationRequired: () => undefined,
        queryClient,
        scope: () => 'idle-reader',
        send,
        now: () => now
      });
      const replies = [{ ...sourceReplies[1], replyTarget: { floor: 3 } }, sourceReplies[2]];
      const props = {
        topicDetail: topicWithReplies('linuxdo', '123', replies),
        topicReplies: replies,
        readingRuntime: reading
      };
      const view = await renderTopic(props);
      const showFloor = (floor: number) =>
        act(() => {
          const rows = currentRows();
          const index = rows.findIndex((row) => topicListReadingFloor(row) === floor);
          expect(index).toBeGreaterThanOrEqual(0);
          scrollWithViewport(index * 900, 800);
          reportVisibleIndices(rows, index);
        });
      try {
        await showFloor(1);
        now = 181000;
        await showFloor(1);
        expect(reading.state()['123']?.anchor?.floor).toBe(1);
        if (action === 'menu') {
          await pressLabels(view, '跳到楼层');
          await fireEvent.changeText(view.getByLabelText('楼层编号'), '3');
          await fireEvent.press(view.getByRole('button', { name: '跳转' }));
        } else if (action === 'reference')
          await fireEvent.press(view.getByRole('link', { name: '定位回复目标，第 3 楼' }));
        else await rerenderTopic(view, { ...props, targetReply: { floor: 3, readingResume: true } });
        expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
        await showFloor(3);
        now += 2000;
        await view.unmount();
        const result = reading.state()['123'];
        expect(result?.anchor?.floor).toBe(action === 'automatic' ? 1 : 3);
        expect(result?.readPosts[3]).toBe(action === 'automatic' ? undefined : true);
        expect(result?.readPosts[2]).toBeUndefined();
        expect(send.mock.calls.reduce((sum, [batch]) => sum + (batch.timings[3] ?? 0), 0)).toBe(
          action === 'automatic' ? 0 : 2000
        );
      } finally {
        reading.dispose();
        queryClient.clear();
      }
    }
  );

  it.each(['separator', 'unmeasured row'])('anchors at the first readable reply after a %s', async (previous) => {
    let now = 0;
    const queryClient = new QueryClient();
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient,
      scope: () => 'reading-at-separator',
      send: async () => undefined,
      now: () => now
    });
    const detail: TopicDetail = { ...topic, source: 'linuxdo' };
    mockMeasuredReplyRows();
    const view = await renderTopic({ topicDetail: detail, readingRuntime: reading });
    const rows = currentRows();
    const first = rows.findIndex((row) => topicListReadingFloor(row) === 2);
    const next = rows.findIndex((row) => topicListReadingFloor(row) === 3);
    if (previous === 'unmeasured row') {
      mockGetLayout.mockImplementation((index) => ({
        x: 0,
        y: index === first ? 1600 + next * 100 : index * 100,
        width: 320,
        height: 100,
        isHeightMeasured: index !== first
      }));
    }
    await act(() => {
      reportVisibleIndices(rows, first, next);
      lastFlashListProps.onScroll(mockReplyListScrollEvent((first + 1) * 100 - 5));
    });
    now += 1200;
    await view.unmount();
    try {
      expect(reading.state()[detail.id]?.anchor).toMatchObject({ floor: 3, rowKey: rows[next].key, offset: 0 });
    } finally {
      reading.dispose();
      queryClient.clear();
    }
  });

  it('hides the topic reply action while reading down and reveals it on a deliberate upward scroll', async () => {
    const writableTopic = writableLinuxDoTopic();
    const screen = (item = writableTopic) => <TopicScreenHarness signedIn topicDetail={item} />;
    const view = await render(screen());
    const bottomPadding = StyleSheet.flatten(lastFlashListProps.contentContainerStyle).paddingBottom;
    const scroll = (y: number) => fireEvent.scroll(view.getByTestId('topic-detail-loaded'), uncorrectedScroll(y));

    expect(view.getByLabelText('写回复')).toBeEnabled();
    await scroll(0);
    await scroll(4);
    await scroll(8);
    expect(view.getByLabelText('写回复')).toBeEnabled();
    const readingListProps = lastFlashListProps;
    await scroll(16);
    expectNoLabels(view, '写回复', '跳到楼层');
    expect(view.getByLabelText('写回复', { includeHiddenElements: true })).toBeDisabled();
    expect(StyleSheet.flatten(lastFlashListProps.contentContainerStyle).paddingBottom).toBe(bottomPadding);
    expect(lastFlashListProps === readingListProps).toBe(true);

    const rendersWhileHidden = mockReplyComposerSheet.mock.calls.length;
    for (let y = 20; y <= 800; y += 4) await scroll(y);
    expect(mockReplyComposerSheet.mock.calls.length).toBe(rendersWhileHidden);
    for (const y of [840, 837, 844, 841]) await scroll(y);
    expect(view.queryByLabelText('写回复')).toBeNull();
    await scroll(830);
    expect(view.getByLabelText('写回复')).toBeEnabled();
    expect(view.getByLabelText('跳到楼层')).toBeEnabled();
    expect(lastFlashListProps === readingListProps).toBe(true);

    for (const y of [9200, 9220, 9200]) await scroll(y);
    expect(view.queryByLabelText('写回复')).toBeNull();
    await scroll(9187);
    expect(view.getByLabelText('写回复')).toBeEnabled();
    await scroll(-10);
    expect(view.getByLabelText('写回复')).toBeEnabled();
    await scroll(20);
    expect(view.queryByLabelText('写回复')).toBeNull();
    await view.rerender(screen({ ...writableTopic, id: 'another-topic' }));
    expect(view.getByLabelText('写回复')).toBeEnabled();
  });

  it('reserves room for the floating reply action and keeps the reading layout and draft during composition', async () => {
    const writableTopic = writableLinuxDoTopic();
    const hook = await renderHook(() => useTopicSessionController({ notify: jest.fn(), topic: writableTopic }));
    const screen = (appActive = true) => (
      <TopicScreenHarness
        active={appActive}
        signedIn
        composerRouteFocused
        topicDetail={writableTopic}
        sessionOverride={hook.result.current}
      />
    );
    const view = await render(screen());
    const entry = view.getByLabelText('写回复');
    const bar = entry.parent;
    if (!bar) throw new Error('reply action container missing');
    await fireEvent(bar, 'layout', layoutEvent(120, 120));
    const bottomPadding = StyleSheet.flatten(lastFlashListProps.contentContainerStyle).paddingBottom;
    expect(bottomPadding).toBeGreaterThanOrEqual(152);
    await fireEvent.press(entry);
    await view.rerender(screen());

    expect(mockReplyComposerSheet.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ visible: true, intent: { kind: 'new' } })
    );
    await view.rerender(screen(false));
    expect(mockReplyComposerSheet.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ visible: true, routeActive: true })
    );
    await view.rerender(screen());
    expect(view.queryByLabelText('写回复')).toBeNull();
    const hiddenEntry = view.getByLabelText('写回复', { includeHiddenElements: true });
    expect(hiddenEntry).toBeDisabled();
    expect(hiddenEntry.parent).toBe(bar);
    expect(bar.props.pointerEvents).toBe('none');
    const openedComposer = hook.result.current.state.replyComposerIntent;
    await fireEvent.press(hiddenEntry);
    expect(hook.result.current.state.replyComposerIntent).toBe(openedComposer);
    expect(StyleSheet.flatten(lastFlashListProps.contentContainerStyle).paddingBottom).toBe(bottomPadding);
    await act(async () => {
      mockReplyComposerSheet.mock.lastCall?.[0].onReplySnapshot(nonEmptyRichSnapshot(1, '读到最后留下的草稿'));
      mockReplyComposerSheet.mock.lastCall?.[0].onReplyComposerOpenChange(false);
    });
    await view.rerender(screen());
    expect(view.getByLabelText('写回复')).toBeEnabled();
    await pressLabels(view, '写回复');
    await view.rerender(screen());
    const reopened = mockReplyComposerSheet.mock.lastCall?.[0];
    expect(reopened?.visible).toBe(true);
    expect(reopened?.replyContent).toBe('读到最后留下的草稿');
    expect(reopened?.intent).toEqual({ kind: 'new' });
  });

  it('distinguishes unmatched replies from an empty topic and keeps refresh recovery in one place', async () => {
    const view = await renderTopic();
    await fireEvent.changeText(view.getByLabelText('评论内查找'), 'no-matching-local-reply');
    await waitFor(() => expect(view.getByText('已加载的回复中没有匹配项')).toBeVisible());
    expect(view.queryByText('暂无回复')).toBeNull();
    await rerenderTopic(view, { repliesError: { kind: 'ordinary', message: '刷新失败', retryable: true } });
    expect(view.getAllByText('重试评论')).toHaveLength(1);
    await rerenderTopic(view);
    await pressLabels(view, '显示全部回复');
    expect(view.getByLabelText('评论内查找').props.value).toBe('');
    await waitFor(() => expect(view.queryByText('已加载的回复中没有匹配项')).toBeNull());
  });

  it('shows a single detail loading state before the selected topic is available', async () => {
    const view = await renderTopic({ topicDetail: null, topicBusy: true });

    expect(await view.findByLabelText('正在加载正文')).toBeVisible();
    const header = /^回复(?:列表)?(?:\s+\d+ 条)?$/;
    expect(view.queryByText(header)).toBeNull();
    expect(view.queryByLabelText('评论内查找')).toBeNull();
    await rerenderTopic(view);
    expect(view.getByText(header)).toHaveTextContent('回复 3 条');
    expect(view.getByLabelText('评论内查找')).toBeVisible();
  });

  it('keeps the selected title visible until native cells draw the received topic', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    mockFlashListLayoutReady = false;
    const detail = { ...topic, contentHtml: '<p>首帧正文</p>' };
    try {
      const view = await renderTopic({ topicDetail: null, topicBusy: true });
      expect(view.getByRole('header', { name: topic.title })).toBeVisible();
      expect(view.getByLabelText('正在加载正文')).toBeVisible();
      await rerenderTopic(view, { selectedTopic: topic, topicDetail: detail });
      expect(view.getByRole('header', { name: topic.title })).toBeVisible();
      expect(view.queryByTestId('topic-detail-loaded')).toBeNull();
      expect(view.queryByLabelText('正在定位阅读位置')).toBeNull();
      await act(() => jest.advanceTimersByTime(200));
      mockFlashListLayoutReady = true;
      await rerenderTopic(view, { selectedTopic: topic, topicDetail: detail });
      expect(view.getByRole('header', { name: topic.title })).toBeVisible();
      expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
      expect(view.queryByLabelText('正在加载正文', { includeHiddenElements: true })).toBeNull();
    } finally {
      mockFlashListLayoutReady = true;
      jest.useRealTimers();
    }
  });

  it('[TOPIC-04] samples the current linux.do row on both refreshes without a drag or new viewability event', async () => {
    const topicReplies = [28, 29, 30, 31, 32, 33].map((floor) =>
      createTestReply(floor, 'alice', '<p>reply</p>', { commentId: floor + 100 })
    );
    const topicDetail = topicWithReplies('linuxdo', '887', topicReplies);
    const refresh = jest.fn<(anchor?: unknown) => void>();
    const view = await renderTopic({
      topicDetail,
      topicReplies,
      onRefreshReplies: refresh,
      onRefreshWholeTopic: refresh
    });
    const first = lastReplyListIndex(28);
    const next = lastReplyListIndex(29);
    let measured = true;
    mockGetLayout.mockImplementation((index) => ({
      x: 0,
      y: index * 540,
      width: 320,
      height: 540,
      isHeightMeasured: measured || index !== first
    }));
    mockComputeVisibleIndices.mockReturnValue({ startIndex: first, endIndex: lastReplyListIndex(32) });
    await act(() => {
      reportVisibleIndices(currentRows(), next);
      lastFlashListProps.onScrollPositionSync({
        offset: first * 540 + 372,
        previousOffset: 0,
        correction: 0,
        viewportLength: 1870,
        cycleId: 2,
        requestId: 7,
        newCycle: true
      });
    });
    await pressLabels(view, '更多操作', '刷新评论');
    expect(refresh).toHaveBeenLastCalledWith(
      expect.objectContaining({
        commentId: 128,
        floor: 28,
        offset: 372,
        lastVisible: { commentId: 132, floor: 32 }
      })
    );
    measured = false;
    await pressLabels(view, '更多操作', '刷新全文');
    expect(refresh).toHaveBeenLastCalledWith(
      expect.objectContaining({
        commentId: 129,
        floor: 29,
        offset: -168,
        lastVisible: { commentId: 132, floor: 32 }
      })
    );
  });

  it.each(['刷新全文', '刷新评论'])('shows progress for %s and keeps the current content usable', async (label) => {
    const result = Promise.withResolvers<void>();
    const onRefreshWholeTopic = jest.fn<(anchor?: unknown) => Promise<void>>(() => result.promise);
    const onRefreshReplies = jest.fn<(anchor?: unknown) => Promise<void>>(() => result.promise);
    const view = await renderTopic({ onRefreshWholeTopic, onRefreshReplies });
    mockMeasuredReplyRows();
    const index = lastReplyListIndex(2);
    await act(() => {
      scrollWithViewport(index * 100 + 17 + (mockGetFirstItemOffset() || 0), 320);
      reportVisibleIndices(currentRows(), index);
    });
    await pressLabels(view, '更多操作');
    await fireEvent.press(view.getByLabelText(label));
    const progress = label === '刷新全文' ? '正在刷新全文' : '正在刷新评论';
    await rerenderTopic(view, { onRefreshWholeTopic, onRefreshReplies, topicBusy: label === '刷新全文' });
    expect(view.queryByTestId('reply-floor-2')).toBeVisible();
    expect(view.getByLabelText(progress).props.accessibilityState.busy).toBe(true);
    expect(view.getByText(topic.title)).toBeVisible();
    await pressLabels(view, '更多操作');
    expect(view.getByLabelText('原站打开')).toBeVisible();
    expect(view.getByLabelText(label)).toBeDisabled();
    await fireEvent.press(view.getByLabelText(label));
    expect(onRefreshWholeTopic).toHaveBeenCalledTimes(label === '刷新全文' ? 1 : 0);
    expect(onRefreshReplies).toHaveBeenCalledTimes(label === '刷新评论' ? 1 : 0);
    expect(label === '刷新全文' ? onRefreshWholeTopic : onRefreshReplies).toHaveBeenCalledWith(
      expect.objectContaining({ floor: 2, offset: 17, rowKey: currentRows()[index].key })
    );
    await act(() => result.resolve());
    await waitFor(() => expect(view.queryByLabelText(progress)).toBeNull());
  });

  it('keeps the current topic refresh visible when the previous topic finishes', async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const view = await renderTopic({ onRefreshWholeTopic: () => first.promise });
    await pressLabels(view, '更多操作', '刷新全文');
    const nextTopic = { ...topic, id: 'another-topic', title: '正在读的主题' };
    await rerenderTopic(view, { topicDetail: nextTopic, onRefreshWholeTopic: () => second.promise });
    expect(view.queryByLabelText('正在刷新全文')).toBeNull();
    await pressLabels(view, '更多操作', '刷新全文');
    await act(() => first.resolve());
    expect(view.getByLabelText('正在刷新全文')).toBeVisible();
    await act(() => second.resolve());
    await waitFor(() => expect(view.queryByLabelText('正在刷新全文')).toBeNull());
  });

  it('offers verification and retry actions when a NodeSeek topic cannot be read', async () => {
    const onRefreshWholeTopic = jest.fn<() => void>();
    const onVerifyOpening = jest.fn(async () => {});
    const selectedTopic: Topic = topicAt('nodeseek', 'nodeseek-topic-1', 'https://www.nodeseek.com/post-1-1');
    const view = await renderTopic({
      selectedTopic,
      topicDetail: null,
      topicError: {
        kind: 'verification-required',
        message: 'NodeSeek 需要完成验证后继续。',
        retryable: true,
        verificationRequired: true
      },
      onRefreshWholeTopic,
      onVerifyOpening
    });

    expect(view.getByText('NodeSeek 需要完成验证后继续。')).toBeTruthy();
    expect(view.queryByText('加载中')).toBeNull();
    await pressLabels(view, '去验证', '重试');
    expectCalledOnce({ onVerifyOpening, onRefreshWholeTopic });
  });

  it('disables reply pagination while the next page is loading', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const props = { replyNextCursor: replyCursor(2, null), onLoadMoreReplies };
    const view = await renderTopic(props);

    await pressLabels(view, '加载更多回复');
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    await rerenderTopic(view, { ...props, loadingMoreReplies: true });
    const loadingAction = view.getByRole('button', { name: '加载更多回复', busy: true });
    expect(loadingAction).toBeDisabled();
    await fireEvent.press(loadingAction);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
  });

  it('confirms the ordered reply boundary immediately after the final window', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const view = await renderTopic({ replyNextCursor: replyCursor(2, null), onLoadMoreReplies });

    await pressLabels(view, '加载更多回复');
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    await rerenderTopic(view, { onLoadMoreReplies });
    expect(view.queryByLabelText('加载更多回复')).toBeNull();
    expect(view.getByTestId('terminal-reply')).toBeVisible();
    expect(view.getByLabelText('已到最新回复')).toBeVisible();
    expect(view.getAllByText(/^reply-|^已到最新回复$/).at(-1)).toHaveTextContent('已到最新回复');
    await act(async () => dragReplies(8900, 9000));
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    await showNewestRepliesFirst(view);
    expect(view.getByText('已到最早回复')).toBeTruthy();
  });

  it('shows the partial V2EX prefix and keeps its reply order control available', async () => {
    const partialTopic: TopicDetail = {
      ...topic,
      replyCount: 106,
      replies: sourceReplies,
      replyCompleteness: 'partial',
      replyHasMore: true,
      replyNextPage: null
    };
    const view = await renderTopic({ replyRowsPartial: true, topicDetail: partialTopic });

    expectTexts(view, '部分评论未能读取，已显示 3 条', '3 条');
    expect(view.queryByText(/评论正在同步/)).toBeNull();
    expectLabels(view, '评论内查找', '只看楼主', '回复排序，当前正序');
    expect(view.queryByLabelText('已到最新回复')).toBeNull();

    const unknownCountTopic = { ...partialTopic, replyCount: undefined };
    await rerenderTopic(view, { replyRowsPartial: true, topicDetail: unknownCountTopic });
    expect(view.getByText('部分评论未能读取，已显示 3 条')).toBeTruthy();

    await rerenderTopic(view, {
      replyRowsPartial: true,
      repliesError: { kind: 'ordinary', message: '回复总数仍未同步', retryable: true },
      topicDetail: partialTopic
    });
    expect(view.getAllByText(/^reply-/)).toHaveLength(3);
    expectTexts(view, '回复总数仍未同步', '重试评论');
    await showNewestRepliesFirst(view);
    expect(view.getByLabelText('回复排序，当前倒序')).toBeTruthy();
    expect(view.queryByLabelText('已到最新回复')).toBeNull();
  });

  it('shows a non-V2EX partial hint without hiding server reply order', async () => {
    const partialTopic: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-1-1',
      replyCount: 106,
      replies: sourceReplies,
      replyCompleteness: 'partial',
      replyHasMore: false,
      replyNextPage: null
    };
    const view = await renderTopic({ replyRowsPartial: true, topicDetail: partialTopic, topicReplies: sourceReplies });

    expectTexts(view, '部分评论未能读取，已显示 3 条', '3 条');
    expect(view.getByLabelText('回复排序，当前正序')).toBeTruthy();
    expect(view.queryByLabelText('已到最新回复')).toBeNull();
  });

  it('waits to scroll to a V2EX floor outside the prefix until the target arrives', async () => {
    const prefix = sourceReplies.slice(0, 1);
    const syncingTopic: TopicDetail = {
      ...topic,
      replies: prefix,
      replyHasMore: true,
      replyNextPage: null
    };
    const view = await renderTopic({
      replyRowsPartial: true,
      targetReply: { floor: 2 },
      topicDetail: syncingTopic,
      topicReplies: prefix
    });

    expect(mockScrollToIndex).not.toHaveBeenCalled();

    const completeTopic = { ...syncingTopic, replies: sourceReplies, replyHasMore: false };
    await rerenderTopic(view, { targetReply: { floor: 2 }, topicDetail: completeTopic, topicReplies: sourceReplies });

    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
    expectJumpToFloor(2);
  });

  it.each(['above', 'below'] as const)(
    'waits for reply order placement %s the trigger and ignores measurements from an inactive route',
    async (side) => {
      const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
      jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => measurements.push(callback));
      const view = await renderTopic();
      const { height, width } = Dimensions.get('window');
      const y = side === 'above' ? height - 100 : 200;

      await pressLabels(view, '回复排序，当前正序');
      expect(view.queryByLabelText('关闭回复排序菜单')).toBeNull();
      await act(() => measurements[0](220, y, 80, 36));
      expect(view.getByLabelText('关闭回复排序菜单').parent?.children[1]).toHaveStyle({
        right: Math.max(8, width - 300),
        ...(side === 'above' ? { bottom: 104 } : { top: 240 })
      });

      await pressLabels(view, '关闭回复排序菜单', '回复排序，当前正序');
      await rerenderTopic(view, { active: false });
      await act(() => measurements[1](220, y, 80, 36));
      await rerenderTopic(view);
      expect(view.queryByLabelText('关闭回复排序菜单')).toBeNull();
      await pressLabels(view, '回复排序，当前正序');
      await act(() => measurements[1](220, y, 80, 36));
      expect(view.queryByLabelText('关闭回复排序菜单')).toBeNull();
      await act(() => measurements[2](220, y, 80, 36));
      expect(view.getByLabelText('关闭回复排序菜单')).toBeTruthy();
    }
  );

  it('scales the reply order control, menu and boundary with the interface text size', async () => {
    const settings = { ...readerData.settings, uiFontScale: 1.3 };
    const value = { settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) };
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ReaderStyleProvider value={value}>{children}</ReaderStyleProvider>
    );
    const view = await render(<TopicScreenHarness />, { wrapper });

    const orderButton = view.getByLabelText('回复排序，当前正序');
    const orderButtonStyle = StyleSheet.flatten(orderButton.props.style);
    expect(
      orderButtonStyle.minHeight + orderButton.props.hitSlop.top + orderButton.props.hitSlop.bottom
    ).toBeGreaterThanOrEqual(48);
    expect(StyleSheet.flatten(view.getByText('正序').props.style).fontSize).toBe(16);
    expect(StyleSheet.flatten(view.getByLabelText('已到最新回复').props.style).fontSize).toBe(16);

    await pressLabels(view, '回复排序，当前正序');
    const menuText = within(view.getByLabelText('正序')).getByText('正序');
    expect(StyleSheet.flatten(menuText.props.style)).toEqual(expect.objectContaining({ fontSize: 17, lineHeight: 23 }));
  });

  it('prefetches the previous page before the button appears and repeats only on reader movement', async () => {
    const page = (start: number) =>
      Array.from({ length: 10 }, (_, index) => ({
        ...sourceReplies[0],
        commentId: start + index,
        floor: start + index
      }));
    const windowReplies = page(101);
    const windowTopic = topicWithReplies('nodeseek', '101', windowReplies);
    const { receivePrevious, onLoadPreviousReplies } = await renderPreviousWindow({
      topicDetail: windowTopic,
      topicReplies: windowReplies
    });
    const boundaryY = windowStartY(200, 200);
    const scroll = (dy: number, correction = 0) => scrollReplies(boundaryY + dy, correction, undefined, 20000);
    const visible = currentRows()
      .filter((row) => row.type === 'reply')
      .slice(3, 6);
    expect(visible).toHaveLength(3);
    await act(() => reportVisibleItems(visible));
    await beginReplyDrag(boundaryY + 600, 0, undefined, 20000);
    await scroll(600);
    await scroll(610);
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();

    await scroll(590);
    await scroll(580);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

    await receivePrevious([...page(91), ...windowReplies]);
    await scroll(2580, 2000);
    await act(() => reportVisibleItems([]));
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

    await scroll(700, 2000);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(2);
    await act(() =>
      lastFlashListProps.onScrollEndDrag(mockReplyListScrollEvent(boundaryY + 700, 2000, undefined, 20000))
    );
    await scroll(690, 2000);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(2);
  });

  it('keeps an incomplete window separate from the opening until explicitly requested', async () => {
    const onOpenTopic = jest.fn();
    const props = { topicDetail: topicWithReplies('linuxdo', '101', sourceReplies), onOpenTopic };
    const incomplete = { ...props, replyPreviousCursor: replyCursor(1, 0) };
    const view = await renderTopic(incomplete);
    await showNewestRepliesFirst(view);
    expect(lastFlashListItemTypes).not.toContain('topicHeader');
    expect(lastFlashListItemTypes.some((type) => type.startsWith('topicContent') || type === 'topicPostlude')).toBe(
      false
    );
    expect(lastFlashListItemTypes).toContain('replyWindowStart');
    await pressLabels(view, '更多操作');
    await fireEvent.press(view.getByText('回到主楼'));
    expect(onOpenTopic).toHaveBeenCalledWith(expect.objectContaining({ source: 'linuxdo' }), { kind: 'opening' });
    await rerenderTopic(view, { ...incomplete, location: { kind: 'opening' } });
    expect(lastFlashListItemTypes).toContain('topicHeader');
    expect(lastFlashListItemTypes.some((type) => type.startsWith('topicContent'))).toBe(true);
    expect(mockScrollToIndex).toHaveBeenCalledWith({ animated: false, index: 0, viewOffset: 0 });
    await rerenderTopic(view, props);
    expect(lastFlashListItemTypes.some((type) => type.startsWith('topicContent'))).toBe(true);
  });

  it.each(['oldest', 'newest'] as const)('loads both edges only on a reader gesture (%s first)', async (order) => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const onLoadPreviousReplies = jest.fn<() => void>();
    const windowReplies = sourceReplies.map((reply, index) => ({
      ...reply,
      floor: order === 'oldest' ? index + 11 : 13 - index
    }));
    const windowTopic: TopicDetail = { ...topic, replies: windowReplies, replyCount: 30 };
    const view = await renderTopic({
      replyPreviousCursor: replyCursor(1, null),
      replyNextCursor: replyCursor(3, null),
      onLoadMoreReplies,
      onLoadPreviousReplies,
      topicDetail: windowTopic,
      topicReplies: windowReplies
    });
    if (order === 'newest') await showNewestRepliesFirst(view);

    expect(lastFlashListItemTypes).toContain('replyWindowStart');
    expect(lastFlashListProps.maintainVisibleContentPosition?.disabled).not.toBe(true);
    const boundaryY = windowStartY(200);
    await act(async () => reportVisibleItems([currentRows().find((row) => row.type === 'replyWindowStart')]));
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await act(async () => dragReplies(boundaryY + 400, boundaryY + 350, boundaryY + 340));
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
    expect(onLoadMoreReplies).not.toHaveBeenCalled();

    await act(() => {
      endReplyDrag(boundaryY + 340, 0);
      reportVisibleItems([]);
    });
    await scrollReplies(9000);
    expect(onLoadMoreReplies).not.toHaveBeenCalled();
    await beginReplyDrag(1200);
    await scrollReplies(1250);
    expect(onLoadMoreReplies).not.toHaveBeenCalled();
    await beginReplyDrag(8900);
    expect(onLoadMoreReplies).not.toHaveBeenCalled();
    await scrollReplies(9000);
    await scrollReplies(9100);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    expect(view.getByLabelText(order === 'oldest' ? '加载更早回复' : '加载更新回复')).toBeTruthy();
    expect(view.queryByLabelText(order === 'oldest' ? '加载更新回复' : '加载更早回复')).toBeNull();
  });

  it.each([
    { size: 10, interaction: 'second drag' },
    { size: 30, interaction: 'momentum' },
    { size: 30, interaction: 'continued drag' },
    { size: 10, interaction: 'continued drag within one page', samePage: true }
  ])('loads another $size replies only at the new bottom during $interaction', async (scenario) => {
    const { size, interaction, samePage } = scenario;
    const pending = Promise.withResolvers<void>();
    const onLoadMoreReplies = jest
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(undefined);
    const replies = Array.from({ length: size * 2 }, (_, i) => ({
      ...sourceReplies[0],
      floor: i + 1,
      commentId: i + 1
    }));
    const topicDetail = samePage
      ? { ...topicAt('linuxdo', '101'), replies: replies.slice(0, size), replyCount: 30 }
      : topic;
    const props = (batches: number) => ({
      topicDetail,
      topicReplies: replies.slice(0, batches * size),
      replyNextCursor: samePage ? replyCursor(1, batches * size) : replyCursor(batches + 1, null),
      onLoadMoreReplies
    });
    const view = await renderTopic(props(1));
    const initialRows = currentRows().length;
    mockGetLayout.mockImplementation((index) => ({
      x: 0,
      y: 9800 + (index - initialRows) * 100,
      width: 320,
      height: 100
    }));
    mockGetFirstItemOffset.mockReturnValue(100);
    await beginReplyDrag(8700);
    await scrollReplies(8759);
    expect(onLoadMoreReplies).not.toHaveBeenCalled();
    await scrollReplies(8760);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    if (interaction === 'second drag') {
      await act(() => lastFlashListProps.onScrollEndDrag(mockReplyListScrollEvent(8760)));
      await beginReplyDrag(8760);
    } else if (interaction === 'momentum') {
      await act(() => {
        endReplyDrag(8760, 1);
        lastFlashListProps.onMomentumScrollBegin();
      });
    }
    await scrollReplies(8761);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve());
    await rerenderTopic(view, props(2));
    const growth = (currentRows().length - initialRows) * 100;
    expect(growth).toBeGreaterThan(440);
    await scrollReplies(8762);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    const scrollUpdatedList = (y: number) => scrollReplies(y, 0, undefined, 10000 + growth);
    await scrollUpdatedList(8759 + growth);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await scrollUpdatedList(8760 + growth);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(2);
    await rerenderTopic(view, props(2));
    await scrollUpdatedList(8761 + growth);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(2);
  });

  it('keeps adjacent loading single-flight until the request settles', async () => {
    const pending = Promise.withResolvers<void>();
    const onLoadPreviousReplies = jest.fn(() => pending.promise);
    const onLoadMoreReplies = jest.fn<() => void>();
    const { receivePrevious } = await renderPreviousWindow({
      replyNextCursor: replyCursor(5, 120),
      onLoadPreviousReplies,
      onLoadMoreReplies
    });
    const boundaryY = windowStartY(200);
    try {
      await beginReplyDrag(boundaryY + 400);
      await scrollReplies(boundaryY + 350);
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

      await receivePrevious();
      await scrollReplies(boundaryY + 340);
      await scrollReplies(9000);
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
      expect(onLoadMoreReplies).not.toHaveBeenCalled();

      await act(async () => pending.resolve());
      await scrollReplies(9100);
      expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => pending.resolve());
    }
  });

  it.each([-111, 111])('ignores a pure %s px offset correction at fractional density', async (correctionPixels) => {
    const density = 2.625;
    const pixelRatio = jest.spyOn(PixelRatio, 'get').mockReturnValue(density);
    try {
      const { onLoadPreviousReplies } = await renderPreviousWindow();
      windowStartY(300);
      const correction = correctionPixels / density;
      const correctedOffset = (1000 * density + correctionPixels) / density;
      expect(correctedOffset - 1000 - correction).toBeLessThan(0);
      await beginReplyDrag(1000);
      await scrollReplies(correctedOffset, correction);
      expect(onLoadPreviousReplies).not.toHaveBeenCalled();

      await scrollReplies(correctedOffset - 1 / density, correction);
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
    } finally {
      pixelRatio.mockRestore();
    }
  });

  it.each(['new cycle', 'clamped layout correction'])('loads on the first real drag after a %s', async (change) => {
    const onLoadMoreReplies = jest.fn<() => void>();
    await renderTopic({ replyNextCursor: replyCursor(2, null), onLoadMoreReplies });
    await beginReplyDrag(9000, 0, 1);
    if (change === 'new cycle') {
      await act(() =>
        lastFlashListProps.onScrollPositionSync({
          offset: 8900,
          previousOffset: 9000,
          correction: 0,
          viewportLength: 800,
          cycleId: 2,
          requestId: 7,
          newCycle: true
        })
      );
      expect(onLoadMoreReplies).not.toHaveBeenCalled();
      await scrollReplies(8912, 0, 2);
    } else {
      await scrollReplies(9012, 12, 1);
      expect(onLoadMoreReplies).not.toHaveBeenCalled();
      await scrollReplies(9024, 12, 1);
    }
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps the drag that interrupted a jump eligible for the next page', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    mockScrollToIndex.mockImplementation(() => undefined);
    await renderTopic({ targetReply: { floor: 3 }, replyNextCursor: replyCursor(2, null), onLoadMoreReplies });
    expectJumpToFloor(3);
    await beginReplyDrag(8900);
    await scrollReplies(9000);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps a new drag active when the previous momentum end arrives late', async () => {
    const { onLoadPreviousReplies } = await renderPreviousWindow();
    const boundaryY = windowStartY(200);
    const oldEnd = mockReplyListScrollEvent(boundaryY + 300);
    await beginReplyDrag(boundaryY + 600);
    await act(() => endReplyDrag(boundaryY + 600, -1));
    await act(() => lastFlashListProps.onMomentumScrollBegin());
    await beginReplyDrag(boundaryY + 500);
    await act(() => lastFlashListProps.onMomentumScrollEnd(oldEnd));
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await scrollReplies(boundaryY + 490);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
  });

  it('ignores a drag ending after a reading scope change until a new drag begins', async () => {
    const onLoadPreviousReplies = jest.fn<() => void>();
    const tree = (mediaSessionIdentity: string) => (
      <TopicScreenHarness
        replyPreviousCursor={replyCursor(1, 0)}
        mediaSessionIdentity={mediaSessionIdentity}
        onLoadPreviousReplies={onLoadPreviousReplies}
      />
    );
    const view = await render(tree('linuxdo:first'));
    const boundaryY = windowStartY(200);
    await beginReplyDrag(boundaryY + 600);
    await view.rerender(tree('linuxdo:second'));
    await act(() => {
      endReplyDrag(boundaryY + 600, -1);
      lastFlashListProps.onMomentumScrollBegin();
      lastFlashListProps.onScroll(mockReplyListScrollEvent(boundaryY + 590));
    });
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await act(() => dragReplies(boundaryY + 600, boundaryY + 590));
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1])('admits momentum continuation only after a drag ends with velocity %s', async (velocity) => {
    const { receivePrevious, onLoadPreviousReplies } = await renderPreviousWindow();
    const boundaryY = windowStartY(200);
    await beginReplyDrag(boundaryY + 600);
    await act(() => endReplyDrag(boundaryY + 600, velocity));
    await act(() => lastFlashListProps.onMomentumScrollBegin());
    await scrollReplies(boundaryY + 590);
    const expectedRequests = velocity ? 1 : 0;
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(expectedRequests);

    await receivePrevious();
    await act(() => lastFlashListProps.onMomentumScrollEnd(mockReplyListScrollEvent(boundaryY + 580)));
    await scrollReplies(boundaryY + 570);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(expectedRequests);
  });

  it('prefetches within three viewports while moving upward below a long opening', async () => {
    const { onLoadPreviousReplies } = await renderPreviousWindow();
    const boundaryY = windowStartY(3000);
    await beginReplyDrag(boundaryY - 1200);
    await scrollReplies(boundaryY - 1300);
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await beginReplyDrag(boundaryY + 2600);
    await scrollReplies(boundaryY + 2500);
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await scrollReplies(boundaryY + 2390);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
  });

  it('restores a stationary media window on transport change without reading or floor reporting (TOPIC-02)', async () => {
    const post = { ...topic, replies: [], replyCount: 0, contentHtml: '<img src="https://img.example.com/entry.jpg">' };
    const props = { topicDetail: post, topicReplies: [] };
    const view = await renderTopic({ ...props, mediaSessionIdentity: 'public:0:applied' });
    const rows = currentRows();
    const image = rows.find((item) => item.type === 'topicContent')!;
    await showRows(rows, image);
    expect(mockBodyMediaViewportRowKeys).toContain(image.key);
    mockRecomputeViewableItems.mockImplementation(() => reportVisibleItems([image]));
    await rerenderTopic(view, { ...props, mediaSessionIdentity: 'public:0:disabled' });
    expect(mockBodyMediaViewportRowKeys).toContain(image.key);
    expectNoCalls({ mockScrollToIndex, mockScrollToOffset });
  });

  it('prepares media while passing a floor and reports the floor once it stays in view', async () => {
    const view = await renderTopic({
      topicDetail: { ...topic, contentHtml: '<p><img src="https://img.example.com/entry.jpg"></p>' }
    });
    const rows = currentRows();
    const second = lastReplyListIndex(2);
    const third = lastReplyListIndex(3);
    expect(third).toBeGreaterThan(second);
    const footer = () => floorLabel(view);
    const manager = layoutRows<TopicListItem>(
      {
        data: rows,
        keyExtractor: (row) => row.key,
        renderItem: () => null,
        viewabilityConfig: lastFlashListProps.viewabilityConfig,
        viewabilityConfigCallbackPairs: lastFlashListProps.viewabilityConfigCallbackPairs,
        onViewableItemsChanged: lastFlashListProps.onViewableItemsChanged
      },
      { width: 320, height: 800 },
      900
    );
    const move = (index: number) =>
      act(() => {
        const offset = manager.getLayout(index).y;
        lastFlashListProps.onScroll(mockReplyListScrollEvent(offset));
        manager.updateScrollOffset(offset);
        manager.computeItemViewability();
      });
    jest.useFakeTimers();
    try {
      const before = footer();
      await move(second);
      expect(mockBodyMediaViewportRowKeys[0]).toBe(rows[second]!.key);
      await act(() => void jest.advanceTimersByTime(100));
      await move(third);
      expect(mockBodyMediaViewportRowKeys[0]).toBe(rows[third]!.key);
      await act(() => void jest.advanceTimersByTime(200));
      expect(footer()).toBe(before);
      await act(() => void jest.advanceTimersByTime(50));
      expect(footer()).toBe('第 3 楼');
    } finally {
      manager.dispose();
      jest.useRealTimers();
    }
  });

  function recyclerProps<T extends { key: string }>(data: T[]) {
    return { ...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS, data, keyExtractor: (row: T) => row.key, renderItem: () => null };
  }

  function photoRecycler<T extends { key: string }>(
    rows: T[],
    heightFor: (row: T) => number,
    firstIndex: number,
    options: Pick<FlashListProps<T>, 'drawDistance' | 'maintainVisibleContentPosition'> = {}
  ) {
    return prepareReplyRecycler({ ...recyclerProps(rows), ...options }, heightFor, firstIndex);
  }

  type ReplyManager<T> = ReturnType<typeof prepareReplyRecycler<T>>['manager'];

  function expectBoundRows<T extends { key: string }>(manager: ReplyManager<T>, data: T[]) {
    for (const { index, stableId } of manager.getRenderStack().values()) {
      const row = data[index];
      if (!row) throw new Error(`No row at the bound index ${index}`);
      expect(row.key).toBe(stableId);
    }
  }

  // A visible reply must retain both its physical cell and its original object throughout a layout pass.
  function visibleBindingCheck<T extends { key: string }, R extends T>(
    manager: ReplyManager<T>,
    visible: R[],
    keyFor: (row: R) => string,
    retained: (row: R, index: number) => boolean
  ) {
    const expected = visible.map((row) => ({ physicalKey: keyFor(row), stableId: row.key, retained: true }));
    return (stage: string) => {
      const bindings = visible.map((row) => {
        const physicalKey = keyFor(row);
        const cell = manager.getRenderStack().get(physicalKey);
        return { physicalKey, stableId: cell?.stableId, retained: cell !== undefined && retained(row, cell.index) };
      });
      expect({ stage, bindings }).toEqual({ stage, bindings: expected });
    };
  }

  it('prepares the next group of photos a screen early and drops distant groups after reversal', async () => {
    const topicDetail = {
      ...topic,
      contentHtml: Array.from({ length: 28 }, (_, i) => `<p><img src="https://img.example.com/run-${i}.jpg"></p>`).join(
        ''
      ),
      replies: [],
      replyCount: 0
    };
    await renderTopic({ topicDetail, topicReplies: [] });
    const rows = currentRows();
    const groups = rows.filter(
      (row) => row.type === 'topicContent' && row.content.type === 'content' && row.content.row.networkMediaCount > 0
    );
    expect(groups.length).toBeGreaterThan(4);
    const observe = (index: number) => showRows(rows, groups[index]!);
    await observe(2);
    const { manager, measure } = photoRecycler(groups, () => 1920, 2, {
      drawDistance: lastFlashListProps.drawDistance
    });
    manager.setScrollDirection('forward');
    manager.updateScrollOffset(manager.getLayout(3).y - 2 * manager.getWindowSize().height);
    measure();
    expect(manager.computeVisibleIndices().toArray()).toEqual([2]);
    expect([...manager.getRenderStack().values()].map((row) => row.index)).toContain(3);

    const keys = (...indices: number[]) => indices.map((index) => groups[index]!.key);
    expect(mockBodyMediaViewportRowKeys).toEqual(keys(2, 3, 1));
    await observe(3);
    expect(mockBodyMediaViewportRowKeys).toEqual(keys(3, 4, 2));
    await observe(2);
    expect(mockBodyMediaViewportRowKeys).toEqual(keys(2, 1, 3));
  });

  it.each([0, 0.25])(
    'keeps the same nearby photos during a correction with %s px rounding, then releases them on scroll',
    async (rounding) => {
      const rows = Array.from({ length: 8 }, (_, i) => ({ key: `photos-${i}`, height: 4 * 480 }));
      const { manager, scroll, measure, mount } = photoRecycler(rows, (row) => row.height, 1, {
        drawDistance: 3 * 320,
        maintainVisibleContentPosition: { shouldAnchorItem: () => true }
      });
      manager.setScrollDirection('forward');
      scroll.offset = manager.getLayout(1).y + 450;
      manager.updateScrollOffset(scroll.offset);
      measure();
      const previousCell = () => [...manager.getRenderStack()].find(([, entry]) => entry.index === 0)?.[0];
      const initial = previousCell();
      expect(initial).toBeDefined();
      expect(manager.computeVisibleIndices().toArray()).toEqual([1]);
      const { hook, settle } = await mount();
      try {
        const depth = 450 + rounding / PixelRatio.get();
        scroll.offset = manager.getLayout(1).y + depth;
        manager.updateScrollOffset(scroll.offset);
        // A landscape photo above shrinks the row by 300 dp. The same screen position
        // is still 450 dp below it, inside the 576 dp trailing window.
        rows[0]!.height -= 300;
        await settle(() => expect(previousCell()).toBe(initial));
        expect(scroll.offset - manager.getLayout(1).y).toBeCloseTo(depth, 5);
        manager.updateScrollOffset(manager.getLayout(2).y);
        measure();
        expect(manager.computeVisibleIndices().toArray()).toEqual([2]);
        expect(previousCell()).toBeUndefined();
      } finally {
        await hook.unmount();
      }
    }
  );

  it('keeps photos in the render window and releases idle rows when scrolling either way', () => {
    // TOPIC-02. Four short placeholders can turn into a row several screens tall. Idle cells still own images.
    const rows = Array.from({ length: 48 }, (_, i) => ({ key: `photos-${i}` }));
    let height = 4 * 48;
    const { manager, measure } = photoRecycler(rows, () => height, 0);
    const mounted = () => [...manager.getRenderStack().values()].map((entry) => entry.stableId);
    const keyAt = (i: number) => rows[i]!.key;
    const visible = () => manager.computeVisibleIndices().toArray().map(keyAt);
    expect(visible().length).toBeGreaterThan(1);
    expect(mounted()).toEqual(expect.arrayContaining(visible()));
    height = 4 * 480;
    measure();
    for (const index of [0, 1, 2, 10, 9, 1, 0]) {
      manager.updateScrollOffset(manager.getLayout(index).y + 16);
      measure();
      expect(visible()).toEqual([rows[index]!.key]);
      const engaged = manager.getEngagedIndices().toArray().map(keyAt);
      expect(mounted().sort()).toEqual(engaged.sort());
    }
  });

  it('keeps the visible replies and prepares a short lead when appending at the bottom', () => {
    // TOPIC-03. At the end of page 9, the existing replies filled 646 dp of the viewport.
    const replies = Array.from({ length: 100 }, (_, index) => ({ key: String(index + 1) }));
    let data = replies.slice(0, 90);
    const props = () => recyclerProps(data);
    const rowHeight = 166;
    const { manager, measure } = prepareReplyRecycler(props(), () => rowHeight, 86);
    manager.setScrollDirection('forward');
    const offset = manager.getLayout(89).y + rowHeight - 646;
    manager.updateScrollOffset(offset);
    measure();
    const visible = manager.computeVisibleIndices().toArray();
    const before = [...manager.getRenderStack()]
      .filter(([, row]) => visible.includes(row.index))
      .map(([key, row]) => [key, row.stableId] as const);
    expect(before).toHaveLength(visible.length);
    data = replies;
    manager.updateProps(props());
    manager.processDataUpdate();
    measure();

    expect(manager.computeVisibleIndices().toArray()).toEqual([...visible, 90]);
    for (const [key, stableId] of before) {
      expect(manager.getRenderStack().get(key)?.stableId).toBe(stableId);
    }
    const added = [...manager.getRenderStack().values()].filter((row) => row.index >= 90);
    expect(added.map((row) => row.index)).toEqual(expect.arrayContaining([90, 91, 92]));
    expect(added.length).toBeLessThanOrEqual(4);
    manager.updateScrollOffset(offset + manager.getWindowSize().height);
    measure();
    expect(manager.computeVisibleIndices().toArray()).toContain(95);
    expect([...manager.getRenderStack().values()].map((row) => row.index)).toContain(95);
    manager.updateScrollOffset(offset);
    measure();
    expect(manager.computeVisibleIndices().toArray()).toEqual([...visible, 90]);
  });

  it.each(['prepend', 'append'])(
    'holds visible cells and reports only the final viewport after a prepend followed by another %s',
    async (edge) => {
      jest.useFakeTimers({ doNotFake: ['performance'] });
      const viewability = jest.fn<(info: { viewableItems: { key: string }[] }) => void>();
      const replies = Array.from({ length: 500 }, (_, index) => ({ key: `reply-${500 + index}`, height: 96 }));
      const controls = Array.from({ length: 4 }, (_, index) => ({ key: `control-${index}`, height: 96 }));
      let data = [...controls, ...replies];
      const props = () => ({
        ...recyclerProps(data),
        getItemType: () => 'reply',
        onViewableItemsChanged: viewability,
        viewabilityConfig: { minimumViewTime: 50 },
        maintainVisibleContentPosition: {
          shouldAnchorItem: (item: (typeof data)[number]) => !item.key.startsWith('control-')
        }
      });
      const { manager, scroll, mount } = prepareReplyRecycler(props(), (row) => row.height, controls.length + 3);
      const visible = manager
        .computeVisibleIndices()
        .toArray()
        .map((index) => data[index]!);
      const originalKeys = new Map(
        [...manager.getRenderStack()].map(([key, metadata]) => [data[metadata.index]!, key])
      );
      const checkBindings = visibleBindingCheck(
        manager,
        visible,
        (reply) => originalKeys.get(reply)!,
        (reply, index) => data[index] === reply
      );
      const { hook, settle } = await mount();
      try {
        manager.computeItemViewability();
        const update = async (rows: typeof data) => {
          await act(() => {
            data = rows;
            manager.updateProps(props());
            manager.processDataUpdate();
          });
          checkBindings('before correction');
        };
        const page = Array.from({ length: 30 }, (_, i) => ({ key: `earlier-${i}`, height: 96 }));
        await update([...controls, ...page, ...replies]);
        const other = Array.from({ length: 30 }, (_, i) => ({ key: `additional-${i}`, height: 96 }));
        await update(edge === 'prepend' ? [...controls, ...other, ...page, ...replies] : [...data, ...other]);

        await act(async () => {
          manager.computeItemViewability();
          manager.recordInteraction();
          await jest.advanceTimersByTimeAsync(60);
        });
        expect(viewability).not.toHaveBeenCalled();
        await settle(checkBindings);
        expect(manager.getLayout(data.indexOf(replies[3]!)).y - scroll.offset).toBe(-16);
        await actAndWait(() => jest.advanceTimersByTimeAsync(60));
        expect(viewability).toHaveBeenCalledTimes(1);
        expect(viewability.mock.calls[0]![0].viewableItems.map(({ key }) => key)).toEqual(
          visible.map(({ key }) => key)
        );
        expectBoundRows(manager, data);
      } finally {
        await hook.unmount();
        manager.dispose();
        jest.useRealTimers();
      }
    }
  );

  it.each(['final-page', 'reordered', 'changed-type'])(
    'keeps recycled rows bound to their own reply when loading the opening (%s)',
    async (change) => {
      const replyForFloor = (floor: number) =>
        prepareReplyContent(
          {
            ...sourceReplies[0]!,
            author: `author-${floor}`,
            commentId: floor,
            contentHtml: `<p>reply-${floor}</p>`,
            floor
          },
          'linuxdo'
        );
      const oldReplies = Array.from({ length: 710 }, (_, index) => replyForFloor(index + 19));
      const earlierReplies = Array.from({ length: 16 }, (_, index) => replyForFloor(index + 2));
      const finalReplies = [
        ...earlierReplies,
        ...(change === 'reordered'
          ? [oldReplies[1]!, oldReplies[0]!, ...oldReplies.slice(2)]
          : change === 'changed-type'
            ? [
                prepareReplyContent({ ...oldReplies[0]!, contentHtml: '<pre>changed reply type</pre>' }, 'linuxdo'),
                ...oldReplies.slice(1)
              ]
            : oldReplies)
      ];
      const openingTopic = prepareTopicContent({
        ...topicAt('linuxdo', 'final-previous-page'),
        contentHtml: '<p>opening body</p><pre>opening code</pre>',
        replies: [],
        replyCount: finalReplies.length
      });
      const projectionView = await renderTopic({
        replyPreviousCursor: replyCursor(1, 0),
        preparedTopic: openingTopic,
        topicReplies: oldReplies
      });
      let data = currentRows();
      expect(data.slice(0, 2).map((item) => item.type)).toEqual(['replyControls', 'replyWindowStart']);
      expect(data.some((item) => item.type === 'topicHeader')).toBe(false);
      const heightFor = (item: TopicListItem) => {
        if (item.type === 'topicHeader') return 144;
        if (item.type === 'replyControls') return 192;
        if (item.type === 'replyWindowStart') return 64;
        return 96;
      };
      const props = () => ({
        data,
        keyExtractor: topicListItemKey,
        getItemType: topicListItemType,
        renderItem: () => null,
        ...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS,
        maintainVisibleContentPosition: lastFlashListProps.maintainVisibleContentPosition
      });
      const { manager, scroll, measure, mount } = prepareReplyRecycler(props(), heightFor, 5);
      const visible = manager
        .computeVisibleIndices()
        .toArray()
        .flatMap((index) => {
          const item = data[index];
          return item?.type === 'reply' ? [item] : [];
        });
      expect(visible.length).toBeGreaterThan(0);
      const originalKeys = new Map([...manager.getRenderStack()].map(([key, metadata]) => [metadata.stableId, key]));
      expect(originalKeys.has('reply-window-start')).toBe(true);
      const anchor = visible[0]!;
      const anchorScreenY = manager.getLayout(data.indexOf(anchor)).y - scroll.offset;
      const checkBindings = visibleBindingCheck(
        manager,
        visible,
        (item) => originalKeys.get(item.key)!,
        (item, index) => {
          const bound = data[index];
          return bound?.type === 'reply' && bound.reply === item.reply;
        }
      );
      const checkRows = (stage: string) => {
        checkBindings(stage);
        expectBoundRows(manager, data);
      };
      const { hook, settle } = await mount();
      try {
        await rerenderTopic(projectionView, { preparedTopic: openingTopic, topicReplies: finalReplies });
        data = currentRows();
        const openingItems = data.filter((item) => item.type === 'topicContent');
        expect(openingItems.length).toBeGreaterThan(0);
        expect(data[0]?.type).toBe('topicHeader');
        expect(data.filter((item) => item.type === 'replyControls')).toHaveLength(1);
        expect(data.some((item) => item.type === 'replyWindowStart')).toBe(false);
        expect(data.filter((item) => item.type === 'reply').map((item) => item.reply)).toEqual(finalReplies);
        await act(() => {
          manager.updateProps(props());
          manager.processDataUpdate();
        });
        if (change !== 'final-page') {
          await settle(() => expectBoundRows(manager, data));
          for (const { index, itemType } of manager.getRenderStack().values()) {
            expect(itemType).toBe(topicListItemType(data[index]!));
          }
          return;
        }
        checkRows('data-before-measure-or-correction');
        await settle(checkRows);
        const anchorIndex = data.findIndex((item) => item.key === anchor.key);
        const settledAnchorScreenY = manager.getLayout(anchorIndex).y - scroll.offset;
        await act(() => {
          hook.result.current.handlerMethods.scrollToOffset({ offset: 0, animated: false });
          manager.updateScrollOffset(scroll.offset);
          for (let pass = 0; pass < 6; pass++) {
            if (!measure()) break;
          }
        });
        const renderedKeys = [...manager.getRenderStack().values()].map(({ stableId }) => stableId);
        expect(renderedKeys).toEqual(
          expect.arrayContaining(['topic-header', 'reply-controls', ...openingItems.map((item) => item.key)])
        );
        expect(renderedKeys).not.toContain('reply-window-start');
        expect(settledAnchorScreenY).toBe(anchorScreenY);
      } finally {
        await hook.unmount();
        await projectionView.unmount();
        manager.dispose();
      }
    }
  );

  it.each([0, 120])(
    'retains a tall visible reply through cached prepend layouts and late measurement with %i dp first-item offset',
    async (firstItemOffset) => {
      let data = [
        { key: 'opening', height: 2000 },
        { key: 'postlude', height: 400 },
        { key: 'controls', height: 100 },
        { key: 'window-start', height: 100 },
        ...Array.from({ length: 50 }, (_, index) => ({
          key: `reply-${index + 465}`,
          height: index === 0 ? 1000 : 64
        }))
      ];
      const { manager, measure, updateRows, mount } = measuredList(
        () => ({
          data,
          maintainVisibleContentPosition: {
            shouldAnchorItem: (item) => item.key !== 'controls' && item.key !== 'window-start'
          }
        }),
        800,
        firstItemOffset
      );
      let screenOffset = 3400 + firstItemOffset;
      manager.updateScrollOffset(screenOffset);
      const screenY = () =>
        manager.getLayout(data.findIndex((item) => item.key === 'reply-465')).y + firstItemOffset - screenOffset;
      const before = screenY();
      const { hook } = await mount((delta) => {
        screenOffset += delta;
      });
      try {
        await act(() => hook.result.current.computeFirstVisibleIndexForOffsetCorrection());
        await act(() => {
          data = [
            ...data.slice(0, 4),
            ...Array.from({ length: 30 }, (_, index) => ({ key: `reply-${index + 435}`, height: 64 })),
            ...data.slice(4)
          ];
          updateRows();
          hook.result.current.applyOffsetCorrection();
        });
        await act(() => {
          measure();
          hook.result.current.applyOffsetCorrection();
        });
        expect(screenY()).toBe(before);
      } finally {
        await hook.unmount();
        manager.dispose();
      }
    }
  );

  it.each([
    { first: 'reply', deltas: [200, 60, 40] },
    { first: 'replyControls', deltas: [200, 60, 40] },
    { first: 'replyWindowStart', deltas: [200, 60, 40] },
    { first: 'topicContent', deltas: [60, 40] },
    { first: 'controls-only', deltas: [] },
    { first: 'footer-padding', deltas: [200, 60, 40] }
  ] as const)('anchors eligible topic content when $first is visible', async ({ first, deltas }) => {
    const detail =
      first === 'topicContent' ? { ...topic, contentHtml: `<p>${'opening '.repeat(700)}</p><p>tail</p>` } : topic;
    const props = { location: { kind: 'opening' } as const, selectedTopic: topic, topicDetail: detail };
    const earlier = createTestReply(0, 'earlier', '<p>earlier</p>', {
      commentId: 999,
      createdAt: '2026-08-05T00:00:00.000Z'
    });
    const view = await renderTopic({ ...props, replyPreviousCursor: replyCursor(1, null) });
    const anchor = jest.fn<(row: TopicListItem, index: number) => boolean>(
      lastFlashListProps.maintainVisibleContentPosition.shouldAnchorItem
    );
    const controlsOnly = first === 'controls-only';
    const footer = first === 'footer-padding' ? 96 : 0;
    const viewport = controlsOnly ? 63 : 160;
    let prefix = 0;
    const { manager, mount, measure, updateRows } = measuredList(
      () => ({
        data: lastFlashListItemKeys.map((key, index) => ({
          key,
          height: key === 'comment:999' ? 264 : 64 + (index === 0 ? prefix : 0)
        })),
        maintainVisibleContentPosition: { shouldAnchorItem: (_, index) => anchor(currentRows()[index], index) }
      }),
      viewport
    );
    const target =
      first === 'topicContent' ? lastFlashListItemTypes.indexOf('topicContent') + 1 : lastReplyListIndex(1);
    const start = controlsOnly ? 'replyControls' : first;
    const firstIndex =
      start === 'replyWindowStart' || start === 'replyControls' ? lastFlashListItemTypes.indexOf(start) : target;
    let screenY = footer
      ? manager.getMaxScrollOffset() + 48
      : manager.getLayout(firstIndex).y + (controlsOnly ? 0 : 16);
    const key = lastFlashListItemKeys[footer ? Math.floor(screenY / 64) : target];
    const relativeY = () => manager.getLayout(lastFlashListItemKeys.indexOf(key)).y - screenY;
    const before = relativeY();
    const move = jest.fn((delta: number) => {
      screenY += delta;
    });
    manager.updateScrollOffset(screenY);
    const { hook, nativeAnchor } = await mount(move);
    const controller = hook.result.current;
    controller.computeFirstVisibleIndexForOffsetCorrection();
    expect(anchor.mock.calls.length).toBeLessThanOrEqual(3);
    if (controlsOnly) expect(anchor).toHaveBeenCalledTimes(1);
    await rerenderTopic(view, { ...props, topicReplies: [earlier, ...sourceReplies] });
    updateRows();
    for (const height of [0, 60, 100]) {
      prefix = height;
      await act(() => {
        measure();
        controller.applyOffsetCorrection();
      });
      controller.acceptScrollOffset(screenY, height + 1, manager.getMaxScrollOffset() + footer, nativeAnchor.stamp());
      if (footer) expect(manager.getAbsoluteLastScrollOffset()).toBe(screenY);
      manager.updateScrollOffset(screenY);
      controller.computeFirstVisibleIndexForOffsetCorrection();
      if (!controlsOnly) expect(relativeY()).toBe(before);
    }
    expect(lastFlashListItemKeys).toContain(key);
    expect(move.mock.calls.map(([distance]) => distance)).toEqual(deltas);
    await hook.unmount();
    manager.dispose();
  });

  it('toggles the local favorite for the current topic and reflects the updated state', async () => {
    const onToggleFavorite = jest.fn<() => void>();
    const view = await renderTopic({ onToggleFavorite });

    await pressLabels(view, '收藏到本机');
    expect(onToggleFavorite).toHaveBeenCalledTimes(1);

    await rerenderTopic(view, { topicFavorite: true, onToggleFavorite });
    expect(view.getByLabelText('已收藏到本机')).toBeTruthy();
  });

  it('[TOPIC-01] shows a Yaohuo attachment change in the edit history without duplicating the raw notice', async () => {
    const html =
      '<body><div class="content"><div class="bbscontent"><!--listS-->正文<!--listE-->' +
      '<div class="attachment"><a href="/bbs/download.aspx?id=9">下载附件</a></div></div></div>' +
      '<div class="tipmini">{火友(ID42)修改附件12-31 13:43}</div>' +
      '<div class="louzhuxinxi subtitle"></div></body>';
    const topicDetail = parseYaohuoTopicHtml(html, createYaohuoTopic());
    const view = await renderTopic({ topicDetail });
    expect(view.getByRole('header', { name: '修改记录' })).toBeVisible();
    expect(view.getByText(/下载附件/)).toBeVisible();
    expect(view.getByText('火友 · 修改附件 · 12-31 13:43')).toBeVisible();
    expect(view.queryByText(/ID42/)).toBeNull();
  });

  it('[TOPIC-01] renders a separate Yaohuo article page action with a retry after failure', async () => {
    const topicDetail = parseYaohuoTopicHtml(yaohuoOpeningPageHtml(1, '首段', '123'), createYaohuoTopic());
    const load = jest.fn<NonNullable<ScreenRead['openingPage']>['load']>();
    const openingPage = { load, loading: false, error: undefined };
    const view = await renderTopic({ topicDetail, openingPage });
    await fireEvent.press(view.getByRole('button', { name: '加载更多(1/2)' }));
    expect(load).toHaveBeenCalledTimes(1);
    await rerenderTopic(view, {
      topicDetail,
      openingPage: { ...openingPage, error: { kind: 'ordinary', message: '读取失败' } }
    });
    await fireEvent.press(view.getByRole('button', { name: '重试加载正文' }));
    expect(load).toHaveBeenCalledTimes(2);
    await rerenderTopic(view, { topicDetail: createYaohuoTopic() });
    expect(view.queryByText(/加载更多\(1\/2\)|重试加载正文/)).toBeNull();
  });

  async function renderYaohuoFavorite(topicDetail: TopicDetail, yaohuoVisualBookmarked?: boolean) {
    const onYaohuoFavorite = jest.fn<() => void>();
    const props = { signedIn: true, onYaohuoFavorite, topicDetail };
    const view = await renderTopic({ ...props, yaohuoVisualBookmarked });
    return { view, onYaohuoFavorite, props };
  }

  it('shows a pending yaohuo favorite without selecting it (WRITE-03)', async () => {
    const onYaohuoFavorite = jest.fn<() => void>();
    const view = await renderTopic({
      signedIn: true,
      topicDetail: { ...createYaohuoTopic(), bookmarked: false },
      onYaohuoFavorite,
      decisionForOverride: ({ action }) =>
        action === 'bookmark' ? { allowed: false, reason: 'pending' } : { allowed: true, reason: 'allowed' }
    });
    const button = view.getByLabelText('收藏');
    expect(button.props.accessibilityState).toMatchObject({ busy: true, disabled: true, selected: false });
    await fireEvent.press(button);
    expect(onYaohuoFavorite).not.toHaveBeenCalled();
  });

  it('exposes the confirmed yaohuo favorite as a selected cancel action', async () => {
    const yaohuoTopic = { ...createYaohuoTopic(), bookmarked: true, bookmarkId: 987 };
    const { view, onYaohuoFavorite, props } = await renderYaohuoFavorite(yaohuoTopic);

    const cancelButton = view.getByLabelText('取消收藏');
    expect(cancelButton.props.accessibilityState.selected).toBe(true);
    expect(cancelButton.props.testID).toBe('detail-action-favorite');
    expect(view.getByText('收藏')).toBeTruthy();
    await fireEvent.press(cancelButton);
    expect(onYaohuoFavorite).toHaveBeenCalledTimes(1);

    await rerenderTopic(view, { ...props, topicDetail: { ...yaohuoTopic, bookmarked: false, bookmarkId: undefined } });
    expect(view.getByLabelText('收藏').props.accessibilityState.selected).toBe(false);
  });

  it('offers one read-only check after the initial yaohuo favorite lookup fails', async () => {
    const { view, onYaohuoFavorite, props } = await renderYaohuoFavorite(createYaohuoTopic());

    const unknownButton = view.getByLabelText('收藏状态未加载');
    expect(unknownButton.props.accessibilityState.disabled).toBe(true);
    expect(view.getByText('状态未知')).toBeTruthy();
    await fireEvent.press(unknownButton);
    expect(onYaohuoFavorite).not.toHaveBeenCalled();
    await rerenderTopic(view, {
      ...props,
      decisionForOverride: ({ action }) => ({ allowed: true, reason: action === 'bookmark' ? 'verify' : 'allowed' })
    });
    expect(view.getByText('核对收藏状态')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('核对妖火收藏状态'));
    expect(onYaohuoFavorite).toHaveBeenCalledTimes(1);
  });

  it('updates the yaohuo favorite button without replacing the topic layout detail', async () => {
    const { view, onYaohuoFavorite, props } = await renderYaohuoFavorite(
      { ...createYaohuoTopic(), bookmarked: false },
      false
    );

    await pressLabels(view, '收藏');
    expect(onYaohuoFavorite).toHaveBeenCalledTimes(1);
    await rerenderTopic(view, { ...props, yaohuoVisualBookmarked: true });

    expect(view.getByLabelText('取消收藏').props.accessibilityState.selected).toBe(true);
  });

  it.each([
    ['topic actions', '更多操作', '关闭更多操作'],
    ['reply ordering', '回复排序，当前倒序', '关闭回复排序菜单']
  ])('dismisses %s on route inactivity without changing retained reading state', async (_menu, trigger, dismiss) => {
    const view = await renderTopic();
    await pressLabels(view, '只看楼主');
    await showNewestRepliesFirst(view);
    await fireEvent.press(view.getByLabelText(trigger));
    expect(view.getByLabelText(dismiss)).toBeTruthy();
    const scrollCalls = [mockScrollToIndex.mock.calls.length, mockScrollToOffset.mock.calls.length];

    await rerenderTopic(view, { active: false });
    await rerenderTopic(view);

    expect(view.queryByLabelText(dismiss)).toBeNull();
    expectLabels(view, '只看楼主，已选择', '回复排序，当前倒序');
    expect([mockScrollToIndex.mock.calls.length, mockScrollToOffset.mock.calls.length]).toEqual(scrollCalls);
    await fireEvent.press(view.getByLabelText(trigger));
    expect(view.getByLabelText(dismiss)).toBeTruthy();
  });

  function replyFailure(message: string, retryable = true) {
    return { kind: 'ordinary' as const, message, retryable };
  }

  async function retryReplies(view: TopicView, message: string) {
    expect(view.getByText(message)).toBeTruthy();
    await fireEvent.press(view.getByText('重试评论'));
  }
  it('shows newest-tail loading and a reply-level retry without stale replies', async () => {
    const onRetryReplies = jest.fn();
    const view = await renderTopic({ onRetryReplies, repliesLoading: true, topicReplies: [] });

    await showNewestRepliesFirst(view);
    expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
    expect(view.getByTestId('content-loading-placeholder')).toHaveProp('accessibilityLabel', '正在读取最新回复');
    expect(view.queryByText('正在读取最新回复')).toBeNull();
    expect(view.queryAllByText(/^reply-/)).toHaveLength(0);

    await rerenderTopic(view, { onRetryReplies, repliesError: replyFailure('无法确认最新回复窗口'), topicReplies: [] });
    await retryReplies(view, '无法确认最新回复窗口');
    expect(onRetryReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps a full-window refresh error visible above trusted replies', async () => {
    const onRetryReplies = jest.fn();
    const view = await renderTopic({ onRetryReplies, repliesError: replyFailure('回复总数已变化，请重试') });

    expect(view.getAllByText(/^reply-/)).toHaveLength(3);
    await retryReplies(view, '回复总数已变化，请重试');
    expect(onRetryReplies).toHaveBeenLastCalledWith(undefined);

    await rerenderTopic(view, { repliesError: replyFailure('回复总数仍不一致', false) });
    expect(view.getByText('回复总数仍不一致')).toBeTruthy();
    expect(view.queryByText('重试评论')).toBeNull();
  });

  it('keeps an adjacent-window failure visible at its exact retry edge', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const onLoadPreviousReplies = jest.fn<() => void>();
    const onRetryReplies = jest.fn();
    const startError = replyFailure('无法确认更早回复窗口');
    const endError = replyFailure('无法确认更多回复窗口');
    const windowProps = {
      onLoadMoreReplies,
      onLoadPreviousReplies,
      onRetryReplies,
      replyPreviousCursor: replyCursor(1, null),
      replyNextCursor: replyCursor(3, null)
    };
    const view = await renderTopic({ ...windowProps, replyStartError: startError });

    expect(view.getByText('无法确认更早回复窗口')).toBeTruthy();
    expect(view.queryByLabelText('加载更早回复')).toBeNull();
    const startItem = currentRows().find((row) => row.type === 'replyWindowStart');
    const boundaryY = windowStartY(200);
    await act(async () => {
      lastFlashListProps.onScrollBeginDrag(mockReplyListScrollEvent(boundaryY + 400));
      reportVisibleItems([startItem]);
      lastFlashListProps.onScroll(mockReplyListScrollEvent(boundaryY + 350));
    });
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await act(async () => dragReplies(8900, 9000));
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByText('重试评论'));
    expect(onRetryReplies).toHaveBeenLastCalledWith('start');

    await rerenderTopic(view, { ...windowProps, replyEndError: endError });
    expect(view.getByText('无法确认更多回复窗口')).toBeTruthy();
    expect(view.queryByLabelText('加载更多回复')).toBeNull();
    await act(async () => {
      reportVisibleItems([]);
      dragReplies(8900, 9000);
    });
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByText('重试评论'));
    expect(onRetryReplies).toHaveBeenLastCalledWith('end');

    await rerenderTopic(view, { ...windowProps, replyEndError: endError, replyStartError: startError });
    expect(view.getAllByText('重试评论')).toHaveLength(2);
  });

  it('keeps independent root and edge failures reachable when their text matches', async () => {
    const onRetryReplies = jest.fn();
    const error = replyFailure('offline');
    const view = await renderTopic({
      onRetryReplies,
      repliesError: error,
      replyEndError: error,
      replyNextCursor: replyCursor(2, null)
    });

    expect(view.getAllByText('offline')).toHaveLength(2);
    const retries = view.getAllByText('重试评论');
    await fireEvent.press(retries[0]);
    await fireEvent.press(retries[1]);
    expect(onRetryReplies.mock.calls).toEqual([[undefined], ['end']]);
  });

  it.each(['nodeseek', 'linuxdo'] as const)(
    'keeps %s bookmarks and eligible boosts independent of likes',
    async (source) => {
      const topicDetail: TopicDetail = {
        ...topicWithReplies(source, '123', []),
        commentId: 101,
        canLike: false,
        siteExtension: source === 'linuxdo' ? { boosts: [], canBoost: true } : undefined
      };
      const view = await renderTopic({
        signedIn: true,
        selectedTopic: topicDetail,
        topicDetail,
        topicReplies: [],
        decisionForOverride: ({ action }) =>
          action === 'like' ? { allowed: false, reason: 'object-forbidden' } : { allowed: true, reason: 'allowed' }
      });
      expect(view.queryByLabelText('点赞')).toBeNull();
      expect(view.getByLabelText('收藏')).toBeEnabled();
      if (source === 'linuxdo') expect(view.getByLabelText('添加加电')).toBeEnabled();
    }
  );

  it('distinguishes incomplete linux.do Topic bookmarks (收藏待核对) from unbookmarked and valid bookmarks (#5)', async () => {
    const onDiscourseBookmark = jest.fn();
    const incompleteTopic: TopicDetail = {
      ...topic,
      source: 'linuxdo',
      url: 'https://linux.do/t/900',
      commentId: 1001,
      bookmarked: true,
      bookmarkId: undefined
    };
    const view = await renderTopic({
      signedIn: true,
      topicDetail: incompleteTopic,
      onDiscourseBookmark,
      decisionForOverride: (request) =>
        request.action === 'like'
          ? { allowed: false, reason: 'object-forbidden' }
          : request.action === 'bookmark'
            ? { allowed: true, reason: 'verify' }
            : { allowed: true, reason: 'allowed' }
    });
    expect(view.getByText('收藏待核对')).toBeTruthy();
    expect(view.queryByText('收藏')).toBeNull();
    const verifyButton = view.getByLabelText('核对收藏状态');
    await fireEvent.press(verifyButton);
    expect(onDiscourseBookmark).toHaveBeenCalledTimes(1);

    for (const [bookmarked, label] of [
      [false, '收藏'],
      [true, '取消收藏']
    ] as const) {
      const topicDetail = { ...incompleteTopic, bookmarked, bookmarkId: bookmarked ? 777 : undefined };
      await rerenderTopic(view, {
        signedIn: true,
        topicDetail,
        onDiscourseBookmark,
        decisionForOverride: () => ({ allowed: true, reason: 'allowed' })
      });
      expect(view.getByLabelText(label)).toBeTruthy();
      expect(view.queryByText('收藏待核对')).toBeNull();
    }
  });
});
