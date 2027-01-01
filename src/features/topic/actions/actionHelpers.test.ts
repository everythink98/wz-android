import { describe, expect, it } from 'vitest';
import { createEditedReplyUpdater } from '@/sources/replyContent';
import { matchesReplyRefreshTarget, removeRepliesForRefresh } from '../model/replyPagination';
import {
  markCurrentNodeSeekOwnRepliesUnlikable,
  nodeSeekVoteMatches,
  shouldApplyEditedReplyFallback,
  topicPollVoteActionKey
} from './actionHelpers';
import type { Reply } from '@/domain/forum/models';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';

function ownReply(fields: Partial<Reply> = {}): Reply {
  return {
    author: '凡想世界',
    authorId: '48872',
    commentId: 9,
    contentMarkdown: 'reply',
    contentHtml: '<p>reply</p>',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...fields
  };
}

describe('topic action controller helpers', () => {
  it('keeps linux.do votes independent across posts and polls within a post', () => {
    const topic = { source: 'linuxdo' as const, id: '123' };
    const vote = (poll: Parameters<typeof topicPollVoteActionKey>[1]) => topicPollVoteActionKey(topic, poll);
    expect(vote({ id: '1' })).not.toBe(vote({ id: '2' }));
    expect(vote({ name: 'a' })).not.toBe(vote({ name: 'b' }));
    expect(vote({ postId: '456' })).not.toBe(vote({ postId: '457' }));
    const named = { id: 'choice', name: 'a', postId: '456' };
    expect(vote(named)).not.toBe(vote({ ...named, postId: '457' }));
    expect(vote(named)).not.toBe(vote({ ...named, name: 'b' }));
  });

  it('keeps a NodeSeek selection only while the same distinct choices are still permitted (WRITE-03)', () => {
    const options = ['21', '22', '23'].map((id) => ({ id, label: '选项' + id }));
    const poll = { id: '81', options, multiple: true, min: 2, max: 2 };
    const valid = ['21', '22'];
    const refreshed = { ...poll, options: options.map((option) => ({ ...option, count: 5 })).reverse() };
    expect(nodeSeekVoteMatches(poll, refreshed, valid)).toBe(true);
    for (const choices of [[], ['21'], ['21', '21'], ['21', '22', '23'], ['21', '24']]) {
      expect(nodeSeekVoteMatches(poll, poll, choices)).toBe(false);
    }
    const single = { id: '81', options };
    expect(nodeSeekVoteMatches(single, single, valid)).toBe(false);
    const malformed = { id: '81', options: [{ id: '02', label: '选项' }] };
    expect(nodeSeekVoteMatches(malformed, malformed, ['02'])).toBe(false);
    const ambiguous = { ...poll, options: [options[0], options[0], options[2]] };
    expect(nodeSeekVoteMatches(ambiguous, poll, valid)).toBe(false);
  });

  it('matches write refreshes only by their explicit identity kind', () => {
    const replies: Reply[] = ['first', 'second'].map((author, index) => ({
      author,
      commentId: index === 0 ? 101 : 202,
      deletePath: `/bbs/delete?reid=${index + 1}`,
      floor: 8,
      contentHtml: `<p>${author}</p>`,
      createdAt: ''
    }));

    expect(matchesReplyRefreshTarget(replies[0], { kind: 'comment-id', commentId: 101 })).toBe(true);
    expect(matchesReplyRefreshTarget(replies[1], { kind: 'comment-id', commentId: 101 })).toBe(false);
    expect(removeRepliesForRefresh(replies, { kind: 'comment-id', commentId: 101 })).toEqual([replies[1]]);
    expect(removeRepliesForRefresh(replies, { kind: 'delete-path', deletePath: '/bbs/delete?reid=1' })).toEqual([
      replies[1]
    ]);
  });

  it('hides NodeSeek interactions on current user replies without inferring delete permission', () => {
    const currentUser = 48872;
    const replies: Reply[] = [
      ownReply(),
      {
        author: 'someone',
        authorId: '1',
        commentId: 10,
        contentHtml: '<p>other</p>',
        createdAt: '2026-01-01T00:01:00.000Z'
      }
    ];

    const marked = markCurrentNodeSeekOwnRepliesUnlikable(replies, currentUser);

    expect(marked[0]).toMatchObject({ canEdit: true, canLike: false });
    expect(marked[0]).not.toHaveProperty('canDelete');
    expect(marked[1]).not.toHaveProperty('canDelete');
    expect(marked[1]).not.toHaveProperty('canLike');
    expect(replies[0]).not.toHaveProperty('canDelete');
    expect(
      markCurrentNodeSeekOwnRepliesUnlikable([{ ...replies[0]!, canEdit: false }], currentUser)[0]?.canEdit
    ).not.toBe(true);
  });

  it('does not show NodeSeek edit on own replies without edit source data', () => {
    const replies: Reply[] = [
      {
        author: '凡想世界',
        authorId: '48872',
        contentHtml: '<p>reply</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ];

    const marked = markCurrentNodeSeekOwnRepliesUnlikable(replies, 48872)[0];

    expect(marked).toMatchObject({ canLike: false });
    expect(marked).not.toHaveProperty('canEdit');
  });

  it('does not infer NodeSeek delete permission from matching usernames', () => {
    const replies: Reply[] = [
      {
        author: '凡想世界',
        commentId: 9,
        contentHtml: '<p>reply</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ];

    expect(markCurrentNodeSeekOwnRepliesUnlikable(replies, 48872)).toBe(replies);
  });

  it.each<[string, string[]]>([
    ['纯文本', []],
    ['前文\n\nnsapp://vote?id=3200\n\n后文', ['3200']],
    ['`nsapp://vote?id=3199`\n\n[普通链接](nsapp://vote?id=3200)', []]
  ])('keeps only polls still referenced by the edited NodeSeek body: %s', (contentMarkdown, ids) => {
    const reply: Reply = {
      author: 'alice',
      commentId: 9,
      contentHtml: '<p>nsapp://vote?id=3199</p><p>nsapp://vote?id=3200</p>',
      createdAt: '2026-09-20T00:00:00.000Z',
      polls: ['3199', '3200'].map((id) => ({ id, title: `Poll ${id}`, options: [{ id: '1', label: 'A' }] }))
    };
    const update = createEditedReplyUpdater({ commentId: 9, contentMarkdown }, 'nodeseek');
    const [updated] = update([reply]);
    const otherPoll = { id: '3200', title: 'Other window', voted: true, options: [] };
    const [other] = update([{ ...reply, polls: [otherPoll] }]);
    expect(other.polls).toEqual(ids.includes('3200') ? [otherPoll] : []);
    expect(other.preparedContent).toBe(updated.preparedContent);
    const otherPlan = requirePreparedForumContent(other.preparedContent, other.contentHtml, {
      polls: other.polls,
      role: 'reply',
      source: 'nodeseek'
    });
    expect(otherPlan.rows.filter((row) => row.type === 'poll').map((row) => row.poll)).toEqual(other.polls);
    const plan = requirePreparedForumContent(updated.preparedContent, updated.contentHtml, {
      polls: updated.polls,
      role: 'reply',
      source: 'nodeseek'
    });
    expect(updated.polls?.map((poll) => poll.id) || []).toEqual(ids);
    expect(plan.rows.filter((row) => row.type === 'poll').map((row) => row.poll.id)).toEqual(ids);
    if (ids.length) {
      expect(plan.rows.map((row) => row.type)).toEqual(['richText', 'poll', 'richText']);
    }
  });

  it('binds differently ordered polls to each edited reply without carrying votes across windows', () => {
    const update = createEditedReplyUpdater(
      { commentId: 9, contentMarkdown: 'nsapp://vote?id=11\n\nnsapp://vote?id=12' },
      'nodeseek'
    );
    const reply = { commentId: 9, author: 'alice', createdAt: '', contentHtml: '' };
    for (const order of [['11', '12'], ['12', '11'], ['12']]) {
      const polls = order.map((id, i) => ({ id, voted: i === 1, options: [] }));
      const [saved] = update([{ ...reply, polls }]);
      const content = requirePreparedForumContent(saved.preparedContent, saved.contentHtml, {
        source: 'nodeseek',
        role: 'reply',
        polls: saved.polls
      });
      expect(content.rows.filter((row) => row.type === 'poll').map((row) => row.poll)).toEqual(
        [...polls].sort((a, b) => a.id.localeCompare(b.id))
      );
    }
  });

  it('does not apply NodeSeek markdown fallback to linux.do edited replies', () => {
    const replies: Reply[] = [
      {
        author: 'alice',
        commentId: 9,
        contentMarkdown: '旧回复',
        contentHtml: '<p>旧回复</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ];

    expect(
      createEditedReplyUpdater(
        {
          commentId: 9,
          contentMarkdown: 'https://linux.do/t/42'
        },
        'linuxdo'
      )(replies)
    ).toBe(replies);
  });

  it('does not override refreshed edited replies that already came back from the source', () => {
    const refreshed: Reply[] = [
      {
        author: '凡想世界',
        authorId: '48872',
        commentId: 9,
        contentHtml: '<p><a href="https://example.com">正式渲染</a></p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ];
    const submitted = { commentId: 9, contentMarkdown: '本地提交 https://example.com' };
    expect(shouldApplyEditedReplyFallback(refreshed, submitted, 'nodeseek')).toBe(false);
    expect(shouldApplyEditedReplyFallback([], submitted, 'nodeseek')).toBe(true);
  });

  it.each([
    ['disables NodeSeek interactions for current user replies that are already deletable', { canDelete: true }]
  ] as const)('%s', (_name, permissions) => {
    const [marked] = markCurrentNodeSeekOwnRepliesUnlikable([ownReply(permissions)], 48872);
    expect(marked).toMatchObject({ ...permissions, canEdit: true, canLike: false });
  });
});
