import type {
  Topic,
  UserReplyActivity,
  UserDetails,
  UserTopicsPage,
  UserRepliesPage,
  UserActivityTab
} from '@/domain/forum/models';

// Local presentation data: a missing lane has not produced a trustworthy result yet.
export type UserProfileView = UserDetails & Partial<UserTopicsPage> & UserRepliesPage;

export type UserListItem =
  | { type: 'tabs'; key: string }
  | { type: 'topic'; key: string; topic: Topic }
  | { type: 'reply'; key: string; reply: UserReplyActivity };

export function createUserListItems(
  tab: UserActivityTab,
  topics: Topic[],
  replies: UserReplyActivity[]
): UserListItem[] {
  const seen = new Map<string, number>();
  const key = (base: string) => {
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}:${count}`;
  };
  const items: UserListItem[] = [{ type: 'tabs', key: 'user-activity-tabs' }];
  if (tab === 'replies') {
    for (const reply of replies) items.push({ type: 'reply', key: key(`${reply.source}:reply:${reply.id}`), reply });
  } else {
    for (const topic of topics) items.push({ type: 'topic', key: key(`${topic.source}:${topic.id}`), topic });
  }
  return items;
}

export function userListItemKey(item: UserListItem) {
  return item.key;
}
