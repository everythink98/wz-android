import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError, waitForNextRequest, withAbortableTimeout } from '@/platform/network/request';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { EMPTY_DISCOURSE_EMOJI_URLS, type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { DiscourseSource, Source } from '@/domain/forum/sourceCatalog';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';

export function canReadTitleEmoji(enabled: readonly Source[], session: SiteSessionViewModel) {
  return enabled.includes('linuxdo') && !session.isVerifying && session.status !== 'verification-required';
}

// A draft or boost must not join an observer's retry loop. Each operation owns
// its cancellation, but the first successful catalog lives only in this query.
export async function readEmojiCatalogOnce(
  client: QueryClient,
  read: ReadGateway['getEmojiUrls'],
  signal?: AbortSignal,
  caller: 'title' | 'topic' | 'direct' = 'direct'
): Promise<DiscourseEmojiUrlMap> {
  if (signal?.aborted) throw new RequestCanceledError();
  const queryKey = forumQueryKeys.emojiUrls('linuxdo');
  const cache = client.getQueryCache();
  const entry = cache.build(client, client.defaultQueryOptions<DiscourseEmojiUrlMap>({ queryKey, gcTime: Infinity }));
  const accepted = () => (entry.state.isInvalidated ? undefined : entry.state.data);
  const current = accepted();
  if (current) return current;
  let result: DiscourseEmojiUrlMap;
  try {
    result = await read({ source: 'linuxdo', signal, ...(caller === 'title' && { background: true }) });
  } catch (error) {
    // A failed query would invalidate data that a parallel user action already supplied.
    // Direct callers still receive their own transport error.
    const concurrent = accepted();
    if (caller === 'direct' || !concurrent) throw error;
    result = concurrent;
  }
  if (signal?.aborted || cache.get(entry.queryHash) !== entry) throw new RequestCanceledError();
  const concurrent = accepted();
  if (concurrent) return concurrent;
  // Publish before yielding to the query runner. A direct read can settle in the same turn.
  client.setQueryData(queryKey, result);
  return result;
}

// A recycled list row must not restart a failed catalog read or a verification loop.
// Topic and composer readers still populate the same cache on foreground success.
export function titleEmojiQuery(read: ReadGateway['getEmojiUrls'], active: boolean) {
  return queryOptions({
    queryKey: forumQueryKeys.emojiUrls('linuxdo'),
    queryFn: ({ client, signal }) => readEmojiCatalogOnce(client, read, signal, 'title'),
    gcTime: Infinity,
    enabled: (query) =>
      active &&
      (!query.state.error || sourceErrorFromUnknown('linuxdo', query.state.error).kind !== 'verification-required'),
    subscribed: active,
    retry: false,
    retryOnMount: false
  });
}

export function discourseEmojiQuery(source: DiscourseSource | null, read: ReadGateway['getEmojiUrls'], active = true) {
  return queryOptions({
    queryKey: forumQueryKeys.emojiUrls(source),
    gcTime: Infinity,
    enabled: active && Boolean(source),
    subscribed: active,
    queryFn: ({ client, signal }) =>
      source
        ? retryEmojiCatalog(() => readEmojiCatalogOnce(client, read, signal, 'topic'), signal)
        : Promise.resolve(EMPTY_DISCOURSE_EMOJI_URLS)
  });
}

export async function retryEmojiCatalog(read: () => Promise<DiscourseEmojiUrlMap>, signal: AbortSignal) {
  let delay = 1000;
  while (!signal.aborted) {
    try {
      return await withAbortableTimeout(read(), { signal });
    } catch (error) {
      if (isCanceledRequest(error) || sourceErrorFromUnknown('linuxdo', error).kind === 'verification-required')
        throw error;
      await waitForNextRequest(delay, signal);
      delay = Math.min(delay * 2, 30000);
    }
  }
  throw new RequestCanceledError();
}
