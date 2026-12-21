import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { removeTopic } from '@/domain/forum/feed';
import type { Topic, UserDetails, UserRepliesPage, UserTopicsPage } from '@/domain/forum/models';
import { mapQueryPages, projectQueryViews } from './queryEntry';
import { forumQueryKeys } from './serverState';

export type UserRefresh = { profile: UserDetails; topics: UserTopicsPage; replies: UserRepliesPage };

export function removeAuthorTopic(
  client: QueryClient,
  user: QueryKey,
  target: Pick<Topic, 'source' | 'id'>,
  change: string
) {
  const remove = (page: UserTopicsPage) => {
    const items = removeTopic(page.items, target);
    return items === page.items ? page : { ...page, items };
  };
  projectQueryViews(client, forumQueryKeys.userLane(user, 'topics'), mapQueryPages(remove), change);
  // A route refresh publishes the profile and both first pages together.
  projectQueryViews<UserRefresh>(
    client,
    [...user, 'refresh', {}],
    (current) => {
      const topics = remove(current.topics);
      return topics === current.topics ? current : { ...current, topics };
    },
    change
  );
}
