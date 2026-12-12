import type { DiscourseTopicReading, FeedSource, Topic } from '@/domain/forum/models';
import type { ForumReadOperation } from '@/domain/forum/readPlan';
import { discourseReadingFromJson, type DiscourseReadingState } from '@/domain/forum/discourseReading';
import { isRecord } from '@/domain/forum/html';
import { fetchLinuxDoJson, type LinuxDoOptions } from './reader';
import {
  hasTrustedLinuxDoFeedReading,
  isExplicitlyUnseenLinuxDoTopic,
  linuxDoTopicRequiresReadingConfirmation
} from './feedReadingEvidence';

type ReadingContext = {
  source: FeedSource;
  operation: ForumReadOperation;
  scope?: string;
  state: DiscourseReadingState;
  getSelectedFeedTopicIds?: () => ReadonlySet<string>;
};

export function collectLinuxDoReading(result: unknown, context: ReadingContext) {
  const { source, operation, scope, state } = context;
  const snapshots: DiscourseTopicReading[] = [];
  const missing = new Set<string>();
  const updates = isRecord(result) && Array.isArray(result.topicUpdates) ? result.topicUpdates : [];
  const selected = operation === 'feed' && updates.length ? context.getSelectedFeedTopicIds?.() : undefined;

  function inspect(candidate: unknown, updateOnly: boolean) {
    if (!isRecord(candidate) || candidate.isPrivateMessage) return;
    const topic = candidate as Partial<Topic & DiscourseTopicReading>;
    const feedTopic = operation === 'feed' && topic.source === 'linuxdo';
    const trusted = !feedTopic || hasTrustedLinuxDoFeedReading(topic, scope);
    if (topic.reading && trusted) snapshots.push(topic.reading);
    else if (!feedTopic && topic.topicId && /^\d+$/.test(topic.topicId)) {
      snapshots.push(topic as DiscourseTopicReading);
    }

    // A valid update can advance progress even when its topic wasn't selected.
    // Only request missing data for rows that belong to the displayed feed.
    if (topic.source !== 'linuxdo' || !topic.id || !/^\d+$/.test(topic.id)) return;
    if (feedTopic && updateOnly && (!selected?.has(topic.id) || (source === 'all' && topic.pinned === true))) return;
    if (linuxDoTopicRequiresReadingConfirmation(topic, scope)) {
      missing.add(topic.id);
      return;
    }
    if (trusted && topic.reading?.lastReadPostNumber !== undefined) return;
    if (isExplicitlyUnseenLinuxDoTopic(topic, scope)) return;
    if (updateOnly && state[topic.id]?.server.lastReadPostNumber !== undefined) return;
    missing.add(topic.id);
  }

  if (Array.isArray(result)) {
    for (const snapshot of result) inspect(snapshot, false);
  } else if (isRecord(result)) {
    inspect(result, false);
    if (Array.isArray(result.items)) for (const item of result.items) inspect(item, false);
    if (Array.isArray(result.topics)) for (const topic of result.topics) inspect(topic, false);
    for (const update of updates) inspect(update, true);
  }
  return { snapshots, missing };
}

export async function getLinuxDoTopicReading(id: string, options: LinuxDoOptions) {
  if (!/^\d+$/.test(id)) throw new Error('linux.do 主题 ID 不正确');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/t/${id}.json`,
    options.trackVisit ? { track_visit: 'true', forceLoad: 'true' } : undefined,
    { ...options, trackView: options.trackVisit, browserFetchIntent: { owner: 'topic', priority: 'foreground' } }
  );
  if (String(data.id) !== id) throw new Error('linux.do 返回了其他主题');
  if (data.archetype === 'private_message') return;
  return discourseReadingFromJson(data) || { topicId: id };
}

export async function getLinuxDoReadingBatch(ids: readonly string[], options: LinuxDoOptions) {
  const unique = [...new Set(ids)].filter((id) => /^\d+$/.test(id));
  const snapshots: DiscourseTopicReading[] = [];
  for (let offset = 0; offset < unique.length; offset += 50) {
    const chunk = unique.slice(offset, offset + 50);
    const data = await fetchLinuxDoJson<Record<string, unknown>>(
      '/latest.json',
      { 'topic_ids[]': chunk, per_page: String(chunk.length) },
      { ...options, trackVisit: false, browserFetchIntent: { owner: 'feed', priority: 'background' } }
    );
    if (!isRecord(data.topic_list) || !Array.isArray(data.topic_list.topics)) {
      throw new Error('linux.do 不支持批量读取话题阅读状态');
    }
    const requestedIds = new Set(chunk);
    for (const raw of data.topic_list.topics) {
      if (!isRecord(raw) || !requestedIds.has(String(raw.id))) {
        throw new Error('linux.do 未按话题 ID 筛选，批量阅读状态不可用');
      }
      const snapshot = discourseReadingFromJson(raw);
      if (snapshot) snapshots.push(snapshot);
    }
  }
  return snapshots;
}
