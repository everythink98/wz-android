import { inactiveReading } from '../../helpers/reading';
import { nativeHostMocks } from '../nativeHostMocks';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StackActions } from '@react-navigation/native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { pressTestIds, act, fireEvent, render, waitFor } from '../render';
import { actAndWait } from '../../helpers/actAndWait';
import React from 'react';
import type { ComponentProps } from 'react';
import { LibraryRoute } from '@/features/library/LibraryRoute';
import { LibraryRouteRuntimeProvider } from '@/features/library/LibraryRouteRuntime';
import type { LibraryScreen } from '@/features/library/LibraryScreen';
import { queryReaderCategories, queryReaderPage } from '@/platform/storage/readerDataStore';
import { createAppQueryClient, readerLibraryQueryKeys } from '@/platform/query/serverState';
import type { ReaderPage } from '@/platform/storage/readerDatabase';
import { createEmptyReaderState } from '@/domain/reader/readerRecordState';
import { MAX_HISTORY_RECORDS } from '@/domain/reader/readerData';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import type { Source } from '@/domain/forum/sourceCatalog';
import type { LibraryTab } from '@/domain/forum/feed';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';

let mockScreen: ComponentProps<typeof LibraryScreen>;
let mockFocused = true;
let mockInitialTab: LibraryTab | undefined;
const mockListFrames: { testID?: string; data: unknown[]; onEndReached?: () => void }[] = [];
const mockCategoryFrames: { options: string[]; selected: string }[] = [];
const mockNavigation = { dispatch: jest.fn(), isFocused: () => mockFocused };
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual<typeof import('react-native-gesture-handler')>('react-native-gesture-handler'),
  ScrollView: (require('react-native') as typeof import('react-native')).ScrollView
}));
jest.mock('@shopify/flash-list', () =>
  require('../flashListMock').createFlashListMock({
    containerProps: (props: { testID?: string }) => ({ testID: props.testID }),
    getHandle: () => ({ scrollToOffset: () => undefined }),
    onRender: (props: { data: unknown[]; onEndReached?: () => void; testID?: string }) => {
      mockListFrames.push(props);
      return { renderItems: props.testID === 'library-users-ready' };
    }
  })
);
jest.mock('@/features/library/LibraryScreen', () => ({
  LibraryScreen: (props: typeof mockScreen) => {
    mockScreen = props;
    mockCategoryFrames.push({
      options: props.categoryItems.map(({ value }) => value),
      selected: props.categoryFilter
    });
    const Actual = jest.requireActual<typeof import('@/features/library/LibraryScreen')>(
      '@/features/library/LibraryScreen'
    ).LibraryScreen;
    return <Actual {...props} />;
  }
}));
jest.mock('@/platform/storage/readerDataStore', () => ({
  queryReaderCategories: jest.fn(),
  queryReaderPage: jest.fn()
}));
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual<typeof import('@react-navigation/native')>('@react-navigation/native'),
  useFocusEffect: (effect: React.EffectCallback) => {
    const { useEffect } = require('react') as typeof React;
    const focused = mockFocused;
    useEffect(() => (focused ? effect() : undefined), [effect, focused]);
  },
  useIsFocused: () => mockFocused,
  useNavigation: () => mockNavigation,
  useRoute: () => ({ name: 'Library', params: { initialTab: mockInitialTab } }),
  useScrollToTop: jest.fn(),
  StackActions: { push: jest.fn() }
}));
const query = jest.mocked(queryReaderPage);
const categoryQuery = jest.mocked(queryReaderCategories);
const localCategories = [
  { source: 'nodeseek' as const, id: 'daily', name: '日常' },
  { source: 'v2ex' as const, id: 'daily', name: '分享创造' }
];
const page = (id: string, next?: ReaderPage['next']): ReaderPage => ({
  records: [
    {
      topic: createTestTopic('nodeseek', id, { title: id, author: 'fixture', createdAt: '2026-09-10T00:00:00Z' }),
      savedAt: '2026-09-10T00:00:00Z'
    }
  ],
  next
});
async function mount(
  enabledSources: readonly Source[] = ['nodeseek'],
  data = createEmptyReaderState(),
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
) {
  const value = {
    readingGateway: { reading: inactiveReading(), getReadingBatch: async () => [] },
    enabledSources,
    notify: jest.fn(),
    topicStateIndex: createTopicListItemStateIndex(data),
    reader: { commit: jest.fn(), data, dataRef: { current: data }, loaded: true }
  };
  const route = (runtime: typeof value, includeDialog = false) => (
    <QueryClientProvider client={client}>
      <LibraryRouteRuntimeProvider value={runtime}>
        <LibraryRoute />
        {includeDialog && <AppDialogHost />}
      </LibraryRouteRuntimeProvider>
    </QueryClientProvider>
  );
  const view = await render(route(value, true));
  return { ...view, client, runtime: value, rerenderRoute: (runtime = value) => view.rerender(route(runtime)) };
}

