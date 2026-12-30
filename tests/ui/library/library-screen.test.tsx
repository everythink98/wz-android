import { testForumUser, createTestTopic } from '../../helpers/topicFixtures';
import { nativeHostMocks } from '../nativeHostMocks';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { pressTestIds, act, fireEvent, render, within } from '../render';
import React, { useMemo, useState } from 'react';
import { Platform, View, type ViewInstance } from 'react-native';
import type { LibraryTab } from '@/domain/forum/feed';
import { createEmptyReaderData, type FollowedUserRow, type TopicRecord } from '@/domain/reader/readerData';
import { LibraryScreen } from '@/features/library/LibraryScreen';
import { allLibraryFilters, resolveLibraryFilters } from '@/features/library/model/libraryFilters';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import type { Category, Topic } from '@/domain/forum/models';
import type { Source } from '@/domain/forum/sourceCatalog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { layoutRows, measuredList } from '../shared/nativeScrollAnchor';
import type { LibraryListItem } from '@/features/library/libraryScreenItems';
import { expectNoCalls } from '../checks';

const mockListMounted = jest.fn<() => void>();
const mockListRendered = jest.fn<() => void>();

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  return require('../flashListMock').createFlashListMock({
    onRender({
      data,
      drawDistance,
      maintainVisibleContentPosition,
      staggerInitialLayout,
      testID
    }: Record<string, any>) {
      ReactModule.useEffect(mockListMounted, []);
      mockListRendered();
      return { containerProps: { data, drawDistance, maintainVisibleContentPosition, staggerInitialLayout, testID } };
    }
  });
});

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
  return createTestTopic(source, id, {
    title,
    author: 'author',
    categoryId,
    category,
    url: `https://example.com/${id}`,
    createdAt: '2026-07-14T00:00:00.000Z',
    replyCount: 0
  });
}

const records: TopicRecord[] = [
  { topic: topic('v2ex', '1', 'V2EX 问答主题', 'qna', '问与答'), savedAt: '2026-07-14T10:00:00.000Z' },
  { topic: topic('v2ex', '2', 'V2EX 工作主题', 'jobs', '酷工作'), savedAt: '2026-07-14T09:00:00.000Z' },
  { topic: topic('linuxdo', '3', 'linux.do 开发主题', '4', '开发调优'), savedAt: '2026-07-14T08:00:00.000Z' }
];
const followedUsers: FollowedUserRow[] = [
  {
    storageKey: 'v2ex:neo',
    user: { ...testForumUser('v2ex', 'neo', 'neo'), displayName: 'Neo', topics: [] },
    followedAt: '2026-07-14T00:00:00.000Z'
  },
  {
    storageKey: 'linuxdo:alice',
    user: { ...testForumUser('linuxdo', 'alice', 'alice'), displayName: 'Alice', topics: [] },
    followedAt: '2026-07-14T00:00:00.000Z'
  }
];
const noop = () => undefined;
type ScreenProps = React.ComponentProps<typeof LibraryScreen>;
const defaultActions = {
  onClearHistory: noop,
  onManageContentSources: noop,
  onOpenTopic: noop,
  onOpenUser: noop,
  onRemove: noop,
  onRemoveUser: noop
};
function removalSpies() {
  return {
    onClearHistory: jest.fn<ScreenProps['onClearHistory']>(),
    onRemove: jest.fn<ScreenProps['onRemove']>(),
    onRemoveUser: jest.fn<ScreenProps['onRemoveUser']>()
  };
}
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
  ...actions
}: Partial<Pick<ScreenProps, keyof typeof defaultActions>> & {
  active?: boolean;
  initialTab?: LibraryTab;
  loaded?: boolean;
  enabledSources?: readonly Source[];
  libraryCategories?: Category[];
  followedUsers?: FollowedUserRow[];
  favoriteRecords?: TopicRecord[];
  historyRecords?: TopicRecord[];
} = {}) {
  const [libraryTab, setLibraryTab] = useState<LibraryTab>(initialTab);
  const [filters, setFilters] = useState(allLibraryFilters);
  const historyPages = useMemo(() => [{ records: historyRecords }], [historyRecords]);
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
        historyPages={historyPages}
        libraryTab={libraryTab}
        loaded={loaded}
        topicStateIndex={topicStateIndex}
        {...defaultActions}
        {...actions}
        onTabChange={(tab) => {
          setFilters(allLibraryFilters);
          setLibraryTab(tab);
        }}
      />
    </View>
  );
}

