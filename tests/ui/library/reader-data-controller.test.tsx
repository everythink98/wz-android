import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { useLayoutEffect } from 'react';
import { createRoot } from 'test-renderer';
import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';
import { libraryPageOptions } from '@/features/library/useLibrarySelection';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { importReaderDataBackup, queryReaderPage } from '@/platform/storage/readerDataStore';
import { createSqliteExecutor } from '@/platform/storage/sqliteExecutor';
import { createQueryTestWrapper } from '../QueryTestWrapper';
import {
  createEmptyReaderState,
  type ReaderChange,
  type ReaderCommand,
  type ReaderState
} from '@/domain/reader/readerRecordState';
import type { Topic } from '@/domain/forum/models';
const mockLoad = jest.fn<() => Promise<ReaderState>>();
const mockCommit = jest.fn<(command: ReaderCommand) => Promise<ReaderChange>>();
const mockImport = jest.mocked(importReaderDataBackup);
const mockExport = jest.fn<() => Promise<string>>();
const mockFreezeListeners = new Set<() => void>();
jest.mock('@/platform/storage/readerDataStore', () => ({
  loadReaderState: () => mockLoad(),
  queryReaderPage: jest.fn(),
  subscribeReaderStorageFreeze: (listener: () => void) => {
    mockFreezeListeners.add(listener);
    return () => mockFreezeListeners.delete(listener);
  },
  commitReaderCommand: (command: ReaderCommand) => mockCommit(command),
  importReaderDataBackup: jest.fn(),
  exportReaderDataBackup: () => mockExport()
}));
import { useReaderRuntime } from '@/app/useReaderRuntime';
import { createTestTopic } from '../../helpers/topicFixtures';
const topic: Topic = createTestTopic('nodeseek', '1', { title: 'Topic', createdAt: '2026-01-01T00:00:00Z' });
const favorite: ReaderCommand = { type: 'favorite', topic, enabled: true, at: topic.createdAt };
const added: ReaderChange = {
  membership: [{ collection: 'favorites', key: 'nodeseek:1', present: true }],
  counts: { favorites: 1 },
  changed: ['favorites']
};
function freezeStorage(reason: string) {
  return async () => {
    for (const listener of mockFreezeListeners) listener();
    throw new AggregateError([], reason);
  };
}

let client: QueryClient;

async function setup() {
  const notify = jest.fn();
  const hook = await renderHook(useReaderRuntime, {
    initialProps: { notify },
    wrapper: createQueryTestWrapper(client)
  });
  await waitFor(() => expect(hook.result.current.readerDataLoaded).toBe(true));
  return { hook, notify };
}
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.clearAllMocks();
  mockFreezeListeners.clear();
  mockLoad.mockResolvedValue(createEmptyReaderState());
  mockCommit.mockResolvedValue(added);
  mockImport.mockResolvedValue(createEmptyReaderState());
  mockExport.mockResolvedValue('{}');
});
afterEach(() => client.clear());

