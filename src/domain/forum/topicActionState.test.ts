import { discourseReactionPreview } from './discourseInteractions';
import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

import type { Reply, TopicDetail, TopicPoll } from './models';
import {
  applyBookmarkToTopic,
  applyInteractionToReplies,
  applyInteractionToTopic,
  applyNodeSeekCollectionToTopic,
  applyPollVoteToTopic,
  discourseBookmarkIdFromActionResult,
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

const addLike = { commentId: 101, type: 'like', mode: 'add' } as const;
const likeReply = { ...addLike, commentId: 202 };
const dislikeReply = { ...likeReply, type: 'dislike' } as const;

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
    const liked = applyInteractionToTopic(opening, { commentId: reply.commentId!, type: 'like', mode: 'remove' });
    expect(liked.replies[0]).toMatchObject({ liked: false, likeCount: 2 });
    expect(liked.liked).toBe(opening.liked);
    const voted = applyPollVoteToTopic(liked, { pollId: 'p1', optionIds: ['a'] });
    expect(voted.replies[0]?.polls?.[0]).toMatchObject({
      voted: true,
      options: [
        { id: 'a', selected: true, count: 1 },
        { id: 'b', selected: false, count: 0 }
      ]
    });
  });
  it('adds and removes a linux.do topic like locally without replacing the whole topic', () => {
    const liked = applyInteractionToTopic(topic, addLike);
    const unliked = applyInteractionToTopic(liked, { ...addLike, mode: 'remove' });
    expect(liked).toMatchObject({ liked: true, likeCount: 3 });
    expect(unliked).toMatchObject({ liked: false, likeCount: 2 });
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

  it('creates the linux.do visible heart reaction when the first like is added', () => {
    const liked = discourseReactionPreview({ ...topic, likeCount: 0, reactionSummary: undefined }, 'heart', 'heart');
    expect(liked).toMatchObject({
      liked: true,
      likeCount: 1,
      reactionSummary: [{ id: 'heart', count: 1 }]
    });
  });

  it.each([
    { mode: 'add', start: reply, expected: { liked: true, likeCount: 3 } },
    { mode: 'remove', start: { ...reply, likeCount: 1 }, expected: { liked: false, likeCount: 0 } }
  ] as const)('keeps a repeated NodeSeek $mode response idempotent', ({ mode, start, expected }) => {
    const patch = { ...likeReply, mode };
    const next = applyInteractionToReplies([start], patch);
    const repeated = applyInteractionToReplies(next, patch);
    expect(next[0]).toMatchObject(expected);
    expect(repeated[0]).toMatchObject(expected);
  });

  it('adds and removes NodeSeek dislike state and count locally', () => {
    const start = { ...reply, disliked: false, dislikeCount: 1 };
    const disliked = applyInteractionToReplies([start], dislikeReply);
    const undisliked = applyInteractionToReplies(disliked, { ...dislikeReply, mode: 'remove' });
    expect(disliked[0]).toMatchObject({ disliked: true, dislikeCount: 2 });
    expect(undisliked[0]).toMatchObject({ disliked: false, dislikeCount: 1 });
  });

  it('builds stable optimistic action keys for topic and reply actions', () => {
    const key = topicActionStateKey({ topicKey: 'nodeseek:123', targetId: 202, action: 'like' });
    expect(key).toBe('nodeseek:123:202:like');
  });

  it('patches NodeSeek original collection state locally', () => {
    const start: TopicDetail = { ...topic, source: 'nodeseek', collected: false, collectionCount: 4 };
    const collected = applyNodeSeekCollectionToTopic(start, { collected: true });
    const removed = applyNodeSeekCollectionToTopic(collected, { collected: false });
    expect(collected).toMatchObject({ collected: true, collectionCount: 5 });
    expect(removed).toMatchObject({ collected: false, collectionCount: 4 });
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

  it('reads bookmark ids from common Discourse response shapes', () => {
    expect(discourseBookmarkIdFromActionResult({ id: 88 })).toBe(88);
    expect(discourseBookmarkIdFromActionResult({ bookmark_id: 89 })).toBe(89);
    expect(discourseBookmarkIdFromActionResult({ bookmark: { id: 90 } })).toBe(90);
    expect(discourseBookmarkIdFromActionResult({ success: true })).toBeUndefined();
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
      { pollId: 'yaohuo-1', optionIds: ['8'] }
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
    const next = applyPollVoteToTopic(prepared, { pollId: 'poll-1', optionIds: ['b'] });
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

  it('keeps the poll plan verifiable after Query structural sharing', () => {
    const client = new QueryClient();
    const queryKey = ['topic', 'linuxdo', '1'];
    const prepared = openingWithPoll({ name: 'choice', options: [option('a', 'A')] });
    client.setQueryData(queryKey, prepared);
    client.setQueryData(queryKey, applyPollVoteToTopic(prepared, { pollName: 'choice', optionIds: ['a'] }));
    const cached = client.getQueryData<TopicDetail>(queryKey)!;

    expect(pollRow(cached)).toMatchObject({ type: 'poll', poll: { voted: true } });
  });

  it('applies the authoritative server poll snapshot after a NodeSeek vote', () => {
    const poll = { id: '2443', title: '投票', voted: false, options: [option('71', 'A'), option('72', 'B')] };
    const confirmedPoll = {
      id: '2443',
      title: '投票',
      voted: true,
      options: [
        { id: '71', label: 'A', count: 2, selected: false },
        { id: '72', label: 'B', count: 6, selected: true }
      ]
    };
    const expected = structuredClone(confirmedPoll);
    const next = applyPollVoteToTopic(
      { ...topic, source: 'nodeseek', polls: [poll] },
      {
        pollId: '2443',
        optionIds: ['72'],
        confirmedPoll
      }
    );
    expect(next.polls?.[0]).toEqual(expected);
  });

  it('does not invent a count when NodeSeek result refresh fails', () => {
    const poll = {
      id: '2443',
      title: '投票',
      multiple: true,
      voted: false,
      options: [option('71', 'A', 2), option('72', 'B')]
    };
    const next = applyPollVoteToTopic(
      { ...topic, source: 'nodeseek', polls: [poll] },
      {
        pollId: '2443',
        optionIds: ['71', '72']
      }
    );
    expect(next.polls?.[0]).toEqual({
      id: '2443',
      title: '投票',
      multiple: true,
      voted: true,
      options: [
        { id: '71', label: 'A', count: 3, selected: true },
        { id: '72', label: 'B', selected: true }
      ]
    });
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
      const patch = { pollId: initial.id, optionIds };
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
    const next = applyPollVoteToTopic({ ...topic, polls }, { optionIds: ['2'] });
    expect(next?.polls?.map((poll) => poll.voted)).toEqual([false, false]);
  });
});
