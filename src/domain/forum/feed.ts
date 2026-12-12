import type { ReaderMembership } from '@/domain/reader/readerRecordState';
import { categoryKey, topicKey } from '@/domain/reader/readerData';
import type { Category, Reply, Topic } from './models';
import { shouldUpdateAccessRequirement } from './accessRequirements';
import { sourceLabel } from './presentation';
import { isTopicVisited } from './topicListItemState';
import type { DiscourseVisitedState } from './discourseReading';
import { sortTopicsByTime } from './html';
import { sha256Hex } from '@/domain/network/sha256';

export type ReadingFilter = 'all' | 'unread' | 'read' | 'favorite';
export type SearchSort = 'relevance' | 'time';
export type LibraryTab = 'favorites' | 'users' | 'history';

export function applyFeedFilter(
  items: Topic[],
  data: Pick<ReaderMembership, 'favorites' | 'history'>,
  filter: ReadingFilter,
  reading?: DiscourseVisitedState
) {
  if (filter === 'unread') {
    return items.filter((topic) => !isTopicVisited(data.history, topic, reading));
  }
  if (filter === 'read') {
    return items.filter((topic) => isTopicVisited(data.history, topic, reading));
  }
  if (filter === 'favorite') {
    return items.filter((topic) => Boolean(data.favorites[topicKey(topic)]));
  }
  return items;
}

function duplicateExternalUrlKey(topic: Topic) {
  return /\/(?:topic|t)\//i.test(topic.url) ? '' : topic.url.trim().toLowerCase();
}

// Use a fresh index for one projection. A null position marks a cross-site link
// folded into another topic: later copies must not change that topic's access.
export class TopicMerge {
  readonly items: Topic[];
  private readonly positions = new Map<Topic['source'], Map<string, number | null>>();
  private readonly externalLinks = new Map<string, number>();

  constructor(retained: readonly Topic[] = []) {
    this.items = [...retained];
    // Existing hits keep their positions, including multiple matches for a single topic.
    retained.forEach((topic, index) => {
      const ids = this.idsFor(topic.source);
      if (!ids.has(topic.id)) ids.set(topic.id, index);
      const url = duplicateExternalUrlKey(topic);
      if (url) this.externalLinks.set(url, index);
    });
  }

  private idsFor(source: Topic['source']) {
    let ids = this.positions.get(source);
    if (!ids) {
      ids = new Map();
      this.positions.set(source, ids);
    }
    return ids;
  }

  append(page: readonly Topic[]) {
    for (const topic of page) {
      const ids = this.idsFor(topic.source);
      const index = ids.get(topic.id);
      if (index !== undefined) {
        if (
          index !== null &&
          shouldUpdateAccessRequirement(this.items[index].accessRequirement, topic.accessRequirement)
        ) {
          this.items[index] = { ...this.items[index], accessRequirement: topic.accessRequirement };
        }
        continue;
      }

      const url = duplicateExternalUrlKey(topic);
      const linked = url ? this.externalLinks.get(url) : undefined;
      if (linked !== undefined && this.items[linked].source !== topic.source) {
        const existing = this.items[linked];
        const labels = new Set(existing.duplicateSources);
        labels.add(sourceLabel(topic.source));
        this.items[linked] = { ...existing, duplicateSources: [...labels] };
        ids.set(topic.id, null);
        continue;
      }

      ids.set(topic.id, this.items.length);
      if (url) this.externalLinks.set(url, this.items.length);
      this.items.push(topic);
    }
  }

  update(topic: Topic, combine: (current: Topic, incoming: Topic) => Topic) {
    const index = this.positions.get(topic.source)?.get(topic.id);
    if (index == null) return false;
    const current = this.items[index];
    const next = combine(current, topic);
    if (current === next) return false;
    this.items[index] = next;
    return true;
  }
}

export function mergeTopics(current: readonly Topic[], incoming: readonly Topic[]) {
  const merged = new TopicMerge(current);
  merged.append(incoming);
  return merged.items;
}

export function sortFeedTopicsByTime(items: Topic[]) {
  const pinned: Topic[] = [];
  const regular: Topic[] = [];
  for (const topic of items) (topic.pinned === true ? pinned : regular).push(topic);
  return [...pinned, ...sortTopicsByTime(regular)];
}

export function balanceTopicsBySource(items: Topic[]) {
  const buckets = new Map<Topic['source'], Topic[]>();
  for (const item of items) {
    const bucket = buckets.get(item.source);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(item.source, [item]);
    }
  }
  const balanced: Topic[] = [];
  for (let index = 0; balanced.length < items.length; index += 1) {
    for (const bucket of buckets.values()) {
      const next = bucket[index];
      if (next) {
        balanced.push(next);
      }
    }
  }
  return balanced;
}

export function mergeCategories(...groups: readonly Category[][]) {
  const seen = new Set<string>();
  const merged: Category[] = [];
  for (const group of groups) {
    for (const category of group) {
      const key = categoryKey(category);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(category);
    }
  }
  return merged;
}

const replyBodyHashes = new WeakMap<Reply, { html: string; hash: string }>();

export function replyKey(reply: Reply) {
  if (typeof reply.commentId === 'number') {
    return `comment:${reply.commentId}`;
  }
  if (typeof reply.floor === 'number') {
    return `floor:${JSON.stringify([reply.floor, reply.authorId || reply.author, reply.createdAt])}`;
  }
  let body = replyBodyHashes.get(reply);
  if (!body || body.html !== reply.contentHtml) {
    body = { html: reply.contentHtml, hash: sha256Hex(reply.contentHtml) };
    replyBodyHashes.set(reply, body);
  }
  return `body:${JSON.stringify([reply.authorId || reply.author, reply.createdAt, body.hash])}`;
}
