import { discourseReactionPreview } from './discourseInteractions';
import { topicKey } from './entityKeys';
import { describe, expect, it } from 'vitest';

import type { Reply, TopicDetail, TopicPoll } from './models';
import {
  applyBookmarkToTopic,
  applyInteractionToReplies,
  applyInteractionToTopic,
  applyPollVoteToTopic,
  mergeNodeSeekPoll,
  topicActionStateKey
} from './topicActionState';
import { prepareTopicContent, requirePreparedForumContent } from './topicContentSplit';

const topic: TopicDetail = {
  source: 'linuxdo',
  id: '1',
  title: 'Topic',
  author: 'alice',
  url: 'https://linux.do/t/topic/1',
  createdAt: '2026-05-26T00:00:00.000Z',
  replyCount: 1,
  contentHtml: '<p>Topic</p>',
  replies: [],
  commentId: 101,
  likeCount: 2,
  liked: false,
  bookmarked: false
};

const reply: Reply = {
  author: 'bob',
  contentHtml: '<p>Reply</p>',
  createdAt: '2026-05-26T00:01:00.000Z',
  floor: 2,
  commentId: 202,
  likeCount: 3,
  liked: true
};

const addLike = { commentId: 101, type: 'like', active: true, count: 3 } as const;
const likeReply = { ...addLike, commentId: 202 };

function option(id: string, label: string, count?: number) {
  return count === undefined ? { id, label } : { id, label, count };
}

function openingWithPoll(poll: TopicPoll) {
  return prepareTopicContent({
    ...topic,
    polls: [poll],
    contentHtml: '<forum-discourse-poll name="choice"></forum-discourse-poll>'
  });
}

describe('NodeSeek poll receipts (WRITE-03)', () => {
  const poll: TopicPoll = {
    id: '81',
    title: 'Current',
    participantCount: 5,
    options: [option('1', 'A', 2), option('2', 'B'), option('3', 'C', 3)]
  };
  const pending = { kind: 'vote', pollId: '81', optionIds: ['1', '2'] } as const;
  const lock = { kind: 'lock', pollId: '81' } as const;

  it('records a confirmed submission without inventing counts while readback is pending', () => {
    const result = mergeNodeSeekPoll(poll, pending);
    expect(result).toEqual({
      ...poll,
      voted: true,
      options: [
        { ...poll.options[0], selected: true },
        { ...poll.options[1], selected: true },
        { ...poll.options[2], selected: false }
      ]
    });
    expect(mergeNodeSeekPoll(result, pending)).toBe(result);
    expect(mergeNodeSeekPoll(poll, { ...pending, pollId: '82' })).toBe(poll);
  });

  it('merges only returned facts by option id and keeps the lock in either completion order', () => {
    const read = {
      ...pending,
      poll: {
        id: '81',
        title: 'Old',
        voted: true,
        participantCount: 9,
        closed: false,
        options: [
          { ...option('3', 'old C', 0), selected: true },
          option('1', 'old A'),
          option('4', 'not on this card', 9)
        ]
      }
    };
    const partial = mergeNodeSeekPoll(poll, pending);
    const voted = mergeNodeSeekPoll(partial, read);
    const locked = mergeNodeSeekPoll(voted, { ...lock, poll: { ...poll, closed: true, voted: false } });
    expect(locked).toEqual(mergeNodeSeekPoll(mergeNodeSeekPoll(partial, lock), read));
    expect(locked).toEqual({
      ...poll,
      closed: true,
      voted: true,
      participantCount: 9,
      options: [
        { ...poll.options[0], selected: false },
        { ...poll.options[1], selected: false },
        { ...poll.options[2], selected: true, count: 0 }
      ]
    });
    expect(mergeNodeSeekPoll(locked, lock)).toBe(locked);
    expect(mergeNodeSeekPoll(locked, read)).toBe(locked);
  });
});

function pollRow(detail: TopicDetail) {
  return requirePreparedForumContent(detail.preparedContent, detail.contentHtml, {
    polls: detail.polls,
    role: 'opening',
    source: detail.source,
    topicId: detail.id
  }).rows.find((row) => row.type === 'poll');
}

