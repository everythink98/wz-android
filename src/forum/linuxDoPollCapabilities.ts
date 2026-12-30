import { type QueryClient, QueryObserver, queryOptions } from '@tanstack/react-query';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';
import { forumQueryKeys } from '@/platform/query/serverState';

export function linuxDoPollCapabilitiesQuery(
  identityKey: string | undefined,
  sessionEpoch: number | undefined,
  queryFn: (context: { signal: AbortSignal }) => Promise<LinuxDoPollCapabilities>
) {
  return queryOptions({
    queryKey: forumQueryKeys.linuxDoPollCapabilities(identityKey, sessionEpoch),
    staleTime: 5 * 60_000,
    queryFn
  });
}

export async function readLinuxDoPollCapabilities(
  client: QueryClient,
  options: ReturnType<typeof linuxDoPollCapabilitiesQuery>,
  signal: AbortSignal
) {
  if (signal.aborted) throw new RequestCanceledError();
  // The query owns the transport. Closing one editor ends only its subscription.
  const observer = new QueryObserver(client, { ...options, enabled: false });
  const unsubscribe = observer.subscribe(() => {});
  try {
    return await withAbortableTimeout(client.fetchQuery(options), { signal });
  } finally {
    unsubscribe();
  }
}
