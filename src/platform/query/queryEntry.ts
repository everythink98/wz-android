import { mapChanged } from '@/domain/forum/mapChanged';
import {
  hashKey,
  replaceEqualDeep,
  type InfiniteData,
  type Query,
  type QueryClient,
  type QueryKey
} from '@tanstack/react-query';

/** Use the same hash as getQueryState when the caller needs the entry itself. */
export function getQueryEntry<Data = unknown>(client: QueryClient, queryKey: QueryKey) {
  const { queryHash } = client.defaultQueryOptions({ queryKey });
  return client.getQueryCache().get<Data>(queryHash);
}

/** Invalidate one exact key without refetching or scanning the rest of the cache. */
export function markQueryStale(client: QueryClient, queryKey: QueryKey) {
  getQueryEntry(client, queryKey)?.invalidate();
}

// Only an overlapping fetch can deliver data older than a confirmed write. A replacement
// fetch, even under the same key, has a different promise and inherits no changes.
type Projection = (incoming: unknown) => unknown;
const pendingChanges = new WeakMap<Promise<unknown>, Map<string, Projection>>();

export function projectReadResult<Data>(client: QueryClient, key: QueryKey, incoming: Data): Data {
  if (incoming == null) return incoming;
  const request = client.getQueryCache().get(hashKey(key))?.promise;
  const changes = request && pendingChanges.get(request);
  if (changes) for (const update of changes.values()) incoming = update(incoming) as Data;
  return incoming;
}

export function shareReadResult(client: QueryClient, key: QueryKey, share: boolean) {
  return (previous: unknown, incoming: unknown) => {
    const result = projectReadResult(client, key, incoming);
    return share ? replaceEqualDeep(previous, result) : result;
  };
}

// A projection changes the data without completing a read or clearing a failed page.
export function projectQueryData<Data>(
  client: QueryClient,
  key: QueryKey,
  update: (data: Data) => Data,
  confirmedTarget?: string
) {
  const query = getQueryEntry<Data>(client, key);
  if (!query) return;
  const { data, fetchStatus, fetchMeta } = query.state;
  let next = data == null ? data : update(data);
  const request = query.promise;
  if (confirmedTarget && request && fetchStatus !== 'idle') {
    if (next !== data && query.state.isInvalidated && !fetchMeta?.fetchMore) {
      // Keep an explicitly invalidated snapshot stale. Appends can also contain
      // unrelated rows, so let them complete and project the change at publication.
      void query.cancel({ revert: true });
      if (query.state.data !== data && query.state.data != null) next = update(query.state.data);
    } else {
      let changes = pendingChanges.get(request);
      if (!changes) {
        changes = new Map();
        pendingChanges.set(request, changes);
      }
      changes.set(confirmedTarget, (incoming) => update(incoming as Data));
    }
  }
  const state = query.state;
  if (state.data == null || next == null || next === state.data) return;
  if (state.fetchStatus === 'idle') {
    query.setState({ data: next });
    return;
  }
  // During a fetch, a manual write also updates the snapshot restored on cancellation.
  client.setQueryData(key, next, { updatedAt: state.dataUpdatedAt });
  if (state.isInvalidated) markQueryStale(client, key);
}

// Match additional fields inside a key, never descendant requests such as refreshes.
export function projectQueryViews<Data>(
  client: QueryClient,
  pattern: QueryKey,
  update: (data: Data) => Data,
  confirmedTarget?: string
) {
  for (const { queryKey } of client.getQueryCache().findAll({ queryKey: pattern })) {
    if (queryKey.length !== pattern.length) continue;
    projectQueryData(client, queryKey, update, confirmedTarget);
  }
}

export function mapQueryPages<Page>(update: (page: Page) => Page) {
  return (data: InfiniteData<Page>) => {
    const pages = mapChanged(data.pages, update);
    return pages === data.pages ? data : { ...data, pages };
  };
}

export function waitForQueryFetch<Data>(
  client: QueryClient,
  query: Query<Data>,
  signal?: AbortSignal,
  inFlight?: Promise<unknown>
) {
  return new Promise<void>((resolve) => {
    const done = () => {
      unsubscribe();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query === query && (event.type === 'removed' || query.state.fetchStatus !== 'fetching')) done();
    });
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted || query.state.fetchStatus !== 'fetching') done();
    else void inFlight?.then(done, done);
  });
}

export function claimReadError(
  client: QueryClient,
  handled: WeakMap<Query, number>,
  queryKey: QueryKey,
  error: unknown
) {
  const query = getQueryEntry(client, queryKey);
  if (!query || !error || query.state.fetchStatus !== 'idle' || query.state.error !== error) return false;
  const revision = query.state.errorUpdateCount;
  if (handled.get(query) === revision) return false;
  handled.set(query, revision);
  return true;
}