type MountedLibrary = Awaited<ReturnType<typeof mount>>;
async function withLibrary(mounting: Promise<MountedLibrary>, run: (view: MountedLibrary) => Promise<void>) {
  const view = await mounting;
  try {
    await run(view);
  } finally {
    await view.unmount();
    view.client.clear();
  }
}

async function openSourceCategories(view: MountedLibrary, source: Source) {
  const button = 'library-source-' + source;
  await fireEvent.press(view.getByTestId(button));
  await waitFor(() => expect(view.getByTestId(button).props.accessibilityState.selected).toBe(true));
  await fireEvent.press(view.getByTestId('library-category-menu-button'));
}

async function selectDailyCategory(view: MountedLibrary) {
  await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
  await openSourceCategories(view, 'nodeseek');
  await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
  await waitFor(() => expect(mockScreen.categoryFilter).toBe('nodeseek:daily'));
  await waitFor(() =>
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({ collection: 'favorites', source: 'nodeseek', category: 'nodeseek:daily' })
    )
  );
}
beforeEach(() => {
  jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => callback(40, 200, 180, 44));
  query.mockReset();
  categoryQuery.mockReset().mockResolvedValue(localCategories);
  mockFocused = true;
  mockInitialTab = undefined;
  mockListFrames.length = 0;
  mockCategoryFrames.length = 0;
  mockNavigation.dispatch.mockClear();
});
afterEach(() => {
  jest.restoreAllMocks();
});
describe('Library route database query lifecycle', () => {
  it('opens a folded name-only row with its linked owner and removes the exact selected row (LIBRARY-02)', async () => {
    mockInitialTab = 'users';
    const record = {
      storageKey: 'linuxdo:alice',
      followedAt: '2026-09-10T00:00:00Z',
      linkedUserId: '888',
      user: { ...testForumUser('linuxdo', 'alice', 'alice'), topics: [] }
    };
    query.mockResolvedValue({ records: [record] });
    await withLibrary(mount(['linuxdo']), async (view) => {
      await fireEvent.press(await view.findByTestId('library-user-first'));
      expect(StackActions.push).toHaveBeenCalledWith('User', { user: testForumUser('linuxdo', '888', 'alice') });
      await fireEvent.press(view.getByLabelText('取消关注'));
      expect(view.runtime.reader.commit).toHaveBeenCalledWith(expect.objectContaining({ type: 'unfollow', record }));
    });
  });

  it('removes only the selected namesake without opening a profile (LIBRARY-02)', async () => {
    mockInitialTab = 'users';
    const first = {
      storageKey: 'linuxdo:88',
      followedAt: '2026-09-10T00:00:00Z',
      user: { ...testForumUser('linuxdo', '88', 'alice'), topics: [] }
    };
    const selected = {
      storageKey: 'linuxdo:alice',
      followedAt: '2026-09-09T00:00:00Z',
      user: { ...testForumUser('linuxdo', '89', 'alice'), topics: [] }
    };
    query.mockResolvedValue({ records: [first, selected] });
    const data = createEmptyReaderState();
    data.followedUsers = { 'linuxdo:88': 'linuxdo:alice', 'linuxdo:89': 'linuxdo:alice' };
    data.counts.followedUsers = 2;
    await withLibrary(mount(['linuxdo'], data), async (view) => {
      await waitFor(() => expect(view.getAllByLabelText('取消关注')).toHaveLength(2));
      await fireEvent.press(view.getAllByLabelText('取消关注')[1]);
      expect(view.runtime.reader.commit).toHaveBeenCalledTimes(1);
      expect(view.runtime.reader.commit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'unfollow', record: selected })
      );
      expect(mockNavigation.dispatch).not.toHaveBeenCalled();
    });
  });
  it.each([
    { source: 'nodeseek', visible: true },
    { source: 'linuxdo', visible: false }
  ])(
    'offers clear history for an empty filtered page only when $source history is enabled',
    async ({ source, visible }) => {
      mockInitialTab = 'history';
      query.mockResolvedValue({ records: [] });
      const data = createEmptyReaderState();
      data.history = { [`${source}:123`]: true, 'v2ex:456': true };
      data.counts.history = 2;
      await withLibrary(mount(['nodeseek'], data), async (view) => {
        await waitFor(() => expect(view.getByTestId('library-history-ready')).toBeTruthy());
        expect(mockScreen.historyCountToClear).toBe(visible ? 2 : 0);
      });
    }
  );

  it.each([
    'tab',
    'filter',
    'background',
    'batched background',
    'replaced',
    'rollback at capacity',
    'unchanged'
  ] as const)('binds clear-history confirmation to the displayed records and list visit after %s', async (change) => {
    mockInitialTab = 'history';
    query.mockResolvedValue(page('123'));
    const data = createEmptyReaderState();
    data.history = { 'nodeseek:123': true };
    data.counts.history = 1;
    if (change === 'rollback at capacity') {
      data.history = Object.fromEntries(
        Array.from({ length: MAX_HISTORY_RECORDS + 1 }, (_, index) => [`nodeseek:${index + 1}`, true])
      );
      data.counts.history = MAX_HISTORY_RECORDS;
    }
    const dialog = jest.spyOn(AppDialog, 'show');
    const view = await mount(['nodeseek', 'v2ex'], data);
    const request = async () => {
      await fireEvent.press(view.getByLabelText('清空历史'));
      expect(view.getByText('清空历史？')).toBeTruthy();
      const clear = dialog.mock.calls.at(-1)?.[2]?.find((button) => button.style === 'destructive')?.onPress;
      if (!clear) throw new Error('Missing clear-history confirmation');
      return clear;
    };
    try {
      await waitFor(() => expect(view.getByTestId('library-history-ready')).toBeTruthy());
      const clear = await request();
      if (change === 'tab') {
        await act(() => mockScreen.onTabChange('favorites'));
        await act(() => mockScreen.onTabChange('history'));
      } else if (change === 'filter') {
        await act(() => mockScreen.onSourceFilter('nodeseek'));
        await act(() => mockScreen.onSourceFilter('all'));
      } else if (change === 'background') {
        await act(() => focusManager.setFocused(false));
        await act(() => focusManager.setFocused(true));
      } else if (change === 'batched background') {
        await act(() => {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        });
      } else {
        const history = { ...data.history };
        if (change === 'rollback at capacity') delete history[`nodeseek:${MAX_HISTORY_RECORDS + 1}`];
        view.runtime.reader.dataRef.current = {
          ...data,
          history: change === 'replaced' ? { 'v2ex:456': true } : history
        };
      }
      if (change === 'tab' || change === 'filter' || change === 'background' || change === 'batched background') {
        expect(view.queryByTestId('app-dialog')).toBeNull();
        await act(() => clear());
      } else {
        await fireEvent.press(view.getByRole('button', { name: '清空' }));
      }
      if (change !== 'unchanged') {
        expect(view.runtime.reader.commit).not.toHaveBeenCalled();
        view.runtime.reader.dataRef.current = data;
        await request();
        await fireEvent.press(view.getByRole('button', { name: '清空' }));
      }
      expect(view.runtime.reader.commit).toHaveBeenCalledTimes(1);
      expect(view.runtime.reader.commit).toHaveBeenCalledWith(expect.objectContaining({ type: 'clear-history' }));
    } finally {
      await view.unmount();
      view.client.clear();
      focusManager.setFocused(true);
    }
  });

  it.each(['favorites', 'users', 'history'] as const)(
    'keeps the selected source and the visible %s list together until a cold local read settles',
    async (tab) => {
      mockInitialTab = tab;
      const pending = Promise.withResolvers<ReaderPage>();
      const first: ReaderPage =
        tab === 'users'
          ? {
              records: [
                {
                  storageKey: 'nodeseek:1',
                  user: { ...testForumUser('nodeseek', '1', 'initial'), topics: [] },
                  followedAt: '2026-09-10T00:00:00Z'
                }
              ]
            }
          : page('initial');
      query.mockImplementation(({ source }) => (source === 'all' ? Promise.resolve(first) : pending.promise));
      const data = createEmptyReaderState();
      data.history = { 'nodeseek:initial': true };
      data.counts.history = 1;
      await withLibrary(mount(['nodeseek', 'v2ex'], data), async (view) => {
        const ready = 'library-' + tab + '-ready';
        await waitFor(() => expect(view.getByTestId(ready)).toBeTruthy());
        const visible = () =>
          tab === 'favorites'
            ? mockScreen.favoriteRecords
            : tab === 'history'
              ? mockScreen.historyPages[0]?.records
              : mockScreen.followedUsers;
        const original = visible();
        const priorVisit = mockScreen.isCurrentVisit!;
        const clear = tab === 'history' ? view.getByLabelText('清空历史') : null;
        await fireEvent.press(view.getByTestId('library-source-v2ex'));
        await waitFor(() => expect(query).toHaveBeenCalledTimes(2));
        expect(mockScreen.sourceFilter).toBe('all');
        expect(mockScreen.loaded).toBe(true);
        expect(visible()).toBe(original);
        expect(priorVisit()).toBe(false);
        expect(mockScreen.isCurrentVisit?.()).toBe(false);
        if (clear) {
          expect(view.getByLabelText('清空历史')).toBe(clear);
          expect(clear).toBeDisabled();
          await fireEvent.press(clear);
          expect(view.queryByText('清空历史？')).toBeNull();
        }
        await act(async () => pending.resolve({ records: [] }));
        await waitFor(() => expect(mockScreen.sourceFilter).toBe('v2ex'));
        expect(visible()).toHaveLength(0);
        expect(mockScreen.loaded).toBe(true);
        expect(mockScreen.isCurrentVisit?.()).toBe(true);
        if (clear) expect(view.getByLabelText('清空历史')).toBeEnabled();
      });
    }
  );
  it('cancels a pending source on reselect and never adopts its late page or earlier pagination', async () => {
    const old = Promise.withResolvers<ReaderPage>();
    const cursor = { time: 123, ordinal: 5 };
    query.mockImplementation(({ source }) =>
      source === 'all' ? Promise.resolve(page('original', cursor)) : old.promise
    );
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('original'));
      const load = mockScreen.onLoadMore;
      await pressTestIds(view, 'library-source-v2ex', 'library-source-all');
      await act(async () => old.resolve(page('late')));
      await act(async () => load('favorites'));
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('original');
      expect(mockScreen.sourceFilter).toBe('all');
      expect(mockScreen.isCurrentVisit?.()).toBe(true);
      expect(query).toHaveBeenCalledTimes(2);
    });
  });
  it('keeps the active collection until the next tab is ready and ignores a superseded selection', async () => {
    const users = Promise.withResolvers<ReaderPage>();
    const history = Promise.withResolvers<ReaderPage>();
    query.mockImplementation(({ collection }) =>
      collection === 'favorites'
        ? Promise.resolve(page('favorite'))
        : collection === 'history'
          ? history.promise
          : users.promise
    );
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('favorite'));
      await fireEvent.press(view.getByTestId('library-tab-users'));
      expect(mockScreen.libraryTab).toBe('favorites');
      await fireEvent.press(view.getByTestId('library-tab-history'));
      await act(async () => users.resolve({ records: [] }));
      expect(mockScreen.libraryTab).toBe('favorites');
      await act(async () => history.resolve(page('selected')));
      await waitFor(() => expect(mockScreen.libraryTab).toBe('history'));
      expect(mockScreen.historyPages[0]?.records[0]).toMatchObject({ topic: { id: 'selected' } });
    });
  });
  it('keeps the visible page after a failed switch and retries the requested filter on the next press', async () => {
    query
      .mockResolvedValueOnce(page('visible'))
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue(page('again'));
    await withLibrary(mount(['nodeseek']), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('visible'));
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await waitFor(() => expect(view.runtime.notify).toHaveBeenCalledWith(expect.stringContaining('NodeSeek')));
      expect(mockScreen.sourceFilter).toBe('all');
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('visible');
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('again'));
      expect(mockScreen.sourceFilter).toBe('nodeseek');
    });
  });
  it('drops an in-flight page when its source is disabled', async () => {
    const late = Promise.withResolvers<ReaderPage>();
    query.mockImplementation(({ source, sources }) =>
      source === 'v2ex' ? late.promise : Promise.resolve(page(sources.length === 1 ? 'limited' : 'all'))
    );
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('all'));
      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await view.rerenderRoute({ ...view.runtime, enabledSources: ['nodeseek'] });
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('limited'));
      await act(async () => late.resolve(page('excluded')));
      expect(mockScreen.sourceFilter).toBe('all');
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('limited');
      expect(view.queryByTestId('library-source-v2ex')).toBeNull();
    });
  });

  it('preserves a retained-source category through a cold source-scope read, failure and retry', async () => {
    let failCategories!: (error: Error) => void;
    query.mockResolvedValue(page('kept'));
    categoryQuery
      .mockResolvedValueOnce(localCategories)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failCategories = reject;
          })
      )
      .mockResolvedValue(localCategories.filter((category) => category.source === 'nodeseek'));
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await openSourceCategories(view, 'nodeseek');
      await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
      await waitFor(() => expect(mockScreen.categoryFilter).toBe('nodeseek:daily'));
      await view.rerenderRoute({ ...view.runtime, enabledSources: ['nodeseek'] });
      await waitFor(() => expect(failCategories).toBeDefined());
      expect(mockScreen.categoryFilter).toBe('nodeseek:daily');
      expect(view.getByLabelText('分类：日常')).toBeTruthy();
      await act(async () => failCategories(new Error('read failed')));
      await waitFor(() => expect(view.getByLabelText('重新加载分类')).toBeTruthy());
      expect(mockScreen.categoryFilter).toBe('nodeseek:daily');
      await fireEvent.press(view.getByLabelText('重新加载分类'));
      await waitFor(() => expect(view.getByLabelText('分类：日常')).toBeTruthy());
      expect(mockScreen.categoryFilter).toBe('nodeseek:daily');
      expect(categoryQuery).toHaveBeenCalledTimes(3);
    });
  });

  it('drops a deleted category before publishing the new local category catalog to the screen', async () => {
    query.mockImplementation(async ({ category }) => page(category === 'all' ? 'all-page' : 'selected-page'));
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await waitFor(() => expect(view.getByTestId('library-category-menu-button')).toBeEnabled());
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
      await waitFor(() => expect(view.getByLabelText('分类：日常')).toBeTruthy());
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('selected-page'));

      mockCategoryFrames.length = 0;
      categoryQuery.mockResolvedValue(localCategories.filter(({ source }) => source === 'v2ex'));
      await actAndWait(() =>
        view.client.invalidateQueries({
          queryKey: readerLibraryQueryKeys.categories('favorites', ['nodeseek', 'v2ex'])
        })
      );
      await waitFor(() => expect(view.getByLabelText('分类：全部')).toBeTruthy());
      const updated = mockCategoryFrames.filter(({ options }) => !options.includes('nodeseek:daily'));
      expect(updated.length).toBeGreaterThan(0);
      expect(updated.every(({ selected }) => selected === 'all')).toBe(true);
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('all-page'));
    });
  });
  it('recovers a collection read in place and retries a failed next page only at its original cursor', async () => {
    const cursor = { time: 123, ordinal: 50 };
    const nextPage = Promise.withResolvers<ReaderPage>();
    query
      .mockRejectedValueOnce(new Error('first read failed'))
      .mockResolvedValueOnce(page('first', cursor))
      .mockRejectedValueOnce(new Error('next read failed'))
      .mockReturnValueOnce(nextPage.promise);
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(view.getByText('本机资料加载失败')).toBeTruthy());
      expect(view.queryByTestId('library-favorites-ready')).toBeNull();
      await fireEvent.press(view.getByRole('button', { name: '重试' }));
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      const listEnd = mockListFrames.findLast((frame) => frame.testID === 'library-favorites-ready')!.onEndReached!;
      await act(async () => listEnd());
      await waitFor(() => expect(view.getByRole('button', { name: '重试读取' })).toBeTruthy());
      expect(mockScreen.favoriteRecords.map((record) => record.topic.id)).toEqual(['first']);
      await act(async () => listEnd());
      expect(query).toHaveBeenCalledTimes(3);
      await fireEvent.press(view.getByRole('button', { name: '重试读取' }));
      await waitFor(() => expect(view.getByRole('status', { name: '加载更多中' })).toBeTruthy());
      expect(mockScreen.favoriteRecords.map((record) => record.topic.id)).toEqual(['first']);
      await act(async () => nextPage.resolve(page('second')));
      await waitFor(() =>
        expect(mockScreen.favoriteRecords.map((record) => record.topic.id)).toEqual(['first', 'second'])
      );
      expect(query.mock.calls.map(([request]) => request.after)).toEqual([undefined, undefined, cursor, cursor]);
      expect(view.queryByRole('button', { name: '重试读取' })).toBeNull();
    });
  });
  it('carries the legacy category into pagination and drops it when a second ID appears (LIBRARY-01)', async () => {
    const daily = { source: 'nodeseek' as const, id: 'daily', name: '日常' };
    categoryQuery.mockResolvedValue([{ ...daily, legacyCategoryKey: 'nodeseek:日常' }]);
    const cursor = { time: 1, ordinal: 12 };
    query.mockImplementation(async ({ after }) => (after ? page('last') : page('first', cursor)));
    await withLibrary(mount(), async (view) => {
      await selectDailyCategory(view);
      expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ legacyCategoryKey: 'nodeseek:日常' }));
      await act(async () => mockScreen.onLoadMore('favorites'));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(
          expect.objectContaining({ legacyCategoryKey: 'nodeseek:日常', after: cursor })
        )
      );
      await act(async () => {
        view.client.setQueryData(readerLibraryQueryKeys.categories('favorites', ['nodeseek']), [
          daily,
          { ...daily, id: '日常', match: 'id' },
          { ...daily, id: '日常', match: 'name' }
        ]);
      });
      await waitFor(() => expect(query.mock.calls.at(-1)?.[0].legacyCategoryKey).toBeUndefined());
      expect(mockScreen.categoryFilter).toBe('nodeseek:daily');
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      expect(view.getByRole('menuitem', { name: 'ID daily · 日常' })).toBeTruthy();
      query.mockResolvedValue(page('legacy'));
      await fireEvent.press(view.getByRole('menuitem', { name: '仅名称 · 日常' }));
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('legacy'));
      expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'name:nodeseek:日常' }));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      query.mockResolvedValue(page('identified'));
      await fireEvent.press(view.getByRole('menuitem', { name: 'ID 日常 · 日常' }));
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('identified'));
      expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'id:nodeseek:日常' }));
    });
  });

  it('queries only the active collection with filters selected through its controls', async () => {
    query.mockResolvedValue({ records: [] });
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await openSourceCategories(view, 'v2ex');
      await fireEvent.press(view.getByRole('menuitem', { name: '分享创造' }));
      await waitFor(() => expect(mockScreen.categoryFilter).toBe('v2ex:daily'));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith({
          collection: 'favorites',
          sources: ['nodeseek', 'v2ex'],
          source: 'v2ex',
          category: 'v2ex:daily',
          after: undefined
        })
      );

      await fireEvent.press(view.getByTestId('library-tab-users'));
      await waitFor(() => expect(view.getByTestId('library-users-ready')).toBeTruthy());
      expect(view.getByTestId('library-source-all').props.accessibilityState.selected).toBe(true);
      expect(view.queryByTestId('library-category-menu-button')).toBeNull();
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(
          expect.objectContaining({ collection: 'followedUsers', source: 'nodeseek', category: 'all' })
        )
      );

      await fireEvent.press(view.getByTestId('library-tab-history'));
      await waitFor(() => expect(view.getByTestId('library-history-ready')).toBeTruthy());
      expect(view.getByTestId('library-source-all').props.accessibilityState.selected).toBe(true);
      expect(view.getByLabelText('分类：全部')).toBeTruthy();
      await openSourceCategories(view, 'v2ex');
      await fireEvent.press(view.getByRole('menuitem', { name: '分享创造' }));
      await waitFor(() => expect(mockScreen.categoryFilter).toBe('v2ex:daily'));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(
          expect.objectContaining({ collection: 'history', source: 'v2ex', category: 'v2ex:daily' })
        )
      );
      expect(query.mock.calls.map(([request]) => [request.collection, request.source, request.category])).toEqual([
        ['favorites', 'all', 'all'],
        ['favorites', 'v2ex', 'all'],
        ['favorites', 'v2ex', 'v2ex:daily'],
        ['followedUsers', 'all', 'all'],
        ['followedUsers', 'nodeseek', 'all'],
        ['history', 'all', 'all'],
        ['history', 'v2ex', 'all'],
        ['history', 'v2ex', 'v2ex:daily']
      ]);
    });
  });
  it('appends a history page to the same visible date group without replacing earlier rows (LIBRARY-03)', async () => {
    mockInitialTab = 'history';
    const cursor = { time: 123, ordinal: 50 };
    query.mockImplementation(async ({ after }) => (after ? page('second') : page('first', cursor)));
    const current = () => mockListFrames.filter((frame) => frame.testID === 'library-history-ready').at(-1);
    await withLibrary(mount(), async () => {
      await waitFor(() => expect(current()?.data).toHaveLength(2));
      const initial = current()!;
      await act(async () => initial.onEndReached?.());
      await waitFor(() => expect(current()?.data).toHaveLength(3));
      expect(initial.data).toHaveLength(2);
      expect(current()?.data[0]).toBe(initial.data[0]);
      expect(current()?.data[1]).toBe(initial.data[1]);
      expect(current()?.data[2]).toMatchObject({ type: 'record', key: 'nodeseek:second', first: false });
    });
  });

  it('keeps each collection subscribed and rejects its old pagination callback after leaving and returning', async () => {
    const cursor = { time: 123, ordinal: 50 };
    query.mockImplementation(async ({ collection }) => page(collection, cursor));
    await withLibrary(mount(), async () => {
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(1));
      const favorites = mockScreen.favoriteRecords;
      const favoriteFrame = mockListFrames.filter((frame) => frame.testID === 'library-favorites-ready').at(-1);
      expect(favoriteFrame?.data.length).toBeGreaterThan(0);
      const hiddenLoad = favoriteFrame?.onEndReached;
      expect(hiddenLoad).toBeDefined();
      await act(async () => mockScreen.onTabChange('history'));
      await waitFor(() => expect(mockScreen.historyPages[0]?.records).toHaveLength(1));
      expect(mockScreen.favoriteRecords).toEqual(favorites);
      expect(mockListFrames.filter((frame) => frame.testID === 'library-favorites-ready').at(-1)?.data).toEqual(
        favoriteFrame?.data
      );
      const calls = query.mock.calls.length;
      await act(async () => hiddenLoad?.());
      expect(query).toHaveBeenCalledTimes(calls);
      await act(async () => mockScreen.onTabChange('favorites'));
      await waitFor(() => expect(mockScreen.libraryTab).toBe('favorites'));
      const callsAfterReturn = query.mock.calls.length;
      await act(async () => hiddenLoad?.());
      expect(query).toHaveBeenCalledTimes(callsAfterReturn);
      const currentFrame = mockListFrames.filter((frame) => frame.testID === 'library-favorites-ready').at(-1);
      await act(async () => currentFrame?.onEndReached?.());
      expect(query.mock.lastCall?.[0]).toMatchObject({ collection: 'favorites', after: cursor });
    });
  });
  it('keeps populated collection viewports idle across an unrelated route render', async () => {
    query.mockImplementation(async ({ collection }) =>
      collection === 'followedUsers'
        ? {
            records: [
              {
                storageKey: 'nodeseek:7',
                user: { ...testForumUser('nodeseek', '7', 'fixture'), topics: [] },
                followedAt: '2026-09-10T00:00:00Z'
              }
            ]
          }
        : page(collection)
    );
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(1));
      await fireEvent.press(view.getByTestId('library-tab-history'));
      await waitFor(() => expect(mockScreen.historyPages[0]?.records).toHaveLength(1));
      await fireEvent.press(view.getByTestId('library-tab-users'));
      await waitFor(() => expect(mockScreen.followedUsers).toHaveLength(1));
      await fireEvent.press(view.getByTestId('library-tab-favorites'));
      await waitFor(() => expect(mockScreen.libraryTab).toBe('favorites'));
      await waitFor(() => expect(mockScreen.categoryItems.some(({ value }) => value === 'nodeseek:daily')).toBe(true));
      const requestCount = query.mock.calls.length;
      mockListFrames.length = 0;

      await view.rerenderRoute();

      expect(query).toHaveBeenCalledTimes(requestCount);
      expect(mockListFrames).toHaveLength(0);
    });
  });
  it.each([true, false])('defers page and category reads until focused (cached page: %s)', async (cached) => {
    mockFocused = false;
    const client = createAppQueryClient();
    const sources = ['nodeseek'] as const;
    if (cached) {
      const key = readerLibraryQueryKeys.page({ collection: 'favorites', sources, source: 'all', category: 'all' });
      client.setQueryData(key, { pages: [page('cached')], pageParams: [undefined] });
    }
    query.mockResolvedValue(page('fresh'));
    await withLibrary(mount(sources, createEmptyReaderState(), client), async (view) => {
      if (cached) expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('cached');
      expect(query).not.toHaveBeenCalled();
      expect(categoryQuery).not.toHaveBeenCalled();
      mockFocused = true;
      await view.rerenderRoute();
      await waitFor(() => expect(categoryQuery).toHaveBeenCalledTimes(1));
      expect(query).toHaveBeenCalledTimes(cached ? 0 : 1);
    });
  });
});
