import type { ReaderMembership } from '@/domain/reader/readerRecordState';
import { categoryKey, topicKey } from '@/domain/reader/readerData';
import type { Category, Reply, Topic } from './models';
import { accessRequirementLevelValue, accessRequirementSpecificity, sourceLabel } from './presentation';
import { isTopicVisited } from './topicListItemState';
import type { DiscourseVisitedState } from './discourseReading';
import { sortTopicsByTime } from './html';
import { sha256Hex } from '@/domain/network/sha256';

export type ReadingFilter = 'all' | 'unread' | 'read' | 'favorite';
export type SearchSort = 'relevance' | 'time';
export type LibraryTab = 'favorites' | 'users' | 'history';

export interface SearchExpression {
  include: string[];
  exclude: string[];
}

export function parseSearchExpression(query: string): SearchExpression {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const part of query.trim().split(/\s+/).filter(Boolean)) {
    if (part.startsWith('-') && part.length > 1) {
      exclude.push(part.slice(1).toLowerCase());
    } else {
      include.push(part);
    }
  }
  return { include, exclude };
}

export function searchExpressionText(topic: Topic) {
  const account = topic.source === 'linuxdo' ? topic.authorId || '' : '';
  return `${topic.title} ${topic.excerpt || ''} ${topic.author || ''} ${topic.category || ''} ${account}`;
}

export function positiveSearchQuery(query: string) {
  const expression = parseSearchExpression(query);
  return expression.exclude.length ? expression.include.join(' ') : query;
}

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

function shouldUseIncomingAccessRequirement(current: Topic['accessRequirement'], incoming: Topic['accessRequirement']) {
  if (!incoming) {
    return false;
  }
  if (!current) {
    return true;
  }
  const currentSpecificity = accessRequirementSpecificity(current);
  const incomingSpecificity = accessRequirementSpecificity(incoming);
  if (incomingSpecificity > currentSpecificity) {
    return true;
  }
  if (incomingSpecificity < currentSpecificity) {
    return false;
  }
  if (current.type === 'level' && incoming.type === 'level') {
    const currentLevel = accessRequirementLevelValue(current);
    const incomingLevel = accessRequirementLevelValue(incoming);
    if (currentLevel !== incomingLevel) {
      if (!currentLevel) {
        return Boolean(incomingLevel);
      }
      if (!incomingLevel) {
        return false;
      }
      return incomingLevel > currentLevel;
    }
  }
  return current.label !== incoming.label || current.detail !== incoming.detail;
}

export function mergeTopics(current: Topic[], incoming: Topic[]) {
  const seen = new Set<string>();
  const indexByKey = new Map<string, number>();
  const indexByExternalUrl = new Map<string, number>();
  const next = [...current];
  current.forEach((topic, index) => {
    const key = topicKey(topic);
    seen.add(key);
    if (!indexByKey.has(key)) indexByKey.set(key, index);
    const urlKey = duplicateExternalUrlKey(topic);
    if (urlKey) indexByExternalUrl.set(urlKey, index);
  });
  for (const topic of incoming) {
    const key = topicKey(topic);
    if (!seen.has(key)) {
      const urlKey = duplicateExternalUrlKey(topic);
      const existingIndex = urlKey ? indexByExternalUrl.get(urlKey) : undefined;
      const existing = existingIndex === undefined ? undefined : next[existingIndex];
      if (existing && existing.source !== topic.source) {
        const updated = {
          ...existing,
          duplicateSources: Array.from(new Set([...(existing.duplicateSources || []), sourceLabel(topic.source)]))
        };
        next[existingIndex!] = updated;
        seen.add(key);
        continue;
      }
      seen.add(key);
      indexByKey.set(key, next.length);
      if (urlKey) indexByExternalUrl.set(urlKey, next.length);
      next.push(topic);
    } else if (topic.accessRequirement) {
      const index = indexByKey.get(key);
      if (
        index !== undefined &&
        shouldUseIncomingAccessRequirement(next[index].accessRequirement, topic.accessRequirement)
      ) {
        next[index] = {
          ...next[index],
          accessRequirement: topic.accessRequirement
        };
      }
    }
  }
  return next;
}
function duplicateExternalUrlKey(topic: Topic) {
  const key = topic.url.trim().toLowerCase();
  if (!key || key.includes('/topic/') || key.includes('/t/')) {
    return '';
  }
  return key;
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

export function mergeCategories(base: Category[], extra: Category[]) {
  const seen = new Set<string>();
  return [...base, ...extra].filter((category) => {
    const key = categoryKey(category);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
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
