import { mapChanged } from '@/domain/forum/mapChanged';
import { isCancelledError, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';

/** Use the same hash as getQueryState when the caller needs the entry itself. */
export function getQueryEntry<Data = unknown>(client: QueryClient, queryKey: QueryKey) {
  const { queryHash } = client.defaultQueryOptions({ queryKey });
  return client.getQueryCache().get<Data>(queryHash);
}

// A confirmed change belongs to the one read it overlaps. The same entry can be
// retried immediately, so an old read must never finish work for a newer one.
type Update = (data: unknown) => unknown;
type Overlap = {
  request: Promise<unknown>;
  updates: Map<string, Update>;
  cancelled?: Pick<Query['state'], 'dataUpdateCount' | 'error' | 'status' | 'isInvalidated'>;
};
const overlaps = new WeakMap<Query, Overlap>();

function apply<Data>(read: Overlap, data: Data) {
  for (const update of read.updates.values()) data = update(data) as Data;
  return data;
}

function overlap(query: Query, request: Promise<unknown>) {
  const current = overlaps.get(query);
  if (current?.request === request) return current;
  const read: Overlap = { request, updates: new Map() };
  overlaps.set(query, read);
  void request.then(
    () => {
      if (overlaps.get(query) !== read) return;
      overlaps.delete(query);
      const { data, fetchStatus } = query.state;
      if (fetchStatus !== 'idle' || data == null) return;
      const next = apply(read, data);
      if (next !== data) query.setState({ data: next });
    },
    (reason) => {
      if (overlaps.get(query) !== read) return;
      overlaps.delete(query);
      const saved = read.cancelled;
      if (
        !saved ||
        !isCancelledError(reason) ||
        !reason.revert ||
        saved.dataUpdateCount !== query.state.dataUpdateCount
      )
        return;
      query.setState(saved);
      // An immediate retry can already be using this same revision as its fallback.
      // It inherits the failed page, never the previous request's edits.
      if (query.promise && query.promise !== request) overlap(query, query.promise).cancelled = saved;
    }
  );
  return read;
}

// A manual update keeps corrected rows across cancellation but it is not a
// successful retry. Preserve only the failure associated with that revision.
function preserveReadStatus(query: Query, request: Promise<unknown>) {
  const { dataUpdateCount, error, status, isInvalidated } = query.state;
  overlap(query, request).cancelled = { dataUpdateCount, error, status, isInvalidated };
}

export function markQueryStale(client: QueryClient, queryKey: QueryKey) {
  const query = getQueryEntry(client, queryKey);
  if (!query) return;
  query.invalidate();
  if (query.promise && query.state.fetchStatus !== 'idle') preserveReadStatus(query, query.promise);
}

export function projectReadResult<Data>(client: QueryClient, key: QueryKey, incoming: Data): Data {
  const query = getQueryEntry(client, key);
  const read = query && overlaps.get(query);
  return read && read.request === query?.promise ? apply(read, incoming) : incoming;
}

export function projectQueryData<Data>(
  client: QueryClient,
  key: QueryKey,
  update: (data: Data) => Data,
  confirmedTarget?: string,
  invalidatedRead: 'cancel' | 'finish' = 'cancel'
) {
  const query = getQueryEntry(client, key);
  if (!query) return;
  const { data, fetchStatus, fetchMeta, isInvalidated, error, status, dataUpdatedAt } = query.state;
  const request = fetchStatus === 'idle' ? undefined : query.promise;
  const next = data == null ? data : update(data as Data);
  if (confirmedTarget && request) {
    if (next !== data && isInvalidated && !fetchMeta?.fetchMore && invalidatedRead === 'cancel') {
      void query.cancel({ revert: true });
      const current = query.state.data;
      if (current != null) query.setState({ data: current === data ? next : update(current as Data) });
      return;
    }
    overlap(query, request).updates.set(confirmedTarget, update as Update);
  } else if (confirmedTarget) {
    // The response may already be available while its receipts are settling.
    // A newer confirmation supersedes the pending one for this target only.
    overlaps.get(query)?.updates.delete(confirmedTarget);
  }
  if (next == null || next === data) return;
  if (!request) return query.setState({ data: next });
  client.setQueryData(key, next, { updatedAt: dataUpdatedAt });
  if (isInvalidated || status === 'error') {
    query.setState({ isInvalidated, status, error });
    preserveReadStatus(query, request);
  }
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
  return (data: { pages: Page[] }) => {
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
