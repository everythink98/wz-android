import {
  mockStorageGetItem,
  mockStorageSetItem,
  type Deferred,
  standardTopic,
  mockSearchTopics,
  renderSearch,
  runSearch,
  resolveDeferred,
  rejectDeferred,
  setupSearchController
} from './searchControllerFixture';
import { lastTopicPage } from '../../helpers/topicPage';
import { describe, expect, it } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { actRejectAndWait } from '../../helpers/actAndWait';
import { type ReadGateway } from '@/sources/readGateway';

function mockHistoryStorage(initial: string[] = [], { blockFirstWrite = false } = {}) {
  const disk = new Map([['reader-search-history', JSON.stringify(initial)]]);
  const pending = Promise.withResolvers<void>();
  const writes: Promise<void>[] = [];
  mockStorageGetItem.mockImplementation(async (key) => disk.get(key) ?? null);
  mockStorageSetItem.mockImplementation((key, value) => {
    const gate = blockFirstWrite && writes.length === 0 ? pending.promise : Promise.resolve();
    const write = gate.then(() => {
      disk.set(key, value);
    });
    writes.push(write);
    return write;
  });
  return {
    pending,
    writes,
    getSaved: () => disk.get('reader-search-history'),
    getParsed: () => JSON.parse(disk.get('reader-search-history') ?? '[]') as string[],
    blockNextWrite: () => {
      const next = Promise.withResolvers<void>();
      mockStorageSetItem.mockImplementationOnce(() => next.promise);
      return next;
    }
  };
}

async function expectReopenedRecentSearches(gateway: ReadGateway, expected: string[]) {
  const { hook: reopened } = await renderSearch({ gateway });
  try {
    await waitFor(() => expect(reopened.result.current.recentSearches).toEqual(expected));
  } finally {
    await reopened.unmount();
  }
}

