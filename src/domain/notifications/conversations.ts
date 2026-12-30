import type { UserDetails } from '@/domain/forum/models';
import type { ForumNotification } from './models';

export function nodeSeekRecipientUid(id: string) {
  const uid = Number(id);
  return /^\d+$/.test(id) && Number.isSafeInteger(uid) && uid > 0 ? uid : undefined;
}

export function nodeSeekProfileConversation(
  profile: UserDetails | null,
  identityKey?: string
): ForumNotification | undefined {
  if (profile?.source !== 'nodeseek') return;
  const recipient = nodeSeekRecipientUid(profile.id ?? '');
  if (!recipient || identityKey === `nodeseek:${recipient}`) return;
  const uid = String(recipient);
  const name = profile.displayName || profile.username || uid;
  return {
    source: 'nodeseek',
    id: `conversation:${uid}`,
    kind: 'private-message',
    actor: { id: uid, name, avatarUrl: profile.avatar },
    title: name,
    createdAt: null,
    unread: false,
    target: { type: 'private-conversation', conversationId: uid }
  };
}

export function privateTopicNotificationId(conversationId: string) {
  return `private-topic:${conversationId}`;
}

export function privateTopicConversationId({ target, id, source, remoteReadId }: ForumNotification) {
  if (source !== 'linuxdo' || remoteReadId || target.type !== 'private-conversation') return;
  if (id === privateTopicNotificationId(target.conversationId)) return target.conversationId;
}