type LibraryView = Awaited<ReturnType<typeof render>>;
function sourceButtons(view: LibraryView) {
  return view
    .getAllByRole('button')
    .map((button) => button.props.testID)
    .filter((testID) => String(testID).startsWith('library-source-'));
}

async function openUnmeasuredMenu() {
  const measurements: Parameters<ViewInstance['measureInWindow']>[0][] = [];
  jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => measurements.push(callback));
  const view = await render(<LibraryHarness />);
  await pressTestIds(view, 'library-source-v2ex', 'library-category-menu-button');
  return { view, measurements };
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
      await act(async () => jest.advanceTimersByTime(1100));
      expect(view.getByText('近 7 天')).toBeTruthy();
      expect(view.queryByText('今天')).toBeNull();
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('fills the Android history viewport with at most two extra rows in the opening window', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const view = await render(<LibraryHarness initialTab="history" loaded={false} historyRecords={[]} />);
    await view.rerender(<LibraryHarness initialTab="history" />);
    const { drawDistance, staggerInitialLayout } = view.getByTestId('library-history-ready').props;
    expect(staggerInitialLayout).toBe(true);
    const data = Array.from({ length: 12 }, (_, index) => index);
    const manager = layoutRows({ data, drawDistance, renderItem: () => null }, { width: 360, height: 395 }, 100);
    manager.updateScrollOffset(0);

    const visible = manager.computeVisibleIndices().toArray();
    const engaged = manager.getEngagedIndices().toArray();
    expect(visible).toEqual([0, 1, 2, 3]);
    expect(engaged).toEqual([0, 1, 2, 3, 4, 5]);
    manager.dispose();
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

    await pressTestIds(view, 'library-source-nodeseek', 'library-category-menu-button');
    await fireEvent.press(view.getByRole('menuitem', { name: 'Dev' }));
    expect(view.getByLabelText('分类：Dev')).toBeTruthy();
  });

  it.each(['source', 'tab', 'inactive'] as const)(
    'ignores a delayed category measurement after the %s changes',
    async (change) => {
      const { view, measurements } = await openUnmeasuredMenu();

      if (change === 'source') await fireEvent.press(view.getByTestId('library-source-linuxdo'));
      else if (change === 'tab') await fireEvent.press(view.getByTestId('library-tab-history'));
      else await view.rerender(<LibraryHarness active={false} />);
      await act(async () => measurements[0](40, 200, 180, 44));
      if (change === 'inactive') await view.rerender(<LibraryHarness />);

      expect(view.queryByLabelText('关闭分类菜单')).toBeNull();
      expect(view.getByTestId('library-category-menu-button').props.accessibilityState.expanded).toBe(false);
    }
  );

  it('shows management guidance with no destructive action when every source is disabled', async () => {
    const actions = removalSpies();
    const onManageContentSources = jest.fn();
    const view = await render(
      <LibraryHarness
        enabledSources={[]}
        favoriteRecords={[]}
        followedUsers={[]}
        historyRecords={[]}
        {...actions}
        onManageContentSources={onManageContentSources}
      />
    );

    expect(sourceButtons(view)).toEqual(['library-source-all']);
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.getByTestId('recoverable-empty-state')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('管理内容源'));
    expect(onManageContentSources).toHaveBeenCalledTimes(1);
    expect(view.queryByText('V2EX 问答主题')).toBeNull();

    await fireEvent.press(view.getByTestId('library-tab-history'));
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.queryByLabelText('清空历史')).toBeNull();
    expectNoCalls(actions);
  });

  it('keeps populated lists idle and routes touches and accessibility to the selected tab only', async () => {
    mockListMounted.mockClear();
    const view = await render(<LibraryHarness />);
    await pressTestIds(view, 'library-tab-history', 'library-tab-users', 'library-tab-favorites');
    mockListRendered.mockClear();

    const tabs = ['history', 'users', 'favorites'] as const;
    for (const selected of tabs) {
      await fireEvent.press(view.getByTestId(`library-tab-${selected}`));
      expect(view.getByTestId(`library-${selected}-ready`)).toBeVisible();
      for (const tab of tabs) {
        const id = `library-${tab}-viewport`;
        const viewport = view.getByTestId(id, { includeHiddenElements: true });
        expect(viewport.props.pointerEvents).toBe(tab === selected ? 'auto' : 'none');
        if (tab !== selected) expect(view.queryByTestId(id)).toBeNull();
      }
      if (selected === 'users') expect(view.queryByTestId('library-category-menu-button')).toBeNull();
      else expect(view.getByTestId('library-category-menu-button')).toBeVisible();
    }

    expect(mockListMounted).toHaveBeenCalledTimes(3);
    expect(mockListRendered).not.toHaveBeenCalled();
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
      const history = () => view.getByTestId('library-history-ready').props;
      const currentData = (): LibraryListItem[] => history().data;
      const rows = () => currentData().map((item) => ({ ...item, height: item.type === 'section' ? 85 : 350 }));
      const top = (index: number) => {
        expect(index).toBeGreaterThanOrEqual(0);
        return rows()
          .slice(0, index)
          .reduce((sum, row) => sum + row.height, 0);
      };
      const openedIndex = currentData().findIndex((item) => item.key === 'v2ex:2');
      const startIndex = firstVisible === 'section' ? openedIndex - 1 : openedIndex;
      let screenOffset = top(startIndex) + 5;
      let nativeScrollDelta = 0;
      const anchorScreenY = () =>
        top(currentData().findIndex((item) => item.key === 'linuxdo:earlier-0')) - screenOffset;
      const initialScreenY = anchorScreenY();
      await fireEvent.press(view.getByRole('button', { name: historyRecords[1].topic.title }));
      expect(onOpenTopic).toHaveBeenCalledWith(historyRecords[1].topic);
      const { manager, mount, measure, updateRows } = measuredList(
        () => ({ data: rows(), maintainVisibleContentPosition: history().maintainVisibleContentPosition }),
        1000
      );
      expect(manager.shouldMaintainVisibleContentPosition()).toBe(true);
      manager.updateScrollOffset(screenOffset);
      const { hook } = await mount(
        (delta) => {
          nativeScrollDelta += delta;
        },
        {
          scrollTo: ({ y }) => {
            screenOffset = y;
          }
        }
      );
      try {
        const controller = hook.result.current;
        controller.computeFirstVisibleIndexForOffsetCorrection();
        controller.applyOffsetCorrection();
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
        updateRows();
        measure();
        controller.applyOffsetCorrection();
        screenOffset += nativeScrollDelta;
        controller.acceptScrollOffset(screenOffset, 0, manager.getMaxScrollOffset());
        expect(anchorScreenY()).toBe(initialScreenY);
      } finally {
        await hook.unmount();
        manager.dispose();
      }
    }
  );

  it('requires destructive confirmation before removing a favorite or clearing history', async () => {
    const onClearHistory = jest.fn<() => void>();
    const onRemove = jest.fn<React.ComponentProps<typeof LibraryScreen>['onRemove']>();
    const view = await render(
      <>
        <LibraryHarness enabledSources={['v2ex']} onClearHistory={onClearHistory} onRemove={onRemove} />
        <AppDialogHost />
      </>
    );

    await fireEvent.press(view.getAllByLabelText('取消收藏')[0]);
    const dialog = () => within(view.getByTestId('app-dialog'));
    expect(dialog().getByRole('header', { name: '确定取消收藏吗？' })).toBeTruthy();
    expect(dialog().getByText('V2EX 问答主题')).toBeTruthy();
    expect(onRemove).not.toHaveBeenCalled();
    await fireEvent.press(dialog().getByRole('button', { name: '取消' }));
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
    await fireEvent.press(view.getAllByLabelText('取消收藏')[0]);
    await fireEvent.press(dialog().getByRole('button', { name: '确定' }));
    expect(onRemove).toHaveBeenCalledWith(records[0].topic, 'favorites');

    await fireEvent.press(view.getAllByLabelText('取消收藏')[0]);
    expect(dialog().getByRole('header', { name: '确定取消收藏吗？' })).toBeTruthy();
    await fireEvent.press(view.getByTestId('library-tab-history'));
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(onRemove).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByLabelText('清空历史'));
    expect(dialog().getByRole('header', { name: '清空历史？' })).toBeTruthy();
    expect(
      dialog().getByText(`将清空所有来源的 ${records.length} 条本机历史记录，包括已停用来源。清空后无法恢复。`)
    ).toBeTruthy();
    expect(onClearHistory).not.toHaveBeenCalled();
    await fireEvent.press(dialog().getByRole('button', { name: '取消' }));
    expect(onClearHistory).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('清空历史'));
    await fireEvent.press(dialog().getByRole('button', { name: '清空' }));
    expect(onClearHistory).toHaveBeenCalledTimes(1);
  });
});
