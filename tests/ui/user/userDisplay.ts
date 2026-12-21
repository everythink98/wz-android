import type { UserProfile, Topic, UserReplyActivity } from '@/domain/forum/models';
import type { UserActivityView } from '@/features/user/userScreenItems';

export type UserFixture = UserProfile & {
  nextTopicsCursor?: string | null;
  nextRepliesCursor?: string | null;
};

export type ActivityOverrides = {
  topics?: Partial<UserActivityView<Topic>>;
  replies?: Partial<UserActivityView<UserReplyActivity>>;
};

function details({ topics, replies, nextTopicsCursor, nextRepliesCursor, ...profile }: UserFixture) {
  return profile;
}

export function userDisplay(value: UserFixture | null, overrides: ActivityOverrides = {}) {
  const idle = { busy: false, error: null, loadingMore: false, retry: () => undefined };
  return {
    profile: value ? details(value) : null,
    activity: {
      topics: { ...idle, items: value?.topics, nextCursor: value?.nextTopicsCursor, ...overrides.topics },
      replies: { ...idle, items: value?.replies, nextCursor: value?.nextRepliesCursor, ...overrides.replies }
    }
  };
}
