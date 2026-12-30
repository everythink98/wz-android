import AsyncStorage from '@react-native-async-storage/async-storage';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { mergeSearchHistory, sameSearchHistory, searchHistoryFromRaw, type SearchHistoryEdits } from './history';

const STORAGE_KEY = 'reader-search-history';
// A route can reopen before the previous route's last write settles.
const storage = createKeyedSerialRunner<null>('after-reaction');

type SearchHistoryPreload = { request: Promise<string[]>; entries?: string[] };

let inFlight: Promise<string[]> | undefined;
let preload: SearchHistoryPreload | undefined;
let searchHasRead = false;

function readHistory() {
  if (inFlight) return inFlight;
  const request = storage
    .run(null, async () => searchHistoryFromRaw(await AsyncStorage.getItem(STORAGE_KEY)))
    .finally(() => {
      if (inFlight === request) inFlight = undefined;
    });
  inFlight = request;
  return request;
}

export function preloadSearchHistory() {
  if (searchHasRead || preload) return;
  const primed: SearchHistoryPreload = { request: readHistory() };
  preload = primed;
  void primed.request.then(
    (entries) => {
      primed.entries = entries;
    },
    () => {
      if (preload === primed) preload = undefined;
    }
  );
}

export function peekPreloadedSearchHistory() {
  return preload?.entries;
}

export function consumeSearchHistoryPreload() {
  searchHasRead = true;
  const request = preload?.request;
  preload = undefined;
  return request;
}

export function readStoredSearchHistory() {
  return consumeSearchHistoryPreload() ?? readHistory();
}

export function writeStoredSearchHistory(change: string[] | { read: Promise<string[]>; edits: SearchHistoryEdits }) {
  // Reserve the write before a reopened route can join the original read.
  inFlight = undefined;
  preload = undefined;
  return storage.run(null, async () => {
    let entries: string[];
    if (Array.isArray(change)) entries = change;
    else {
      const stored = await change.read;
      entries = mergeSearchHistory(stored, change.edits);
      if (sameSearchHistory(stored, entries)) return;
    }
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  });
}
