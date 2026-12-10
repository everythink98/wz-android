import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

export function claimReadError(
  client: QueryClient,
  handled: WeakMap<Query, number>,
  queryKey: QueryKey,
  error: unknown
) {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query || !error || query.state.fetchStatus !== 'idle' || query.state.error !== error) return false;
  const revision = query.state.errorUpdateCount;
  if (handled.get(query) === revision) return false;
  handled.set(query, revision);
  return true;
}
