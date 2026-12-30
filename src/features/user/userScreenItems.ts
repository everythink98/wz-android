import type { Topic, UserReplyActivity, SourceErrorInfo, UserActivityTab } from '@/domain/forum/models';
import { topicKey } from '@/domain/forum/entityKeys';

// Missing items means no trustworthy page yet. A successful empty page has items: [].
export type UserActivityView<Item> = {
  items?: Item[];
  nextCursor?: string | null;
  busy: boolean;
  loadingMore: boolean;
  error: SourceErrorInfo | null;
  retry: () => void;
};

export type UserListItem =
  | { type: 'tabs'; key: string }
  | { type: 'topic'; key: string; topic: Topic }
  | { type: 'reply'; key: string; reply: UserReplyActivity };

export function createUserListItems(
  tab: UserActivityTab,
  topics: Topic[],
  replies: UserReplyActivity[]
): UserListItem[] {
  const items: UserListItem[] = [{ type: 'tabs', key: 'user-activity-tabs' }];
  if (tab === 'replies') {
    for (const reply of replies) items.push({ type: 'reply', key: `${reply.source}:reply:${reply.id}`, reply });
  } else {
    for (const topic of topics) items.push({ type: 'topic', key: topicKey(topic), topic });
  }
  return items;
}

export function userListItemKey(item: UserListItem) {
  return item.key;
}
