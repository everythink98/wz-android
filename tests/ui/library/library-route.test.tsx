import { nativeHostMocks } from '../nativeHostMocks';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Alert } from 'react-native';
import { act, fireEvent, render, waitFor } from '../render';
import React from 'react';
import type { ComponentProps } from 'react';
import { LibraryRoute } from '@/features/library/LibraryRoute';
import { LibraryRouteRuntimeProvider } from '@/features/library/LibraryRouteRuntime';
import type { LibraryScreen } from '@/features/library/LibraryScreen';
import { queryReaderCategories, queryReaderPage } from '@/platform/storage/readerDataStore';
import { createAppQueryClient, readerLibraryQueryKeys } from '@/platform/query/serverState';
import type { ReaderPage } from '@/platform/storage/readerDatabase';
import { createEmptyReaderState } from '@/domain/reader/readerRecordState';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import type { Source } from '@/domain/forum/sourceCatalog';
import type { LibraryTab } from '@/domain/forum/feed';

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
jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    FlashList: ReactModule.forwardRef(function List(
      props: {
        testID?: string;
        data: unknown[];
        onEndReached?: () => void;
        ListHeaderComponent?: React.ReactNode;
        ListEmptyComponent?: React.ReactNode;
        ListFooterComponent?: React.ReactNode;
      },
      ref
    ) {
      mockListFrames.push(props);
      ReactModule.useImperativeHandle(ref, () => ({ scrollToOffset: () => undefined }));
      return ReactModule.createElement(
        View,
        { testID: props.testID },
        props.ListHeaderComponent,
        !props.data.length && props.ListEmptyComponent,
        props.ListFooterComponent
      );
    })
  };
});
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
      topic: {
        source: 'nodeseek',
        id,
        title: id,
        author: 'fixture',
        createdAt: '2026-09-10T00:00:00Z',
        url: `https://www.nodeseek.com/post-${id}-1`
      },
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
    enabledSources,
    notify: jest.fn(),
    topicStateIndex: createTopicListItemStateIndex(data),
    reader: { commit: jest.fn(), data, dataRef: { current: data }, loaded: true }
  };
  const view = await render(
    <QueryClientProvider client={client}>
      <LibraryRouteRuntimeProvider value={value}>
        <LibraryRoute />
      </LibraryRouteRuntimeProvider>
    </QueryClientProvider>
  );
  return { ...view, client, runtime: value };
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
      const view = await mount(['nodeseek'], data);
      try {
        await waitFor(() => expect(view.getByTestId('library-history-ready')).toBeTruthy());
        expect(mockScreen.historyCountToClear).toBe(visible ? 2 : 0);
      } finally {
        await view.unmount();
        view.client.clear();
      }
    }
  );
  it.each<{ tab: LibraryTab; collection: Parameters<typeof queryReaderPage>[0]['collection'] }>([
    { tab: 'favorites', collection: 'favorites' },
    { tab: 'users', collection: 'followedUsers' },
    { tab: 'history', collection: 'history' }
  ])('opens the $tab shortcut with only its own collection query', async ({ tab, collection }) => {
    mockInitialTab = tab;
    query.mockResolvedValue({ records: [] });
    const view = await mount();
    try {
      await waitFor(() => expect(view.getByTestId(`library-${tab}-ready`)).toBeTruthy());
      expect(mockScreen.libraryTab).toBe(tab);
      expect(query.mock.calls.map(([request]) => request.collection)).toEqual([collection]);
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });

  it.each(['tab', 'filter', 'background', 'replaced', 'unchanged'] as const)(
    'binds clear-history confirmation to the displayed records and list visit after %s',
    async (change) => {
      mockInitialTab = 'history';
      query.mockResolvedValue(page('123'));
      const data = createEmptyReaderState();
      data.history = { 'nodeseek:123': true };
      data.counts.history = 1;
      const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      const view = await mount(['nodeseek', 'v2ex'], data);
      const request = async () => {
        await fireEvent.press(view.getByLabelText('清空历史'));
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
          view.runtime.reader.dataRef.current = {
            ...data,
            history: change === 'replaced' ? { 'v2ex:456': true } : { ...data.history }
          };
        }
        await act(() => clear());
        if (change !== 'unchanged') {
          expect(view.runtime.reader.commit).not.toHaveBeenCalled();
          view.runtime.reader.dataRef.current = data;
          const current = await request();
          await act(() => current());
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

  it('keeps the loaded history action mounted while a different collection is loading', async () => {
    mockInitialTab = 'history';
    const favorites = Promise.withResolvers<ReaderPage>();
    query.mockImplementation((request) =>
      request.collection === 'favorites' ? favorites.promise : Promise.resolve(page('first'))
    );
    const data = createEmptyReaderState();
    data.history = { 'nodeseek:123': true };
    data.counts.history = 1;
    const view = await mount(['nodeseek'], data);
    try {
      await waitFor(() => expect(view.getByTestId('library-history-ready')).toBeTruthy());
      const clearHistory = view.getByText('清空历史');
      await fireEvent.press(view.getByTestId('library-tab-favorites'));
      expect(view.queryByText('清空历史')).toBeNull();
      expect(view.getByText('清空历史', { includeHiddenElements: true })).toBe(clearHistory);

      await act(async () => favorites.resolve(page('favorite')));
      await fireEvent.press(view.getByTestId('library-tab-history'));
      expect(view.getByText('清空历史')).toBe(clearHistory);
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });

  it('preserves loaded pages when only the enabled source order changes', async () => {
    const cursor = { time: 123, ordinal: 50 };
    query.mockImplementation(async (request) => (request.after ? page('second') : page('first', cursor)));
    const view = await mount(['nodeseek', 'v2ex']);
    try {
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(1));
      await act(async () =>
        mockListFrames.findLast((frame) => frame.testID === 'library-favorites-ready')!.onEndReached!()
      );
      await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(2));
      await view.rerender(
        <QueryClientProvider client={view.client}>
          <LibraryRouteRuntimeProvider value={{ ...view.runtime, enabledSources: ['v2ex', 'nodeseek'] }}>
            <LibraryRoute />
          </LibraryRouteRuntimeProvider>
        </QueryClientProvider>
      );
      expect(mockScreen.favoriteRecords.map((record) => record.topic.id)).toEqual(['first', 'second']);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      await view.unmount();
      view.client.clear();
    }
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
    const view = await mount(['nodeseek', 'v2ex']);
    try {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
      await waitFor(() => expect(mockScreen.categoryFilter).toBe('nodeseek:daily'));
      await view.rerender(
        <QueryClientProvider client={view.client}>
          <LibraryRouteRuntimeProvider value={{ ...view.runtime, enabledSources: ['nodeseek'] }}>
            <LibraryRoute />
          </LibraryRouteRuntimeProvider>
        </QueryClientProvider>
      );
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
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });

  it('drops a deleted category before publishing the new local category catalog to the screen', async () => {
    query.mockImplementation(async ({ category }) => page(category === 'all' ? 'all-page' : 'selected-page'));
    const view = await mount(['nodeseek', 'v2ex']);
    try {
      await waitFor(() => expect(view.getByTestId('library-category-menu-button')).toBeEnabled());
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
      await waitFor(() => expect(view.getByLabelText('分类：日常')).toBeTruthy());
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('selected-page'));

      mockCategoryFrames.length = 0;
      categoryQuery.mockResolvedValue(localCategories.filter(({ source }) => source === 'v2ex'));
      await act(async () => {
        await view.client.invalidateQueries({
          queryKey: readerLibraryQueryKeys.categories('favorites', ['nodeseek', 'v2ex'])
        });
      });
      await waitFor(() => expect(view.getByLabelText('分类：全部')).toBeTruthy());
      const updated = mockCategoryFrames.filter(({ options }) => !options.includes('nodeseek:daily'));
      expect(updated.length).toBeGreaterThan(0);
      expect(updated.every(({ selected }) => selected === 'all')).toBe(true);
      await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('all-page'));
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('recovers a collection read in place and retries a failed next page only at its original cursor', async () => {
    const cursor = { time: 123, ordinal: 50 };
    const nextPage = Promise.withResolvers<ReaderPage>();
    query
      .mockRejectedValueOnce(new Error('first read failed'))
      .mockResolvedValueOnce(page('first', cursor))
      .mockRejectedValueOnce(new Error('next read failed'))
      .mockReturnValueOnce(nextPage.promise);
    const view = await mount();
    try {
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
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });

  it('retries a failed local category read without discarding the loaded collection', async () => {
    query.mockResolvedValue(page('kept'));
    categoryQuery.mockRejectedValueOnce(new Error('category read failed')).mockResolvedValue(localCategories);
    const view = await mount();
    try {
      await waitFor(() => expect(view.getByLabelText('重新加载分类')).toBeTruthy());
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('kept');
      await fireEvent.press(view.getByLabelText('重新加载分类'));
      await waitFor(() => expect(view.getByLabelText('分类：全部')).toBeTruthy());
      expect(categoryQuery).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('kept');
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('opens the complete local category catalog without relying on the remote feed catalog', async () => {
    query.mockResolvedValue(page('first-page'));
    categoryQuery.mockResolvedValue([{ source: 'nodeseek', id: 'archive', name: '旧记录分类' }]);
    const view = await mount();
    try {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '旧记录分类' }));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'nodeseek:archive' }))
      );
      expect(categoryQuery).toHaveBeenCalledTimes(1);
      expect(categoryQuery).toHaveBeenCalledWith({ collection: 'favorites', sources: ['nodeseek'] });
      expect(view.getByLabelText('分类：旧记录分类')).toBeTruthy();
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('queries only the active collection with filters selected through its controls', async () => {
    query.mockResolvedValue({ records: [] });
    const view = await mount(['nodeseek', 'v2ex']);
    try {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '分享创造' }));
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
      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '分享创造' }));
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
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('starts a changed source with all categories without querying the previous source category', async () => {
    query.mockResolvedValue({ records: [] });
    const view = await mount(['nodeseek', 'v2ex']);
    try {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(
          expect.objectContaining({ collection: 'favorites', source: 'nodeseek', category: 'nodeseek:daily' })
        )
      );

      await fireEvent.press(view.getByTestId('library-source-v2ex'));
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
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
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('preserves the selected category without querying again when its source is pressed again', async () => {
    query.mockResolvedValue({ records: [] });
    const view = await mount(['nodeseek', 'v2ex']);
    try {
      await waitFor(() => expect(view.getByTestId('library-favorites-ready')).toBeTruthy());
      await fireEvent.press(view.getByTestId('library-source-nodeseek'));
      await fireEvent.press(view.getByTestId('library-category-menu-button'));
      await fireEvent.press(view.getByRole('menuitem', { name: '日常' }));
      await waitFor(() =>
        expect(query).toHaveBeenLastCalledWith(
          expect.objectContaining({ collection: 'favorites', source: 'nodeseek', category: 'nodeseek:daily' })
        )
      );
      const calls = query.mock.calls.length;

      await fireEvent.press(view.getByTestId('library-source-nodeseek'));

      expect(view.getByLabelText('分类：日常')).toBeTruthy();
      expect(query).toHaveBeenCalledTimes(calls);
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('keeps each collection subscribed and rejects its old pagination callback after leaving and returning', async () => {
    const cursor = { time: 123, ordinal: 50 };
    query.mockImplementation(async ({ collection }) => page(collection, cursor));
    const view = await mount();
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
    await view.unmount();
    view.client.clear();
  });
  it('keeps populated collection viewports idle across an unrelated route render', async () => {
    query.mockImplementation(async ({ collection }) =>
      collection === 'followedUsers'
        ? {
            records: [
              {
                user: {
                  source: 'nodeseek',
                  id: '7',
                  username: 'fixture',
                  url: 'https://www.nodeseek.com/space/7',
                  topics: []
                },
                followedAt: '2026-09-10T00:00:00Z'
              }
            ]
          }
        : page(collection)
    );
    const view = await mount();
    try {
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

      await view.rerender(
        <QueryClientProvider client={view.client}>
          <LibraryRouteRuntimeProvider value={view.runtime}>
            <LibraryRoute />
          </LibraryRouteRuntimeProvider>
        </QueryClientProvider>
      );

      expect(mockScreen.favoriteRecords).toBe(datasets[0]);
      expect(mockScreen.historyRecords).toBe(datasets[1]);
      expect(mockScreen.followedUsers).toBe(datasets[2]);
      expect(query).toHaveBeenCalledTimes(requestCount);
      expect(mockListFrames).toHaveLength(0);
    } finally {
      await view.unmount();
      view.client.clear();
    }
  });
  it('loads only the selected collection and appends the returned cursor page', async () => {
    const cursor = { time: 123, ordinal: 50 };
    query.mockResolvedValueOnce(page('1', cursor)).mockResolvedValueOnce(page('2')).mockResolvedValue(page('3'));
    const view = await mount();
    await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(1));
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatchObject({ collection: 'favorites', after: undefined });
    await act(async () => mockScreen.onLoadMore('favorites'));
    await waitFor(() => expect(mockScreen.favoriteRecords).toHaveLength(2));
    expect(query.mock.calls[1][0].after).toEqual(cursor);
    await act(async () => mockScreen.onTabChange('history'));
    await waitFor(() => expect(mockScreen.historyRecords).toHaveLength(1));
    expect(query.mock.calls.map(([request]) => request.collection)).toEqual(['favorites', 'favorites', 'history']);
    await view.unmount();
    view.client.clear();
  });
  it('rejects late results from an old filter and only refreshes the affected active collection', async () => {
    let resolveOld!: (value: ReaderPage) => void;
    query
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          })
      )
      .mockResolvedValue(page('current'));
    const view = await mount();
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    await act(async () => mockScreen.onCategoryFilter('nodeseek:daily'));
    await waitFor(() => expect(mockScreen.favoriteRecords[0]?.topic.id).toBe('current'));
    await act(async () => resolveOld(page('stale')));
    expect(mockScreen.favoriteRecords[0].topic.id).toBe('current');
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ['reader-library', 'history'] });
    });
    expect(query).toHaveBeenCalledTimes(2);
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ['reader-library', 'favorites'] });
    });
    expect(query).toHaveBeenCalledTimes(3);
    await view.unmount();
    view.client.clear();
  });
  it('does not issue database queries while the route is inactive', async () => {
    mockFocused = false;
    const view = await mount();
    expect(query).not.toHaveBeenCalled();
    await view.unmount();
    view.client.clear();
  });
});
