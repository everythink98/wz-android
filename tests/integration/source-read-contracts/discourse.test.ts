import { jsonResponse } from '../../helpers/jsonResponse';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCategories, getFeed } from '@/sources/feedRead';
import { searchTopics } from '@/sources/searchRead';
import { getReplies, getReply, getTopic } from '@/sources/sourceRead';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import {
  getLinuxDoCurrentUserIdentity,
  getLinuxDoUserDetails,
  getLinuxDoUserTopics,
  getLinuxDoUserReplies
} from '@/sources/linuxdo/account';
import { searchLinuxDoSemantic, searchLinuxDoTags, searchLinuxDoUsers } from '@/sources/linuxdo/search';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import {
  sourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import { DEFAULT_SEARCH_FILTERS } from '@/domain/forum/searchFilters';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined)
}));

vi.mock('react-native', () => ({ NativeModules: {} }));

import { routeFetcher } from './fixtures';

function testLinuxDoAccess() {
  return { authenticated: true, userAgent: 'LinuxDo WebView UA' };
}

describe('Android local sources', () => {
  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('displays linux.do author names with their trust levels and links by username across lists, topics and replies', async () => {
    const fetcher = routeFetcher([
      [
        '/latest.json',
        jsonResponse({
          topic_list: {
            topics: [
              {
                id: 42,
                title: 'linux.do list topic',
                slug: 'linux-list-topic',
                created_at: '2026-05-20T00:00:00.000Z',
                posts_count: 1,
                posters: [{ user_id: 7, description: 'Original Poster' }],
                notification_level: 1
              }
            ]
          },
          users: [{ id: 7, username: 'alice', name: '山月', trust_level: 4 }]
        })
      ],
      [
        '/t/42.json',
        jsonResponse({
          id: 42,
          title: 'linux.do detail topic',
          slug: 'linux-detail-topic',
          created_at: '2026-05-20T00:00:00.000Z',
          posts_count: 2,
          notification_level: 1,
          post_stream: {
            posts: [
              {
                id: 100,
                post_number: 1,
                username: 'alice',
                name: '山月',
                trust_level: 4,
                cooked: '<p>body</p>',
                created_at: '2026-05-20T00:00:00.000Z'
              },
              {
                id: 101,
                post_number: 2,
                username: 'bob',
                name: ' ',
                display_username: '青禾',
                trust_level: 2,
                cooked: '<p>reply</p>',
                created_at: '2026-05-20T00:01:00.000Z'
              }
            ]
          }
        })
      ],
      [
        /.*/,
        (input) => {
          throw new Error(`unexpected ${input}`);
        }
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', fetcher });
    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    for (const opening of [feed.items[0], topic]) {
      expect(opening).toMatchObject({
        author: '山月',
        authorId: 'alice',
        authorUrl: 'https://linux.do/u/alice',
        authorLevelLabel: 'Lv4'
      });
    }
    expect(topic.replies[0]).toMatchObject({
      author: '青禾',
      authorId: 'bob',
      authorUrl: 'https://linux.do/u/bob',
      authorLevelLabel: 'Lv2'
    });
  });

  it('renders the available linux.do subset when hydration omits one stream post', async () => {
    const fetcher = routeFetcher([
      [
        '/posts.json',
        jsonResponse({
          post_stream: {
            posts: [
              {
                id: 32,
                post_number: 32,
                username: 'reply 32',
                cooked: '<p>32</p>',
                created_at: '2026-05-20T00:32:00.000Z'
              }
            ]
          }
        })
      ],
      [
        /.*/,
        jsonResponse({
          id: 42,
          title: 'linux.do topic',
          created_at: '2026-05-20T00:00:00.000Z',
          post_stream: {
            stream: Array.from({ length: 40 }, (_, index) => index + 1),
            posts: [{ id: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-20T00:00:00.000Z' }]
          }
        })
      ]
    ]);

    const replies = await getReplies({
      source: 'linuxdo',
      id: '42',
      order: 'oldest',
      position: { kind: 'cursor', page: 16, offset: 30 },
      limit: 2,
      fetcher
    });
    expect(replies.items.map((reply) => reply.floor)).toEqual([32]);
    expect(replies).toMatchObject({
      completeness: 'partial',
      currentPage: 16,
      currentOffset: 30,
      nextPage: 17,
      nextOffset: 32,
      hasMore: true,
      totalCount: 39
    });
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      'https://linux.do/t/42.json',
      expect.stringContaining('https://linux.do/t/42/posts.json')
    ]);
  });

  it('advances the linux.do topic seed by consumed source rows', async () => {
    const topic = await getTopic({
      source: 'linuxdo',
      id: '42',
      fetcher: vi.fn(async () =>
        jsonResponse({
          id: 42,
          title: 'linux.do topic',
          created_at: '2026-05-20T00:00:00.000Z',
          posts_count: 5,
          post_stream: {
            stream: [1, 2, 3, 4, 5],
            posts: [
              { id: 1, post_number: 1, username: 'op', cooked: '<p>body</p>', created_at: null },
              { id: 2, post_number: 2, username: 'first', cooked: '', created_at: null },
              {},
              { id: 4, post_number: 4, username: 'last', cooked: '', created_at: null }
            ]
          }
        })
      )
    });

    expect(topic.replies.map(({ commentId }) => commentId)).toEqual([2, 4]);
    expect(topic).toMatchObject({ replyCompleteness: 'partial', replyNextOffset: 3 });
  });

  it('rejects an explicit wrong linux.do topic identity before projecting replies', async () => {
    await expect(
      getReplies({
        source: 'linuxdo',
        id: '42',
        order: 'oldest',
        position: { kind: 'start' },
        fetcher: vi.fn(async () => jsonResponse({ id: 99, post_stream: { stream: [1], posts: [] } }))
      })
    ).rejects.toThrow('主题身份不一致');
  });

  it('uses the linux.do post ID when an exact target supplies one', async () => {
    const target = { id: 101, post_number: 2, username: '', cooked: '', created_at: null };

    await expect(
      getReplies({
        source: 'linuxdo',
        id: '42',
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 999, floor: 2 } },
        fetcher: vi.fn(async () => jsonResponse({ id: 42, post_stream: { stream: [1, 101], posts: [target] } }))
      })
    ).rejects.toThrow('目标楼层未找到');
  });

  it.each([undefined, 99])(
    'locates a linux.do reply from its comment ID with an absent or stale floor hint: %s',
    async (floor) => {
      const post = {
        id: 101,
        topic_id: 42,
        post_number: 2,
        username: 'alice',
        cooked: '<p>reply</p>',
        created_at: null
      };
      const fetcher = vi.fn(async () => jsonResponse({ id: 42, post_stream: { stream: [100, 101], posts: [post] } }));
      const result = await getReplies({
        source: 'linuxdo',
        id: '42',
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 101, floor } },
        fetcher
      });
      expect(result.items).toEqual([expect.objectContaining({ commentId: 101, floor: 2 })]);
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(2);
    }
  );

  it('maps linux.do Discourse polls from topic JSON', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 42,
        title: 'linux.do poll topic',
        slug: 'linux-poll-topic',
        created_at: '2026-06-03T00:00:00.000Z',
        posts_count: 1,
        post_stream: {
          stream: [1001],
          posts: [
            {
              id: 1001,
              username: 'alice',
              cooked: [
                '<p>投票前</p>',
                '<div class="poll" data-poll-name="poll"><ul><li>原始方案 A</li><li>原始方案 B</li></ul><div class="poll-info">0 投票人</div></div>',
                '<p>投票后</p>',
                '<iframe src="https://embed.reddit.com/r/OpenAI/comments/abc123/topic/?embed=true"></iframe>'
              ].join(''),
              created_at: '2026-06-03T00:00:00.000Z',
              post_number: 1,
              polls: [
                {
                  id: 88,
                  name: 'poll',
                  title: '选择方向',
                  type: 'multiple',
                  status: 'open',
                  public: true,
                  voters: 2,
                  min: 2,
                  max: 3,
                  options: [
                    { id: 'a1', html: '方案 A', votes: 0 },
                    { id: 'b2', html: '方案 B', votes: 4 },
                    { id: 'c3', html: '方案 C', votes: null }
                  ]
                }
              ],
              polls_votes: {
                poll: ['b2']
              }
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    expect(topic.polls).toEqual([
      {
        id: '88',
        name: 'poll',
        postId: '1001',
        title: '选择方向',
        public: true,
        closed: false,
        multiple: true,
        participantCount: 2,
        min: 2,
        max: 3,
        voted: true,
        options: [
          { id: 'a1', label: '方案 A', count: 0, selected: false },
          { id: 'b2', label: '方案 B', count: 4, selected: true },
          { id: 'c3', label: '方案 C', selected: false }
        ]
      }
    ]);
    expect(topic.contentHtml).toContain('<forum-discourse-poll name="poll"></forum-discourse-poll>');
    expect(topic.contentHtml).not.toContain('原始方案 A');
    expect(topic.contentHtml).not.toContain('0 投票人');
    expect(topic.contentHtml).toContain('<forum-link-card');
    expect(topic.contentHtml).toContain('href="https://www.reddit.com/r/OpenAI/comments/abc123/topic/"');
    expect(topic.contentHtml).not.toContain('嵌入内容 · embed.reddit.com');
    expect(
      requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
        polls: topic.polls,
        role: 'opening',
        source: 'linuxdo',
        topicId: topic.id
      }).rows.map((row) => row.type)
    ).toEqual(['richText', 'poll', 'richText', 'richText']);
  });

  it('lets a queued Back cancellation win before Topic DOM parsing', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 44,
        title: 'cancel before parse',
        slug: 'cancel-before-parse',
        created_at: '2026-06-03T00:00:00.000Z',
        posts_count: 1,
        post_stream: {
          stream: [1001],
          posts: [
            {
              id: 1001,
              username: 'alice',
              cooked: '<p>ordinary safe body</p>',
              created_at: '2026-06-03T00:00:00.000Z',
              post_number: 1
            }
          ]
        }
      })
    );

    const pending = getTopic({ source: 'linuxdo', id: '44', fetcher, signal: controller.signal });
    setTimeout(() => controller.abort(), 0);

    await expect(pending).rejects.toThrow('请求已取消');
  });

  it('maps linux.do Discourse polls from reply posts', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 43,
        title: 'linux.do reply poll topic',
        slug: 'linux-reply-poll-topic',
        created_at: '2026-06-03T00:00:00.000Z',
        posts_count: 2,
        post_stream: {
          stream: [1001, 1002],
          posts: [
            {
              id: 1001,
              username: 'alice',
              cooked: '<p>正文</p>',
              created_at: '2026-06-03T00:00:00.000Z',
              post_number: 1
            },
            {
              id: 1002,
              username: 'bob',
              cooked:
                '<p>回复投票前</p><div class="poll" data-poll-name="reply-poll"><p>原始回复选项</p></div><p>回复投票后</p>',
              created_at: '2026-06-03T00:01:00.000Z',
              post_number: 2,
              polls: [
                {
                  id: 89,
                  name: 'reply-poll',
                  title: '回复里的评分',
                  type: 'number',
                  status: 'open',
                  options: [
                    { id: '1', html: '1 分', votes: 2 },
                    { id: '2', html: '2 分', votes: 3 }
                  ]
                }
              ]
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '43', fetcher });

    expect(topic.replies[0].polls).toEqual([
      {
        id: '89',
        name: 'reply-poll',
        postId: '1002',
        title: '回复里的评分',
        type: 'number',
        closed: false,
        multiple: false,
        readonly: true,
        voted: false,
        options: [
          { id: '1', label: '1 分', count: 2, selected: false },
          { id: '2', label: '2 分', count: 3, selected: false }
        ]
      }
    ]);
    expect(topic.replies[0].contentHtml).not.toContain('原始回复选项');
    expect(
      requirePreparedForumContent(topic.replies[0].preparedContent, topic.replies[0].contentHtml, {
        polls: topic.replies[0].polls,
        role: 'reply',
        source: 'linuxdo'
      }).rows.map((row) => row.type)
    ).toEqual(['richText', 'poll', 'richText']);
  });

  it('keeps linux.do tags and topic status markers from Discourse lists', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        topic_list: {
          topics: [
            {
              id: 406,
              title: 'linux.do solved tagged topic',
              slug: 'linux-status-topic',
              category_id: 4,
              created_at: '2026-06-04T00:00:00.000Z',
              bumped_at: '2026-06-04T00:10:00.000Z',
              posts_count: 2,
              closed: true,
              archived: true,
              pinned: true,
              pinned_globally: true,
              slow_mode_seconds: 300,
              has_accepted_answer: true,
              tags: [{ name: '人工智能' }, { name: '快问快答' }]
            }
          ]
        },
        categories: [{ id: 4, name: '开发调优' }]
      })
    );

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      id: '406',
      tags: ['人工智能', '快问快答'],
      closed: true,
      archived: true,
      pinned: true,
      solved: true,
      slowModeSeconds: 300
    });
  });

  it('uses linux.do unicode titles from Discourse JSON across lists and detail', async () => {
    const displayTitle = '🫥完辣，ai又来抢饭碗啦，装机仔下岗';
    const rawTitle = ':dotted_line_face:完辣，ai又来抢饭碗啦，装机仔下岗';
    const fetcher = routeFetcher([
      [
        '/t/2438917.json',
        jsonResponse({
          id: 2438917,
          title: rawTitle,
          unicode_title: displayTitle,
          slug: 'topic',
          created_at: '2026-06-20T11:15:45.437Z',
          posts_count: 1,
          post_stream: {
            stream: [19367641],
            posts: [
              {
                id: 19367641,
                post_number: 1,
                username: 'chancat',
                cooked: '<p>body</p>',
                created_at: '2026-06-20T11:15:45.437Z'
              }
            ]
          }
        })
      ],
      [
        /.*/,
        jsonResponse({
          topic_list: {
            topics: [
              {
                id: 2438917,
                title: rawTitle,
                unicode_title: displayTitle,
                slug: 'topic',
                created_at: '2026-06-20T11:15:45.437Z',
                bumped_at: '2026-06-20T11:15:45.437Z',
                posts_count: 1
              }
            ]
          },
          users: []
        })
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });
    const topic = await getTopic({ source: 'linuxdo', id: '2438917', fetcher });

    expect(feed.items[0].title).toBe(displayTitle);
    expect(topic.title).toBe(displayTitle);
  });

  it('keeps plain linux.do title verbatim and decodes numeric entities only on fancy_title fallback', async () => {
    const fetcher = routeFetcher([
      [
        '/t/2438918.json',
        jsonResponse({
          id: 2438918,
          title: '&#129765;完辣，ai又来抢饭碗啦，装机仔下岗',
          slug: 'topic',
          created_at: '2026-06-20T11:15:45.437Z',
          posts_count: 1,
          post_stream: {
            stream: [19367642],
            posts: [
              {
                id: 19367642,
                post_number: 1,
                username: 'chancat',
                cooked: '<p>body</p>',
                created_at: '2026-06-20T11:15:45.437Z'
              }
            ]
          }
        })
      ],
      [
        '/t/2438919.json',
        jsonResponse({
          id: 2438919,
          fancy_title: '&#129765;完辣，&amp;copy; 装机仔下岗',
          slug: 'topic-fancy',
          created_at: '2026-06-20T11:15:45.437Z',
          posts_count: 1,
          post_stream: {
            stream: [19367643],
            posts: [
              {
                id: 19367643,
                post_number: 1,
                username: 'chancat',
                cooked: '<p>body</p>',
                created_at: '2026-06-20T11:15:45.437Z'
              }
            ]
          }
        })
      ],
      [
        /.*/,
        jsonResponse({
          topic_list: {
            topics: [
              {
                id: 2438918,
                title: '&#129765;完辣，ai又来抢饭碗啦，装机仔下岗',
                slug: 'topic',
                created_at: '2026-06-20T11:15:45.437Z',
                bumped_at: '2026-06-20T11:15:45.437Z',
                posts_count: 1
              },
              {
                id: 2438919,
                fancy_title: '&#129765;完辣，&amp;copy; 装机仔下岗',
                slug: 'topic-fancy',
                created_at: '2026-06-20T11:15:45.437Z',
                bumped_at: '2026-06-20T11:15:45.437Z',
                posts_count: 1
              }
            ]
          },
          users: []
        })
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', limit: 2, fetcher });
    const plainTopic = await getTopic({ source: 'linuxdo', id: '2438918', fetcher });
    const fancyTopic = await getTopic({ source: 'linuxdo', id: '2438919', fetcher });

    expect(feed.items[0].title).toBe('&#129765;完辣，ai又来抢饭碗啦，装机仔下岗');
    expect(plainTopic.title).toBe('&#129765;完辣，ai又来抢饭碗啦，装机仔下岗');
    expect(feed.items[1].title).toBe('🫥完辣，&copy; 装机仔下岗');
    expect(fancyTopic.title).toBe('🫥完辣，&copy; 装机仔下岗');
  });

  it('keeps linux.do accepted answers and special reply markers from topic JSON', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 407,
        title: 'linux.do accepted answer topic',
        slug: 'linux-accepted-answer-topic',
        created_at: '2026-06-04T00:00:00.000Z',
        posts_count: 2,
        closed: true,
        pinned: true,
        slow_mode_seconds: 120,
        tags: [{ name: '人工智能' }],
        accepted_answers: [
          {
            id: 2002,
            post_number: 2,
            username: 'bob'
          }
        ],
        post_stream: {
          stream: [2001, 2002, 2003, 2004],
          posts: [
            {
              id: 2001,
              post_number: 1,
              post_type: 1,
              username: 'alice',
              cooked: '<p>body</p>',
              created_at: '2026-06-04T00:00:00.000Z',
              reactions: [
                { id: 'heart', count: 2 },
                { id: 'laughing', count: 1 }
              ],
              boosts: [{ id: 7 }]
            },
            {
              id: 2002,
              post_number: 2,
              username: 'bob',
              cooked: '<p>answer</p>',
              created_at: '2026-06-04T00:02:00.000Z',
              accepted_answer: true,
              wiki: true,
              hidden: true,
              post_type: 2,
              action_code: 'closed.enabled',
              needs_category_expert_approval: true,
              post_folding_status: { status: 'folded' },
              reactions: [{ id: 'distorted_face', count: 3 }],
              boosts: [{ id: 9 }, { id: 10 }]
            },
            { id: 2003, post_number: 3, post_type: 3, username: 'bob', cooked: '<p>system event</p>' },
            { id: 2004, post_number: 4, post_type: 4, username: 'bob', cooked: '<p>staff note</p>', can_edit: true }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '407', fetcher });

    expect(topic).toMatchObject({
      postType: 1,
      tags: ['人工智能'],
      closed: true,
      pinned: true,
      solved: true,
      acceptedAnswerFloor: 2,
      slowModeSeconds: 120,
      reactionSummary: [
        { id: 'heart', count: 2 },
        { id: 'laughing', count: 1 }
      ],
      siteExtension: { boostCount: 1 }
    });
    expect(topic.replies[0]).toMatchObject({
      acceptedAnswer: true,
      wiki: true,
      hidden: true,
      folded: true,
      systemAction: true,
      actionCode: 'closed.enabled',
      reactionSummary: [{ id: 'distorted_face', count: 3 }],
      siteExtension: { boostCount: 2, needsApproval: true }
    });
    expect(topic.replies[1]).toMatchObject({ postType: 3, systemAction: true });
    expect(topic.replies[2]).toMatchObject({ postType: 4, contentHtml: '<p>staff note</p>', canEdit: true });
    expect(topic.replies[2]?.systemAction).toBeUndefined();
  });

  it('uses linux.do boost_count when the boosts array is empty', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 408,
        title: 'linux.do boost fallback topic',
        slug: 'linux-boost-fallback-topic',
        created_at: '2026-06-04T00:00:00.000Z',
        posts_count: 2,
        post_stream: {
          stream: [2011, 2012],
          posts: [
            {
              id: 2011,
              post_number: 1,
              username: 'alice',
              cooked: '<p>body</p>',
              created_at: '2026-06-04T00:00:00.000Z',
              boosts: [],
              boost_count: 4
            },
            {
              id: 2012,
              post_number: 2,
              username: 'bob',
              cooked: '<p>reply</p>',
              created_at: '2026-06-04T00:02:00.000Z',
              boosts: [],
              boost_count: 5
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '408', fetcher });

    expect(topic.siteExtension).toEqual({ boostCount: 4, boosts: [] });
    expect(topic.replies[0].siteExtension).toEqual({ boostCount: 5, boosts: [] });
  });

  it('requests linux.do latest feed by creation time', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        topic_list: {
          topics: []
        },
        users: []
      })
    );

    await getFeed({ source: 'linuxdo', limit: 2, fetcher });

    expect((fetcher.mock.calls as unknown as [string][])[0]?.[0]).toBe(
      'https://linux.do/latest.json?order=created&ascending=false'
    );
  });

  it('stops linux.do feed pagination when an empty page still advertises more topics', async () => {
    const fetcher = vi.fn(async (_input: string) => {
      if (new URL(_input).searchParams.has('page')) throw new Error('unexpected second linux.do feed page');
      return jsonResponse({
        topic_list: {
          topics: [],
          more_topics_url: '/latest.json?page=1'
        },
        users: []
      });
    });

    const feed = await getFeed({ source: 'linuxdo', limit: 2, fetcher });

    expect(feed).toMatchObject({ items: [], hasMore: false, nextPage: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('requests linux.do feed filters with category scoped to the same list', async () => {
    const cases = [
      { filter: 'latest', path: '/latest.json', subset: null, order: 'created', ascending: 'false' },
      { filter: 'hot', path: '/hot.json', subset: null, order: null, ascending: null },
      { filter: 'new-all', path: '/new.json', subset: null, order: null, ascending: null },
      { filter: 'new-topics', path: '/new.json', subset: 'topics', order: null, ascending: null },
      { filter: 'new-replies', path: '/new.json', subset: 'replies', order: null, ascending: null }
    ] as const;
    const fetcher = vi.fn(async () =>
      jsonResponse({
        topic_list: {
          topics: [
            {
              id: 500,
              title: 'linux.do filtered topic',
              slug: 'linux-filtered-topic',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:00:00.000Z',
              posts_count: 1
            }
          ]
        },
        users: []
      })
    );

    for (const item of cases) {
      await getFeed({ source: 'linuxdo', category: '11', feedFilter: item.filter, limit: 1, fetcher });
    }

    const urls = (fetcher.mock.calls as unknown as [string][]).map(([input]) => new URL(input));
    const pinsUrl = urls.find((url) => url.pathname === '/latest.json' && !url.searchParams.has('order'));
    expect(pinsUrl?.searchParams.get('category')).toBe('11');
    const sortedUrls = urls.filter((url) => url !== pinsUrl);
    expect(sortedUrls.map((url) => url.pathname)).toEqual(cases.map((item) => item.path));
    sortedUrls.forEach((url, index) => {
      expect(url.searchParams.get('category')).toBe('11');
      expect(url.searchParams.get('subset')).toBe(cases[index].subset);
      expect(url.searchParams.get('order')).toBe(cases[index].order ?? null);
      expect(url.searchParams.get('ascending')).toBe(cases[index].ascending ?? null);
    });
  });

  it('maps linux.do feed category ids through site categories before showing rows', async () => {
    const fetcher = routeFetcher([
      [
        '/site.json',
        jsonResponse({
          categories: [{ id: 4, name: '开发调优' }]
        })
      ],
      [
        /.*/,
        jsonResponse({
          topic_list: {
            topics: [
              {
                id: 404,
                title: 'linux.do mapped category',
                slug: 'mapped-category',
                category_id: 4,
                created_at: '2026-05-21T00:00:00.000Z',
                bumped_at: '2026-05-21T00:00:00.000Z',
                posts_count: 1
              }
            ]
          },
          users: []
        })
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      categoryId: '4',
      category: '开发调优'
    });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });

  it('maps linux.do topic category ids through site categories before showing details', async () => {
    const fetcher = routeFetcher([
      [
        '/site.json',
        jsonResponse({
          categories: [{ id: 4, name: '开发调优' }]
        })
      ],
      [
        /.*/,
        jsonResponse({
          id: 404,
          title: 'linux.do mapped detail category',
          slug: 'mapped-detail-category',
          category_id: 4,
          created_at: '2026-05-21T00:00:00.000Z',
          posts_count: 1,
          post_stream: {
            stream: [1],
            posts: [
              {
                id: 1,
                post_number: 1,
                username: 'alice',
                cooked: '<p>body</p>',
                created_at: '2026-05-21T00:00:00.000Z'
              }
            ]
          }
        })
      ]
    ]);

    const topic = await getTopic({ source: 'linuxdo', id: '404', fetcher });

    expect(topic).toMatchObject({
      categoryId: '4',
      category: '开发调优'
    });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });

  it('labels linux.do feed topics without a category as uncategorized', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        topic_list: {
          topics: [
            {
              id: 405,
              title: 'linux.do uncategorized',
              slug: 'uncategorized',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:00:00.000Z',
              posts_count: 1
            }
          ]
        },
        users: []
      })
    );

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      categoryId: undefined,
      category: '未分类'
    });
  });

  it('does not expose linux.do uncategorized as a category tab option', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        categories: [
          {
            id: 1,
            name: '未分类',
            slug: 'uncategorized'
          },
          {
            id: 2,
            name: '技术',
            slug: 'tech'
          },
          {
            id: 4,
            name: '开发调优',
            slug: 'dev',
            description_text: '只用于原站说明',
            parent_category_id: 2,
            topic_count: 88,
            read_restricted: true
          }
        ]
      })
    );

    const categories = await getCategories({ source: 'linuxdo', fetcher });

    expect(categories.items).toHaveLength(2);
    expect(categories.items.find((category) => category.id === '4')).toEqual({
      source: 'linuxdo',
      id: '4',
      name: '开发调优',
      slug: 'dev',
      parentId: '2',
      parentSlug: 'tech',
      topicCount: 88,
      readRestricted: true
    });
  });

  it('preserves explicit zero statistics for a new linux.do user', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        user_summary: {
          topic_count: 0,
          post_count: 0,
          user: { id: 7, username: 'newbie', name: 'Newbie' }
        },
        topics: []
      })
    );

    const profile = await getLinuxDoUserDetails('newbie', 'newbie', {
      fetcher
    });

    expect(profile).toMatchObject({ topicCount: 0, replyCount: 0 });
  });

  it('prefers the current user topic list continuation to a stale summary count', async () => {
    const row = { id: 31, title: 'Topic', created_at: '2026-01-01T00:00:00Z', posts_count: 1 };
    const fetcher = async (url: string) =>
      jsonResponse({
        topic_list:
          new URL(url).searchParams.get('page') === '0'
            ? { topics: [row], more_topics_url: '/topics/created-by/alice.json?page=1' }
            : { topics: [{ ...row, id: 32 }], more_topics_url: null }
      });
    const profile = {
      source: 'linuxdo' as const,
      id: 'alice',
      username: 'alice',
      url: 'https://linux.do/u/alice',
      topicCount: 1
    };
    const first = await getLinuxDoUserTopics(profile, { fetcher });
    expect(first).toMatchObject({ hasMoreTopics: true, nextTopicsCursor: '1' });
    const last = await getLinuxDoUserTopics(
      { ...profile, topicCount: 90 },
      { fetcher, cursor: first.nextTopicsCursor }
    );
    expect(last).toMatchObject({ topics: [{ id: '32' }], hasMoreTopics: false, nextTopicsCursor: null });
  });

  it('paginates linux.do user topics by consumed source rows and the summary total', async () => {
    const topic = (id: number) => ({
      id,
      title: `topic ${id}`,
      slug: `topic-${id}`,
      created_at: '2026-05-20T00:00:00.000Z',
      posts_count: 1
    });
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') {
        return jsonResponse({
          user_summary: {
            topic_count: 31,
            user: { id: 7, username: 'alice', name: 'Alice' }
          },
          topics: [topic(999)]
        });
      }
      expect(url.pathname).toBe('/topics/created-by/alice.json');
      expect(url.searchParams.get('per_page')).toBe('30');
      return jsonResponse({
        topic_list: {
          topics:
            url.searchParams.get('page') === '0'
              ? Array.from({ length: 30 }, (_, index) => topic(index + 1))
              : [topic(31)]
        }
      });
    });

    const firstPage = await readLinuxDoUser('alice', 'alice', {
      cursorType: 'topics',
      fetcher
    });
    const lastPage = await readLinuxDoUser('alice', 'alice', {
      cursor: '1',
      cursorType: 'topics',
      fetcher
    });

    expect(firstPage).toMatchObject({
      topicCount: 31,
      topics: expect.arrayContaining([expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '30' })]),
      hasMoreTopics: true,
      nextTopicsCursor: '1'
    });
    expect(firstPage.topics).toHaveLength(30);
    expect(lastPage).toMatchObject({
      topics: [expect.objectContaining({ id: '31' })],
      hasMoreTopics: false,
      nextTopicsCursor: null
    });
    expect(
      fetcher.mock.calls
        .map((call) => new URL(String(call[0])))
        .filter((url) => url.pathname === '/topics/created-by/alice.json')
        .map((url) => url.searchParams.get('page'))
    ).toEqual(['0', '1']);
  });

  it.each([
    { rowCount: 29, hasMore: false },
    { rowCount: 30, hasMore: true }
  ])(
    'uses a full linux.do topic page as the fallback next-page signal: $rowCount rows',
    async ({ rowCount, hasMore }) => {
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/u/alice/summary.json') {
          return jsonResponse({ user_summary: { user: { id: 7, username: 'alice', name: 'Alice' } } });
        }
        return jsonResponse({
          topic_list: {
            topics: Array.from({ length: rowCount }, (_, index) => ({
              id: index + 1,
              title: `topic ${index + 1}`,
              slug: `topic-${index + 1}`,
              created_at: '2026-05-20T00:00:00.000Z',
              posts_count: 1
            }))
          }
        });
      });

      const profile = await readLinuxDoUser('alice', 'alice', {
        cursorType: 'topics',
        fetcher
      });

      expect(profile).toMatchObject({
        hasMoreTopics: hasMore,
        nextTopicsCursor: hasMore ? '1' : null
      });
    }
  );

  it('uses one raw-row lookahead for linux.do user replies without skipping after parse drops', async () => {
    const reply = (id: number) => ({
      post_id: id,
      topic_id: 100 + id,
      post_number: id,
      title: `reply topic ${id}`,
      slug: `reply-topic-${id}`,
      created_at: '2026-05-20T00:00:00.000Z'
    });
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') {
        return jsonResponse({
          user_summary: {
            reply_count: 31,
            user: { id: 7, username: 'alice', name: 'Alice' }
          }
        });
      }
      expect(url.pathname).toBe('/user_actions.json');
      expect(url.searchParams.get('limit')).toBe('31');
      return jsonResponse({
        user_actions:
          url.searchParams.get('offset') === '0'
            ? [{}, ...Array.from({ length: 30 }, (_, index) => reply(index + 1))]
            : [reply(30)]
      });
    });

    const firstPage = await readLinuxDoUser('alice', 'alice', {
      cursorType: 'replies',
      fetcher
    });
    const lastPage = await readLinuxDoUser('alice', 'alice', {
      cursor: '30',
      cursorType: 'replies',
      fetcher
    });

    expect(firstPage).toMatchObject({
      replies: expect.arrayContaining([expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '29' })]),
      hasMoreReplies: true,
      nextRepliesCursor: '30'
    });
    expect(firstPage.replies).toHaveLength(29);
    expect(sourceDiagnosticSummary(firstPage)).toMatchObject({
      candidateCount: 31,
      validCount: 30,
      droppedCount: 1
    });
    expect(lastPage).toMatchObject({
      replies: [expect.objectContaining({ id: '30' })],
      hasMoreReplies: false,
      nextRepliesCursor: null
    });
    expect(
      fetcher.mock.calls
        .map((call) => new URL(String(call[0])))
        .filter((url) => url.pathname === '/user_actions.json')
        .map((url) => url.searchParams.get('offset'))
    ).toEqual(['0', '30']);
  });

  it('continues linux.do reply pagination when only the lookahead row parses', async () => {
    const validReply = {
      post_id: 31,
      topic_id: 131,
      post_number: 31,
      title: 'reply topic 31',
      slug: 'reply-topic-31',
      created_at: '2026-05-20T00:00:00.000Z'
    };
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') {
        return jsonResponse({ user_summary: { user: { id: 7, username: 'alice', name: 'Alice' } } });
      }
      expect(url.pathname).toBe('/user_actions.json');
      return jsonResponse({
        user_actions:
          url.searchParams.get('offset') === '0'
            ? [...Array.from({ length: 30 }, () => ({})), validReply]
            : [validReply]
      });
    });

    const firstPage = await readLinuxDoUser('alice', 'alice', {
      cursorType: 'replies',
      fetcher
    });
    const secondPage = await readLinuxDoUser('alice', 'alice', {
      cursor: '30',
      cursorType: 'replies',
      fetcher
    });

    expect(firstPage).toMatchObject({ replies: [], hasMoreReplies: true, nextRepliesCursor: '30' });
    expect(secondPage).toMatchObject({
      replies: [expect.objectContaining({ id: '31' })],
      hasMoreReplies: false,
      nextRepliesCursor: null
    });
  });

  it('starts initial linux.do topic and reply lanes together after resolving the summary identity', async () => {
    const started = new Set<string>();
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') {
        return jsonResponse({ user_summary: { user: { id: 7, username: 'alice', name: 'Alice' } } });
      }
      const lane = url.pathname === '/user_actions.json' ? 'replies' : 'topics';
      started.add(lane);
      await Promise.resolve();
      if (started.size !== 2) throw new Error('profile lanes started sequentially');
      if (lane === 'replies') {
        return jsonResponse({
          user_actions: [
            {
              post_id: 31,
              topic_id: 131,
              post_number: 31,
              title: 'reply topic 31',
              slug: 'reply-topic-31',
              created_at: '2026-05-20T00:00:00.000Z'
            }
          ]
        });
      }
      return jsonResponse({
        topic_list: {
          topics: [
            {
              id: 1,
              title: 'topic 1',
              slug: 'topic-1',
              created_at: '2026-05-20T00:00:00.000Z',
              posts_count: 1
            }
          ]
        }
      });
    });

    const profile = await readLinuxDoUser('alice', 'alice', { fetcher });

    expect(started).toEqual(new Set(['topics', 'replies']));
    expect(profile).toMatchObject({
      topics: [expect.objectContaining({ id: '1' })],
      replies: [expect.objectContaining({ id: '31' })]
    });
    expect(sourceDiagnosticSummary(profile)).toMatchObject({ partialErrorCount: 0 });
  });

  it('keeps profile success separate from an unavailable linux.do topic page', async () => {
    const fetcher = routeFetcher([
      [
        '/u/alice/summary.json',
        jsonResponse({
          user_summary: { topic_count: 1, user: { id: 7, username: 'alice', name: 'Alice' } },
          topics: [
            {
              id: 42,
              title: 'summary topic',
              slug: 'summary-topic',
              created_at: '2026-05-20T00:00:00.000Z',
              posts_count: 1
            }
          ]
        })
      ],
      [
        '/topics/created-by/alice.json',
        () => {
          throw new Error('topics unavailable');
        }
      ],
      ['/user_actions.json', jsonResponse({ user_actions: [] })]
    ]);

    const initial = await getLinuxDoUserDetails('alice', 'alice', { fetcher });
    expect(initial).toMatchObject({ username: 'alice', topicCount: 1 });
    expect(initial).not.toHaveProperty('topics');
    await expect(getLinuxDoUserTopics(initial, { fetcher })).rejects.toThrow('topics unavailable');
  });

  it('terminates full linux.do user pages when no source rows can be parsed', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') {
        return jsonResponse({ user_summary: { user: { id: 7, username: 'alice', name: 'Alice' } } });
      }
      if (url.pathname === '/topics/created-by/alice.json') {
        return jsonResponse({ topic_list: { topics: Array.from({ length: 30 }, () => ({})) } });
      }
      return jsonResponse({ user_actions: Array.from({ length: 31 }, () => ({})) });
    });

    const topics = await readLinuxDoUser('alice', 'alice', { cursorType: 'topics', fetcher });
    const replies = await readLinuxDoUser('alice', 'alice', { cursorType: 'replies', fetcher });

    expect(topics).toMatchObject({ topics: [], hasMoreTopics: false, nextTopicsCursor: null });
    expect(replies).toMatchObject({ replies: [], hasMoreReplies: false, nextRepliesCursor: null });
  });

  it('continues user actions past a malformed lookahead without skipping later valid rows', async () => {
    const raw = Array.from({ length: 33 }, (_, i) =>
      i === 30 ? {} : { topic_id: i + 1, title: `Topic ${i + 1}`, post_number: 2, post_id: i + 1 }
    );
    const fetcher = async (input: string) => {
      const offset = Number(new URL(input).searchParams.get('offset') || 0);
      return Response.json({ user_actions: raw.slice(offset, offset + 31) });
    };
    const profile = { source: 'linuxdo' as const, id: 'alice', username: 'alice', url: 'https://linux.do/u/alice' };
    const first = await getLinuxDoUserReplies(profile, { fetcher });
    expect(first.replies).toHaveLength(30);
    expect(first.nextRepliesCursor).toBe('30');
    const next = await getLinuxDoUserReplies(profile, { fetcher, cursor: first.nextRepliesCursor! });
    expect(next.replies?.map((row) => row.topicId)).toEqual(['32', '33']);
    expect(next.nextRepliesCursor).toBeNull();
  });

  it('reads the first real reply when an automatic reading anchor returns only the opening', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/t/900/7.json')
        return jsonResponse({ post_stream: { stream: [10, 20, 30], posts: [{ id: 10, post_number: 1 }] } });
      expect(url.pathname).toBe('/t/900/posts.json');
      expect(url.searchParams.getAll('post_ids[]')).toEqual(['20']);
      return jsonResponse({
        post_stream: {
          posts: [
            { id: 20, post_number: 2, username: 'u', cooked: '<p>Second</p>', created_at: '2026-08-05T00:00:00.000Z' }
          ]
        }
      });
    });
    const window = await getReplies({
      source: 'linuxdo',
      id: '900',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 7, readingResume: true } },
      limit: 1,
      fetcher
    });
    expect(window).toMatchObject({ items: [{ floor: 2 }], currentOffset: 0, nextOffset: 1, hasMore: true });
  });

  it('opens a linux.do reply near-post as one anchored window', async () => {
    const stream = Array.from({ length: 120 }, (_, index) => 1000 + index);
    const posts = Array.from({ length: 20 }, (_, index) => {
      const floor = 81 + index;
      return {
        id: stream[floor - 1],
        post_number: floor,
        username: floor === 90 ? 'target' : `user-${floor}`,
        cooked: `<p>reply ${floor}</p>`,
        created_at: '2026-08-05T00:00:00.000Z',
        can_edit: floor === 90,
        ...(floor === 90 ? { raw: 'editable reply 90' } : {})
      };
    });
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/t/900/90.json');
      expect(new URL(input).searchParams.get('include_raw')).toBe('true');
      return jsonResponse({ chunk_size: 20, post_stream: { posts, stream } });
    });

    const replies = await getReplies({
      source: 'linuxdo',
      id: '900',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 90 } },
      limit: 30,
      discourseAuth: testLinuxDoAccess(),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(replies).toMatchObject({
      currentPage: 3,
      currentOffset: 79,
      previousPage: 2,
      previousOffset: 49,
      hasMore: true,
      nextPage: 4,
      nextOffset: 99,
      totalCount: 119
    });
    expect(replies.items).toContainEqual(
      expect.objectContaining({ floor: 90, author: 'target', canEdit: true, contentMarkdown: 'editable reply 90' })
    );
  });

  it('reads only the linux.do stream tail IDs and then the adjacent older IDs', async () => {
    const stream = Array.from({ length: 46 }, (_, index) => 1000 + index);
    const requestedPostIds: string[][] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/t/901.json') {
        return jsonResponse({ post_stream: { stream, posts: [] } });
      }
      if (url.pathname === '/t/901/posts.json') {
        const ids = url.searchParams.getAll('post_ids[]');
        requestedPostIds.push(ids);
        return jsonResponse({
          post_stream: {
            posts: ids.map((id) => ({
              id: Number(id),
              post_number: Number(id) - 999,
              username: `user-${id}`,
              cooked: `<p>${id}</p>`,
              created_at: '2026-08-05T00:00:00.000Z'
            }))
          }
        });
      }
      throw new Error(`unexpected ${input}`);
    });

    const tail = await getReplies({
      source: 'linuxdo',
      id: '901',
      order: 'newest',
      position: { kind: 'start' },
      limit: 10,
      discourseAuth: testLinuxDoAccess(),
      fetcher
    });
    const older = await getReplies({
      source: 'linuxdo',
      id: '901',
      order: 'newest',
      position: { kind: 'cursor', page: tail.nextPage!, offset: tail.nextOffset ?? null },
      limit: 10,
      discourseAuth: testLinuxDoAccess(),
      fetcher
    });

    expect(requestedPostIds).toEqual([
      ['1041', '1042', '1043', '1044', '1045'],
      ['1031', '1032', '1033', '1034', '1035', '1036', '1037', '1038', '1039', '1040']
    ]);
    expect(tail.items.map((reply) => reply.floor)).toEqual([46, 45, 44, 43, 42]);
    expect(tail).toMatchObject({ currentPage: 5, previousPage: null, nextPage: 4, nextOffset: 30 });
    expect(older.items.map((reply) => reply.floor)).toEqual([41, 40, 39, 38, 37, 36, 35, 34, 33, 32]);
  });

  it('resolves later linux.do reply pages from the current server stream', async () => {
    let topicJsonCalls = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('/posts.json')) {
        if (!input.includes('40') || !input.includes('50')) {
          throw new Error(`stale reply stream request: ${input}`);
        }
        return jsonResponse({
          post_stream: {
            posts: [
              {
                id: 40,
                post_number: 4,
                username: 'reply 4',
                cooked: '<p>4</p>',
                created_at: '2026-05-20T00:04:00.000Z'
              },
              {
                id: 50,
                post_number: 5,
                username: 'reply 5',
                cooked: '<p>5</p>',
                created_at: '2026-05-20T00:05:00.000Z'
              }
            ]
          }
        });
      }
      topicJsonCalls += 1;
      return jsonResponse({
        id: 900,
        title: 'linux.do topic',
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: 5,
        post_stream: {
          stream: topicJsonCalls === 1 ? [1, 2, 3, 4, 5] : [1, 2, 3, 40, 50],
          posts: [
            { id: 1, post_number: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-20T00:00:00.000Z' },
            { id: 2, post_number: 2, username: 'reply 2', cooked: '<p>2</p>', created_at: '2026-05-20T00:02:00.000Z' },
            { id: 3, post_number: 3, username: 'reply 3', cooked: '<p>3</p>', created_at: '2026-05-20T00:03:00.000Z' }
          ]
        }
      });
    });

    const topic = await getTopic({ source: 'linuxdo', id: '900', fetcher });
    const replies = await getReplies({
      source: 'linuxdo',
      id: '900',
      order: 'oldest',
      position: {
        kind: 'cursor',
        page: topic.replyNextPage ?? 2,
        offset: topic.replyNextOffset ?? null
      },
      limit: 2,
      fetcher
    });

    expect(replies.items.map((item) => item.floor)).toEqual([4, 5]);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).includes('/t/900.json'))).toHaveLength(2);
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/t/900/posts.json');
  });

  it('keeps a linux.do topic-body quote preview and loads its cross-topic complete post separately', async () => {
    const fetcher = routeFetcher([
      [
        '/t/920/1.json',
        jsonResponse({
          id: 920,
          title: 'Referenced topic',
          created_at: '2026-05-20T00:00:00.000Z',
          posts_count: 1,
          post_stream: {
            stream: [11],
            posts: [
              {
                id: 11,
                post_number: 1,
                username: 'alice',
                cooked: '<p>Complete cross-topic first paragraph.</p><p>Complete cross-topic second paragraph.</p>',
                created_at: '2026-05-20T00:00:00.000Z'
              }
            ]
          }
        })
      ],
      [
        /.*/,
        jsonResponse({
          id: 910,
          title: 'Topic with external quote',
          created_at: '2026-05-20T00:00:00.000Z',
          posts_count: 1,
          post_stream: {
            stream: [1],
            posts: [
              {
                id: 1,
                post_number: 1,
                username: 'bob',
                cooked:
                  '<aside data-post="1" class="quote" data-topic="920" data-username="alice"><blockquote><p>Short cross-topic preview.</p></blockquote></aside><p>Topic body</p>',
                created_at: '2026-05-20T00:00:00.000Z'
              }
            ]
          }
        })
      ]
    ]);

    const topic = await getTopic({ source: 'linuxdo', id: '910', fetcher });
    const completePost = await getReply({ source: 'linuxdo', id: '920', floor: 1, fetcher });

    expect(topic.contentHtml).toContain('data-topic="920"');
    expect(topic.contentHtml).toContain('Short cross-topic preview.');
    expect(topic.contentHtml).not.toContain('Complete cross-topic second paragraph.');
    expect(completePost.contentHtml).toBe(
      '<p>Complete cross-topic first paragraph.</p><p>Complete cross-topic second paragraph.</p>'
    );
  });

  it('keeps a linux.do reply quote preview and loads the same-topic complete post separately', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 910,
        title: 'linux.do quoted author',
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: 2,
        post_stream: {
          stream: [1, 2],
          posts: [
            {
              id: 1,
              post_number: 1,
              username: 'alice',
              cooked: '<p>Complete post first paragraph.</p><p>Complete post second paragraph.</p>',
              created_at: '2026-05-20T00:00:00.000Z'
            },
            {
              id: 2,
              post_number: 2,
              username: 'bob',
              cooked:
                '<aside data-post="1" class="quote" data-topic="910" data-username="alice"><blockquote><p>Short preview.</p></blockquote></aside><p>Reply</p>',
              created_at: '2026-05-20T00:02:00.000Z'
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '910', fetcher });
    const completePost = await getReply({ source: 'linuxdo', id: '910', floor: 1, fetcher });

    expect(topic.replies[0]).toMatchObject({
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: '910', postNumber: 1 },
          author: { label: 'alice', username: 'alice' },
          preview: 'Short preview.'
        }
      ],
      preparedContent: {
        contentPlan: {
          rows: [{ type: 'quote' }, { type: 'richText', html: '<div class="forum-reply-content"><p>Reply</p></div>' }]
        }
      }
    });
    expect(completePost.contentHtml).toBe(
      '<p>Complete post first paragraph.</p><p>Complete post second paragraph.</p>'
    );
  });

  it('keeps a linux.do reply quote target topic instead of treating it as a local floor', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 2685882,
        title: 'Topic with cross-topic reply quote',
        created_at: '2026-07-31T00:00:00.000Z',
        posts_count: 3,
        post_stream: {
          stream: [3, 1, 2],
          posts: [
            { id: 3, post_number: 1, username: 'op', cooked: '<p>Opening post.</p>' },
            {
              id: 1,
              post_number: 7,
              username: 'local',
              cooked: '<p>Wrong local floor.</p>',
              created_at: '2026-07-31T00:00:00.000Z'
            },
            {
              id: 2,
              post_number: 8,
              username: 'bob',
              cooked:
                '<aside data-post="7" class="quote" data-topic="2679944" data-username="alice"><div class="title"><div class="quote-title__text-content"><a href="https://linux.do/t/topic/2679944/7">Referenced topic</a></div></div><blockquote><p>Cross-topic preview.</p></blockquote></aside><p>Reply body.</p>',
              created_at: '2026-07-31T00:02:00.000Z'
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '2685882', fetcher });

    expect(topic.replies.find((reply) => reply.floor === 8)).toMatchObject({
      floor: 8,
      preparedContent: {
        contentPlan: {
          rows: [
            { type: 'quote' },
            { type: 'richText', html: '<div class="forum-reply-content"><p>Reply body.</p></div>' }
          ]
        }
      },
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: '2679944', postNumber: 7 },
          author: { label: 'alice', username: 'alice' },
          preview: 'Cross-topic preview.',
          topicTitle: 'Referenced topic',
          topicUrl: 'https://linux.do/t/topic/2679944/7'
        }
      ]
    });
  });

  it('keeps linux.do opening and reply quote metadata consistent before media rendering', async () => {
    const quoteHtml =
      '<aside data-post="1" class="quote" data-topic="911"><div class="title"><img alt="" width="24" height="24" src="https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png" class="avatar"><div class="quote-title__text-content"><a href="https://linux.do/t/topic/911/1">Quoted topic</a></div></div><blockquote><p>Original text</p></blockquote></aside>';
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 911,
        title: 'linux.do quoted author avatar',
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: 2,
        post_stream: {
          stream: [1, 2],
          posts: [
            {
              id: 1,
              post_number: 1,
              username: 'alice',
              cooked: `${quoteHtml}<p>body</p>`,
              created_at: '2026-05-20T00:00:00.000Z'
            },
            {
              id: 2,
              post_number: 2,
              username: 'bob',
              cooked: `${quoteHtml}<p>Reply</p>`,
              created_at: '2026-05-20T00:02:00.000Z'
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '911', fetcher });

    expect(topic.replies[0].quotedPosts).toEqual([
      {
        reference: { source: 'linuxdo', topicId: '911', postNumber: 1 },
        author: {
          label: 'alice',
          avatar: 'https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png'
        },
        preview: 'Original text',
        topicTitle: 'Quoted topic',
        topicUrl: 'https://linux.do/t/topic/911/1'
      }
    ]);
    const openingQuote = requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
      role: 'opening',
      source: 'linuxdo',
      topicId: topic.id
    }).rows.find((row) => row.type === 'quote');
    expect(openingQuote?.type === 'quote' ? openingQuote.quote : undefined).toEqual(topic.replies[0].quotedPosts?.[0]);
  });

  it('refreshes linux.do reply stream when reloading the first reply page', async () => {
    let topicJsonCalls = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (String(input).includes('/posts.json')) {
        const url = new URL(String(input));
        const postIds = url.searchParams.getAll('post_ids[]');
        return jsonResponse({
          post_stream: {
            posts: postIds.map((id) => ({
              id: Number(id),
              post_number: Number(id),
              username: `reply ${id}`,
              cooked: `<p>${id}</p>`,
              created_at: `2026-05-20T00:0${id}:00.000Z`
            }))
          }
        });
      }
      topicJsonCalls += 1;
      return jsonResponse({
        id: 9901,
        title: 'linux.do refresh replies',
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: topicJsonCalls === 1 ? 2 : 3,
        post_stream: {
          stream: topicJsonCalls === 1 ? [1, 2] : [1, 2, 3],
          posts: [
            { id: 1, post_number: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-20T00:00:00.000Z' },
            { id: 2, post_number: 2, username: 'reply 2', cooked: '<p>2</p>', created_at: '2026-05-20T00:02:00.000Z' }
          ]
        }
      });
    });

    await getTopic({ source: 'linuxdo', id: '9901', fetcher });
    const replies = await getReplies({
      source: 'linuxdo',
      id: '9901',
      order: 'oldest',
      position: { kind: 'start' },
      limit: 30,
      fetcher
    });

    expect(replies.items.map((item) => item.floor)).toEqual([2, 3]);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).includes('/t/9901.json'))).toHaveLength(2);
  });

  it('maps linux.do logged-in post state onto topic and reply actions', async () => {
    const fetcher = routeFetcher([
      [
        '/posts/1002.json',
        jsonResponse({
          id: 1002,
          post_number: 2,
          username: 'bob',
          cooked: '<p>reply</p>',
          raw: 'reply raw',
          created_at: '2026-05-20T00:01:00.000Z',
          can_edit: true,
          can_delete: true
        })
      ],
      [
        /.*/,
        jsonResponse({
          id: 900,
          title: 'linux.do logged in topic',
          slug: 'linux-do-logged-in-topic',
          created_at: '2026-05-20T00:00:00.000Z',
          posts_count: 2,
          views: 10,
          bookmarked: true,
          bookmark_id: 700,
          post_stream: {
            stream: [1001, 1002],
            posts: [
              {
                id: 1001,
                post_number: 1,
                username: 'alice',
                cooked: '<p>topic</p>',
                created_at: '2026-05-20T00:00:00.000Z',
                like_count: 3,
                actions_summary: [{ id: 2, acted: true, can_act: false }]
              },
              {
                id: 1002,
                post_number: 2,
                username: 'bob',
                cooked: '<p>reply</p>',
                created_at: '2026-05-20T00:01:00.000Z',
                can_edit: true,
                like_count: 1,
                can_delete: true,
                actions_summary: [{ id: 2, acted: false, can_act: true }]
              }
            ]
          }
        })
      ]
    ]);

    const topic = await getTopic({ source: 'linuxdo', id: '900', fetcher });

    expect(topic).toMatchObject({
      commentId: 1001,
      liked: true,
      likeCount: 3,
      canLike: false,
      bookmarked: true,
      bookmarkId: 700
    });
    expect(topic.replies[0]).toMatchObject({
      commentId: 1002,
      liked: false,
      likeCount: 1,
      canLike: true,
      canDelete: true,
      canEdit: true
    });
    expect(topic.replies[0]?.contentMarkdown).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('marks own linux.do posts unlikable while keeping other posts likable', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 902,
        title: 'linux.do own post like permissions',
        slug: 'linux-do-own-post-like-permissions',
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: 3,
        views: 10,
        post_stream: {
          stream: [2101, 2102, 2103],
          posts: [
            {
              id: 2101,
              post_number: 1,
              username: 'everythink',
              cooked: '<p>topic</p>',
              created_at: '2026-05-20T00:00:00.000Z',
              yours: true,
              actions_summary: [{ id: 2, acted: false, can_act: true }]
            },
            {
              id: 2102,
              post_number: 2,
              username: 'everythink',
              cooked: '<p>own reply</p>',
              created_at: '2026-05-20T00:01:00.000Z',
              yours: true,
              actions_summary: [{ id: 2, acted: false, can_act: true }]
            },
            {
              id: 2103,
              post_number: 3,
              username: 'alice',
              cooked: '<p>other reply</p>',
              created_at: '2026-05-20T00:02:00.000Z',
              actions_summary: [{ id: 2, acted: false, can_act: true }]
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '902', fetcher });

    expect(topic).toMatchObject({ commentId: 2101, canLike: false });
    expect(topic.replies[0]).toMatchObject({ commentId: 2102, canLike: false });
    expect(topic.replies[1]).toMatchObject({ commentId: 2103, canLike: true });
  });

  it('omits linux.do replies that the original site marks as deleted', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 901,
        title: 'linux.do deleted reply topic',
        slug: 'linux-do-deleted-reply-topic',
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: 3,
        views: 10,
        post_stream: {
          stream: [2001, 2002, 2003],
          posts: [
            {
              id: 2001,
              post_number: 1,
              username: 'alice',
              cooked: '<p>topic</p>',
              created_at: '2026-05-20T00:00:00.000Z'
            },
            {
              id: 2002,
              post_number: 2,
              username: 'bob',
              cooked: '<p>visible reply</p>',
              created_at: '2026-05-20T00:01:00.000Z'
            },
            {
              id: 2003,
              post_number: 3,
              username: 'everythink',
              cooked: '<p>(帖子已被作者删除)</p>',
              created_at: '2026-05-20T00:02:00.000Z',
              deleted_at: '2026-05-20T00:03:00.000Z',
              user_deleted: true
            }
          ]
        }
      })
    );

    const topic = await getTopic({ source: 'linuxdo', id: '901', fetcher });

    expect(topic.replies).toHaveLength(1);
    expect(topic.replies[0]).toMatchObject({
      commentId: 2002,
      contentHtml: expect.stringContaining('visible reply')
    });
  });

  it('refuses anonymous linux.do adapter search and never falls back after expiry', async () => {
    const anonymousFetcher = vi.fn();

    await expect(searchTopics({ source: 'linuxdo', query: 'codex', fetcher: anonymousFetcher })).rejects.toMatchObject({
      kind: 'login-required',
      source: 'linuxdo'
    });
    expect(anonymousFetcher).not.toHaveBeenCalled();

    const expiredFetcher = routeFetcher([
      ['linux.do/session/csrf.json', jsonResponse({ csrf: 'csrf-token' })],
      ['linux.do/search?', new Response('', { status: 401 })]
    ]);
    await expect(
      searchTopics({
        source: 'linuxdo',
        query: 'codex',
        fetcher: expiredFetcher,
        discourseAuth: testLinuxDoAccess()
      })
    ).rejects.toThrow();
    expect(expiredFetcher.mock.calls.every(([input]) => new URL(String(input)).hostname === 'linux.do')).toBe(true);
  });
  it('keeps empty linux.do search responses empty instead of falling back to latest topics', async () => {
    const fetcher = routeFetcher([
      ['linux.do/session/csrf.json', jsonResponse({ csrf: 'csrf-token' })],
      ['linux.do/search?', jsonResponse({ topics: [], posts: [] })],
      [
        /.*/,
        (input) => {
          throw new Error(`unexpected ${input}`);
        }
      ]
    ]);

    const search = await searchTopics({
      source: 'linuxdo',
      query: 'fallback keyword',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items).toEqual([]);
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');
    expect(calls).toContain('https://linux.do/search');
    expect(calls).not.toContain('https://linux.do/latest.json');
  });

  it('maps Discourse first-post authors and paginates results', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      const url = new URL(input);
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('q')).toBe('keyword');
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.has('type_filter')).toBe(false);
      return jsonResponse({
        grouped_search_result: { more_full_page_results: false },
        topics: [501, 502, 503].map((id) => ({
          id,
          title: `linux result ${id} keyword`,
          slug: `linux-result-${id}`,
          created_at: '2026-05-21T00:00:00.000Z',
          bumped_at: '2026-05-21T00:00:00.000Z',
          posts_count: 1
        })),
        posts: [501, 502, 503].map((id) => ({
          id: id + 1000,
          topic_id: id,
          post_number: 1,
          username: `author-${id}`,
          avatar_template: `/user_avatar/linux.do/author-${id}/{size}/1.png`,
          blurb: `matching post ${id}`
        })),
        users: []
      });
    });

    const first = await searchTopics({
      source: 'linuxdo',
      query: 'keyword',
      limit: 1,
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });
    const second = await searchTopics({
      source: 'linuxdo',
      query: 'keyword',
      page: first.nextPage ?? 2,
      limit: 1,
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(first.items).toEqual([
      expect.objectContaining({
        id: '501',
        author: 'author-501',
        authorAvatar: 'https://linux.do/user_avatar/linux.do/author-501/96/1.png'
      })
    ]);
    expect(first.hasMore).toBe(true);
    expect(first.nextPage).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual(['502']);
    const searchCalls = fetcher.mock.calls
      .map((call) => new URL(String(call[0])))
      .filter((url) => url.pathname === '/search');
    expect(searchCalls.map((url) => url.searchParams.get('page'))).toEqual(['1', '1']);
  });

  it('keeps the matched reply author separate from the topic author in linux.do search', async () => {
    const match = { username: 'reply-author', avatar_template: '/user_avatar/linux.do/reply-author/{size}/1.png' };
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          topics: [
            {
              id: 510,
              title: 'AI discussion',
              slug: 'ai-discussion',
              created_at: '2026-11-25T00:00:00.000Z',
              posts_count: 50
            },
            {
              id: 511,
              title: 'AI topic with a known author',
              slug: 'ai-topic',
              created_at: '2026-11-25T00:00:00.000Z',
              posts_count: 2,
              posters: [{ user_id: 7, description: 'Original Poster' }]
            }
          ],
          posts: [
            { ...match, topic_id: 510, post_number: 50, blurb: 'matching reply' },
            { ...match, topic_id: 511, post_number: 2, name: '回帖佬' }
          ],
          users: [{ id: 7, username: 'op', name: '楼主' }]
        })
      ]
    ]);

    const result = await searchTopics({ source: 'linuxdo', query: 'AI', fetcher, discourseAuth: testLinuxDoAccess() });

    expect(result.items).toEqual([
      expect.objectContaining({
        id: '510',
        excerpt: 'matching reply',
        author: '',
        authorAvatar: undefined,
        matchedReplyAuthor: {
          author: 'reply-author',
          authorAvatar: 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png'
        }
      }),
      expect.objectContaining({
        id: '511',
        author: '楼主',
        authorId: 'op',
        matchedReplyAuthor: {
          author: '回帖佬',
          authorAvatar: 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png'
        }
      })
    ]);
  });

  it('does not treat Cloudflare marker text inside Discourse JSON as a challenge', async () => {
    const fetcher = routeFetcher([
      ['linux.do/session/csrf.json', jsonResponse({ csrf: 'csrf-token' })],
      [
        'linux.do/search?',
        jsonResponse({
          grouped_search_result: { more_full_page_results: false },
          topics: [
            {
              id: 506,
              title: 'cf-turnstile integration notes',
              slug: 'cf-turnstile-integration-notes',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:00:00.000Z',
              posts_count: 1
            }
          ],
          posts: [
            {
              id: 1506,
              topic_id: 506,
              post_number: 1,
              username: 'author-506',
              blurb: 'ordinary discussion about challenge-platform behavior'
            }
          ],
          users: []
        })
      ]
    ]);

    const result = await searchTopics({
      source: 'linuxdo',
      query: 'cf-turnstile',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(result.items).toEqual([
      expect.objectContaining({
        id: '506',
        title: 'cf-turnstile integration notes'
      })
    ]);
  });

  it('keeps linux.do reply matches without claiming the reply author is the OP', async () => {
    const fetcher = routeFetcher([
      ['linux.do/session/csrf.json', jsonResponse({ csrf: 'csrf-token' })],
      [
        'linux.do/search?',
        jsonResponse({
          grouped_search_result: { more_full_page_results: false },
          topics: [
            {
              id: 504,
              title: 'reply-only match',
              slug: 'reply-only-match',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:01:00.000Z',
              posts_count: 2,
              posters: [],
              last_poster_username: 'last-replier'
            },
            {
              id: 505,
              title: 'reply match with topic creator',
              slug: 'reply-match-with-topic-creator',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:01:00.000Z',
              posts_count: 2,
              posters: [],
              last_poster_username: 'another-last-replier',
              details: {
                created_by: {
                  username: 'topic-owner',
                  avatar_template: '/user_avatar/linux.do/topic-owner/{size}/1.png'
                }
              }
            }
          ],
          posts: [
            {
              topic_id: 504,
              post_number: 2,
              username: 'reply-author',
              avatar_template: '/user_avatar/linux.do/reply-author/{size}/1.png',
              blurb: 'matching reply'
            },
            {
              topic_id: 505,
              post_number: 2,
              username: 'another-reply-author',
              avatar_template: '/user_avatar/linux.do/another-reply-author/{size}/1.png',
              blurb: 'another matching reply'
            }
          ],
          users: []
        })
      ]
    ]);

    const search = await searchTopics({
      source: 'linuxdo',
      query: 'reply-only',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items).toEqual([
      expect.objectContaining({
        id: '504',
        author: '',
        excerpt: 'matching reply'
      }),
      expect.objectContaining({
        id: '505',
        author: 'topic-owner',
        excerpt: 'another matching reply'
      })
    ]);
    expect(sourceDiagnosticSummary(search)).toMatchObject({
      candidateCount: 2,
      validCount: 2,
      droppedCount: 0,
      isParseEmpty: false
    });
  });

  it('keeps official linux.do search results even when they do not contain the full query text', async () => {
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          grouped_search_result: { more_full_page_results: false },
          topics: [
            {
              id: 901,
              title: '国产安卓手机免root跳过原生esim认证申请giffgaff卡',
              slug: 'android-esim-giffgaff',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:00:00.000Z',
              posts_count: 1
            },
            {
              id: 902,
              title: '怎么把别的手机收的短信转发到我的手机上？',
              slug: 'sms-forward',
              created_at: '2026-05-20T00:00:00.000Z',
              bumped_at: '2026-05-20T00:00:00.000Z',
              posts_count: 1
            }
          ],
          posts: [{ topic_id: 902, blurb: '官方搜索认为这个话题相关。' }],
          users: []
        })
      ],
      [
        /.*/,
        (input) => {
          throw new Error(`unexpected ${input}`);
        }
      ]
    ]);

    const search = await searchTopics({
      source: 'linuxdo',
      query: '安卓手机免',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items.map((item) => item.id)).toEqual(['901', '902']);
  });

  it('builds authenticated linux.do search headers before transport adds user presence', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/session/csrf.json') {
        return jsonResponse({ csrf: 'csrf-token' });
      }
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('q')).toBe('keyword');
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.has('type_filter')).toBe(false);
      return jsonResponse({
        topics: [
          {
            id: 605,
            title: 'linux latest keyword',
            slug: 'linux-latest-keyword',
            created_at: '2026-05-21T00:00:00.000Z',
            bumped_at: '2026-05-21T00:00:00.000Z',
            posts_count: 1
          }
        ],
        users: []
      });
    });

    const search = await searchTopics({
      source: 'linuxdo',
      query: 'keyword',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items.map((item) => item.id)).toEqual(['605']);
    const calls = fetcher.mock.calls.map((call) => String(call[0])).join('\n');
    expect(calls).toContain('https://linux.do/search');
    expect(calls).not.toContain('https://linux.do/discourse-ai/embeddings/semantic-search');
    const searchCall = fetcher.mock.calls.find((call) => new URL(String(call[0])).pathname === '/search');
    const init = searchCall?.[1];
    expect(new Headers(init?.headers).get('Discourse-Present')).toBeNull();
    expect(init).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/json, text/javascript, */*; q=0.01',
          Referer: 'https://linux.do/search?expanded=true&q=keyword',
          'X-CSRF-Token': 'csrf-token',
          'X-Requested-With': 'XMLHttpRequest'
        })
      })
    );
  });

  it('maps linux.do search result category ids through site categories', async () => {
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          topics: [
            {
              id: 701,
              title: 'linux category keyword',
              slug: 'linux-category-keyword',
              category_id: 4,
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:00:00.000Z',
              posts_count: 1
            }
          ],
          users: []
        })
      ],
      [
        'linux.do/site.json',
        jsonResponse({
          categories: [
            {
              id: 4,
              name: '开发调优',
              slug: 'dev'
            }
          ]
        })
      ],
      [
        /.*/,
        (input) => {
          throw new Error(`unexpected ${input}`);
        }
      ]
    ]);

    const search = await searchTopics({
      source: 'linuxdo',
      query: 'keyword',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items[0]).toMatchObject({
      id: '701',
      categoryId: '4',
      category: '开发调优'
    });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });

  it('keeps linux.do search results in the official relevance order', async () => {
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          topics: [
            {
              id: 801,
              title: 'linux older keyword',
              slug: 'linux-older-keyword',
              created_at: '2026-05-20T00:00:00.000Z',
              bumped_at: '2026-05-28T00:00:00.000Z',
              posts_count: 1
            },
            {
              id: 802,
              title: 'linux newer keyword',
              slug: 'linux-newer-keyword',
              created_at: '2026-05-22T00:00:00.000Z',
              bumped_at: '2026-05-22T00:00:00.000Z',
              posts_count: 1
            }
          ],
          users: []
        })
      ],
      [
        /.*/,
        (input) => {
          throw new Error(`unexpected ${input}`);
        }
      ]
    ]);

    const search = await searchTopics({
      source: 'linuxdo',
      query: 'keyword',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items.map((item) => item.id)).toEqual(['801', '802']);
  });

  it('sends gateway-supplied linux.do login access when searching', async () => {
    const fetcher = routeFetcher([
      ['/session/csrf.json', jsonResponse({ csrf: 'csrf-token' })],
      [
        '/search?',
        jsonResponse({
          topics: [
            {
              id: 601,
              title: 'linux logged in keyword',
              slug: 'linux-logged-in-keyword',
              created_at: '2026-05-21T00:00:00.000Z',
              bumped_at: '2026-05-21T00:00:00.000Z',
              posts_count: 1
            }
          ],
          users: []
        })
      ],
      [
        /.*/,
        () => {
          throw new Error(`unexpected ${input} ${JSON.stringify(init)}`);
        }
      ]
    ]);

    const search = await searchTopics({
      source: 'linuxdo',
      query: 'keyword',
      fetcher,
      discourseAuth: testLinuxDoAccess()
    });

    expect(search.items.map((item) => item.id)).toEqual(['601']);
    const [input, init] = fetcher.mock.calls.find((call) => new URL(String(call[0])).pathname === '/search') || [];
    const url = new URL(String(input));
    expect(url.pathname).toBe('/search');
    expect(url.searchParams.get('q')).toBe('keyword');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.has('type_filter')).toBe(false);
    expect(init).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          'Discourse-Logged-In': 'true',
          Referer: 'https://linux.do/search?expanded=true&q=keyword',
          'User-Agent': 'LinuxDo WebView UA',
          'X-CSRF-Token': 'csrf-token',
          'X-Requested-With': 'XMLHttpRequest'
        })
      })
    );
    expect(init?.headers).not.toHaveProperty('Cookie');
  });

  it('marks visible linux.do reads ahead of background account refresh', async () => {
    const visibleFetcher = vi.fn(async (input: string) =>
      new URL(input).pathname === '/site.json'
        ? jsonResponse({ categories: [] })
        : jsonResponse({ topic_list: { topics: [] } })
    );
    const accountFetcher = vi.fn(async () =>
      jsonResponse({
        current_user: { id: 42, username: 'alice', name: 'Alice' }
      })
    );

    await getFeed({ source: 'linuxdo', fetcher: visibleFetcher });
    await getCategories({ source: 'linuxdo', fetcher: visibleFetcher });
    await getLinuxDoCurrentUserIdentity({ fetcher: accountFetcher });

    const visibleIntents = (visibleFetcher.mock.calls as unknown as [string, RequestInit?][]).map(([, init]) =>
      browserFetchIntentFromInit(init)
    );
    const accountIntent = browserFetchIntentFromInit(
      (accountFetcher.mock.calls as unknown as [string, RequestInit?][])[0]?.[1]
    );

    expect(visibleIntents).toEqual([
      { owner: 'feed', priority: 'foreground' },
      { owner: 'feed', priority: 'foreground' }
    ]);
    expect(accountIntent).toEqual({ owner: 'account', priority: 'background' });
  });

  it('passes linux.do site filters through Discourse search syntax', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.includes('/session/csrf.json')
        ? jsonResponse({ csrf: 'csrf-token' })
        : jsonResponse({ topics: [], posts: [] })
    );

    await searchTopics({
      source: 'linuxdo',
      query: 'AI',
      discourseAuth: testLinuxDoAccess(),
      categories: [{ source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' }],
      filter: {
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        scope: 'title',
        category: '4',
        tags: ['人工智能'],
        username: 'alice',
        timeRange: 'all',
        order: 'latest'
      },
      fetcher
    });

    const url = new URL(
      (fetcher.mock.calls as unknown as [string][]).find((call) => new URL(call[0]).pathname === '/search')?.[0] || ''
    );
    expect(url.searchParams.get('q')).toBe('AI in:title category:4 tags:人工智能 @alice order:latest');
  });

  it('tags linux.do Cloudflare topic errors so the app can open verification', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('<html><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );

    const error = await getTopic({ source: 'linuxdo', id: '123', fetcher }).catch((caught) => caught);

    expect(isLinuxDoCloudflareError(error)).toBe(true);
    expect(error).toMatchObject({
      message: 'linux.do 需要完成 Cloudflare 验证',
      source: 'linuxdo',
      reason: 'cloudflare'
    });
  });

  it('reports non-JSON linux.do HTTP errors with the HTTP status', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('<html>upstream unavailable</html>', {
          status: 503,
          headers: { 'content-type': 'text/html' }
        })
    );

    await expect(getFeed({ source: 'linuxdo', fetcher })).rejects.toThrow('HTTP 503');
  });

  it('reports malformed linux.do JSON with a readable message', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
    );

    await expect(getFeed({ source: 'linuxdo', fetcher })).rejects.toThrow('linux.do 返回内容格式不正确');
  });

  it('loads selectable linux.do tags with category and current selections', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        results: [
          { id: '人工智能', name: '人工智能', count: 12 },
          { id: '快问快答', name: '快问快答', count: 3 }
        ]
      })
    );

    const tags = await searchLinuxDoTags({
      query: '人',
      categoryId: '4',
      limit: 20,
      fetcher,
      linuxDoAccess: testLinuxDoAccess()
    });

    expect(tags).toEqual([
      { name: '人工智能', topicCount: 12 },
      { name: '快问快答', topicCount: 3 }
    ]);
    const url = new URL(String((fetcher.mock.calls as unknown as [string][])[0]?.[0]));
    expect(url.pathname).toBe('/tags/filter/search');
    expect(url.searchParams.get('q')).toBe('人');
    expect(url.searchParams.get('categoryId')).toBe('4');
    expect(url.searchParams.has('selected_tags[]')).toBe(false);
    expect(url.searchParams.get('limit')).toBe('8');
    expect(url.searchParams.has('filterForInput')).toBe(false);
    expect((fetcher.mock.calls as unknown as [string, RequestInit][])[0]?.[1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          'Discourse-Logged-In': 'true',
          'User-Agent': 'LinuxDo WebView UA'
        })
      })
    );
    expect((fetcher.mock.calls as unknown as [string, RequestInit][])[0]?.[1]?.headers).not.toHaveProperty('Cookie');
  });

  it('loads selectable linux.do authors without groups', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        users: [
          { id: 7, username: 'alice', name: 'Alice', avatar_template: '/user_avatar/linux.do/alice/{size}/1.png' }
        ],
        groups: [{ id: 2, name: 'staff' }]
      })
    );

    const users = await searchLinuxDoUsers({
      term: 'ali',
      categoryId: '4',
      limit: 20,
      fetcher,
      linuxDoAccess: testLinuxDoAccess()
    });

    expect(users).toEqual([
      {
        id: '7',
        username: 'alice',
        displayName: 'Alice',
        avatar: 'https://linux.do/user_avatar/linux.do/alice/96/1.png'
      }
    ]);
    const url = new URL(String((fetcher.mock.calls as unknown as [string][])[0]?.[0]));
    expect(url.pathname).toBe('/u/search/users');
    expect(url.searchParams.get('term')).toBe('ali');
    expect(url.searchParams.get('include_groups')).toBe('false');
    expect(url.searchParams.get('category_id')).toBe('4');
    expect(url.searchParams.get('limit')).toBe('20');
  });

  it('loads linux.do semantic results with an AI marker', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        topics: [
          {
            id: 88,
            title: 'AI semantic result',
            slug: 'ai-semantic-result',
            created_at: '2026-07-17T00:00:00.000Z',
            bumped_at: '2026-07-17T00:00:00.000Z',
            posts_count: 2
          }
        ],
        posts: [
          {
            topic_id: 88,
            post_number: 2,
            username: 'reply-author',
            name: '语义搜索回帖者',
            avatar_template: '/user_avatar/linux.do/reply-author/{size}/1.png',
            blurb: '[!important]+ semantic match'
          }
        ],
        users: []
      })
    );

    const result = await searchLinuxDoSemantic('AI tags:人工智能', {
      fetcher,
      linuxDoAccess: testLinuxDoAccess()
    });

    expect(result.items).toEqual([
      expect.objectContaining({
        id: '88',
        excerpt: 'semantic match',
        isAiGenerated: true,
        author: '',
        matchedReplyAuthor: {
          author: '语义搜索回帖者',
          authorAvatar: 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png'
        }
      })
    ]);
    expect(result.hasMore).toBe(false);
    expect(result.nextPage).toBeNull();
    const url = new URL(String((fetcher.mock.calls as unknown as [string][])[0]?.[0]));
    expect(url.pathname).toBe('/discourse-ai/embeddings/semantic-search');
    expect(url.searchParams.get('q')).toBe('AI tags:人工智能');
  });

  it('keeps a zero-result linux.do semantic response distinct from an API failure', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ topics: [], posts: [], users: [] }));

    const result = await searchLinuxDoSemantic('nothing', {
      fetcher,
      linuxDoAccess: testLinuxDoAccess()
    });

    expect(result.items).toEqual([]);
    expect(result.errors).toEqual({});
    expect(result.hasMore).toBe(false);
  });

  it.each([403, 404, 429])('preserves HTTP %s from the linux.do semantic endpoint', async (status) => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ errors: [`HTTP ${status}`] }), {
          status,
          headers: { 'content-type': 'application/json' }
        })
    );

    await expect(
      searchLinuxDoSemantic('AI', {
        fetcher,
        linuxDoAccess: testLinuxDoAccess()
      })
    ).rejects.toMatchObject({ status });
  });

  it('preserves a network failure from the linux.do semantic endpoint', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('network down');
    });

    await expect(
      searchLinuxDoSemantic('AI', {
        fetcher,
        linuxDoAccess: testLinuxDoAccess()
      })
    ).rejects.toThrow('network down');
  });
});

