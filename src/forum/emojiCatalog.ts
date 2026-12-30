import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError, waitForNextRequest, withAbortableTimeout } from '@/platform/network/request';
import { queryOptions } from '@tanstack/react-query';
import { EMPTY_DISCOURSE_EMOJI_URLS, type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { DiscourseSource, Source } from '@/domain/forum/sourceCatalog';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';

export function canReadTitleEmoji(enabled: readonly Source[], session: SiteSessionViewModel) {
  return enabled.includes('linuxdo') && !session.isVerifying && session.status !== 'verification-required';
}

// A recycled list row must not restart a failed catalog read or a verification loop.
// Topic and composer readers still populate the same cache on foreground success.
export function titleEmojiQuery(read: ReadGateway['getEmojiUrls'], active: boolean) {
  return queryOptions({
    queryKey: forumQueryKeys.emojiUrls('linuxdo'),
    queryFn: ({ signal }) => read({ source: 'linuxdo', background: true, signal }),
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
    queryFn: ({ signal }) =>
      source ? retryEmojiCatalog(() => read({ source, signal }), signal) : Promise.resolve(EMPTY_DISCOURSE_EMOJI_URLS)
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
