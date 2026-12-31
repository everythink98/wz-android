import {
  queryOptions,
  skipToken,
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryOptions
} from '@tanstack/react-query';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { DiscourseSource } from '@/domain/forum/sourceCatalog';
import { forumQueryKeys } from './serverState';

export const emojiRequestKey = (source: DiscourseSource | null) =>
  [...forumQueryKeys.emojiUrls(source), 'request'] as const;

type CatalogKey = ReturnType<typeof forumQueryKeys.emojiUrls>;
type RequestKey = ReturnType<typeof emojiRequestKey>;
type EmojiRequest = UseQueryOptions<boolean, Error, boolean, RequestKey>;

export function emojiCatalog(
  source: DiscourseSource | null,
  active: boolean,
  request: Pick<EmojiRequest, 'queryFn' | 'enabled' | 'retryOnMount'>
) {
  return {
    queryKey: forumQueryKeys.emojiUrls(source),
    queryFn: skipToken,
    subscribed: active && !!source,
    gcTime: Infinity,
    request: queryOptions({
      queryKey: emojiRequestKey(source),
      gcTime: Infinity,
      staleTime: 0,
      refetchOnMount: true,
      retry: false,
      ...request
    })
  } as const;
}

export type EmojiCatalog = UseQueryOptions<DiscourseEmojiUrlMap, Error, DiscourseEmojiUrlMap, CatalogKey> & {
  request?: EmojiRequest;
};

export function useEmojiCatalog({ request, ...catalog }: EmojiCatalog) {
  const client = useQueryClient();
  const { data } = useQuery(catalog);
  // The successful data query never runs a transport. A failed or canceled
  // attempt cannot invalidate a catalog provided by an independent action.
  const queries = request && catalog.subscribed && !data ? [request] : [];
  const [attempt] = useQueries({ queries });
  const retry =
    attempt && request
      ? () => {
          void client.cancelQueries({ queryKey: request.queryKey, exact: true });
          void attempt.refetch();
        }
      : undefined;
  return { data, retry };
}