describe('search controller history', () => {
  setupSearchController();

  it.each([{ original: [] }, { original: ['A'] }])(
    'persists deletion during a pending history write from $original',
    async ({ original }) => {
      const storage = mockHistoryStorage(original, { blockFirstWrite: true });
      const { hook, gateway } = await renderSearch();
      try {
        await waitFor(() => expect(hook.result.current.recentSearches).toEqual(original));
        await runSearch(hook, { query: 'B', source: 'v2ex' });
        await waitFor(() => expect(storage.writes).toHaveLength(1));
        await act(async () => hook.result.current.removeRecentSearch('B'));
        expect(hook.result.current.recentSearches).toEqual(original);
        await hook.unmount();
        await act(async () => {
          storage.pending.resolve();
          await Promise.all(storage.writes);
        });
        await waitFor(() => expect(storage.getSaved()).toBe(JSON.stringify(original)));
        await hook.unmount();
        await expectReopenedRecentSearches(gateway, original);
      } finally {
        storage.pending.resolve();
        await Promise.allSettled(storage.writes);
        await hook.unmount();
        mockStorageGetItem.mockReset().mockResolvedValue(null);
        mockStorageSetItem.mockReset().mockResolvedValue(undefined);
      }
    }
  );

  it.each([false, true])(
    'retries a failed history write without invalidating a newer intent: %s',
    async (newerIntent) => {
      const storage = mockHistoryStorage([], { blockFirstWrite: true });
      const { hook } = await renderSearch();
      try {
        await runSearch(hook, { query: 'B', source: 'v2ex' });
        await waitFor(() => expect(storage.writes).toHaveLength(1));
        if (newerIntent) await act(async () => hook.result.current.removeRecentSearch('B'));
        await actRejectAndWait(
          storage.pending,
          () => Promise.allSettled(storage.writes),
          new Error('storage unavailable')
        );
        if (newerIntent) {
          await waitFor(() => expect(storage.writes).toHaveLength(2));
          await act(async () => hook.result.current.removeRecentSearch('missing'));
          expect(storage.getSaved()).toBe('[]');
        } else {
          expect(storage.writes).toHaveLength(1);
          await runSearch(hook, { query: 'B', source: 'v2ex' });
          await waitFor(() => expect(storage.getSaved()).toBe('["B"]'));
        }
        expect(storage.writes).toHaveLength(2);
      } finally {
        storage.pending.resolve();
        await Promise.allSettled(storage.writes);
        await hook.unmount();
        mockStorageGetItem.mockReset().mockResolvedValue(null);
        mockStorageSetItem.mockReset().mockResolvedValue(undefined);
      }
    }
  );

  it('persists a search submitted before saved history finishes loading', async () => {
    const storedHistory = Promise.withResolvers<string | null>();
    mockStorageGetItem.mockImplementationOnce(async () => storedHistory.promise);
    const { hook } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () => lastTopicPage([standardTopic])
    });

    await act(async () => {
      await hook.result.current.runSearch({ query: 'removed before restore', source: 'linuxdo' });
      hook.result.current.removeRecentSearch('removed before restore');
      await hook.result.current.runSearch({ query: 'new query', source: 'linuxdo' });
    });
    expect(hook.result.current.recentSearches).toEqual(['new query']);

    await resolveDeferred(storedHistory, JSON.stringify(['saved query', 'removed before restore']));

    await waitFor(() => {
      expect(hook.result.current.recentSearches).toEqual(['new query', 'saved query']);
      expect(mockStorageSetItem).toHaveBeenCalledWith(
        'reader-search-history',
        JSON.stringify(['new query', 'saved query'])
      );
    });
  });

  it.each([
    { label: 'full cap', prefixLength: 120 },
    { label: 'space at the cap', prefixLength: 119 }
  ])('keeps a re-added long query when saved history finishes loading ($label)', async ({ prefixLength }) => {
    const storedHistory = Promise.withResolvers<string | null>();
    mockStorageGetItem.mockReturnValueOnce(storedHistory.promise);
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic])
    });
    const displayedQuery = 'A'.repeat(prefixLength);
    const fullQuery = displayedQuery + ' over the history cap';
    const restoredQuery = displayedQuery.toLowerCase();

    await runSearch(hook, { query: fullQuery, source: 'v2ex' });
    expect(hook.result.current.recentSearches).toEqual([displayedQuery]);
    await act(async () => hook.result.current.removeRecentSearch(displayedQuery));
    expect(hook.result.current.recentSearches).toEqual([]);
    await runSearch(hook, { query: fullQuery.toLowerCase(), source: 'v2ex' });
    expect(hook.result.current.recentSearches).toEqual([restoredQuery]);

    await resolveDeferred(storedHistory, JSON.stringify([displayedQuery, 'saved query']));

    expect(hook.result.current.recentSearches).toEqual([restoredQuery, 'saved query']);
    expect(searchTopics.mock.calls.map(([request]) => request.query)).toContain(fullQuery.toLowerCase());
    await waitFor(() =>
      expect(mockStorageSetItem).toHaveBeenCalledWith(
        'reader-search-history',
        JSON.stringify([restoredQuery, 'saved query'])
      )
    );
  });

  it('does not overwrite saved history when the initial storage read fails', async () => {
    const storedHistory = Promise.withResolvers<string | null>();
    mockStorageGetItem.mockImplementationOnce(async () => storedHistory.promise);
    const { hook } = await renderSearch({ bareSemantic: true, searchTopics: mockSearchTopics() });

    await rejectDeferred(storedHistory, new Error('storage unavailable'));

    expect(hook.result.current.recentSearches).toEqual([]);
    expect(mockStorageSetItem).not.toHaveBeenCalled();
  });

  it.each(['add', 'remove'] as const)(
    'restores the last saved search history when the %s write fails',
    async (mode) => {
      const storage = mockHistoryStorage(['saved query']);
      const { hook, gateway, notify } = await renderSearch();
      let latestSaved: string[];
      let pending: Deferred<void> | undefined;
      try {
        await waitFor(() => expect(hook.result.current.recentSearches).toEqual(['saved query']));
        await runSearch(hook, { query: 'last successful search', source: 'v2ex' });
        latestSaved = ['last successful search', 'saved query'];
        await waitFor(() => expect(storage.getParsed()).toEqual(latestSaved));
        pending = storage.blockNextWrite();
        const change = async () => {
          if (mode === 'remove') {
            hook.result.current.removeRecentSearch('saved query');
          } else {
            await hook.result.current.runSearch({ query: 'new search', source: 'v2ex' });
          }
        };
        const edited = mode === 'remove' ? ['last successful search'] : ['new search', ...latestSaved];
        await act(change);
        expect(hook.result.current.recentSearches).toEqual(edited);
        await act(async () => pending!.reject(new Error('temporary local write failure')));
        expect(hook.result.current.recentSearches).toEqual(latestSaved);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('最近搜索保存失败'));
        await act(change);
        await waitFor(() => expect(storage.getParsed()).toEqual(edited));
        latestSaved = edited;
      } finally {
        pending?.resolve();
        await hook.unmount();
      }
      await expectReopenedRecentSearches(gateway, latestSaved);
    }
  );

  it('keeps a newer search intent after an older history write fails', async () => {
    const storage = mockHistoryStorage(['saved query']);
    const pending = storage.blockNextWrite();
    const { hook, notify } = await renderSearch();
    try {
      await waitFor(() => expect(hook.result.current.recentSearches).toEqual(['saved query']));
      await runSearch(hook, { query: 'first search', source: 'v2ex' });
      await waitFor(() => expect(mockStorageSetItem).toHaveBeenCalledTimes(1));
      await runSearch(hook, { query: 'second search', source: 'v2ex' });
      const latest = ['second search', 'first search', 'saved query'];
      expect(hook.result.current.recentSearches).toEqual(latest);
      await act(async () => pending.reject(new Error('temporary local write failure')));
      await waitFor(() => expect(storage.getParsed()).toEqual(latest));
      expect(hook.result.current.recentSearches).toEqual(latest);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      await hook.unmount();
    }
  });

  it('does not report a failed search history write after its route closes', async () => {
    const stored = JSON.stringify(['saved query']);
    mockStorageGetItem.mockResolvedValueOnce(stored);
    const pending = Promise.withResolvers<void>();
    mockStorageSetItem.mockImplementationOnce(() => pending.promise);
    const { hook, gateway, notify } = await renderSearch();
    try {
      await waitFor(() => expect(hook.result.current.recentSearches).toEqual(['saved query']));
      await act(async () => hook.result.current.removeRecentSearch('saved query'));
      await waitFor(() => expect(mockStorageSetItem).toHaveBeenCalledTimes(1));
    } finally {
      await hook.unmount();
      await act(async () => pending.reject(new Error('temporary local write failure')));
    }
    expect(notify).not.toHaveBeenCalled();
    mockStorageGetItem.mockResolvedValueOnce(stored);
    await expectReopenedRecentSearches(gateway, ['saved query']);
  });

  it('retries a failed history read before persisting a new search', async () => {
    mockStorageGetItem
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce(JSON.stringify(['saved query']));
    const { hook } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () => lastTopicPage([standardTopic])
    });
    await waitFor(() => expect(mockStorageGetItem).toHaveBeenCalledTimes(1));

    await runSearch(hook, { query: 'new query', source: 'linuxdo' });

    await waitFor(() => {
      expect(mockStorageGetItem).toHaveBeenCalledTimes(2);
      expect(hook.result.current.recentSearches).toEqual(['new query', 'saved query']);
      expect(mockStorageSetItem).toHaveBeenCalledWith(
        'reader-search-history',
        JSON.stringify(['new query', 'saved query'])
      );
    });
  });
});
