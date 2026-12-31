import { categoryKey, topicKey } from './entityKeys';
import type { Category, FeedResponse, FeedSourcePosition, Reply, Topic } from './models';
import { shouldUpdateAccessRequirement } from './accessRequirements';
import { sourceLabel } from './presentation';
import { isTopicVisited, type TopicListItemStateIndex } from './topicListItemState';
import { sortTopicsByTime } from './html';
import { sha256Hex } from '@/domain/network/sha256';

export type ReadingFilter = 'all' | 'unread' | 'read' | 'favorite';
export type SearchSort = 'relevance' | 'time';
export type LibraryTab = 'favorites' | 'users' | 'history';

export function hasFeedContinuation(states: readonly FeedSourcePosition[]) {
  return states.some(({ buffer, continuation, failed }) => buffer.length || (continuation && !failed));
}

export function removeTopic<T extends Topic>(items: T[], target: Pick<Topic, 'source' | 'id'>) {
  const keep = (item: T) => item.source !== target.source || item.id !== target.id;
  return items.every(keep) ? items : items.filter(keep);
}

export function removeFeedTopic(target: Pick<Topic, 'source' | 'id'>) {
  return (page: FeedResponse) => {
    const position = page.nextCursor;
    if (typeof position === 'object' && position?.kind === 'aggregate') {
      const index = position.states.findIndex((state) => state.source === target.source);
      const state = position.states[index];
      const buffer = state && removeTopic(state.buffer, target);
      if (state && buffer !== state.buffer) {
        const states = position.states.slice();
        states[index] = { ...state, buffer };
        page = hasFeedContinuation(states)
          ? { ...page, nextCursor: { ...position, states } }
          : { ...page, hasMore: false, nextPage: null, nextCursor: undefined, manualContinuation: undefined };
      }
    }
    const items = removeTopic(page.items, target);
    const carouselTopics = page.carouselTopics && removeTopic(page.carouselTopics, target);
    const topicUpdates = page.topicUpdates && removeTopic(page.topicUpdates, target);
    return items === page.items && carouselTopics === page.carouselTopics && topicUpdates === page.topicUpdates
      ? page
      : { ...page, items, carouselTopics, topicUpdates };
  };
}

type FilterIndex = Pick<TopicListItemStateIndex, 'favorites' | 'history' | 'reading'>;

// Each filter depends only on the membership facts it actually tests.
export function createFeedFilter(items: Topic[], filter: Exclude<ReadingFilter, 'all'>) {
  let previous: FilterIndex | undefined;
  let visible = items;
  return (index: FilterIndex) => {
    if (filter === 'favorite') {
      if (previous?.favorites !== index.favorites)
        visible = items.filter((topic) => Object.hasOwn(index.favorites, topicKey(topic)));
    } else if (previous?.history !== index.history || previous.reading?.visited !== index.reading?.visited) {
      const read = filter === 'read';
      visible = items.filter((topic) => isTopicVisited(index.history, topic, index.reading?.visited) === read);
    }
    previous = index;
    return visible;
  };
}

// Keep counts local to one list, without hashing freshly formatted row keys.
export function createListOccurrenceCounter() {
  const sources: Partial<Record<Topic['source'], Map<string, number>>> = Object.create(null);
  return ({ source, id }: Pick<Topic, 'source' | 'id'>) => {
    const ids = (sources[source] ??= new Map<string, number>());
    const key = String(id);
    const count = ids.get(key) ?? 0;
    ids.set(key, count + 1);
    return count;
  };
}

const forumTopicPath = /\/(?:topic|t)\//i;

function duplicateExternalUrlKey(url: string) {
  return forumTopicPath.test(url) ? '' : url.trim().toLowerCase();
}

// Use a fresh index for one projection. A null position marks a cross-site link
// folded into another topic: later copies must not change that topic's access.
export class TopicMerge {
  readonly items: Topic[];
  private readonly positions = new Map<Topic['source'], Map<string, number | null>>();
  private links: string[] | Map<string, number>;

