import { queryPlan } from '../../../tests/helpers/readPlans';
import { describe, expect, it } from 'vitest';
import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { RepliesResponse, Reply, TopicDetail } from '@/domain/forum/models';
import type { NotificationDetail } from '@/domain/notifications/models';
import { forumQueryKeys } from './serverState';
import { endForumWrites } from './forumWrites';
import { initialForumSessionEpochs } from './sessionEpochs';
import {
  captureDiscoursePolicyRead,
  readDiscoursePolicyWriteBlock,
  submitDiscoursePolicy,
  syncDiscoursePolicyCaches
} from './discoursePolicyCache';

const policy: DiscoursePostPolicy = {
  postId: '77',
  version: 'v1',
  acceptLabel: '接受',
  revokeLabel: '撤回',
  accepted: false,
  revoked: false,
  canAccept: true,
  canRevoke: false
};
const accepted = { ...policy, accepted: true, canAccept: false, canRevoke: true };
const reply: Reply = { author: 'admin', contentHtml: '<p>公告</p>', createdAt: '', policy };
const topic: TopicDetail = {
  source: 'linuxdo',
  id: '293017',
  title: '公告',
  author: 'admin',
  url: 'https://linux.do/t/293017',
  createdAt: '',
  contentHtml: '<p>公告</p>',
  replies: [reply],
  policy
};
const scope = { ...initialForumSessionEpochs, linuxdo: 7 };
const account = { identityKey: 'linuxdo:123', sessionEpoch: 7 };
const key = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'authenticated:7', scope.linuxdo), topic.id);

