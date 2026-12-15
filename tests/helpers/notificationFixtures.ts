import type { ForumNotification } from '@/domain/notifications/models';

export function completeNotificationPage(items: ForumNotification[] = [], cursor: string | null = null) {
  return { quality: 'complete' as const, items, cursor, hasMore: cursor !== null };
}

type NotificationFields = Omit<ForumNotification, 'kind' | 'target' | 'createdAt'> & { createdAt?: string | null };

export function informationNotification(
  fields: NotificationFields & Partial<Pick<ForumNotification, 'kind'>>
): ForumNotification {
  return { kind: 'reply', createdAt: null, target: { type: 'information' }, ...fields };
}

export function privateConversationMessage(conversationId: string, fields: NotificationFields): ForumNotification {
  return {
    kind: 'private-message',
    createdAt: null,
    target: { type: 'private-conversation', conversationId },
    ...fields
  };
}
