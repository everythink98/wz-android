import { nativeHostMocks } from '../nativeHostMocks';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { inactivePostInteractionActions } from '../topicInteractionFixture';
import { composerHostMessages } from '../composerHostMessages';
import * as keyboardHandoff from '@/ui/hooks/useKeyboardHandoff';
import { createStardustPayments } from '@/features/topic/actions/stardustPayments';
import {
  confirmedSessionSnapshot,
  projectTestAccountSessions,
  testAccountUser,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { pressLabels, act, fireEvent, render, waitFor, within } from '../render';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { finishReplyLongPress } from './replyCopyGesture';
import React, { useEffect, useRef, useState } from 'react';
import {
  PixelRatio,
  Dimensions,
  DeviceEventEmitter,
  StyleSheet,
  Text,
  ToastAndroid,
  View,
  type StyleProp,
  type ViewStyle,
  type ViewInstance
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import type {
  Reply,
  ReplyOrder,
  Source,
  SourceErrorInfo,
  Topic,
  TopicDetail,
  TopicPoll,
  ReplyLocationTarget,
  TopicLocationTarget
} from '@/domain/forum/models';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import type { ReplyFilter } from '@/features/topic/model/types';
import { useTopicSessionController, type TopicSessionController } from '@/features/topic/useTopicSessionController';
import { useOpeningTitle } from '@/features/topic/components/TopicOpeningTitle';
import * as forumText from '@/domain/forum/text';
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
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { TopicScreen } from '@/features/topic/TopicScreen';
import { NavigationBackdropProvider } from '@/ui/navigation/NavigationGlass';
import { resolveReaderStyleSettings, createTheme, readerRadii } from '@/ui/theme/tokens';
import type { InteractionType } from '@/domain/forum/topicActionState';
import { decideTopicAction, type TopicActionDecisionFor } from '@/features/topic/actions/topicActionDecision';
import type { TopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import type { useTopicController } from '@/features/topic/useTopicController';
import {
  topicListItemKey,
  topicListItemType,
  topicListReadingFloor,
  topicListReadingRevision,
  type TopicListItem
} from '@/features/topic/model/topicListModel';
import { createDiscourseReadingRuntime } from '@/platform/query/discourseReadingRuntime';
import { QueryClient } from '@tanstack/react-query';
import type { ToggleTopicBodyQuoteOptions } from '@/domain/forum/quotedPosts';
import type { DiscourseSource } from '@/domain/forum/sourceCatalog';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { createReadGateway } from '@/sources/readGateway';
import { ReadingProbe } from '../../../dev/review-remediation-proof/readingEntryProof';
import type { FlashListRef } from '@shopify/flash-list';
import { RequestCanceledError } from '@/platform/network/request';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { renderHook } from '@testing-library/react-native';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import { measuredReplyList, mountReplyScroller, prepareReplyRecycler } from './replyRecycler';
import { useBoundDetection } from '@shopify/flash-list/dist/recyclerview/hooks/useBoundDetection';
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
const mockGetFirstItemOffset = jest.fn<() => number>();
const mockMeasureTopicViewport = jest.fn<ViewInstance['measureInWindow']>();
const mockNativeTopicViewport = { measureInWindow: mockMeasureTopicViewport };
const mockTopicScrollView = { getNativeScrollRef: () => mockNativeTopicViewport };
const mockCompileForumContent = jest.fn();
const mockHtmlConfigMounted = jest.fn<(selectable?: boolean) => void>();
const mockAvatarLifecycle = jest.fn<(event: 'mount' | 'unmount', uri: string | undefined) => void>();
const mockAvatarComponentLifecycle = jest.fn<(event: 'mount' | 'unmount', initialUri: string | undefined) => void>();
const mockViewportCellRender = jest.fn<(floor: number | undefined) => void>();
const mockViewportBodyRender = jest.fn<(uri: string | undefined) => void>();
const mockViewportBodyCommit = jest.fn<(uri: string | undefined) => void>();
type MockActualReplyItemProps = React.ComponentProps<
  typeof import('@/features/topic/components/ReplyItem').MemoizedReplyItem
>;
type MockHolderProps = import('@shopify/flash-list/dist/recyclerview/ViewHolder').ViewHolderProps<unknown>;
const mockViewportReplyInputs = new Map<number, MockActualReplyItemProps>();
const mockViewportAdmissions = new Map<string, boolean>();
const mockViewportBodyInstances = new Map<string, object>();
const mockNodeSeekTopicReactionStats = jest.fn<(item: TopicDetail) => { label: string; value: number }[]>(() => []);
let lastFlashListItemTypes: string[] = [];
let lastFlashListItemKeys: string[] = [];
let lastFlashListProps: Record<string, any> = {};
let mockFlashListLayoutReady = true;
let mockRecycledReplySlot = false;
let mockRealViewportCells = false;
beforeEach(() => {
  // Topic rendering starts with an available emoji catalog. Catalog lifecycle cases configure their own cache.
  appQueryClient.setQueryData(forumQueryKeys.emojiUrls('linuxdo'), {});
  mockScrollToIndex.mockReset();
  mockScrollToOffset.mockReset();
  mockGetLayout.mockReset();
  mockGetFirstItemOffset.mockReset();
  mockFlashListLayoutReady = true;
  jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => callback(220, 200, 80, 36));
  mockRecycledReplySlot = false;
  mockRealViewportCells = false;
  mockViewportReplyInputs.clear();
  mockViewportAdmissions.clear();
  mockViewportBodyInstances.clear();
  mockAvatarComponentLifecycle.mockClear();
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

function replyListScrollEvent(y: number, correction = 0, cycleId?: number) {
  return {
    nativeEvent: {
      ...replyListDragEvent.nativeEvent,
      contentOffset: { x: 0, y },
      contentOffsetCorrection: { x: 0, y: correction },
      scrollCorrectionCycle: cycleId
    }
  };
}

const beginReplyDrag = (...args: Parameters<typeof replyListScrollEvent>) =>
  act(() => lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(...args)));
const scrollReplies = (...args: Parameters<typeof replyListScrollEvent>) =>
  act(() => lastFlashListProps.onScroll(replyListScrollEvent(...args)));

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

function reportViewableRows(items: readonly TopicListItem[], ...rows: TopicListItem[]) {
  return lastFlashListProps.onViewableItemsChanged({
    viewableItems: rows.map((item) => ({ index: items.indexOf(item), isViewable: true, item }))
  });
}

function lastReplyListIndex(floor: number) {
  return ((lastFlashListProps.data || []) as { reply?: Reply }[]).findIndex((item) => item.reply?.floor === floor);
}

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const { ViewHolder } = jest.requireActual<typeof import('@shopify/flash-list/dist/recyclerview/ViewHolder')>(
    '@shopify/flash-list/dist/recyclerview/ViewHolder'
  );
  return require('../flashListMock').createFlashListMock({
    hooks: 'actual-context-layout',
    onRender: (props: Record<string, any>) => {
      const data: TopicListItem[] = props.data ?? [];
      const { keyExtractor, ListHeaderComponent, renderItem } = props;
      const oracleRefs = ReactModule.useRef<MockHolderProps['refHolder']>(new Map());
      const oracleRenderItem = ReactModule.useMemo<NonNullable<MockHolderProps['renderItem']>>(
        () => (info) => {
          const item = data[info.index];
          if (item !== info.item) throw new Error('ViewHolder item does not match the supplied data');
          if ('reply' in item) mockViewportCellRender(item.reply.floor);
          return ReactModule.createElement(ReactModule.Fragment, null, renderItem?.({ ...info, item }));
        },
        [data, renderItem]
      );
      lastFlashListItemTypes = data.map((item) => String((item as { type?: unknown }).type || 'unknown'));
      lastFlashListItemKeys = data.map((item, index) => keyExtractor?.(item, index) ?? String(index));
      const didLoad = ReactModule.useRef(false);
      const layoutReady = mockFlashListLayoutReady;
      lastFlashListProps = {
        ...props,
        data,
        renderItem,
        ListHeaderComponent,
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
      const renderedCells = mockRealViewportCells
        ? cells.filter(({ item }) => item.type === 'reply')
        : mockRecycledReplySlot
          ? cells
              .filter(
                ({ item }) => typeof item === 'object' && item !== null && 'type' in item && item.type === 'reply'
              )
              .slice(0, 1)
          : cells;
      return {
        cells: renderedCells,
        containerProps: {
          accessibilityLabel: props.accessibilityLabel,
          testID: props.testID,
          style: props.style,
          importantForAccessibility: props.importantForAccessibility,
          accessibilityElementsHidden: props.accessibilityElementsHidden,
          onTouchStart: props.onTouchStart
        },
        handle: {
          scrollToIndex: (options: unknown) => {
            const result = mockScrollToIndex(options);
            if (!mockScrollToIndex.getMockImplementation()) {
              const { index, viewOffset = 0 } = options as { index: number; viewOffset?: number };
              const layout = mockGetLayout(index) || { y: index * 900 };
              if (typeof props.onScroll === 'function')
                props.onScroll({
                  nativeEvent: {
                    ...replyListDragEvent.nativeEvent,
                    contentOffset: { x: 0, y: layout.y + (mockGetFirstItemOffset() || 0) + viewOffset }
                  }
                });
            }
            return result;
          },
          scrollToOffset: (options: unknown) => {
            const result = mockScrollToOffset(options);
            if (!mockScrollToOffset.getMockImplementation() && typeof props.onScroll === 'function')
              props.onScroll({
                nativeEvent: {
                  ...replyListDragEvent.nativeEvent,
                  contentOffset: { x: 0, y: (options as { offset: number }).offset }
                }
              });
            return result;
          },
          getLayout: (index: number) =>
            mockGetLayout(index) || { x: 0, y: index * 900, width: 320, height: 900, isHeightMeasured: true },
          getFirstItemOffset: () => mockGetFirstItemOffset(),
          getNativeScrollRef: () => mockTopicScrollView
        },
        renderCell: ({ index, item, slot }: { index: number; item: TopicListItem; slot: number }) =>
          mockRealViewportCells
            ? ReactModule.createElement(ViewHolder, {
                key: `viewport-slot-${slot}`,
                index,
                item,
                layout: { x: 0, y: index * 120, width: 320, height: 120 },
                refHolder: oracleRefs.current,
                renderItem: oracleRenderItem,
                extraData: props.extraData,
                target: 'Cell',
                trailingItem: undefined,
                hidden: false
              })
            : ReactModule.createElement(
                NativeView,
                { key: mockRecycledReplySlot ? 'physical-reply-slot' : (keyExtractor?.(item, index) ?? index) },
                renderItem?.({ item, index })
              )
      };
    }
  });
});

jest.mock('@/features/topic/selection/TopicSelectionSurface', () => {
  const ReactModule = require('react') as typeof React;
  const RowContext = ReactModule.createContext(false);
  return {
    TopicSelectionSurface: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement(ReactModule.Fragment, null, children),
    TopicSelectionRowProvider: ({ active, children }: { active: boolean; children?: React.ReactNode }) =>
      ReactModule.createElement(RowContext.Provider, { value: active }, children),
    useTopicSelectionCancel: () => null,
    useTopicSelectionHorizontalTarget: () => undefined,
    useTopicSelectionRowActive: () => ReactModule.useContext(RowContext),
    useTopicSelectionRowRef: () => ({ active: true, nativeID: undefined, ref: { current: null } })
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
    onConfigMount: (selectable?: boolean) => mockHtmlConfigMounted(selectable)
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
      if (mockRealViewportCells) mockViewportBodyRender(uri);
      const selectionActive = useTopicSelectionRowActive();
      const instance = ReactModule.useRef({ initialUri: uri });
      ReactModule.useLayoutEffect(() => {
        if (mockRealViewportCells) {
          mockViewportBodyCommit(uri);
          if (uri) mockViewportBodyInstances.set(uri, instance.current);
        }
      });
      ReactModule.useEffect(() => {
        const { initialUri } = instance.current;
        mockAvatarComponentLifecycle('mount', initialUri);
        return () => mockAvatarComponentLifecycle('unmount', initialUri);
      }, []);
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
    ForumContentVideo: ({
      admission,
      boundarySpacing,
      src
    }: {
      admission?: { admitted: boolean; settle: (outcome: string) => void };
      boundarySpacing?: StyleProp<ViewStyle>;
      src: string;
    }) =>
      ReactModule.createElement(NativePressable, {
        accessibilityLabel: `mock forum video ${src}`,
        onPress: () => admission?.settle('displayed'),
        style: boundarySpacing,
        testID: admission?.admitted === false ? 'topic-managed-video-waiting' : 'topic-managed-video-admitted'
      })
  };
});
jest.mock('@/domain/forum/topicContentSplit', () => {
  const actual = jest.requireActual<typeof import('@/domain/forum/topicContentSplit')>(
    '@/domain/forum/topicContentSplit'
  );
  return {
    ...actual,
    compileForumContent: (...args: Parameters<typeof actual.compileForumContent>) => {
      mockCompileForumContent(...args);
      return actual.compileForumContent(...args);
    }
  };
});
jest.mock('@/features/topic/components/TopicActionBar', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable: NativePressable, Text: NativeText } = require('react-native') as typeof import('react-native');
  return {
    DetailActionButton: ({
      accessibilityLabel,
      active,
      disabled,
      label,
      onPress,
      tone
    }: {
      accessibilityLabel: string;
      active?: boolean;
      disabled?: boolean;
      label: string;
      onPress: () => void;
      tone?: string;
    }) =>
      ReactModule.createElement(
        NativePressable,
        {
          accessibilityLabel,
          accessibilityRole: 'button',
          accessibilityState: { disabled: Boolean(disabled), selected: Boolean(active) },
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
      if (row.type === 'codeBlock' || row.type === 'disclosureHeader' || row.type === 'terminalReportHeader') {
        return ReactModule.createElement(actual.TopicContentBlock, props);
      }
      const renderers = (
        require('react-native-render-html') as {
          __useMockRenderers: () => Record<string, React.ComponentType<any>>;
        }
      ).__useMockRenderers();
      const continuation = row.ancestorFrames[0]?.part || row.part;
      const { highlightHtml } = jest.requireActual<typeof import('@/ui/text/highlight')>('@/ui/text/highlight');
      const resolvedHtml = 'html' in row ? highlightHtml(row.html, query) : '';
      mockOriginalImageUpgradeStates.push({ enabled: originalImageUpgradeEnabled, html: resolvedHtml });
      const compactShellMatch = resolvedHtml
        .trim()
        .match(/^<div\b[^>]*\bclass=["'][^"']*\bforum-reply-content\b[^"']*["'][^>]*>([\s\S]*)<\/div>$/i);
      const renderableHtml = compactShellMatch?.[1] || resolvedHtml.trim();
      const detailsMatch = renderableHtml.match(/^<details\b([^>]*)>([\s\S]*)<\/details>$/i);
      const DetailsRenderer = renderers.details;
      if (detailsMatch && DetailsRenderer) {
        const { TopicContentPresentationProvider } =
          require('@/features/topic/rendering/TopicContentPresentation') as typeof import('@/features/topic/rendering/TopicContentPresentation');
        const attributes: Record<string, string> = {};
        for (const match of detailsMatch[1].matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
          attributes[match[1]] = match[2] ?? match[3] ?? match[4] ?? '';
        }
        const summaryMatch = detailsMatch[2].match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
        const bodyHtml = summaryMatch ? detailsMatch[2].replace(summaryMatch[0], '') : detailsMatch[2];
        const text = (value: string) => value.replace(/<[^>]+>/g, '').trim();
        const summaryNode = summaryMatch
          ? {
              children: [{ data: text(summaryMatch[1]), nodeIndex: 2, type: 'text' }],
              nodeIndex: 1,
              tagName: 'summary'
            }
          : undefined;
        const bodyNode = {
          children: [{ data: text(bodyHtml), nodeIndex: 4, type: 'text' }],
          nodeIndex: 3,
          tagName: 'div'
        };
        const detailsContent = ReactModule.createElement(DetailsRenderer, {
          tnode: {
            attributes,
            children: [...(summaryNode ? [summaryNode] : []), bodyNode],
            nodeIndex: 0,
            parent: null,
            tagName: 'details'
          }
        });
        return ReactModule.createElement(
          NativeView,
          {
            accessibilityLabel: `content-continuation-${continuation}`,
            testID: `topic-html-block-${originalImageUpgradeEnabled ? 'ready' : 'deferred'}`
          },
          ReactModule.createElement(TopicContentPresentationProvider, {
            children: detailsContent,
            continuation
          })
        );
      }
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
jest.mock('@/features/topic/components/TopicPolls', () => {
  const ReactModule = require('react') as typeof React;
  const {
    Pressable: NativePressable,
    Text: NativeText,
    View: NativeView
  } = require('react-native') as typeof import('react-native');
  return {
    TopicPolls: ({
      decisionFor,
      onVotePoll,
      polls,
      source
    }: {
      decisionFor?: TopicActionDecisionFor;
      onVotePoll: (poll: TopicPoll, optionIds: string[]) => void;
      polls: TopicPoll[];
      source?: TopicDetail['source'];
    }) => {
      const poll = polls[0];
      if (!poll) {
        return null;
      }
      const canVote = decisionFor?.({ action: 'vote', poll }).allowed === true;
      return ReactModule.createElement(
        NativeView,
        { testID: `topic-poll-${source}` },
        ReactModule.createElement(NativeText, null, canVote ? '可投票' : '只读投票'),
        canVote
          ? ReactModule.createElement(
              NativePressable,
              {
                accessibilityLabel: `提交 ${source} 投票`,
                accessibilityRole: 'button',
                onPress: () => onVotePoll(poll, [poll.options[0].id])
              },
              ReactModule.createElement(NativeText, null, '提交投票')
            )
          : null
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
    DiscourseReactionPill: ({ stat }: { stat: { id: string; imageUrl?: string; label: string; value: number } }) =>
      ReactModule.createElement(
        NativeText,
        { testID: `reaction-${stat.id}` },
        `${stat.label} ${stat.value}${stat.imageUrl ? ` ${stat.imageUrl}` : ''}`
      ),
    MemoizedReplyItem: (props: MockActualReplyItemProps) => {
      const { isTerminal, row } = props;
      const { reply } = row;
      if (mockRealViewportCells) {
        if (reply.floor) mockViewportReplyInputs.set(reply.floor, props);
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
    NodeSeekStatPill: ({ label, value }: { label: string; value: number }) =>
      ReactModule.createElement(NativeText, { testID: `readonly-stat-${label}` }, `${label} ${value}`),
    nodeSeekTopicReactionStats: (item: TopicDetail) => mockNodeSeekTopicReactionStats(item)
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
const replyWindowCases = (
  [
    { source: 'v2ex', url: 'https://www.v2ex.com/t/101' },
    { source: 'linuxdo', url: 'https://linux.do/t/topic/101' },
    { source: 'nodeseek', url: 'https://www.nodeseek.com/post-101-1' },
    { source: 'yaohuo', url: 'https://www.yaohuo.me/bbs-101.html' }
  ] as const
).flatMap((source) => (['oldest', 'newest'] as const).map((order) => ({ ...source, order })));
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

function topicWithReplies(
  source: 'nodeseek' | 'linuxdo',
  id: string,
  replies: Reply[],
  url = source === 'nodeseek' ? `https://www.nodeseek.com/post-${id}-1` : `https://linux.do/t/topic/${id}`
): TopicDetail {
  return { ...topic, contentHtml: '<p>opening body</p>', id, replies, replyCount: replies.length, source, url };
}

function pendingReadingEntry(location: TopicLocationTarget | undefined, positioned?: () => void) {
  return {
    ready: true,
    positionReady: false,
    windowReady: true,
    windowLoaded: jest.fn(),
    anchor: undefined,
    location,
    baseline: undefined,
    highest: undefined,
    positioned: positioned ?? jest.fn(),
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

function HtmlRendererIdentityHarness({
  onRender,
  selectedTopic,
  topicDetail
}: {
  onRender: (renderers: object, rendererProps: object) => void;
  selectedTopic: Topic;
  topicDetail: TopicDetail;
}) {
  const rendering = useHtmlRenderingController({
    mediaSessionIdentity: `${topicDetail.source}:0`,
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop,
    selectedTopic,
    settings: readerData.settings,
    theme,
    topicDetail,
    webViewBlockMessage: ''
  });
  useEffect(() => {
    onRender(rendering.htmlRenderers, rendering.htmlRenderersProps);
  }, [onRender, rendering.htmlRenderers, rendering.htmlRenderersProps]);
  return null;
}

function TopicFilterHarness({
  active = true,
  decisionForOverride,
  canUseLinuxDoActions = false,
  canUseNodeSeekActions = false,
  canUseYaohuoActions = false,
  filteredCommentQuery,
  expandedQuotes = {},
  getDiscourseEmojiUrls = getEmptyDiscourseEmojiUrls,
  loadedQuotedReplies = {},
  authorOnlyQuotedReferences,
  loadingMoreReplies = false,
  loadingPreviousReplies = false,
  loadingQuotedFloors = {},
  mediaSessionIdentity,
  nodeSeekUserId = null,
  onLocateReply = jest.fn(async () => 'completed'),
  onCancelReplyLocation = jest.fn(),
  onOpenTopic = jest.fn(),
  location,
  onLoadMoreReplies = jest.fn<() => void>(),
  onLoadPreviousReplies = jest.fn<() => void>(),
  onInteract = jest.fn(),
  onImagePreviewDescriptors = jest.fn(),
  onRefreshWholeTopic = jest.fn(),
  onRefreshReplies = jest.fn(),
  onRetryReplies = jest.fn(),
  onReplyComposerOpenChange = jest.fn(),
  onToggleFavorite = jest.fn(),
  onYaohuoFavorite = jest.fn(),
  onVerifyNodeSeek = jest.fn(),
  onVerifyLinuxDo = jest.fn(),
  composerRouteFocused = active,
  uploadReplyImageMarkup = async () => undefined,
  onVotePoll = jest.fn(),
  onDiscourseBookmark = jest.fn(),
  onToggleTopicBodyQuote = jest.fn(),
  prepareContent = true,
  readingRuntime,
  readingEntry,
  newReplyFloorStart,
  unreadReplyCount = 0,
  replyHasMore = false,
  replyNextPage = replyHasMore ? 2 : null,
  replyHasPrevious = false,
  replyPreviousCursor,
  replyEndError = null,
  replyStartError = null,
  replyRowsPartial = false,
  repliesError = null,
  repliesLoading = false,
  sessionOverride,
  topicDetail = topic,
  selectedTopic = topicDetail ?? topic,
  topicReplies = sourceReplies,
  topicError = null,
  topicFavorite = false,
  topicBusy = false,
  targetReply,
  targetReplyRequestId,
  yaohuoVisualBookmarked
}: {
  active?: boolean;
  decisionForOverride?: TopicActionDecisionFor;
  canUseLinuxDoActions?: boolean;
  canUseNodeSeekActions?: boolean;
  canUseYaohuoActions?: boolean;
  filteredCommentQuery?: string;
  expandedQuotes?: Record<string, boolean>;
  getDiscourseEmojiUrls?: (options: { signal?: AbortSignal; source: DiscourseSource }) => Promise<DiscourseEmojiUrlMap>;
  loadedQuotedReplies?: Record<string, Reply>;
  authorOnlyQuotedReferences?: ReadonlySet<string>;
  loadingMoreReplies?: boolean;
  loadingPreviousReplies?: boolean;
  loadingQuotedFloors?: Record<string, boolean>;
  mediaSessionIdentity?: string;
  nodeSeekUserId?: number | null;
  onLoadMoreReplies?: (options?: { silent?: boolean }) => void | Promise<void>;
  onLoadPreviousReplies?: (options?: { silent?: boolean }) => void | Promise<void>;
  onInteract?: (type: InteractionType, commentId?: number) => void;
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
  onVerifyNodeSeek?: () => void;
  onVerifyLinuxDo?: () => void;
  composerRouteFocused?: boolean;
  uploadReplyImageMarkup?: TopicActionsController['uploadReplyImageMarkup'];
  onVotePoll?: (poll: TopicPoll, optionIds: string[]) => void;
  onDiscourseBookmark?: () => void;
  onToggleTopicBodyQuote?: (options: ToggleTopicBodyQuoteOptions) => void;
  prepareContent?: boolean;
  readingRuntime?: ReturnType<typeof useTopicController>['readingRuntime'];
  readingEntry?: ReturnType<typeof useTopicController>['readingEntry'];
  newReplyFloorStart?: number;
  unreadReplyCount?: number;
  replyHasMore?: boolean;
  replyNextPage?: ReturnType<typeof useTopicController>['replyNextPage'];
  replyHasPrevious?: boolean;
  replyPreviousCursor?: ReturnType<typeof useTopicController>['replyPreviousCursor'];
  replyEndError?: SourceErrorInfo | null;
  replyStartError?: SourceErrorInfo | null;
  replyRowsPartial?: boolean;
  repliesError?: SourceErrorInfo | null;
  repliesLoading?: boolean;
  sessionOverride?: TopicSessionController;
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
  const [commentQuery, setCommentQuery] = useState('');
  const [stardustPayments] = useState(createStardustPayments);
  const [replyFilter, setReplyFilter] = useState<ReplyFilter>('all');
  const [replyOrder, setReplyOrder] = useState<ReplyOrder>('oldest');
  const topicScrollRef = useRef(null);
  const effectiveCommentQuery = filteredCommentQuery ?? commentQuery;
  const preparedTopicDetail = React.useMemo(
    () => (topicDetail && prepareContent ? prepareTopicContent(topicDetail) : topicDetail),
    [prepareContent, topicDetail]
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
          prepareContent ? prepareReplyContent(reply, key.split(':')[0] as Source, 'quoted-reply') : reply
        ])
      ),
    [loadedQuotedReplies, prepareContent]
  );
  const sourceAllowed = {
    linuxdo: canUseLinuxDoActions,
    nodeseek: canUseNodeSeekActions,
    v2ex: false,
    yaohuo: canUseYaohuoActions
  }[contentSource];
  const accountStates = createSiteSessionStates();
  if (contentSource !== 'v2ex' && sourceAllowed) {
    accountStates[contentSource] = {
      ...accountStates[contentSource],
      status: 'logged-in',
      currentUser: testAccountUser(contentSource)
    };
  }
  const account = contentSource === 'v2ex' ? undefined : projectTestAccountSessions(accountStates)[contentSource];
  const decisionFor = ((request) =>
    decideTopicAction({ ...request, account, topic: topicDetail })) satisfies TopicActionDecisionFor;
  const actions = {
    ...inactivePostInteractionActions(),
    actionBusy: false,
    replyImageUploading: false,
    replyUploadProgress: undefined,
    replyUploadUncertain: false,
    uploadReplyVideoMarkup: async () => undefined,
    pickReplyFiles: async () => undefined,
    loadReplyEmoji: async () => [],
    searchReplyMentions: async () => [],
    cancelReplyUpload: () => undefined,
    bookmarkOnDiscourseSite: async () => onDiscourseBookmark(),
    collectOnNodeSeekSite: async () => undefined,
    decisionFor: decisionForOverride || decisionFor,
    deleteReply: async () => undefined,
    editReply: async () => undefined,
    favoriteOnYaohuoSite: async () => onYaohuoFavorite(),
    interact: async (type: InteractionType, commentId?: number) => onInteract(type, commentId),
    loadLinuxDoPollCapabilities: async () => ({ groups: [], canUseStaffResults: false }),
    loadLinuxDoTemplates: async () => [],
    resolveLinuxDoUpload: async () => {
      throw new Error('Unexpected image lookup');
    },
    loadNodeSeekStardustStatus: async () => ({
      participantCount: 0,
      paymentCount: 0,
      totalAmount: 0,
      paid: false,
      closed: false
    }),
    loadNodeSeekStardustPaymentPage: async () => ({ records: [], continuation: { kind: 'end' } }),
    lockNodeSeekPoll: async () => undefined,
    payNodeSeekStardust: async () => 'canceled' as const,
    stardustPayments,
    stardustPayer: 'nodeseek:fixture',
    stardustReadScope: null,
    submitReply: async () => undefined,
    uploadReplyImageMarkup,
    useLinuxDoTemplate: async () => undefined,
    policySubmissions: {},
    setPolicyAcceptance: async () => undefined,
    votePoll: async (poll: TopicPoll, optionIds: string[]) => onVotePoll(poll, optionIds)
  } satisfies TopicActionsController;
  const read = {
    readingRuntime,
    readingEntry,
    newReplyFloorStart,
    loadPreviousReplies: async (options?: { silent?: boolean }) => {
      await onLoadPreviousReplies(options);
      return true;
    },
    loadMoreReplies: async (options?: { silent?: boolean }) => {
      await onLoadMoreReplies(options);
      return true;
    },
    loadedQuotedReplies: preparedLoadedQuotedReplies,
    authorOnlyQuotedReferences,
    loadingMoreReplies,
    loadingPreviousReplies,
    loadingQuotedFloors,
    replyHasMore,
    replyNextPage,
    replyNextOffset: null,
    replyHasPrevious,
    replyPreviousCursor,
    replyEndError,
    replyStartError,
    replyRowsPartial,
    repliesError,
    repliesLoading,
    retryReplies: async (edge?: 'start' | 'end') => {
      onRetryReplies(edge);
      return 'completed';
    },
    locateReply: onLocateReply,
    cancelReplyLocation: onCancelReplyLocation,
    toggleReplyQuote: jest.fn(),
    toggleTopicBodyQuote: onToggleTopicBodyQuote,
    topicReplies: preparedTopicReplies,
    unreadReplyCount
  } as unknown as ReturnType<typeof useTopicController>;
  const session = {
    state: {
      commentQuery,
      debouncedCommentQuery: effectiveCommentQuery,
      expandedQuotes,
      replyComposerIntent: { kind: 'closed' },
      replyContent: '',
      replyFace: '',
      replyFilter,
      replyOrder,
      selectedTopic
    },
    commands: {
      composer: {
        changeContent: jest.fn(),
        changeFace: jest.fn(),
        replyToFloor: jest.fn(),
        toggle: onReplyComposerOpenChange
      },
      view: {
        changeCommentQuery: setCommentQuery,
        changeReplyFilter: setReplyFilter,
        changeReplyOrder: setReplyOrder,
        clearReplyFilters() {
          setCommentQuery('');
          setReplyFilter('all');
        }
      }
    }
  } as unknown as TopicSessionController;

  return (
    <QueryTestWrapper>
      <View>
        <NavigationBackdropProvider>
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
              back: jest.fn(),
              favorite: topicFavorite,
              getDiscourseEmojiUrls,
              openOriginal: jest.fn(),
              openReadingSettings: jest.fn(),
              openTopic: onOpenTopic,
              openUser: jest.fn(),
              refreshReplies: onRefreshReplies,
              refreshTopic: onRefreshWholeTopic,
              share: jest.fn(),
              toggleFavorite: onToggleFavorite,
              verifyLinuxDo: onVerifyLinuxDo,
              verifyNodeSeek: onVerifyNodeSeek
            }}
            currentNodeSeekUser={undefined}
            html={
              {
                contentWidth: 720,
                htmlBaseStyle: htmlStyles.htmlBaseStyle,
                htmlClassesStyles: htmlStyles.htmlClassesStyles,
                htmlIgnoredStyles: htmlStyles.htmlIgnoredStyles,
                htmlRenderers: {},
                htmlRenderersProps: {},
                htmlTagsStyles: htmlStyles.htmlTagsStyles,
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
            session={sessionOverride || session}
            location={location || (targetReply ? { kind: 'reply', target: targetReply } : undefined)}
            locationRequestId={targetReplyRequestId}
            topicScrollRef={topicScrollRef}
          />
        </NavigationBackdropProvider>
        <Text testID="active-filter">{replyFilter}</Text>
        <Text testID="active-order">{replyOrder}</Text>
      </View>
    </QueryTestWrapper>
  );
}

function renderTopic(props: React.ComponentProps<typeof TopicFilterHarness> = {}) {
  return render(<TopicFilterHarness {...props} />);
}

async function showNewestRepliesFirst(view: Awaited<ReturnType<typeof renderTopic>>) {
  await pressLabels(view, '回复排序，当前正序', '倒序');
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

describe('Topic reply filters', () => {
  it('keeps an idle comment search from rendering again and applies only the last typed query', async () => {
    jest.useFakeTimers();
    const onRender = jest.fn();
    const notify = jest.fn();
    const hook = await renderHook(() => useTopicSessionController({ notify, topic }), {
      wrapper: ({ children }) => (
        <React.Profiler id="comment-search" onRender={onRender}>
          {children}
        </React.Profiler>
      )
    });
    try {
      await act(() => hook.result.current.commands.view.changeReplyOrder('newest'));
      expect(hook.result.current.state.replyOrder).toBe('newest');
      onRender.mockClear();
      await act(() => jest.advanceTimersByTime(180));
      expect(onRender).not.toHaveBeenCalled();

      await act(() => hook.result.current.commands.view.changeCommentQuery('first'));
      await act(() => jest.advanceTimersByTime(100));
      await act(() => hook.result.current.commands.view.changeCommentQuery('second'));
      await act(() => jest.advanceTimersByTime(100));
      expect(hook.result.current.state.commentQuery).toBe('second');
      expect(hook.result.current.state.debouncedCommentQuery).toBe('');
      await act(() => jest.advanceTimersByTime(80));
      expect(hook.result.current.state.debouncedCommentQuery).toBe('second');
    } finally {
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it('identifies the loaded topic independently of its title', async () => {
    const first = {
      ...topic,
      source: 'nodeseek' as const,
      id: '863650',
      url: 'https://www.nodeseek.com/post-863650-1'
    };
    const next = { ...first, id: '928562', url: 'https://www.nodeseek.com/post-928562-1' };
    const view = await renderTopic({ selectedTopic: next, topicDetail: null, topicBusy: true });
    expect(view.queryByTestId('topic-screen-nodeseek-928562')).toBeNull();

    await view.rerender(<TopicFilterHarness topicDetail={first} />);
    const firstScreen = within(view.getByTestId('topic-screen-nodeseek-863650'));
    expect(firstScreen.getByTestId('topic-detail-loaded')).toBeTruthy();
    expect(firstScreen.getByTestId('topic-opening-title')).toHaveTextContent(first.title);

    await view.rerender(<TopicFilterHarness topicDetail={next} />);
    const nextScreen = within(view.getByTestId('topic-screen-nodeseek-928562'));
    expect(nextScreen.getByTestId('topic-detail-loaded')).toBeTruthy();
    expect(nextScreen.getByTestId('topic-opening-title')).toHaveTextContent(next.title);
    expect(view.queryByTestId('topic-screen-nodeseek-863650')).toBeNull();
  });

  it.each([
    ['standalone', '<br>\n'],
    ['inline', '']
  ])('retains the opening rich-text host when FlashList recycles a %s image row', async (_kind, separator) => {
    const { ViewHolder } = jest.requireActual<typeof import('@shopify/flash-list/dist/recyclerview/ViewHolder')>(
      '@shopify/flash-list/dist/recyclerview/ViewHolder'
    );
    const images = Array.from({ length: 8 }, (_, index) => `<img src="https://images.example/${index}.jpg">`);
    const detail = { ...topic, contentHtml: `<p>${images.join(separator)}</p>`, replyCount: 0, replies: [] };
    const screen = await renderTopic({ topicDetail: detail, topicReplies: [] });
    const data = currentRows();
    const rows = data.flatMap((item, index) =>
      item.type === 'topicContent' && item.content.type === 'content' && item.content.row.type === 'richText'
        ? [index]
        : []
    );
    expect(rows).toHaveLength(2);
    const refHolder: MockHolderProps['refHolder'] = new Map();
    const holder = (index: number) => (
      <ViewHolder
        extraData={lastFlashListProps.extraData}
        hidden={false}
        index={index}
        item={data[index]}
        layout={{ x: 0, y: index * 120, height: 120, width: 320 }}
        refHolder={refHolder}
        renderItem={lastFlashListProps.renderItem}
        target="Cell"
        trailingItem={undefined}
      />
    );
    const cell = await render(holder(rows[0]));
    const textHost = cell.getByText(/images\.example\/0\.jpg/);
    await cell.rerender(holder(rows[1]));
    expect(cell.queryByText(/images\.example\/0\.jpg/)).toBeNull();
    expect(cell.getByText(/images\.example\/4\.jpg/) === textHost).toBe(true);
    await cell.rerender(holder(rows[0]));
    expect(cell.getByText(/images\.example\/0\.jpg/) === textHost).toBe(true);
    await cell.unmount();
    await screen.unmount();
  });

  it('shares the non-selectable HTML configuration across mounted replies', async () => {
    mockHtmlConfigMounted.mockClear();
    const detail = { ...topic, contentHtml: '' };
    const view = await renderTopic({ topicDetail: detail });
    expect(view.getByTestId('topic-detail-loaded')).toBeTruthy();
    expect(lastFlashListItemTypes.filter((type) => type.startsWith('reply')).length).toBeGreaterThan(1);
    expect(mockHtmlConfigMounted.mock.calls.filter(([selectable]) => selectable === false)).toHaveLength(1);
  });

  it.each([false, true])(
    'scrolls to the sorted replies only while that gesture is current (dragged: %s)',
    async (dragged) => {
      const loaded = {
        ...topic,
        source: 'nodeseek' as const,
        id: '200',
        url: 'https://www.nodeseek.com/post-200-1',
        replyCount: 12,
        replies: sourceReplies
      };
      const page = (loading: boolean) => (
        <TopicFilterHarness topicDetail={loaded} topicReplies={loading ? [] : sourceReplies} repliesLoading={loading} />
      );
      const view = await render(page(true));
      await act(() => lastFlashListProps.onLoad());
      await showNewestRepliesFirst(view);
      mockScrollToIndex.mockClear();
      if (dragged)
        await act(() => {
          lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(3000));
          lastFlashListProps.onScroll(replyListScrollEvent(200));
        });
      await view.rerender(page(false));
      expect(mockScrollToIndex).toHaveBeenCalledTimes(dragged ? 0 : 1);
    }
  );

  it('skips stable memoized reply bodies during an unrelated viewport change', async () => {
    const names = ['X', 'A', 'B', 'C', 'D', 'Y'];
    const replies = names.map((name, index): Reply => ({
      author: `viewport-author-${name}`,
      authorAvatar: `https://img.example.com/viewport-${name}.png`,
      commentId: index + 2,
      floor: index + 2,
      contentHtml: `<pre><code>viewport body ${name}</code></pre>`,
      createdAt: ''
    }));
    const detail: TopicDetail = { ...topic, source: 'linuxdo', contentHtml: '', replies: [], replyCount: 6 };
    const uriA = replies[1].authorAvatar;
    const uriB = replies[2].authorAvatar;
    const callsFor = <T,>(calls: readonly (readonly [T])[], value: T) => calls.filter(([key]) => key === value).length;
    mockRealViewportCells = true;
    const view = await renderTopic({ topicDetail: detail, topicReplies: replies });
    let control: Awaited<ReturnType<typeof render>> | undefined;
    try {
      const data = currentRows();
      const cells = data.filter((item): item is Extract<TopicListItem, { type: 'reply' }> => item.type === 'reply');
      expect(cells).toHaveLength(6);
      const observe = async (floors: number[]) => {
        await act(async () => {
          lastFlashListProps.onViewableItemsChanged({
            viewableItems: cells
              .filter((item) => floors.includes(item.reply.floor!))
              .map((item) => ({ item, index: data.indexOf(item), isViewable: true }))
          });
        });
      };
      await observe([3, 4]);
      const beforeA = mockViewportReplyInputs.get(3);
      const beforeB = mockViewportReplyInputs.get(4);
      if (!beforeA || !beforeB) throw new Error('Actual memoized reply inputs missing');
      expect(mockViewportAdmissions.get(replies[0].authorAvatar!)).toBe(true);
      expect(mockViewportAdmissions.get(replies[5].authorAvatar!)).toBe(false);
      expect(mockViewportAdmissions.get(uriA!)).toBe(true);
      expect(mockViewportAdmissions.get(uriB!)).toBe(true);
      const instanceA = mockViewportBodyInstances.get(uriA!);
      const instanceB = mockViewportBodyInstances.get(uriB!);
      expect(instanceA).toBeDefined();
      expect(instanceB).toBeDefined();
      mockViewportCellRender.mockClear();
      mockViewportBodyRender.mockClear();
      mockViewportBodyCommit.mockClear();
      mockAvatarComponentLifecycle.mockClear();
      const renderItemBeforeMove = lastFlashListProps.renderItem;
      expect(typeof renderItemBeforeMove).toBe('function');
      await observe([4, 5]);
      const moved = {
        bodyRenderA: callsFor(mockViewportBodyRender.mock.calls, uriA),
        bodyRenderB: callsFor(mockViewportBodyRender.mock.calls, uriB),
        bodyCommitA: callsFor(mockViewportBodyCommit.mock.calls, uriA),
        bodyCommitB: callsFor(mockViewportBodyCommit.mock.calls, uriB)
      };
      expect(lastFlashListProps.data).toBe(data);
      expect(lastFlashListProps.renderItem === renderItemBeforeMove).toBe(true);
      for (const [floor, before] of [
        [3, beforeA],
        [4, beforeB]
      ] as const) {
        const after = mockViewportReplyInputs.get(floor);
        if (!after) throw new Error('Stable reply inputs missing after viewport move');
        expect(after.row).toBe(before.row);
        expect(after.row.reply).toBe(before.row.reply);
        if (after.row.type !== 'reply' || before.row.type !== 'reply') throw new Error('Expected complete reply rows');
        expect(after.row.bodyContent).toBe(before.row.bodyContent);
        expect(after.actions).toBe(before.actions);
        for (const key of ['onLocateReply', 'onOpenUser', 'onReplyToFloor'] as const)
          expect(after.actions[key]).toBe(before.actions[key]);
      }
      expect(mockViewportAdmissions.get(replies[0].authorAvatar!)).toBe(false);
      expect(mockViewportAdmissions.get(replies[5].authorAvatar!)).toBe(true);
      expect(mockViewportAdmissions.get(uriA!)).toBe(true);
      expect(mockViewportAdmissions.get(uriB!)).toBe(true);
      expect(mockAvatarComponentLifecycle).not.toHaveBeenCalled();
      expect(mockViewportBodyInstances.get(uriA!)).toBe(instanceA);
      expect(mockViewportBodyInstances.get(uriB!)).toBe(instanceB);
      mockViewportCellRender.mockClear();
      mockViewportBodyRender.mockClear();
      mockViewportBodyCommit.mockClear();
      await observe([4, 5]);
      expectNoCalls({ mockViewportCellRender, mockViewportBodyRender, mockViewportBodyCommit });

      // Exercise the real memo boundary separately: the full harness rebuilds action props on rerender.
      const { MemoizedReplyItem: ActualMemoizedReplyItem } = jest.requireActual<
        typeof import('@/features/topic/components/ReplyItem')
      >('@/features/topic/components/ReplyItem');
      if (beforeA.row.type !== 'reply' || beforeB.row.type !== 'reply') throw new Error('Expected complete reply rows');
      const controlA = {
        ...beforeA,
        row: { ...beforeA.row, reply: { ...beforeA.row.reply, authorAvatar: 'https://img.example.com/control-A.png' } }
      };
      const controlB = {
        ...beforeB,
        row: { ...beforeB.row, reply: { ...beforeB.row.reply, authorAvatar: 'https://img.example.com/control-B.png' } }
      };
      const controlTree = (propsA: MockActualReplyItemProps = controlA) => (
        <>
          <ActualMemoizedReplyItem {...propsA} />
          <ActualMemoizedReplyItem {...controlB} />
        </>
      );
      control = await render(controlTree());
      mockViewportBodyCommit.mockClear();
      const changed = prepareReplyContent(
        { ...controlA.row.reply, contentHtml: '<pre><code>viewport changed A</code></pre>' },
        'linuxdo'
      );
      const changedBody = changed.preparedContent.contentPlan.rows[0];
      if (changedBody?.type !== 'codeBlock') throw new Error('Expected one prepared code row');
      await control.rerender(
        controlTree({ ...controlA, row: { ...controlA.row, reply: changed, bodyContent: changedBody } })
      );
      expect(control.getByText('viewport changed A')).toBeTruthy();
      expect(callsFor(mockViewportBodyCommit.mock.calls, controlA.row.reply.authorAvatar)).toBeGreaterThan(0);
      expect(callsFor(mockViewportBodyCommit.mock.calls, controlB.row.reply.authorAvatar)).toBe(0);
      expect(moved).toEqual({
        bodyRenderA: 0,
        bodyRenderB: 0,
        bodyCommitA: 0,
        bodyCommitB: 0
      });
    } finally {
      await control?.unmount();
      await view.unmount();
      mockRealViewportCells = false;
    }
  });

  it('rebinds a recycled reply slot without remounting its author subtree', async () => {
    const avatar = 'https://img.example.com/recycled-author.png';
    const replacementAvatar = 'https://img.example.com/rebound-author.png';
    const [firstReply, secondReply]: [Reply, Reply] = [
      {
        author: 'recycled-author-a',
        authorAvatar: avatar,
        commentId: 2,
        floor: 2,
        contentHtml: '<pre><code>recycled body A</code></pre>',
        createdAt: ''
      },
      {
        author: 'recycled-author-b',
        authorAvatar: avatar,
        commentId: 3,
        floor: 3,
        contentHtml: '<pre><code>recycled body B</code></pre>',
        createdAt: ''
      }
    ];
    const detail: TopicDetail = { ...topic, source: 'linuxdo', contentHtml: '', replies: [], replyCount: 2 };
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const tree = (reply: Reply) => (
      <TopicFilterHarness onLocateReply={onLocateReply} topicDetail={detail} topicReplies={[reply]} />
    );
    mockRecycledReplySlot = true;
    const view = await render(tree(firstReply));
    try {
      expect(lastFlashListItemTypes.filter((type) => type === 'reply')).toHaveLength(1);
      expectTexts(view, 'recycled-author-a', 'recycled body A');
      expect(mockAvatarComponentLifecycle.mock.calls.filter(([, uri]) => uri === avatar)).toEqual([['mount', avatar]]);
      await fireEvent.press(view.getByText('#2'));
      expect(onLocateReply).toHaveBeenLastCalledWith({ floor: 2 });
      mockAvatarComponentLifecycle.mockClear();

      await view.rerender(tree(secondReply));
      expectNoTexts(view, 'recycled-author-a', 'recycled body A');
      expectTexts(view, 'recycled-author-b', 'recycled body B');
      expect(view.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(avatar);
      await fireEvent.press(view.getByText('#3'));
      expect(onLocateReply).toHaveBeenLastCalledWith({ floor: 3 });

      mockAvatarLifecycle.mockClear();
      await view.rerender(tree({ ...secondReply, authorAvatar: replacementAvatar }));
      expect(view.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(replacementAvatar);
      expect(mockAvatarLifecycle.mock.calls).toEqual([
        ['unmount', avatar],
        ['mount', replacementAvatar]
      ]);
      expect(mockAvatarComponentLifecycle).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      mockRecycledReplySlot = false;
    }
  });

  it.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)(
    'keeps %s reply filters outside horizontal scroll surfaces',
    async (source) => {
      const detail = { ...topic, source };
      const view = await renderTopic({ topicDetail: detail });
      let ancestor = view.getByLabelText('全部，已选择').parent;
      while (ancestor) {
        expect(ancestor.props.horizontal).not.toBe(true);
        ancestor = ancestor.parent;
      }
      expect(view.getByLabelText('回复排序，当前正序')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('只看楼主'));
      expect(view.getByTestId('active-filter').props.children).toBe('author');
      await fireEvent.press(view.getByLabelText('只看带图'));
      expect(view.getByTestId('active-filter').props.children).toBe('images');
      await fireEvent.press(view.getByLabelText('全部'));
      expect(view.getByTestId('active-filter').props.children).toBe('all');
    }
  );

  it.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)(
    'keeps %s reply search above the keyboard through empty results and repeated keyboard layouts',
    async (source) => {
      const detail = { ...topic, source };
      const view = await renderTopic({ topicDetail: detail });
      const viewport = () => view.getByTestId('topic-keyboard-viewport');
      const layout = (height: number) =>
        fireEvent(viewport(), 'layout', {
          persist: () => undefined,
          nativeEvent: { layout: { x: 0, y: 80, width: 400, height } }
        });
      const showKeyboard = (screenY: number) =>
        act(() =>
          DeviceEventEmitter.emit('keyboardDidShow', {
            duration: 0,
            easing: 'keyboard',
            endCoordinates: { height: 800 - screenY, width: 400, screenX: 0, screenY }
          })
        );
      try {
        await layout(720);
        await fireEvent(view.getByLabelText('评论内查找'), 'focus');
        for (let cycle = 0; cycle < 2; cycle += 1) {
          await showKeyboard(500);
          expect(80 + StyleSheet.flatten(viewport().props.style).height).toBe(500);
          await layout(420);
          await fireEvent.changeText(view.getByLabelText('评论内查找'), 'no-matching-reply-zz123');
          expect(view.queryAllByText(/^reply-/)).toHaveLength(0);
          expect(80 + StyleSheet.flatten(viewport().props.style).height).toBe(500);
          await showKeyboard(450);
          expect(80 + StyleSheet.flatten(viewport().props.style).height).toBe(450);
          await layout(370);
          await fireEvent.press(view.getByLabelText('清空查找'));
          expect(view.getAllByText(/^reply-/)).toHaveLength(3);
          expect(80 + StyleSheet.flatten(viewport().props.style).height).toBe(450);
          await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
          expect(StyleSheet.flatten(viewport().props.style).height).toBeUndefined();
          await layout(720);
        }
        await fireEvent(view.getByLabelText('评论内查找'), 'blur');
        await showKeyboard(500);
        expect(StyleSheet.flatten(viewport().props.style).height).toBeUndefined();
      } finally {
        await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
        await view.unmount();
      }
    }
  );

  it('delivers uploaded Markdown from TopicScreen to the requesting reply editor', async () => {
    const detail = { ...topic, source: 'nodeseek' as const };
    const markdown = '![photo](https://example.invalid/photo.png)';
    const upload = jest.fn(async () => markdown);
    function Harness() {
      const session = useTopicSessionController({ notify: () => undefined, topic: detail });
      return (
        <TopicFilterHarness
          topicDetail={detail}
          sessionOverride={session}
          canUseNodeSeekActions
          uploadReplyImageMarkup={upload}
        />
      );
    }
    const screen = await render(<Harness />);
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
        data: { uploadId: 'photo', documentEpoch: 0 }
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
          payload: { name: 'host-action-result', requestId: 'reply-photo', result: { markdown } }
        })
      );
      expect(upload).toHaveBeenCalledTimes(1);
    } finally {
      keyboard.mockRestore();
    }
  });

  it('leaves keyboard avoidance to the reply editor after opening it from a still-focused search', async () => {
    const detail = { ...topic, source: 'nodeseek' as const };
    function Harness() {
      const session = useTopicSessionController({ notify: () => undefined, topic: detail });
      return <TopicFilterHarness topicDetail={detail} sessionOverride={session} canUseNodeSeekActions />;
    }
    const view = await render(<Harness />);
    const viewport = () => view.getByTestId('topic-keyboard-viewport');
    try {
      await fireEvent(viewport(), 'layout', {
        persist: () => undefined,
        nativeEvent: { layout: { x: 0, y: 80, width: 400, height: 720 } }
      });
      await fireEvent(view.getByLabelText('评论内查找'), 'focus');
      await fireEvent.press(view.getByLabelText('写回复'));
      expect(mockReplyComposerSheet.mock.lastCall?.[0].visible).toBe(true);
      mockScrollToOffset.mockClear();
      await act(() =>
        DeviceEventEmitter.emit('keyboardDidShow', {
          duration: 0,
          easing: 'keyboard',
          endCoordinates: { height: 300, width: 400, screenX: 0, screenY: 500 }
        })
      );
      expect(StyleSheet.flatten(viewport().props.style).height).toBeUndefined();
      await act(() => lastFlashListProps.onContentSizeChange(400, 800));
      expect(mockScrollToOffset).not.toHaveBeenCalled();
    } finally {
      await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
      await view.unmount();
    }
  });

  it.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)(
    'reveals %s search with no replies after the keyboard viewport settles',
    async (source) => {
      const detail = { ...topic, source, replyCount: 0, replies: [] };
      const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
      jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => measurements.push(callback));
      const measureLayout = jest
        .spyOn(nativeHostMocks.view, 'measureLayout')
        .mockImplementation((_relative, callback) => callback(0, 640, 368, 52));
      mockMeasureTopicViewport.mockImplementation((callback) => callback(0, 80, 400, 420));
      mockScrollToOffset.mockImplementation(() => undefined);
      const view = await renderTopic({ topicDetail: detail, topicReplies: [] });
      const layoutList = (height: number) => act(() => lastFlashListProps.onLayout(layoutEvent(400, height)));
      const showKeyboard = () =>
        act(() =>
          DeviceEventEmitter.emit('keyboardDidShow', {
            duration: 0,
            easing: 'keyboard',
            endCoordinates: { height: 300, width: 400, screenX: 0, screenY: 500 }
          })
        );
      try {
        expect(view.getByText('暂无回复')).toBeTruthy();
        await layoutList(720);
        await act(() =>
          lastFlashListProps.onScroll({
            nativeEvent: {
              ...replyListScrollEvent(180).nativeEvent,
              layoutMeasurement: { width: 400, height: 720 }
            }
          })
        );
        await fireEvent(view.getByLabelText('评论内查找'), 'focus');
        mockScrollToOffset.mockClear();
        await showKeyboard();
        await layoutList(420);
        // Focus has moved native content to 240 while the list still reports 190.
        await act(() =>
          lastFlashListProps.onScroll({
            nativeEvent: {
              ...replyListScrollEvent(190).nativeEvent,
              layoutMeasurement: { width: 400, height: 420 }
            }
          })
        );
        await act(() => measurements.splice(0).forEach((measure) => measure(16, 480, 368, 52)));
        expect(mockScrollToOffset).toHaveBeenCalledTimes(1);
        expect(mockScrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 284 });

        mockScrollToOffset.mockClear();
        await act(() => lastFlashListProps.onContentSizeChange(400, 800));
        await act(() => measurements.splice(0).forEach((measure) => measure(16, 400, 368, 52)));
        expect(mockScrollToOffset).not.toHaveBeenCalled();

        await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
        await layoutList(720);
        expect(measurements).toHaveLength(0);
        await showKeyboard();
        await layoutList(420);
        await act(() => measurements.splice(0).forEach((measure) => measure(16, 480, 368, 52)));
        expect(mockScrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 284 });

        mockScrollToOffset.mockClear();
        await act(() => lastFlashListProps.onContentSizeChange(400, 800));
        await fireEvent(view.getByLabelText('评论内查找'), 'blur');
        await act(() => measurements.splice(0).forEach((measure) => measure(16, 480, 368, 52)));
        expect(mockScrollToOffset).not.toHaveBeenCalled();

        await fireEvent(view.getByLabelText('评论内查找'), 'focus');
        await act(() => lastFlashListProps.onContentSizeChange(400, 800));
        await view.rerender(<TopicFilterHarness active={false} topicDetail={detail} topicReplies={[]} />);
        await act(() => measurements.splice(0).forEach((measure) => measure(16, 480, 368, 52)));
        expect(mockScrollToOffset).not.toHaveBeenCalled();
        await view.rerender(<TopicFilterHarness topicDetail={detail} topicReplies={[]} />);
        measureLayout.mockImplementation((_relative, callback) => callback(0, 640, 368, 60));
        await act(() => measurements.splice(0).forEach((measure) => measure(16, 480, 368, 60)));
        expect(mockScrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 292 });
      } finally {
        measureLayout.mockRestore();
        mockMeasureTopicViewport.mockReset();
        mockScrollToOffset.mockReset();
        await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
        await view.unmount();
      }
    }
  );

  it.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)(
    'reuses %s search text through real debounced input and releases it on route/scope changes',
    async (source) => {
      jest.useFakeTimers();
      const detail = { ...topic, source };
      const replies = sourceReplies.map((reply) =>
        prepareReplyContent(source === 'linuxdo' ? { ...reply, authorId: reply.author } : { ...reply }, source)
      );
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
        const selected = { ...detail, id };
        const session = useTopicSessionController({ notify: () => undefined, topic: selected });
        return (
          <TopicFilterHarness
            active={active}
            topicDetail={selected}
            topicReplies={window}
            prepareContent={false}
            sessionOverride={session}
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
        await query('needle');
        expect(bodyCalls() - start).toBe(replies.length);
        expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual([
          'reply-2-bob',
          'reply-3-alice'
        ]);
        await query('Needle -ignored');
        expect(bodyCalls() - start).toBe(replies.length);
        await fireEvent.press(view.getByLabelText('只看楼主'));
        expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual(['reply-3-alice']);
        await fireEvent.press(view.getByLabelText('全部'));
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
        const touchInput = { nativeEvent: { identifier: 1 } };
        // RNTL dispatches one handler; forward the same event to simulate native bubbling.
        await fireEvent(view.getByLabelText('评论内查找'), 'touchStart', touchInput);
        await fireEvent(list, 'touchStart', touchInput);
        expect(blur).not.toHaveBeenCalled();
        const touchClear = { nativeEvent: { identifier: 2 } };
        await fireEvent(view.getByLabelText('清空查找'), 'touchStart', touchClear);
        await fireEvent(list, 'touchStart', touchClear);
        expect(blur).not.toHaveBeenCalled();
        await fireEvent(list, 'touchStart', { nativeEvent: { identifier: 3 } });
        expect(blur).toHaveBeenCalledTimes(1);
        expect(view.getByLabelText('评论内查找').props.value).toBe('Needle -ignored');
        await fireEvent.press(view.getByLabelText('清空查找'));
        await act(async () => jest.advanceTimersByTime(180));
        expect(view.getAllByText(/^reply-/)).toHaveLength(3);
      } finally {
        blur.mockRestore();
        await view.unmount();
        normalize.mockRestore();
        jest.useRealTimers();
      }
    }
  );
  it('marks new rows using the fixed entry watermark across arbitrary windows and never infers it from the count', async () => {
    const replies = jest.requireMock<typeof import('@/features/topic/components/ReplyItem')>(
      '@/features/topic/components/ReplyItem'
    );
    const actual = jest.requireActual<typeof import('@/features/topic/components/ReplyItem')>(
      '@/features/topic/components/ReplyItem'
    );
    const renderer = jest.spyOn(replies, 'MemoizedReplyItem').mockImplementation(actual.ReplyItem);
    try {
      const detail = { ...topic, source: 'nodeseek' as const, replyCount: 100 };
      const rows = (floors: number[]) => floors.map((floor) => ({ ...sourceReplies[0], commentId: floor, floor }));
      const tree = (floors: number[], boundary?: number) => (
        <TopicFilterHarness
          topicDetail={detail}
          topicReplies={rows(floors)}
          unreadReplyCount={5}
          newReplyFloorStart={boundary}
        />
      );
      const view = await render(tree([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 96));
      expect(view.queryAllByText('新增')).toHaveLength(0);
      expect(view.getByText('较上次多 5 条回复')).toBeTruthy();
      await view.rerender(tree([94, 95, 96, 98, 100], 96));
      expect(view.queryAllByText('新增')).toHaveLength(3);
      await view.rerender(tree([100, 98, 96, 95, 94], 96));
      expect(view.queryAllByText('新增')).toHaveLength(3);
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
      ...topic,
      source: 'linuxdo',
      id: '2885866',
      url: 'https://linux.do/t/2885866',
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
      <TopicFilterHarness
        topicDetail={opening}
        topicReplies={[]}
        location={location}
        targetReplyRequestId={requestId}
        onLocateReply={onLocateReply}
      />
    );
    mockScrollToOffset.mockClear();
    mockScrollToIndex.mockClear();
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
    const replies = jest.requireMock<typeof import('@/features/topic/components/ReplyItem')>(
      '@/features/topic/components/ReplyItem'
    );
    const actual = jest.requireActual<typeof import('@/features/topic/components/ReplyItem')>(
      '@/features/topic/components/ReplyItem'
    );
    const renderer = jest.spyOn(replies, 'MemoizedReplyItem').mockImplementation(actual.ReplyItem);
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
      const replies = jest.requireMock<typeof import('@/features/topic/components/ReplyItem')>(
        '@/features/topic/components/ReplyItem'
      );
      const actual = jest.requireActual<typeof import('@/features/topic/components/ReplyItem')>(
        '@/features/topic/components/ReplyItem'
      );
      const renderer = jest.spyOn(replies, 'MemoizedReplyItem').mockImplementation(actual.ReplyItem);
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
          <TopicFilterHarness
            canUseLinuxDoActions
            canUseNodeSeekActions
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
    expect(decisionFor({ action: 'edit', reply: editableReply }).allowed).toBe(true);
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
    const acceptedFloor = 42;
    const acceptedReply: Reply = {
      acceptedAnswer: true,
      author: 'accepted-author',
      contentHtml: '<p>accepted preview</p><pre>accepted code</pre>',
      createdAt: '2026-07-14T00:42:00.000Z',
      floor: acceptedFloor
    };
    const acceptedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: acceptedFloor,
      replies: [],
      replyCount: 0,
      solved: true,
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/accepted-copy'
    };
    const copy = jest.mocked(Clipboard.setStringAsync);
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);
    copy.mockClear();

    const view = await renderTopic({
      loadedQuotedReplies: { [`linuxdo:${acceptedTopic.id}:${acceptedFloor}`]: acceptedReply },
      topicDetail: acceptedTopic,
      topicReplies: []
    });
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

  it('computes NodeSeek topic reactions once per render without changing the visible stats', async () => {
    const nodeSeekTopic: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-topic-1-1'
    };
    mockNodeSeekTopicReactionStats.mockClear();
    mockNodeSeekTopicReactionStats.mockReturnValue([{ label: '点赞', value: 7 }]);

    try {
      const view = await renderTopic({ topicDetail: nodeSeekTopic, topicReplies: [] });

      expect(mockNodeSeekTopicReactionStats).toHaveBeenCalledTimes(1);
      expect(view.getByTestId('readonly-stat-点赞').props.children).toBe('点赞 7');
    } finally {
      mockNodeSeekTopicReactionStats.mockReturnValue([]);
    }
  });

  it('keeps the ready preview catalog independent of filtering and reply order', async () => {
    const quoteInstanceKey = 'topic:preview-catalog-owner:linuxdo:quoted-topic:9';
    const replies: Reply[] = [
      {
        author: 'first',
        contentHtml: '<p>needle</p><img src="https://img.example/reply-1.webp">',
        createdAt: '2026-08-14T00:01:00.000Z',
        floor: 2,
        signatureHtml: '<img src="https://img.example/signature-1.webp">'
      },
      createTestReply(3, 'second', '<img src="https://img.example/reply-2.webp">', {
        createdAt: '2026-08-14T00:02:00.000Z'
      })
    ];
    const quotedReply = {
      author: 'quoted',
      contentHtml: '<img src="https://img.example/quoted.webp">',
      createdAt: '2026-08-14T00:03:00.000Z',
      floor: 9,
      signatureHtml: '<img src="https://img.example/quoted-signature.webp">'
    } satisfies Reply;
    const loadedQuotedReplies = { 'linuxdo:quoted-topic:9': quotedReply };
    const imageTopic = {
      ...topic,
      id: 'preview-catalog-owner',
      source: 'linuxdo' as const,
      url: 'https://linux.do/t/preview-catalog-owner',
      contentHtml:
        '<img src="https://img.example/opening.webp"><aside class="quote" data-post="9" data-topic="quoted-topic" data-username="quoted"><div class="title">quoted:</div><blockquote>preview</blockquote></aside>',
      replies
    };
    const onImagePreviewDescriptors = jest.fn<(descriptors: readonly ForumImagePreviewDescriptor[]) => void>();
    const harnessProps = {
      loadedQuotedReplies,
      onImagePreviewDescriptors,
      selectedTopic: imageTopic,
      topicDetail: imageTopic,
      topicReplies: replies
    };
    mockCompileForumContent.mockClear();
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
    expect(
      mockCompileForumContent.mock.calls.filter(
        ([options]) => (options as { html?: string }).html === quotedReply.contentHtml
      )
    ).toHaveLength(0);
    const registrationCount = onImagePreviewDescriptors.mock.calls.length;

    await fireEvent.changeText(view.getByLabelText('评论内查找'), 'needle');
    await showNewestRepliesFirst(view);
    await act(() => lastFlashListProps.onViewableItemsChanged({ viewableItems: [] }));
    await view.rerender(<TopicFilterHarness {...harnessProps} expandedQuotes={{}} />);
    expect(lastFlashListItemTypes).not.toContain('topicQuoteContent');
    await view.rerender(<TopicFilterHarness {...harnessProps} expandedQuotes={{ [quoteInstanceKey]: true }} />);

    expect(onImagePreviewDescriptors).toHaveBeenCalledTimes(registrationCount);
    expect(
      mockCompileForumContent.mock.calls.filter(
        ([options]) => (options as { html?: string }).html === quotedReply.contentHtml
      )
    ).toHaveLength(0);
    const openingDescriptor = onImagePreviewDescriptors.mock.calls.at(-1)?.[0][0];
    await view.rerender(
      <TopicFilterHarness
        {...harnessProps}
        expandedQuotes={{ [quoteInstanceKey]: true }}
        topicReplies={[
          createTestReply(4, 'earlier', '<img src="https://img.example/earlier.webp">', {
            createdAt: '2026-08-14T00:00:30.000Z'
          }),
          ...replies
        ]}
      />
    );
    expect(onImagePreviewDescriptors.mock.calls.at(-1)?.[0][0]).toBe(openingDescriptor);
    expect(openingDescriptor?.readingOrigin).toEqual({ topicId: imageTopic.id, floor: 1 });
  });

  it('scrolls an atomically anchored notification window without chasing pages', async () => {
    const pages: Reply[][] = [
      [createTestReply(1, 'first', '<p>第一页</p>', { commentId: 101, createdAt: '2026-08-01T00:00:00.000Z' })],
      [
        createTestReply(21, 'decoy', '<p>同楼层但不是目标</p>', {
          commentId: 999,
          createdAt: '2026-08-01T00:01:00.000Z'
        })
      ],
      [createTestReply(99, 'target', '<p>目标评论</p>', { commentId: 11640077, createdAt: '2026-08-01T00:02:00.000Z' })]
    ];
    const targetTopic: TopicDetail = {
      ...topic,
      id: 'notification-target-topic',
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-852804-1',
      replies: pages[0],
      replyCount: 3
    };
    const loadMore = jest.fn<() => void>();
    mockScrollToIndex.mockClear();

    const view = await renderTopic({
      onLoadMoreReplies: loadMore,
      replyHasMore: true,
      targetReply: { commentId: 11640077, floor: 21 },
      topicDetail: targetTopic,
      topicReplies: pages[2]
    });

    await waitFor(() => expect(view.getByTestId('reply-floor-99')).toBeTruthy());
    expect(loadMore).not.toHaveBeenCalled();
    expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
    expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ animated: true, viewPosition: 0 }));
  });

  it.each([null, 42])(
    'reissues a loaded reply location after the current user projection (%s)',
    async (nodeSeekUserId) => {
      const replies: Reply[] = [
        {
          author: 'target',
          authorId: '42',
          contentHtml: '<p>目标回复</p>',
          createdAt: '2026-08-01T00:00:00.000Z',
          floor: 3
        },
        {
          author: 'caller',
          contentHtml: '<p>回复关系</p>',
          createdAt: '2026-08-01T00:01:00.000Z',
          floor: 10,
          replyTarget: { floor: 3 }
        },
        createTestReply(4, 'other-target', '<p>另一个目标</p>', { createdAt: '2026-08-01T00:02:00.000Z' }),
        {
          author: 'other-caller',
          contentHtml: '<p>另一条回复关系</p>',
          createdAt: '2026-08-01T00:03:00.000Z',
          floor: 11,
          replyTarget: { floor: 4 }
        }
      ];
      const targetTopic: TopicDetail = {
        ...topic,
        id: 'repeat-location-topic',
        source: 'nodeseek',
        url: 'https://www.nodeseek.com/post-859086-2',
        replies,
        replyCount: replies.length
      };
      const locateReply = jest.fn(async () => 'completed');
      mockScrollToIndex.mockClear();
      jest.useFakeTimers();
      try {
        const view = await renderTopic({
          nodeSeekUserId,
          onLocateReply: locateReply,
          topicDetail: targetTopic,
          topicReplies: replies
        });
        const target = view.getByRole('link', { name: '定位回复目标，第 3 楼' });
        const otherTarget = view.getByRole('link', { name: '定位回复目标，第 4 楼' });

        await fireEvent.press(target);
        await waitFor(() => {
          expectCalledOnce({ locateReply, mockScrollToIndex });
        });
        const targetHighlightStyle = () =>
          StyleSheet.flatten(view.getByTestId('reply-floor-3').parent?.parent?.props.style);
        expect(targetHighlightStyle()?.backgroundColor).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(1_799));
        expect(targetHighlightStyle()?.backgroundColor).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(51));
        expect(targetHighlightStyle()?.backgroundColor).toBeUndefined();
        await fireEvent.press(target);
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(2));
        expect(targetHighlightStyle()?.backgroundColor).toBeTruthy();
        await fireEvent.press(otherTarget);
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(3));
        await fireEvent.press(target);
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(4));

        expect(locateReply).toHaveBeenCalledTimes(4);
        expect(mockScrollToIndex).toHaveBeenLastCalledWith(
          expect.objectContaining({ animated: true, index: lastReplyListIndex(3), viewPosition: 0 })
        );
      } finally {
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
        windowReady: false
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
      await view.rerender(
        <TopicFilterHarness
          topicDetail={targetTopic}
          readingEntry={{ ...entry, ready: true, positionReady: true, windowReady: true }}
        />
      );
      expect(view.getByText(targetTopic.title)).toHaveStyle(titleStyle);
      expect(view.getByTestId('topic-author')).toBeVisible();
      expect(view.queryByLabelText(progress)).toBeNull();
      expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
    }
  );

  it.each(['cold', 'cached'] as const)(
    'forwards the %s private reading probe resume target to the physical scroll boundary',
    async (mode) => {
      const detail = prepareTopicContent({
        ...topic,
        source: 'linuxdo',
        id: `reading-probe-${mode}`,
        contentHtml: '<p>probe opening</p>',
        replies: [],
        replyCount: 39,
        replyCompleteness: 'partial'
      });
      const reading = createDiscourseReadingRuntime({
        queryClient: appQueryClient,
        scope: () => `reading-probe-${mode}`,
        send: async () => undefined
      });
      const snapshot = { topicId: detail.id, lastReadPostNumber: 15, highestPostNumber: 40 };
      const observeReading = () => reading.observe([snapshot], reading.startRequest());
      let releaseWindow!: () => void;
      const window = new Promise<void>((resolve) => {
        releaseWindow = resolve;
      });
      const unexpectedTransport = async () => {
        throw new Error('Unexpected reading probe transport');
      };
      const base = createReadGateway({
        fetcher: unexpectedTransport,
        anonymousFetcher: unexpectedTransport,
        nodeSeekUserAgent: () => 'isolated-reading-probe',
        getEnabledSources: () => ['linuxdo'],
        readSessionRuntimeSnapshot: (source) => confirmedSessionSnapshot(source, `${source}:reading-probe`, 0)
      });
      const getReplies = jest.fn<typeof base.getReplies>(async () => {
        await window;
        return prepareRepliesContent(
          {
            items: [createTestReply(16, 'probe', '<p>probe target</p>')],
            hasMore: false,
            nextPage: null,
            previousPage: null,
            currentPage: 1,
            completeness: 'complete',
            totalCount: 39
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
      const queryKey = forumQueryKeys.topic({
        source: 'linuxdo',
        topicId: detail.id,
        readPlanScope: gateway.getReadPlan('linuxdo', 'topic').cacheScope,
        scope: initialForumSessionEpochs
      });
      if (mode === 'cached') {
        observeReading();
        appQueryClient.setQueryData(queryKey, detail);
      }
      let current: Parameters<React.ComponentProps<typeof ReadingProbe>['observe']>[0] | undefined;
      const list = React.createRef<FlashListRef<TopicListItem>>();
      mockScrollToIndex.mockReset();
      const view = await render(
        <ReadingProbe
          observe={(value) => {
            current = value;
          }}
          onPositioned={noop}
          onNativeScroll={noop}
          detail={detail}
          gateway={gateway}
          list={list}
        />,
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(1));
        expect(current?.read.readingEntry.location).toEqual({
          kind: 'reply',
          target: { floor: 16, readingResume: true }
        });
        expect(current?.read.readingEntry.windowReady).toBe(false);
        expect(mockScrollToIndex).not.toHaveBeenCalled();
        await act(async () => releaseWindow());
        await waitFor(() => expect(current?.read.readingEntry.windowReady).toBe(true));
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
        expect(mockScrollToIndex).toHaveBeenCalledWith(
          expect.objectContaining({ index: lastReplyListIndex(16), animated: false })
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

  it.each([false, true])(
    'waits for the confirmed resume window before locating a deleted=%s target',
    async (deleted) => {
      const targetTopic: TopicDetail = { ...topic, source: 'linuxdo', id: '181', replies: [], replyCount: 250 };
      const replies = (start: number) =>
        Array.from({ length: 20 }, (_, index) => createTestReply(start + index, 'reader', '<p>reply</p>')).filter(
          (reply) => !deleted || reply.floor !== 181
        );
      const location: TopicLocationTarget = { kind: 'reply', target: { floor: 181, readingResume: true } };
      const positioned = jest.fn();
      const tree = (windowReady: boolean) => (
        <TopicFilterHarness
          topicDetail={targetTopic}
          topicReplies={replies(windowReady ? 171 : 20)}
          location={location}
          readingEntry={{ ...pendingReadingEntry(location, positioned), windowReady, baseline: 180, highest: 250 }}
        />
      );
      mockScrollToIndex.mockClear();
      const view = await render(tree(false));
      expectNoCalls({ mockScrollToIndex, positioned });
      await view.rerender(tree(true));
      await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
      expect(mockScrollToIndex).toHaveBeenCalledWith(
        expect.objectContaining({
          animated: false,
          index: lastReplyListIndex(deleted ? 182 : 181)
        })
      );
      expect(positioned).toHaveBeenCalledTimes(1);
    }
  );

  it('consumes repeated same-topic HTML floor links as distinct route commands', async () => {
    const replies: Reply[] = [
      createTestReply(3, 'target', '<p>目标回复</p>', { createdAt: '2026-08-01T00:00:00.000Z' })
    ];
    const targetTopic: TopicDetail = {
      ...topic,
      id: 'repeat-html-location-topic',
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-859086-2',
      replies,
      replyCount: replies.length
    };
    const tree = (targetReplyRequestId: number) => (
      <TopicFilterHarness
        targetReply={{ floor: 3 }}
        targetReplyRequestId={targetReplyRequestId}
        topicDetail={targetTopic}
        topicReplies={replies}
      />
    );
    mockScrollToIndex.mockClear();
    const view = await render(tree(1));
    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));

    await view.rerender(tree(2));
    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(2));
    expect(mockScrollToIndex).toHaveBeenLastCalledWith(
      expect.objectContaining({ animated: true, index: lastReplyListIndex(3), viewPosition: 0 })
    );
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
    mockScrollToIndex.mockClear();
    try {
      const view = await renderTopic({ targetReply: { floor: 3 }, targetReplyRequestId: 1 });
      expect(mockScrollToIndex).not.toHaveBeenCalled();
      await view.rerender(<TopicFilterHarness targetReply={{ floor: 2 }} targetReplyRequestId={2} />);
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

  it.each([false, true])('keeps a late reply location subordinate to a newer reader drag=%s', async (readerDragged) => {
    const targetWindow = Promise.withResolvers<string>();
    const locateReply = jest.fn(() => targetWindow.promise);
    const cancelReplyLocation = jest.fn();
    const replies: Reply[] = [...sourceReplies, { ...sourceReplies[0], floor: 10, replyTarget: { floor: 181 } }];
    const lateTarget: Reply = { ...sourceReplies[0], floor: 181, contentHtml: '<p>late target</p>' };
    const targetTopic: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      id: 'late-location-after-drag',
      url: 'https://www.nodeseek.com/post-101-1',
      replies,
      replyCount: 250
    };
    const tree = (items: Reply[]) => (
      <TopicFilterHarness
        topicDetail={targetTopic}
        topicReplies={items}
        onLocateReply={locateReply}
        onCancelReplyLocation={cancelReplyLocation}
      />
    );
    mockScrollToIndex.mockClear();
    mockScrollToOffset.mockClear();
    const view = await render(tree(replies));
    try {
      await fireEvent.press(view.getByRole('link', { name: '定位回复目标，第 181 楼' }));
      expect(locateReply).toHaveBeenCalledTimes(1);
      expect(mockScrollToIndex).not.toHaveBeenCalled();
      expect(lastFlashListProps.pointerEvents).toBe('auto');
      if (readerDragged) {
        await act(() => {
          lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(900));
          lastFlashListProps.onScroll(replyListScrollEvent(1200));
        });
      }
      expect(cancelReplyLocation).toHaveBeenCalledTimes(readerDragged ? 1 : 0);
      await actResolveAndWait(targetWindow, () => targetWindow.promise, 'completed');
      await view.rerender(tree([...replies, lateTarget]));
      await act(() => {
        lastFlashListProps.onContentSizeChange(320, 10000);
        lastFlashListProps.onScroll(replyListScrollEvent(1400));
      });
      expect(mockScrollToIndex).toHaveBeenCalledTimes(readerDragged ? 0 : 1);
      expect(mockScrollToOffset).not.toHaveBeenCalled();
      if (!readerDragged)
        expect(mockScrollToIndex).toHaveBeenLastCalledWith(
          expect.objectContaining({ animated: true, index: lastReplyListIndex(181), viewPosition: 0 })
        );
      if (readerDragged) {
        await fireEvent.press(view.getByRole('link', { name: '定位回复目标，第 181 楼' }));
        expect(locateReply).toHaveBeenCalledTimes(2);
        expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
        expect(mockScrollToIndex).toHaveBeenLastCalledWith(
          expect.objectContaining({ animated: true, index: lastReplyListIndex(181), viewPosition: 0 })
        );
      }
    } finally {
      targetWindow.resolve('completed');
      await targetWindow.promise;
      await view.unmount();
    }
  });

  it.each(['opening', 'compact reply', 'split reply'])(
    'restores the same content position after leaving and reopening a tall %s',
    async (content) => {
      jest.useFakeTimers({ doNotFake: ['performance'] });
      let clock = 0;
      const reading = createDiscourseReadingRuntime({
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
        ...topic,
        source: 'linuxdo',
        id: '76291',
        url: 'https://linux.do/t/76291',
        contentHtml: content === 'opening' ? bodyHtml : '<p>opening</p>',
        replies
      };
      let targetIndex = -1;
      let headerHeight = 128;
      let nativeOffset = 0;
      const layouts = () => {
        let y = 0;
        return lastFlashListItemKeys.map((_, index) => {
          const height = index === targetIndex ? 1800 : 240;
          const layout = { x: 0, y, width: 320, height, isHeightMeasured: true };
          y += height;
          return layout;
        });
      };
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
          lastFlashListProps.onViewableItemsChanged({
            viewableItems: [{ item: items[targetIndex], index: targetIndex, isViewable: true }]
          });
          lastFlashListProps.onScroll({
            nativeEvent: { ...replyListDragEvent.nativeEvent, contentOffset: { x: 0, y: stoppedOffset } }
          });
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
          readingEntry: { ...pendingReadingEntry(location), anchor, baseline: floor, highest: 4 }
        });
        await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
        const manager = {
          get props() {
            return { data: lastFlashListProps.data, horizontal: false };
          },
          firstItemOffset: headerHeight,
          getDataLength: () => lastFlashListProps.data.length,
          getDataKey: (index: number) => lastFlashListItemKeys[index],
          getIsFirstLayoutComplete: () => true,
          shouldMaintainVisibleContentPosition: () => true,
          hasStableDataKeys: () => true,
          getLayout: (index: number) => layouts()[index],
          getWindowSize: () => ({ width: 320, height: 800 }),
          getAbsoluteLastScrollOffset: () => nativeOffset,
          getLastScrollOffset: () => nativeOffset - headerHeight,
          getMaxScrollOffset: () => headerHeight + layouts().at(-1)!.y + layouts().at(-1)!.height - 800,
          updateScrollOffset: () => undefined,
          setOffsetProjectionEnabled: () => undefined,
          setScrollDirection: () => undefined,
          computeVisibleIndices: () => ({ startIndex: targetIndex, endIndex: targetIndex })
        };
        const { hook } = await mountReplyScroller(manager, {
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
      const tallTopic: TopicDetail = {
        ...topic,
        source: 'nodeseek',
        id: '856117',
        url: 'https://www.nodeseek.com/post-856117-1',
        replies
      };
      let targetIndex = 0;
      let targetHeight = 240;
      let prefixHeight = 800;
      let resizeBeforeRelease = false;
      let deferNativeAck = false;
      let pendingNativeTarget = 0;
      let offset = 0;
      let nativeOffset = 0;
      let timestamp = 0;
      const layouts = () => {
        let y = 0;
        return lastFlashListItemKeys.map((_, index) => {
          const height = index === targetIndex ? targetHeight : index === 0 ? prefixHeight : 800;
          const layout = { x: 0, y, width: 320, height };
          y += height;
          return layout;
        });
      };
      const manager = {
        get props() {
          return { data: lastFlashListProps.data, horizontal: false };
        },
        firstItemOffset: 0,
        getDataLength: () => lastFlashListProps.data.length,
        getIsFirstLayoutComplete: () => true,
        shouldMaintainVisibleContentPosition: () => true,
        hasStableDataKeys: () => true,
        getDataKey: (index: number) => lastFlashListItemKeys[index],
        getLayout: (index: number) => layouts()[index],
        getWindowSize: () => ({ width: 320, height: 800 }),
        getAbsoluteLastScrollOffset: () => offset,
        getLastScrollOffset: () => offset,
        getMaxScrollOffset: () => layouts().at(-1)!.y + layouts().at(-1)!.height - 800,
        updateScrollOffset: (value: number) => {
          offset = value;
        },
        setOffsetProjectionEnabled: () => undefined,
        setScrollDirection: () => undefined,
        computeVisibleIndices: () => {
          const visible = layouts().flatMap((layout, index) =>
            layout.y + layout.height > offset && layout.y < offset + 800 ? [index] : []
          );
          return { startIndex: visible[0] ?? -1, endIndex: visible.at(-1) ?? -1 };
        }
      };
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
      const { hook } = await mountReplyScroller(manager, { scrollTo: nativeScrollTo }, (delta) => {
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
    jest.useFakeTimers({ doNotFake: ['performance'] });
    mockFlashListLayoutReady = false;
    mockScrollToIndex.mockClear();
    const positioned = jest.fn();
    let nativeOffset = 0;
    let logicalOffset = 0;
    let pendingNativeTarget = 0;
    let timestamp = 0;
    let precedingHeightChange = 0;
    let targetMeasured = change !== 'late row layout';
    const cachedStartup = change === 'cached startup scroll';
    const shortTail = change === 'bottom clamp' || cachedStartup;
    const layouts = () => {
      let y = 0;
      return lastFlashListItemKeys.map((_, index) => {
        const height =
          !targetMeasured && index === lastReplyListIndex(2)
            ? 0
            : shortTail && index >= lastReplyListIndex(2)
              ? 100
              : 900 + (index === 0 ? precedingHeightChange : 0);
        const layout = { x: 0, y, width: 320, height, isHeightMeasured: height > 0 };
        y += height;
        return layout;
      });
    };
    const tree = (floor: number, requestId: number, active = true) => (
      <TopicFilterHarness
        active={active}
        targetReply={{ floor, readingResume: change === 'projected position' }}
        targetReplyRequestId={requestId}
        readingEntry={pendingReadingEntry(
          { kind: 'reply', target: { floor, readingResume: change === 'projected position' } },
          positioned
        )}
      />
    );
    try {
      const view = await render(tree(2, 1));
      const manager = {
        get props() {
          return { data: lastFlashListProps.data, horizontal: false };
        },
        firstItemOffset: 0,
        isInitialScrollComplete: !cachedStartup,
        getInitialScrollIndex: () => lastFlashListProps.initialScrollIndex,
        getDataLength: () => lastFlashListProps.data.length,
        getDataKey: (index: number) => lastFlashListItemKeys[index],
        getIsFirstLayoutComplete: () => true,
        shouldMaintainVisibleContentPosition: () => true,
        hasStableDataKeys: () => true,
        getLayout: (index: number) => layouts()[index],
        getWindowSize: () => ({ width: 320, height: 800 }),
        getAbsoluteLastScrollOffset: () => logicalOffset,
        getLastScrollOffset: () => logicalOffset,
        getMaxScrollOffset: () => layouts().at(-1)!.y + layouts().at(-1)!.height - 800,
        updateScrollOffset: (offset: number) => {
          logicalOffset = offset;
        },
        setOffsetProjectionEnabled: () => undefined,
        setScrollDirection: () => undefined,
        computeVisibleIndices: () => ({
          startIndex: layouts().findIndex((row) => row.y + row.height > logicalOffset),
          endIndex: layouts().findLastIndex((row) => row.y < logicalOffset + 800)
        })
      };
      const { hook } = await mountReplyScroller(manager, {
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
          lastFlashListProps.onScroll({
            nativeEvent: { ...replyListDragEvent.nativeEvent, contentOffset: { x: 0, y: nativeOffset } }
          });
        });
      }
      if (cachedStartup) await act(() => hook.result.current.applyInitialScrollIndex());
      await act(() => lastFlashListProps.onLoad({ elapsedTimeInMs: 0 }));
      const issuedTarget = pendingNativeTarget;
      if (cachedStartup) await act(() => hook.result.current.applyInitialScrollIndex());
      if (change === 'already aligned') {
        expect(positioned).toHaveBeenCalledTimes(1);
        await view.rerender(tree(2, 2));
        expect(positioned).toHaveBeenCalledTimes(2);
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
            lastFlashListProps.onScroll({
              nativeEvent: { ...replyListDragEvent.nativeEvent, contentOffset: { x: 0, y: nativeOffset } }
            });
          }
          hook.result.current.applyOffsetCorrection();
        });
        expect(pendingNativeTarget).toBe(layouts()[targetIndex].y);
      }
      expect(layouts()[targetIndex].y - nativeOffset).toBeGreaterThanOrEqual(800);
      expect(positioned).not.toHaveBeenCalled();
      expect(
        StyleSheet.flatten(
          view.getByTestId(`reply-floor-${floor}`, { includeHiddenElements: true }).parent?.parent?.props.style
        )?.backgroundColor
      ).toBeUndefined();
      await act(() => {
        // The native bounds include the footer, while the index command clamps to the data rows.
        const nativeMax = manager.getMaxScrollOffset() + (cachedStartup ? 800 : 0);
        nativeOffset = Math.max(0, Math.min(nativeMax, cachedStartup ? issuedTarget : pendingNativeTarget));
        if (hook.result.current.acceptScrollOffset(nativeOffset, ++timestamp, nativeMax)) {
          logicalOffset = nativeOffset;
          lastFlashListProps.onScroll({
            nativeEvent: { ...replyListDragEvent.nativeEvent, contentOffset: { x: 0, y: nativeOffset } }
          });
        }
      });
      const headerY = layouts()[targetIndex].y - nativeOffset;
      expect(headerY).toBeGreaterThanOrEqual(0);
      expect(headerY).toBeLessThan(800);
      if (shortTail) expect(headerY).toBeGreaterThan(0);
      if (change === 'late row layout') {
        expect(positioned).not.toHaveBeenCalled();
        await act(() => {
          targetMeasured = true;
          lastFlashListProps.onContentSizeChange(320, layouts().at(-1)!.y + layouts().at(-1)!.height);
        });
      }
      expect(positioned).toHaveBeenCalledTimes(change === 'inactive route' ? 0 : 1);
      if (change === 'inactive route') {
        await view.rerender(tree(2, 1));
        expectCalledOnce({ positioned, mockScrollToIndex });
      }
      if (change !== 'inactive route' && change !== 'projected position')
        expect(
          StyleSheet.flatten(
            view.getByTestId(`reply-floor-${floor}`, { includeHiddenElements: true }).parent?.parent?.props.style
          )?.backgroundColor
        ).toBeTruthy();
      await view.unmount();
      await hook.unmount();
    } finally {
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
      mockFlashListLayoutReady = false;
      mockScrollToIndex.mockImplementation(() => undefined);
      const positioned = jest.fn();
      const location: TopicLocationTarget = { kind: 'reply', target: { floor: 2, readingResume: true } };
      const entry = pendingReadingEntry(location, positioned);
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
        const manager = new RecyclerViewManager(initial);
        manager.updateLayoutParams({ width: 320, height: 800 }, 0);
        manager.modifyChildrenLayout([], 1);
        manager.modifyChildrenLayout([{ index: 0, dimensions: { width: 320, height: 192 } }], 1);
        expect(manager.getIsFirstLayoutComplete()).toBe(true);
        manager.isFirstPaintOnUiComplete = true;
        manager.updateProps({ ...initial, data: items });
        manager.processDataUpdate();
        mockGetLayout.mockImplementation((row) => manager.tryGetLayout(row));
        const estimate = manager.getLayout(index);
        expect(estimate.height).toBeGreaterThan(0);
        expect(estimate.isHeightMeasured).toBeFalsy();
        const viewportHeight = Math.ceil(estimate.y) + 100;
        await act(() => {
          lastFlashListProps.onLayout(layoutEvent(320, viewportHeight));
          lastFlashListProps.onLoad({ elapsedTimeInMs: 0 });
        });
        expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index }));
        expect(positioned).not.toHaveBeenCalled();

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
          expect(positioned).not.toHaveBeenCalled();
          await scrollReplies(manager.getLayout(index).y);
        }
        expect(positioned).toHaveBeenCalledTimes(1);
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
      mockFlashListLayoutReady = false;
      mockScrollToIndex.mockImplementation(() => undefined);
      const location: TopicLocationTarget = { kind: 'reply', target: { floor: 2, readingResume: true } };
      const entry = pendingReadingEntry(location);
      const view = await renderTopic({ location, readingEntry: entry });
      await act(() => {
        lastFlashListProps.onLayout(layoutEvent(320, 700));
        lastFlashListProps.onLoad({ elapsedTimeInMs: 0 });
      });
      expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
      const next =
        change === 'removed'
          ? []
          : sourceReplies.map((reply) => (reply.floor === 2 ? { ...reply, commentId: 202 } : reply));
      await view.rerender(<TopicFilterHarness location={location} readingEntry={entry} topicReplies={next} />);
      if (change === 'removed') {
        expect(entry.failed).toHaveBeenCalledTimes(1);
      } else {
        expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
        const index = lastReplyListIndex(2);
        await scrollReplies(index * 900);
        expect(entry.positioned).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('finishes a resume at the native pixel boundary of a reply', async () => {
    mockFlashListLayoutReady = false;
    mockScrollToIndex.mockImplementation(() => undefined);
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
    const positioned = jest.fn();
    const location: TopicLocationTarget = { kind: 'reply', target: { floor: 2, readingResume: true } };
    const entry = pendingReadingEntry(location, positioned);
    try {
      const view = await renderTopic({ location, readingEntry: entry });
      const row = currentRows()[lastReplyListIndex(2)];
      await view.rerender(
        <TopicFilterHarness
          location={location}
          readingEntry={{
            ...entry,
            anchor: { floor: 2, rowKey: row.key, revision: topicListReadingRevision(row), offset: 240.380940391904 }
          }}
        />
      );
      await act(() => {
        lastFlashListProps.onLayout(layoutEvent(320, 798.09521484375));
        lastFlashListProps.onLoad({ elapsedTimeInMs: 0 });
      });
      expect(positioned).not.toHaveBeenCalled();
      await scrollReplies(2046.3333740234375);
      expect(positioned).not.toHaveBeenCalled();
      await scrollReplies(2045.3333740234375);
      expect(positioned).toHaveBeenCalledTimes(1);
      await view.unmount();
    } finally {
      round.mockRestore();
      mockScrollToIndex.mockReset();
      mockGetLayout.mockReset();
      mockGetFirstItemOffset.mockReset();
      mockFlashListLayoutReady = true;
    }
  });

  it('repositions a saved reading offset when the reply measures shorter', async () => {
    mockFlashListLayoutReady = false;
    mockScrollToIndex.mockImplementation(() => undefined);
    mockGetFirstItemOffset.mockReturnValue(0);
    const layout = { x: 0, y: 1200, width: 320, height: 240, isHeightMeasured: true };
    mockGetLayout.mockImplementation(() => layout);
    const positioned = jest.fn();
    const location: TopicLocationTarget = { kind: 'reply', target: { floor: 2, readingResume: true } };
    const entry = {
      ready: true,
      positionReady: false,
      windowReady: true,
      windowLoaded: jest.fn(),
      location,
      baseline: undefined,
      highest: undefined,
      positioned,
      failed: jest.fn()
    };
    try {
      const view = await renderTopic({ location, readingEntry: { ...entry, anchor: undefined } });
      const index = lastReplyListIndex(2);
      const row = currentRows()[index];
      await view.rerender(
        <TopicFilterHarness
          location={location}
          readingEntry={{
            ...entry,
            anchor: { floor: 2, rowKey: row.key, revision: topicListReadingRevision(row), offset: 210 }
          }}
        />
      );
      await act(() => {
        lastFlashListProps.onLayout(layoutEvent(320, 780));
        lastFlashListProps.onLoad({ elapsedTimeInMs: 0 });
      });
      expect(mockScrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index, viewOffset: 210 }));
      layout.height = 140;
      await scrollReplies(1410);
      expect(positioned).not.toHaveBeenCalled();
      expect(mockScrollToIndex).toHaveBeenLastCalledWith({ animated: false, index, viewPosition: 0, viewOffset: 139 });
      await scrollReplies(1410);
      expect(mockScrollToIndex).toHaveBeenCalledTimes(2);
      expect(positioned).not.toHaveBeenCalled();
      await scrollReplies(1339);
      expect(positioned).toHaveBeenCalledTimes(1);
      await view.unmount();
    } finally {
      mockScrollToIndex.mockReset();
      mockGetLayout.mockReset();
      mockGetFirstItemOffset.mockReset();
      mockFlashListLayoutReady = true;
    }
  });

  it('confirms an opening at native zero without another scroll event', async () => {
    const positioned = jest.fn();
    mockScrollToOffset.mockImplementation(() => undefined);
    try {
      const view = await renderTopic({
        location: { kind: 'opening' },
        readingEntry: pendingReadingEntry({ kind: 'opening' }, positioned)
      });
      expect(positioned).toHaveBeenCalledTimes(1);
      await view.unmount();
    } finally {
      mockScrollToOffset.mockReset();
    }
  });

  it.each([
    'layout then ack',
    'overlapping acknowledgements',
    'reader takeover',
    'rounded boundary',
    'zero boundary',
    'command before correction acknowledgement',
    'opening before correction acknowledgement',
    'disable pending correction'
  ])('preserves content through native layout commits (%s)', async (eventOrder) => {
    const data = [{ key: 'before' }, { key: 'target' }, { key: 'tail' }];
    let beforeHeight = eventOrder === 'zero boundary' ? 200 : 1000;
    let logicalOffset = eventOrder === 'zero boundary' ? 0 : 1000;
    let nativeOffset = logicalOffset;
    let viewportHeight = 1000;
    let maintainPosition = true;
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
          get disabled() {
            return !maintainPosition;
          },
          shouldAnchorItem: (_: unknown, index: number) => index > 0
        }
      },
      firstItemOffset: 0,
      getDataLength: () => data.length,
      getDataKey: (index: number) => data[index].key,
      getLayout: (index: number) => layouts()[index],
      getWindowSize: () => ({ width: 320, height: viewportHeight }),
      getIsFirstLayoutComplete: () => true,
      shouldMaintainVisibleContentPosition: () => maintainPosition,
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
    const { hook, nativeAnchor } = await mountReplyScroller(manager, { scrollTo: nativeScroll }, (delta) => {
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
    if (eventOrder.endsWith('before correction acknowledgement') || eventOrder === 'disable pending correction') {
      expect(acceptNativeOffset(0)).toBe(true);
      beforeHeight += 300;
      hook.result.current.applyOffsetCorrection();
      expect(anchorDelta).toBe(300);
      if (eventOrder === 'disable pending correction') {
        maintainPosition = false;
        await hook.rerender(undefined);
        hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        hook.result.current.cancelScrollAnchor();
        anchorDelta = mountedAnchorDelta = 0;
        maintainPosition = true;
        await hook.rerender(undefined);
        nativeOffset -= 20;
        expect(
          hook.result.current.beginScrollInteraction('drag', ++timestamp, nativeOffset, nativeAnchor.stamp(0))
        ).toBe(true);
        expect(acceptNativeOffset(0)).toBe(true);
        logicalOffset = nativeOffset;
        hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        const targetScreenY = beforeHeight - nativeOffset;
        beforeHeight += 100;
        hook.result.current.applyOffsetCorrection();
        expect(anchorDelta).toBe(100);
        nativeOffset += anchorDelta;
        expect(acceptNativeOffset()).toBe(true);
        logicalOffset = nativeOffset;
        hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        expect(beforeHeight - nativeOffset).toBe(targetScreenY);
      } else {
        const target = eventOrder.startsWith('opening') ? 0 : 200;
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
      }
      expect(logicalOffset).toBe(nativeOffset);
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
      if (eventOrder === 'reader takeover') {
        nativeOffset = 1100;
        hook.result.current.beginScrollInteraction(
          'drag',
          ++timestamp,
          nativeOffset,
          nativeAnchor.stamp(mountedRequestId)
        );
        deliverAcknowledgements();
        expect(logicalOffset).toBe(1100);
        commitLayout(3000);
        deliverAcknowledgements();
        expect(beforeHeight - nativeOffset).toBe(900);
      } else {
        if (eventOrder !== 'overlapping acknowledgements') deliverAcknowledgements();
        if (eventOrder === 'rounded boundary') viewportHeight = 1799.8;
        commitLayout(3000);
        deliverAcknowledgements();
        expect(beforeHeight - nativeOffset).toBe(eventOrder === 'rounded boundary' ? 800 : 0);
      }
    }
    expect(logicalOffset).toBeCloseTo(nativeOffset);
    expect(hook.result.current.getPendingScroll()).toBeUndefined();
    expect(nativeScroll).not.toHaveBeenCalled();
  });

  it.each([undefined, 'correction', 'command'] as const)(
    'respects the active scroll owner before auto-bottom (%s)',
    async (pending) => {
      const nativeEnd = jest.fn();
      const manager = {
        props: {
          data: [1],
          maintainVisibleContentPosition: { autoscrollToBottomThreshold: 0.2 }
        },
        hasLayout: () => true,
        getWindowSize: () => ({ width: 320, height: 800 }),
        getChildContainerDimensions: () => ({ width: 320, height: 1000 }),
        getIsFirstLayoutComplete: () => true,
        getAbsoluteLastScrollOffset: () => 200,
        firstItemOffset: 0,
        isOffsetProjectionEnabled: true
      };
      const hook = await renderHook(() =>
        useBoundDetection(
          manager as unknown as Parameters<typeof useBoundDetection>[0],
          { current: { scrollToEnd: nativeEnd } } as unknown as Parameters<typeof useBoundDetection>[1],
          () => pending
        )
      );
      hook.result.current.checkBounds();
      manager.props.data = [1, 2];
      await hook.rerender(undefined);
      if (pending === 'command') {
        await act(async () => await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        expect(nativeEnd).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() => expect(nativeEnd).toHaveBeenCalledWith({ animated: pending !== 'correction' }));
      expect(nativeEnd).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['command', 'projection', 'away', 'correction'] as const)(
    'rechecks the queued auto-bottom intent before its native frame (%s)',
    async (replacement) => {
      const frames: FrameRequestCallback[] = [];
      const requestFrame = jest
        .spyOn(global, 'requestAnimationFrame')
        .mockImplementation((callback) => frames.push(callback));
      const cancelFrame = jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => undefined);
      const nativeEnd = jest.fn();
      let pending: 'command' | 'correction' | undefined;
      let offset = 200;
      const getPending = () => pending;
      const manager = {
        props: { data: [1], maintainVisibleContentPosition: { autoscrollToBottomThreshold: 0.2 } },
        hasLayout: () => true,
        getWindowSize: () => ({ width: 320, height: 800 }),
        getChildContainerDimensions: () => ({ width: 320, height: 1000 }),
        getIsFirstLayoutComplete: () => true,
        getAbsoluteLastScrollOffset: () => offset,
        firstItemOffset: 0,
        isOffsetProjectionEnabled: true
      };
      const hook = await renderHook(() =>
        useBoundDetection(
          manager as unknown as Parameters<typeof useBoundDetection>[0],
          { current: { scrollToEnd: nativeEnd } } as unknown as Parameters<typeof useBoundDetection>[1],
          getPending
        )
      );
      try {
        hook.result.current.checkBounds();
        manager.props.data = [1, 2];
        await hook.rerender(undefined);
        expect(frames).toHaveLength(1);
        if (replacement === 'command') pending = 'command';
        if (replacement === 'correction') pending = 'correction';
        if (replacement === 'projection') manager.isOffsetProjectionEnabled = false;
        if (replacement === 'away') {
          offset = 0;
          hook.result.current.checkBounds();
        }
        await act(() => frames.splice(0).forEach((frame) => frame(16)));
        if (replacement === 'correction') {
          expect(nativeEnd).toHaveBeenCalledTimes(1);
          expect(nativeEnd).toHaveBeenCalledWith({ animated: false });
        } else {
          expect(nativeEnd).not.toHaveBeenCalled();
          pending = undefined;
          manager.isOffsetProjectionEnabled = true;
          manager.props.data = [1, 2, 3];
          await hook.rerender(undefined);
          await act(() => frames.splice(0).forEach((frame) => frame(32)));
          expect(nativeEnd).toHaveBeenCalledTimes(replacement === 'away' ? 0 : 1);
        }
      } finally {
        await hook.unmount();
        requestFrame.mockRestore();
        cancelFrame.mockRestore();
      }
    }
  );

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
    const { hook } = await mountReplyScroller(
      manager,
      { scrollTo: nativeScroll, scrollToEnd: nativeEnd },
      nativeCorrection
    );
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
          if (change.startsWith('pending') || change === 'ack removal' || change === 'content size move') {
            data =
              change === 'pending move' || change === 'content size move'
                ? [{ key: 'prepended' }, ...data]
                : data.slice(0, 2);
            await act(() => {
              if (change === 'ack removal') hook.result.current.acceptScrollOffset(0, 2, 0);
              else if (change === 'content size move') hook.result.current.onContentSizeChange(320, data.length * 400);
              else hook.result.current.applyOffsetCorrection();
            });
            if (change === 'pending move' || change === 'content size move') {
              expect(nativeScroll).toHaveBeenLastCalledWith(expect.objectContaining({ y: 3600, animated: true }));
            }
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

  it('gives split opening-post blocks to FlashList instead of mounting them in its header', async () => {
    const longTopic: TopicDetail = {
      ...topic,
      contentHtml: Array.from({ length: 6 }, (_, index) => `<p>${String(index).repeat(2300)}</p>`).join(''),
      replies: [],
      replyCount: 0
    };
    lastFlashListItemTypes = [];

    await renderTopic({ topicDetail: longTopic, topicReplies: [] });

    const contentItemCount = lastFlashListItemTypes.filter((type) => type === 'topicContent').length;
    expect(contentItemCount).toBeGreaterThan(1);
    expect(lastFlashListItemTypes[0]).toBe('topicHeader');
    expect(lastFlashListProps.ListHeaderComponent).toBeUndefined();
    expect(lastFlashListItemTypes.slice(1, contentItemCount + 1)).toEqual(
      Array.from({ length: contentItemCount }, () => 'topicContent')
    );
    expect(lastFlashListItemTypes.indexOf('replyControls')).toBe(contentItemCount + 1);
  });

  it('admits a newly selected terminal-tab long image without waiting for a scroll', async () => {
    const terminalTopic: TopicDetail = {
      ...topic,
      contentHtml:
        '<forum-terminal-report>' +
        '<forum-terminal-tab title="Long image"><p><img src="https://img.example.com/long.png" width="630" height="1450"></p></forum-terminal-tab>' +
        '<forum-terminal-tab title="Code"><div class="forum-terminal-code">second tab</div></forum-terminal-tab>' +
        '</forum-terminal-report>',
      id: 'terminal-tab-long-image',
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-812712-1'
    };
    const compiledRow = (item: TopicListItem) =>
      item.type === 'topicContent' && item.content.type !== 'accessNotice' ? item.content.row : null;
    mockBodyMediaViewportRowKeys = [];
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

    await act(() => reportViewableRows(initialItems, headerItem, imageItem));
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);

    await fireEvent.press(view.getByRole('tab', { name: 'Code' }));
    const codeItems = currentRows();
    const codeHeaderItem = codeItems.find((item) => compiledRow(item)?.type === 'terminalReportHeader');
    const codeItem = codeItems.find((item) =>
      compiledRow(item)?.ancestorFrames.some((frame) => frame.kind === 'terminalTab' && frame.tabId === codeTabId)
    );
    if (!codeHeaderItem || !codeItem) throw new Error('selected code body missing');
    await act(() => reportViewableRows(codeItems, codeHeaderItem, codeItem));
    expect(mockBodyMediaViewportRowKeys).toContain(codeItem.key);

    await fireEvent.press(view.getByRole('tab', { name: 'Long image' }));
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
  });

  it('admits an image on the first details expansion without waiting for a scroll', async () => {
    const detailsReply: Reply = createTestReply(
      12,
      '80hou',
      '<details><summary>哼</summary><p>' +
        '<img src="https://img.example.com/floor-12.png" width="630" height="840"></p></details>',
      { commentId: 88947312, createdAt: '2026-08-23T07:17:00.000Z' }
    );
    const detailsTopic = topicWithReplies('nodeseek', '889473', [detailsReply]);
    mockBodyMediaViewportRowKeys = [];
    const view = await renderTopic({ topicDetail: detailsTopic, topicReplies: [detailsReply] });
    const collapsedItems = currentRows();
    const headerItem = replyHeader(collapsedItems);
    expect(collapsedItems.some((item) => item.type === 'replyContent' && item.content.networkMediaCount === 1)).toBe(
      false
    );

    await act(() => reportViewableRows(collapsedItems, headerItem));
    await fireEvent.press(view.getByRole('button', { name: '哼' }));

    const expandedItems = currentRows();
    const imageItem = replyImage(expandedItems);
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
  });

  it('admits a signature image on first expansion without a viewport callback', async () => {
    const signatureReply: Reply = {
      author: 'signature-author',
      commentId: 88947314,
      contentHtml: '<p>reply body</p>',
      createdAt: '2026-08-23T07:19:00.000Z',
      floor: 14,
      signatureHtml:
        '<details><summary>Signature media</summary><p><img src="https://img.example.com/signature.png"></p></details>'
    };
    const signatureTopic = topicWithReplies(
      'linuxdo',
      'signature-first-expansion',
      [signatureReply],
      'https://linux.do/t/signature-first-expansion'
    );
    mockBodyMediaViewportRowKeys = [];
    const view = await renderTopic({ topicDetail: signatureTopic, topicReplies: [signatureReply] });
    const collapsedItems = currentRows();
    const headerItem = replyHeader(collapsedItems, 'replySignatureContent');

    await act(() => reportViewableRows(collapsedItems, headerItem));
    await fireEvent.press(view.getByRole('button', { name: 'Signature media' }));

    const imageItem = replyImage(currentRows(), 'replySignatureContent');
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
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
    mockBodyMediaViewportRowKeys = [];
    const view = await renderTopic({ topicDetail: initialTopic, topicReplies: [detailsReply] });
    const initialItems = currentRows();
    const headerItem = replyHeader(initialItems);
    const initialHeaderIndex = initialItems.indexOf(headerItem);

    await act(() =>
      lastFlashListProps.onViewableItemsChanged({
        viewableItems: [{ index: initialHeaderIndex, isViewable: true, item: headerItem }]
      })
    );
    const stableRowKeys = [...mockBodyMediaViewportRowKeys];
    expect(stableRowKeys).toContain(headerItem.key);

    const insertedReply: Reply = createTestReply(11, 'earlier', '<p>ordinary inserted reply</p>', {
      commentId: 88947311,
      createdAt: '2026-08-23T07:16:00.000Z'
    });
    const updatedTopic = { ...initialTopic, replies: [insertedReply, detailsReply], replyCount: 2 };
    await view.rerender(<TopicFilterHarness topicDetail={updatedTopic} topicReplies={[insertedReply, detailsReply]} />);

    const updatedItems = currentRows();
    const updatedHeaderIndex = updatedItems.findIndex((item) => item.key === headerItem.key);
    expect(updatedHeaderIndex).toBeGreaterThan(initialHeaderIndex);
    expect(mockBodyMediaViewportRowKeys).toEqual(stableRowKeys);

    await showNewestRepliesFirst(view);
    const reorderedTopic = { ...updatedTopic, replies: [detailsReply, insertedReply] };
    await view.rerender(
      <TopicFilterHarness topicDetail={reorderedTopic} topicReplies={[detailsReply, insertedReply]} />
    );

    const reorderedKeys = currentRows().map((item) => item.key);
    expect(reorderedKeys.filter((key) => key === headerItem.key)).toEqual([headerItem.key]);
    expect(reorderedKeys.indexOf(headerItem.key)).toBeLessThan(updatedHeaderIndex);
    expect(mockBodyMediaViewportRowKeys).toEqual(stableRowKeys);
  });

  it('admits an opening callout image on the first expansion', async () => {
    const calloutTopic: TopicDetail = {
      ...topic,
      contentHtml:
        '<blockquote data-forum-callout="true" data-forum-callout-type="warning" data-forum-callout-fold="collapsed">' +
        '<div class="forum-callout-title">Warning</div>' +
        '<div class="forum-callout-content"><p><img src="https://img.example.com/callout.png"></p></div>' +
        '</blockquote>',
      id: 'callout-first-expansion',
      replies: [],
      replyCount: 0,
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/callout-first-expansion'
    };
    mockBodyMediaViewportRowKeys = [];
    const view = await renderTopic({ topicDetail: calloutTopic, topicReplies: [] });
    const collapsedItems = currentRows();
    const headerItem = collapsedItems.find(
      (item) =>
        item.type === 'topicContent' && item.content.type === 'content' && item.content.row.type === 'disclosureHeader'
    );
    if (!headerItem) throw new Error('callout header missing');

    await act(() => reportViewableRows(collapsedItems, headerItem));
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
    mockBodyMediaViewportRowKeys = [];
    const view = await renderTopic({ topicDetail: nestedTopic, topicReplies: [nestedReply] });
    const collapsedItems = currentRows();
    const outerHeader = replyHeader(collapsedItems, 'replyContent', 'Outer');

    await act(() => reportViewableRows(collapsedItems, outerHeader));
    await fireEvent.press(view.getByRole('button', { name: 'Outer' }));

    const outerExpandedItems = currentRows();
    const innerHeader = replyHeader(outerExpandedItems, 'replyContent', 'Inner');
    await act(() => reportViewableRows(outerExpandedItems, innerHeader));
    await fireEvent.press(view.getByRole('button', { name: 'Inner' }));

    const imageItem = replyImage(currentRows());
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
  });

  it('projects a visible opening quote into its first expanded media row and keeps visible images above it', async () => {
    const instanceKey = 'topic:opening-quote-viewport:linuxdo:quoted-topic:8';
    const quotedReply: Reply = createTestReply(
      8,
      'quoted-author',
      '<p><img src="https://img.example.com/opening-quote.png"></p>' +
        Array.from({ length: 12 }, (_, i) => `<pre><code>quoted line ${i}</code></pre>`).join(''),
      { createdAt: '2026-08-09T00:00:00.000Z' }
    );
    const quoteTopic: TopicDetail = {
      ...topic,
      contentHtml:
        '<p><img src="https://img.example.com/above-1.jpg"></p><pre><code>between the visible images</code></pre>' +
        '<p><img src="https://img.example.com/above-2.jpg"></p>' +
        '<aside class="quote" data-post="8" data-topic="quoted-topic" data-username="quoted-author">' +
        '<div class="title">quoted-author:</div><blockquote>preview</blockquote></aside>' +
        '<p><img src="https://img.example.com/below.jpg"></p>',
      id: 'opening-quote-viewport',
      replies: [],
      replyCount: 0,
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/opening-quote-viewport'
    };
    const props = {
      loadedQuotedReplies: { 'linuxdo:quoted-topic:8': quotedReply },
      selectedTopic: quoteTopic,
      topicDetail: quoteTopic,
      topicReplies: [] as Reply[]
    };
    mockBodyMediaViewportRowKeys = [];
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

    await act(() =>
      lastFlashListProps.onViewableItemsChanged({
        viewableItems: collapsedItems.slice(firstIndex, lastIndex + 1).map((item, offset) => ({
          index: firstIndex + offset,
          isViewable: true,
          item
        }))
      })
    );
    await view.rerender(<TopicFilterHarness expandedQuotes={{ [instanceKey]: true }} {...props} />);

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
    const instanceKey = 'reply:comment:222:linuxdo:342888:1';
    const quotedReply: Reply = createTestReply(
      1,
      'quoted-author',
      '<p><img src="https://img.example.com/reply-quote.png"></p>',
      { createdAt: '2026-02-17T00:00:00.000Z' }
    );
    const quotingReply: Reply = {
      author: 'reader',
      commentId: 222,
      contentHtml: '<p>after quote</p>',
      createdAt: '2026-07-31T00:00:00.000Z',
      floor: 2,
      quotedPosts: [
        {
          author: { label: 'quoted-author' },
          preview: 'quote preview',
          reference: { postNumber: 1, source: 'linuxdo', topicId: '342888' }
        }
      ]
    };
    const quoteTopic = topicWithReplies('linuxdo', 'reply-quote-viewport', [quotingReply]);
    const props = {
      loadedQuotedReplies: { 'linuxdo:342888:1': quotedReply },
      selectedTopic: quoteTopic,
      topicDetail: quoteTopic,
      topicReplies: [quotingReply]
    };
    mockBodyMediaViewportRowKeys = [];
    const view = await renderTopic({ expandedQuotes: {}, ...props });
    const collapsedItems = currentRows();
    const summaryItem = collapsedItems.find((item) => item.type === 'replyQuoteSummary');
    if (!summaryItem) throw new Error('reply quote summary missing');

    await act(() => reportViewableRows(collapsedItems, summaryItem));
    await view.rerender(<TopicFilterHarness expandedQuotes={{ [instanceKey]: true }} {...props} />);

    const imageItem = replyImage(currentRows(), 'replyQuoteContent');
    expect(mockBodyMediaViewportRowKeys).toContain(imageItem.key);
  });

  it('keeps accepted-answer media on the same visible card when reopening', async () => {
    const acceptedFloor = 42;
    const acceptedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: acceptedFloor,
      id: 'accepted-answer-viewport',
      replies: [],
      replyCount: 0,
      solved: true,
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/accepted-answer-viewport'
    };
    const acceptedReply: Reply = {
      acceptedAnswer: true,
      author: 'accepted-author',
      contentHtml: '<p><img src="https://img.example.com/accepted-answer.png"></p>',
      createdAt: '2026-08-09T00:00:00.000Z',
      floor: acceptedFloor
    };
    const referenceKey = `linuxdo:${acceptedTopic.id}:${acceptedFloor}`;
    mockBodyMediaViewportRowKeys = [];
    mockOriginalImageUpgradeStates = [];
    const view = await renderTopic({
      loadedQuotedReplies: { [referenceKey]: acceptedReply },
      topicDetail: acceptedTopic,
      topicReplies: []
    });
    await fireEvent.press(view.getByLabelText('收起已采纳答案'));
    const collapsedItems = currentRows();
    const headerItem = collapsedItems.find((item) => item.type === 'topicAcceptedAnswer');
    if (!headerItem) throw new Error('accepted-answer header missing');

    await act(() => reportViewableRows(collapsedItems, headerItem));
    await fireEvent.press(view.getByLabelText('展开已采纳答案'));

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
    await act(() => lastFlashListProps.onViewableItemsChanged({ viewableItems: [] }));
    expect(currentGate()).toBe(false);
    await act(() => reportViewableRows(currentRows(), imageItem));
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
    const extraReply = (floor: number): Reply => ({
      author: `extra-${floor}`,
      commentId: 900 + floor,
      contentHtml: `<p>ordinary ${floor}</p>`,
      createdAt: '2026-08-23T07:59:00.000Z',
      floor
    });
    const baseTopic = topicWithReplies('nodeseek', 'ordinary-media-window-mutations', [anchorReply, trailingReply]);
    const mutations = ['insert', 'prepend', 'append', 'pagination', 'reorder', 'delete'] as const;

    for (const mutation of mutations) {
      mockBodyMediaViewportRowKeys = [];
      const view = await renderTopic({ topicDetail: baseTopic, topicReplies: [anchorReply, trailingReply] });
      const initialItems = currentRows();
      const anchorItem = initialItems.find((item) => 'reply' in item && item.reply.commentId === anchorReply.commentId);
      if (!anchorItem) throw new Error(`anchor row missing for ${mutation}`);
      await act(() => reportViewableRows(initialItems, anchorItem));
      const stableRowKeys = [...mockBodyMediaViewportRowKeys];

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
        await view.rerender(
          <TopicFilterHarness
            replyHasMore={mutation === 'pagination'}
            replyHasPrevious={mutation === 'pagination'}
            topicDetail={nextTopic}
            topicReplies={nextReplies}
          />
        );
      }

      const currentKeys = new Set(currentRows().map((item) => item.key));
      const expectedKeys = mutation === 'delete' ? stableRowKeys.filter((key) => currentKeys.has(key)) : stableRowKeys;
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
      <TopicFilterHarness
        mediaSessionIdentity={mediaSessionIdentity}
        topicDetail={epochTopic}
        topicReplies={[epochReply]}
      />
    );
    mockBodyMediaViewportRowKeys = [];
    const view = await render(tree('nodeseek:epoch-1'));
    const initialItems = currentRows();
    const epochItem = initialItems.find((item) => 'reply' in item && item.reply.commentId === epochReply.commentId);
    if (!epochItem) throw new Error('epoch media row missing');
    await act(() => reportViewableRows(initialItems, epochItem));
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
      `<p>${Array.from({ length: 2000 }, (_, index) => `<img src="https://img.example.com/${index}.jpg">`).join(
        ''
      )}</p>`,
      { commentId: 863650, createdAt: '2026-08-09T00:00:00.000Z' }
    );
    const imageTopic = topicWithReplies('nodeseek', '863650', [imageReply]);
    lastFlashListItemKeys = [];
    lastFlashListItemTypes = [];

    await renderTopic({ topicDetail: imageTopic, topicReplies: [imageReply] });

    const replyStartIndex = lastFlashListItemTypes.indexOf('replyStart');
    const replyEndIndex = lastFlashListItemTypes.indexOf('replyEnd', replyStartIndex + 1);
    const directReplyRows = lastFlashListItemTypes.slice(replyStartIndex, replyEndIndex + 1);
    expect(directReplyRows).toEqual(['replyStart', ...Array.from({ length: 500 }, () => 'replyContent'), 'replyEnd']);
    const directRowKeys = lastFlashListItemKeys.slice(replyStartIndex, replyEndIndex + 1);
    expect(new Set(directRowKeys).size).toBe(directRowKeys.length);
    expect(directReplyRows).not.toContain('reply');
  });

  it('gives a poll-only reply to FlashList instead of materializing it inside ReplyItem', async () => {
    const pollReply: Reply = {
      author: 'poll-poster',
      commentId: 864000,
      contentHtml: '',
      createdAt: '2026-08-09T00:00:00.000Z',
      floor: 2,
      polls: [{ name: 'reply-choice', options: [{ id: 'yes', label: 'Yes' }] }]
    };
    const pollTopic = topicWithReplies(
      'linuxdo',
      'poll-only-reply',
      [pollReply],
      'https://linux.do/t/poll-only-reply/864000'
    );
    lastFlashListItemTypes = [];

    await renderTopic({ topicDetail: pollTopic, topicReplies: [pollReply] });

    const replyStartIndex = lastFlashListItemTypes.indexOf('replyStart');
    const replyEndIndex = lastFlashListItemTypes.indexOf('replyEnd', replyStartIndex + 1);
    expect(lastFlashListItemTypes.slice(replyStartIndex, replyEndIndex + 1)).toEqual([
      'replyStart',
      'replyContent',
      'replyEnd'
    ]);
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
      author: 'details-author',
      commentId: 902,
      contentHtml: oversizedDetails('Reply'),
      createdAt: '2026-08-09T00:00:00.000Z',
      floor: 2,
      signatureHtml: oversizedDetails('Signature')
    };
    const detailsTopic: TopicDetail = {
      ...topic,
      contentHtml: oversizedDetails('Main'),
      id: 'split-details',
      replies: [detailsReply],
      replyCount: 1,
      source: 'linuxdo',
      url: 'https://linux.do/t/split-details'
    };
    const view = await renderTopic({ topicDetail: detailsTopic, topicReplies: [detailsReply] });

    expect(view.getAllByText('Main header')).toHaveLength(1);
    expect(view.getAllByText('Reply header')).toHaveLength(1);
    expect(view.getAllByText('Signature header')).toHaveLength(1);
    expectNoTexts(view, '详情', 'Main body 1', 'Main body 2', 'Main body 3');

    await fireEvent.press(view.getByText('Main header'));

    expect(view.getByText(/Main body 1/)).toBeTruthy();
    expect(view.getByText(/Main body 2/)).toBeTruthy();
    expect(view.getByText(/Main body 3/)).toBeTruthy();
    expect(view.queryByText(/Reply body 1/)).toBeNull();
    expect(view.queryByText(/Signature body 1/)).toBeNull();

    await fireEvent.press(view.getByText('Reply header'));

    expect(view.getByText(/Reply body 1/)).toBeTruthy();
    expect(view.getByText(/Reply body 2/)).toBeTruthy();
    expect(view.getByText(/Reply body 3/)).toBeTruthy();
    expect(view.queryByText(/Signature body 1/)).toBeNull();
  });

  it('carries one sanitized code owner through the real FlashList reply path', async () => {
    const codeLines = Array.from(
      { length: 52 },
      (_, index) =>
        `${String(index + 1).padStart(2, '0')}.${' '.repeat(50)}code-line-${String(index + 1).padStart(2, '0')}\n`
    ).join('');
    const codeReply: Reply = {
      author: 'code-author',
      commentId: 909,
      contentHtml: sanitizeLinuxDoContentHtml(`<pre><code class="lang-auto">${codeLines}</code></pre>`, []),
      createdAt: '2026-08-09T00:00:00.000Z',
      floor: 9,
      replyTarget: { author: { name: 'target-author' }, floor: 5 }
    };
    const codeTopic = topicWithReplies('linuxdo', '2556285', [codeReply]);
    const view = await renderTopic({ topicDetail: codeTopic, topicReplies: [codeReply] });

    const replyItem = currentRows().find((item) => item.type === 'reply' && item.reply.floor === 9);
    expect(replyItem).toBeDefined();
    expect(lastFlashListProps.getItemType(replyItem)).toBe('reply:codeBlock');
    const target = view.getByText(/target-author/);
    const code = view.getByTestId('topic-code-frame');
    expect(within(code).getByText(/code-line-01[\s\S]*code-line-52/)).toBeVisible();
    const rows = view.root?.queryAll((node) => node === target || node === code);
    expect(rows?.map((node) => (node === target ? 'target' : 'code'))).toEqual(['target', 'code']);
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
      await view.rerender(<TopicFilterHarness />);
      expect(events('scroll-window')).toHaveLength(1);
      const extendedReplies = [...sourceReplies, { ...sourceReplies[0], floor: 4, contentHtml: '<p>next reply</p>' }];
      await view.rerender(<TopicFilterHarness topicReplies={extendedReplies} />);
      expect(events('scroll-window')).toHaveLength(2);
      expect(events('scroll-window').at(-1)).toEqual(expect.objectContaining({ itemCount: 4, lastFloor: 4 }));

      await view.rerender(
        <TopicFilterHarness topicReplies={extendedReplies} location={{ kind: 'opening' }} targetReplyRequestId={1} />
      );
      await view.rerender(
        <TopicFilterHarness
          topicReplies={extendedReplies}
          location={{ kind: 'reply', target: { floor: 2 } }}
          targetReplyRequestId={2}
        />
      );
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
      ...topic,
      source: 'nodeseek',
      id: '863650',
      url: 'https://www.nodeseek.com/post-863650-1',
      contentHtml: `<p>${Array.from(
        { length: 2000 },
        (_, index) => `<img src="https://secret.example/${index}.jpg?token=private">`
      ).join('')}</p>`,
      replies: [],
      replyCount: 0
    };

    try {
      const view = await renderTopic({ topicDetail: imageTopic, topicReplies: [] });
      await view.unmount();

      const aggregateEvents = recordedEvents.filter((event) => event.operation === 'topic-body-media');
      expect(aggregateEvents).toEqual([
        expect.objectContaining({ phase: 'intent', source: 'nodeseek' }),
        expect.objectContaining({
          phase: 'finish',
          outcome: 'success',
          plannedRowCount: 500,
          networkMediaCount: 2000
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
      await view.rerender(
        <TopicFilterHarness selectedTopic={layoutTopic} topicDetail={{ ...layoutTopic }} topicReplies={sourceReplies} />
      );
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

      const videoRows = (lastFlashListProps.data as { key: string; type: string }[]).filter(
        (listItem) => listItem.type === 'topicContent'
      );
      expect(videoRows).toHaveLength(5);
      await act(async () => {
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: videoRows.map((listItem, index) => ({ index, isViewable: true, item: listItem }))
        });
      });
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

  it('keeps an opening quote header mounted while its preview selection follows expansion', async () => {
    const avatar = 'https://img.example.com/stable-opening-quote-author.png';
    const replyAvatar = 'https://img.example.com/unselected-comment-author.png';
    const quoteInstanceKey = 'topic:stable-quote-owner:linuxdo:42:1';
    const quotedReply: Reply = {
      author: 'alice',
      authorAvatar: avatar,
      contentHtml: '<p>complete quoted body</p>',
      createdAt: '2026-08-09T00:00:00.000Z',
      floor: 1
    };
    const comment: Reply = {
      author: 'bob',
      authorAvatar: replyAvatar,
      contentHtml: '<pre><code>unselected comment</code></pre>',
      createdAt: '2026-08-09T00:01:00.000Z',
      floor: 2
    };
    const quoteTopic: TopicDetail = {
      ...topic,
      source: 'linuxdo',
      id: 'stable-quote-owner',
      url: 'https://linux.do/t/topic/stable-quote-owner',
      contentHtml:
        '<aside class="quote" data-post="1" data-topic="42" data-username="alice">' +
        `<div class="title"><img src="${avatar}" width="24" height="24">` +
        '<a href="https://linux.do/t/42">Quoted topic</a></div>' +
        '<blockquote>quoted preview</blockquote></aside>',
      replies: [comment],
      replyCount: 1
    };
    const props = {
      loadedQuotedReplies: { 'linuxdo:42:1': quotedReply },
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

    await view.rerender(<TopicFilterHarness expandedQuotes={{ [quoteInstanceKey]: true }} {...props} />);
    expect(lastFlashListItemKeys[lastFlashListItemTypes.indexOf('topicQuoteSummary')]).toBe(summaryKey);
    expect(quoteAvatar().props.accessibilityState.selected).toBe(false);
    expect(commentAvatar()?.props.accessibilityState.selected).toBe(false);
    expect(view.queryByText('quoted preview')).toBeNull();
    expect(lastFlashListItemTypes).toContain('topicQuoteContent');
    expect(authorLifecycle()).toEqual([['mount', avatar]]);

    await view.rerender(<TopicFilterHarness {...props} />);
    expect(quoteAvatar().props.accessibilityState.selected).toBe(true);
    expect(commentAvatar()?.props.accessibilityState.selected).toBe(false);
    expect(view.getByText('quoted preview')).toBeTruthy();
    expect(lastFlashListItemTypes).not.toContain('topicQuoteContent');
    expect(authorLifecycle()).toEqual([['mount', avatar]]);
  });

  it('inserts expanded opening-post quote content as direct FlashList rows', async () => {
    const quoteInstanceKey = 'topic:opening-quote-owner:linuxdo:quoted-topic:8';
    const quotedReply: Reply = createTestReply(
      8,
      'quoted-author',
      `<p>${Array.from({ length: 2000 }, (_, index) => `<img src="https://img.example.com/quote-${index}.jpg">`).join(
        ''
      )}</p>`,
      { createdAt: '2026-08-09T00:00:00.000Z' }
    );
    const quoteTopic: TopicDetail = {
      ...topic,
      source: 'linuxdo',
      id: 'opening-quote-owner',
      url: 'https://linux.do/t/topic/opening-quote-owner',
      contentHtml:
        '<p>before</p><aside class="quote" data-post="8" data-topic="quoted-topic" data-username="quoted-author"><div class="title">quoted-author:</div><blockquote>preview</blockquote></aside><p>after</p>',
      replies: [],
      replyCount: 0
    };
    lastFlashListItemTypes = [];

    const quoteProps = {
      loadedQuotedReplies: { 'linuxdo:quoted-topic:8': quotedReply },
      selectedTopic: quoteTopic,
      topicDetail: quoteTopic,
      topicReplies: [] as Reply[]
    };
    const view = await renderTopic({ expandedQuotes: { [quoteInstanceKey]: true }, ...quoteProps });

    const summaryIndex = lastFlashListItemTypes.indexOf('topicQuoteSummary');
    expect(summaryIndex).toBeGreaterThan(0);
    expect(lastFlashListItemTypes.filter((type) => type === 'topicQuoteContent')).toHaveLength(500);
    expect(lastFlashListItemTypes.slice(summaryIndex + 1, summaryIndex + 501)).toEqual(
      Array.from({ length: 500 }, () => 'topicQuoteContent')
    );
    expect(lastFlashListItemTypes[summaryIndex + 501]).toBe('topicContent');
    expect(lastFlashListItemTypes.indexOf('replyControls')).toBe(summaryIndex + 502);
    expect(view.queryByText('preview')).toBeNull();

    await view.rerender(<TopicFilterHarness expandedQuotes={{}} {...quoteProps} />);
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
    const prefetch = jest.fn();
    const view = await renderTopic({ topicDetail: discussion, topicReplies: rows, onToggleTopicBodyQuote: prefetch });
    const items = currentRows();
    const headers = items.filter((item) => item.type === 'replyQuoteSummary');
    expect(headers).toHaveLength(2);
    expect(prefetch).not.toHaveBeenCalled();
    for (let pass = 0; pass < 2; pass++) {
      await act(() =>
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: headers.map((item) => ({ item, index: items.indexOf(item), isViewable: true }))
        })
      );
    }
    expect(prefetch).toHaveBeenCalledTimes(1);
    expect(prefetch).toHaveBeenCalledWith(expect.objectContaining({ prefetch: 'author', reference }));
    expect(lastFlashListItemTypes).not.toContain('replyQuoteContent');
    const nextSessionPrefetch = jest.fn();
    await view.rerender(
      <TopicFilterHarness
        topicDetail={discussion}
        topicReplies={rows}
        mediaSessionIdentity="linuxdo:next"
        onToggleTopicBodyQuote={nextSessionPrefetch}
      />
    );
    expect(nextSessionPrefetch).toHaveBeenCalledTimes(1);
    expect(nextSessionPrefetch).toHaveBeenCalledWith(expect.objectContaining({ prefetch: 'author', reference }));
    const catalog = jest.fn<(descriptors: readonly ForumImagePreviewDescriptor[]) => void>();
    const key = 'linuxdo:2686247:1';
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
    await view.rerender(<TopicFilterHarness {...prepared} authorOnlyQuotedReferences={new Set([key])} />);
    expect(
      currentRows().some(
        (item) => item.type === 'replyQuoteSummary' && item.quotedReply?.author === '原作者昵称' && !item.expanded
      )
    ).toBe(true);
    expect(catalog.mock.lastCall?.[0].map((image) => image.source)).not.toContain(remoteImage);
    await view.rerender(<TopicFilterHarness {...prepared} />);
    expect(catalog.mock.lastCall?.[0].map((image) => image.source)).toContain(remoteImage);
  });

  it('expands a same-topic opening quote from the current reply instead of stale quote cache', async () => {
    const topicId = 'same-topic-quote-owner';
    const currentReply: Reply = {
      author: '当前昵称',
      authorId: 'current-author',
      contentHtml: '<p>current same-topic body</p>',
      createdAt: '2026-08-15T00:00:00.000Z',
      floor: 2
    };
    const cachedReply: Reply = {
      ...currentReply,
      author: 'cached-author',
      contentHtml: '<p>stale cached body</p>'
    };
    const quoteTopic: TopicDetail = {
      ...topic,
      source: 'linuxdo',
      id: topicId,
      url: `https://linux.do/t/topic/${topicId}`,
      contentHtml: `<aside class="quote" data-post="2" data-topic="${topicId}" data-username="current-author"><div class="title">current-author:</div><blockquote>preview</blockquote></aside>`,
      replies: [currentReply],
      replyCount: 1
    };
    const view = await renderTopic({
      expandedQuotes: { [`topic:${topicId}:linuxdo:${topicId}:2`]: true },
      loadedQuotedReplies: { [`linuxdo:${topicId}:2`]: cachedReply },
      topicDetail: quoteTopic,
      topicReplies: [currentReply]
    });
    const rendered = JSON.stringify(view.toJSON(), ['children', 'props', 'testID']);

    expect(rendered).toContain('current same-topic body');
    expect(rendered).not.toContain('stale cached body');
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
    const acceptedReply: Reply = {
      author: 'accepted-author',
      contentHtml,
      createdAt: '2026-10-16T00:00:00.000Z',
      floor: 4
    };
    const view = await renderTopic({
      loadedQuotedReplies: { [`linuxdo:${acceptedTopic.id}:4`]: acceptedReply },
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
    await fireEvent.press(view.getByLabelText('查看完整解决方案，第 4 楼'));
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
    await fireEvent.press(view.getByLabelText('收起已采纳答案'));
    expect(view.getByTestId('topic-accepted-answer')).toHaveStyle({
      borderRadius: readerRadii.content,
      borderBottomWidth: StyleSheet.hairlineWidth
    });
    expect(view.queryByText(/accepted preview/)).toBeNull();
    await fireEvent.press(view.getByLabelText('展开已采纳答案'));
    checkCard();
  });

  it('keeps a giant accepted answer in one card while revealing its full content explicitly', async () => {
    const acceptedFloor = 42;
    const acceptedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: acceptedFloor,
      id: 'accepted-image-owner',
      replies: [],
      solved: true,
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/accepted-image-owner'
    };
    const acceptedReply: Reply = {
      author: 'accepted-author',
      acceptedAnswer: true,
      contentHtml: `<p>${Array.from(
        { length: 2000 },
        (_, index) => `<img src="https://img.example.com/accepted-${index}.jpg">`
      ).join('')}</p>`,
      createdAt: '2026-08-09T00:00:00.000Z',
      floor: acceptedFloor
    };
    const referenceKey = `linuxdo:${acceptedTopic.id}:${acceptedFloor}`;
    lastFlashListItemTypes = [];
    const view = await renderTopic({
      loadedQuotedReplies: { [referenceKey]: acceptedReply },
      topicDetail: acceptedTopic,
      topicReplies: []
    });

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
    const reference = { source: 'linuxdo' as const, topicId: '342888', postNumber: 1 };
    const instanceKey = 'reply:comment:222:linuxdo:342888:1';
    const quotedReply: Reply = {
      author: 'quoted author',
      contentHtml: Array.from({ length: 6 }, (_, index) => `<p>quote ${index} ${'safe text '.repeat(260)}</p>`).join(
        ''
      ),
      createdAt: '2026-02-17T00:00:00.000Z',
      floor: 1
    };
    const quotingReply: Reply = {
      author: 'reader',
      commentId: 222,
      contentHtml: '<p>reply body after quote</p>',
      createdAt: '2026-07-31T00:00:00.000Z',
      floor: 2,
      quotedPosts: [
        {
          reference,
          author: { label: 'quoted author' },
          preview: 'quote preview'
        }
      ]
    };
    const linuxTopic = topicWithReplies('linuxdo', '2685882', [quotingReply]);
    const props = {
      expandedQuotes: { [instanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:342888:1': quotedReply },
      selectedTopic: linuxTopic,
      topicDetail: linuxTopic,
      topicReplies: [quotingReply]
    };
    lastFlashListItemKeys = [];
    lastFlashListItemTypes = [];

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
      await view.rerender(<TopicFilterHarness {...props} topicFavorite />);
      expect(quoteContentKeys()).toEqual(fullKeys);

      await view.rerender(<TopicFilterHarness {...props} expandedQuotes={{}} />);
      expect(quoteContentKeys()).toHaveLength(0);
      await view.rerender(<TopicFilterHarness {...props} />);
      expect(quoteContentKeys()).toEqual(fullKeys);

      const changedReply = { ...quotedReply, contentHtml: `${quotedReply.contentHtml}<p>changed content</p>` };
      await view.rerender(<TopicFilterHarness {...props} loadedQuotedReplies={{ 'linuxdo:342888:1': changedReply }} />);
      expect(quoteContentKeys()).toHaveLength(2);
      const framesBeforeLayout = pendingFrames.length;
      await fireEvent(view.getAllByTestId(/^reply-quote-materialization-/)[0], 'layout', layoutEvent(720, 300));
      const obsoleteFrames = pendingFrames.splice(framesBeforeLayout);
      expect(obsoleteFrames).toHaveLength(1);
      const replacementReply = { ...quotedReply, contentHtml: `${quotedReply.contentHtml}<p>current replacement</p>` };
      await view.rerender(
        <TopicFilterHarness {...props} loadedQuotedReplies={{ 'linuxdo:342888:1': replacementReply }} />
      );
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
    mockCompileForumContent.mockClear();
    const view = await renderTopic({ prepareContent: false, topicDetail: openingTopic, topicReplies: [] });
    expect(mockCompileForumContent).not.toHaveBeenCalled();

    const likedTopic = { ...openingTopic, liked: true };
    await view.rerender(<TopicFilterHarness prepareContent={false} topicDetail={likedTopic} topicReplies={[]} />);
    expect(mockCompileForumContent).not.toHaveBeenCalled();

    const changedBodyTopic = prepareTopicContent({ ...likedTopic, contentHtml: '<p>changed opening body</p>' });
    mockCompileForumContent.mockClear();
    await view.rerender(<TopicFilterHarness prepareContent={false} topicDetail={changedBodyTopic} topicReplies={[]} />);
    expect(mockCompileForumContent).not.toHaveBeenCalled();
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

    await act(() => reportViewableRows(currentRows(), imageItem));
    expect(view.getByTestId('topic-html-block-ready')).toBeTruthy();

    await act(() => lastFlashListProps.onViewableItemsChanged({ viewableItems: [] }));
    expect(view.getByTestId('topic-html-block-deferred')).toBeTruthy();
  });

  it('gates reply body, signature, and quoted content with their shared viewport row', async () => {
    const quotedReply: Reply = createTestReply(
      1,
      'quoted-author',
      '<p>quoted image <img src="https://img.example.com/quoted.png"></p>',
      { createdAt: '2026-02-17T00:00:00.000Z' }
    );
    const reply: Reply = {
      author: 'reader',
      commentId: 222,
      contentHtml: '<p>reply image <img src="https://img.example.com/reply.png"></p>',
      createdAt: '2026-07-31T00:00:00.000Z',
      floor: 2,
      quotedPosts: [
        {
          author: { label: 'quoted-author' },
          preview: 'quote preview',
          reference: { postNumber: 1, source: 'linuxdo', topicId: '342888' }
        }
      ],
      signatureHtml: '<p>signature image <img src="https://img.example.com/signature.png"></p>'
    };
    const replyTopic = topicWithReplies('linuxdo', 'reply-original-viewport', [reply]);
    mockOriginalImageUpgradeStates = [];
    const view = await renderTopic({
      expandedQuotes: { 'reply:comment:222:linuxdo:342888:1': true },
      loadedQuotedReplies: { 'linuxdo:342888:1': quotedReply },
      topicDetail: replyTopic,
      topicReplies: [reply]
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

    await act(() =>
      lastFlashListProps.onViewableItemsChanged({
        viewableItems: mediaRows.map((item) => ({
          index: currentRows().indexOf(item),
          isViewable: true,
          item
        }))
      })
    );
    expect(urls.map(latestGate)).toEqual([true, true, true]);

    await act(() => lastFlashListProps.onViewableItemsChanged({ viewableItems: [] }));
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
    mockScrollToIndex.mockClear();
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

    await fireEvent.press(view.getByLabelText('收起已采纳答案'));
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
    const acceptedFloor = 42;
    const solvedTopic: TopicDetail = {
      ...topic,
      acceptedAnswerFloor: acceptedFloor,
      id: `${source}-paged-solved-topic`,
      replies: [sourceReplies[0]],
      solved: true,
      source,
      url: 'https://linux.do/t/topic/208'
    };
    const referenceKey = `${source}:${solvedTopic.id}:${acceptedFloor}`;
    const instanceKey = `accepted-answer:${solvedTopic.id}:${referenceKey}`;
    const onToggleTopicBodyQuote = jest.fn<(options: ToggleTopicBodyQuoteOptions) => void>();
    const view = await renderTopic({
      onToggleTopicBodyQuote,
      topicDetail: solvedTopic,
      topicReplies: [sourceReplies[0]]
    });

    expect(view.getByTestId('topic-accepted-answer')).toBeTruthy();
    await waitFor(() =>
      expect(onToggleTopicBodyQuote).toHaveBeenCalledWith({
        instanceKey,
        prefetch: 'accepted-answer',
        reference: {
          source,
          topicId: solvedTopic.id,
          postNumber: acceptedFloor
        }
      })
    );

    const loadedAnswer: Reply = {
      ...sourceReplies[1],
      acceptedAnswer: true,
      contentHtml: `<p>后分页采纳答案正文</p>${discoursePollPlaceholder('accepted-answer-poll')}`,
      floor: acceptedFloor,
      polls: [{ ...topicPoll, name: 'accepted-answer-poll' }],
      quotedPosts: [
        {
          reference: { source, topicId: solvedTopic.id, postNumber: 7 },
          author: { label: 'quoted-user', username: 'quoted-user' },
          preview: '采纳答案引用摘要'
        }
      ]
    };
    await view.rerender(
      <TopicFilterHarness
        loadedQuotedReplies={{ [referenceKey]: loadedAnswer }}
        onToggleTopicBodyQuote={onToggleTopicBodyQuote}
        topicDetail={solvedTopic}
        topicReplies={[sourceReplies[0]]}
      />
    );

    expect(view.getByText(/后分页采纳答案正文/)).toBeTruthy();
    expectTexts(view, '采纳答案引用摘要', '只读投票');
    expect(view.getByTestId('topic-poll-undefined')).toBeTruthy();
    expect(view.getByText(`查看完整答案 · #${acceptedFloor}`)).toBeTruthy();
    await fireEvent.press(view.getByLabelText(`查看完整解决方案，第 ${acceptedFloor} 楼`));
    expect(view.queryByText(`查看完整答案 · #${acceptedFloor}`)).toBeNull();
    expect(view.getByText(/后分页采纳答案正文/)).toBeTruthy();
  });

  it('offers a comment refresh only when the loaded topic is readable', async () => {
    const props = { selectedTopic: topic, topicReplies: [] };
    const view = await renderTopic({ ...props, topicDetail: null });
    await fireEvent.press(view.getByLabelText('更多操作'));
    expect(view.queryByLabelText('刷新评论')).toBeNull();
    expect(view.getByLabelText('刷新全文')).toBeTruthy();

    await view.rerender(<TopicFilterHarness {...props} topicDetail={topic} />);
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
    await fireEvent.press(view.getByLabelText('更多操作'));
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
    mockScrollToIndex.mockClear();
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const view = await renderTopic({ onLocateReply, topicDetail: solvedTopic, topicReplies });

    await fireEvent.press(view.getByLabelText('回复排序，当前正序'));
    await fireEvent.press(view.getByText('倒序'));
    mockScrollToIndex.mockClear();
    await fireEvent.press(view.getByLabelText('只看楼主'));
    await fireEvent.changeText(view.getByLabelText('评论内查找'), '不会命中答案');
    expect(view.getByTestId('active-filter').props.children).toBe('author');
    expect(view.getByLabelText('查看完整解决方案，第 2 楼')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('查看完整解决方案，第 2 楼'));

    await waitFor(() => expect(view.getByTestId('active-filter').props.children).toBe('all'));
    await waitFor(() => expect(view.getByLabelText('评论内查找').props.value).toBe(''));
    expect(view.getByTestId('active-order').props.children).toBe('newest');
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
    expect(view.getByTestId('active-order').props.children).toBe('newest');
    expect(mockScrollToIndex).not.toHaveBeenCalled();

    await fireEvent.changeText(view.getByLabelText('评论内查找'), 'needle');
    await waitFor(() => expect(view.getByTestId('reply-floor-2')).toBeTruthy());
    expect(mockScrollToIndex).not.toHaveBeenCalled();
  });

  it('copies the original emoji shortcode from a failed topic entry cover', async () => {
    const title = '暂时打不开 :bili_057:';
    appQueryClient.setQueryData(forumQueryKeys.emojiUrls('linuxdo'), {
      bili_057: 'https://cdn3.ldstatic.com/bili.png'
    });
    const screen = await renderTopic({
      topicDetail: { ...topicWithReplies('linuxdo', '3371881', []), title },
      readingEntry: { ...pendingReadingEntry(undefined), ready: false, windowReady: false },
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

  it('keeps the title selection stable when repeated copies of one emoji fail to load', async () => {
    const urls = {
      key: 'https://linux.do/images/emoji/twemoji/key.png?v=16',
      bili_057: 'https://cdn3.ldstatic.com/bili.png'
    };
    const title = '重复:key::key::bili_057:';
    const opening = [] as const;
    const { result } = await renderHook(() => useOpeningTitle(title, urls, 'session', true, opening));
    const fail = result.current.props.onImageError;
    await act(async () => fail(urls.key));
    const selection = result.current.selection;
    expect(selection[0].selectionToken).toContain('重复:key::key:');
    await act(async () => fail(urls.key));
    expect(result.current.selection).toBe(selection);
  });

  it('renders the custom emoji in the linux.do opening title when the catalog arrives', async () => {
    const title = '招行万事达撬开龟壳了，纪念一下 :bili_057:';
    const catalog = Promise.withResolvers<DiscourseEmojiUrlMap>();
    appQueryClient.removeQueries({ queryKey: forumQueryKeys.emojiUrls('linuxdo'), exact: true });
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
    const queryKey = forumQueryKeys.emojiUrls('linuxdo');
    appQueryClient.removeQueries({ queryKey, exact: true });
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
      expect(view.getByTestId('reaction-heart').props.children).not.toContain('https://linux.do/heart.png');
      await act(async () => recovered.resolve({ heart: 'https://linux.do/heart.png' }));
      await waitFor(() =>
        expect(view.getByTestId('reaction-heart').props.children).toContain('https://linux.do/heart.png')
      );
    } finally {
      await view.unmount();
      appQueryClient.removeQueries({ queryKey, exact: true });
    }
  });

  it('keeps cached Topic reaction icons while backgrounded and on return without another request', async () => {
    const linuxDoTopic = linuxDoTopicWithHeart();
    const getDiscourseEmojiUrls = jest.fn(async () => ({ heart: 'https://linux.do/network-heart.png' }));
    const queryKey = forumQueryKeys.emojiUrls('linuxdo');
    appQueryClient.setQueryData(queryKey, {
      heart: 'https://linux.do/cached-heart.png'
    });
    try {
      const tree = (active: boolean) => (
        <TopicFilterHarness active={active} getDiscourseEmojiUrls={getDiscourseEmojiUrls} topicDetail={linuxDoTopic} />
      );
      const view = await render(tree(true));

      expect(view.getByTestId('reaction-heart').props.children).toContain('https://linux.do/cached-heart.png');
      await view.rerender(tree(false));
      expect(view.getByTestId('reaction-heart').props.children).toContain('https://linux.do/cached-heart.png');
      await view.rerender(tree(true));
      expect(view.getByTestId('reaction-heart').props.children).toContain('https://linux.do/cached-heart.png');
      expect(getDiscourseEmojiUrls).not.toHaveBeenCalled();
    } finally {
      appQueryClient.removeQueries({ queryKey, exact: true });
    }
  });

  it('keeps a loaded linux.do emoji catalog for the App process', async () => {
    const linuxDoTopic = linuxDoTopicWithHeart();
    const getDiscourseEmojiUrls = jest.fn(async () => ({ heart: 'https://linux.do/session-heart.png' }));
    const defaultOptions = appQueryClient.getDefaultOptions();
    appQueryClient.setDefaultOptions({
      ...defaultOptions,
      queries: { ...defaultOptions.queries, gcTime: 1 }
    });
    appQueryClient.removeQueries({ queryKey: forumQueryKeys.emojiUrls('linuxdo'), exact: true });
    try {
      const first = await renderTopic({ getDiscourseEmojiUrls, topicDetail: linuxDoTopic });
      await waitFor(() =>
        expect(first.getByTestId('reaction-heart').props.children).toContain('https://linux.do/session-heart.png')
      );
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      jest.useFakeTimers();
      try {
        await first.unmount();
        await act(() => jest.advanceTimersByTime(2));
      } finally {
        jest.useRealTimers();
      }

      const second = await renderTopic({ getDiscourseEmojiUrls, topicDetail: linuxDoTopic });
      expect(second.getByTestId('reaction-heart').props.children).toContain('https://linux.do/session-heart.png');
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      await second.unmount();
    } finally {
      appQueryClient.setDefaultOptions(defaultOptions);
      appQueryClient.removeQueries({ queryKey: forumQueryKeys.emojiUrls('linuxdo'), exact: true });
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
    const queryKey = forumQueryKeys.emojiUrls('linuxdo');
    appQueryClient.removeQueries({ queryKey, exact: true });
    const tree = (active = true) => (
      <TopicFilterHarness active={active} getDiscourseEmojiUrls={getDiscourseEmojiUrls} topicDetail={linuxDoTopic} />
    );
    const view = await render(tree());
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
      await view.rerender(tree(false));
      expect(previousSignal?.aborted).toBe(true);
      await act(async () => previous.resolve({ heart: 'https://linux.do/obsolete-heart.png' }));
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(8);
      expect(appQueryClient.getQueryData(queryKey)).toBeUndefined();
      await view.rerender(tree());
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(view.getByTestId('reaction-heart').props.children).toContain('https://linux.do/recovered-heart.png');
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(9);
    } finally {
      first.resolve({});
      previous.resolve({});
      await view.unmount();
      jest.useRealTimers();
      appQueryClient.removeQueries({ queryKey, exact: true });
    }
  });

  it('does not revive a canceled emoji catalog read', async () => {
    const linuxDoTopic: TopicDetail = { ...topic, source: 'linuxdo' };
    const getDiscourseEmojiUrls = jest.fn(async () => {
      throw new RequestCanceledError();
    });
    const queryKey = forumQueryKeys.emojiUrls('linuxdo');
    appQueryClient.removeQueries({ queryKey, exact: true });
    const view = await renderTopic({ getDiscourseEmojiUrls, topicDetail: linuxDoTopic });
    await waitFor(() => expect(appQueryClient.getQueryState(queryKey)?.status).toBe('error'));
    jest.useFakeTimers();
    try {
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      expect(appQueryClient.getQueryData(queryKey)).toBeUndefined();
    } finally {
      await view.unmount();
      jest.useRealTimers();
      appQueryClient.removeQueries({ queryKey, exact: true });
    }
  });

  it('restarts an unfinished emoji catalog after leaving and reentering the topic', async () => {
    const linuxDoTopic = linuxDoTopicWithHeart();
    let attempts = 0;
    const getDiscourseEmojiUrls = jest.fn(
      async (_options: { signal?: AbortSignal; source: DiscourseSource }): Promise<DiscourseEmojiUrlMap> => {
        attempts += 1;
        if (attempts === 1) throw new Error('offline');
        return { heart: 'https://linux.do/recovered-heart.png' };
      }
    );
    const queryKey = forumQueryKeys.emojiUrls('linuxdo');
    appQueryClient.removeQueries({ queryKey, exact: true });
    try {
      const first = await renderTopic({ getDiscourseEmojiUrls, topicDetail: linuxDoTopic });
      await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1));
      await first.unmount();

      const second = await renderTopic({ getDiscourseEmojiUrls, topicDetail: linuxDoTopic });
      await waitFor(() =>
        expect(second.getByTestId('reaction-heart').props.children).toContain('https://linux.do/recovered-heart.png')
      );
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
      await second.unmount();
    } finally {
      appQueryClient.removeQueries({ queryKey, exact: true });
    }
  });

  it('renders a NodeSeek poll at its marker between body blocks', async () => {
    const nodeSeekTopic: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      id: 'nodeseek-poll-topic',
      url: 'https://www.nodeseek.com/post-2-1',
      contentHtml:
        '<p>投票前正文<br><forum-nodeseek-poll id="source-poll"></forum-nodeseek-poll><br>投票后正文 <img class="sticker" src="/sticker.png"></p>',
      polls: [topicPoll]
    };
    const view = await renderTopic({ canUseNodeSeekActions: true, topicDetail: nodeSeekTopic });

    const blocks = view.getAllByTestId(/^(topic-html-block-deferred|topic-poll-nodeseek)$/);
    expect(blocks.map((block) => block.props.testID)).toEqual([
      'topic-html-block-deferred',
      'topic-poll-nodeseek',
      'topic-html-block-deferred'
    ]);
    expect(within(blocks[0]).getByText(/投票前正文/)).toBeTruthy();
    expect(within(blocks[2]).getByText(/投票后正文/)).toBeTruthy();
  });

  it('shows the V2EX topic vote count without exposing a vote action', async () => {
    const v2exTopic: TopicDetail = { ...topic, contentHtml: '<p>正文</p>', upvoteCount: 336 };
    const view = await renderTopic({ topicDetail: v2exTopic });

    expect(view.getByTestId('readonly-stat-UP 票').props.children).toBe('UP 票 336');
    expect(view.queryByTestId('topic-poll-v2ex')).toBeNull();
  });

  it.each([0, 6])('keeps a title-only V2EX topic with %s votes compact above its replies', async (upvoteCount) => {
    const titleOnly: TopicDetail = { ...topic, contentHtml: '', upvoteCount };
    const view = await renderTopic({ selectedTopic: titleOnly, topicDetail: null });
    const heading = () => view.getByRole('header', { name: topic.title });
    const titleStyle = StyleSheet.flatten(heading().props.style);
    const lineWrapping = heading().props.textBreakStrategy;
    const authorStyle = StyleSheet.flatten(view.getByTestId('topic-author').props.style);
    await view.rerender(<TopicFilterHarness topicDetail={titleOnly} />);

    expect(StyleSheet.flatten(heading().props.style)).toEqual(titleStyle);
    expect(heading().props.textBreakStrategy).toBe(lineWrapping);
    expect(StyleSheet.flatten(view.getByTestId('topic-author').props.style)).toEqual(authorStyle);
    expect(view.getAllByText('V2EX')).toHaveLength(1);
    expect(view.getByTestId('topic-author')).toBeVisible();
    expect(view.getByLabelText('评论内查找')).toBeTruthy();
    expect(view.queryByTestId('readonly-stat-UP 票')).toBeNull();
    expect(lastFlashListItemTypes).not.toContain('topicPostlude');
    if (upvoteCount) expect(view.getByText(/ · 6 UP 票/)).toBeTruthy();
    else expect(view.queryByText(/UP 票/)).toBeNull();
  });

  it('keeps the list renderer stable when the screen menu opens and updates when action eligibility changes', async () => {
    const detail: TopicDetail = { ...topic, source: 'nodeseek', url: 'https://www.nodeseek.com/post-2-1' };
    const allowed = jest.fn<TopicActionDecisionFor>(() => ({ allowed: true, reason: 'allowed' }));
    const tree = (decisionFor: TopicActionDecisionFor) => (
      <TopicFilterHarness topicDetail={detail} decisionForOverride={decisionFor} />
    );
    const view = await render(tree(allowed));
    expect(view.getByText('收藏')).toBeTruthy();
    const { data, renderItem } = lastFlashListProps;
    allowed.mockClear();
    await fireEvent.press(view.getByLabelText('更多操作'));
    expect(view.getByLabelText('刷新全文')).toBeTruthy();
    expect(lastFlashListProps.data).toBe(data);
    expect(
      allowed.mock.calls.filter(([request]) => request.action === 'like' || request.action === 'bookmark')
    ).toEqual([]);
    expect(lastFlashListProps.renderItem).toBe(renderItem);
    await fireEvent.press(view.getByLabelText('关闭更多操作'));
    await view.rerender(tree(() => ({ allowed: false, reason: 'login-required' })));
    expect(view.queryByText('收藏')).toBeNull();
  });

  it('uses the concise favorite label for source-site bookmark actions', async () => {
    const nodeSeekTopic: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      id: 'nodeseek-actions',
      url: 'https://www.nodeseek.com/post-2-1'
    };
    const view = await renderTopic({ canUseNodeSeekActions: true, topicDetail: nodeSeekTopic });

    expect(view.getByText('收藏')).toBeTruthy();

    const linuxDoTopic: TopicDetail = {
      ...topic,
      source: 'linuxdo',
      id: 'linuxdo-actions',
      url: 'https://linux.do/t/topic-1'
    };
    await view.rerender(<TopicFilterHarness canUseLinuxDoActions topicDetail={linuxDoTopic} />);
    expect(view.getByText('收藏')).toBeTruthy();
  });

  it('keeps V2EX read-only and exposes reply composition only for an authorized writable source', async () => {
    const onReplyComposerOpenChange = jest.fn<(open: boolean) => void>();
    const view = await renderTopic({ canUseNodeSeekActions: true, onReplyComposerOpenChange });

    expect(view.queryByLabelText('写回复')).toBeNull();

    const nodeSeekTopic: TopicDetail = {
      ...topic,
      source: 'nodeseek',
      id: 'nodeseek-writable',
      url: 'https://www.nodeseek.com/post-2-1'
    };
    await view.rerender(
      <TopicFilterHarness canUseNodeSeekActions selectedTopic={nodeSeekTopic} topicDetail={null} topicBusy />
    );
    expect(view.queryByLabelText('写回复')).toBeNull();
    await view.rerender(
      <TopicFilterHarness
        canUseNodeSeekActions
        topicDetail={nodeSeekTopic}
        onReplyComposerOpenChange={onReplyComposerOpenChange}
      />
    );
    expect(view.getAllByLabelText('写回复')).toHaveLength(1);
    expect(within(view.getByTestId('topic-detail-loaded')).queryByLabelText('写回复')).toBeNull();
    await fireEvent.press(view.getByLabelText('写回复'));
    expect(onReplyComposerOpenChange).toHaveBeenCalledWith(true);
  });

  it('opens the floor picker above its left footer and sends typed floors to the in-page locator', async () => {
    jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => callback(16, 650, 112, 56));
    const writableTopic = writableLinuxDoTopic();
    const onLocateReply = jest.fn(async (_target: ReplyLocationTarget) => 'completed');
    const view = await renderTopic({ canUseLinuxDoActions: true, onLocateReply, topicDetail: writableTopic });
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
    await fireEvent.press(button);
    expect(StyleSheet.flatten(view.getByTestId('topic-reply-floor-menu').props.style)).toMatchObject({
      left: 16,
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

  it('fits a five-digit floor label at a doubled system font scale', async () => {
    const original = Dimensions.get('window');
    await act(async () => Dimensions.set({ window: { ...original, width: 360, fontScale: 2 } }));
    try {
      jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => callback(16, 650, 112, 56));
      const largeTopic: TopicDetail = { ...topic, source: 'linuxdo', replyWatermark: 90_000 };
      const view = await renderTopic({ topicDetail: largeTopic });
      await fireEvent.press(view.getByLabelText('跳到楼层'));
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
    const screen = (positionReady: boolean) => (
      <TopicFilterHarness
        canUseLinuxDoActions
        onLocateReply={onLocateReply}
        topicDetail={writableTopic}
        readingEntry={{
          ready: positionReady,
          positionReady,
          windowReady: positionReady,
          anchor: undefined,
          location: undefined,
          baseline: undefined,
          highest: undefined,
          positioned: noop,
          windowLoaded: noop,
          failed: noop
        }}
      />
    );
    const view = await render(screen(false));
    const rows: TopicListItem[] = lastFlashListProps.data;
    const opening = rows.findIndex((row) => row.type === 'topicHeader');
    const second = rows.findIndex((row) => 'reply' in row && row.reply.floor === 2);
    const third = rows.findIndex((row) => 'reply' in row && row.reply.floor === 3);
    const report = (...indices: number[]) =>
      act(() =>
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: indices.map((index) => ({ item: rows[index], index, isViewable: true }))
        })
      );
    const footerValue = () =>
      view.getByLabelText('跳到楼层', { includeHiddenElements: true }).props.accessibilityValue?.text;
    await report(third, second);
    expect(footerValue()).toBe('楼层');
    expect(view.getByLabelText('跳到楼层')).toBeDisabled();
    await view.rerender(screen(true));
    await report(opening);
    expect(footerValue()).toBe('主楼');

    const viewportHeight = (third - second) * 100 + 60;
    const contentHeight = (third + 1) * 100;
    const scroll = (y: number) =>
      act(() =>
        lastFlashListProps.onScroll({
          nativeEvent: {
            ...replyListScrollEvent(y).nativeEvent,
            layoutMeasurement: { width: 320, height: viewportHeight },
            contentSize: { width: 320, height: contentHeight }
          }
        })
      );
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

    await fireEvent.press(view.getByLabelText('跳到楼层'));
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
    await view.rerender(<TopicFilterHarness topicReplies={sourceReplies.toReversed()} />);
    const rows: TopicListItem[] = lastFlashListProps.data;
    const higher = rows.findIndex((row) => 'reply' in row && row.reply.floor === 3);
    const lower = rows.findIndex((row) => 'reply' in row && row.reply.floor === 2);
    expect(higher).toBeGreaterThanOrEqual(0);
    expect(lower).toBeGreaterThan(higher);
    await act(() => {
      const offset = higher * 100 + 20;
      lastFlashListProps.onScroll({
        nativeEvent: {
          ...replyListScrollEvent(offset).nativeEvent,
          layoutMeasurement: { width: 320, height: (lower + 1) * 100 - offset }
        }
      });
      lastFlashListProps.onViewableItemsChanged({
        viewableItems: [lower, higher].map((index) => ({ item: rows[index], index, isViewable: true }))
      });
    });
    expect(view.getByLabelText('跳到楼层', { includeHiddenElements: true }).props.accessibilityValue?.text).toBe(
      '第 2 楼'
    );
  });

  it('offers the floor jump for a readable V2EX topic without a reply composer', async () => {
    const view = await renderTopic();
    expect(view.getByLabelText('跳到楼层')).toBeEnabled();
    expect(view.queryByLabelText('写回复')).toBeNull();
  });

  it('saves the first readable reply when only the previous separator is on screen', async () => {
    let now = 0;
    const queryClient = new QueryClient();
    const reading = createDiscourseReadingRuntime({
      queryClient,
      scope: () => 'reading-at-separator',
      send: async () => undefined,
      now: () => now
    });
    const detail: TopicDetail = { ...topic, source: 'linuxdo' };
    mockMeasuredReplyRows();
    const view = await renderTopic({ topicDetail: detail, readingRuntime: reading });
    const rows: TopicListItem[] = lastFlashListProps.data;
    const first = rows.findIndex((row) => topicListReadingFloor(row) === 2);
    const next = rows.findIndex((row) => topicListReadingFloor(row) === 3);
    await act(() => {
      lastFlashListProps.onViewableItemsChanged({
        viewableItems: [first, next].map((index) => ({ item: rows[index], index, isViewable: true }))
      });
      lastFlashListProps.onScroll(replyListScrollEvent((first + 1) * 100 - 5));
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
    const screen = (item = writableTopic) => <TopicFilterHarness canUseLinuxDoActions topicDetail={item} />;
    const view = await render(screen());
    const bottomPadding = StyleSheet.flatten(lastFlashListProps.contentContainerStyle).paddingBottom;
    const scroll = async (y: number) =>
      fireEvent.scroll(view.getByTestId('topic-detail-loaded'), {
        nativeEvent: { ...replyListDragEvent.nativeEvent, contentOffset: { x: 0, y } }
      });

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
      <TopicFilterHarness
        active={appActive}
        canUseLinuxDoActions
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
      mockReplyComposerSheet.mock.lastCall?.[0].onReplyContentChange('读到最后留下的草稿');
      mockReplyComposerSheet.mock.lastCall?.[0].onReplyComposerOpenChange(false);
    });
    await view.rerender(screen());
    expect(view.getByLabelText('写回复')).toBeEnabled();
    await fireEvent.press(view.getByLabelText('写回复'));
    await view.rerender(screen());
    expect(mockReplyComposerSheet.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ visible: true, replyContent: '读到最后留下的草稿', intent: { kind: 'new' } })
    );
  });

  it('distinguishes unmatched replies from an empty topic and keeps refresh recovery in one place', async () => {
    const view = await renderTopic();
    await fireEvent.changeText(view.getByLabelText('评论内查找'), 'no-matching-local-reply');
    await waitFor(() => expect(view.getByText('已加载的回复中没有匹配项')).toBeVisible());
    expect(view.queryByText('暂无回复')).toBeNull();
    await view.rerender(
      <TopicFilterHarness repliesError={{ kind: 'ordinary', message: '刷新失败', retryable: true }} />
    );
    expect(view.getAllByText('重试评论')).toHaveLength(1);
    await view.rerender(<TopicFilterHarness />);
    await fireEvent.press(view.getByLabelText('显示全部回复'));
    expect(view.getByLabelText('评论内查找').props.value).toBe('');
    await waitFor(() => expect(view.queryByText('已加载的回复中没有匹配项')).toBeNull());
  });

  it('shows a single detail loading state before the selected topic is available', async () => {
    const view = await renderTopic({ topicDetail: null, topicBusy: true });

    expect(await view.findByLabelText('正在加载正文')).toBeVisible();
    expect(view.getAllByLabelText('正在加载正文')).toHaveLength(1);
    expect(view.queryByText('回复列表')).toBeNull();
  });

  it('keeps the selected title visible until native cells draw the received topic', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    mockFlashListLayoutReady = false;
    const detail = { ...topic, contentHtml: '<p>首帧正文</p>' };
    try {
      const view = await renderTopic({ topicDetail: null, topicBusy: true });
      expect(view.getByRole('header', { name: topic.title })).toBeVisible();
      expect(view.getByLabelText('正在加载正文')).toBeVisible();
      await view.rerender(<TopicFilterHarness selectedTopic={topic} topicDetail={detail} />);
      expect(view.getByRole('header', { name: topic.title })).toBeVisible();
      expect(view.queryByTestId('topic-detail-loaded')).toBeNull();
      expect(view.queryByLabelText('正在定位阅读位置')).toBeNull();
      await act(() => jest.advanceTimersByTime(200));
      mockFlashListLayoutReady = true;
      await view.rerender(<TopicFilterHarness selectedTopic={topic} topicDetail={detail} />);
      expect(view.getByRole('header', { name: topic.title })).toBeVisible();
      expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
      expect(view.queryByLabelText('正在加载正文', { includeHiddenElements: true })).toBeNull();
    } finally {
      mockFlashListLayoutReady = true;
      jest.useRealTimers();
    }
  });

  it.each(['刷新全文', '刷新评论'])('shows progress for %s and keeps the current content usable', async (label) => {
    const result = Promise.withResolvers<void>();
    const refresh = jest.fn(() => result.promise);
    const view = await renderTopic({ onRefreshWholeTopic: refresh, onRefreshReplies: refresh });
    await fireEvent.press(view.getByLabelText('更多操作'));
    await fireEvent.press(view.getByLabelText(label));
    const progress = label === '刷新全文' ? '正在刷新全文' : '正在刷新评论';
    expect(view.getByLabelText(progress).props.accessibilityState.busy).toBe(true);
    expect(view.getByText(topic.title)).toBeVisible();
    await fireEvent.press(view.getByLabelText('更多操作'));
    expect(view.getByLabelText('原站打开')).toBeVisible();
    expect(view.getByLabelText(label)).toBeDisabled();
    await fireEvent.press(view.getByLabelText(label));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(() => result.resolve());
    await waitFor(() => expect(view.queryByLabelText(progress)).toBeNull());
  });

  it('keeps the current topic refresh visible when the previous topic finishes', async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const view = await renderTopic({ onRefreshWholeTopic: () => first.promise });
    await pressLabels(view, '更多操作', '刷新全文');
    const nextTopic = { ...topic, id: 'another-topic', title: '正在读的主题' };
    await view.rerender(<TopicFilterHarness topicDetail={nextTopic} onRefreshWholeTopic={() => second.promise} />);
    expect(view.queryByLabelText('正在刷新全文')).toBeNull();
    await pressLabels(view, '更多操作', '刷新全文');
    await act(() => first.resolve());
    expect(view.getByLabelText('正在刷新全文')).toBeVisible();
    await act(() => second.resolve());
    await waitFor(() => expect(view.queryByLabelText('正在刷新全文')).toBeNull());
  });

  it('offers verification and retry actions when a NodeSeek topic cannot be read', async () => {
    const onRefreshWholeTopic = jest.fn<() => void>();
    const onVerifyNodeSeek = jest.fn<() => void>();
    const selectedTopic: Topic = {
      ...topic,
      source: 'nodeseek',
      id: 'nodeseek-topic-1',
      url: 'https://www.nodeseek.com/post-1-1'
    };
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
      onVerifyNodeSeek
    });

    expect(view.getByText('NodeSeek 需要完成验证后继续。')).toBeTruthy();
    expect(view.queryByText('加载中')).toBeNull();
    await pressLabels(view, '去验证', '重试');
    expectCalledOnce({ onVerifyNodeSeek, onRefreshWholeTopic });
  });

  it('disables reply pagination while the next page is loading', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const view = await renderTopic({ replyHasMore: true, onLoadMoreReplies });

    await fireEvent.press(view.getByLabelText('加载更多回复'));
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    await view.rerender(<TopicFilterHarness replyHasMore loadingMoreReplies onLoadMoreReplies={onLoadMoreReplies} />);
    const loadingAction = view.getByRole('button', { name: '加载更多回复', busy: true });
    expect(loadingAction).toBeDisabled();
    await fireEvent.press(loadingAction);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
  });

  it('confirms the ordered reply boundary immediately after the final window', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const view = await renderTopic({ replyHasMore: true, onLoadMoreReplies });

    await fireEvent.press(view.getByLabelText('加载更多回复'));
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    await view.rerender(<TopicFilterHarness onLoadMoreReplies={onLoadMoreReplies} />);
    expect(view.queryByLabelText('加载更多回复')).toBeNull();
    const replyEndMarker = view.getByLabelText('已到最新回复');
    expect(replyEndMarker.type).toBe('Text');
    expect(replyEndMarker.props.children).toBe('已到最新回复');
    const decorativeViews = React.Children.toArray(replyEndMarker.props.children).filter(
      (child) => React.isValidElement(child) && child.type === View
    );
    expect(view.getByText('已到最新回复')).toBeTruthy();
    expect(decorativeViews).toHaveLength(0);
    expect(view.getByTestId('terminal-reply')).toBeTruthy();
    await act(async () => {
      lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(8900));
      lastFlashListProps.onScroll(replyListScrollEvent(9000));
    });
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
    await view.rerender(<TopicFilterHarness replyRowsPartial topicDetail={unknownCountTopic} />);
    expect(view.getByText('部分评论未能读取，已显示 3 条')).toBeTruthy();

    await view.rerender(
      <TopicFilterHarness
        replyRowsPartial
        repliesError={{ kind: 'ordinary', message: '回复总数仍未同步', retryable: true }}
        topicDetail={partialTopic}
      />
    );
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
    mockScrollToIndex.mockClear();
    const view = await renderTopic({
      replyRowsPartial: true,
      targetReply: { floor: 2 },
      topicDetail: syncingTopic,
      topicReplies: prefix
    });

    expect(mockScrollToIndex).not.toHaveBeenCalled();

    const completeTopic = { ...syncingTopic, replies: sourceReplies, replyHasMore: false };
    await view.rerender(
      <TopicFilterHarness targetReply={{ floor: 2 }} topicDetail={completeTopic} topicReplies={sourceReplies} />
    );

    await waitFor(() => expect(mockScrollToIndex).toHaveBeenCalledTimes(1));
    expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ animated: true, viewPosition: 0 }));
  });

  it.each(['above', 'below'] as const)(
    'waits for reply order placement %s the trigger and ignores measurements from an inactive route',
    async (side) => {
      const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
      jest.mocked(nativeHostMocks.view.measureInWindow).mockImplementation((callback) => measurements.push(callback));
      const view = await renderTopic();
      const { height, width } = Dimensions.get('window');
      const y = side === 'above' ? height - 100 : 200;

      await fireEvent.press(view.getByLabelText('回复排序，当前正序'));
      expect(view.queryByLabelText('关闭回复排序菜单')).toBeNull();
      await act(() => measurements[0](220, y, 80, 36));
      expect(view.getByLabelText('关闭回复排序菜单').parent?.children[1]).toHaveStyle({
        right: Math.max(8, width - 300),
        ...(side === 'above' ? { bottom: 104 } : { top: 240 })
      });

      await pressLabels(view, '关闭回复排序菜单', '回复排序，当前正序');
      await view.rerender(<TopicFilterHarness active={false} />);
      await act(() => measurements[1](220, y, 80, 36));
      await view.rerender(<TopicFilterHarness />);
      expect(view.queryByLabelText('关闭回复排序菜单')).toBeNull();
      await fireEvent.press(view.getByLabelText('回复排序，当前正序'));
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
    const view = await render(<TopicFilterHarness />, { wrapper });

    const orderButton = view.getByLabelText('回复排序，当前正序');
    const orderButtonStyle = StyleSheet.flatten(orderButton.props.style);
    expect(
      orderButtonStyle.minHeight + orderButton.props.hitSlop.top + orderButton.props.hitSlop.bottom
    ).toBeGreaterThanOrEqual(48);
    expect(StyleSheet.flatten(view.getByText('正序').props.style).fontSize).toBe(16);
    expect(StyleSheet.flatten(view.getByLabelText('已到最新回复').props.style).fontSize).toBe(16);

    await fireEvent.press(view.getByLabelText('回复排序，当前正序'));
    const menuText = within(view.getByLabelText('正序')).getByText('正序');
    expect(StyleSheet.flatten(menuText.props.style)).toEqual(expect.objectContaining({ fontSize: 17, lineHeight: 23 }));
  });

  it.each(replyWindowCases)(
    'continues upward through successive windows only while the reader moves ($source $order)',
    async ({ source, url, order }) => {
      const onLoadPreviousReplies = jest.fn<() => void>();
      const windowReplies = Array.from({ length: 10 }, (_, index) => ({
        ...sourceReplies[0],
        commentId: index + 101,
        floor: order === 'oldest' ? index + 101 : 110 - index
      }));
      const windowTopic: TopicDetail = { ...topic, source, url, replies: windowReplies, replyCount: 1000 };
      const harnessProps = {
        onLoadPreviousReplies,
        replyHasPrevious: true,
        selectedTopic: windowTopic,
        topicDetail: windowTopic
      };
      const view = await renderTopic({
        ...harnessProps,
        replyPreviousCursor: { kind: 'cursor', page: 3, offset: 60 },
        topicReplies: windowReplies
      });
      if (order === 'newest') await showNewestRepliesFirst(view);
      const boundaryIndex = lastFlashListItemTypes.indexOf('replyWindowStart');
      const boundaryY = (boundaryIndex + 1) * 200;
      mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: (index + 1) * 200, width: 320, height: 200 }));
      const event = (y: number, correction = 0) => ({
        nativeEvent: {
          contentOffset: { x: 0, y },
          contentOffsetCorrection: { x: 0, y: correction },
          contentSize: { width: 320, height: 20000 },
          layoutMeasurement: { width: 320, height: 800 }
        }
      });
      const startItem = lastFlashListProps.data[boundaryIndex];
      await act(() =>
        lastFlashListProps.onViewableItemsChanged({ viewableItems: [{ isViewable: true, item: startItem }] })
      );
      await act(() => lastFlashListProps.onScrollBeginDrag(event(boundaryY + 600)));
      await act(() => lastFlashListProps.onScroll(event(boundaryY + 600)));
      await act(() => lastFlashListProps.onScroll(event(boundaryY + 610)));
      expect(onLoadPreviousReplies).not.toHaveBeenCalled();

      await act(() => lastFlashListProps.onScroll(event(boundaryY + 590)));
      await act(() => lastFlashListProps.onScroll(event(boundaryY + 580)));
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

      const earlierReplies = Array.from({ length: 10 }, (_, index) => ({
        ...sourceReplies[0],
        commentId: index + 201,
        floor: order === 'oldest' ? index + 91 : 120 - index
      }));
      await view.rerender(
        <TopicFilterHarness
          {...harnessProps}
          replyPreviousCursor={{ kind: 'cursor', page: 2, offset: 30 }}
          topicReplies={[...earlierReplies, ...windowReplies]}
        />
      );
      await act(() => lastFlashListProps.onScroll(event(boundaryY + 2580, 2000)));
      await act(() => lastFlashListProps.onViewableItemsChanged({ viewableItems: [] }));
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

      await act(() => lastFlashListProps.onScroll(event(boundaryY + 700, 2000)));
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(2);
      await act(() => lastFlashListProps.onScrollEndDrag(event(boundaryY + 700, 2000)));
      await act(() => lastFlashListProps.onScroll(event(boundaryY + 690, 2000)));
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(2);
    }
  );

  it.each(replyWindowCases)(
    'keeps an incomplete reply window separate from the opening until explicitly requested ($source $order)',
    async ({ source, url, order }) => {
      const onOpenTopic = jest.fn();
      const windowTopic: TopicDetail = { ...topic, source, url, contentHtml: '<p>opening before the reply window</p>' };
      const tree = (hasPrevious: boolean, location?: TopicLocationTarget) => (
        <TopicFilterHarness
          topicDetail={windowTopic}
          topicReplies={sourceReplies}
          replyHasPrevious={hasPrevious}
          onOpenTopic={onOpenTopic}
          location={location}
        />
      );
      const view = await render(tree(true));
      if (order === 'newest') await showNewestRepliesFirst(view);
      expect(lastFlashListItemTypes).not.toContain('topicHeader');
      expect(lastFlashListItemTypes.some((type) => type.startsWith('topicContent') || type === 'topicPostlude')).toBe(
        false
      );
      expect(lastFlashListItemTypes).toContain('replyWindowStart');
      await fireEvent.press(view.getByLabelText('更多操作'));
      await fireEvent.press(view.getByText('回到主楼'));
      expect(onOpenTopic).toHaveBeenCalledWith(expect.objectContaining({ source }), { kind: 'opening' });
      await view.rerender(tree(true, { kind: 'opening' }));
      expect(lastFlashListItemTypes).toContain('topicHeader');
      expect(lastFlashListItemTypes.some((type) => type.startsWith('topicContent'))).toBe(true);
      expect(mockScrollToIndex).toHaveBeenCalledWith({ animated: false, index: 0, viewOffset: 0 });
      await view.rerender(tree(false));
      expect(lastFlashListItemTypes.some((type) => type.startsWith('topicContent'))).toBe(true);
    }
  );

  it.each(replyWindowCases)(
    'loads both window edges by gesture without button presses ($source $order)',
    async ({ source, url, order }) => {
      const onLoadMoreReplies = jest.fn<() => void>();
      const onLoadPreviousReplies = jest.fn<() => void>();
      const windowReplies = sourceReplies.map((reply, index) => ({
        ...reply,
        floor: order === 'oldest' ? index + 11 : 13 - index
      }));
      const windowTopic: TopicDetail = { ...topic, id: '101', source, url, replies: windowReplies, replyCount: 30 };
      const view = await renderTopic({
        replyHasMore: true,
        replyHasPrevious: true,
        replyPreviousCursor: { kind: 'cursor', page: 2, offset: 30 },
        onLoadMoreReplies,
        onLoadPreviousReplies,
        topicDetail: windowTopic,
        topicReplies: windowReplies
      });
      if (order === 'newest') await showNewestRepliesFirst(view);

      expect(lastFlashListItemTypes).toContain('replyWindowStart');
      expect(lastFlashListProps.maintainVisibleContentPosition?.disabled).not.toBe(true);
      const boundaryIndex = lastFlashListItemTypes.indexOf('replyWindowStart');
      const boundaryY = boundaryIndex * 200;
      mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 200, width: 320, height: 200 }));
      const startItem = (lastFlashListProps.data as { type: string }[]).find(
        (item) => item.type === 'replyWindowStart'
      );
      await act(async () => {
        lastFlashListProps.onViewableItemsChanged({ viewableItems: [{ isViewable: true, item: startItem }] });
      });
      expect(onLoadPreviousReplies).not.toHaveBeenCalled();
      await act(async () => {
        lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(boundaryY + 400));
        lastFlashListProps.onScroll(replyListScrollEvent(boundaryY + 350));
        lastFlashListProps.onScroll(replyListScrollEvent(boundaryY + 340));
      });
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
      expect(onLoadMoreReplies).not.toHaveBeenCalled();

      await act(async () => {
        lastFlashListProps.onViewableItemsChanged({ viewableItems: [] });
        lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(8900));
        lastFlashListProps.onScroll(replyListScrollEvent(9000));
        lastFlashListProps.onScroll(replyListScrollEvent(9100));
      });
      expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
      expect(view.getByLabelText(order === 'oldest' ? '加载更早回复' : '加载更新回复')).toBeTruthy();
    }
  );

  it.each([
    { size: 10, interaction: 'second drag' },
    { size: 30, interaction: 'momentum' },
    { size: 30, interaction: 'continued drag' }
  ])('loads another $size replies only at the new bottom during $interaction', async ({ size, interaction }) => {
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
    const tree = (page: number) => (
      <TopicFilterHarness
        replyHasMore
        replyNextPage={page}
        topicReplies={replies.slice(0, (page - 1) * size)}
        onLoadMoreReplies={onLoadMoreReplies}
      />
    );
    const view = await render(tree(2));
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
      await act(() => lastFlashListProps.onScrollEndDrag(replyListScrollEvent(8760)));
      await beginReplyDrag(8760);
    } else if (interaction === 'momentum') {
      await act(() => {
        lastFlashListProps.onScrollEndDrag({
          nativeEvent: { ...replyListScrollEvent(8760).nativeEvent, velocity: { x: 0, y: 1 } }
        });
        lastFlashListProps.onMomentumScrollBegin();
      });
    }
    await scrollReplies(8761);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve());
    await view.rerender(tree(3));
    const growth = (currentRows().length - initialRows) * 100;
    expect(growth).toBeGreaterThan(440);
    await scrollReplies(8762);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);

    const scrollUpdatedList = (y: number) => {
      const event = replyListScrollEvent(y);
      event.nativeEvent.contentSize = { width: 320, height: 10000 + growth };
      return act(() => lastFlashListProps.onScroll(event));
    };
    await scrollUpdatedList(8759 + growth);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await scrollUpdatedList(8760 + growth);
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(2);
  });

  it('keeps adjacent loading single-flight until the request settles', async () => {
    const pending = Promise.withResolvers<void>();
    const onLoadPreviousReplies = jest.fn(() => pending.promise);
    const onLoadMoreReplies = jest.fn<() => void>();
    const harnessProps = { replyHasPrevious: true, replyHasMore: true, onLoadPreviousReplies, onLoadMoreReplies };
    const view = await renderTopic({ ...harnessProps, replyPreviousCursor: { kind: 'cursor', page: 3, offset: 60 } });
    const boundaryY = lastFlashListItemTypes.indexOf('replyWindowStart') * 200;
    mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 200, width: 320, height: 200 }));
    try {
      await beginReplyDrag(boundaryY + 400);
      await scrollReplies(boundaryY + 350);
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

      await view.rerender(
        <TopicFilterHarness {...harnessProps} replyPreviousCursor={{ kind: 'cursor', page: 2, offset: 30 }} />
      );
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
      const onLoadPreviousReplies = jest.fn<() => void>();
      await renderTopic({
        replyHasPrevious: true,
        onLoadPreviousReplies,
        replyPreviousCursor: { kind: 'cursor', page: 3, offset: 60 }
      });
      mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 300, width: 320, height: 300 }));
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
    await renderTopic({ replyHasMore: true, onLoadMoreReplies });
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

  it('keeps a new drag active when the previous momentum end arrives late', async () => {
    const onLoadPreviousReplies = jest.fn<() => void>();
    await renderTopic({ replyHasPrevious: true, onLoadPreviousReplies });
    const boundaryY = lastFlashListItemTypes.indexOf('replyWindowStart') * 200;
    mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 200, width: 320, height: 200 }));
    const oldEnd = replyListScrollEvent(boundaryY + 300);
    await beginReplyDrag(boundaryY + 600);
    await act(() =>
      lastFlashListProps.onScrollEndDrag({
        nativeEvent: { ...replyListScrollEvent(boundaryY + 600).nativeEvent, velocity: { x: 0, y: -1 } }
      })
    );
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
      <TopicFilterHarness
        replyHasPrevious
        mediaSessionIdentity={mediaSessionIdentity}
        onLoadPreviousReplies={onLoadPreviousReplies}
      />
    );
    const view = await render(tree('linuxdo:first'));
    const boundaryY = lastFlashListItemTypes.indexOf('replyWindowStart') * 200;
    mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 200, width: 320, height: 200 }));
    await beginReplyDrag(boundaryY + 600);
    await view.rerender(tree('linuxdo:second'));
    await act(() => {
      lastFlashListProps.onScrollEndDrag({
        nativeEvent: { ...replyListScrollEvent(boundaryY + 600).nativeEvent, velocity: { x: 0, y: -1 } }
      });
      lastFlashListProps.onMomentumScrollBegin();
      lastFlashListProps.onScroll(replyListScrollEvent(boundaryY + 590));
    });
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await act(() => {
      lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(boundaryY + 600));
      lastFlashListProps.onScroll(replyListScrollEvent(boundaryY + 590));
    });
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1])('admits momentum continuation only after a drag ends with velocity %s', async (velocity) => {
    const onLoadPreviousReplies = jest.fn<() => void>();
    const view = await renderTopic({
      replyHasPrevious: true,
      onLoadPreviousReplies,
      replyPreviousCursor: { kind: 'cursor', page: 3, offset: 60 }
    });
    const boundaryY = lastFlashListItemTypes.indexOf('replyWindowStart') * 200;
    mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 200, width: 320, height: 200 }));
    await beginReplyDrag(boundaryY + 600);
    await act(() =>
      lastFlashListProps.onScrollEndDrag({
        nativeEvent: { ...replyListScrollEvent(boundaryY + 600).nativeEvent, velocity: { x: 0, y: velocity } }
      })
    );
    await act(() => lastFlashListProps.onMomentumScrollBegin());
    await scrollReplies(boundaryY + 590);
    const expectedRequests = velocity ? 1 : 0;
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(expectedRequests);

    await view.rerender(
      <TopicFilterHarness
        replyHasPrevious
        onLoadPreviousReplies={onLoadPreviousReplies}
        replyPreviousCursor={{ kind: 'cursor', page: 2, offset: 30 }}
      />
    );
    await act(() => lastFlashListProps.onMomentumScrollEnd(replyListScrollEvent(boundaryY + 580)));
    await scrollReplies(boundaryY + 570);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(expectedRequests);
  });

  it('prefetches within three viewports while moving upward below a long opening', async () => {
    const onLoadPreviousReplies = jest.fn<() => void>();
    await renderTopic({ replyHasPrevious: true, onLoadPreviousReplies });
    const boundaryY = lastFlashListItemTypes.indexOf('replyWindowStart') * 3000;
    mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 3000, width: 320, height: 3000 }));
    await beginReplyDrag(boundaryY - 1200);
    await scrollReplies(boundaryY - 1300);
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await beginReplyDrag(boundaryY + 2600);
    await scrollReplies(boundaryY + 2500);
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await scrollReplies(boundaryY + 2390);
    expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
  });

  it('labels the previous newest window as newer replies', async () => {
    const view = await renderTopic({ replyHasPrevious: true });

    await showNewestRepliesFirst(view);

    expect(view.getByLabelText('加载更新回复')).toBeTruthy();
    expect(view.queryByLabelText('加载更早回复')).toBeNull();
  });

  it.each(replyWindowCases)(
    'continues reading by gesture after a programmatic scroll reaches the end ($source $order)',
    async ({ source, url, order }) => {
      const loadMore = jest.fn<() => void>();
      const windowTopic: TopicDetail = { ...topic, source, url, replies: sourceReplies, replyCount: 30 };
      const view = await renderTopic({ replyHasMore: true, onLoadMoreReplies: loadMore, topicDetail: windowTopic });
      if (order === 'newest') await showNewestRepliesFirst(view);
      await scrollReplies(9000);
      expect(loadMore).not.toHaveBeenCalled();
      await beginReplyDrag(1200);
      await scrollReplies(1250);
      expect(loadMore).not.toHaveBeenCalled();
      await beginReplyDrag(8900);
      expect(loadMore).not.toHaveBeenCalled();
      await scrollReplies(9000);
      expect(loadMore).toHaveBeenCalledTimes(1);
      await scrollReplies(9100);
      expect(loadMore).toHaveBeenCalledTimes(1);
    }
  );

  it.each(replyWindowCases)(
    'prefetches before the previous button is visible ($source $order)',
    async ({ source, url, order }) => {
      const onLoadPreviousReplies = jest.fn<() => void>();
      const replyForFloor = (floor: number): Reply => ({
        author: `author-${floor}`,
        contentHtml: `<p>reply-${floor}</p>`,
        createdAt: `2026-08-05T00:00:${String(floor).padStart(2, '0')}.000Z`,
        floor
      });
      const windowReplies = Array.from({ length: 10 }, (_, index) =>
        replyForFloor(order === 'oldest' ? index + 11 : 20 - index)
      );
      const windowTopic: TopicDetail = { ...topic, id: '101', source, url, replies: windowReplies, replyCount: 30 };
      const harnessProps = {
        onLoadPreviousReplies,
        replyHasPrevious: true,
        selectedTopic: windowTopic,
        topicDetail: windowTopic
      };
      const view = await renderTopic({
        ...harnessProps,
        replyPreviousCursor: { kind: 'cursor', page: 3, offset: 60 },
        topicReplies: windowReplies
      });
      if (order === 'newest') await showNewestRepliesFirst(view);

      const data = lastFlashListProps.data as { type: string; reply?: Reply }[];
      const visibleReplies = data.filter(
        (item) => item.type === 'reply' && windowReplies.slice(3, 6).some((reply) => reply.floor === item.reply?.floor)
      );
      const windowStart = data.find((item) => item.type === 'replyWindowStart');
      expect(visibleReplies).toHaveLength(3);
      expect(windowStart).toBeDefined();
      expect(visibleReplies).not.toContain(windowStart);
      const boundaryY = data.findIndex((item) => item.type === 'replyWindowStart') * 120;
      mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 120, width: 320, height: 120 }));

      await act(async () => {
        lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(boundaryY + 520));
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: visibleReplies.map((item) => ({ isViewable: true, item }))
        });
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: visibleReplies.map((item) => ({ isViewable: true, item }))
        });
      });
      expect(onLoadPreviousReplies).not.toHaveBeenCalled();
      await scrollReplies(boundaryY + 500);
      await scrollReplies(boundaryY + 490);
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

      const prependedReplies = Array.from({ length: 15 }, (_, index) =>
        replyForFloor(order === 'oldest' ? index + 6 : 25 - index)
      );
      await view.rerender(
        <TopicFilterHarness
          {...harnessProps}
          replyPreviousCursor={{ kind: 'cursor', page: 2, offset: 30 }}
          topicReplies={prependedReplies}
        />
      );
      await act(async () => {
        lastFlashListProps.onScroll(replyListScrollEvent(boundaryY + 1090, 600));
        lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(boundaryY + 1090, 600));
      });
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);

      const prependedData = lastFlashListProps.data as { type: string; reply?: Reply }[];
      const nextVisibleReplies = prependedData.filter(
        (item) =>
          item.type === 'reply' && prependedReplies.slice(3, 6).some((reply) => reply.floor === item.reply?.floor)
      );
      await act(async () => {
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: nextVisibleReplies.map((item) => ({ isViewable: true, item }))
        });
        lastFlashListProps.onViewableItemsChanged({
          viewableItems: nextVisibleReplies.map((item) => ({ isViewable: true, item }))
        });
      });
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(1);
      await scrollReplies(boundaryY + 500, 600);
      expect(onLoadPreviousReplies).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps the visible replies and prepares a short lead when appending at the bottom', () => {
    // TOPIC-03. At the end of page 9, the existing replies filled 646 dp of the viewport.
    const replies = Array.from({ length: 100 }, (_, index) => ({ key: String(index + 1) }));
    let data = replies.slice(0, 90);
    const props = () => ({
      ...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS,
      data,
      keyExtractor: (item: (typeof replies)[number]) => item.key,
      renderItem: () => null
    });
    const manager = new RecyclerViewManager(props());
    const rowHeight = 166;
    const { measure } = prepareReplyRecycler(
      manager,
      () => data,
      () => rowHeight,
      86
    );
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

  it.each([
    'prepend',
    'prepend-after-controls',
    'append',
    'prepend-then-append-before-correction',
    'prepend-then-refresh-before-correction',
    'prepend-then-prepend-before-correction',
    'insert-after-visible-zero-diff',
    'prepend-with-reader-movement',
    'prepend-with-new-drag',
    'no-anchor',
    'disabled-during-hold',
    'excluded-anchor-during-hold',
    'removed-anchor-during-hold',
    'command-during-hold',
    'viewability-timer-during-hold'
  ] as const)('keeps visible reply objects and physical keys through every real recycler %s pass', async (change) => {
    const delayedViewability = change === 'viewability-timer-during-hold';
    if (delayedViewability) jest.useFakeTimers({ doNotFake: ['performance'] });
    let disabled = false;
    let eligible = true;
    const viewability = jest.fn<(info: { viewableItems: { key: string }[] }) => void>();
    const replies = Array.from({ length: 500 }, (_, index) => ({ key: `reply-${500 + index}`, height: 96 }));
    const prefix =
      change === 'prepend-after-controls'
        ? Array.from({ length: 4 }, (_, index) => ({ key: `control-${index}`, height: 96 }))
        : [];
    let data = [...prefix, ...replies];
    const props = () => ({
      data,
      keyExtractor: (item: (typeof data)[number]) => item.key,
      getItemType: () => 'reply',
      renderItem: () => null,
      ...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS,
      onViewableItemsChanged: delayedViewability ? viewability : undefined,
      viewabilityConfig: { minimumViewTime: 50 },
      maintainVisibleContentPosition: {
        disabled,
        shouldAnchorItem: (item: (typeof data)[number]) => eligible && !item.key.startsWith('control-')
      }
    });
    const manager = new RecyclerViewManager(props());
    const { scroll, mount } = prepareReplyRecycler(
      manager,
      () => data,
      (row) => row.height,
      prefix.length + 3
    );
    const visible = manager
      .computeVisibleIndices()
      .toArray()
      .map((index) => data[index]!);
    const originalKeys = new Map([...manager.getRenderStack()].map(([key, metadata]) => [data[metadata.index]!, key]));
    const snapshots: { stage: string; retained: boolean[] }[] = [];
    let requireRetainedKeys = change !== 'no-anchor';
    const capture = (stage: string) => {
      if (!requireRetainedKeys) return;
      snapshots.push({
        stage,
        retained: visible.map((reply) => {
          const key = originalKeys.get(reply)!;
          const metadata = manager.getRenderStack().get(key);
          return metadata?.stableId === reply.key && data[metadata.index] === reply;
        })
      });
    };
    const { hook, nativeScroll, nativeAnchor, settle, unmount } = await mount();
    try {
      if (change !== 'no-anchor') await act(() => hook.result.current.computeFirstVisibleIndexForOffsetCorrection());
      if (delayedViewability) manager.computeItemViewability();
      await act(() => {
        const added = Array.from({ length: 30 }, (_, index) => ({ key: `new-${index}`, height: 96 }));
        data =
          change === 'append'
            ? [...data, ...added]
            : change === 'insert-after-visible-zero-diff'
              ? [...data.slice(0, 20), ...added, ...data.slice(20)]
              : [...prefix, ...added, ...replies];
        manager.updateProps(props());
        manager.processDataUpdate();
      });
      if (change === 'append' || change === 'no-anchor') expect(manager.pendingDataUpdate).toBeUndefined();
      else expect(manager.pendingDataUpdate).toBeDefined();
      capture('data-before-measure-or-correction');
      if (change.startsWith('prepend-then-')) {
        await act(() => {
          data =
            change === 'prepend-then-append-before-correction'
              ? [...data, { key: 'later-appended', height: 96 }]
              : change === 'prepend-then-prepend-before-correction'
                ? [...Array.from({ length: 30 }, (_, index) => ({ key: `newer-${index}`, height: 96 })), ...data]
                : [...data];
          manager.updateProps(props());
          manager.processDataUpdate();
        });
        expect(manager.pendingDataUpdate).toBeDefined();
        capture('next-data-before-correction');
      }
      const cancelsHold = [
        'disabled-during-hold',
        'excluded-anchor-during-hold',
        'removed-anchor-during-hold',
        'command-during-hold'
      ].includes(change);
      if (cancelsHold) {
        requireRetainedKeys = false;
        await act(() => {
          if (change === 'command-during-hold') {
            hook.result.current.handlerMethods.scrollToOffset({ offset: 96, animated: false });
          } else {
            disabled = change === 'disabled-during-hold';
            eligible = change !== 'excluded-anchor-during-hold';
            if (change === 'removed-anchor-during-hold') data = data.filter((reply) => reply !== replies[3]);
            manager.updateProps(props());
            if (change === 'removed-anchor-during-hold') manager.processDataUpdate();
          }
        });
        expect(manager.pendingDataUpdate).toBeUndefined();
        if (change === 'command-during-hold') {
          expect(nativeScroll).toHaveBeenCalled();
          expect(manager.getAbsoluteLastScrollOffset()).toBe(96);
        }
      }
      if (delayedViewability) {
        await act(async () => {
          manager.computeItemViewability();
          manager.recordInteraction();
          await jest.advanceTimersByTimeAsync(60);
        });
        expect(viewability).not.toHaveBeenCalled();
        expect(manager.pendingDataUpdate).toBeDefined();
        capture('old-viewability-timer-cancelled');
      }
      const movement = change === 'prepend-with-reader-movement' ? -10 : 0;
      if (movement || change === 'prepend-with-new-drag') {
        await act(() => {
          expect(hook.result.current.beginScrollInteraction('drag', 1, scroll.offset, nativeAnchor.stamp(0))).toBe(
            true
          );
          scroll.offset += movement;
          expect(
            hook.result.current.acceptScrollOffset(
              scroll.offset,
              1,
              manager.getMaxScrollOffset(),
              nativeAnchor.stamp(0)
            )
          ).toBe(true);
          manager.updateScrollOffset(scroll.offset);
          hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        });
        expect(manager.getAbsoluteLastScrollOffset()).toBe(scroll.offset);
        capture('reader-before-correction');
      }
      await settle(capture);
      const newAnchorIndex = data.indexOf(replies[3]!);
      if (requireRetainedKeys) expect(manager.getLayout(newAnchorIndex).y - scroll.offset).toBe(-16 - movement);
      if (delayedViewability) {
        await actAndWait(() => jest.advanceTimersByTimeAsync(60));
        expect(viewability).toHaveBeenCalledTimes(1);
        expect(viewability.mock.calls[0]![0].viewableItems.map(({ key }) => key)).toEqual(
          visible.map(({ key }) => key)
        );
      }
      for (const metadata of manager.getRenderStack().values())
        expect(data[metadata.index]!.key).toBe(metadata.stableId);
      expect(snapshots).toEqual(snapshots.map(({ stage }) => ({ stage, retained: visible.map(() => true) })));
    } finally {
      await unmount();
      manager.dispose();
      if (delayedViewability) jest.useRealTimers();
    }
  });

  it.each([
    'final-page',
    'reordered-suffix',
    'changed-suffix-type',
    'removed-eligible-prefix',
    'default-anchor-policy'
  ] as const)('keeps visible reply bindings only for an intact final-page content suffix (%s)', async (change) => {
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
      ...(change === 'reordered-suffix'
        ? [oldReplies[1]!, oldReplies[0]!, ...oldReplies.slice(2)]
        : change === 'changed-suffix-type'
          ? [
              ...oldReplies.slice(0, -1),
              prepareReplyContent({ ...oldReplies.at(-1)!, contentHtml: '<pre>changed reply type</pre>' }, 'linuxdo')
            ]
          : change === 'removed-eligible-prefix'
            ? oldReplies.slice(1)
            : oldReplies)
    ];
    const openingTopic = prepareTopicContent({
      ...topic,
      contentHtml: '<p>opening body</p><pre>opening code</pre>',
      id: 'final-previous-page',
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/final-previous-page',
      replies: [],
      replyCount: finalReplies.length
    });
    const tree = (hasPrevious: boolean, replies: Reply[]) => (
      <TopicFilterHarness
        prepareContent={false}
        replyHasPrevious={hasPrevious}
        topicDetail={openingTopic}
        topicReplies={replies}
      />
    );
    const projectionView = await render(tree(true, oldReplies));
    let data = currentRows();
    expect(data.slice(0, 2).map((item) => item.type)).toEqual(['replyControls', 'replyWindowStart']);
    expect(data.some((item) => item.type === 'topicHeader')).toBe(false);
    const heightFor = (item: TopicListItem) =>
      item.type === 'topicHeader'
        ? 144
        : item.type === 'replyControls'
          ? 192
          : item.type === 'replyWindowStart'
            ? 64
            : 96;
    const props = () => ({
      data,
      keyExtractor: topicListItemKey,
      getItemType: topicListItemType,
      renderItem: () => null,
      ...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS,
      maintainVisibleContentPosition:
        change === 'default-anchor-policy'
          ? {}
          : {
              shouldAnchorItem: (item: TopicListItem) =>
                item.type !== 'topicHeader' && item.type !== 'replyControls' && item.type !== 'replyWindowStart'
            }
    });
    const manager = new RecyclerViewManager(props());
    const { scroll, measure, mount } = prepareReplyRecycler(manager, () => data, heightFor, 5);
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
    const snapshots: {
      stage: string;
      retained: boolean[];
      bindings: { physicalKey: string; stableId: string | undefined }[];
    }[] = [];
    const capture = (stage: string) => {
      const bindings = visible.map((item) => {
        const physicalKey = originalKeys.get(item.key)!;
        return { physicalKey, stableId: manager.getRenderStack().get(physicalKey)?.stableId };
      });
      snapshots.push({
        stage,
        bindings,
        retained: visible.map((item) => {
          const metadata = manager.getRenderStack().get(originalKeys.get(item.key)!);
          const boundItem = metadata ? data[metadata.index] : undefined;
          return metadata?.stableId === item.key && boundItem?.type === 'reply' && boundItem.reply === item.reply;
        })
      });
      for (const metadata of manager.getRenderStack().values())
        expect(data[metadata.index]?.key).toBe(metadata.stableId);
    };
    const { hook, settle, unmount } = await mount();
    try {
      await act(() => hook.result.current.computeFirstVisibleIndexForOffsetCorrection());
      await projectionView.rerender(tree(false, finalReplies));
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
        expect(manager.pendingDataUpdate).toBeUndefined();
        for (const metadata of manager.getRenderStack().values())
          expect(data[metadata.index]?.key).toBe(metadata.stableId);
        return;
      }
      capture('data-before-measure-or-correction');
      await settle(capture);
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
      expect(snapshots).toEqual(
        snapshots.map(({ stage }) => ({
          stage,
          retained: visible.map(() => true),
          bindings: visible.map((item) => ({ physicalKey: originalKeys.get(item.key)!, stableId: item.key }))
        }))
      );
      expect(settledAnchorScreenY).toBe(anchorScreenY);
    } finally {
      await unmount();
      await projectionView.unmount();
      manager.dispose();
    }
  });

  it.each([
    { change: 'prepend', movement: 0 },
    { change: 'prepend', movement: -10 },
    { change: 'prepend', movement: 150 },
    { change: 'append', movement: 150 },
    { change: 'replace-control', movement: 0 }
  ])(
    'retains reached content through real recycler $change, $movement dp movement and late height changes',
    async ({ change, movement }) => {
      let data = Array.from({ length: 40 }, (_, index) => ({ key: `reply-${index}`, height: 64 }));
      if (change === 'replace-control') data.splice(31, 0, { key: 'previous-control', height: 64 });
      const { manager, measure, updateRows, mount } = measuredReplyList(
        () => data,
        (item) => item.key !== 'previous-control',
        160
      );
      expect(manager.getIsFirstLayoutComplete()).toBe(true);
      manager.isFirstPaintOnUiComplete = true;
      let screenOffset = 2016;
      manager.updateScrollOffset(screenOffset);
      const anchorKey =
        change === 'replace-control' ? 'reply-31' : manager.getDataKey(manager.computeVisibleIndices().startIndex);
      const anchorScreenY = () => manager.getLayout(data.findIndex((item) => item.key === anchorKey)).y - screenOffset;
      const initialScreenY = anchorScreenY();
      const scrollBy = jest.fn((delta: number) => {
        screenOffset += delta;
      });
      const { hook, nativeAnchor } = await mount(scrollBy);
      try {
        await act(() => hook.result.current.computeFirstVisibleIndexForOffsetCorrection());
        await act(() => {
          data =
            change === 'prepend'
              ? [...Array.from({ length: 3 }, (_, index) => ({ key: `earlier-${index}`, height: 96 })), ...data]
              : change === 'append'
                ? [...data, ...Array.from({ length: 3 }, (_, index) => ({ key: `appended-${index}`, height: 64 }))]
                : data.map((item) => (item.key === 'previous-control' ? { ...item, key: 'new-window-row' } : item));
          updateRows();
          measure();
          screenOffset += movement;
          expect(
            hook.result.current.acceptScrollOffset(screenOffset, 1, manager.getMaxScrollOffset(), nativeAnchor.stamp(0))
          ).toBe(true);
          manager.updateScrollOffset(screenOffset);
          hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
          hook.result.current.applyOffsetCorrection();
        });
        if (change === 'prepend') expect(scrollBy).toHaveBeenCalledWith(288);
        else expect(scrollBy).not.toHaveBeenCalled();
        expect(anchorScreenY()).toBe(initialScreenY - movement);
        await act(() => {
          expect(
            hook.result.current.acceptScrollOffset(screenOffset, 2, manager.getMaxScrollOffset(), nativeAnchor.stamp())
          ).toBe(true);
          manager.updateScrollOffset(screenOffset);
          hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        });
        expect(manager.getAbsoluteLastScrollOffset()).toBe(screenOffset);
        expect(anchorScreenY()).toBe(initialScreenY - movement);
        const reachedKey =
          change === 'replace-control' ? anchorKey : manager.getDataKey(manager.computeVisibleIndices().startIndex);
        const reachedScreenY = () =>
          manager.getLayout(data.findIndex((item) => item.key === reachedKey)).y - screenOffset;
        const beforeGrowth = reachedScreenY();
        data[
          data.findIndex((item) => item.key === (change === 'replace-control' ? 'new-window-row' : 'reply-32'))
        ].height += 80;
        await act(() => {
          measure();
          hook.result.current.applyOffsetCorrection();
        });
        expect(reachedScreenY()).toBe(beforeGrowth);
      } finally {
        await hook.unmount();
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
      const { manager, measure, updateRows, mount } = measuredReplyList(
        () => data,
        (item) => item.key !== 'controls' && item.key !== 'window-start',
        800,
        firstItemOffset
      );
      manager.isFirstPaintOnUiComplete = true;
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
    'reply',
    'replyControls',
    'replyWindowStart',
    'topicContent',
    'controls-only',
    'default-policy',
    'prepended-content-resize',
    'native-offset-rounding',
    'reader-scroll',
    'native-ack-order',
    'drag-delayed-native-offset',
    'momentum-delayed-native-offset',
    'drag-delayed-native-ack',
    'momentum-delayed-native-ack',
    'drag-delayed-native-takeover',
    'idle-delayed-native-offset',
    'imperative-offset',
    'animated-offset',
    'interrupted-momentum',
    'footer-padding',
    'begin-drag-native-offset',
    'prepend-before-layout-old-offset',
    'prepend-before-apply-old-offset',
    'prepend-before-apply-reader-movement',
    'prepend-before-apply-new-drag',
    'prepend-before-apply-command',
    'prepend-before-apply-correction-ack',
    'append-zero-diff-settlement',
    'zero-distance'
  ])('keeps only eligible visible content through prepend and height changes (%s)', async (firstVisibleType) => {
    const retainsWindowStart =
      firstVisibleType.startsWith('prepend-before-') || firstVisibleType === 'append-zero-diff-settlement';
    const anchorTopic: TopicDetail = {
      ...topic,
      contentHtml:
        firstVisibleType === 'topicContent' ? `<p>${'opening '.repeat(700)}</p><p>tail</p>` : topic.contentHtml
    };
    const earlierReply: Reply = createTestReply(0, 'earlier', '<p>earlier</p>', {
      commentId: 999,
      createdAt: '2026-08-05T00:00:00.000Z'
    });
    const view = await renderTopic({
      location: { kind: 'opening' },
      replyHasPrevious: true,
      selectedTopic: topic,
      topicDetail: anchorTopic
    });
    let prefixExpansion = 0;
    let earlierExpansion = 0;
    const measureRows = () => {
      let y = 0;
      return lastFlashListItemKeys.map((key, index) => {
        const height = (key === 'comment:999' ? 264 + earlierExpansion : 64) + (index === 0 ? prefixExpansion : 0);
        const layout = { x: 0, y, width: 320, height };
        y += height;
        return layout;
      });
    };
    let layouts = measureRows();
    const anchorIndex =
      firstVisibleType === 'topicContent'
        ? lastFlashListItemTypes.indexOf('topicContent') + 1
        : firstVisibleType === 'default-policy'
          ? lastFlashListItemTypes.indexOf('replyControls')
          : lastReplyListIndex(1);
    let anchorKey = lastFlashListItemKeys[anchorIndex];
    const startingIndex = [
      'replyControls',
      'replyWindowStart',
      'prepended-content-resize',
      'native-offset-rounding',
      'reader-scroll',
      'native-ack-order',
      'imperative-offset',
      'animated-offset',
      'interrupted-momentum'
    ].includes(firstVisibleType)
      ? lastFlashListItemTypes.indexOf(firstVisibleType === 'replyWindowStart' ? firstVisibleType : 'replyControls')
      : anchorIndex;
    let offset = layouts[startingIndex].y + 16;
    const footerHeight = firstVisibleType === 'footer-padding' ? 96 : 0;
    if (firstVisibleType === 'footer-padding') {
      offset = layouts.at(-1)!.y + layouts.at(-1)!.height - 160 + 48;
      anchorKey = lastFlashListItemKeys[layouts.findIndex((layout) => layout.y + layout.height > offset)];
    }
    let screenOffset = offset;
    let viewportHeight = 160;
    let nativeScrollDelta = 0;
    const scrollBy = jest.fn<(delta: number) => void>((delta) => {
      nativeScrollDelta += delta;
    });
    const anchorScreenY = () => layouts[lastFlashListItemKeys.indexOf(anchorKey)].y - screenOffset;
    let initialScreenY = anchorScreenY();
    const shouldAnchorItem = jest.fn(lastFlashListProps.maintainVisibleContentPosition.shouldAnchorItem);
    const manager = {
      get props() {
        return {
          data: lastFlashListProps.data,
          horizontal: false,
          maintainVisibleContentPosition: firstVisibleType === 'default-policy' ? undefined : { shouldAnchorItem }
        };
      },
      getDataLength: () => lastFlashListProps.data.length,
      getIsFirstLayoutComplete: () => true,
      hasStableDataKeys: () => true,
      shouldMaintainVisibleContentPosition: () => !lastFlashListProps.maintainVisibleContentPosition?.disabled,
      computeVisibleIndices: () => {
        const visible = layouts.flatMap((layout, index) =>
          layout.y + layout.height > offset && layout.y < offset + viewportHeight ? [index] : []
        );
        return { startIndex: visible[0] ?? -1, endIndex: visible.at(-1) ?? -1 };
      },
      getDataKey: (index: number) => lastFlashListItemKeys[index],
      getLayout: (index: number) => layouts[index],
      firstItemOffset: 0,
      getAbsoluteLastScrollOffset: () => offset,
      getLastScrollOffset: () => offset,
      getWindowSize: () => ({ width: 320, height: viewportHeight }),
      getMaxScrollOffset: () => Math.max(0, layouts.at(-1)!.y + layouts.at(-1)!.height - viewportHeight),
      updateScrollOffset: (value: number) => {
        offset = value;
      },
      animationOptimizationsEnabled: false,
      setOffsetProjectionEnabled: () => undefined
    };
    const { hook, nativeAnchor } = await mountReplyScroller(
      manager,
      {
        scrollTo: ({ y, animated }) => {
          if (!animated) screenOffset = y;
        }
      },
      scrollBy
    );
    const renderRows = (topicReplies: Reply[], replyHasPrevious = retainsWindowStart) =>
      view.rerender(
        <TopicFilterHarness
          location={{ kind: 'opening' }}
          replyHasPrevious={replyHasPrevious}
          selectedTopic={topic}
          topicDetail={anchorTopic}
          topicReplies={topicReplies}
        />
      );
    const rememberAnchor = () => hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
    const applyCorrection = () => hook.result.current.applyOffsetCorrection();
    const acceptOffset = (value: number, time: number, stamp = nativeAnchor.stamp()) =>
      hook.result.current.acceptScrollOffset(value, time, manager.getMaxScrollOffset(), stamp);
    function moveToEarlierReply() {
      anchorKey = 'comment:999';
      offset = screenOffset = layouts[lastFlashListItemKeys.indexOf(anchorKey)].y + 16;
      initialScreenY = -16;
    }
    function acknowledgeCorrection(time: number, stamp = nativeAnchor.stamp()) {
      expect(acceptOffset(screenOffset, time, stamp)).toBe(true);
      offset = screenOffset;
      rememberAnchor();
    }
    function rejectStaleLayout(distance: number, time: number) {
      const stale = nativeAnchor.stamp(0);
      expect(acceptOffset(offset - distance, time, stale)).toBe(false);
      expect(acceptOffset(offset + 0.001, time + 10, stale)).toBe(false);
    }
    rememberAnchor();
    expect(shouldAnchorItem.mock.calls.length).toBeLessThanOrEqual(3);
    if (firstVisibleType === 'controls-only') {
      offset = screenOffset = layouts[lastFlashListItemTypes.indexOf('replyControls')].y;
      viewportHeight = 63;
      shouldAnchorItem.mockClear();
      rememberAnchor();
      expect(shouldAnchorItem).toHaveBeenCalledTimes(1);
    }
    if (firstVisibleType === 'begin-drag-native-offset') {
      screenOffset -= 24;
      initialScreenY += 24;
      hook.result.current.beginScrollInteraction('drag', 1, screenOffset);
    }
    const delayedInteraction = firstVisibleType.startsWith('drag-delayed-')
      ? 'drag'
      : firstVisibleType.startsWith('momentum-delayed-')
        ? 'momentum'
        : firstVisibleType.startsWith('idle-delayed-')
          ? 'idle'
          : undefined;
    if (delayedInteraction) {
      expect(
        hook.result.current.beginScrollInteraction(
          delayedInteraction === 'idle' ? 'drag' : delayedInteraction,
          1,
          screenOffset,
          nativeAnchor.stamp(0)
        )
      ).toBe(true);
      if (delayedInteraction === 'idle') {
        expect(hook.result.current.endScrollInteraction('drag', 2)).toBe('sync');
      }
    }
    const settleCorrection = () => {
      layouts = measureRows();
      applyCorrection();
      screenOffset = Math.max(
        0,
        Math.min(manager.getMaxScrollOffset() + footerHeight, screenOffset + nativeScrollDelta)
      );
      nativeScrollDelta = 0;
      if (firstVisibleType !== 'native-ack-order') {
        hook.result.current.acceptScrollOffset(
          screenOffset,
          100,
          manager.getMaxScrollOffset() + footerHeight,
          nativeAnchor.stamp()
        );
      }
      if (firstVisibleType === 'footer-padding') expect(offset).toBe(screenOffset);
      offset = screenOffset;
      rememberAnchor();
      if (firstVisibleType !== 'controls-only') expect(anchorScreenY()).toBe(initialScreenY);
    };
    await renderRows([earlierReply, ...sourceReplies]);
    if (retainsWindowStart) {
      if (firstVisibleType !== 'prepend-before-layout-old-offset') layouts = measureRows();
      if (firstVisibleType === 'prepend-before-apply-command') {
        hook.result.current.handlerMethods.scrollToOffset({ offset: 0, animated: false });
        rememberAnchor();
        applyCorrection();
        expect(scrollBy).not.toHaveBeenCalled();
        expect(offset).toBe(0);
        expect(screenOffset).toBe(0);
        return;
      }
      if (firstVisibleType === 'prepend-before-apply-correction-ack') {
        applyCorrection();
        expect(nativeScrollDelta).toBe(264);
        screenOffset += nativeScrollDelta - 10;
        nativeScrollDelta = 0;
        initialScreenY += 10;
        await renderRows([{ ...earlierReply, commentId: 998, floor: -1 }, earlierReply, ...sourceReplies], true);
        layouts = measureRows();
        acknowledgeCorrection(1);
        applyCorrection();
        screenOffset += nativeScrollDelta;
        nativeScrollDelta = 0;
        acknowledgeCorrection(2);
        expect(anchorScreenY()).toBe(initialScreenY);
        expect(scrollBy.mock.calls).toEqual([[264], [64]]);
        return;
      }
      if (
        firstVisibleType === 'prepend-before-apply-reader-movement' ||
        firstVisibleType === 'prepend-before-apply-new-drag'
      ) {
        screenOffset -= 10;
        initialScreenY += 10;
      }
      if (firstVisibleType === 'prepend-before-apply-new-drag') {
        expect(hook.result.current.beginScrollInteraction('drag', 1, screenOffset, nativeAnchor.stamp(0))).toBe(true);
      } else {
        acknowledgeCorrection(1, nativeAnchor.stamp(0));
      }
    }
    function checkDelayedInteraction() {
      let nativeCorrectionOffset = 0;
      let mountedRequestId = 0;
      let timestamp = 3;
      function mountCorrection() {
        screenOffset += nativeScrollDelta;
        nativeCorrectionOffset += nativeScrollDelta;
        mountedRequestId = nativeAnchor.requestId;
        nativeScrollDelta = 0;
      }
      const nativeScroll = (value: number, timestamp: number, requestId = mountedRequestId) => {
        const accepted = acceptOffset(value, timestamp, nativeAnchor.stamp(requestId));
        if (accepted) {
          manager.updateScrollOffset(value);
          rememberAnchor();
        }
        return accepted;
      };
      layouts = measureRows();
      applyCorrection();
      expect(nativeScrollDelta).toBe(200);
      screenOffset -= 10;
      initialScreenY += 10;
      const oldNativeOffset = screenOffset;
      if (firstVisibleType.endsWith('-ack')) {
        mountCorrection();
      }
      if (firstVisibleType.endsWith('-takeover')) {
        expect(hook.result.current.beginScrollInteraction('drag', 2, screenOffset, nativeAnchor.stamp(0))).toBe(true);
      }
      expect(nativeScroll(oldNativeOffset, timestamp++, 0)).toBe(false);

      earlierExpansion = 60;
      layouts = measureRows();
      applyCorrection();
      mountCorrection();
      expect(nativeScroll(screenOffset, timestamp++)).toBe(true);
      expect(anchorScreenY()).toBe(initialScreenY);
      expect(nativeCorrectionOffset).toBe(260);

      for (const expansion of [100, -40]) {
        earlierExpansion = expansion;
        layouts = measureRows();
        applyCorrection();
        expect(nativeScroll(screenOffset, timestamp++)).toBe(false);
        mountCorrection();
        expect(nativeScroll(screenOffset, timestamp++)).toBe(true);
        expect(hook.result.current.getPendingScroll()).toBeUndefined();
        expect(anchorScreenY()).toBe(initialScreenY);
      }

      // Reader movement remains accepted when its correction ACK includes earlier movement.
      anchorKey = 'comment:999';
      screenOffset = layouts[lastFlashListItemKeys.indexOf(anchorKey)].y + 16;
      expect(nativeScroll(screenOffset, timestamp++)).toBe(true);
      initialScreenY = anchorScreenY();
      earlierExpansion = 100;
      layouts = measureRows();
      applyCorrection();
      expect(nativeScrollDelta).toBe(0);
      expect(anchorScreenY()).toBe(initialScreenY);

      // A new drag can immediately take over the newly inserted comment.
      screenOffset = layouts[lastFlashListItemKeys.indexOf(anchorKey)].y + 16;
      expect(
        hook.result.current.beginScrollInteraction(
          'drag',
          timestamp++,
          screenOffset,
          nativeAnchor.stamp(mountedRequestId)
        )
      ).toBe(true);
      expect(nativeScroll(screenOffset - 12, timestamp++)).toBe(true);
      screenOffset -= 12;
      initialScreenY = anchorScreenY();
      prefixExpansion = 60;
      layouts = measureRows();
      applyCorrection();
      screenOffset += nativeScrollDelta;
      mountedRequestId = nativeAnchor.requestId;
      nativeScrollDelta = 0;
      expect(nativeScroll(screenOffset, timestamp++)).toBe(true);
      expect(anchorScreenY()).toBe(initialScreenY);
      expect(hook.result.current.endScrollInteraction('drag', timestamp)).toBe('sync');
    }
    if (delayedInteraction) return checkDelayedInteraction();
    settleCorrection();
    if (firstVisibleType === 'append-zero-diff-settlement') {
      await renderRows([earlierReply, ...sourceReplies, { ...earlierReply, commentId: 1000, floor: 4 }], true);
      layouts = measureRows();
      rememberAnchor();
      applyCorrection();
      expect(nativeScrollDelta).toBe(0);
      moveToEarlierReply();
      rememberAnchor();
      earlierExpansion = 60;
      settleCorrection();
      expect(scrollBy.mock.calls).toEqual([[264]]);
      return;
    }
    if (firstVisibleType === 'imperative-offset' || firstVisibleType === 'animated-offset') {
      hook.result.current.handlerMethods.scrollToOffset({
        offset: 0,
        animated: firstVisibleType === 'animated-offset'
      });
      rememberAnchor();
      prefixExpansion = 60;
      layouts = measureRows();
      scrollBy.mockClear();
      applyCorrection();
      expect(scrollBy).not.toHaveBeenCalled();
      if (firstVisibleType === 'imperative-offset') {
        expect(screenOffset).toBe(0);
        expect(offset).toBe(0);
      } else {
        expect(acceptOffset(100, 401)).toBe(true);
        offset = screenOffset = 100;
        rememberAnchor();
        prefixExpansion = 100;
        layouts = measureRows();
        applyCorrection();
        expect(scrollBy).not.toHaveBeenCalled();
        expect(acceptOffset(0, 402)).toBe(true);
        offset = screenOffset = 0;
        rememberAnchor();
      }
      return;
    }
    if (firstVisibleType === 'interrupted-momentum') {
      expect(hook.result.current.beginScrollInteraction('momentum', 200, screenOffset, nativeAnchor.stamp())).toBe(
        true
      );
      expect(hook.result.current.beginScrollInteraction('drag', 300, screenOffset, nativeAnchor.stamp())).toBe(true);
      rememberAnchor();
      // Android cancels the old fling after BeginDrag and emits its End with a newer timestamp.
      expect(hook.result.current.endScrollInteraction('momentum', 301)).toBe('ignore');
      expect(hook.result.current.endScrollInteraction('drag', 299)).toBe('ignore');
      expect(hook.result.current.beginScrollInteraction('momentum', 302)).toBe(false);
      prefixExpansion = 60;
      settleCorrection();
      expect(acceptOffset(offset + 32, 303)).toBe(true);
      expect(hook.result.current.endScrollInteraction('drag', 304)).toBe('sync');
      return;
    }
    if (firstVisibleType === 'zero-distance') {
      hook.result.current.acceptScrollOffset(offset, 100, manager.getMaxScrollOffset());
      hook.result.current.handlerMethods.scrollToOffset({ offset, animated: true });
      rememberAnchor();
    }
    if (
      ['prepended-content-resize', 'native-offset-rounding', 'reader-scroll', 'native-ack-order'].includes(
        firstVisibleType
      )
    ) {
      if (firstVisibleType === 'native-ack-order') rejectStaleLayout(200, 10);
      if (firstVisibleType === 'native-offset-rounding') {
        offset += 0.001;
        rememberAnchor();
      }
      if (firstVisibleType === 'reader-scroll') {
        moveToEarlierReply();
      }
      earlierExpansion = 60;
      settleCorrection();
      if (firstVisibleType === 'native-ack-order') rejectStaleLayout(60, 170);
      earlierExpansion = -40;
      settleCorrection();
      if (firstVisibleType === 'native-ack-order') {
        const currentLayout = nativeAnchor.stamp();
        hook.result.current.beginScrollInteraction('drag', 300, screenOffset, currentLayout);
        expect(acceptOffset(offset - 100, 299, currentLayout)).toBe(false);
        moveToEarlierReply();
        expect(acceptOffset(offset, 301, currentLayout)).toBe(true);
        rememberAnchor();
        expect(hook.result.current.endScrollInteraction('drag', 299)).toBe('ignore');
        expect(hook.result.current.beginScrollInteraction('drag', 298)).toBe(false);
        expect(hook.result.current.endScrollInteraction('drag', 302)).toBe('sync');
        earlierExpansion = 80;
        settleCorrection();
      }
      return;
    }
    await renderRows([earlierReply, ...sourceReplies]);
    prefixExpansion = 60;
    settleCorrection();
    prefixExpansion = 100;
    settleCorrection();
    expect(lastFlashListItemKeys).toContain(anchorKey);
    expect(scrollBy.mock.calls).toEqual(
      firstVisibleType === 'controls-only'
        ? []
        : firstVisibleType === 'topicContent' || firstVisibleType === 'default-policy'
          ? [[60], [40]]
          : [[retainsWindowStart ? 264 : 200], [60], [40]]
    );
  });

  it('toggles the local favorite for the current topic and reflects the updated state', async () => {
    const onToggleFavorite = jest.fn<() => void>();
    const view = await renderTopic({ onToggleFavorite });

    await fireEvent.press(view.getByLabelText('收藏到本机'));
    expect(onToggleFavorite).toHaveBeenCalledTimes(1);

    await view.rerender(<TopicFilterHarness topicFavorite onToggleFavorite={onToggleFavorite} />);
    expect(view.getByLabelText('已收藏到本机')).toBeTruthy();
  });

  it('exposes the confirmed yaohuo favorite as a selected cancel action', async () => {
    const onYaohuoFavorite = jest.fn<() => void>();
    const yaohuoTopic: TopicDetail = {
      ...topic,
      source: 'yaohuo',
      id: '123',
      url: 'https://www.yaohuo.me/bbs-123.html',
      bookmarked: true,
      bookmarkId: 987
    };
    const view = await renderTopic({ canUseYaohuoActions: true, onYaohuoFavorite, topicDetail: yaohuoTopic });

    const cancelButton = view.getByLabelText('取消收藏');
    expect(cancelButton.props.accessibilityState.selected).toBe(true);
    expect(cancelButton.props.testID).toBe('detail-action-favorite');
    expect(view.getByText('收藏')).toBeTruthy();
    await fireEvent.press(cancelButton);
    expect(onYaohuoFavorite).toHaveBeenCalledTimes(1);

    const unfavoritedYaohuoTopic: TopicDetail = {
      ...yaohuoTopic,
      bookmarked: false,
      bookmarkId: undefined
    };
    await view.rerender(
      <TopicFilterHarness
        canUseYaohuoActions
        onYaohuoFavorite={onYaohuoFavorite}
        topicDetail={unfavoritedYaohuoTopic}
      />
    );
    expect(view.getByLabelText('收藏').props.accessibilityState.selected).toBe(false);
  });

  it('disables the yaohuo favorite action while its original state is unknown', async () => {
    const onYaohuoFavorite = jest.fn<() => void>();
    const yaohuoTopic: TopicDetail = {
      ...topic,
      source: 'yaohuo',
      id: '123',
      url: 'https://www.yaohuo.me/bbs-123.html'
    };
    const view = await renderTopic({ canUseYaohuoActions: true, onYaohuoFavorite, topicDetail: yaohuoTopic });

    const unknownButton = view.getByLabelText('收藏状态未加载');
    expect(unknownButton.props.accessibilityState.disabled).toBe(true);
    expect(view.getByText('状态未知')).toBeTruthy();
    await fireEvent.press(unknownButton);
    expect(onYaohuoFavorite).not.toHaveBeenCalled();
  });

  it('updates the yaohuo favorite button without replacing the topic layout detail', async () => {
    const onYaohuoFavorite = jest.fn<() => void>();
    const unfavoritedTopic: TopicDetail = {
      ...topic,
      source: 'yaohuo',
      id: '123',
      url: 'https://www.yaohuo.me/bbs-123.html',
      bookmarked: false
    };
    const view = await renderTopic({
      canUseYaohuoActions: true,
      onYaohuoFavorite,
      topicDetail: unfavoritedTopic,
      yaohuoVisualBookmarked: false
    });

    await fireEvent.press(view.getByLabelText('收藏'));
    expect(onYaohuoFavorite).toHaveBeenCalledTimes(1);
    await view.rerender(
      <TopicFilterHarness
        canUseYaohuoActions
        onYaohuoFavorite={onYaohuoFavorite}
        topicDetail={unfavoritedTopic}
        yaohuoVisualBookmarked
      />
    );

    expect(view.getByLabelText('取消收藏').props.accessibilityState.selected).toBe(true);
  });

  it('keeps HTML rendering inputs stable for yaohuo favorite and cancel confirmations', async () => {
    const unbookmarkedTopic: TopicDetail = {
      ...topic,
      source: 'yaohuo',
      id: '123',
      url: 'https://www.yaohuo.me/bbs-123.html',
      bookmarked: false
    };
    const onRender = jest.fn<(renderers: object, rendererProps: object) => void>();
    const view = await render(
      <HtmlRendererIdentityHarness
        onRender={onRender}
        selectedTopic={unbookmarkedTopic}
        topicDetail={unbookmarkedTopic}
      />
    );
    const initialRenderers = onRender.mock.calls.at(-1)?.[0];
    const initialRendererProps = onRender.mock.calls.at(-1)?.[1];

    const bookmarkedTopic: TopicDetail = { ...unbookmarkedTopic, bookmarked: true, bookmarkId: 987 };
    await view.rerender(
      <HtmlRendererIdentityHarness
        onRender={onRender}
        selectedTopic={unbookmarkedTopic}
        topicDetail={bookmarkedTopic}
      />
    );

    expect(onRender.mock.calls.at(-1)?.[0]).toBe(initialRenderers);
    expect(onRender.mock.calls.at(-1)?.[1]).toBe(initialRendererProps);

    await view.rerender(
      <HtmlRendererIdentityHarness
        onRender={onRender}
        selectedTopic={unbookmarkedTopic}
        topicDetail={{ ...bookmarkedTopic, bookmarked: false, bookmarkId: undefined }}
      />
    );

    expect(onRender.mock.calls.at(-1)?.[0]).toBe(initialRenderers);
    expect(onRender.mock.calls.at(-1)?.[1]).toBe(initialRendererProps);
  });

  it('exposes independent reply ordering without reversing the rendered array locally', async () => {
    const view = await renderTopic();

    expect(view.getByLabelText('回复排序，当前正序')).toBeTruthy();
    expect(view.queryByLabelText('倒序')).toBeNull();
    await fireEvent.press(view.getByLabelText('回复排序，当前正序'));
    expect(view.getByLabelText('正序').props.accessibilityState.selected).toBe(true);
    await fireEvent.press(view.getByLabelText('倒序'));
    expect(view.getByTestId('active-order').props.children).toBe('newest');
    expect(view.getByLabelText('回复排序，当前倒序')).toBeTruthy();
    expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual([
      'reply-1-alice',
      'reply-2-bob',
      'reply-3-alice'
    ]);
  });

  it.each([
    ['topic actions', '更多操作', '关闭更多操作'],
    ['reply ordering', '回复排序，当前倒序', '关闭回复排序菜单']
  ])('dismisses %s on route inactivity without changing retained reading state', async (_menu, trigger, dismiss) => {
    const view = await renderTopic();
    await fireEvent.press(view.getByLabelText('只看楼主'));
    await showNewestRepliesFirst(view);
    await fireEvent.press(view.getByLabelText(trigger));
    expect(view.getByLabelText(dismiss)).toBeTruthy();
    const scrollCalls = [mockScrollToIndex.mock.calls.length, mockScrollToOffset.mock.calls.length];

    await view.rerender(<TopicFilterHarness active={false} />);
    await view.rerender(<TopicFilterHarness />);

    expect(view.queryByLabelText(dismiss)).toBeNull();
    expectLabels(view, '只看楼主，已选择', '回复排序，当前倒序');
    expect(view.getByTestId('active-filter').props.children).toBe('author');
    expect(view.getByTestId('active-order').props.children).toBe('newest');
    expect([mockScrollToIndex.mock.calls.length, mockScrollToOffset.mock.calls.length]).toEqual(scrollCalls);
    await fireEvent.press(view.getByLabelText(trigger));
    expect(view.getByLabelText(dismiss)).toBeTruthy();
  });

  it('shows newest-tail loading and a reply-level retry without stale replies', async () => {
    const onRetryReplies = jest.fn();
    const view = await renderTopic({ onRetryReplies, repliesLoading: true, topicReplies: [] });

    await showNewestRepliesFirst(view);
    expect(view.getByTestId('topic-detail-loaded')).toBeVisible();
    expect(view.getByTestId('content-loading-placeholder')).toHaveProp('accessibilityLabel', '正在读取最新回复');
    expect(view.queryByText('正在读取最新回复')).toBeNull();
    expect(view.queryAllByText(/^reply-/)).toHaveLength(0);

    await view.rerender(
      <TopicFilterHarness
        onRetryReplies={onRetryReplies}
        repliesError={{ kind: 'ordinary', message: '无法确认最新回复窗口', retryable: true }}
        topicReplies={[]}
      />
    );
    expect(view.getByText('无法确认最新回复窗口')).toBeTruthy();
    await fireEvent.press(view.getByText('重试评论'));
    expect(onRetryReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps a full-window refresh error visible above trusted replies', async () => {
    const onRetryReplies = jest.fn();
    const view = await renderTopic({
      onRetryReplies,
      repliesError: { kind: 'ordinary', message: '回复总数已变化，请重试', retryable: true }
    });

    expect(view.getAllByText(/^reply-/)).toHaveLength(3);
    expect(view.getByText('回复总数已变化，请重试')).toBeTruthy();
    await fireEvent.press(view.getByText('重试评论'));
    expect(onRetryReplies).toHaveBeenLastCalledWith(undefined);

    await view.rerender(
      <TopicFilterHarness repliesError={{ kind: 'ordinary', message: '回复总数仍不一致', retryable: false }} />
    );
    expect(view.getByText('回复总数仍不一致')).toBeTruthy();
    expect(view.queryByText('重试评论')).toBeNull();
  });

  it('keeps an adjacent-window failure visible at its exact retry edge', async () => {
    const onLoadMoreReplies = jest.fn<() => void>();
    const onLoadPreviousReplies = jest.fn<() => void>();
    const onRetryReplies = jest.fn();
    const startError = { kind: 'ordinary' as const, message: '无法确认更早回复窗口', retryable: true };
    const endError = { kind: 'ordinary' as const, message: '无法确认更多回复窗口', retryable: true };
    const view = await renderTopic({
      onLoadMoreReplies,
      onLoadPreviousReplies,
      onRetryReplies,
      replyHasMore: true,
      replyHasPrevious: true,
      replyStartError: startError
    });

    expect(view.getByText('无法确认更早回复窗口')).toBeTruthy();
    expect(view.queryByLabelText('加载更早回复')).toBeNull();
    const startItem = (lastFlashListProps.data as { type: string }[]).find((item) => item.type === 'replyWindowStart');
    const boundaryY = lastFlashListItemTypes.indexOf('replyWindowStart') * 200;
    mockGetLayout.mockImplementation((index: number) => ({ x: 0, y: index * 200, width: 320, height: 200 }));
    await act(async () => {
      lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(boundaryY + 400));
      lastFlashListProps.onViewableItemsChanged({ viewableItems: [{ isViewable: true, item: startItem }] });
      lastFlashListProps.onScroll(replyListScrollEvent(boundaryY + 350));
    });
    expect(onLoadPreviousReplies).not.toHaveBeenCalled();
    await act(async () => {
      lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(8900));
      lastFlashListProps.onScroll(replyListScrollEvent(9000));
    });
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByText('重试评论'));
    expect(onRetryReplies).toHaveBeenLastCalledWith('start');

    await view.rerender(
      <TopicFilterHarness
        onLoadMoreReplies={onLoadMoreReplies}
        onLoadPreviousReplies={onLoadPreviousReplies}
        onRetryReplies={onRetryReplies}
        replyEndError={endError}
        replyHasMore
        replyHasPrevious
      />
    );
    expect(view.getByText('无法确认更多回复窗口')).toBeTruthy();
    expect(view.queryByLabelText('加载更多回复')).toBeNull();
    await act(async () => {
      lastFlashListProps.onViewableItemsChanged({ viewableItems: [] });
      lastFlashListProps.onScrollBeginDrag(replyListScrollEvent(8900));
      lastFlashListProps.onScroll(replyListScrollEvent(9000));
    });
    expect(onLoadMoreReplies).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByText('重试评论'));
    expect(onRetryReplies).toHaveBeenLastCalledWith('end');

    await view.rerender(
      <TopicFilterHarness
        onRetryReplies={onRetryReplies}
        replyEndError={endError}
        replyHasMore
        replyHasPrevious
        replyStartError={startError}
      />
    );
    expect(view.getAllByText('重试评论')).toHaveLength(2);
  });

  it('keeps independent root and edge failures reachable when their text matches', async () => {
    const onRetryReplies = jest.fn();
    const error = { kind: 'ordinary' as const, message: 'offline', retryable: true };
    const view = await renderTopic({ onRetryReplies, repliesError: error, replyEndError: error, replyHasMore: true });

    expect(view.getAllByText('offline')).toHaveLength(2);
    const retries = view.getAllByText('重试评论');
    await fireEvent.press(retries[0]);
    await fireEvent.press(retries[1]);
    expect(onRetryReplies.mock.calls).toEqual([[undefined], ['end']]);
  });

  it('updates visible replies for every filter and comment query', async () => {
    const view = await renderTopic();

    expect(view.getByText('3 条')).toBeTruthy();
    expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual([
      'reply-1-alice',
      'reply-2-bob',
      'reply-3-alice'
    ]);

    await fireEvent.press(view.getByLabelText('只看楼主'));
    await showNewestRepliesFirst(view);
    expectLabels(view, '只看楼主，已选择', '回复排序，当前倒序');
    expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual(['reply-1-alice', 'reply-3-alice']);
    expect(view.getByText('2 条')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('只看带图'));
    expect(view.getByLabelText('只看带图，已选择')).toBeTruthy();
    expectTexts(view, 'reply-2-bob', '1 条');

    await fireEvent.press(view.getByLabelText('全部'));
    await fireEvent.changeText(view.getByLabelText('评论内查找'), 'needle');
    expect(view.getAllByText(/^reply-/).map((node) => node.props.children)).toEqual(['reply-2-bob', 'reply-3-alice']);
    expect(view.getByText('2 条')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('清空查找'));
    expect(view.getByText('3 条')).toBeTruthy();
  });

  it('keeps the count aligned with the debounced result while a cleared query settles', async () => {
    const view = await renderTopic({ filteredCommentQuery: 'needle' });

    expect(view.getAllByText(/^reply-/)).toHaveLength(2);
    expect(view.getByText('2 条')).toBeTruthy();

    await view.rerender(<TopicFilterHarness filteredCommentQuery="first" />);
    expect(view.getAllByText(/^reply-/)).toHaveLength(1);
    expect(view.getByText('1 条')).toBeTruthy();
  });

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
      canUseLinuxDoActions: true,
      topicDetail: incompleteTopic,
      onDiscourseBookmark,
      decisionForOverride: (request) =>
        request.action === 'bookmark' ? { allowed: true, reason: 'verify' } : { allowed: true, reason: 'allowed' }
    });
    expect(view.getByText('收藏待核对')).toBeTruthy();
    expect(view.queryByText('收藏')).toBeNull();
    const verifyButton = view.getByLabelText('核对收藏状态');
    await fireEvent.press(verifyButton);
    expect(onDiscourseBookmark).toHaveBeenCalledTimes(1);

    const unbookmarkedTopic: TopicDetail = { ...incompleteTopic, bookmarked: false, bookmarkId: undefined };
    await view.rerender(
      <TopicFilterHarness
        canUseLinuxDoActions
        topicDetail={unbookmarkedTopic}
        onDiscourseBookmark={onDiscourseBookmark}
        decisionForOverride={() => ({ allowed: true, reason: 'allowed' })}
      />
    );
    expect(view.getByLabelText('收藏')).toBeTruthy();
    expect(view.queryByText('收藏待核对')).toBeNull();

    const validTopic: TopicDetail = { ...incompleteTopic, bookmarked: true, bookmarkId: 777 };
    await view.rerender(
      <TopicFilterHarness
        canUseLinuxDoActions
        topicDetail={validTopic}
        onDiscourseBookmark={onDiscourseBookmark}
        decisionForOverride={() => ({ allowed: true, reason: 'allowed' })}
      />
    );
    expect(view.getByLabelText('取消收藏')).toBeTruthy();
    expect(view.queryByText('收藏待核对')).toBeNull();
  });
});
