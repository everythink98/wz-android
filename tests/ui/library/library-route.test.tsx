import { inactiveReading } from '../../helpers/reading';
import { nativeHostMocks } from '../nativeHostMocks';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
    includeMappingHelper: false,
    onRender: (props: { data: unknown[]; onEndReached?: () => void; testID?: string }) => {
      mockListFrames.push(props);
    },
    renderItems: false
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
  it('reopens invalidated local records and categories from storage with the app query client', async () => {
    const client = createAppQueryClient();
    query.mockResolvedValueOnce(page('before')).mockResolvedValue(page('after'));
    const first = await mount(['nodeseek'], createEmptyReaderState(), client);
    await waitFor(() => expect(mockScreen.categoryItems.some(({ value }) => value === 'nodeseek:daily')).toBe(true));
    await first.unmount();
    categoryQuery.mockResolvedValue([{ source: 'nodeseek', id: 'new', name: '新分类' }]);
    await client.invalidateQueries({ queryKey: readerLibraryQueryKeys.collection('favorites') });
    const reopened = await mount(['nodeseek'], createEmptyReaderState(), client);
    try {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('after'));
      await waitFor(() => expect(mockScreen.categoryItems.some(({ value }) => value === 'nodeseek:new')).toBe(true));
    } finally {
      await reopened.unmount();
      client.clear();
    }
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
  it.each<{ tab: LibraryTab; collection: Parameters<typeof queryReaderPage>[0]['collection'] }>([
    { tab: 'favorites', collection: 'favorites' },
    { tab: 'users', collection: 'followedUsers' },
    { tab: 'history', collection: 'history' }
  ])('opens the $tab shortcut with only its own collection query', async ({ tab, collection }) => {
    mockInitialTab = tab;
    query.mockResolvedValue({ records: [] });
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(view.getByTestId(`library-${tab}-ready`)).toBeTruthy());
      expect(mockScreen.libraryTab).toBe(tab);
      expect(query.mock.calls.map(([request]) => request.collection)).toEqual([collection]);
    });
  });

  it.each(['tab', 'filter', 'background', 'replaced', 'rollback at capacity', 'unchanged'] as const)(
    'binds clear-history confirmation to the displayed records and list visit after %s',
    async (change) => {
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
        } else {
          const history = { ...data.history };
          if (change === 'rollback at capacity') delete history[`nodeseek:${MAX_HISTORY_RECORDS + 1}`];
          view.runtime.reader.dataRef.current = {
            ...data,
            history: change === 'replaced' ? { 'v2ex:456': true } : history
          };
        }
        if (change === 'tab' || change === 'filter' || change === 'background') {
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
    }
  );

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
              ? mockScreen.historyRecords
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
  it('honors a return to the visible source before a batched selection renders', async () => {
    query.mockImplementation(({ source }) => Promise.resolve(page(source ?? 'all')));
    await withLibrary(mount(['nodeseek']), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('all'));
      await act(async () => {
        await fireEvent.press(view.getByTestId('library-source-nodeseek'));
        await fireEvent.press(view.getByTestId('library-source-all'));
      });
      expect(mockScreen.sourceFilter).toBe('all');
      expect(mockScreen.switching).toBe(false);
      expect(query).toHaveBeenCalledTimes(1);
      expect(view.runtime.notify).not.toHaveBeenCalled();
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
      expect(mockScreen.historyRecords[0]?.topic.id).toBe('selected');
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
  it('keeps the current filter until an invalidated cached source has fresh records', async () => {
    const fresh = Promise.withResolvers<ReaderPage>();
    query.mockResolvedValueOnce(page('all')).mockResolvedValueOnce(page('expired')).mockReturnValue(fresh.promise);
    await withLibrary(mount(['nodeseek'], createEmptyReaderState(), createAppQueryClient()), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('all'));
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('expired'));
      await fireEvent.press(view.getByTestId('library-source-all'));
      await waitFor(() => expect(mockScreen.sourceFilter).toBe('all'));
      await actAndWait(() =>
        view.client.invalidateQueries({ queryKey: readerLibraryQueryKeys.collection('favorites'), refetchType: 'none' })
      );
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await waitFor(() => expect(query).toHaveBeenCalledTimes(3));
      expect(mockScreen.sourceFilter).toBe('all');
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('all');
      await act(async () => fresh.resolve(page('fresh')));
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('fresh'));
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
  it('keeps the loaded history action mounted while a different collection is loading', async () => {
    mockInitialTab = 'history';
    const favorites = Promise.withResolvers<ReaderPage>();
    query.mockImplementation((request) =>
      request.collection === 'favorites' ? favorites.promise : Promise.resolve(page('first'))
    );
    const data = createEmptyReaderState();
    data.history = { 'nodeseek:123': true };
    data.counts.history = 1;
    await withLibrary(mount(['nodeseek'], data), async (view) => {
      await waitFor(() => expect(view.getByTestId('library-history-ready')).toBeTruthy());
      const clearHistory = view.getByText('清空历史');
      await fireEvent.press(view.getByTestId('library-tab-favorites'));
      expect(view.getByText('清空历史')).toBe(clearHistory);
      expect(view.getByLabelText('清空历史')).toBeDisabled();
      await act(async () => favorites.resolve(page('favorite')));
      await waitFor(() => expect(view.queryByText('清空历史')).toBeNull());
      expect(view.getByText('清空历史', { includeHiddenElements: true })).toBe(clearHistory);
      await fireEvent.press(view.getByTestId('library-tab-history'));
      expect(view.getByText('清空历史')).toBe(clearHistory);
    });
  });

  it('preserves loaded pages when only the enabled source order changes', async () => {
    const cursor = { time: 123, ordinal: 50 };
    query.mockImplementation(async (request) => (request.after ? page('second') : page('first', cursor)));
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(1));
      await act(async () =>
        mockListFrames.findLast((frame) => frame.testID === 'library-favorites-ready')!.onEndReached!()
      );
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(2));
      await view.rerenderRoute({ ...view.runtime, enabledSources: ['v2ex', 'nodeseek'] });
      expect(mockScreen.favoriteRecords.map((record) => record.topic.id)).toEqual(['first', 'second']);
      expect(query).toHaveBeenCalledTimes(2);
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

  it('retries a failed local category read without discarding the loaded collection', async () => {
    query.mockResolvedValue(page('kept'));
    categoryQuery.mockRejectedValueOnce(new Error('category read failed')).mockResolvedValue(localCategories);
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(view.getByLabelText('重新加载分类')).toBeTruthy());
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('kept');
      await fireEvent.press(view.getByLabelText('重新加载分类'));
      await waitFor(() => expect(view.getByLabelText('分类：全部')).toBeTruthy());
      expect(categoryQuery).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('kept');
    });
  });
  it('opens the complete local category catalog without relying on the remote feed catalog', async () => {
    query.mockResolvedValue(page('first-page'));
    categoryQuery.mockResolvedValue([{ source: 'nodeseek', id: 'archive', name: '旧记录分类' }]);
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await openSourceCategories(view, 'nodeseek');
      await fireEvent.press(view.getByRole('menuitem', { name: '旧记录分类' }));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'nodeseek:archive' }))
      );
      expect(categoryQuery).toHaveBeenCalledTimes(1);
      expect(categoryQuery).toHaveBeenCalledWith({ collection: 'favorites', sources: ['nodeseek'] });
      await waitFor(() => expect(view.getByLabelText('分类：旧记录分类')).toBeTruthy());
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
  it('starts a changed source with all categories without querying the previous source category', async () => {
    query.mockResolvedValue({ records: [] });
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await selectDailyCategory(view);

      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await waitFor(() => expect(mockScreen.sourceFilter).toBe('v2ex'));
      expect(view.getByTestId('library-favorites-ready')).toBeTruthy();
      const changedSourceRequests = query.mock.calls
        .map(([request]) => request)
        .filter(({ source }) => source === 'v2ex');
      expect(changedSourceRequests[0]).toEqual({
        collection: 'favorites',
        sources: ['nodeseek', 'v2ex'],
        source: 'v2ex',
        category: 'all',
        after: undefined
      });
      expect(changedSourceRequests.every(({ category }) => category === 'all')).toBe(true);
      expect(view.getByLabelText('分类：全部')).toBeTruthy();
    });
  });
  it('preserves the selected category without querying again when its source is pressed again', async () => {
    query.mockResolvedValue({ records: [] });
    await withLibrary(mount(['nodeseek', 'v2ex']), async (view) => {
      await selectDailyCategory(view);
      const calls = query.mock.calls.length;

      await fireEvent.press(view.getByTestId('library-source-nodeseek'));

      expect(view.getByLabelText('分类：日常')).toBeTruthy();
      expect(query).toHaveBeenCalledTimes(calls);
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
      await waitFor(() => expect(mockScreen.historyRecords).toHaveLength(1));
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
      await waitFor(() => expect(mockScreen.historyRecords).toHaveLength(1));
      await fireEvent.press(view.getByTestId('library-tab-users'));
      await waitFor(() => expect(mockScreen.followedUsers).toHaveLength(1));
      await fireEvent.press(view.getByTestId('library-tab-favorites'));
      await waitFor(() => expect(mockScreen.libraryTab).toBe('favorites'));
      await waitFor(() => expect(mockScreen.categoryItems.some(({ value }) => value === 'nodeseek:daily')).toBe(true));
      const datasets = [mockScreen.favoriteRecords, mockScreen.historyRecords, mockScreen.followedUsers];
      const requestCount = query.mock.calls.length;
      mockListFrames.length = 0;

      await view.rerenderRoute();

      expect(mockScreen.favoriteRecords).toBe(datasets[0]);
      expect(mockScreen.historyRecords).toBe(datasets[1]);
      expect(mockScreen.followedUsers).toBe(datasets[2]);
      expect(query).toHaveBeenCalledTimes(requestCount);
      expect(mockListFrames).toHaveLength(0);
    });
  });
  it('loads only the selected collection and appends the returned cursor page', async () => {
    const cursor = { time: 123, ordinal: 50 };
    query.mockResolvedValueOnce(page('1', cursor)).mockResolvedValueOnce(page('2')).mockResolvedValue(page('3'));
    await withLibrary(mount(), async () => {
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(1));
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][0]).toMatchObject({ collection: 'favorites', after: undefined });
      await act(async () => mockScreen.onLoadMore('favorites'));
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(2));
      expect(query.mock.calls[1][0].after).toEqual(cursor);
      await act(async () => mockScreen.onTabChange('history'));
      await waitFor(() => expect(mockScreen.historyRecords).toHaveLength(1));
      expect(query.mock.calls.map(([request]) => request.collection)).toEqual(['favorites', 'favorites', 'history']);
    });
  });
  it('rejects late results from an old filter and only refreshes the affected active collection', async () => {
    const oldPage = Promise.withResolvers<ReaderPage>();
    query.mockReturnValueOnce(oldPage.promise).mockResolvedValue(page('current'));
    await withLibrary(mount(), async (view) => {
      await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
      await act(async () => mockScreen.onCategoryFilter('nodeseek:daily'));
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('current'));
      await act(async () => oldPage.resolve(page('stale')));
      expect(mockScreen.favoriteRecords[0].topic.id).toBe('current');
      await actAndWait(() => view.client.invalidateQueries({ queryKey: ['reader-library', 'history'] }));
      expect(query).toHaveBeenCalledTimes(2);
      await actAndWait(() => view.client.invalidateQueries({ queryKey: ['reader-library', 'favorites'] }));
      expect(query).toHaveBeenCalledTimes(3);
    });
  });
  it('does not issue database queries while the route is inactive', async () => {
    mockFocused = false;
    await withLibrary(mount(), async () => {
      expect(query).not.toHaveBeenCalled();
    });
  });
});