describe('authoritative Discourse policy cache projection', () => {
  it('reserves a post across entry points and rejects stale settlement after account cleanup', async () => {
    const client = new QueryClient();
    const response = Promise.withResolvers<{ confirmed: boolean }>();
    const pending = submitDiscoursePolicy(client, account, policy, true, async (guard, dispatch) => {
      guard();
      dispatch.mayHaveSent = true;
      return response.promise;
    });
    captureDiscoursePolicyRead(client, account, topic.id)({ policy: accepted });
    await expect(
      submitDiscoursePolicy(client, account, policy, true, async () => ({ confirmed: true }))
    ).rejects.toThrow('公告状态已变化');
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toBeDefined();
    expect(readDiscoursePolicyWriteBlock(client, { ...account, identityKey: 'linuxdo:456' }, policy)).toBeUndefined();
    client.clear();
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toBeDefined();
    endForumWrites(client, 'linuxdo');
    await submitDiscoursePolicy(client, account, policy, true, async () => ({ confirmed: false }));
    response.resolve({ confirmed: true });
    await pending;
    captureDiscoursePolicyRead(client, account, topic.id)({ policy });
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toBeUndefined();
    client.clear();
  });

  it('updates existing topic, individual reply and paginated reply policies without changing page metadata', () => {
    const client = new QueryClient();
    const replyKey = forumQueryKeys.reply(queryPlan('linuxdo', 'reply', 'authenticated:7', scope.linuxdo), topic.id, 2);
    const repliesKey = forumQueryKeys.replies(key, 'oldest', 'authenticated:7');
    const pages: InfiniteData<RepliesResponse> = {
      pageParams: [1],
      pages: [{ items: [reply], hasMore: true, nextPage: 2 }]
    };
    const readAt = { updatedAt: 1234 };
    client.setQueryData(key, topic, readAt);
    client.setQueryData(replyKey, reply, readAt);
    client.setQueryData(repliesKey, pages, readAt);
    void client.invalidateQueries({ queryKey: key, refetchType: 'none' });
    syncDiscoursePolicyCaches(client, { ...account, topicId: topic.id, policy: accepted });
    expect(client.getQueryData<TopicDetail>(key)).toMatchObject({ policy: accepted, replies: [{ policy: accepted }] });
    expect(client.getQueryData<Reply>(replyKey)?.policy).toEqual(accepted);
    for (const queryKey of [key, repliesKey, replyKey]) {
      expect(client.getQueryState(queryKey)).toMatchObject({
        dataUpdatedAt: readAt.updatedAt,
        isInvalidated: queryKey !== replyKey
      });
    }
    expect(client.getQueryData<InfiniteData<RepliesResponse>>(repliesKey)).toEqual({
      ...pages,
      pages: [{ ...pages.pages[0], items: [{ ...reply, policy: accepted }] }]
    });
    client.clear();
  });

  it('leaves public, previous-account, other-topic, other-source and other-version caches unchanged', () => {
    const client = new QueryClient();
    const isolated = [
      forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'public:omit', scope.linuxdo), topic.id),
      forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'authenticated:6', 6), topic.id),
      forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'authenticated:7', scope.linuxdo), 'other'),
      forumQueryKeys.topic(queryPlan('nodeseek', 'topic', 'authenticated:7', scope.nodeseek), topic.id)
    ];
    isolated.forEach((queryKey) => client.setQueryData(queryKey, topic));
    const current = {
      ...topic,
      policy: { ...policy, version: 'v2' },
      replies: [{ ...reply, policy: { ...policy, postId: '88' } }]
    };
    client.setQueryData(key, current);
    syncDiscoursePolicyCaches(client, { ...account, topicId: topic.id, policy: accepted });
    isolated.forEach((queryKey) => expect(client.getQueryData(queryKey)).toBe(topic));
    expect(client.getQueryData(key)).toBe(current);
    expect(client.getQueryCache().getAll()).toHaveLength(5);
    client.clear();
  });

  it('reconciles only a matching authoritative read that began after acknowledgement across existing entry caches', async () => {
    const client = new QueryClient();
    const notification: NotificationDetail = {
      notification: {
        source: 'linuxdo',
        id: 'notice',
        kind: 'system',
        actor: { name: 'admin' },
        title: topic.title,
        createdAt: null,
        unread: false,
        target: { type: 'topic-post', topicId: topic.id, postId: policy.postId, url: topic.url }
      },
      title: topic.title,
      policy
    };
    const otherAccount = { ...account, identityKey: 'linuxdo:456' };
    const nextEpoch = { ...account, sessionEpoch: 8 };
    const notificationKey = (identity: typeof account) =>
      forumQueryKeys.notificationDetail({
        ...identity,
        source: 'linuxdo',
        notificationId: notification.notification.id
      });
    client.setQueryData(key, topic);
    for (const identity of [account, otherAccount, nextEpoch])
      client.setQueryData(notificationKey(identity), notification);

    const earlierRead = captureDiscoursePolicyRead(client, account, topic.id);
    const receipt = { postId: policy.postId, version: policy.version, accepted: true };
    await submitDiscoursePolicy(client, account, policy, true, async () => ({ confirmed: true }));
    earlierRead({ policy: accepted });
    captureDiscoursePolicyRead(client, otherAccount, topic.id)({ policy: accepted });
    captureDiscoursePolicyRead(client, nextEpoch, topic.id)({ policy: accepted });
    captureDiscoursePolicyRead(client, account, topic.id)({ policy });
    captureDiscoursePolicyRead(client, account, topic.id)({ policy: { ...accepted, postId: '88' } });

    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toEqual(receipt);
    expect(readDiscoursePolicyWriteBlock(client, otherAccount, policy)).toBeUndefined();
    expect(readDiscoursePolicyWriteBlock(client, nextEpoch, policy)).toBeUndefined();
    expect(client.getQueryData(key)).toBe(topic);
    expect(client.getQueryData(notificationKey(account))).toBe(notification);

    captureDiscoursePolicyRead(client, account, topic.id)({ policy: accepted });
    expect(readDiscoursePolicyWriteBlock(client, account, accepted)).toBeUndefined();
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toEqual(accepted);
    expect(client.getQueryData<TopicDetail>(key)?.policy).toEqual(accepted);
    expect(client.getQueryData<NotificationDetail>(notificationKey(account))?.policy).toEqual(accepted);
    expect(client.getQueryData(notificationKey(otherAccount))).toBe(notification);
    expect(client.getQueryData(notificationKey(nextEpoch))).toBe(notification);
    client.clear();
  });

  it('moves to a changed version read from the same post and keeps stale version controls locked', async () => {
    const client = new QueryClient();
    const earlierRead = captureDiscoursePolicyRead(client, account, topic.id);
    await submitDiscoursePolicy(client, account, policy, true, async () => ({ confirmed: true }));
    const newer = { ...policy, version: 'v2' };
    captureDiscoursePolicyRead(client, account, topic.id)({ policy: newer });

    expect(readDiscoursePolicyWriteBlock(client, account, newer)).toBeUndefined();
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toEqual(newer);
    expect(earlierRead({ policy, title: 'Readable content' })).toEqual({
      title: 'Readable content',
      policy: undefined
    });
    client.clear();
  });
});
