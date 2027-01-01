import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError, waitForNextRequest, withAbortableTimeout } from '@/platform/network/request';
import type { QueryClient } from '@tanstack/react-query';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { DiscourseSource, Source } from '@/domain/forum/sourceCatalog';
import { forumQueryKeys } from '@/platform/query/serverState';
import { emojiCatalog } from '@/platform/query/emojiCatalog';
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
  background = false
): Promise<DiscourseEmojiUrlMap> {
  if (signal?.aborted) throw new RequestCanceledError();
  const queryKey = forumQueryKeys.emojiUrls('linuxdo');
  const cache = client.getQueryCache();
  const entry = cache.build(client, client.defaultQueryOptions<DiscourseEmojiUrlMap>({ queryKey, gcTime: Infinity }));
  const accepted = () => (entry.state.isInvalidated ? undefined : entry.state.data);
  const current = accepted();
  if (current) return current;
  const result = await read({ source: 'linuxdo', signal, ...(background && { background: true }) });
  if (signal?.aborted || cache.get(entry.queryHash) !== entry) throw new RequestCanceledError();
  const concurrent = accepted();
  if (concurrent) return concurrent;
  client.setQueryData(queryKey, result);
  return result;
}

// A recycled list row must not restart a failed catalog read or a verification loop.
// Topic and composer readers still populate the same cache on foreground success.
export function titleEmojiQuery(read: ReadGateway['getEmojiUrls'], active: boolean) {
  return emojiCatalog('linuxdo', active, 'title', {
    queryFn: async ({ client, signal }) => {
      await readEmojiCatalogOnce(client, read, signal, true);
      return true;
    },
    enabled: (query) =>
      !query.state.error || sourceErrorFromUnknown('linuxdo', query.state.error).kind !== 'verification-required',
    retryOnMount: false
  });
}

export function discourseEmojiQuery(source: DiscourseSource | null, read: ReadGateway['getEmojiUrls'], active = true) {
  return emojiCatalog(source, active, 'foreground', {
    queryFn: async ({ client, signal }) => {
      await retryEmojiCatalog(() => readEmojiCatalogOnce(client, read, signal), signal);
      return true;
    }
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