describe('topic action state patches', () => {
  it('updates embedded replies before a new sort first seeds its cache', () => {
    const poll = {
      id: 'p1',
      title: '投票',
      multiple: false,
      options: [
        { id: 'a', label: 'A', count: 0 },
        { id: 'b', label: 'B', count: 0 }
      ]
    };
    const opening = { ...topic, replies: [{ ...reply, polls: [poll] }] };
    const liked = applyInteractionToTopic(opening, { ...likeReply, active: false, count: 2 });
    expect(liked.replies[0]).toMatchObject({ liked: false, likeCount: 2 });
    expect(liked.liked).toBe(opening.liked);
    const voted = applyPollVoteToTopic(liked, { target: poll, optionIds: ['a'] });
    expect(voted.replies[0]?.polls?.[0]).toMatchObject({
      voted: true,
      options: [
        { id: 'a', selected: true, count: 1 },
        { id: 'b', selected: false, count: 0 }
      ]
    });
  });

  it('updates linux.do visible heart reaction counts when likes change', () => {
    const reactionSummary = [
      { id: 'heart', count: 173 },
      { id: '+1', count: 27 }
    ];
    const liked = discourseReactionPreview({ ...topic, likeCount: 173, reactionSummary }, 'heart', 'heart');
    const unliked = discourseReactionPreview(
      { ...reply, likeCount: 1, reactionSummary: [{ id: 'heart', count: 1 }] },
      'heart',
      'heart'
    );
    expect(liked).toMatchObject({
      liked: true,
      likeCount: 174,
      reactionSummary: [
        { id: 'heart', count: 174 },
        { id: '+1', count: 27 }
      ]
    });
    expect(unliked).toMatchObject({ liked: false, likeCount: 0, reactionSummary: [] });
  });

  it.each([
    { active: true, count: 37 },
    { active: false, count: 0 },
    { active: true, count: undefined }
  ])('applies a repeated NodeSeek reply receipt with count $count exactly (WRITE-03)', ({ active, count }) => {
    const patch = { ...likeReply, active, count };
    const next = applyInteractionToReplies([reply], patch);
    const repeated = applyInteractionToReplies(next, patch);
    expect(next[0]).toMatchObject({ liked: active, likeCount: count });
    expect(repeated[0]).toMatchObject({ liked: active, likeCount: count });
  });

  it('shares the post snapshot for boosts and likes without locking other posts or actions', () => {
    const post = { topicKey: topicKey(topic), targetId: 202, action: 'like' } as const;
    const key = topicActionStateKey(post);
    expect(topicActionStateKey({ ...post, action: 'boost' })).toBe(key);
    expect(topicActionStateKey({ ...post, targetId: '202' })).toBe(key);
    expect(topicActionStateKey({ ...post, targetId: 203 })).not.toBe(key);
    expect(topicActionStateKey({ ...post, topicKey: topicKey({ ...topic, id: '2' }) })).not.toBe(key);
    expect(topicActionStateKey({ ...post, topicKey: topicKey({ ...topic, source: 'nodeseek' }) })).not.toBe(key);
    expect(topicActionStateKey({ ...post, action: 'bookmark' })).not.toBe(key);
  });

  it('patches linux.do original bookmark state from the action result', () => {
    const bookmarked = applyBookmarkToTopic(topic, { bookmarked: true, bookmarkId: 88 });
    const removed = applyBookmarkToTopic(bookmarked, { bookmarked: false });
    const readdedWithoutId = applyBookmarkToTopic(bookmarked, { bookmarked: true });

    expect(bookmarked).toMatchObject({ bookmarked: true, bookmarkId: 88 });
    expect(removed).toMatchObject({ bookmarked: false });
    expect(removed?.bookmarkId).toBeUndefined();
    expect(readdedWithoutId).toMatchObject({ bookmarked: true });
    expect(readdedWithoutId?.bookmarkId).toBeUndefined();
  });

  it('marks a submitted Yaohuo poll vote without inventing its previous vote count', () => {
    const poll = {
      id: 'yaohuo-1',
      title: '投票',
      multiple: false,
      voted: false,
      options: [option('7', 'A', 1), option('8', 'B')]
    };
    const next = applyPollVoteToTopic(
      { ...topic, source: 'yaohuo', polls: [poll] },
      { target: poll, optionIds: ['8'] }
    );
    expect(next?.polls).toEqual([
      {
        id: 'yaohuo-1',
        title: '投票',
        multiple: false,
        voted: true,
        options: [
          { id: '7', label: 'A', count: 1, selected: false },
          { id: '8', label: 'B', selected: true }
        ]
      }
    ]);
  });

  it('binds fresh votes to the same prepared layout after a local vote', () => {
    const prepared = openingWithPoll({
      id: 'poll-1',
      name: 'choice',
      voted: false,
      options: [
        { id: 'a', label: 'A', selected: false },
        { id: 'b', label: 'B', selected: false }
      ]
    });
    const next = applyPollVoteToTopic(prepared, { target: prepared.polls![0], optionIds: ['b'] });
    expect(next?.preparedContent).toBe(prepared.preparedContent);
    expect(prepared.polls?.[0].voted).toBe(false);
    expect(pollRow(next)).toMatchObject({
      type: 'poll',
      poll: {
        voted: true,
        options: [
          { id: 'a', selected: false },
          { id: 'b', selected: true }
        ]
      }
    });
  });

  it('keeps the site totals and current options when an overlapping response includes the vote', () => {
    const target = { id: 'yaohuo-42', options: [option('9', '甲', 3)] };
    const result = { ...target, voted: true, participantCount: 12, options: [option('yaohuo-42-result-1', '甲', 12)] };
    const vote = { target, optionIds: ['9'], yaohuo: { topicId: '42', identityKey: 'yaohuo:123' } };
    const current = { ...topic, source: 'yaohuo' as const, polls: [result] };
    expect(applyPollVoteToTopic(current, vote).polls).toMatchObject([
      { voted: true, participantCount: 12, options: [{ id: 'yaohuo-42-result-1', count: 12, selected: true }] }
    ]);
    for (const different of [
      { ...result, viewerId: '456' },
      { ...target, options: [option('10', '替代项')] }
    ]) {
      const other = { ...current, polls: [different] };
      expect(applyPollVoteToTopic(other, vote)).toBe(other);
    }
  });

  it.each([
    {
      initial: {
        id: 'poll-1',
        title: '投票',
        participantCount: 4,
        options: [option('a', 'A', 2), option('b', 'B', 1)]
      },
      optionIds: ['a'],
      participantCount: 5,
      options: [
        { id: 'a', count: 3, selected: true },
        { id: 'b', count: 1, selected: false }
      ]
    },
    {
      initial: {
        id: 'poll-multiple',
        title: '多选投票',
        participantCount: 8,
        multiple: true,
        options: [option('a', 'A', 3), option('b', 'B', 5), option('c', 'C', 2)]
      },
      optionIds: ['a', 'c'],
      participantCount: 9,
      options: [
        { id: 'a', count: 4, selected: true },
        { id: 'b', count: 5, selected: false },
        { id: 'c', count: 3, selected: true }
      ]
    }
  ])(
    'increments participants and selected options once for $initial.id',
    ({ initial, optionIds, participantCount, options }) => {
      const patch = { target: initial, optionIds };
      const first = applyPollVoteToTopic({ ...topic, polls: [{ ...initial, voted: false }] }, patch);
      const repeated = applyPollVoteToTopic(first, patch);
      expect(first.polls?.[0]).toMatchObject({ participantCount, voted: true, options });
      expect(repeated.polls?.[0]?.participantCount).toBe(participantCount);
      expect(repeated.polls?.[0]).toMatchObject({ voted: true, options });
    }
  );

  it('does not mark every anonymous poll as voted on multi-poll topics', () => {
    const polls = [
      { title: '投票 A', voted: false, options: [option('1', 'A1'), option('2', 'A2')] },
      { title: '投票 B', voted: false, options: [option('3', 'B1'), option('4', 'B2')] }
    ];
    const next = applyPollVoteToTopic({ ...topic, polls }, { target: polls[1], optionIds: ['2'] });
    expect(next?.polls?.map((poll) => poll.voted)).toEqual([false, false]);
  });
});
