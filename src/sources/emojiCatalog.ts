import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError } from '@/platform/network/request';
import { queryOptions } from '@tanstack/react-query';
import { EMPTY_DISCOURSE_EMOJI_URLS, type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { DiscourseSource, Source } from '@/domain/forum/sourceCatalog';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from './readGateway';
import { sourceErrorFromUnknown } from './sourceErrors';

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

type EmojiCatalogRetry =
  | { phase: 'reading'; nextDelayMs: number }
  | { phase: 'waiting'; timer: ReturnType<typeof setTimeout>; nextDelayMs: number }
  | { phase: 'settled' };

export function retryEmojiCatalog(read: () => Promise<DiscourseEmojiUrlMap>, signal: AbortSignal) {
  return new Promise<DiscourseEmojiUrlMap>((resolve, reject) => {
    let retry: EmojiCatalogRetry = { phase: 'reading', nextDelayMs: 1_000 };
    const settle = () => {
      const current = retry;
      retry = { phase: 'settled' };
      if (current.phase === 'waiting') clearTimeout(current.timer);
      signal.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      if (retry.phase === 'settled') return;
      settle();
      reject(new RequestCanceledError());
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener('abort', cancel, { once: true });
    const attempt = async () => {
      if (retry.phase !== 'reading') return;
      const reading = retry;
      try {
        const urls = await read();
        if (retry !== reading) return;
        settle();
        resolve(urls);
      } catch (error) {
        if (retry !== reading) return;
        if (isCanceledRequest(error) || sourceErrorFromUnknown('linuxdo', error).kind === 'verification-required') {
          settle();
          reject(error);
          return;
        }
        const waiting: Extract<EmojiCatalogRetry, { phase: 'waiting' }> = {
          phase: 'waiting',
          nextDelayMs: Math.min(reading.nextDelayMs * 2, 30_000),
          timer: setTimeout(() => {
            if (retry !== waiting) return;
            retry = { phase: 'reading', nextDelayMs: waiting.nextDelayMs };
            void attempt();
          }, reading.nextDelayMs)
        };
        retry = waiting;
      }
    };
    void attempt();
  });
}
