import type { Category, Source, Topic, UserProfile } from './models';

// These strings also identify existing on-device records and backup entries.
function forumKey({ source, id }: { source: Source; id: string }) {
  return `${source}:${id}`;
}

export function topicKey(topic: Pick<Topic, 'source' | 'id'>) {
  return forumKey(topic);
}

export function categoryKey(category: Pick<Category, 'source' | 'id'>) {
  return forumKey(category);
}

export function userKey(user: Pick<UserProfile, 'source' | 'id'>) {
  if (user.source === 'nodeseek' && !/^\d+$/.test(user.id)) {
    throw new Error('NodeSeek 用户 ID 必须是数字');
  }
  return forumKey(user);
}
