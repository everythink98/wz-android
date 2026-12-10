import { useCallback, useEffect, useState } from 'react';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { normalizeSearchHistory, normalizeSearchHistoryEntry, sameSearchHistory } from './history';
import {
  consumeSearchHistoryPreload,
  peekPreloadedSearchHistory,
  readStoredSearchHistory,
  writeStoredSearchHistory
} from './searchHistoryStorage';

type HistoryState =
  | { phase: 'reading' | 'retryable'; entries: string[]; removed: ReadonlySet<string> }
  | { phase: 'ready'; entries: string[]; writeFailed: boolean };

function editHistory(current: HistoryState, query: string, action: 'add' | 'remove'): HistoryState {
  const { query: clean, key } = normalizeSearchHistoryEntry(query);
  if (!clean && action === 'add') return current;
  const entries =
    action === 'add'
      ? normalizeSearchHistory([clean, ...current.entries])
      : current.entries.filter((item) => normalizeSearchHistoryEntry(item).key !== key);
  if (current.phase === 'ready') return { ...current, entries };
  const removed = new Set(current.removed);
  if (action === 'add') removed.delete(key);
  else removed.add(key);
  return { phase: 'reading', entries, removed };
}

function createHistoryWriter(initial: string[]) {
  const serial = createKeyedSerialRunner<null>('after-reaction');
  let confirmed = initial;
  let pending: string[] | undefined;
  return {
    hydrate(stored: string[]) {
      confirmed = stored;
    },
    save(entries: string[], restore: (stored: string[]) => void) {
      if (sameSearchHistory(pending ?? confirmed, entries)) return;
      pending = entries;
      void serial
        .run(null, async () => {
          await writeStoredSearchHistory(entries);
          confirmed = entries;
          if (pending === entries) pending = undefined;
        })
        .catch(() => {
          if (pending !== entries) return;
          pending = undefined;
          restore(confirmed);
        });
    }
  };
}

export function useRecentSearchHistory(active: boolean, notify: (message: string) => void) {
  const [preloaded] = useState(peekPreloadedSearchHistory);
  const [history, setHistory] = useState<HistoryState>(() =>
    preloaded
      ? { phase: 'ready', entries: preloaded, writeFailed: false }
      : { phase: 'reading', entries: [], removed: new Set() }
  );
  const [writes] = useState(() => createHistoryWriter(preloaded ?? []));
  const { phase, entries } = history;
  useEffect(() => {
    if (preloaded) consumeSearchHistoryPreload();
  }, [preloaded]);
  useEffect(() => {
    if (phase !== 'reading') return;
    let live = true;
    void readStoredSearchHistory().then(
      (stored) => {
        if (!live) return;
        writes.hydrate(stored);
        setHistory((current) =>
          current.phase === 'reading'
            ? {
                phase: 'ready',
                entries: normalizeSearchHistory([...current.entries, ...stored], current.removed),
                writeFailed: false
              }
            : current
        );
      },
      () => {
        if (live) setHistory((current) => (current.phase === 'reading' ? { ...current, phase: 'retryable' } : current));
      }
    );
    return () => {
      live = false;
    };
  }, [phase, writes]);

  useEffect(() => {
    if (phase !== 'ready') return;
    writes.save(entries, (confirmed) => {
      setHistory((current) =>
        current.phase === 'ready' && sameSearchHistory(current.entries, entries)
          ? { phase: 'ready', entries: confirmed, writeFailed: true }
          : current
      );
    });
  }, [entries, phase, writes]);
  const writeFailed = history.phase === 'ready' && history.writeFailed;
  useEffect(() => {
    if (!active || !writeFailed) return;
    notify('最近搜索保存失败，已恢复上次保存的记录。');
    setHistory((current) => (current.phase === 'ready' ? { ...current, writeFailed: false } : current));
  }, [active, notify, writeFailed]);

  const addRecentSearch = useCallback(
    (query: string) => setHistory((current) => editHistory(current, query, 'add')),
    []
  );
  const removeRecentSearch = useCallback(
    (query: string) => setHistory((current) => editHistory(current, query, 'remove')),
    []
  );
  return { recentSearches: entries, addRecentSearch, removeRecentSearch };
}
