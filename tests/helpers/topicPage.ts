import type { Topic } from '@/domain/forum/models';

export function lastTopicPage<T extends Topic>(items: T[]) {
  return { items, errors: {}, hasMore: false as const, nextPage: null };
}
