import { jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

import { nodeSeekNotificationAdapter } from './notifications';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';

function html(value: string) {
  return new Response(value, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
}

describe('NodeSeek notifications', () => {
  it('rejects explicit list and count errors and prefers valid nested counts over an empty field', async () => {
    const access = {
      userId: '7',
      identityKey: 'nodeseek:7',
      fetcher: async () =>
        Response.json({ success: false, message: '读取失败', atList: [], atMe: 0, reply: 0, messageCount: 0 })
    };
    await expect(nodeSeekNotificationAdapter.listPage({ ...access, categoryId: 'mentions' })).rejects.toThrow(
      '读取失败'
    );
    await expect(nodeSeekNotificationAdapter.readUnreadSnapshot(access)).rejects.toThrow('读取失败');
    const result = await nodeSeekNotificationAdapter.readUnreadSnapshot({
      ...access,
      fetcher: async () => Response.json({ atMe: '  ', reply: 0, message: 0, data: { atMe: 4 } })
    });
    expect(result.total).toBe(4);
  });
  it('keeps indentation on private-message Markdown readback', async () => {
    const item = {
      source: 'nodeseek' as const,
      id: 'message:8',
      kind: 'private-message' as const,
      actor: { id: '8', name: '乙' },
      title: '会话',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '8' }
    };
    const detail = await nodeSeekNotificationAdapter.loadDetail(item, {
      userId: '7',
      identityKey: 'nodeseek:7',
      fetcher: async () =>
        Response.json({
          msgArray: [
            { id: 1, sender_id: '8', content: '    code()  \n', markdown: true },
            { id: 2, sender_id: '8', content: '  普通文字  ', markdown: false }
          ]
        })
    });
    expect(detail.messages?.[0].contentHtml).toContain('<pre>');
    expect(detail.messages?.[1].contentText).toBe('普通文字');
  });
  it('opens an explicit floor-zero mention at the topic even when it has a comment id', async () => {
    const fetcher = async (input: string) =>
      new URL(input).pathname.endsWith('/at-me/list')
        ? jsonResponse({ atList: [{ id: 7, post_id: 101, comment_id: 88, floor_id: 0, commenter_name: '甲' }] })
        : jsonResponse({ notifications: [] });
    const page = await nodeSeekNotificationAdapter.listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7' });
    expect(page.items[0]?.target).toMatchObject({ type: 'topic', topicId: '101' });
  });
  it.each([
    ['mentions', 'error'],
    ['replies', 'message'],
    ['messages', 'error'],
    ['unread', 'message']
  ] as const)(
    'requests account confirmation when the own %s endpoint cannot find its user',
    async (categoryId, field) => {
      const fetcher = vi.fn(async () => new Response(JSON.stringify({ [field]: 'USER NOT FOUND' }), { status: 500 }));
      const access = { fetcher, identityKey: 'nodeseek:7', userId: '7' };
      await expect(
        categoryId === 'unread'
          ? nodeSeekNotificationAdapter.readUnreadSnapshot(access)
          : nodeSeekNotificationAdapter.listPage({ ...access, categoryId })
      ).rejects.toMatchObject({
        source: 'nodeseek',
        kind: 'login-required',
        reason: 'account-recheck-required',
        status: 500,
        message: 'NodeSeek 登录状态需要重新确认，请重新检测登录'
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [500, { error: 'Internal Server Error' }],
    [500, { error: 'USER NOT FOUND temporarily' }],
    [404, { error: 'USER NOT FOUND' }],
    [503, { error: 'USER NOT FOUND' }]
  ])('does not turn an HTTP %s notification failure with %j into account loss', async (status, payload) => {
    const error = await nodeSeekNotificationAdapter
      .readUnreadSnapshot({
        identityKey: 'nodeseek:7',
        userId: '7',
        fetcher: async () => new Response(JSON.stringify(payload), { status: Number(status) })
      })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('reason', 'account-recheck-required');
  });

  it('counts invalid message rows separately from a normal unread filter', async () => {
    const page = await nodeSeekNotificationAdapter.listPage({
      categoryId: 'messages',
      unreadOnly: true,
      identityKey: 'nodeseek:7',
      userId: '7',
      fetcher: async () => jsonResponse({ msgArray: [{ id: 1, sender_id: 9, receiver_id: 7, viewed: true }, {}] })
    });
    expect(page.items).toEqual([]);
    expect(page.quality).toBe('partial');
    expect(sourceDiagnosticSummary(page)).toMatchObject({
      candidateCount: 2,
      validCount: 1,
      droppedCount: 1,
      filteredCount: 1,
      isParseEmpty: false,
      hasDegradation: true
    });
    const invalid = await nodeSeekNotificationAdapter.listPage({
      categoryId: 'messages',
      identityKey: 'nodeseek:7',
      userId: '7',
      fetcher: async () => jsonResponse({ msgArray: [{}] })
    });
    expect(sourceDiagnosticSummary(invalid)).toMatchObject({ isParseEmpty: true, isExpectedEmpty: false });
    expect(invalid.quality).toBe('invalid');
  });

  it('does not turn missing unread counters into a trustworthy zero', async () => {
    await expect(
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        identityKey: 'nodeseek:7',
        userId: '7',
        fetcher: async () => jsonResponse({ success: true, atMe: 0 })
      })
    ).rejects.toThrow();
    await expect(
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        identityKey: 'nodeseek:7',
        userId: '7',
        fetcher: async () => jsonResponse({ atMe: 0, reply: 0, message: 0 })
      })
    ).resolves.toMatchObject({ total: 0 });
  });
  it('exposes the categories shown by the current NodeSeek site', async () => {
    await expect(
      nodeSeekNotificationAdapter.getCategories({ identityKey: 'nodeseek:7', userId: '7' })
    ).resolves.toEqual([
      { id: 'all', label: '全部' },
      { id: 'mentions', label: '@我' },
      { id: 'replies', label: '回复主题' },
      { id: 'messages', label: '私信' }
    ]);
  });

  it('accepts numeric zero as a success sentinel and surfaces the first notification error detail', async () => {
    const snapshot = (extra: Record<string, unknown>) =>
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        identityKey: 'nodeseek:7',
        userId: '7',
        fetcher: async () => jsonResponse({ atMe: 0, reply: 0, message: 0, ...extra })
      });
    await expect(snapshot({ success: true, error: 0 })).resolves.toMatchObject({ total: 0 });
    await expect(snapshot({ message: '0', errors: ['', 'Notification reading unavailable'] })).rejects.toThrow(
      'Notification reading unavailable'
    );
  });

  it('reads only the selected NodeSeek notification category', async () => {
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/api/notification/message/list');
      return jsonResponse({
        msgArray: [
          {
            id: 21,
            sender_id: 9,
            receiver_id: 7,
            sender_name: '对方',
            content: '私信',
            viewed: false
          }
        ]
      });
    });

    const page = await nodeSeekNotificationAdapter.listPage({
      categoryId: 'messages',
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(page.items).toEqual([expect.objectContaining({ id: 'message:21', kind: 'private-message' })]);
  });

  it('reports a Cloudflare challenge instead of parsing it as notification data', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('<html><title>Just a moment...</title></html>', {
          status: 403,
          headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
        })
    );

    await expect(
      nodeSeekNotificationAdapter.listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
    ).rejects.toMatchObject({ source: 'nodeseek', reason: 'cloudflare' });
  });

  it.each([429, 500, 503])('preserves HTTP %s when a notification response is not JSON', async (status) => {
    const fetcher = vi.fn(
      async () =>
        new Response('<html><title>Service unavailable</title></html>', {
          status,
          headers: { 'content-type': 'text/html' }
        })
    );
    const error = await nodeSeekNotificationAdapter
      .listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7', categoryId: 'mentions' })
      .catch((value: unknown) => value);

    expect(error).toMatchObject({ status, message: `NodeSeek 消息请求失败：HTTP ${status}` });
    expect(normalizeDiagnosticReason(error)).toBe('http_error');
    expect(sourceErrorFromUnknown('nodeseek', error).kind).toBe('ordinary');
    expect(error).not.toHaveProperty('reason', 'account-recheck-required');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('preserves the login gate for a non-JSON HTTP %s notification response', async (status) => {
    const fetcher = vi.fn(
      async () => new Response('Access denied', { status, headers: { 'content-type': 'text/plain' } })
    );
    const error = await nodeSeekNotificationAdapter
      .readUnreadSnapshot({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
      .catch((value: unknown) => value);

    expect(error).toMatchObject({ status, source: 'nodeseek', loginRequired: true });
    expect(sourceErrorFromUnknown('nodeseek', error).kind).toBe('login-required');
    expect(error).not.toHaveProperty('reason', 'cloudflare');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps the server message and HTTP status when notification error JSON is valid', async () => {
    const fetcher = vi.fn(async () => new Response('{"error":"Service unavailable"}', { status: 503 }));
    const error = await nodeSeekNotificationAdapter
      .readUnreadSnapshot({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
      .catch((value: unknown) => value);

    expect(error).toMatchObject({ status: 503, message: 'Service unavailable' });
    expect(sourceErrorFromUnknown('nodeseek', error).kind).toBe('ordinary');
  });

  it('rejects malformed notification JSON instead of returning an empty page', async () => {
    const fetcher = vi.fn(
      async () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } })
    );

    await expect(
      nodeSeekNotificationAdapter.listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
    ).rejects.toThrow('NodeSeek 消息返回内容格式不正确');
  });

  it('rejects a structurally invalid notification payload instead of treating it as empty', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true }));

    await expect(
      nodeSeekNotificationAdapter.listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
    ).rejects.toThrow('NodeSeek 消息返回内容格式不正确');
  });

  it('preserves an explicit unknown NodeSeek notification type as other', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/at-me/list')
        ? jsonResponse({
            atList: [
              {
                id: 15,
                notification_type: 'future-interaction',
                post_id: 101,
                commenter_name: '甲'
              }
            ]
          })
        : jsonResponse({ notifications: [] })
    );

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toEqual([expect.objectContaining({ id: 'at-me:15', kind: 'other' })]);
  });

  it('treats a missing viewed marker as unread', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/at-me/list')
        ? jsonResponse({ atList: [{ id: 14, post_id: 101, commenter_name: '甲' }] })
        : jsonResponse({ notifications: [] })
    );

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toEqual([expect.objectContaining({ id: 'at-me:14', unread: true })]);
  });

  it('does not report an outgoing private message as unread', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/message/list')
        ? jsonResponse({
            msgArray: [
              {
                id: 21,
                sender_id: 7,
                receiver_id: 9,
                receiver_name: '对方',
                content: '我发出的消息',
                viewed: false
              }
            ]
          })
        : jsonResponse({ notifications: [] })
    );

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toEqual([expect.objectContaining({ id: 'message:21', kind: 'private-message', unread: false })]);
  });

  it.each(['messages', 'all'])(
    'reads max_id conversation rows as a complete %s page without same-time collisions',
    async (categoryId) => {
      // Sanitized current /message/list shape: max_id is the site's latestMsg.id; no row id is present.
      const rows = [101, 102, 103, 104].map((max_id, index) => ({
        receiver_id: index === 1 ? 10 : 7,
        sender_id: index === 1 ? 7 : 9 + index,
        max_id,
        content: '脱敏消息',
        created_at: '2026-09-19T10:00:00Z',
        viewed: index === 2 ? 1 : 0,
        sender_name: '发送方',
        receiver_name: '接收方'
      }));
      const page = await nodeSeekNotificationAdapter.listPage({
        categoryId,
        identityKey: 'nodeseek:7',
        userId: '7',
        fetcher: async (input) =>
          jsonResponse(
            new URL(input).pathname.endsWith('/message/list')
              ? { success: true, msgArray: rows }
              : { success: true, data: [] }
          )
      });

      expect(page.quality).toBe('complete');
      expect(page.items.map((item) => item.id)).toEqual(['message:101', 'message:102', 'message:103', 'message:104']);
      expect(page.items.map((item) => item.unread)).toEqual([true, false, false, true]);
      expect(page.items.map((item) => item.target)).toEqual(
        ['9', '10', '11', '12'].map((conversationId) => ({ type: 'private-conversation', conversationId }))
      );
      expect(sourceDiagnosticSummary(page)).toMatchObject({
        candidateCount: 4,
        validCount: 4,
        droppedCount: 0,
        hasDegradation: false
      });
      expect(page.items.every((item) => item.remoteReadId === undefined)).toBe(true);
    }
  );

  it('keeps max_id delivery identity across rereads and changed time or content, and changes it for a newer message', async () => {
    const load = (max_id: number, created_at: string, content: string) =>
      nodeSeekNotificationAdapter.listPage({
        categoryId: 'messages',
        identityKey: 'nodeseek:7',
        userId: '7',
        fetcher: async () =>
          jsonResponse({
            success: true,
            msgArray: [{ receiver_id: 7, sender_id: 9, max_id, created_at, content, viewed: 0 }]
          })
      });
    const first = await load(101, '2026-09-19T10:00:00Z', '原文');
    const repeated = await load(101, '2026-09-19T10:00:00Z', '原文');
    const changed = await load(101, '2026-09-19T11:00:00Z', '编辑后的正文');
    const newer = await load(102, '2026-09-19T11:00:00Z', '编辑后的正文');

    expect([first, repeated, changed, newer].map((page) => page.items[0]?.id)).toEqual([
      'message:101',
      'message:101',
      'message:101',
      'message:102'
    ]);
    expect([first, repeated, changed, newer].every((page) => page.quality === 'complete')).toBe(true);

    const fetcher = vi.fn(async () => jsonResponse({ success: true }));
    await nodeSeekNotificationAdapter.markRead(
      first.items[0]!,
      { notification: first.items[0]!, title: '脱敏会话', unreadMessageIds: ['88', '89'] },
      { identityKey: 'nodeseek:7', userId: '7', fetcher }
    );
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.nodeseek.com/api/notification/message/markViewed',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ messages: [88, 89] }) })
    );
  });

  it.each(
    [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '', 'not-an-id', true, {}, []].map((max_id) => ({
      max_id
    }))
  )('keeps a missing or invalid max_id $max_id behind the partial fallback guard', async ({ max_id }) => {
    const page = await nodeSeekNotificationAdapter.listPage({
      categoryId: 'messages',
      identityKey: 'nodeseek:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({ msgArray: [{ max_id, sender_id: 9, receiver_id: 7, created_at: '2026-09-19T10:00:00Z' }] })
    });
    expect(page.quality).toBe('partial');
    expect(page.items[0]?.id).toMatch(/^message:fallback:/);
    expect(sourceDiagnosticSummary(page)).toMatchObject({ hasDegradation: true });
  });

  it('does not use private-message max_id as the identity of mentions or replies', async () => {
    const page = await nodeSeekNotificationAdapter.listPage({
      identityKey: 'nodeseek:7',
      userId: '7',
      fetcher: async (input) =>
        jsonResponse(
          new URL(input).pathname.endsWith('/message/list')
            ? { msgArray: [] }
            : { data: [{ max_id: 999, post_id: 101 }] }
        )
    });
    expect(page.quality).toBe('invalid');
    expect(page.items).toEqual([]);
  });

  it('uses comment_id for delivery identity and the row id for mark-read', async () => {
    const load = async (commentId: number) => {
      const fetcher = vi.fn(async (input: string) =>
        new URL(input).pathname.endsWith('/reply-to-me/list')
          ? jsonResponse({ replyList: [{ id: 12, comment_id: commentId, post_id: 102, viewed: false }] })
          : jsonResponse({ notifications: [] })
      );
      return nodeSeekNotificationAdapter.listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7' });
    };

    const first = await load(98);
    const second = await load(99);

    expect(first.items).toEqual([expect.objectContaining({ id: 'reply-to-me:98', remoteReadId: '12' })]);
    expect(second.items).toEqual([expect.objectContaining({ id: 'reply-to-me:99', remoteReadId: '12' })]);
  });

  it('carries the compatible message_id into the exact topic target', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/reply-to-me/list')
        ? jsonResponse({ replyList: [{ id: 12, message_id: 98, post_id: 102, viewed: false }] })
        : jsonResponse({ notifications: [] })
    );

    const page = await nodeSeekNotificationAdapter.listPage({
      categoryId: 'replies',
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toEqual([
      expect.objectContaining({
        id: 'reply-to-me:98',
        remoteReadId: '12',
        target: expect.objectContaining({ type: 'topic-post', topicId: '102', postId: '98' })
      })
    ]);
  });

  it('does not persist the counterpart id in a missing-id message fallback', async () => {
    const counterpartId = '918273645';
    const fetcher = vi.fn(async (input: string) => {
      const pathname = new URL(input).pathname;
      if (pathname.endsWith('/message/list')) {
        return jsonResponse({
          msgArray: [
            {
              sender_id: counterpartId,
              receiver_id: 7,
              sender_name: '对方',
              content: '脱敏消息内容',
              created_at: '2026-08-02T12:00:00Z',
              viewed: false
            }
          ]
        });
      }
      return jsonResponse({ notifications: [] });
    });

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.id).not.toContain(counterpartId);
    expect(page.items[0]?.target).toEqual({ type: 'private-conversation', conversationId: counterpartId });
  });

  it('drops ambiguous same-time conversations instead of persisting a participant-derived id', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/message/list')
        ? jsonResponse({
            msgArray: [
              { sender_id: '101', receiver_id: 7, created_at: '2026-08-02T12:00:00Z', viewed: false },
              { sender_id: '202', receiver_id: 7, created_at: '2026-08-02T12:00:00Z', viewed: false }
            ]
          })
        : jsonResponse({ notifications: [] })
    );

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toEqual([]);
  });

  it('keeps missing-id notification fallbacks stable when list order changes', async () => {
    const rows = [
      {
        post_id: 101,
        commenter_id: 'private-actor-1',
        commenter_name: '甲',
        post_title: '主题甲',
        content: '内容甲',
        created_at: '2026-08-02T12:00:00Z'
      },
      {
        post_id: 102,
        commenter_id: 'private-actor-2',
        commenter_name: '乙',
        post_title: '主题乙',
        content: '内容乙',
        created_at: '2026-08-02T13:00:00Z'
      }
    ];
    const load = async (atList: typeof rows) => {
      const fetcher = vi.fn(async (input: string) =>
        new URL(input).pathname.endsWith('/at-me/list') ? jsonResponse({ atList }) : jsonResponse({ notifications: [] })
      );
      return nodeSeekNotificationAdapter.listPage({
        fetcher,
        identityKey: 'nodeseek:7',
        userId: '7'
      });
    };

    const first = await load(rows);
    const reordered = await load([...rows].reverse());
    const idsByTitle = (items: typeof first.items) => Object.fromEntries(items.map((item) => [item.title, item.id]));

    expect(idsByTitle(reordered.items)).toEqual(idsByTitle(first.items));
    expect(first.items.map((item) => item.id).join(' ')).not.toMatch(/private-actor-[12]/);
  });

  it('does not derive a persisted fallback id from mutable title or preview content', async () => {
    const load = async (postTitle: string, content: string) => {
      const fetcher = vi.fn(async (input: string) =>
        new URL(input).pathname.endsWith('/at-me/list')
          ? jsonResponse({
              atList: [
                {
                  post_id: 101,
                  floor_id: 8,
                  commenter_id: 'private-actor',
                  commenter_name: '甲',
                  post_title: postTitle,
                  content,
                  created_at: '2026-08-02T12:00:00Z'
                }
              ]
            })
          : jsonResponse({ notifications: [] })
      );
      return nodeSeekNotificationAdapter.listPage({ fetcher, identityKey: 'nodeseek:7', userId: '7' });
    };

    const beforeEdit = await load('原主题', '原回复');
    const afterEdit = await load('修改后的主题', '修改后的回复');

    expect(afterEdit.items[0]?.id).toBe(beforeEdit.items[0]?.id);
  });

  it('merges mention, reply, and conversation rows without inventing an unknown timestamp', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/at-me/list')) {
        return jsonResponse({
          atList: [{ id: 11, post_id: 101, commenter_name: '甲', post_title: '主题甲', viewed: false }]
        });
      }
      if (url.pathname.endsWith('/reply-to-me/list')) {
        return jsonResponse({
          replyList: [
            {
              id: 12,
              comment_id: 98,
              post_id: 102,
              floor: 3,
              commenter_name: '乙',
              content: '回复内容',
              created_at: '2026-08-01T12:00:00Z',
              viewed: true
            }
          ]
        });
      }
      return jsonResponse({
        msgArray: [
          {
            id: 13,
            sender_id: 9,
            receiver_id: 7,
            sender_name: '丙',
            content: '私信内容',
            created_at: '2026-08-02T12:00:00Z',
            viewed: false
          }
        ]
      });
    });

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7'
    });

    expect(page.items).toEqual([
      expect.objectContaining({
        id: 'message:13',
        kind: 'private-message',
        createdAt: '2026-08-02T12:00:00.000Z',
        actor: expect.objectContaining({ avatarUrl: 'https://www.nodeseek.com/avatar/9.png' })
      }),
      expect.objectContaining({ id: 'reply-to-me:98', kind: 'reply', unread: false, remoteReadId: '12' }),
      expect.objectContaining({ id: 'at-me:11', kind: 'mention', createdAt: null, unread: true })
    ]);
    expect(page.items[0]?.target).toEqual({ type: 'private-conversation', conversationId: '9' });
    expect(page.items[1]?.target).toMatchObject({ type: 'topic-post', topicId: '102', postNumber: 3 });
    expect(page.items[2]?.target).toEqual({
      type: 'topic',
      topicId: '101',
      url: 'https://www.nodeseek.com/post-101-1'
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([
    { categoryId: 'replies', unreadOnly: false, expectedCount: 40 },
    { categoryId: 'replies', unreadOnly: true, expectedCount: 0 },
    { categoryId: 'all', unreadOnly: false, expectedCount: 60 },
    { categoryId: 'all', unreadOnly: true, expectedCount: 0 }
  ])('finishes the complete $categoryId list when unreadOnly=$unreadOnly', async (options) => {
    const fetcher = vi.fn(async (input: string) => {
      const pathname = new URL(input).pathname;
      const length = pathname.endsWith('/at-me/list') ? 15 : pathname.endsWith('/reply-to-me/list') ? 40 : 5;
      const rows = Array.from({ length }, (_, index) => ({
        id: index + 1,
        post_id: index + 101,
        sender_id: index + 101,
        receiver_id: 7,
        viewed: true
      }));
      return jsonResponse(
        pathname.endsWith('/message/list') ? { success: true, msgArray: rows } : { success: true, data: rows }
      );
    });

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7',
      categoryId: options.categoryId,
      unreadOnly: options.unreadOnly
    });

    expect(page.items).toHaveLength(options.expectedCount);
    expect(page.quality).toBe('complete');
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(options.categoryId === 'all' ? 3 : 1);
    expect(fetcher.mock.calls.map(([input]) => new URL(input).search)).toEqual(
      Array.from({ length: fetcher.mock.calls.length }, () => '')
    );
  });

  it('does not discard rows when the complete source list is larger than the unified page hint', async () => {
    const rows = Array.from({ length: 15 }, (_, index) => index + 1);
    const fetcher = vi.fn(async (input: string) => {
      const pathname = new URL(input).pathname;
      if (pathname.endsWith('/at-me/list')) {
        return jsonResponse({ atList: rows.map((id) => ({ id, post_id: id, viewed: false })) });
      }
      if (pathname.endsWith('/reply-to-me/list')) {
        return jsonResponse({
          replyList: rows.map((id) => ({ id: id + 100, post_id: id + 100, viewed: false }))
        });
      }
      return jsonResponse({
        msgArray: rows.map((id) => ({ id: id + 200, sender_id: id + 200, receiver_id: 7, viewed: false }))
      });
    });

    const page = await nodeSeekNotificationAdapter.listPage({
      fetcher,
      identityKey: 'nodeseek:7',
      userId: '7',
      limit: 30
    });

    expect(page.items).toHaveLength(45);
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
  });

  it('loads the exact NodeSeek comment from its origin page', async () => {
    const payload = (comments: unknown[], page: number) =>
      Buffer.from(
        JSON.stringify({
          postData: {
            postId: 703863,
            postPage: page,
            postPageCount: 2,
            title: '目标主题',
            op: { name: '楼主' },
            comments
          }
        })
      ).toString('base64');
    const pageOne = payload(
      [
        { commentId: 1, poster: { name: '楼主' }, markdown: '正文' },
        ...Array.from({ length: 10 }, (_, index) => ({
          commentId: index + 2,
          floorIndex: index + 1,
          poster: { name: `用户 ${index + 1}` },
          markdown: `回复 ${index + 1}`
        }))
      ],
      1
    );
    const pageTwo = payload(
      [
        { commentId: 12, floorIndex: 11, poster: { name: '用户 11' }, markdown: '回复 11' },
        { commentId: 13, floorIndex: 99, poster: { name: '目标用户' }, markdown: '目标回复' }
      ],
      2
    );
    const fetcher = vi.fn(async (input: string) =>
      html(
        new URL(input).pathname.endsWith('/post-703863-2')
          ? `<script>${pageTwo}</script>`
          : `<script>${pageOne}</script><a href="/post-703863-2">2</a>`
      )
    );

    const detail = await nodeSeekNotificationAdapter.loadDetail(
      {
        source: 'nodeseek',
        id: 'at-me:42',
        kind: 'mention',
        actor: { name: '目标用户' },
        title: '目标主题',
        createdAt: null,
        unread: false,
        target: {
          type: 'topic-post',
          topicId: '703863',
          postNumber: 12,
          postId: '13',
          url: 'https://www.nodeseek.com/post-703863-1'
        },
        remoteGroup: 'at-me',
        remoteReadId: '42'
      },
      { fetcher, identityKey: 'nodeseek:7', userId: '7' }
    );

    expect(detail.contentHtml).toContain('目标回复');
    expect(fetcher.mock.calls.map(([input]) => new URL(input).pathname)).toContain('/post-703863-2');
  });

  it.each([undefined, 1, 22])('uses comment id when the notification floor is %s', async (postNumber) => {
    const payload = (comments: unknown[], page: number) =>
      Buffer.from(
        JSON.stringify({
          postData: {
            postId: 703863,
            postPage: page,
            postPageCount: 2,
            title: '目标主题',
            replyCount: 12,
            op: { name: '楼主' },
            comments
          }
        })
      ).toString('base64');
    const firstPage = payload([{ commentId: 1, poster: { name: '楼主' }, markdown: '主楼正文' }], 1);
    const secondPage = payload(
      [{ commentId: 13, floorIndex: 12, poster: { name: '目标用户' }, markdown: '精确回复' }],
      2
    );
    const fetcher = vi.fn(async (input: string) =>
      html(
        new URL(input).pathname.endsWith('/post-703863-2')
          ? `<script>${secondPage}</script>`
          : `<script>${firstPage}</script><a href="/post-703863-2">2</a>`
      )
    );

    const detail = await nodeSeekNotificationAdapter.loadDetail(
      {
        source: 'nodeseek',
        id: 'at-me:42',
        kind: 'mention',
        actor: { name: '目标用户' },
        title: '目标主题',
        createdAt: null,
        unread: false,
        target: {
          type: 'topic-post',
          topicId: '703863',
          ...(postNumber ? { postNumber } : {}),
          postId: '13',
          url: 'https://www.nodeseek.com/post-703863-1'
        }
      },
      { fetcher, identityKey: 'nodeseek:7', userId: '7' }
    );

    expect(detail.contentHtml).toContain('精确回复');
    expect(detail.contentHtml).not.toContain('主楼正文');
  });

  it('uses the notification floor as a page hint without depending on replyCount', async () => {
    const payload = (comments: unknown[], page: number) =>
      Buffer.from(
        JSON.stringify({
          postData: {
            postId: 703863,
            postPage: page,
            postPageCount: 3,
            title: '目标主题',
            op: { name: '楼主' },
            comments
          }
        })
      ).toString('base64');
    const firstPage = payload([{ commentId: 1, poster: { name: '楼主' }, markdown: '主楼正文' }], 1);
    const thirdPage = payload(
      [{ commentId: 31, floorIndex: 21, poster: { name: '目标用户' }, markdown: '第三页精确回复' }],
      3
    );
    const fetcher = vi.fn(async (input: string) =>
      html(
        new URL(input).pathname.endsWith('/post-703863-3')
          ? `<script>${thirdPage}</script>`
          : `<script>${firstPage}</script>`
      )
    );

    const detail = await nodeSeekNotificationAdapter.loadDetail(
      {
        source: 'nodeseek',
        id: 'at-me:31',
        kind: 'mention',
        actor: { name: '目标用户' },
        title: '目标主题',
        createdAt: null,
        unread: false,
        target: {
          type: 'topic-post',
          topicId: '703863',
          postNumber: 21,
          postId: '31',
          url: 'https://www.nodeseek.com/post-703863-1'
        }
      },
      { fetcher, identityKey: 'nodeseek:7', userId: '7' }
    );

    expect(detail.contentHtml).toContain('第三页精确回复');
    expect(fetcher.mock.calls.map(([input]) => new URL(input).pathname)).toContain('/post-703863-3');
  });

  it('continues a long notification lookup only after a fresh user request and keeps its original topic', async () => {
    const pages: number[] = [];
    const fetcher = async (input: string) => {
      const page = Number(new URL(input).pathname.split('-').at(-1));
      pages.push(page);
      const comments = [
        { commentId: 500 + page, floorIndex: 10 * (page - 1) + 1, poster: { name: 'bob' }, markdown: 'Reply ' + page }
      ];
      if (page === 1) comments.unshift({ commentId: 1, floorIndex: 0, poster: { name: 'op' }, markdown: 'Opening' });
      return html(
        '<script>' +
          Buffer.from(
            JSON.stringify({
              postData: { postId: 52, title: 'Original topic', postPage: page, postPageCount: 14, comments }
            })
          ).toString('base64') +
          '</script>'
      );
    };
    const item = {
      source: 'nodeseek' as const,
      id: 'at:12',
      kind: 'mention' as const,
      actor: { name: 'bob' },
      title: 'Notice',
      createdAt: null,
      unread: true,
      target: { type: 'topic-post' as const, topicId: '52', postId: '509', url: 'https://www.nodeseek.com/post-52-1' }
    };
    const access = { identityKey: 'nodeseek:7', userId: '7', fetcher };
    const partial = await nodeSeekNotificationAdapter
      .loadDetail(item, access)
      .catch((error: import('@/domain/forum/replySearchContinuation').NodeSeekNotificationSearchIncomplete) => error);
    expect(partial).toMatchObject({ cursor: { topicId: '52', commentId: 509 } });
    expect(pages.length).toBeLessThanOrEqual(8);
    if (!('cursor' in partial)) throw new Error('Expected continuation');
    const firstReadCount = pages.length;
    await expect(
      nodeSeekNotificationAdapter.loadDetail(item, { ...access, identityKey: 'nodeseek:8', nodeSeekScan: partial })
    ).rejects.toThrow();
    expect(pages).toHaveLength(firstReadCount);
    const result = await nodeSeekNotificationAdapter.loadDetail(item, { ...access, nodeSeekScan: partial });
    expect(result).toMatchObject({ title: 'Original topic', contentHtml: expect.stringContaining('Reply 9') });
    expect(pages.slice(firstReadCount)).not.toContain(1);
  });

  it.each([
    [{}, false],
    [{ success: true }, true]
  ] as const)(
    'requires a positive NodeSeek receipt before confirming a single notification: %j',
    async (receipt, confirmed) => {
      const item = {
        source: 'nodeseek',
        id: 'at-me:11',
        kind: 'mention',
        actor: { name: 'Alice' },
        title: 'Topic',
        createdAt: null,
        unread: true,
        target: { type: 'information' },
        remoteGroup: 'at-me',
        remoteReadId: '11'
      } as const;
      const result = await nodeSeekNotificationAdapter.markRead(
        item,
        { notification: item, title: item.title },
        {
          fetcher: async () => jsonResponse(receipt),
          identityKey: 'nodeseek:7',
          userId: '7'
        }
      );
      expect(result.confirmed).toBe(confirmed);
    }
  );

  it('marks mention and reply rows with the exact endpoint field names', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse({ success: true });
    });
    const access = { fetcher, identityKey: 'nodeseek:7', userId: '7' };
    const detail = { notification: null as never, title: '' };

    await nodeSeekNotificationAdapter.markRead(
      {
        source: 'nodeseek',
        id: 'at-me:11',
        kind: 'mention',
        actor: { name: '甲' },
        title: '主题',
        createdAt: null,
        unread: true,
        target: { type: 'topic', topicId: '1', url: 'https://www.nodeseek.com/post-1-1' },
        remoteGroup: 'at-me',
        remoteReadId: '11'
      },
      detail,
      access
    );
    await nodeSeekNotificationAdapter.markRead(
      {
        source: 'nodeseek',
        id: 'reply-to-me:12',
        kind: 'reply',
        actor: { name: '乙' },
        title: '主题',
        createdAt: null,
        unread: true,
        target: { type: 'topic', topicId: '2', url: 'https://www.nodeseek.com/post-2-1' },
        remoteGroup: 'reply-to-me',
        remoteReadId: '12'
      },
      detail,
      access
    );

    expect(calls.map(({ url, init }) => [new URL(url).pathname, init?.method, init?.body])).toEqual([
      ['/api/notification/at-me/markViewed', 'POST', JSON.stringify({ atMe: [11] })],
      ['/api/notification/reply-to-me/markViewed', 'POST', JSON.stringify({ replys: [12] })]
    ]);
  });

  it.each(['notification-list', 'user-profile'] as const)(
    'loads rich private messages from %s and marks only the exact unread incoming message ids',
    async (origin) => {
      const calls: { url: string; init?: RequestInit }[] = [];
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (new URL(url).pathname.endsWith('/message/with/9')) {
          return jsonResponse({
            talkTo: { member_name: '丙' },
            msgArray: [
              {
                id: 20,
                sender_id: 9,
                receiver_id: 7,
                content: '**新消息** :ac04:',
                is_markdown: true,
                created_at: '2026-08-02T12:00:00Z',
                viewed: false
              },
              {
                id: 19,
                sender_id: 7,
                receiver_id: 9,
                content: '*我的回复*',
                is_markdown: false,
                created_at: '2026-08-01T12:00:00Z',
                viewed: false
              },
              {
                id: 18,
                sender_id: 9,
                receiver_id: 7,
                content: '旧消息',
                is_markdown: false,
                created_at: '2026-07-31T12:00:00Z',
                viewed: true
              }
            ]
          });
        }
        return jsonResponse({ success: true });
      });
      const item = {
        source: 'nodeseek' as const,
        id: origin === 'notification-list' ? 'message:9' : 'conversation:9',
        kind: 'private-message' as const,
        actor: { id: '9', name: '丙' },
        title: '丙',
        createdAt: null,
        unread: origin === 'notification-list',
        target: { type: 'private-conversation' as const, conversationId: '9' },
        ...(origin === 'notification-list' ? { remoteGroup: 'message' } : {})
      };
      const access = { fetcher, identityKey: 'nodeseek:7', userId: '7' };

      const detail = await nodeSeekNotificationAdapter.loadDetail(item, access);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init?.method).toBeUndefined();
      await nodeSeekNotificationAdapter.markRead(item, detail, access);

      expect(detail.messages?.map((message) => [message.id, message.mine])).toEqual([
        ['18', false],
        ['19', true],
        ['20', false]
      ]);
      expect(detail.reply).toEqual({ format: 'markdown' });
      expect(detail.messages?.[2]?.contentHtml).toContain('<strong>新消息</strong>');
      expect(detail.messages?.[2]?.contentHtml).toContain(
        '<img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/04.png" alt="ac04">'
      );
      expect(detail.messages?.[1]).toMatchObject({ contentText: '*我的回复*' });
      expect(detail.unreadMessageIds).toEqual(['20']);
      expect(calls.at(-1)).toMatchObject({
        init: { method: 'POST', body: JSON.stringify({ messages: [20] }) }
      });
      expect(new URL(calls.at(-1)?.url || '').pathname).toBe('/api/notification/message/markViewed');
      calls.length = 0;
      await expect(
        nodeSeekNotificationAdapter.markRead(item, { ...detail, unreadMessageIds: [] }, access)
      ).resolves.toMatchObject({ confirmed: false });
      await expect(
        nodeSeekNotificationAdapter.markRead(item, { ...detail, unreadMessageIds: ['invalid'] }, access)
      ).resolves.toMatchObject({ confirmed: false });
      expect(calls).toEqual([]);
    }
  );

  it('serializes the exact NodeSeek receiver UID as a number', async () => {
    let wireBody: Record<string, unknown> | undefined;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      wireBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(typeof wireBody.receiverUid === 'number' ? { success: true } : { success: false });
    });
    const item = {
      source: 'nodeseek' as const,
      id: 'message:51153',
      kind: 'private-message' as const,
      actor: { id: '51153', name: 'KongB' },
      title: 'KongB',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '51153' }
    };

    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '    **你好**  \n', {
        fetcher,
        identityKey: 'nodeseek:7',
        userId: '7'
      })
    ).resolves.toEqual({ confirmed: true });
    expect(wireBody).toEqual({ receiverUid: 51153, content: '    **你好**  \n', markdown: true });
    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '  \n', {
        fetcher,
        identityKey: 'nodeseek:7',
        userId: '7'
      })
    ).rejects.toThrow('请输入回复内容');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).pathname).toBe('/api/notification/message/send');
  });

  it('reads a first conversation without creating or marking a message and surfaces a rejected read', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true, msgArray: [], talkTo: { uid: 23042 } }));
    const item = {
      source: 'nodeseek' as const,
      id: 'conversation:23042',
      kind: 'private-message' as const,
      actor: { id: '23042', name: '收件人' },
      title: '收件人',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '23042' }
    };
    const access = { fetcher, identityKey: 'nodeseek:7', userId: '7' };
    await expect(nodeSeekNotificationAdapter.loadDetail(item, access)).resolves.toMatchObject({
      notification: item,
      messages: [],
      reply: { format: 'markdown' },
      unreadMessageIds: []
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.nodeseek.com/api/notification/message/with/23042',
      expect.not.objectContaining({ method: 'POST' })
    );
    fetcher.mockImplementation(async () => jsonResponse({ success: false, message: '用户不存在', msgArray: [] }));
    await expect(nodeSeekNotificationAdapter.loadDetail(item, access)).rejects.toThrow('用户不存在');
    fetcher.mockImplementation(async () => new Response('{"error":"USER NOT FOUND"}', { status: 500 }));
    const error = await nodeSeekNotificationAdapter.loadDetail(item, access).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('reason', 'account-recheck-required');
    fetcher.mockImplementation(async () =>
      Response.json({ success: false, message: '对方不允许私信' }, { status: 403 })
    );
    const denied = await nodeSeekNotificationAdapter.loadDetail(item, access).catch((value: unknown) => value);
    expect(sourceErrorFromUnknown('nodeseek', denied)).toMatchObject({
      kind: 'permission-denied',
      message: '对方不允许私信'
    });
    fetcher.mockImplementation(async () => Response.json({ success: false, message: '请先登录' }, { status: 403 }));
    await expect(nodeSeekNotificationAdapter.loadDetail(item, access)).rejects.toMatchObject({ loginRequired: true });
  });

  it.each(['', 'not-a-uid', '0', '9007199254740992'])(
    'rejects invalid receiver UID %s before network access',
    async (conversationId) => {
      const fetcher = vi.fn(async () => jsonResponse({ success: true }));
      const item = {
        source: 'nodeseek' as const,
        id: `message:${conversationId}`,
        kind: 'private-message' as const,
        actor: { id: conversationId, name: '对方' },
        title: '对方',
        createdAt: null,
        unread: false,
        target: { type: 'private-conversation' as const, conversationId }
      };

      await expect(
        nodeSeekNotificationAdapter.replyToConversation(item, '内容', {
          fetcher,
          identityKey: 'nodeseek:7',
          userId: '7'
        })
      ).rejects.toThrow('NodeSeek 私信会话标识不正确');
      await expect(
        nodeSeekNotificationAdapter.loadDetail(item, { fetcher, identityKey: 'nodeseek:7', userId: '7' })
      ).rejects.toThrow('NodeSeek 私信会话标识不正确');
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('does not confirm an ambiguous NodeSeek send response', async () => {
    const fetcher = vi.fn(async () => jsonResponse({}));
    const item = {
      source: 'nodeseek' as const,
      id: 'message:51153',
      kind: 'private-message' as const,
      actor: { id: '51153', name: 'KongB' },
      title: 'KongB',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '51153' }
    };

    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '内容', {
        fetcher,
        identityKey: 'nodeseek:7',
        userId: '7'
      })
    ).resolves.toEqual({ confirmed: false, message: 'NodeSeek 未确认私信已发送' });
  });

  it.each(['at-me', 'reply-to-me', 'message'])(
    'does not confirm all read or continue after an unconfirmed %s response',
    async (unconfirmedGroup) => {
      const groups = ['at-me', 'reply-to-me', 'message'];
      const fetcher = vi.fn(async (url: string) =>
        jsonResponse(
          new URL(url).pathname === `/api/notification/${unconfirmedGroup}/markViewed` ? {} : { success: true }
        )
      );

      await expect(
        nodeSeekNotificationAdapter.markAllRead({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
      ).resolves.toEqual({ confirmed: false, message: 'NodeSeek 未确认全部消息已读，请刷新核对原站状态' });
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(
        groups.slice(0, groups.indexOf(unconfirmedGroup) + 1).map((group) => `/api/notification/${group}/markViewed`)
      );
    }
  );

  it.each([
    { name: 'an explicit rejection', status: 200, payload: { success: false, message: '原站拒绝全部已读' } },
    { name: 'an HTTP failure', status: 503, payload: { error: '原站暂不可用' } }
  ])('keeps $name visible and stops later mark-all requests', async ({ status, payload }) => {
    const fetcher = vi.fn(async (url: string) =>
      new URL(url).pathname === '/api/notification/reply-to-me/markViewed'
        ? new Response(JSON.stringify(payload), { status })
        : jsonResponse({ success: true })
    );

    await expect(
      nodeSeekNotificationAdapter.markAllRead({ fetcher, identityKey: 'nodeseek:7', userId: '7' })
    ).rejects.toMatchObject({ status });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reads the three unread counters and marks all three groups through their real endpoints', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new URL(url).pathname.endsWith('/unread-count')
        ? jsonResponse({ reply: 2, atMe: 1, message: 3 })
        : jsonResponse({ success: true });
    });
    const access = { fetcher, identityKey: 'nodeseek:7', userId: '7' };

    await expect(nodeSeekNotificationAdapter.readUnreadSnapshot(access)).resolves.toMatchObject({
      total: 6
    });
    await expect(nodeSeekNotificationAdapter.markAllRead(access)).resolves.toEqual({ confirmed: true });

    expect(
      calls
        .filter(({ init }) => init?.method === 'POST')
        .map(({ url }) => `${new URL(url).pathname}${new URL(url).search}`)
    ).toEqual([
      '/api/notification/at-me/markViewed?all=true',
      '/api/notification/reply-to-me/markViewed?all=true',
      '/api/notification/message/markViewed?all=true'
    ]);
    for (const call of calls.filter(({ init }) => init?.method === 'POST')) {
      expect(call.init?.body).toBeUndefined();
      expect(call.init?.headers).not.toHaveProperty('content-type');
      expect(call.init?.headers).not.toHaveProperty('x-csrf-challenge');
    }
  });
});
