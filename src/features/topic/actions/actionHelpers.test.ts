import { describe, expect, it } from 'vitest';
import { createEditedReplyUpdater } from '@/sources/replyContent';
import {
  matchesReplyRefreshTarget,
  markCurrentNodeSeekOwnRepliesUnlikable,
  removeRepliesForRefresh,
  shouldApplyEditedReplyFallback,
  topicEditReplyActionKey,
  topicPollVoteActionKey,
  topicReplyActionKey,
  siteBookmarkActionKey
} from './actionHelpers';
import type { Reply, UserProfile } from '@/domain/forum/models';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';

describe('topic action controller helpers', () => {
  it('uses different request keys for different non-optimistic actions on the same topic', () => {
    const topicKey = 'yaohuo:123';

    expect(
      new Set([
        topicReplyActionKey(topicKey),
        topicEditReplyActionKey(topicKey, 9),
        siteBookmarkActionKey({ source: 'yaohuo', id: '123' }),
        topicPollVoteActionKey(topicKey, { id: 'poll-1' })
      ]).size
    ).toBe(4);
  });

  it('keeps vote request keys scoped to each poll', () => {
    const topicKey = 'linuxdo:123';

    expect(topicPollVoteActionKey(topicKey, { id: 'poll-1' })).toBe('vote:linuxdo:123:poll-1');
    expect(topicPollVoteActionKey(topicKey, { name: 'poll_name' })).toBe('vote:linuxdo:123:poll_name');
    expect(topicPollVoteActionKey(topicKey, { postId: '456' })).toBe('vote:linuxdo:123:456');
  });

  it('keeps NodeSeek edit replies separate from new replies', () => {
    expect(topicEditReplyActionKey('nodeseek:123', 9)).toBe('edit-reply:nodeseek:123:9');
    expect(topicEditReplyActionKey('nodeseek:123', 9)).not.toBe(topicReplyActionKey('nodeseek:123'));
  });

  it('matches write refreshes only by their explicit identity kind', () => {
    const replies: Reply[] = [
      {
        author: 'first',
        commentId: 101,
        deletePath: '/bbs/delete?reid=1',
        floor: 8,
        contentHtml: '<p>first</p>',
        createdAt: ''
      },
      {
        author: 'second',
        commentId: 202,
        deletePath: '/bbs/delete?reid=2',
        floor: 8,
        contentHtml: '<p>second</p>',
        createdAt: ''
      }
    ];

    expect(matchesReplyRefreshTarget(replies[0], { kind: 'comment-id', commentId: 101 })).toBe(true);
    expect(matchesReplyRefreshTarget(replies[1], { kind: 'comment-id', commentId: 101 })).toBe(false);
    expect(removeRepliesForRefresh(replies, { kind: 'comment-id', commentId: 101 })).toEqual([replies[1]]);
    expect(removeRepliesForRefresh(replies, { kind: 'delete-path', deletePath: '/bbs/delete?reid=1' })).toEqual([
      replies[1]
    ]);
  });

  it('hides NodeSeek interactions on current user replies without inferring delete permission', () => {
    const currentUser: UserProfile = {
      source: 'nodeseek',
      id: '48872',
      username: '凡想世界',
      url: 'https://www.nodeseek.com/space/48872',
      topics: []
    };
    const replies: Reply[] = [
      {
        author: '凡想世界',
        authorId: '48872',
        commentId: 9,
        contentMarkdown: 'reply',
        contentHtml: '<p>reply</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      },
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

    const marked = markCurrentNodeSeekOwnRepliesUnlikable(replies, {
      source: 'nodeseek',
      id: '48872',
      username: '凡想世界',
      url: 'https://www.nodeseek.com/space/48872'
    })[0];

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

    expect(
      markCurrentNodeSeekOwnRepliesUnlikable(replies, {
        source: 'nodeseek',
        id: '48872',
        username: '凡想世界',
        url: 'https://www.nodeseek.com/space/48872'
      })
    ).toBe(replies);
  });

  it('updates only the edited reply content locally', () => {
    const replies: Reply[] = [
      {
        author: '凡想世界',
        authorId: '48872',
        commentId: 9,
        contentMarkdown: '旧回复',
        contentHtml: '<p>旧回复</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      },
      {
        author: 'someone',
        commentId: 10,
        contentHtml: '<p>其他回复</p>',
        createdAt: '2026-01-01T00:01:00.000Z'
      }
    ];

    const updated = createEditedReplyUpdater(
      {
        commentId: 9,
        contentMarkdown: '新回复 **重点**'
      },
      'nodeseek'
    )(replies);

    expect(updated[0]).toMatchObject({
      author: '凡想世界',
      authorId: '48872',
      commentId: 9,
      contentMarkdown: '新回复 **重点**'
    });
    expect(updated[0].contentHtml).toContain('<strong>重点</strong>');
    expect(updated[0].preparedContent?.contentHtml).toBe(updated[0].contentHtml);
    expect(updated[1]).toBe(replies[1]);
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

  it('retains the exact NodeSeek edit and its indented code block in the immediate cache', () => {
    const original = { author: 'alice', commentId: 9, contentHtml: '<p>旧稿</p>', createdAt: '' };
    const markdown = '    code()  \n';
    const [edited] = createEditedReplyUpdater({ commentId: 9, contentMarkdown: markdown }, 'nodeseek')([original]);
    expect(edited.contentMarkdown).toBe(markdown);
    expect(edited.contentHtml).toContain('<pre>');
    expect(edited.preparedContent?.contentHtml).toBe(edited.contentHtml);
    expect(createEditedReplyUpdater({ commentId: 9, contentMarkdown: ' \n' }, 'nodeseek')([original])[0]).toBe(
      original
    );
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

    expect(
      shouldApplyEditedReplyFallback(
        refreshed,
        {
          commentId: 9,
          contentMarkdown: '本地提交 https://example.com'
        },
        'nodeseek'
      )
    ).toBe(false);
    expect(
      shouldApplyEditedReplyFallback(
        [],
        {
          commentId: 9,
          contentMarkdown: '本地提交 https://example.com'
        },
        'nodeseek'
      )
    ).toBe(true);
  });

  it('uses the saved NodeSeek login user id when the current user profile is not loaded', () => {
    const replies: Reply[] = [
      {
        author: '凡想世界',
        authorId: '48872',
        commentId: 9,
        contentMarkdown: 'reply',
        contentHtml: '<p>reply</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ];

    expect(markCurrentNodeSeekOwnRepliesUnlikable(replies, undefined, 48872)[0]).toMatchObject({
      canEdit: true,
      canLike: false
    });
  });

  it('disables NodeSeek interactions for current user replies that are already deletable', () => {
    const replies: Reply[] = [
      {
        author: '凡想世界',
        authorId: '48872',
        canDelete: true,
        commentId: 9,
        contentMarkdown: 'reply',
        contentHtml: '<p>reply</p>',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ];

    expect(markCurrentNodeSeekOwnRepliesUnlikable(replies, undefined, 48872)[0]).toMatchObject({
      canDelete: true,
      canEdit: true,
      canLike: false
    });
  });
});
