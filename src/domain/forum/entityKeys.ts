import type { Category, Source, Topic, UserProfile, UserReference } from './models';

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
export type UserProfileReference = Pick<UserReference, 'id' | 'username' | 'linuxDoUserId'>;

export function userProfileIdentity(source: Source, reference: UserProfileReference) {
  const { id, username, linuxDoUserId } = reference;
  const name = source === 'linuxdo' && username?.trim();
  if (name && id && (id !== name || linkedLinuxDoId(id, name, linuxDoUserId))) return { userId: name, referenceId: id };
  return { userId: id ?? username ?? '' };
}

// A /u/ link puts its username in both fields. Equal digits require the
// separate numeric id observed on the actual profile.
export function linkedLinuxDoId(id: string, username?: string, linuxDoUserId?: number | null) {
  if (!username || !/^\d+$/.test(id)) return;
  if (id !== username) return id;
  if (
    typeof linuxDoUserId === 'number' &&
    Number.isSafeInteger(linuxDoUserId) &&
    linuxDoUserId > 0 &&
    String(linuxDoUserId) === id
  )
    return id;
}

export class ProfileOwnerMismatch extends Error {}