  constructor(retained: readonly Topic[] = [], pages: readonly (readonly Topic[])[] = []) {
    this.items = [...retained];
    this.links = retained.map((topic) => topic.url);
    // Existing hits keep their positions, including multiple matches for a single topic.
    retained.forEach((topic, index) => {
      const ids = this.idsFor(topic.source);
      if (!ids.has(topic.id)) ids.set(topic.id, index);
    });
    for (const page of pages) this.extend(page);
  }

  // Defer URL normalization only while a synchronous projection contains one source.
  private indexLinks() {
    if (!Array.isArray(this.links)) return this.links;
    const links = new Map<string, number>();
    this.links.forEach((url, index) => {
      const key = duplicateExternalUrlKey(url);
      if (key) links.set(key, index);
    });
    this.links = links;
    return links;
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
    // Sources can change between calls. Compare new links against the original URL snapshots.
    this.indexLinks();
    this.extend(page);
  }

  private extend(page: readonly Topic[]) {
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

      if (this.positions.size === 1 && Array.isArray(this.links)) {
        this.links.push(topic.url);
      } else {
        const links = this.indexLinks();
        const url = duplicateExternalUrlKey(topic.url);
        const linked = url ? links.get(url) : undefined;
        if (linked !== undefined && this.items[linked].source !== topic.source) {
          const existing = this.items[linked];
          const labels = new Set(existing.duplicateSources).add(sourceLabel(topic.source));
          this.items[linked] = { ...existing, duplicateSources: [...labels] };
          ids.set(topic.id, null);
          continue;
        }
        if (url) links.set(url, this.items.length);
      }

      ids.set(topic.id, this.items.length);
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

// Query pages are immutable. Replacing or prepending any page invalidates the ordered index.
export function createTopicPageProjection(retainFirstPage = false) {
  let previous: readonly (readonly Topic[])[] = [];
  let merged: TopicMerge | undefined;
  return (pages: readonly (readonly Topic[])[]) => {
    if (!merged || !previous.length || !previous.every((page, i) => page === pages[i])) {
      merged = new TopicMerge(retainFirstPage ? pages[0] : undefined, pages);
    } else {
      for (let i = previous.length; i < pages.length; i++) merged.append(pages[i]!);
    }
    previous = pages;
    // Never expose the mutable index array to a previously committed render.
    return merged.items.slice();
  };
}

export function createUniquePageProjection<Item>(key: (item: Item) => number | string) {
  let previous: readonly (readonly Item[])[] = [];
  let items: Item[] = [];
  const seen = new Set<string | number>();
  return (pages: readonly (readonly Item[])[]) => {
    if (!previous.every((page, i) => page === pages[i])) {
      previous = [];
      items = [];
      seen.clear();
    }
    const result = items.slice();
    for (let i = previous.length; i < pages.length; i++) {
      for (const item of pages[i]!) {
        const id = key(item);
        if (seen.has(id)) continue;
        seen.add(id);
        result.push(item);
      }
    }
    previous = pages;
    items = result;
    return result;
  };
}

export function mergeTopics(current: readonly Topic[], incoming: readonly Topic[]) {
  return new TopicMerge(current, [incoming]).items;
}

export function sortFeedTopicsByTime(items: Topic[]) {
  const pinned: Topic[] = [];
  const regular: Topic[] = [];
  for (const topic of items) (topic.pinned === true ? pinned : regular).push(topic);
  const sorted = sortTopicsByTime(regular);
  return pinned.length ? pinned.concat(sorted) : sorted;
}

export function balanceTopicsBySource(items: Topic[]) {
  const buckets = new Map<Topic['source'], Topic[]>();
  for (const item of items) {
    const bucket = buckets.get(item.source);
    if (bucket) bucket.push(item);
    else buckets.set(item.source, [item]);
  }
  const ordered = [...buckets.values()];
  const balanced = new Array<Topic>(items.length);
  let position = 0;
  for (let index = 0; position < items.length; index++) {
    for (const bucket of ordered) {
      if (index < bucket.length) balanced[position++] = bucket[index];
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
