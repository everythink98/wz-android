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

// linux.do addresses profiles by name. Keep a separate reference distinct even
// when it is not sufficient to prove which account owns that name.
export function userProfileIdentity(source: Source, id?: string, username?: string) {
  const name = source === 'linuxdo' && username?.trim();
  if (name && id && id !== name) return { userId: name, referenceId: id };
  return { userId: id ?? username ?? '' };
}

// A /u/ link puts its username in both fields, including for a numeric name.
export function linkedLinuxDoId(id: string, username?: string) {
  return username && id !== username && /^\d+$/.test(id) ? id : undefined;
}

export class ProfileOwnerMismatch extends Error {}
