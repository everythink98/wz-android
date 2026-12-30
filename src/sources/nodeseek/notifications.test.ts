import { unexpectedFetch } from '../../../tests/helpers/unexpectedFetch';
import { nodeSeekComment, encodeNodeSeekPostData } from '../../../tests/helpers/nodeSeekPayload';
import type { Fetcher } from '@/platform/network/request';
import { htmlResponse, jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

import { nodeSeekNotificationAdapter } from './notifications';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { privateConversationMessage, informationNotification } from '../../../tests/helpers/notificationFixtures';
import { textFetcher } from '../../../tests/helpers/textFetcher';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';

function privateConversation(conversationId: string, name: string, id = `message:${conversationId}`, title = name) {
  return privateConversationMessage(conversationId, {
    source: 'nodeseek',
    id,
    actor: { id: conversationId, name },
    title,
    unread: false
  });
}

const viewer = { identityKey: 'nodeseek:7', userId: '7' };

function notificationAccess(fetcher: Fetcher) {
  return { fetcher, ...viewer };
}

describe('NodeSeek notifications', () => {
  it('ignores unread counters delivered after cancellation', async () => {
    const body = deferredTextResponse();
    const controller = new AbortController();
    const fetcher = vi.fn(async () => body.response);
    const read = nodeSeekNotificationAdapter.readUnreadSnapshot({
      ...notificationAccess(fetcher),
      signal: controller.signal
    });
    await body.reading;
    controller.abort();
    body.release(JSON.stringify({ atMe: 1, reply: 2, message: 3 }));
    await expect(read).rejects.toHaveProperty('name', 'RequestCanceledError');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects explicit list and count errors and prefers valid nested counts over an empty field', async () => {
    const access = {
      ...viewer,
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
    const item = privateConversation('8', '乙', 'message:8', '会话');
    const detail = await nodeSeekNotificationAdapter.loadDetail(item, {
      ...viewer,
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
    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));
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
      const access = notificationAccess(fetcher);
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
        ...viewer,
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
      ...viewer,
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
      ...viewer,
      fetcher: async () => jsonResponse({ msgArray: [{}] })
    });
    expect(sourceDiagnosticSummary(invalid)).toMatchObject({ isParseEmpty: true, isExpectedEmpty: false });
    expect(invalid.quality).toBe('invalid');
  });

  it('does not turn missing unread counters into a trustworthy zero', async () => {
    await expect(
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        ...viewer,
        fetcher: async () => jsonResponse({ success: true, atMe: 0 })
      })
    ).rejects.toThrow();
    await expect(
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        ...viewer,
        fetcher: async () => jsonResponse({ atMe: 0, reply: 0, message: 0 })
      })
    ).resolves.toMatchObject({ total: 0 });
  });
  it('exposes the categories shown by the current NodeSeek site', async () => {
    await expect(nodeSeekNotificationAdapter.getCategories({ ...viewer, fetcher: unexpectedFetch })).resolves.toEqual([
      { id: 'all', label: '全部' },
      { id: 'mentions', label: '@我' },
      { id: 'replies', label: '回复主题' },
      { id: 'messages', label: '私信' }
    ]);
  });

  it('accepts numeric zero as a success sentinel and surfaces the first notification error detail', async () => {
    const snapshot = (extra: Record<string, unknown>) =>
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        ...viewer,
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
      ...viewer
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(page.items).toEqual([expect.objectContaining({ id: 'message:21', kind: 'private-message' })]);
  });

  it('reports a Cloudflare challenge instead of parsing it as notification data', async () => {
    const fetcher = textFetcher('<html><title>Just a moment...</title></html>', {
      status: 403,
      headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
    });

    await expect(nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher))).rejects.toMatchObject({
      source: 'nodeseek',
      reason: 'cloudflare'
    });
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
      .listPage({ fetcher, ...viewer, categoryId: 'mentions' })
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
      .readUnreadSnapshot(notificationAccess(fetcher))
      .catch((value: unknown) => value);

    expect(error).toMatchObject({ status, source: 'nodeseek', loginRequired: true });
    expect(sourceErrorFromUnknown('nodeseek', error).kind).toBe('login-required');
    expect(error).not.toHaveProperty('reason', 'cloudflare');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps the server message and HTTP status when notification error JSON is valid', async () => {
    const fetcher = textFetcher('{"error":"Service unavailable"}', { status: 503 });
    const error = await nodeSeekNotificationAdapter
      .readUnreadSnapshot(notificationAccess(fetcher))
      .catch((value: unknown) => value);

    expect(error).toMatchObject({ status: 503, message: 'Service unavailable' });
    expect(sourceErrorFromUnknown('nodeseek', error).kind).toBe('ordinary');
  });

  it.each(['{not-json', '{"success":true}'])(
    'rejects invalid notification lists instead of reporting an empty page (%s)',
    async (body) => {
      const fetcher = textFetcher(body, { headers: { 'content-type': 'application/json' } });
      await expect(nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher))).rejects.toThrow(
        'NodeSeek 消息返回内容格式不正确'
      );
    }
  );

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

    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));

    expect(page.items).toEqual([
      expect.objectContaining({ id: 'at-me:row:15:101:', remoteReadId: '15', kind: 'other' })
    ]);
  });

  it('treats a missing viewed marker as unread', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/at-me/list')
        ? jsonResponse({ atList: [{ id: 14, post_id: 101, commenter_name: '甲' }] })
        : jsonResponse({ notifications: [] })
    );

    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));

    expect(page.items).toEqual([
      expect.objectContaining({ id: 'at-me:row:14:101:', remoteReadId: '14', unread: true })
    ]);
  });

  it.each([undefined, null])(
    'keeps incoming messages with viewed=%s visible without inventing unread alerts (NOTIFY-01)',
    async (viewed) => {
      const access = notificationAccess(async () =>
        jsonResponse({
          msgArray: [
            { max_id: 21, sender_id: 9, receiver_id: 7, viewed },
            { max_id: 22, sender_id: 10, receiver_id: 7, viewed: false }
          ]
        })
      );
      const list = await nodeSeekNotificationAdapter.listPage({ ...access, categoryId: 'messages' });
      expect(list.items.map((row) => row.id)).toEqual(['message:21', 'message:22']);
      expect(list.quality).toBe('partial');
      const unread = await nodeSeekNotificationAdapter.listPage({
        ...access,
        categoryId: 'messages',
        unreadOnly: true
      });
      expect(unread.items.map((row) => row.id)).toEqual(['message:22']);
    }
  );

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

    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));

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
        ...viewer,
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
        ...viewer,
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
      notificationAccess(fetcher)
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
      ...viewer,
      fetcher: async () =>
        jsonResponse({ msgArray: [{ max_id, sender_id: 9, receiver_id: 7, created_at: '2026-09-19T10:00:00Z' }] })
    });
    expect(page.quality).toBe('partial');
    expect(page.items[0]?.id).toMatch(/^message:fallback:/);
    expect(sourceDiagnosticSummary(page)).toMatchObject({ hasDegradation: true });
  });

  it('does not use private-message max_id as the identity of mentions or replies', async () => {
    const page = await nodeSeekNotificationAdapter.listPage({
      ...viewer,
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
      return nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));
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
      ...viewer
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

    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));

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

    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));

    expect(page.items).toEqual([]);
  });

  it('detects ambiguous conversations before filtering read messages', async () => {
    const created_at = '2026-08-02T12:00:00Z';
    const page = await nodeSeekNotificationAdapter.listPage({
      ...viewer,
      categoryId: 'messages',
      unreadOnly: true,
      fetcher: async () =>
        jsonResponse({
          msgArray: [
            { sender_id: '101', receiver_id: 7, created_at, viewed: false },
            { sender_id: '202', receiver_id: 7, created_at, viewed: true }
          ]
        })
    });
    expect(page.items).toEqual([]);
    expect(page.quality).toBe('partial');
    expect(sourceDiagnosticSummary(page)).toMatchObject({ validCount: 2, filteredCount: 1 });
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
      return nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));
    };

    const first = await load(rows);
    const reordered = await load([...rows].reverse());
    const idsByTitle = (items: typeof first.items) => Object.fromEntries(items.map((item) => [item.title, item.id]));
    const ids = idsByTitle(first.items);
    expect(ids).toEqual({ 主题甲: expect.stringMatching(/\S/), 主题乙: expect.stringMatching(/\S/) });
    expect(ids.主题甲).not.toBe(ids.主题乙);
    expect(idsByTitle(reordered.items)).toEqual(ids);
    expect(Object.values(ids).join(' ')).not.toMatch(/private-actor-[12]/);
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
      return nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));
    };

    const beforeEdit = await load('原主题', '原回复');
    const afterEdit = await load('修改后的主题', '修改后的回复');

    for (const page of [beforeEdit, afterEdit]) {
      expect(page.items).toMatchObject([
        { id: expect.stringMatching(/\S/), target: { type: 'topic-post', topicId: '101', postNumber: 8 } }
      ]);
    }
    expect(afterEdit.items[0].id).toBe(beforeEdit.items[0].id);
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

    const page = await nodeSeekNotificationAdapter.listPage(notificationAccess(fetcher));

    expect(page.items).toEqual([
      expect.objectContaining({
        id: 'message:13',
        kind: 'private-message',
        createdAt: '2026-08-02T12:00:00.000Z',
        actor: expect.objectContaining({ avatarUrl: 'https://www.nodeseek.com/avatar/9.png' })
      }),
      expect.objectContaining({ id: 'reply-to-me:98', kind: 'reply', unread: false, remoteReadId: '12' }),
      expect.objectContaining({
        id: 'at-me:row:11:101:',
        remoteReadId: '11',
        kind: 'mention',
        createdAt: null,
        unread: true
      })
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
      ...viewer,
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
      ...viewer,
      limit: 30
    });

    expect(page.items).toHaveLength(45);
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
  });

  function mention(postId: string, postNumber?: number, id = 'at-me:42') {
    return {
      source: 'nodeseek' as const,
      id,
      kind: 'mention' as const,
      actor: { name: '目标用户' },
      title: '目标主题',
      createdAt: null,
      unread: false,
      target: {
        type: 'topic-post' as const,
        topicId: '703863',
        ...(postNumber ? { postNumber } : {}),
        postId,
        url: 'https://www.nodeseek.com/post-703863-1'
      }
    };
  }

  function mentionFetcher(
    targetPage: number,
    first: unknown[],
    target: unknown[],
    replyCount?: number,
    lastPage = targetPage
  ) {
    const payload = (comments: unknown[], postPage: number) =>
      encodeNodeSeekPostData({
        postId: 703863,
        postPage,
        postPageCount: lastPage,
        title: '目标主题',
        ...(replyCount === undefined ? {} : { replyCount }),
        op: { name: '楼主' },
        comments
      });
    const next = lastPage === 2 ? '<a href="/post-703863-2">2</a>' : '';
    const start = `<script>${payload(first, 1)}</script>${next}`;
    const end = `<script>${payload(target, targetPage)}</script>`;
    return vi.fn(async (input: string) =>
      htmlResponse(new URL(input).pathname.endsWith(`/post-703863-${targetPage}`) ? end : start)
    );
  }

  it.each([1, 11])(
    'rejects an ambiguous notification floor %i but opens the specified comment on that floor (NOTIFY-02)',
    async (floor) => {
      const list = await nodeSeekNotificationAdapter.listPage({
        ...viewer,
        categoryId: 'replies',
        fetcher: async () => jsonResponse({ replyList: [{ id: 7, post_id: 703863, floor_id: floor, viewed: false }] })
      });
      const replies = [
        nodeSeekComment(12, '其他用户', '另一条回复', { floorIndex: floor }),
        nodeSeekComment(13, '目标用户', '目标回复', { floorIndex: floor })
      ];
      const first = [nodeSeekComment(1, '楼主', '正文'), ...(floor === 1 ? replies : [])];
      const access = notificationAccess(mentionFetcher(2, first, replies));
      await expect(nodeSeekNotificationAdapter.loadDetail(list.items[0]!, access)).rejects.toThrow('目标楼层未找到');
      const detail = await nodeSeekNotificationAdapter.loadDetail(mention('13', floor), access);
      expect(detail.contentHtml).toContain('目标回复');
      expect(detail.replyPageHint).toBe(floor === 1 ? 1 : 2);
    }
  );

  it('reuses the first page when the exact comment is present and skips unrelated polls', async () => {
    const fetcher = mentionFetcher(
      2,
      [
        nodeSeekComment(1, '楼主', '主楼 nsapp://vote?id=100'),
        nodeSeekComment(2, '其他用户', '投票 nsapp://vote?id=200', { floorIndex: 1 }),
        nodeSeekComment(13, '目标用户', '首页精确回复', { floorIndex: 2 })
      ],
      []
    );
    const detail = await nodeSeekNotificationAdapter.loadDetail(mention('13'), notificationAccess(fetcher));

    expect(detail.contentHtml).toContain('首页精确回复');
    expect(detail.replyPageHint).toBe(1);
    expect(fetcher.mock.calls.map(([input]) => new URL(input).pathname)).toEqual(['/post-703863-1']);
  });

  it.each([21, 22, undefined])(
    'reads only the opening and the indicated or latest page without a reply count (notification floor %s)',
    async (floor) => {
      const list = await nodeSeekNotificationAdapter.listPage({
        ...viewer,
        categoryId: 'replies',
        fetcher: async () =>
          jsonResponse({ replyList: [{ id: 7, post_id: 703863, comment_id: 31, floor_id: floor, viewed: false }] })
      });
      const fetcher = mentionFetcher(
        3,
        [nodeSeekComment(1, '楼主', '主楼 nsapp://vote?id=100')],
        [
          nodeSeekComment(31, '目标用户', '第三页精确回复', { floorIndex: 21 }),
          nodeSeekComment(32, '其他用户', '投票 nsapp://vote?id=200', { floorIndex: 22 })
        ],
        undefined,
        floor ? 9 : 3
      );
      const detail = await nodeSeekNotificationAdapter.loadDetail(list.items[0]!, notificationAccess(fetcher));

      expect(detail.contentHtml).toContain('第三页精确回复');
      expect(detail.replyPageHint).toBe(3);
      expect(fetcher.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
        '/post-703863-1',
        '/post-703863-3'
      ]);
    }
  );

  it('continues a long notification lookup only after a fresh user request and keeps its original topic', async () => {
    const pages: number[] = [];
    const fetcher = async (input: string) => {
      const page = Number(new URL(input).pathname.split('-').at(-1));
      pages.push(page);
      const comments = [nodeSeekComment(500 + page, 'bob', 'Reply ' + page, { floorIndex: 10 * (page - 1) + 1 })];
      if (page === 1) comments.unshift(nodeSeekComment(1, 'op', 'Opening', { floorIndex: 0 }));
      if (page === 9) comments.push(nodeSeekComment(600, 'alice', 'Poll nsapp://vote?id=300', { floorIndex: 82 }));
      return htmlResponse(
        '<script>' +
          encodeNodeSeekPostData({ postId: 52, title: 'Original topic', postPage: page, postPageCount: 14, comments }) +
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
    const access = notificationAccess(fetcher);
    const partial = await nodeSeekNotificationAdapter
      .loadDetail(item, access)
      .catch((error: import('@/domain/forum/replySearchContinuation').NodeSeekNotificationSearchIncomplete) => error);
    expect(partial).toMatchObject({ cursor: { topicId: '52', commentId: 509 } });
    expect(pages).toEqual([1, 14, 2, 3, 4, 5, 6, 7]);
    if (!('cursor' in partial)) throw new Error('Expected continuation');
    const firstReadCount = pages.length;
    await expect(
      nodeSeekNotificationAdapter.loadDetail(item, { ...access, identityKey: 'nodeseek:8', nodeSeekScan: partial })
    ).rejects.toThrow();
    expect(pages).toHaveLength(firstReadCount);
    const result = await nodeSeekNotificationAdapter.loadDetail(item, { ...access, nodeSeekScan: partial });
    expect(result).toMatchObject({
      title: 'Original topic',
      contentHtml: expect.stringContaining('Reply 9'),
      replyPageHint: 9
    });
    expect(pages.slice(firstReadCount)).toEqual([8, 9]);
  });

  it.each([
    [{}, false],
    [{ success: true }, true]
  ] as const)(
    'requires a positive NodeSeek receipt before confirming a single notification: %j',
    async (receipt, confirmed) => {
      const item = informationNotification({
        source: 'nodeseek',
        id: 'at-me:11',
        kind: 'mention',
        actor: { name: 'Alice' },
        title: 'Topic',
        unread: true,
        remoteGroup: 'at-me',
        remoteReadId: '11'
      });
      const result = await nodeSeekNotificationAdapter.markRead(
        item,
        { notification: item, title: item.title },
        {
          fetcher: async () => jsonResponse(receipt),
          ...viewer
        }
      );
      expect(result.confirmed).toBe(confirmed);
    }
  );

  it('marks mention and reply rows with the exact endpoint field names', async () => {
    const fetcher = vi.fn<Fetcher>(async () => jsonResponse({ success: true }));
    const access = notificationAccess(fetcher);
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

    expect(fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.method, init?.body])).toEqual([
      ['/api/notification/at-me/markViewed', 'POST', JSON.stringify({ atMe: [11] })],
      ['/api/notification/reply-to-me/markViewed', 'POST', JSON.stringify({ replys: [12] })]
    ]);
  });

  it.each(['notification-list', 'user-profile'] as const)(
    'loads rich private messages from %s and marks only the exact unread incoming message ids',
    async (origin) => {
      const fetcher = vi.fn<Fetcher>(async (url) => {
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
      const access = notificationAccess(fetcher);

      const detail = await nodeSeekNotificationAdapter.loadDetail(item, access);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0][1]?.method).toBeUndefined();
      fetcher.mockClear();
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
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        'https://www.nodeseek.com/api/notification/message/markViewed',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ messages: [20] }) })
      );
      fetcher.mockClear();
      await expect(
        nodeSeekNotificationAdapter.markRead(item, { ...detail, unreadMessageIds: [] }, access)
      ).resolves.toMatchObject({ confirmed: false });
      await expect(
        nodeSeekNotificationAdapter.markRead(item, { ...detail, unreadMessageIds: ['invalid'] }, access)
      ).resolves.toMatchObject({ confirmed: false });
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('keeps unsafe unread IDs unresolved and sends only exact message IDs', async () => {
    const ids = ['9007199254740993', '0', String(Number.MAX_SAFE_INTEGER)];
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          msgArray: ids.map((id) => ({ id, sender_id: '23042', content: 'text', viewed: false }))
        })
      )
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    const item = privateConversation('23042', 'user');
    const access = notificationAccess(fetcher);
    const detail = await nodeSeekNotificationAdapter.loadDetail(item, access);
    expect(detail.unreadMessageIds).toEqual([ids[2]]);
    expect(detail.unknownReadMessageIds).toEqual(ids.slice(0, 2));
    await nodeSeekNotificationAdapter.markRead(item, detail, access);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ messages: [Number.MAX_SAFE_INTEGER] });
  });

  it.each(['', '0', '9007199254740993', '9'.repeat(400)])(
    'refuses a mixed read request with invalid ID (case %#)',
    async (id) => {
      const fetcher = vi.fn<Fetcher>(async () => jsonResponse({ success: true }));
      const item = privateConversation('23042', 'user');
      const detail = { notification: item, title: '', unreadMessageIds: ['1', id] };
      await expect(
        nodeSeekNotificationAdapter.markRead(item, detail, notificationAccess(fetcher))
      ).resolves.toMatchObject({ confirmed: false });
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('serializes the exact NodeSeek receiver UID as a number', async () => {
    let wireBody: Record<string, unknown> | undefined;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      wireBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(typeof wireBody.receiverUid === 'number' ? { success: true } : { success: false });
    });
    const item = privateConversation('51153', 'KongB');

    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '    **你好**  \n', notificationAccess(fetcher))
    ).resolves.toEqual({ kind: 'confirmed' as const });
    expect(wireBody).toEqual({ receiverUid: 51153, content: '    **你好**  \n', markdown: true });
    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '  \n', notificationAccess(fetcher))
    ).rejects.toThrow('请输入回复内容');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).pathname).toBe('/api/notification/message/send');
  });

  it('reads a first conversation without creating or marking a message and surfaces a rejected read', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true, msgArray: [], talkTo: { uid: 23042 } }));
    const item = privateConversation('23042', '收件人', 'conversation:23042');
    const access = notificationAccess(fetcher);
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
      const item = privateConversation(conversationId, '对方');

      await expect(
        nodeSeekNotificationAdapter.replyToConversation(item, '内容', notificationAccess(fetcher))
      ).rejects.toThrow('NodeSeek 私信会话标识不正确');
      await expect(nodeSeekNotificationAdapter.loadDetail(item, notificationAccess(fetcher))).rejects.toThrow(
        'NodeSeek 私信会话标识不正确'
      );
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('preserves an explicit private reply refusal after one send', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: false, message: '拒绝私信' }));
    const item = privateConversation('51153', 'KongB');
    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '内容', notificationAccess(fetcher))
    ).rejects.toMatchObject({ serverRejected: true, message: '拒绝私信' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not confirm an ambiguous NodeSeek send response', async () => {
    const fetcher = vi.fn(async () => jsonResponse({}));
    const item = privateConversation('51153', 'KongB');

    await expect(
      nodeSeekNotificationAdapter.replyToConversation(item, '内容', notificationAccess(fetcher))
    ).resolves.toEqual({ kind: 'unconfirmed' as const, message: 'NodeSeek 未确认私信已发送' });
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

      await expect(nodeSeekNotificationAdapter.markAllRead(notificationAccess(fetcher))).resolves.toEqual({
        confirmed: false,
        message: 'NodeSeek 未确认全部消息已读，请刷新核对原站状态'
      });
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

    await expect(nodeSeekNotificationAdapter.markAllRead(notificationAccess(fetcher))).rejects.toMatchObject({
      status
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reads the three unread counters and marks all three groups through their real endpoints', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => {
      return new URL(url).pathname.endsWith('/unread-count')
        ? jsonResponse({ reply: 2, atMe: 1, message: 3 })
        : jsonResponse({ success: true });
    });
    const access = notificationAccess(fetcher);

    await expect(nodeSeekNotificationAdapter.readUnreadSnapshot(access)).resolves.toMatchObject({
      total: 6
    });
    await expect(nodeSeekNotificationAdapter.markAllRead(access)).resolves.toEqual({ confirmed: true });

    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts.map(([url]) => new URL(url).pathname + new URL(url).search)).toEqual([
      '/api/notification/at-me/markViewed?all=true',
      '/api/notification/reply-to-me/markViewed?all=true',
      '/api/notification/message/markViewed?all=true'
    ]);
    for (const [, init] of posts) {
      expect(init?.body).toBeUndefined();
      expect(init?.headers).not.toHaveProperty('content-type');
      expect(init?.headers).not.toHaveProperty('x-csrf-challenge');
    }
  });
});
