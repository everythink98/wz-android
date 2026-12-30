import type { InfiniteData } from '@tanstack/react-query';
import { LINUX_DO_FEED_PAGE_SIZE, LINUX_DO_NEW_TOPIC_LIMIT } from '@/domain/forum/feedOptions';
import type { FeedResponse, Topic } from '@/domain/forum/models';

export type FeedPageTiming = { readStartedAt?: number };
export type FeedData = InfiniteData<FeedResponse & FeedPageTiming>;
export type Candidates = Map<string, { created: number; backlog: boolean }>;

export function removeListed(pending: Candidates | Set<string>, data: FeedData) {
  if (!pending.size) return;
  for (const page of data.pages) {
    for (const topic of page.items) {
      if (pending.delete(topic.id) && !pending.size) return;
    }
  }
}

// The server returns at most one page, but can filter some publications out.
// Submit at most two pages of IDs. Sort only once, when a large banner is tapped.
export function newestTopicIds(snapshot: Candidates) {
  if (snapshot.size <= LINUX_DO_NEW_TOPIC_LIMIT) return [...snapshot.keys()];
  return [...snapshot]
    .sort(([idA, a], [idB, b]) => b.created - a.created || Number(idB) - Number(idA))
    .slice(0, LINUX_DO_NEW_TOPIC_LIMIT)
    .map(([id]) => id);
}

export function consume(pending: Candidates, snapshot: Candidates): Candidates {
  if (pending === snapshot) return new Map();
  const remaining = new Map(pending);
  for (const id of snapshot.keys()) remaining.delete(id);
  return remaining;
}

export function insertBatch(data: FeedData, topics: Topic[]) {
  const unlisted = new Set(topics.map((topic) => topic.id));
  removeListed(unlisted, data);
  if (!unlisted.size) return { data, addedIds: undefined };
  const added = topics
    .filter((topic) => unlisted.has(topic.id))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || Number(b.id) - Number(a.id))
    .slice(0, LINUX_DO_FEED_PAGE_SIZE);
  const addedIds = new Set(added.map((topic) => topic.id));
  // The batch is in creation order. Merge across pages without shifting existing rows between cursors.
  let next = 0;
  const pages = data.pages.map((page, index) => {
    if (next === added.length) return page;
    const items: Topic[] = [];
    for (const item of page.items) {
      if (!item.pinned) {
        const created = Date.parse(item.createdAt);
        while (next < added.length && Date.parse(added[next]!.createdAt) > created) items.push(added[next++]!);
      }
      items.push(item);
    }
    if (index === data.pages.length - 1) items.push(...added.slice(next));
    return items.length === page.items.length ? page : { ...page, items };
  });
  return { data: { ...data, pages }, addedIds };
}
