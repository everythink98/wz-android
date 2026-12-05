import { nativeHostMocks } from '../nativeHostMocks';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, within } from '../render';
import React, { useMemo, useState } from 'react';
import { Alert, Dimensions, Platform, StyleSheet, View, type ViewInstance } from 'react-native';
import type { LibraryTab } from '@/domain/forum/feed';
import { createEmptyReaderData, type FollowedUserRecord, type TopicRecord } from '@/domain/reader/readerData';
import { LibraryScreen } from '@/features/library/LibraryScreen';
import { allLibraryFilters, resolveLibraryFilters } from '@/features/library/model/libraryFilters';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import type { Category, Topic, UserProfile, UserReference } from '@/domain/forum/models';
import type { Source } from '@/domain/forum/sourceCatalog';
import { PillRail } from '@/ui/controls/SelectionControls';
import { renderHook } from '@testing-library/react-native';
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { createNativeScrollAnchor } from '../shared/nativeScrollAnchor';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import type { LibraryListItem } from '@/features/library/libraryScreenItems';

let mockFlashListMountCount = 0;
let mockFlashListUnmountCount = 0;
const mockFlashListRenders: { data: unknown[]; dataLength: number; positionEnabled: boolean; testID?: string }[] = [];
const mockFlashListOnLoadByData = new Map<unknown[], (info: { elapsedTimeInMs: number }) => void>();
const mockFlashListScrollToOffset = jest.fn<(options: { animated: boolean; offset: number }) => void>();

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const { RecyclerViewManager } =
    require('@shopify/flash-list/dist/recyclerview/RecyclerViewManager') as typeof import('@shopify/flash-list/dist/recyclerview/RecyclerViewManager');
  const { ScrollAnchor } =
    require('@shopify/flash-list/dist/recyclerview/components/ScrollAnchor') as typeof import('@shopify/flash-list/dist/recyclerview/components/ScrollAnchor');
  return {
    FlashList: ReactModule.forwardRef(function FlashList(
      {
        data = [],
        contentContainerStyle,
        drawDistance,
        keyExtractor,
        ListEmptyComponent,
        ListHeaderComponent,
        maintainVisibleContentPosition,
        onLoad,
        renderItem,
        staggerInitialLayout,
        testID
      }: {
        data?: unknown[];
        contentContainerStyle?: React.ComponentProps<typeof NativeView>['style'];
        drawDistance?: number;
        keyExtractor?: (item: unknown, index: number) => string;
        ListEmptyComponent?: React.ReactNode;
        ListHeaderComponent?: React.ReactNode;
        maintainVisibleContentPosition?: { disabled?: boolean };
        onLoad?: (info: { elapsedTimeInMs: number }) => void;
        renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
        staggerInitialLayout?: boolean;
        testID?: string;
      },
      ref: React.ForwardedRef<{ scrollToOffset: (options: { animated: boolean; offset: number }) => void }>
    ) {
      const managerProps = {
        data,
        keyExtractor,
        maintainVisibleContentPosition,
        renderItem
      } as unknown as ConstructorParameters<typeof RecyclerViewManager>[0];
      const [manager] = ReactModule.useState(() => new RecyclerViewManager(managerProps));
      manager.updateProps(managerProps);
      const anchorRef = ReactModule.useRef(null);
      ReactModule.useState(() => {
        mockFlashListMountCount += 1;
        return undefined;
      });
      ReactModule.useEffect(
        () => () => {
          mockFlashListUnmountCount += 1;
          manager.dispose();
        },
        [manager]
      );
      mockFlashListRenders.push({
        data,
        dataLength: data.length,
        positionEnabled: !maintainVisibleContentPosition?.disabled,
        testID
      });
      if (onLoad) mockFlashListOnLoadByData.set(data, onLoad);
      ReactModule.useImperativeHandle(ref, () => ({ scrollToOffset: mockFlashListScrollToOffset }));
      return ReactModule.createElement(
        NativeView,
        {
          contentContainerStyle,
          drawDistance,
          maintainVisibleContentPosition,
          staggerInitialLayout,
          testID
        } as React.ComponentProps<typeof NativeView>,
        manager.shouldMaintainVisibleContentPosition()
          ? ReactModule.createElement(
              NativeView,
              { testID: `${testID}-native-anchor` },
              ReactModule.createElement(ScrollAnchor, {
                horizontal: false,
                scrollAnchorRef: anchorRef,
                onCommit: () => undefined
              })
            )
          : null,
        ListHeaderComponent,
        ...data.map((item, index) =>
          ReactModule.createElement(
            NativeView,
            { key: keyExtractor?.(item, index) ?? index },
            renderItem?.({ item, index })
          )
        ),
        data.length ? null : ListEmptyComponent
      );
    })
  };
});

jest.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  Star: () => null,
  Trash2: () => null
}));

