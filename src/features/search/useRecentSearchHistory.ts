import { useCallback, useEffect, useState } from 'react';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import {
  mergeSearchHistory,
  normalizeSearchHistory,
  normalizeSearchHistoryEntry,
  sameSearchHistory,
  type SearchHistoryEdits
} from './history';
import {
  consumeSearchHistoryPreload,
  peekPreloadedSearchHistory,
  readStoredSearchHistory,
  writeStoredSearchHistory
} from './searchHistoryStorage';

type HistoryState =
  | ({ phase: 'reading' | 'retryable' } & SearchHistoryEdits)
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
  let confirmed = initial;
  let pending: string[] | undefined;
  return {
    hydrate(stored: string[]) {
      confirmed = stored;
    },
    save(entries: string[], restore: (stored: string[]) => void) {
      if (sameSearchHistory(pending ?? confirmed, entries)) return;
      pending = entries;
      void writeStoredSearchHistory(entries).then(
        () => {
          confirmed = entries;
          if (pending === entries) pending = undefined;
        },
        () => {
          if (pending !== entries) return;
          pending = undefined;
          restore(confirmed);
        }
      );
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
  const latestHistory = useLatestCallback(() => history);
  const { phase, entries } = history;
  useEffect(() => {
    if (preloaded) consumeSearchHistoryPreload();
  }, [preloaded]);
  useEffect(() => {
    if (phase !== 'reading') return;
    let live = true;
    const read = readStoredSearchHistory();
    void read.then(
      (stored) => {
        if (!live) return;
        writes.hydrate(stored);
        setHistory((current) =>
          current.phase === 'reading'
            ? {
                phase: 'ready',
                entries: mergeSearchHistory(stored, current),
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
      const edits = latestHistory();
      if (edits.phase === 'reading' && (edits.entries.length || edits.removed.size)) {
        void writeStoredSearchHistory({ read, edits }).catch(() => undefined);
      }
    };
  }, [latestHistory, phase, writes]);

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
