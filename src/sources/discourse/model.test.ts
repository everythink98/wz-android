import { describe, expect, it, vi } from 'vitest';

import {
  discourseLikeReceipt,
  discoursePostFields,
  discoursePolls,
  discourseVoteReceipt,
  discourseReplyCoverage,
  discourseReplyWindow,
  discourseRepliesInStreamOrder,
  discourseStreamReplyWindow,
  discourseTopicFields
} from './model';

describe('portable Discourse fields', () => {
  it('accepts an empty like receipt only for a 204 removal', () => {
    expect(discourseLikeReceipt({}, 12, false, 204)).toMatchObject({ liked: false });
    expect(discourseLikeReceipt({}, 12, true, 204)).toBeUndefined();
    expect(discourseLikeReceipt({}, 12, false, 200)).toBeUndefined();
    expect(discourseLikeReceipt({ id: 13, actions_summary: [{ id: 2, acted: true }] }, 12, true, 200)).toBeUndefined();
  });
  it('keeps emoji-only poll choices and the returned vote when the image has alternative text', () => {
    const poll = {
      id: 4,
      name: 'choice',
      options: [
        { id: 'a', html: '<img alt=":yes:" src="/emoji/yes.png">' },
        { id: 'b', html: '<img src="/icon.png">', label: 'Other' }
      ]
    };
    expect(discoursePolls({ id: 12, polls: [poll] })?.[0]?.options.map((option) => option.label)).toEqual([
      ':yes:',
      'Other'
    ]);
    expect(discourseVoteReceipt({ poll, vote: ['a'] }, { postId: '12', pollName: 'choice' })?.options[0]).toMatchObject(
      { id: 'a', selected: true }
    );
    for (const target of [{ pollId: '5' }, { optionIds: ['b'] }])
      expect(
        discourseVoteReceipt({ poll, vote: ['a'] }, { postId: '12', pollName: 'choice', ...target })
      ).toBeUndefined();
  });

  it('rejects hydration that returns the right count but the wrong stream IDs', () => {
    expect(() =>
      discourseRepliesInStreamOrder(
        [
          { author: 'one', commentId: 101, contentHtml: '', createdAt: '', floor: 2 },
          { author: 'two', commentId: 102, contentHtml: '', createdAt: '', floor: 3 },
          { author: 'wrong', commentId: 999, contentHtml: '', createdAt: '', floor: 4 }
        ],
        [101, 102, 103],
        'oldest'
      )
    ).toThrow('回复窗口不完整');
  });

  it('distinguishes sparse, deleted, duplicate and missing Discourse data', () => {
    expect(
      discourseReplyCoverage([{ id: 101 }, {}, { id: 103, deleted_at: '2026-08-07T00:00:00Z' }], [101, 102, 103])
    ).toEqual({ visiblePostIds: ['101'], covered: 2 });
    expect(() => discourseReplyCoverage([], [101])).toThrow('回复窗口不完整');
    expect(() => discourseReplyCoverage([{ id: 101 }], [101, 101])).toThrow('回复窗口不完整');
    expect(() => discourseReplyCoverage([{ id: 101 }, { id: 101 }], [101, 102])).toThrow('回复窗口不完整');
  });

  it('keeps an identified Discourse reply when presentation fields are empty', () => {
    expect(
      discoursePostFields({
        id: 101,
        post_number: 2,
        username: '',
        cooked: '',
        created_at: null
      })
    ).toMatchObject({
      commentId: 101,
      floor: 2,
      author: '',
      cookedHtml: '',
      createdAt: ''
    });
  });

  it('rejects an oldest cursor whose page disagrees with its stream offset', () => {
    const stream = Array.from({ length: 46 }, (_, index) => 1000 + index);

    expect(() =>
      discourseStreamReplyWindow(stream, {
        limit: 10,
        order: 'oldest',
        position: { kind: 'cursor', page: 99, offset: 0 }
      })
    ).toThrow('游标与页码不一致');
  });

  it('rejects an anchored post that is absent from the real stream', () => {
    expect(() =>
      discourseReplyWindow(
        {
          post_stream: {
            stream: [1000, 1001, 1002],
            posts: [{ id: 9999, post_number: 2 }]
          }
        },
        10
      )
    ).toThrow('锚点回复流已变化');
  });

  it('refuses an anchor range with repeated stream identities and unordered posts (TOPIC-03)', () => {
    const stream = [1000, 1002, 1003, 1002, 1004, 1005, 1006];
    const posts = [
      { id: 1005, post_number: 6 },
      { id: 1002, post_number: 2 }
    ];
    expect(() => discourseReplyWindow({ post_stream: { stream, posts } }, 2)).toThrow('回复列表不完整');
  });

  it('locates a contiguous anchored interval without reading the rest of the topic', () => {
    const stream = [1000, 1001, 1002, 1003, 1004, 1005, 1006];
    const readAfterWindow = vi.fn(() => 1006);
    Object.defineProperty(stream, 6, { get: readAfterWindow });
    const window = discourseReplyWindow(
      {
        post_stream: {
          stream,
          posts: [
            { id: 1004, post_number: 5 },
            { id: 1005, post_number: 6 }
          ]
        }
      },
      2
    );

    expect(window.posts.map((post) => (post as { id: number }).id)).toEqual([1004, 1005]);
    expect(window).toMatchObject({ currentOffset: 3, hasMore: true, nextOffset: 5, nextPage: 3, totalCount: 6 });
    expect(readAfterWindow).not.toHaveBeenCalled();
  });

  it('maps shared topic semantics and rejects a missing identity', () => {
    expect(
      discourseTopicFields({
        id: 42,
        unicode_title: '共享 & 标题',
        created_at: '2026-01-02T03:04:05Z',
        bumped_at: '2026-01-03T03:04:05Z',
        posts_count: 3,
        views: 9,
        tags: ['android', { name: 'discourse' }],
        closed: true,
        has_accepted_answer: true,
        accepted_answers: [{ post_number: 2 }],
        slow_mode_seconds: 120
      })
    ).toMatchObject({
      id: '42',
      title: '共享 & 标题',
      replyCount: 2,
      viewCount: 9,
      tags: ['android', 'discourse'],
      closed: true,
      solved: true,
      acceptedAnswerFloor: 2,
      slowModeSeconds: 120
    });
    const required = { id: 42, title: 'Topic', created_at: '2026-01-02T03:04:05Z', posts_count: 1 };
    expect(discourseTopicFields({ ...required, id: undefined })).toBeNull();
    expect(discourseTopicFields({ ...required, title: undefined })).toBeNull();
    expect(discourseTopicFields({ ...required, created_at: undefined })).toBeNull();
    expect(discourseTopicFields({ ...required, posts_count: 'not-a-number' })).toBeNull();
  });

  it('removes Callout protocol markers from shared Discourse topic excerpts', () => {
    expect(
      discourseTopicFields({
        id: 42,
        title: 'Callout topic',
        created_at: '2026-01-02T03:04:05Z',
        posts_count: 1,
        excerpt: '[!warning]- 注意 正文'
      })?.excerpt
    ).toBe('注意 正文');
  });

  it('keeps plain Discourse title and unicode_title verbatim while decoding fancy_title fallback and HTML excerpt once', () => {
    const base = { id: 45, created_at: '2026-01-02T03:04:05Z', posts_count: 1 };
    expect(
      discourseTopicFields({
        ...base,
        title: 'How to type &copy; &amp; &#128; &#129765; &#x1F600 &Lt; in HTML',
        excerpt: '<p>&copy; &amp;copy; &#128; &#0; &#x1F600 &Lt; &Gt; &unknownref;</p>'
      })
    ).toMatchObject({
      title: 'How to type &copy; &amp; &#128; &#129765; &#x1F600 &Lt; in HTML',
      excerpt: '© &copy; € \uFFFD 😀 ≪ ≫ &unknownref;'
    });
    expect(
      discourseTopicFields({
        ...base,
        title: 'ignored fallback',
        unicode_title: 'Literal &amp; &copy; &#128; title'
      })?.title
    ).toBe('Literal &amp; &copy; &#128; title');
    expect(
      discourseTopicFields({
        ...base,
        fancy_title:
          '&#128; &#0; &#x1F600 &Lt; &Gt; &unknownref; &amp;copy; <img class="emoji" alt="&hearts; &amp;hearts; &Lt;" src="/e.png">'
      })?.title
    ).toBe('€ \uFFFD 😀 ≪ ≫ &unknownref; &copy; ♥ &hearts; ≪');
  });

  it('maps poll state, selected options, and unsupported poll semantics', () => {
    expect(
      discoursePolls({
        id: 19,
        polls_votes: { choice: ['b'] },
        polls: [
          {
            id: 7,
            name: 'choice',
            type: 'ranked_choice',
            title: '<strong>Pick one</strong>',
            status: 'open',
            public: true,
            voters: 4,
            min: 1,
            max: 2,
            options: [
              { id: 'a', html: 'Alpha', votes: 1 },
              { id: 'b', html: '<em>Beta</em>', votes: 3 }
            ]
          }
        ]
      })
    ).toEqual([
      {
        id: '7',
        name: 'choice',
        postId: '19',
        type: 'ranked_choice',
        title: 'Pick one',
        multiple: false,
        voted: true,
        closed: false,
        public: true,
        readonly: true,
        participantCount: 4,
        min: 1,
        max: 2,
        options: [
          { id: 'a', label: 'Alpha', count: 1, selected: false },
          { id: 'b', label: 'Beta', count: 3, selected: true }
        ]
      }
    ]);
  });

  const body = { username: 'bob', cooked: '<p>body</p>', created_at: '2026-01-02T03:04:05Z' };
  const exampleReply = { ...body, id: 23, post_number: 2 };
  const portablePost = { ...exampleReply, cooked: '<p>portable body</p>' };

  it('only accepts an author-deleted placeholder after its caller validates the prepared content', () => {
    const placeholder = {
      id: 23,
      post_number: 1,
      username: 'alice',
      cooked: '<p>话题已被作者删除</p>',
      created_at: '2026-08-15T00:00:00.000Z',
      user_deleted: true,
      deleted_at: null
    };

    expect(discoursePostFields(placeholder)).toBeNull();
    expect(discoursePostFields(placeholder, { allowUserDeletedPlaceholder: true })).toMatchObject({
      commentId: 23,
      cookedHtml: placeholder.cooked
    });
    expect(
      discoursePostFields(
        { ...placeholder, deleted_at: '2026-08-15T00:01:00.000Z' },
        { allowUserDeletedPlaceholder: true }
      )
    ).toBeNull();
  });

  it('keeps a reply target display name separate from its navigable username', () => {
    const displayOnly = () => ({ ...portablePost, reply_to_user: { name: 'Alice Display' } });
    expect(discoursePostFields(displayOnly())).toMatchObject({ replyTarget: { author: { name: 'Alice Display' } } });
    expect(discoursePostFields(displayOnly())?.replyTarget?.author).not.toHaveProperty('username');
    expect(
      discoursePostFields({
        ...portablePost,
        reply_to_post_number: 1,
        reply_to_user: { name: 'Alice Display', username: 'alice' }
      })
    ).toMatchObject({
      replyTarget: {
        floor: 1,
        author: { name: 'Alice Display', username: 'alice' }
      }
    });
  });

  it('keeps an accepted reply separate from an empty Discourse system event', () => {
    const acceptedReply = discoursePostFields({
      id: 23,
      post_number: 2,
      username: 'alice',
      cooked: '<p>accepted answer</p>',
      created_at: '2026-01-02T03:04:05Z',
      accepted_answer: true,
      post_type: 1
    });
    const systemEvent = discoursePostFields({
      id: 24,
      post_number: 3,
      username: 'moderator',
      cooked: '',
      created_at: '2026-01-02T04:05:06Z',
      post_type: 3,
      action_code: 'closed.enabled'
    });

    expect(acceptedReply).toMatchObject({
      acceptedAnswer: true,
      cookedHtml: '<p>accepted answer</p>',
      floor: 2
    });
    expect(acceptedReply).not.toHaveProperty('systemAction');
    expect(systemEvent).toMatchObject({
      actionCode: 'closed.enabled',
      cookedHtml: '',
      floor: 3,
      systemAction: true
    });
    expect(systemEvent).not.toHaveProperty('acceptedAnswer');
  });
});