jest.mock('@/ui/topic/TopicCard', () => {
  const ReactModule = require('react') as typeof React;
  const {
    Pressable: NativePressable,
    Text: NativeText,
    View: NativeView
  } = require('react-native') as typeof import('react-native');
  return {
    ...jest.requireActual<typeof import('@/ui/topic/TopicCard')>('@/ui/topic/TopicCard'),
    TopicListCard: ({
      onOpenTopic,
      renderTrailingAction,
      testID,
      topic
    }: {
      onOpenTopic: (topic: Topic) => void;
      renderTrailingAction?: (topic: Topic) => React.ReactNode;
      testID?: string;
      topic: Topic;
    }) =>
      ReactModule.createElement(
        NativeView,
        null,
        ReactModule.createElement(
          NativePressable,
          { accessibilityRole: 'button', testID, onPress: () => onOpenTopic(topic) },
          ReactModule.createElement(NativeText, null, topic.title)
        ),
        renderTrailingAction?.(topic)
      )
  };
});

const readerData = createEmptyReaderData();
const topicStateIndex = createTopicListItemStateIndex(readerData);
const categories: Category[] = [
  { source: 'v2ex', id: 'qna', name: '问与答' },
  { source: 'v2ex', id: 'jobs', name: '酷工作' },
  { source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' }
];

function topic(source: Topic['source'], id: string, title: string, categoryId: string, category: string): Topic {
  return {
    source,
    id,
    title,
    author: 'author',
    categoryId,
    category,
    url: `https://example.com/${id}`,
    createdAt: '2026-07-14T00:00:00.000Z',
    replyCount: 0
  };
}

const records: TopicRecord[] = [
  { topic: topic('v2ex', '1', 'V2EX 问答主题', 'qna', '问与答'), savedAt: '2026-07-14T10:00:00.000Z' },
  { topic: topic('v2ex', '2', 'V2EX 工作主题', 'jobs', '酷工作'), savedAt: '2026-07-14T09:00:00.000Z' },
  { topic: topic('linuxdo', '3', 'linux.do 开发主题', '4', '开发调优'), savedAt: '2026-07-14T08:00:00.000Z' }
];
const followedUsers: FollowedUserRecord[] = [
  {
    user: {
      source: 'v2ex',
      id: 'neo',
      username: 'neo',
      displayName: 'Neo',
      url: 'https://www.v2ex.com/member/neo',
      topics: []
    },
    followedAt: '2026-07-14T00:00:00.000Z'
  },
  {
    user: {
      source: 'linuxdo',
      id: 'alice',
      username: 'alice',
      displayName: 'Alice',
      url: 'https://linux.do/u/alice',
      topics: []
    },
    followedAt: '2026-07-14T00:00:00.000Z'
  }
];
const noop = () => undefined;
const noopTopic = (_topic: Topic) => undefined;
const noopLibraryTopic = (_topic: Topic, _section: 'favorites' | 'history') => undefined;
const noopUserReference = (_user: UserReference) => undefined;
const noopUserProfile = (_user: UserProfile) => undefined;
const allTestSources: readonly Source[] = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'];

function LibraryHarness({
  active = true,
  initialTab = 'favorites',
  loaded = true,
  enabledSources = allTestSources,
  libraryCategories = categories,
  followedUsers: libraryUsers = followedUsers,
  favoriteRecords = records,
  historyRecords = records,
  onClearHistory = noop,
  onManageContentSources = noop,
  onOpenTopic = noopTopic,
  onOpenUser = noopUserReference,
  onRemove = noopLibraryTopic,
  onRemoveUser = noopUserProfile
}: {
  active?: boolean;
  initialTab?: LibraryTab;
  loaded?: boolean;
  enabledSources?: readonly Source[];
  libraryCategories?: Category[];
  followedUsers?: FollowedUserRecord[];
  favoriteRecords?: TopicRecord[];
  historyRecords?: TopicRecord[];
  onClearHistory?: () => void;
  onManageContentSources?: () => void;
  onOpenTopic?: (topic: Topic) => void;
  onOpenUser?: (user: UserReference) => void;
  onRemove?: (topic: Topic, section: 'favorites' | 'history') => void;
  onRemoveUser?: (user: UserProfile) => void;
} = {}) {
  const [libraryTab, setLibraryTab] = useState<LibraryTab>(initialTab);
  const [filters, setFilters] = useState(allLibraryFilters);
  const { source, category, categoryItems } = useMemo(
    () => resolveLibraryFilters(filters, enabledSources, libraryCategories, true),
    [filters, enabledSources, libraryCategories]
  );
  if (source !== filters.source || category !== filters.category) setFilters({ source, category });

  return (
    <View>
      <LibraryScreen
        active={active}
        loadingMore={false}
        sourceFilter={source}
        categoryFilter={category}
        onSourceFilter={(next) => setFilters({ source: next, category: 'all' })}
        onCategoryFilter={(next) => setFilters((current) => ({ ...current, category: next }))}
        historyCountToClear={
          historyRecords.some((record) => enabledSources.includes(record.topic.source)) ? historyRecords.length : 0
        }
        error={false}
        onRetry={noop}
        onLoadMore={noop}
        categoryItems={categoryItems}
        enabledSources={enabledSources}
        favoriteRecords={favoriteRecords}
        followedUsers={libraryUsers}
        historyRecords={historyRecords}
        libraryTab={libraryTab}
        loaded={loaded}
        topicStateIndex={topicStateIndex}
        onClearHistory={onClearHistory}
        onManageContentSources={onManageContentSources}
        onOpenTopic={onOpenTopic}
        onOpenUser={onOpenUser}
        onRemove={onRemove}
        onRemoveUser={onRemoveUser}
        onTabChange={(tab) => {
          setFilters(allLibraryFilters);
          setLibraryTab(tab);
        }}
      />
    </View>
  );
}

afterEach(() => {
  jest.restoreAllMocks();
});

beforeEach(() => {
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(() => 1);
  jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => undefined);
  jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => callback(40, 200, 180, 44));
});

