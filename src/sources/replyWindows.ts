import type { RepliesResponse, ReplyOrder } from '@/domain/forum/models';

export function orientReplyWindow(result: RepliesResponse, order: ReplyOrder): RepliesResponse {
  if (order === 'oldest') return result;
  const { items, previousPage, previousOffset, nextPage, nextOffset } = result;
  return {
    ...result,
    items: items.slice().reverse(),
    previousPage: result.hasMore ? nextPage : null,
    previousOffset: result.hasMore ? (nextOffset ?? null) : null,
    nextPage: previousPage ?? null,
    nextOffset: previousOffset ?? null,
    hasMore: previousPage != null
  };
}
