import { removeTopic } from '@/domain/forum/feed';
import type { Topic, UserDetails, UserRepliesPage, UserTopicsPage } from '@/domain/forum/models';
import { mapQueryPages } from '@/platform/query/queryEntry';

export type UserRefresh = { profile: UserDetails; topics: UserTopicsPage; replies: UserRepliesPage };

export function withoutAuthorTopic(target: Pick<Topic, 'source' | 'id'>) {
  function filter(page: UserTopicsPage) {
    const items = removeTopic(page.items, target);
    return items === page.items ? page : { ...page, items };
  }
  function profile(user: UserDetails) {
    if (!user?.inlineTopics) return user;
    const inlineTopics = filter(user.inlineTopics);
    return inlineTopics === user.inlineTopics ? user : { ...user, inlineTopics };
  }
  function refresh(data: UserRefresh | null) {
    if (!data) return data;
    const details = profile(data.profile);
    const topics = filter(data.topics);
    return details === data.profile && topics === data.topics ? data : { ...data, profile: details, topics };
  }
  return { profile, topics: mapQueryPages(filter), refresh };
}
