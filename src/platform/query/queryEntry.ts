import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

/** Use the same hash as getQueryState when the caller needs the entry itself. */
export function getQueryEntry<Data = unknown>(client: QueryClient, queryKey: QueryKey) {
  const { queryHash } = client.defaultQueryOptions({ queryKey });
  return client.getQueryCache().get<Data>(queryHash);
}

/** Invalidate one exact key without refetching or scanning the rest of the cache. */
export function markQueryStale(client: QueryClient, queryKey: QueryKey) {
  getQueryEntry(client, queryKey)?.invalidate();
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