describe('reader command optimistic persistence', () => {
  it('publishes a new visit once and still applies an eviction reported by storage', async () => {
    const commits: ReaderState[] = [];
    const notify = jest.fn();
    const hook = await renderHook(
      () => {
        const reader = useReaderRuntime({ notify });
        useLayoutEffect(() => {
          commits.push(reader.readerData);
        }, [reader.readerData]);
        return reader;
      },
      { wrapper: createQueryTestWrapper(client) }
    );
    await waitFor(() => expect(hook.result.current.readerDataLoaded).toBe(true));
    const save = Promise.withResolvers<ReaderChange>();
    mockCommit.mockReturnValueOnce(save.promise);
    commits.length = 0;
    await act(() => hook.result.current.commitReaderData({ type: 'visit', topic, at: topic.createdAt }));
    expect(commits).toHaveLength(1);
    const saved: ReaderChange = {
      membership: [{ collection: 'history', key: 'nodeseek:1', present: true }],
      counts: { history: 1 },
      changed: ['history']
    };
    await act(() => save.resolve(saved));
    expect(commits).toHaveLength(1);
    expect(hook.result.current.readerDataRef.current).toEqual(commits[0]);
    mockCommit.mockResolvedValueOnce(saved);
    await act(() => hook.result.current.commitReaderData({ type: 'visit', topic, at: topic.createdAt }));
    expect(hook.result.current.readerData.history).toEqual({ 'nodeseek:1': true });
    expect(hook.result.current.readerData.counts.history).toBe(1);

    mockCommit.mockResolvedValueOnce({
      membership: [
        { collection: 'history', key: 'nodeseek:2', present: true },
        { collection: 'history', key: 'nodeseek:1', present: false }
      ],
      counts: { history: 1 },
      changed: ['history']
    });
    await act(() =>
      hook.result.current.commitReaderData({ type: 'visit', topic: { ...topic, id: '2' }, at: topic.createdAt })
    );
    expect(hook.result.current.readerData.history).toEqual({ 'nodeseek:2': true });
    expect(hook.result.current.readerData.counts.history).toBe(1);
  });
  it('keeps a later pending visit projected across confirmation, then rolls only that visit back', async () => {
    const first = Promise.withResolvers<ReaderChange>();
    const second = Promise.withResolvers<ReaderChange>();
    mockCommit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { hook } = await setup();
    await act(() => {
      hook.result.current.commitReaderData(favorite);
      hook.result.current.commitReaderData({ type: 'visit', topic, at: topic.createdAt });
    });
    expect(hook.result.current.readerData.history).toEqual({ 'nodeseek:1': true });
    await act(() => first.resolve(added));
    expect(hook.result.current.readerData.history).toEqual({ 'nodeseek:1': true });
    expect(hook.result.current.readerData.favorites).toEqual({ 'nodeseek:1': true });
    await act(() => second.reject(new Error('write failed')));
    expect(hook.result.current.readerData.favorites).toEqual({ 'nodeseek:1': true });
    expect(hook.result.current.readerData.history).toEqual({});
    expect(hook.result.current.readerData.counts).toEqual({ favorites: 1, history: 0, followedUsers: 0 });
  });

  it('keeps durable command invalidation after the observing runtime unmounts', async () => {
    const pending = Promise.withResolvers<ReaderChange>();
    mockCommit.mockReturnValueOnce(pending.promise);
    const { hook, notify } = await setup();
    const favorites = readerLibraryQueryKeys.categories('favorites', ['nodeseek']);
    client.setQueryData(favorites, []);
    await act(async () => hook.result.current.commitReaderData(favorite));
    await hook.unmount();
    await act(async () => pending.resolve(added));
    expect(client.getQueryState(favorites)?.isInvalidated).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)(
    'keeps current reader hydration and commands after StrictMode retires a late %s load',
    async (outcome) => {
      const pending = Promise.withResolvers<ReaderState>();
      mockLoad.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(createEmptyReaderState());
      const notify = jest.fn();
      const Wrapper = createQueryTestWrapper(client);
      let controller!: ReturnType<typeof useReaderRuntime>;
      let setups = 0;
      function Harness() {
        controller = useReaderRuntime({ notify });
        useLayoutEffect(() => {
          setups += 1;
        }, []);
        return null;
      }
      const root = createRoot({ isStrictMode: true });
      try {
        await act(async () =>
          root.render(
            <Wrapper>
              <Harness />
            </Wrapper>
          )
        );
        expect(setups).toBe(2);
        expect(controller.readerStatus).toBe('ready');
        await act(async () => {
          if (outcome === 'success') pending.resolve(createEmptyReaderState());
          else pending.reject(new Error('old reader load failure'));
          controller.commitReaderData(favorite);
        });
        expect(mockLoad).toHaveBeenCalledTimes(2);
        expect(mockCommit).toHaveBeenCalledTimes(1);
        expect(controller.readerData.counts.favorites).toBe(1);
        expect(notify).not.toHaveBeenCalled();
      } finally {
        pending.resolve(createEmptyReaderState());
        await act(async () => root.unmount());
      }
    }
  );
  it('rebases later settings after an earlier favorite fails without keeping its uncommitted record', async () => {
    const first = Promise.withResolvers<ReaderChange>();
    const second = Promise.withResolvers<ReaderChange>();
    mockCommit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { hook } = await setup();
    await act(async () => {
      hook.result.current.commitReaderData(favorite);
      hook.result.current.commitReaderData({ type: 'settings', patch: { theme: 'dark' } });
    });
    await act(async () => first.reject(new Error('first failed')));
    expect(hook.result.current.readerData.favorites).toEqual({});
    expect(hook.result.current.readerData.settings.theme).toBe('dark');
    expect(hook.result.current.readerDataRef.current).toBe(hook.result.current.readerData);
    await act(async () =>
      second.resolve({
        membership: [],
        counts: {},
        changed: [],
        settings: { ...createEmptyReaderState().settings, theme: 'dark' }
      })
    );
    expect(hook.result.current.readerData.settings.theme).toBe('dark');
  });
  it('does not turn a queued disable into enable when an earlier enable fails', async () => {
    const first = Promise.withResolvers<ReaderChange>();
    const second = Promise.withResolvers<ReaderChange>();
    mockCommit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { hook } = await setup();
    await act(async () => {
      hook.result.current.commitReaderData(favorite);
      hook.result.current.commitReaderData({ ...favorite, enabled: false });
    });
    await act(async () => first.reject(new Error('first failed')));
    expect(hook.result.current.readerData.counts.favorites).toBe(0);
    await act(async () => second.resolve({ membership: [], counts: {}, changed: [] }));
    expect(hook.result.current.readerData.favorites).toEqual({});
    expect(mockCommit.mock.calls[1][0]).toMatchObject({ type: 'favorite', enabled: false });
  });
  it.each(['visit', 'import', 'read only'])(
    'never publishes a mixed history when a two-page refresh overlaps %s (LIBRARY-03)',
    async (action) => {
      const { enqueue } = createSqliteExecutor('frozen', 'rollback failed');
      const rows = Array.from({ length: 60 }, (_, index) => ({
        topic: { ...topic, id: String(index + 1) },
        savedAt: new Date(60 - index).toISOString()
      }));
      const state = createEmptyReaderState();
      state.history = Object.fromEntries(rows.map(({ topic }) => [`nodeseek:${topic.id}`, true]));
      state.counts.history = rows.length;
      mockLoad.mockResolvedValue(state);
      jest.mocked(queryReaderPage).mockImplementation(({ after }) =>
        enqueue(async () => {
          const remaining = rows.filter((row) => !after || Date.parse(row.savedAt) < after.time);
          const records = remaining.slice(0, 50);
          const next = remaining.length > 50 ? { time: Date.parse(records[49]!.savedAt), ordinal: 1 } : undefined;
          return { records, next };
        })
      );
      const last = rows.at(-1)!;
      const newest = new Date(61).toISOString();
      const moveLastToFront = () => {
        rows.pop();
        rows.unshift({ ...last, savedAt: newest });
      };
      mockCommit.mockImplementation(() =>
        enqueue(async () => {
          moveLastToFront();
          return { membership: [], counts: {}, changed: ['history'] } satisfies ReaderChange;
        })
      );
      mockImport.mockImplementation(() =>
        enqueue(async () => {
          moveLastToFront();
          return state;
        })
      );
      const { hook } = await setup();
      const options = libraryPageOptions({
        collection: 'history',
        sources: ['nodeseek'],
        source: 'all',
        category: 'all'
      });
      const observer = new InfiniteQueryObserver(client, options);
      const counts: number[] = [];
      const stop = observer.subscribe(({ data }) => {
        if (data?.pages.length === 2) counts.push(data.pages.flatMap((page) => page.records).length);
      });
      try {
        await observer.refetch();
        await observer.fetchNextPage();
        expect(queryReaderPage).toHaveBeenCalledTimes(2);
        const favorites = readerLibraryQueryKeys.categories('favorites', ['nodeseek']);
        client.setQueryData(favorites, []);
        const categories = Promise.withResolvers<string[]>();
        const other = client
          .fetchQuery({ queryKey: favorites, queryFn: () => categories.promise })
          .catch(() => undefined);
        // Each page has its own place in the storage queue. A write can precede the second read.
        const refresh = observer.refetch();
        observer.setOptions({ ...options, enabled: false });
        await act(async () => {
          if (action === 'visit')
            hook.result.current.commitReaderData({ type: 'visit', topic: last.topic, at: newest });
          if (action === 'import') await hook.result.current.importBackup('backup');
          await refresh;
        });
        categories.resolve(['updated']);
        await other;
        observer.setOptions({ ...options, enabled: true });
        await waitFor(() => expect(observer.getCurrentResult().fetchStatus).toBe('idle'));
        expect(new Set(counts)).toEqual(new Set([60]));
        expect(observer.getCurrentResult().data?.pages.flatMap((page) => page.records)).toEqual(rows);
        expect(client.getQueryData(favorites)).toEqual(action === 'import' ? [] : ['updated']);
        expect(client.getQueryState(favorites)?.isInvalidated).toBe(action === 'import');
        if (action === 'read only') expect(queryReaderPage).toHaveBeenCalledTimes(4);
      } finally {
        stop();
      }
    }
  );
  it('blocks ordinary writes until a backup restores the library', async () => {
    mockLoad.mockRejectedValue(new Error('bad disk'));
    const { hook, notify } = await setup();
    expect(hook.result.current.readerStatus).toBe('recovery');
    await expect(hook.result.current.exportBackup()).rejects.toThrow('尚未恢复');
    mockImport.mockRejectedValueOnce(new Error('invalid backup'));
    await actAndWait(() => expect(hook.result.current.importBackup('bad')).rejects.toThrow('invalid backup'));
    expect(hook.result.current.readerStatus).toBe('recovery');
    await act(async () => hook.result.current.commitReaderData(favorite));
    expect(mockCommit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('先导入备份'));
    await actAndWait(() => hook.result.current.importBackup('{"version":2}'));
    expect(hook.result.current.readerStatus).toBe('ready');
    await act(async () => hook.result.current.commitReaderData(favorite));
    expect(mockCommit).toHaveBeenCalledTimes(1);
  });
  it('blocks later mutations when rollback cannot establish committed state', async () => {
    mockCommit.mockImplementationOnce(freezeStorage('rollback failed'));
    const { hook } = await setup();
    expect(hook.result.current.readerStatus).toBe('ready');
    await act(async () => hook.result.current.commitReaderData(favorite));
    await act(async () => hook.result.current.commitReaderData(favorite));
    expect(mockCommit).toHaveBeenCalledTimes(1);
    expect(hook.result.current.readerStatus).toBe('restart-required');
  });
  it('protects settings when backup import rollback fails after a ready startup', async () => {
    const { hook } = await setup();
    mockImport.mockImplementationOnce(freezeStorage('import rollback failed'));
    await act(async () => {
      await expect(hook.result.current.importBackup('backup')).rejects.toThrow('import rollback failed');
      hook.result.current.commitReaderData(favorite);
    });
    expect(hook.result.current.readerStatus).toBe('restart-required');
    expect(mockCommit).not.toHaveBeenCalled();
  });

  it('blocks further changes and preserves the known data after a backup export freezes storage', async () => {
    const { hook } = await setup();
    await act(async () => hook.result.current.commitReaderData(favorite));
    const trusted = hook.result.current.readerData;
    mockExport.mockImplementationOnce(freezeStorage('export rollback failed'));

    await act(async () => {
      await expect(hook.result.current.exportBackup()).rejects.toThrow('export rollback failed');
      hook.result.current.commitReaderData({ ...favorite, enabled: false });
      await expect(hook.result.current.importBackup('backup')).rejects.toThrow(
        '本机资料事务状态不明，请重新启动后恢复。'
      );
    });

    expect(mockCommit).toHaveBeenCalledTimes(1);
    expect(mockImport).not.toHaveBeenCalled();
    expect(hook.result.current.readerStatus).toBe('restart-required');
    expect(hook.result.current.readerData).toBe(trusted);
  });
});
