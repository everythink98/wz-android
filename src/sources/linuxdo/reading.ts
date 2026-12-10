import type { DiscourseTopicReading } from '@/domain/forum/models';
import { discourseReadingFromJson } from '@/domain/forum/discourseReading';
import { isRecord } from '@/domain/forum/html';

import { fetchLinuxDoJson, type LinuxDoOptions } from './reader';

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