describe('Library presentation', () => {
  it('regroups unchanged records when the visible page crosses local midnight', async () => {
    jest.useFakeTimers();
    try {
      const now = new Date(2026, 11, 2, 23, 59, 59);
      jest.setSystemTime(now);
      const saved = [{ ...records[0], savedAt: now.toISOString() }];
      const view = await render(<LibraryHarness favoriteRecords={saved} />);
      expect(view.getByText('今天')).toBeTruthy();
      await act(async () => {
        jest.advanceTimersByTime(1100);
      });
      expect(view.getByText('近 7 天')).toBeTruthy();
      expect(view.queryByText('今天')).toBeNull();
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts below the native header without reapplying status-bar or card side padding', async () => {
    const view = await render(<LibraryHarness />);
    expect(view.getByTestId('library-favorites-ready').props.contentContainerStyle).toEqual(
      expect.objectContaining({ paddingTop: 8, paddingHorizontal: 0 })
    );
  });

  it('omits the category slot and redundant counter row from the followed-user viewport', async () => {
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-tab-users'));
    const users = within(view.getByTestId('library-users-viewport'));
    expect(users.queryByTestId('library-category-menu-button', { includeHiddenElements: true })).toBeNull();
    expect(users.getByTestId('library-users-ready')).toBeTruthy();
  });

  it('does not publish a zero count while the collection is still loading', async () => {
    const view = await render(<LibraryHarness loaded={false} favoriteRecords={[]} />);
    const placeholder = view.getByRole('status', { name: '加载中', busy: true });
    expect(placeholder).toBeVisible();
    expect(placeholder.children).toHaveLength(3);
    expect(view.queryByText('加载中')).toBeNull();
    expect(view.queryByText('0 条')).toBeNull();
  });

  it('fills the Android history viewport with at most two extra rows in the opening window', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const view = await render(<LibraryHarness initialTab="history" />);
    const { drawDistance } = view.getByTestId('library-history-ready').props;
    const rows = Array.from({ length: 12 }, (_, index) => index);
    const props = { data: rows, drawDistance, renderItem: () => null };
    const manager = new RecyclerViewManager(props);
    manager.updateProps(props);
    manager.updateLayoutParams({ width: 360, height: 395 }, 0);
    manager.modifyChildrenLayout(
      rows.map((index) => ({ index, dimensions: { width: 360, height: 100 } })),
      rows.length
    );
    manager.updateScrollOffset(0);

    const visible = manager.computeVisibleIndices().toArray();
    const engaged = manager.getEngagedIndices().toArray();
    expect(visible).toEqual([0, 1, 2, 3]);
    expect(engaged).toEqual([0, 1, 2, 3, 4, 5]);
    manager.dispose();
  });

  it('paces a newly loaded Android history viewport and measures cached rows synchronously on reopen', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const cold = await render(<LibraryHarness initialTab="history" loaded={false} historyRecords={[]} />);
    await cold.rerender(<LibraryHarness initialTab="history" />);
    expect(cold.getByTestId('library-history-ready').props.staggerInitialLayout).toBe(true);
    await cold.unmount();

    const cached = await render(<LibraryHarness initialTab="history" />);
    expect(cached.getByTestId('library-history-ready').props.staggerInitialLayout).toBe(false);
    await cached.unmount();
  });

  it('distinguishes same-named categories across sources and in the selected summary', async () => {
    const view = await render(
      <LibraryHarness
        libraryCategories={[
          ...categories,
          { source: 'linuxdo', id: 'dev', name: 'Dev' },
          { source: 'nodeseek', id: 'dev', name: 'Dev' }
        ]}
      />
    );
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    expect(view.getByRole('menuitem', { name: '问与答' })).toBeTruthy();
    expect(view.getByRole('menuitem', { name: 'linux.do · Dev' })).toBeTruthy();
    await fireEvent.press(view.getByRole('menuitem', { name: 'NodeSeek · Dev' }));
    expect(view.getByLabelText('分类：NodeSeek · Dev')).toBeTruthy();

    await fireEvent.press(view.getByTestId('library-source-nodeseek'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: 'Dev' }));
    expect(view.getByLabelText('分类：Dev')).toBeTruthy();
  });

  it('shows the category menu only after its current anchor has been measured', async () => {
    const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
    jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => measurements.push(callback));
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));

    expect(measurements).toHaveLength(1);
    expect(view.queryByLabelText('关闭分类菜单')).toBeNull();
    expect(view.getByTestId('library-category-menu-button').props.accessibilityState.expanded).toBe(false);
    await act(async () => measurements[0](40, 200, 180, 44));

    expect(view.getByRole('menuitem', { name: '问与答' })).toBeTruthy();
    expect(view.getByLabelText('关闭分类菜单').parent?.children[1]).toHaveStyle({ left: 40, top: 248 });
    expect(view.getByTestId('library-category-menu-button').props.accessibilityState.expanded).toBe(true);
  });

  it.each([
    { width: 360, triggerX: 292, left: 172, menuWidth: 180 },
    { width: 168, triggerX: 100, left: 8, menuWidth: 152 }
  ])(
    'fits the category menu beside a right-side trigger in a $width dp viewport',
    async ({ width, triggerX, left, menuWidth }) => {
      jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height: 800, scale: 1, fontScale: 1 });
      jest
        .spyOn(nativeHostMocks.view, 'measureInWindow')
        .mockImplementation((callback) => callback(triggerX, 200, 52, 48));
      const view = await render(<LibraryHarness />);
      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      expect(view.getByLabelText('关闭分类菜单').parent?.children[1]).toHaveStyle({
        left,
        minWidth: menuWidth,
        maxWidth: menuWidth
      });
      await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));
      expect(view.getByLabelText('分类：问与答')).toBeTruthy();
      expect(view.queryByLabelText('关闭分类菜单')).toBeNull();
    }
  );

  it.each(['source', 'tab', 'inactive'] as const)(
    'ignores a delayed category measurement after the %s changes',
    async (change) => {
      const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
      jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => measurements.push(callback));
      const view = await render(<LibraryHarness />);
      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));

      if (change === 'source') await fireEvent.press(view.getByTestId('library-source-linuxdo'));
      else if (change === 'tab') await fireEvent.press(view.getByTestId('library-tab-history'));
      else await view.rerender(<LibraryHarness active={false} />);
      await act(async () => measurements[0](40, 200, 180, 44));
      if (change === 'inactive') await view.rerender(<LibraryHarness />);

      expect(view.queryByLabelText('关闭分类菜单')).toBeNull();
      expect(view.getByTestId('library-category-menu-button').props.accessibilityState.expanded).toBe(false);
    }
  );

  it('keeps the current menu placement when an earlier measurement finishes last', async () => {
    const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
    jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => measurements.push(callback));
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByTestId('library-source-linuxdo'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    expect(measurements).toHaveLength(2);

    await act(async () => measurements[1](70, 250, 180, 44));
    await act(async () => measurements[0](40, 200, 180, 44));

    expect(view.getByRole('menuitem', { name: '开发调优' })).toBeTruthy();
    expect(view.queryByRole('menuitem', { name: '问与答' })).toBeNull();
    expect(view.getByLabelText('关闭分类菜单').parent?.children[1]).toHaveStyle({ left: 70, top: 298 });
  });

  it('renders supplied collection pages and source rails in user order', async () => {
    const view = await render(<LibraryHarness enabledSources={['linuxdo']} favoriteRecords={[records[2]]} />);

    expect(
      view
        .getAllByRole('button')
        .map((button) => button.props.testID)
        .filter((testID) => String(testID).startsWith('library-source-'))
    ).toEqual(['library-source-all', 'library-source-linuxdo']);
    expect(view.queryByText('V2EX 问答主题')).toBeNull();
    expect(view.getByText('linux.do 开发主题')).toBeTruthy();

    await view.rerender(<LibraryHarness enabledSources={['v2ex', 'linuxdo']} />);
    expect(view.getByText('V2EX 问答主题')).toBeTruthy();
    expect(view.getByText('V2EX 工作主题')).toBeTruthy();
    expect(view.getByText('linux.do 开发主题')).toBeTruthy();

    await fireEvent.press(view.getByTestId('library-tab-users'));
    await view.rerender(<LibraryHarness enabledSources={['linuxdo']} followedUsers={[followedUsers[1]]} />);
    expect(view.queryByText('Neo')).toBeNull();
    expect(view.getByText('Alice')).toBeTruthy();
    await view.rerender(<LibraryHarness enabledSources={['linuxdo', 'v2ex']} />);
    expect(view.getByText('Neo')).toBeTruthy();
    expect(view.getByText('Alice')).toBeTruthy();
  });

  it('reorders the rail without changing selection, category or local data actions', async () => {
    const onClearHistory = jest.fn();
    const onRemove = jest.fn<(topic: Topic, section: 'favorites' | 'history') => void>();
    const onRemoveUser = jest.fn<(user: UserProfile) => void>();
    const view = await render(
      <LibraryHarness
        enabledSources={['v2ex', 'linuxdo']}
        onClearHistory={onClearHistory}
        onRemove={onRemove}
        onRemoveUser={onRemoveUser}
      />
    );
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));

    await view.rerender(
      <LibraryHarness
        enabledSources={['linuxdo', 'v2ex']}
        onClearHistory={onClearHistory}
        onRemove={onRemove}
        onRemoveUser={onRemoveUser}
      />
    );
    expect(view.getByTestId('library-source-v2ex').props.accessibilityState.selected).toBe(true);
    expect(view.getByLabelText('分类：问与答')).toBeTruthy();
    expect(
      view
        .getAllByRole('button')
        .map((button) => button.props.testID)
        .filter((testID) => String(testID).startsWith('library-source-'))
    ).toEqual(['library-source-all', 'library-source-linuxdo', 'library-source-v2ex']);
    expect(onClearHistory).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
    expect(onRemoveUser).not.toHaveBeenCalled();
  });

  it('resets unavailable source and category controls without restoring stale selections', async () => {
    const view = await render(<LibraryHarness enabledSources={['v2ex', 'linuxdo']} />);
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));
    expect(view.getByLabelText('分类：问与答')).toBeTruthy();

    await view.rerender(<LibraryHarness enabledSources={['linuxdo']} favoriteRecords={[records[2]]} />);
    expect(view.getByTestId('library-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.queryByTestId('library-source-v2ex')).toBeNull();
    expect(view.getByText('linux.do 开发主题')).toBeTruthy();
    expect(view.getByLabelText('分类：全部')).toBeTruthy();

    await view.rerender(<LibraryHarness enabledSources={['linuxdo', 'v2ex']} />);
    expect(view.getByTestId('library-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.getByText('V2EX 问答主题')).toBeTruthy();
    expect(view.getByText('V2EX 工作主题')).toBeTruthy();
  });

  it('shows management guidance with no destructive action when every source is disabled', async () => {
    const onClearHistory = jest.fn();
    const onManageContentSources = jest.fn();
    const onRemove = jest.fn<(topic: Topic) => void>();
    const onRemoveUser = jest.fn<(user: UserProfile) => void>();
    const view = await render(
      <LibraryHarness
        enabledSources={[]}
        favoriteRecords={[]}
        followedUsers={[]}
        historyRecords={[]}
        onClearHistory={onClearHistory}
        onManageContentSources={onManageContentSources}
        onRemove={onRemove}
        onRemoveUser={onRemoveUser}
      />
    );

    expect(
      view
        .getAllByRole('button')
        .map((button) => button.props.testID)
        .filter((testID) => String(testID).startsWith('library-source-'))
    ).toEqual(['library-source-all']);
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.getByTestId('recoverable-empty-state')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('管理内容源'));
    expect(onManageContentSources).toHaveBeenCalledTimes(1);
    expect(view.queryByText('V2EX 问答主题')).toBeNull();

    await fireEvent.press(view.getByTestId('library-tab-history'));
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.queryByLabelText('清空历史')).toBeNull();
    expect(onClearHistory).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
    expect(onRemoveUser).not.toHaveBeenCalled();
  });

  it('gives each tab one stable viewport while Library stays focused', async () => {
    mockFlashListMountCount = 0;
    const view = await render(<LibraryHarness />);

    expect(mockFlashListMountCount).toBe(1);
    await fireEvent.press(view.getByTestId('library-tab-users'));
    await fireEvent.press(view.getByTestId('library-tab-history'));
    await fireEvent.press(view.getByTestId('library-tab-favorites'));

    expect(mockFlashListMountCount).toBe(3);
  });

  it('mounts another collection only after selection and releases inactive viewports on blur', async () => {
    mockFlashListMountCount = 0;
    mockFlashListUnmountCount = 0;
    const view = await render(<LibraryHarness />);
    expect(mockFlashListMountCount).toBe(1);
    expect(view.queryByTestId('library-history-viewport', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByTestId('library-tab-history'));
    expect(mockFlashListMountCount).toBe(2);
    expect(view.queryByTestId('library-users-viewport', { includeHiddenElements: true })).toBeNull();
    await view.rerender(<LibraryHarness active={false} />);
    expect(mockFlashListUnmountCount).toBe(1);
    expect(view.queryByTestId('library-favorites-viewport', { includeHiddenElements: true })).toBeNull();
  });

  it('retains each populated dataset item array across tab switches', async () => {
    mockFlashListRenders.length = 0;
    const view = await render(<LibraryHarness />);
    const firstFavoriteData = mockFlashListRenders.find(
      (renderState) => renderState.testID === 'library-favorites-ready'
    )?.data;

    await fireEvent.press(view.getByTestId('library-tab-history'));
    const firstHistoryData = mockFlashListRenders.find(
      (renderState) => renderState.testID === 'library-history-ready'
    )?.data;
    await fireEvent.press(view.getByTestId('library-tab-favorites'));
    await fireEvent.press(view.getByTestId('library-tab-history'));

    expect(
      mockFlashListRenders.filter((renderState) => renderState.testID === 'library-favorites-ready').at(-1)?.data
    ).toBe(firstFavoriteData);
    expect(
      mockFlashListRenders.filter((renderState) => renderState.testID === 'library-history-ready').at(-1)?.data
    ).toBe(firstHistoryData);
  });

  it('changes viewport visibility without reordering or rendering any populated FlashList again', async () => {
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-tab-history'));
    await fireEvent.press(view.getByTestId('library-tab-users'));
    await fireEvent.press(view.getByTestId('library-tab-favorites'));
    mockFlashListRenders.length = 0;
    const viewportOrder = () =>
      ['favorites', 'history', 'users'].map(
        (tab) =>
          StyleSheet.flatten(view.getByTestId(`library-${tab}-viewport`, { includeHiddenElements: true }).props.style)
            .zIndex
      );
    const initialOrder = viewportOrder();

    await fireEvent.press(view.getByTestId('library-tab-history'));
    expect(viewportOrder()).toEqual(initialOrder);
    await fireEvent.press(view.getByTestId('library-tab-users'));
    expect(viewportOrder()).toEqual(initialOrder);
    await fireEvent.press(view.getByTestId('library-tab-favorites'));

    expect(mockFlashListRenders).toHaveLength(0);
  });

  it('reuses positional pill nodes when a source swaps the category taxonomy', async () => {
    const onChange = jest.fn();
    const view = await render(
      <PillRail
        items={[
          { value: 'all', label: '全部' },
          { value: 'first-a', label: '分类 A' },
          { value: 'first-b', label: '分类 B' }
        ]}
        testIDPrefix="perf-category"
        value="all"
        onChange={onChange}
      />
    );
    const secondSlot = view.getByTestId('perf-category-first-a');

    await view.rerender(
      <PillRail
        items={[
          { value: 'all', label: '全部' },
          { value: 'second-a', label: '另一分类 A' },
          { value: 'second-b', label: '另一分类 B' }
        ]}
        testIDPrefix="perf-category"
        value="all"
        onChange={onChange}
      />
    );

    expect(view.getByTestId('perf-category-second-a')).toBe(secondSlot);
  });

  it('keeps one fixed category button across source taxonomies', async () => {
    const view = await render(<LibraryHarness />);
    const categoryButton = view.getByTestId('library-category-menu-button');

    expect(view.queryByRole('menuitem')).toBeNull();
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    expect(view.getByTestId('library-category-menu-button')).toBe(categoryButton);
    await fireEvent.press(view.getByTestId('library-source-linuxdo'));
    expect(view.getByTestId('library-category-menu-button')).toBe(categoryButton);
    expect(view.queryByRole('menuitem')).toBeNull();
  });

  it('keeps the category button mounted but inaccessible while followed users are selected', async () => {
    const view = await render(<LibraryHarness />);
    const categoryButton = view.getByTestId('library-category-menu-button');

    await fireEvent.press(view.getByTestId('library-tab-users'));

    expect(view.queryByTestId('library-category-menu-button')).toBeNull();

    await fireEvent.press(view.getByTestId('library-tab-favorites'));

    expect(view.getByTestId('library-category-menu-button')).toBe(categoryButton);
  });

  it('enters the next tab with source and category filters already reset', async () => {
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));
    mockFlashListRenders.length = 0;

    await fireEvent.press(view.getByTestId('library-tab-history'));

    const historyRenders = mockFlashListRenders.filter((renderState) => renderState.testID === 'library-history-ready');
    expect(historyRenders).toHaveLength(1);
    expect(historyRenders[0]).toMatchObject({ dataLength: 4, testID: 'library-history-ready' });
    expect(view.getByTestId('library-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.getByLabelText('分类：全部')).toBeTruthy();
  });

  it('resets the list position before switching tabs without animation', async () => {
    const frameCallbacks: ((time: number) => void)[] = [];
    jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
      frameCallbacks.push(callback);
      return frameCallbacks.length;
    });
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-tab-history'));
    await act(async () => frameCallbacks.splice(0).forEach((callback) => callback(0)));
    await fireEvent.press(view.getByTestId('library-tab-favorites'));
    await act(async () => frameCallbacks.splice(0).forEach((callback) => callback(0)));
    mockFlashListScrollToOffset.mockClear();

    await fireEvent.press(view.getByTestId('library-tab-history'));

    expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(1);
    expect(mockFlashListScrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
    await act(async () => frameCallbacks.splice(0).forEach((callback) => callback(0)));
    expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(2);
  });

  it('leaves filters and position unchanged when the selected tab is pressed again', async () => {
    const view = await render(<LibraryHarness favoriteRecords={[records[0]]} />);
    await fireEvent.press(view.getByTestId('library-source-v2ex'));
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));
    mockFlashListScrollToOffset.mockClear();

    await fireEvent.press(view.getByTestId('library-tab-favorites'));

    expect(view.getByTestId('library-source-v2ex').props.accessibilityState.selected).toBe(true);
    expect(view.getByLabelText('分类：问与答')).toBeTruthy();
    expect(mockFlashListScrollToOffset).not.toHaveBeenCalled();
  });

  it('keeps native history anchoring disabled while cold and cached filters settle', async () => {
    const view = await render(<LibraryHarness />);

    expect(view.getByTestId('library-favorites-ready').props.maintainVisibleContentPosition).toEqual({
      disabled: true
    });
    expect(view.getByTestId('library-favorites-ready').props.drawDistance).toBe(250);
    await fireEvent.press(view.getByTestId('library-tab-history'));
    const historyList = view.getByTestId('library-history-ready');
    expect(view.queryByTestId('library-history-ready-native-anchor')).toBeNull();
    await fireEvent.press(view.getByTestId('library-history-first'));
    const anchor = view.getByTestId('library-history-ready-native-anchor').children[0];
    expect(anchor).toHaveStyle({ position: 'absolute', top: 1000000, height: 0 });
    mockFlashListRenders.length = 0;
    await fireEvent.press(view.getByTestId('library-source-linuxdo'));
    expect(historyList.props.maintainVisibleContentPosition).toEqual({ disabled: true });
    await view.rerender(<LibraryHarness historyRecords={[]} />);
    await view.rerender(<LibraryHarness historyRecords={[records[2]]} />);
    expect(view.getByText(records[2].topic.title)).toBeTruthy();
    expect(view.queryByTestId('library-history-ready-native-anchor')).toBeNull();
    expect(view.getByTestId('library-history-ready')).toBe(historyList);
    expect(
      mockFlashListRenders
        .filter((frame) => frame.testID === 'library-history-ready')
        .every((frame) => !frame.positionEnabled)
    ).toBe(true);
    await fireEvent.press(view.getByTestId('library-source-all'));
    await view.rerender(<LibraryHarness />);
    expect(view.getByText(records[0].topic.title)).toBeTruthy();
    expect(view.queryByTestId('library-history-ready-native-anchor')).toBeNull();
    await fireEvent.press(view.getByTestId('library-history-first'));
    expect(view.getByTestId('library-history-ready-native-anchor')).toBeTruthy();
    await fireEvent.press(view.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));
    expect(view.queryByTestId('library-history-ready-native-anchor')).toBeNull();
  });

  it.each(['section', 'opened-record'] as const)(
    'preserves the next visible history record when a reread removes its old date section (%s)',
    async (firstVisible) => {
      const today = new Date();
      const thisWeek = new Date(today);
      thisWeek.setDate(thisWeek.getDate() - 1);
      const earlier = new Date(today);
      earlier.setDate(earlier.getDate() - 8);
      const historyRecords = [
        { ...records[0], savedAt: today.toISOString() },
        { ...records[1], savedAt: thisWeek.toISOString() },
        ...Array.from({ length: 4 }, (_, index) => ({
          topic: { ...records[2].topic, id: `earlier-${index}`, title: `Earlier ${index}` },
          savedAt: earlier.toISOString()
        }))
      ];
      const onOpenTopic = jest.fn();
      const view = await render(<LibraryHarness historyRecords={historyRecords} onOpenTopic={onOpenTopic} />);
      await fireEvent.press(view.getByTestId('library-tab-history'));
      const currentData = () =>
        mockFlashListRenders.filter((state) => state.testID === 'library-history-ready').at(-1)!
          .data as LibraryListItem[];
      const positionOptions = () => view.getByTestId('library-history-ready').props.maintainVisibleContentPosition;
      const measureRows = () => {
        let y = 0;
        return currentData().map((item) => {
          const layout = { x: 0, y, width: 320, height: item.type === 'section' ? 85 : 350 };
          y += layout.height;
          return layout;
        });
      };
      let layouts = measureRows();
      const anchorKey = 'linuxdo:earlier-0';
      const openedIndex = currentData().findIndex((item) => item.key === 'v2ex:2');
      const startIndex = firstVisible === 'section' ? openedIndex - 1 : openedIndex;
      let offset = layouts[startIndex].y + 5;
      let screenOffset = offset;
      let nativeScrollDelta = 0;
      const anchorScreenY = () => layouts[currentData().findIndex((item) => item.key === anchorKey)].y - screenOffset;
      const initialScreenY = anchorScreenY();
      const manager = {
        get props() {
          return { data: currentData(), horizontal: false, maintainVisibleContentPosition: positionOptions() };
        },
        getDataLength: () => currentData().length,
        getIsFirstLayoutComplete: () => true,
        hasStableDataKeys: () => true,
        shouldMaintainVisibleContentPosition: () => !positionOptions()?.disabled,
        computeVisibleIndices: () => {
          const visible = layouts.flatMap((layout, index) =>
            layout.y + layout.height > offset && layout.y < offset + 1000 ? [index] : []
          );
          return { startIndex: visible[0] ?? -1, endIndex: visible.at(-1) ?? -1 };
        },
        getDataKey: (index: number) => currentData()[index].key,
        getLayout: (index: number) => layouts[index],
        firstItemOffset: 0,
        getAbsoluteLastScrollOffset: () => offset,
        getLastScrollOffset: () => offset,
        getWindowSize: () => ({ width: 320, height: 1000 }),
        getMaxScrollOffset: () => layouts.at(-1)!.y + layouts.at(-1)!.height - 1000,
        updateScrollOffset: (value: number) => {
          offset = value;
        },
        animationOptimizationsEnabled: false,
        setOffsetProjectionEnabled: () => undefined
      };
      await fireEvent.press(view.getByRole('button', { name: historyRecords[1].topic.title }));
      expect(onOpenTopic).toHaveBeenCalledWith(historyRecords[1].topic);
      const nativeAnchor = createNativeScrollAnchor((delta) => {
        nativeScrollDelta += delta;
      });
      const hook = await renderHook(() =>
        useRecyclerViewController(
          manager as unknown as Parameters<typeof useRecyclerViewController>[0],
          null,
          {
            current: {
              scrollTo: ({ y }: { y: number }) => {
                screenOffset = y;
              }
            }
          } as unknown as Parameters<typeof useRecyclerViewController>[2],
          nativeAnchor.ref
        )
      );
      nativeAnchor.connect(hook.result.current);
      hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
      hook.result.current.applyOffsetCorrection();
      const revisited = { ...historyRecords[1], savedAt: today.toISOString() };
      await view.rerender(
        <LibraryHarness historyRecords={[revisited, historyRecords[0], ...historyRecords.slice(2)]} />
      );
      expect(
        currentData()
          .filter((item) => item.type === 'section')
          .map((item) => item.label)
      ).toEqual(['今天', '更早']);
      expect(currentData()[1]).toMatchObject({ key: 'v2ex:2' });
      layouts = measureRows();
      hook.result.current.applyOffsetCorrection();
      screenOffset += nativeScrollDelta;
      hook.result.current.acceptScrollOffset(screenOffset, 0, manager.getMaxScrollOffset());
      expect(anchorScreenY()).toBe(initialScreenY);
    }
  );

  it('keeps source and category together and clears filters from a collection with no matches', async () => {
    const view = await render(<LibraryHarness favoriteRecords={[]} />);
    const filters = within(view.getByTestId('library-filters'));
    expect(filters.getByLabelText('分类：全部')).toHaveTextContent('分类');
    await fireEvent.press(filters.getByTestId('library-source-v2ex'));
    await fireEvent.press(filters.getByTestId('library-category-menu-button'));
    await fireEvent.press(view.getByRole('menuitem', { name: '问与答' }));
    expect(view.getByText('当前筛选下没有记录')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '清除筛选' }));
    expect(view.getByTestId('library-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.getByLabelText('分类：全部')).toBeTruthy();
    expect(view.getByText('暂无收藏')).toBeTruthy();
  });

  it('settles all three tabs with an empty device library', async () => {
    const view = await render(<LibraryHarness favoriteRecords={[]} followedUsers={[]} historyRecords={[]} />);

    expect(view.getByTestId('library-favorites-ready')).toBeTruthy();
    expect(view.getByTestId('library-favorites-empty')).toBeTruthy();
    await fireEvent.press(view.getByTestId('library-tab-users'));
    expect(view.getByTestId('library-users-ready')).toBeTruthy();
    expect(view.getByText('暂无关注用户')).toBeTruthy();
    await fireEvent.press(view.getByTestId('library-tab-history'));
    expect(view.getByTestId('library-history-ready')).toBeTruthy();
    expect(view.getByText('暂无浏览记录')).toBeTruthy();
  });

  it('requires destructive confirmation before removing a favorite or clearing history', async () => {
    const onClearHistory = jest.fn<() => void>();
    const onRemove = jest.fn<React.ComponentProps<typeof LibraryScreen>['onRemove']>();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      <LibraryHarness enabledSources={['v2ex']} onClearHistory={onClearHistory} onRemove={onRemove} />
    );

    await fireEvent.press(view.getAllByLabelText('取消收藏')[0]);
    expect(alert).toHaveBeenNthCalledWith(1, '确定取消收藏吗？', 'V2EX 问答主题', expect.any(Array));
    expect(onRemove).not.toHaveBeenCalled();
    const removeButtons = alert.mock.calls[0]?.[2];
    removeButtons?.find((button) => button.text === '取消')?.onPress?.();
    expect(onRemove).not.toHaveBeenCalled();
    removeButtons?.find((button) => button.text === '确定')?.onPress?.();
    expect(onRemove).toHaveBeenCalledWith(records[0].topic, 'favorites');

    await fireEvent.press(view.getByTestId('library-tab-history'));
    await fireEvent.press(view.getByLabelText('清空历史'));
    expect(alert).toHaveBeenNthCalledWith(
      2,
      '清空历史？',
      `将清空所有来源的 ${records.length} 条本机历史记录，包括已停用来源。清空后无法恢复。`,
      expect.any(Array)
    );
    expect(onClearHistory).not.toHaveBeenCalled();
    const clearButtons = alert.mock.calls[1]?.[2];
    clearButtons?.find((button) => button.text === '取消')?.onPress?.();
    expect(onClearHistory).not.toHaveBeenCalled();
    clearButtons?.find((button) => button.text === '清空')?.onPress?.();
    expect(onClearHistory).toHaveBeenCalledTimes(1);
  });

  it('uses one native image in each Android history delete button', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const view = await render(<LibraryHarness />);
    await fireEvent.press(view.getByTestId('library-tab-history'));
    const button = view.getAllByRole('button', { name: '删除' })[0];
    const glyphs = button.children.filter((node) => typeof node !== 'string' && node.type === 'WzSearchHistoryIcon');
    expect(glyphs).toHaveLength(1);
    const glyph = glyphs[0];
    if (!glyph || typeof glyph === 'string') throw new Error('Missing native delete glyph');
    expect(glyph.props).toMatchObject({ accessible: false, icon: 'delete' });
    expect(StyleSheet.flatten(glyph.props.style)).toMatchObject({ width: 18, height: 18 });
  });

  it('applies single-item history and follow removals without opening the row', async () => {
    const onOpenTopic = jest.fn<(topic: Topic) => void>();
    const onOpenUser = jest.fn<(user: UserReference) => void>();
    const onRemove = jest.fn<(topic: Topic, section: 'favorites' | 'history') => void>();
    const onRemoveUser = jest.fn<(user: UserProfile) => void>();
    const view = await render(
      <LibraryHarness
        onOpenTopic={onOpenTopic}
        onOpenUser={onOpenUser}
        onRemove={onRemove}
        onRemoveUser={onRemoveUser}
      />
    );

    await fireEvent.press(view.getByTestId('library-tab-history'));
    await fireEvent.press(view.getAllByLabelText('删除')[0]);
    expect(onRemove).toHaveBeenCalledWith(records[0]?.topic, 'history');
    expect(onOpenTopic).not.toHaveBeenCalled();

    await fireEvent.press(view.getByTestId('library-tab-users'));
    await fireEvent.press(view.getAllByLabelText('取消关注')[0]);
    expect(onRemoveUser).toHaveBeenCalledWith(followedUsers[0]?.user);
    expect(onOpenUser).not.toHaveBeenCalled();
  });
});