// Compose only the lanes explicitly requested by this parser fixture.
async function readLinuxDoUser(
  id: string,
  username: string,
  { cursorType, ...options }: Parameters<typeof getLinuxDoUserDetails>[2] & { cursorType?: 'topics' | 'replies' } = {}
): Promise<
  import('@/domain/forum/models').UserDetails &
    Partial<import('@/domain/forum/models').UserTopicsPage> &
    import('@/domain/forum/models').UserRepliesPage
> {
  const profile = await getLinuxDoUserDetails(id, username, options);
  if (cursorType === 'topics') {
    const page = await getLinuxDoUserTopics(profile, options);
    return mergeSourceDiagnosticSummaries({ ...profile, ...page }, 'discourse-user', [profile, page]);
  }
  if (cursorType === 'replies') {
    const page = await getLinuxDoUserReplies(profile, options);
    return mergeSourceDiagnosticSummaries({ ...profile, ...page }, 'discourse-user', [profile, page]);
  }
  const [topics, replies] = await Promise.all([
    getLinuxDoUserTopics(profile, options),
    getLinuxDoUserReplies(profile, options)
  ]);
  return mergeSourceDiagnosticSummaries({ ...profile, ...topics, ...replies }, 'discourse-user', [
    profile,
    topics,
    replies
  ]);
}
