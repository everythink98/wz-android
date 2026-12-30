import { describe, expect, it } from 'vitest';
import type { Topic, UserReplyActivity } from '@/domain/forum/models';
import { createUserListItems, userListItemKey } from './userScreenItems';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

const topic: Topic = createTestTopic('nodeseek', '101', { title: '主题', author: 'author', replyCount: 0 });

const reply: UserReplyActivity = {
  source: 'nodeseek',
  id: 'comment-201',
  topicId: '101',
  topicTitle: '主题',
  topicUrl: 'https://www.nodeseek.com/post-101-1',
  url: 'https://www.nodeseek.com/post-101-1#comment-201'
};

describe('user screen list items', () => {
  it('places activity tabs before content while profile data stays in the list header', () => {
    const topics = createUserListItems('topics', [topic], [reply]);
    const replies = createUserListItems('replies', [topic], [reply]);
    expect(topics).toMatchObject([{ type: 'tabs' }, { type: 'topic', topic }]);
    expect(replies).toMatchObject([{ type: 'tabs' }, { type: 'reply', reply }]);
    expect(userListItemKey(topics[0])).toBe(userListItemKey(replies[0]));
  });

  it('uses site and entity identities, including ids ending in :2, without positional suffixes', () => {
    for (const rows of [
      createUserListItems(
        'topics',
        [topic, { ...topic, id: topic.id + ':2' }, createTestTopic('v2ex', topic.id, {})],
        []
      ),
      createUserListItems('replies', [], [reply, { ...reply, id: reply.id + ':2' }, { ...reply, source: 'v2ex' }])
    ]) {
      expect(new Set(rows.map(userListItemKey)).size).toBe(4);
    }
  });
});
