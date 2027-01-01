import { skipToken, useQueries, useQuery, useQueryClient, type UseQueryOptions } from '@tanstack/react-query';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { DiscourseSource } from '@/domain/forum/sourceCatalog';
import { forumQueryKeys } from './serverState';

// One successful catalog per site. Only consumers with the same lifetime share a pending read.
type Usage = 'title' | 'foreground';
export const emojiRequestKey = (source: DiscourseSource | null, usage: Usage) =>
  [...forumQueryKeys.emojiUrls(source), 'request', usage] as const;

type CatalogKey = ReturnType<typeof forumQueryKeys.emojiUrls>;
type RequestKey = ReturnType<typeof emojiRequestKey>;
type EmojiRequest = UseQueryOptions<boolean, Error, boolean, RequestKey>;

export function emojiCatalog(
  source: DiscourseSource | null,
  active: boolean,
  usage: Usage,
  request: Pick<EmojiRequest, 'queryFn' | 'enabled' | 'retryOnMount'>
) {
  return {
    queryKey: forumQueryKeys.emojiUrls(source),
    queryFn: skipToken,
    subscribed: active && !!source,
    gcTime: Infinity,
    request: {
      queryKey: emojiRequestKey(source, usage),
      gcTime: Infinity,
      staleTime: 0,
      refetchOnMount: true,
      retry: false,
      ...request
    }
  } as const;
}

export type EmojiCatalog = UseQueryOptions<DiscourseEmojiUrlMap, Error, DiscourseEmojiUrlMap, CatalogKey> & {
  request?: EmojiRequest;
};

export function useEmojiCatalog({ request, ...catalog }: EmojiCatalog) {
  const client = useQueryClient();
  const { data } = useQuery(catalog);
  const pending = catalog.subscribed && !data ? request : undefined;
  const queries = pending ? [pending] : [];
  useQueries({ queries });
  return { data, retry: pending && (() => client.resetQueries({ queryKey: pending.queryKey, exact: true })) };
}
