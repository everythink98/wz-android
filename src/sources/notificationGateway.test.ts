import { captureDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../tests/helpers/uploadReceipt';
import { describe, expect, it, vi } from 'vitest';

import type { NotificationAdapter, NotificationAdapterAccess } from './notificationAdapter';
import type { ForumNotification } from '@/domain/notifications/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { createNotificationGateway as createProductionNotificationGateway } from './notificationGateway';

type GatewayOptions = Parameters<typeof createProductionNotificationGateway>[0];

vi.mock('@/platform/media/prepareUploadImage', () => ({
  prepareUploadImage: vi.fn(async (file) => ({
    file: { ...file, uri: 'file:///converted.webp', name: 'image.webp', mimeType: 'image/webp' },
    cleanup: vi.fn()
  }))
}));
vi.mock('@/sources/linuxdo/imageUpload', () => ({
  loadLinuxDoUploadRules: async () => ({ allowedExtensions: ['png'], maxImageBytes: 4 * 1024 * 1024 }),
  prepareLinuxDoUploadImage: vi.fn(async (file: unknown) => ({ file, cleanup: () => undefined }))
}));
vi.mock('@/platform/media/boundedUploadImage', () => ({
  validateUploadArtifact: () => 128
}));

function createNotificationGateway(
  options: Omit<GatewayOptions, 'privateAccessAllowed' | 'sourceAllowed'> &
    Partial<Pick<GatewayOptions, 'privateAccessAllowed' | 'sourceAllowed'>>
) {
  return createProductionNotificationGateway({
    ...options,
    readAccess: async (source) => {
      const access = await options.readAccess(source);
      if (!access?.fetcher) return access;
      const fetcher = access.fetcher;
      return {
        ...access,
        fetcher: async (url, init) => {
          const response = await fetcher(url, init);
          return init?.method === 'POST' && /\/(?:uploads\.json|api\/upload|upload\.php|uploadmt)$/.test(url)
            ? mockUploadReceipt(response, url)
            : response;
        }
      };
    },
    privateAccessAllowed: options.privateAccessAllowed || (() => true),
    sourceAllowed: options.sourceAllowed || (() => true)
  });
}

function adapter(result: 'ok' | 'fail'): NotificationAdapter {
  return {
    getCategories: vi.fn(async () => [{ id: 'all', label: '全部' }]),
    listPage: vi.fn(async (options) => {
      if (result === 'fail') throw new Error('source unavailable');
      const source = options.identityKey.split(':')[0] as NotificationSource;
      return {
        quality: 'complete' as const,
        items: [
          {
            source,
            id: `${source}-1`,
            kind: 'system' as const,
            actor: { name: source },
            title: source,
            createdAt: null,
            unread: true,
            target: { type: 'information' as const }
          }
        ],
        cursor: null,
        hasMore: false
      };
    }),
    readUnreadSnapshot: vi.fn(async () => ({ total: 1, checkedAt: '2026-08-03T00:00:00Z' })),
    loadDetail: vi.fn(async (item) => ({ notification: item, title: item.title })),
    replyToConversation: vi.fn(async () => ({ confirmed: true })),
    markRead: vi.fn(async () => ({ confirmed: true }))
  };
}

describe('notification gateway', () => {
  const historyItem: ForumNotification = {
    source: 'linuxdo',
    id: 'pm:201',
    kind: 'private-message',
    actor: { name: 'PRIVATE_SENDER' },
    title: 'PRIVATE_TITLE',
    createdAt: null,
    unread: false,
    target: { type: 'private-conversation', conversationId: '201' }
  };
  function privateReplyTopic(id: number) {
    return { id, archetype: 'private_message', details: { can_create_post: true } };
  }
  function historyMetadata() {
    return {
      id: 201,
      title: 'PRIVATE_TITLE',
      archetype: 'private_message',
      posts_count: 4,
      created_at: '2026-10-01T00:00:00Z',
      post_stream: { stream: [1, 2, 3, 4], posts: [] }
    };
  }

  it('reads only one private history batch through the guarded gateway without recording its body', async () => {
    const fetcher = vi.fn(async (url: string) =>
      Response.json(
        new URL(url).pathname.endsWith('/posts.json')
          ? {
              post_stream: {
                posts: [1, 2, 3].map((id) => ({ id, post_number: id, username: 'bob', cooked: '<p>PRIVATE_BODY</p>' }))
              }
            }
          : historyMetadata()
      )
    );
    const gateway = createNotificationGateway({
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    const recordedEvents = captureDiagnosticEvents();
    try {
      await expect(gateway.loadEarlierMessages(historyItem, '4', 'linuxdo:7')).resolves.toMatchObject({
        olderCursor: null,
        messages: [{ id: '1' }, { id: '2' }, { id: '3' }]
      });
    } finally {
      setDiagnosticWriter(null);
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(recordedEvents)).not.toMatch(/PRIVATE_|post_ids|bob/);
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: 'notification-history',
        phase: 'finish',
        outcome: 'success',
        itemCount: 3
      })
    );
  });

  it.each(['identity', 'disabled', 'aborted'] as const)(
    'stops the next history request after %s changes during metadata loading',
    async (change) => {
      let allowed = true;
      const controller = new AbortController();
      const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
        prepareRequestToSend(init);
        if (change === 'aborted') controller.abort();
        else allowed = false;
        return Response.json(historyMetadata());
      });
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher }),
        sourceAllowed: () => change !== 'disabled' || allowed,
        privateAccessAllowed: () => change !== 'identity' || allowed
      });
      await expect(
        gateway.loadEarlierMessages(historyItem, '4', 'linuxdo:7', controller.signal)
      ).rejects.toBeInstanceOf(Error);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('does not invent earlier-message pagination for a source without that protocol', async () => {
    const fetcher = vi.fn();
    const gateway = createNotificationGateway({
      readAccess: () => ({ identityKey: 'nodeseek:7', userId: '7', fetcher })
    });
    await expect(
      gateway.loadEarlierMessages({ ...historyItem, source: 'nodeseek' }, '4', 'nodeseek:7')
    ).rejects.toThrow('历史分页');
    expect(fetcher).not.toHaveBeenCalled();
  });
  const announcement: ForumNotification = {
    source: 'linuxdo',
    id: 'notice:41',
    kind: 'system',
    actor: { name: 'PRIVATE_ACTOR' },
    title: 'PRIVATE_TITLE',
    createdAt: null,
    unread: false,
    target: { type: 'topic-post', topicId: '293017', postId: '777', url: 'https://linux.do/t/topic/293017' }
  };
  const policy: DiscoursePostPolicy = {
    postId: '777',
    version: '2604181600',
    acceptLabel: 'PRIVATE_ACCEPT_LABEL',
    revokeLabel: 'PRIVATE_REVOKE_LABEL',
    accepted: false,
    revoked: false,
    canAccept: true,
    canRevoke: false
  };

  it('confirms a policy independently of notification read and records only bounded diagnostic state', async () => {
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
      Response.json(new URL(url).pathname === '/session/csrf' ? { csrf: 'PRIVATE_CSRF' } : { success: 'OK' })
    );
    const gateway = createNotificationGateway({
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    const recordedEvents = captureDiagnosticEvents();
    try {
      await expect(gateway.setPolicyAcceptance(announcement, policy, true, 'linuxdo:7')).resolves.toEqual({
        confirmed: true
      });
    } finally {
      setDiagnosticWriter(null);
    }
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.method || 'GET', init?.body])).toEqual(
      [
        ['/session/csrf', 'GET', undefined],
        ['/policy/accept', 'PUT', 'post_id=777']
      ]
    );
    expect(JSON.stringify(recordedEvents)).not.toMatch(/PRIVATE_|293017|2604181600/);
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: 'notification-policy',
        phase: 'finish',
        outcome: 'success',
        isConfirmed: true
      })
    );
  });

  it.each(['identity', 'disabled', 'aborted', 'policy version'] as const)(
    'blocks policy writes if %s changes during CSRF preparation',
    async (change) => {
      let allowed = true;
      const controller = new AbortController();
      const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
        prepareRequestToSend(init);
        if (change === 'aborted') controller.abort();
        else allowed = false;
        return Response.json({ csrf: 'fixture' });
      });
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher }),
        sourceAllowed: () => (change === 'disabled' ? allowed : true),
        privateAccessAllowed: () => (change === 'identity' ? allowed : true)
      });
      const assertPolicyCurrent = () => {
        if (change === 'policy version' && !allowed) throw new Error('公告状态已变化，请刷新后重试');
      };
      await expect(
        gateway.setPolicyAcceptance(announcement, policy, true, 'linuxdo:7', controller.signal, assertPolicyCurrent)
      ).rejects.toBeInstanceOf(Error);
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/session/csrf']);
    }
  );

  it('rejects a policy from another post before any transport', async () => {
    const fetcher = vi.fn();
    const gateway = createNotificationGateway({
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    await expect(
      gateway.setPolicyAcceptance(announcement, { ...policy, postId: '778' }, true, 'linuxdo:7')
    ).rejects.toThrow('公告');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(notificationSources)('tracks only the dispatched private-reply POST for %s', async (source) => {
    const dispatchState = { mayHaveSent: false };
    let stopBeforeDispatch = true;
    const writes = vi.fn();
    const fetcher: Fetcher = async (url, init) => {
      if (init?.method !== 'POST') {
        prepareRequestToSend(init);
        expect(dispatchState.mayHaveSent).toBe(false);
        if (url.endsWith('/t/9.json')) return Response.json(privateReplyTopic(9));
        return source === 'yaohuo'
          ? new Response(
              '<form action="/bbs/messagelist_add.aspx" method="post">' +
                '<input type="hidden" name="action" value="add" />' +
                '<input type="hidden" name="toid" value="9" />' +
                '<input type="hidden" name="touseridlist" value="9" />' +
                '<textarea name="content"></textarea></form>'
            )
          : Response.json({ csrf: 'fixture' });
      }
      if (stopBeforeDispatch) throw new Error('transport preparation failed');
      prepareRequestToSend(init);
      writes();
      return source === 'yaohuo' ? new Response('<div>无法确定结果</div>') : Response.json({});
    };
    const gateway = createNotificationGateway({
      readAccess: () => ({ identityKey: `${source}:7`, userId: '7', fetcher })
    });
    const item: ForumNotification = {
      source,
      id: 'message:9',
      kind: 'private-message',
      actor: { name: 'Bob', id: '9' },
      title: 'Private message',
      createdAt: null,
      unread: false,
      target:
        source === 'yaohuo'
          ? { type: 'message-detail', messageId: '9', url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?id=9' }
          : { type: 'private-conversation', conversationId: '9' }
    };
    await expect(gateway.replyToConversation(item, 'fixture', `${source}:7`, undefined, dispatchState)).rejects.toThrow(
      'transport preparation failed'
    );
    expect(dispatchState.mayHaveSent).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    stopBeforeDispatch = false;
    await expect(
      gateway.replyToConversation(item, 'fixture', `${source}:7`, undefined, dispatchState)
    ).resolves.toMatchObject({
      confirmed: false
    });
    expect(dispatchState.mayHaveSent).toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nodeseek', 'mark-read', ['/api/notification/message/markViewed'], 'access'],
    ['nodeseek', 'mark-read', ['/api/notification/message/markViewed'], 'session'],
    [
      'nodeseek',
      'mark-all-read',
      [
        '/api/notification/at-me/markViewed',
        '/api/notification/reply-to-me/markViewed',
        '/api/notification/message/markViewed'
      ],
      'access'
    ],
    ['linuxdo', 'mark-all-read', ['/notifications/mark-read'], 'access'],
    ['nodeseek', 'upload', ['/api/upload'], 'access'],
    ['linuxdo', 'upload', ['/uploads.json'], 'access'],
    ['yaohuo', 'reply', ['/bbs/messagelist_add.aspx'], 'access']
  ] as const)(
    'rechecks %s %s to %j after transport preparation when %s changes',
    async (source, operation, expectedPaths, change) => {
      const preparing = Promise.withResolvers<void>();
      const prepared = Promise.withResolvers<void>();
      let current = true;
      let epoch = 0;
      const transport = vi.fn<Fetcher>(async () =>
        source === 'yaohuo'
          ? new Response('<div class="tip">发送信息成功！</div>')
          : Response.json(
              operation === 'upload'
                ? { url: 'https://img.example/image.png', short_url: '/uploads/image.png' }
                : { success: true }
            )
      );
      const fetcher: Fetcher = async (url, init) => {
        if (!init?.method || init.method === 'GET') {
          if (url.endsWith('/t/9.json')) return Response.json(privateReplyTopic(9));
          return source === 'yaohuo'
            ? new Response(
                '<form action="/bbs/messagelist_add.aspx" method="post">' +
                  '<input type="hidden" name="action" value="add" />' +
                  '<input type="hidden" name="toid" value="9" />' +
                  '<input type="hidden" name="touseridlist" value="9" />' +
                  '<textarea name="content"></textarea></form>'
              )
            : Response.json({ csrf: 'fixture' });
        }
        preparing.resolve();
        await prepared.promise;
        return transport(url, prepareRequestToSend(init));
      };
      const onSessionExpired = vi.fn();
      const gateway = createNotificationGateway({
        onSessionExpired,
        privateAccessAllowed: () => current,
        requestSessionEpoch: () => epoch,
        readAccess: () => ({ identityKey: `${source}:7`, userId: '7', fetcher })
      });
      const item: ForumNotification = {
        source,
        id: 'message:9',
        kind: 'private-message',
        actor: { name: 'Bob', id: '9' },
        title: 'Private message',
        createdAt: null,
        unread: true,
        remoteGroup: 'message',
        target:
          source === 'yaohuo'
            ? { type: 'message-detail', messageId: '9', url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?id=9' }
            : { type: 'private-conversation', conversationId: '9' }
      };
      const run = () => {
        const identityKey = `${source}:7`;
        if (operation === 'upload')
          return gateway.uploadReplyImage(source, {
            expectedIdentityKey: identityKey,
            privateConversationId: '9',
            file: { uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png' },
            nodeImageApiKey: 'fixture'
          });
        if (operation === 'reply') return gateway.replyToConversation(item, 'fixture', identityKey);
        if (operation === 'mark-all-read') return gateway.markAllRead(source, identityKey);
        return gateway.markRead(item, { notification: item, title: item.title, unreadMessageIds: ['9'] }, identityKey);
      };
      const request = run();
      const rejected = expect(request).rejects.toMatchObject({ reason: 'private-access-stale' });
      try {
        await preparing.promise;
        if (change === 'session') epoch++;
        else current = false;
        prepared.resolve();
        await rejected;
        expect(transport).not.toHaveBeenCalled();
        expect(onSessionExpired).not.toHaveBeenCalled();

        current = true;
        await expect(run()).resolves.toMatchObject(
          operation === 'upload' ? { markup: expect.stringContaining('image.png') } : { confirmed: true }
        );
        expect(transport.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(expectedPaths);
        for (const [, init] of transport.mock.calls)
          expect(Object.getOwnPropertySymbols(init ?? {}).map(String)).not.toContain('Symbol(wz.requestBeforeSend)');
      } finally {
        prepared.resolve();
        await request.catch(() => undefined);
      }
    }
  );

  it('discards a completed aggregate child when its session changes while another source is pending', async () => {
    const nodeseek = adapter('ok');
    const linuxdo = adapter('ok');
    const delayed = Promise.withResolvers<void>();
    const linuxdoResponse = linuxdo.listPage;
    linuxdo.listPage = vi.fn(async (access) => {
      await delayed.promise;
      return linuxdoResponse(access);
    });
    let epoch = 0;
    const gateway = createNotificationGateway({
      adapters: { nodeseek, linuxdo, yaohuo: adapter('ok') },
      readAccess: (source) => ({ identityKey: `${source}:7`, userId: '7' }),
      requestSessionEpoch: (source) => (source === 'nodeseek' ? epoch : 0)
    });
    const request = gateway.listAllPage({ sources: ['nodeseek', 'linuxdo'] });
    try {
      await vi.waitFor(() => expect(nodeseek.listPage).toHaveBeenCalledTimes(1));
      epoch++;
      delayed.resolve();
      const page = await request;
      expect(page.items.map((item) => item.source)).toEqual(['linuxdo']);
      expect(page.errors.nodeseek).toMatchObject({ reason: 'private-access-stale' });
    } finally {
      delayed.resolve();
      await request;
    }
  });

  it('returns valid partial items with a retryable source error and isolates invalid source pages', async () => {
    const partial = adapter('ok');
    const invalid = adapter('ok');
    const normalPage = await partial.listPage({ identityKey: 'nodeseek:user', userId: 'user' });
    partial.listPage = vi.fn(async () => ({ ...normalPage, quality: 'partial' as const }));
    invalid.listPage = vi.fn(async () => ({ items: [], cursor: null, hasMore: false, quality: 'invalid' as const }));
    const gateway = createNotificationGateway({
      adapters: { nodeseek: partial, linuxdo: invalid, yaohuo: adapter('ok') },
      readAccess: async (source) => ({ identityKey: `${source}:user`, userId: 'user' })
    });
    const result = await gateway.listAllPage({ sources: ['nodeseek', 'linuxdo'] });
    expect(result.items).toEqual(normalPage.items);
    expect(result.qualities).toEqual({ nodeseek: 'partial', linuxdo: 'invalid' });
    expect(result.errors).toMatchObject({
      nodeseek: { kind: 'ordinary', retryable: true },
      linuxdo: { kind: 'ordinary', retryable: true }
    });
    expect(result.hasMore).toBe(false);
  });

  it('degrades a repeated page cursor into a retryable partial result', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async () => ({
      items: [],
      cursor: '2',
      hasMore: true,
      quality: 'complete' as const
    }));
    const gateway = createNotificationGateway({
      adapters: { nodeseek: sourceAdapter, linuxdo: adapter('ok'), yaohuo: adapter('ok') },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });
    await expect(gateway.listPage('nodeseek', { cursor: '2' })).resolves.toMatchObject({
      quality: 'partial',
      hasMore: false,
      cursor: null
    });
  });

  it('records changed private access as stale rather than a new login failure', async () => {
    const gateway = createNotificationGateway({
      adapters: { nodeseek: adapter('ok'), linuxdo: adapter('ok'), yaohuo: adapter('ok') },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' }),
      privateAccessAllowed: () => false
    });
    const recordedEvents = captureDiagnosticEvents();
    try {
      await expect(gateway.listPage('nodeseek')).rejects.toMatchObject({ reason: 'private-access-stale' });
    } finally {
      setDiagnosticWriter(null);
    }
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({ phase: 'finish', outcome: 'stale', reason: 'stale' })
    );
  });
  it('expires the captured notification epoch only for raw HTTP 401', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async (options) => {
      await options.fetcher?.('https://www.nodeseek.com/notification');
      return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
    });
    const transport = vi
      .fn<NonNullable<NotificationAdapterAccess['fetcher']>>()
      .mockResolvedValueOnce(new Response('<html>login</html>', { status: 401 }))
      .mockResolvedValueOnce(new Response('<html>forbidden</html>', { status: 403 }));
    const onSessionExpired = vi.fn();
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      onSessionExpired,
      readAccess: async () => ({ fetcher: transport, identityKey: 'nodeseek:42', userId: '42' }),
      requestSessionEpoch: () => 9
    });

    await expect(gateway.listPage('nodeseek')).rejects.toMatchObject({ reason: 'http-401', status: 401 });
    expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', 9);

    await expect(gateway.listPage('nodeseek')).resolves.toMatchObject({ items: [] });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('allows a private read to stop waiting without interrupting the account recheck', async () => {
    const recheck = Promise.withResolvers<boolean>();
    const requestAccountRecheck = vi.fn(() => recheck.promise);
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValue(new Response(null));
    const linuxdo = adapter('ok');
    linuxdo.readUnreadSnapshot = async ({ fetcher: transport }) => {
      await transport?.('https://linux.do/notifications.json');
      return { total: 0, checkedAt: '2026-08-03T00:00:00Z' };
    };
    const gateway = createNotificationGateway({
      adapters: { linuxdo, nodeseek: adapter('ok'), yaohuo: adapter('ok') },
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher }),
      requestAccountRecheck
    });
    const controller = new AbortController();
    const read = gateway.readUnreadSnapshot('linuxdo', { signal: controller.signal });
    let canceled = false;
    void read.catch(() => {
      canceled = true;
    });
    try {
      await vi.waitFor(() => expect(requestAccountRecheck).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(() => expect(canceled).toBe(true), { timeout: 200 });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      recheck.resolve(true);
      await read.catch(() => undefined);
    }
  });

  it('ends a body-only LINUX DO verification response without retrying the private read or probing the account', async () => {
    const requestAccountRecheck = vi.fn(async () => true);
    const fetcher = vi.fn(
      async () =>
        new Response('<title>Just a moment...</title>', { status: 401, headers: { 'content-type': 'text/html' } })
    );
    const gateway = createNotificationGateway({
      requestAccountRecheck,
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    await expect(gateway.listPage('linuxdo')).rejects.toMatchObject({ reason: 'cloudflare' });
    expect(requestAccountRecheck).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404])('requests account reconciliation for an explicit login-required HTTP %s', async (status) => {
    const requestAccountRecheck = vi.fn();
    const onSessionExpired = vi.fn();
    const gateway = createNotificationGateway({
      requestAccountRecheck,
      onSessionExpired,
      readAccess: () => ({
        identityKey: 'linuxdo:7',
        userId: '7',
        fetcher: async () => new Response('{"errors":["您需要登录才能执行此操作。"]}', { status })
      }),
      requestSessionEpoch: () => 9
    });
    await expect(gateway.listPage('linuxdo')).rejects.toMatchObject({
      reason: 'account-recheck-required',
      kind: 'login-required',
      status
    });
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(requestAccountRecheck).toHaveBeenCalledWith('linuxdo', 9, expect.any(String));
  });

  it.each(['list', 'unread'] as const)(
    'rechecks the captured NodeSeek account after an own-user %s failure',
    async (entry) => {
      const requestAccountRecheck = vi.fn();
      const onSessionExpired = vi.fn();
      const fetcher = vi.fn(async () => new Response('{"error":"USER NOT FOUND"}', { status: 500 }));
      const gateway = createNotificationGateway({
        requestAccountRecheck,
        onSessionExpired,
        requestSessionEpoch: () => 9,
        readAccess: () => ({ identityKey: 'nodeseek:7', userId: '7', fetcher })
      });
      await expect(
        entry === 'list'
          ? gateway.listPage('nodeseek', { categoryId: 'mentions' })
          : gateway.readUnreadSnapshot('nodeseek')
      ).rejects.toMatchObject({
        reason: 'account-recheck-required',
        kind: 'login-required',
        status: 500
      });
      expect(requestAccountRecheck).toHaveBeenCalledExactlyOnceWith('nodeseek', 9, expect.any(String));
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('reports authentication loss from every guarded LinuxDo notification consumer without replaying writes', async () => {
    const operations: ((gateway: ReturnType<typeof createNotificationGateway>) => Promise<unknown>)[] = [
      (gateway) => gateway.getCategories('linuxdo', 'linuxdo:7'),
      (gateway) => gateway.readUnreadSnapshot('linuxdo'),
      (gateway) => gateway.loadDetail(historyItem, 'linuxdo:7'),
      (gateway) => gateway.loadEarlierMessages(historyItem, '2', 'linuxdo:7'),
      (gateway) => gateway.setPolicyAcceptance(announcement, policy, true, 'linuxdo:7'),
      (gateway) =>
        gateway.markRead(
          { ...announcement, remoteReadId: '1' },
          { notification: announcement, title: announcement.title },
          'linuxdo:7'
        ),
      (gateway) => gateway.markAllRead('linuxdo', 'linuxdo:7'),
      (gateway) => gateway.replyToConversation(historyItem, 'draft', 'linuxdo:7'),
      (gateway) =>
        gateway.uploadReplyImage('linuxdo', {
          expectedIdentityKey: 'linuxdo:7',
          privateConversationId: '201',
          file: { uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png' }
        }),
      (gateway) => gateway.resolveLinuxDoUpload('upload://image.png', 'linuxdo:7'),
      (gateway) => gateway.loadLinuxDoPollCapabilities('linuxdo:7'),
      (gateway) => gateway.loadLinuxDoTemplates('linuxdo:7'),
      (gateway) => gateway.recordLinuxDoTemplateUse('7', 'linuxdo:7')
    ];
    for (const run of operations) {
      const requestAccountRecheck = vi.fn();
      const fetcher = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response('{"errors":["您需要登录才能执行此操作。"]}', { status: 404 })
      );
      const gateway = createNotificationGateway({
        requestAccountRecheck,
        requestSessionEpoch: () => 9,
        readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', username: 'alice', fetcher })
      });
      await expect(run(gateway)).rejects.toMatchObject({ reason: 'account-recheck-required' });
      expect(requestAccountRecheck).toHaveBeenCalledExactlyOnceWith('linuxdo', 9, expect.any(String));
      expect(new Set(fetcher.mock.calls.map(([url, init]) => `${init?.method || 'GET'} ${url}`)).size).toBe(
        fetcher.mock.calls.length
      );
    }
  });

  it.each([
    [404, '{"errors":["页面不存在"]}'],
    [403, '{"errors":["您无权执行此操作"]}'],
    [403, '<title>Just a moment...</title>']
  ])('does not expire or reconcile an unrelated HTTP %s response with body %s', async (status, body) => {
    const requestAccountRecheck = vi.fn();
    const onSessionExpired = vi.fn();
    const gateway = createNotificationGateway({
      requestAccountRecheck,
      onSessionExpired,
      readAccess: () => ({
        identityKey: 'linuxdo:7',
        userId: '7',
        fetcher: async () => new Response(body, { status: Number(status) })
      })
    });
    await expect(gateway.listPage('linuxdo')).rejects.toBeInstanceOf(Error);
    expect(requestAccountRecheck).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it.each(['success', 'http-401'] as const)(
    'drops credentials prepared across a session change and only handles the current %s',
    async (result) => {
      const access = Promise.withResolvers<NotificationAdapterAccess>();
      const readAccess = vi.fn(() => access.promise);
      const onSessionExpired = vi.fn();
      let epoch = 9;
      const sourceAdapter = adapter('ok');
      sourceAdapter.listPage = vi.fn<NotificationAdapter['listPage']>(async (options) => {
        await options.fetcher?.('https://www.nodeseek.com/notification');
        return { quality: 'complete', items: [], cursor: null, hasMore: false };
      });
      const gateway = createNotificationGateway({
        adapters: { nodeseek: sourceAdapter, linuxdo: adapter('ok'), yaohuo: adapter('ok') },
        onSessionExpired,
        readAccess,
        requestSessionEpoch: () => epoch
      });
      const request = gateway.listPage('nodeseek');
      const stale = expect(request).rejects.toMatchObject({ reason: 'private-access-stale' });
      await vi.waitFor(() => expect(readAccess).toHaveBeenCalledTimes(1));
      epoch = 10;
      access.resolve({
        identityKey: 'nodeseek:42',
        userId: '42',
        fetcher: async () => new Response('', { status: result === 'http-401' ? 401 : 200 })
      });
      await stale;
      expect(sourceAdapter.listPage).not.toHaveBeenCalled();
      expect(onSessionExpired).not.toHaveBeenCalled();

      const active = gateway.listPage('nodeseek');
      if (result === 'http-401') {
        await expect(active).rejects.toMatchObject({ reason: 'http-401' });
        expect(onSessionExpired).toHaveBeenCalledExactlyOnceWith('nodeseek', 10);
      } else {
        await expect(active).resolves.toMatchObject({ items: [] });
        expect(onSessionExpired).not.toHaveBeenCalled();
      }
      expect(sourceAdapter.listPage).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['epoch', 'identity', 'disabled', 'aborted'] as const)(
    'ignores an authentication failure when its %s changes in flight',
    async (change) => {
      const controller = new AbortController();
      let current = true;
      const requestAccountRecheck = vi.fn();
      const onSessionExpired = vi.fn();
      const gateway = createNotificationGateway({
        requestAccountRecheck,
        onSessionExpired,
        requestSessionEpoch: () => (current || change !== 'epoch' ? 9 : 10),
        sourceAllowed: () => current || change !== 'disabled',
        privateAccessAllowed: () => current || change !== 'identity',
        readAccess: () => ({
          identityKey: 'linuxdo:7',
          userId: '7',
          fetcher: async () => {
            current = false;
            if (change === 'aborted') controller.abort();
            return new Response('{"errors":["您需要登录才能执行此操作。"]}', { status: 404 });
          }
        })
      });
      await expect(gateway.listPage('linuxdo', { signal: controller.signal })).rejects.toBeInstanceOf(Error);
      expect(requestAccountRecheck).not.toHaveBeenCalled();
      expect(onSessionExpired).not.toHaveBeenCalled();
    }
  );

  it('rejects queued notification actions from an earlier login before reading the same account again', async () => {
    const readAccess = vi.fn(() => {
      throw new Error('stale action');
    });
    const gateway = createNotificationGateway({
      readAccess,
      privateAccessAllowed: () => true,
      requestSessionEpoch: () => 2,
      sourceAllowed: () => true
    });
    const stale = { reason: 'private-access-stale' };
    await expect(gateway.markAllRead('nodeseek', 'nodeseek:1', undefined, 1)).rejects.toMatchObject(stale);
    await expect(gateway.loadLaterMessages(historyItem, '2', 'linuxdo:7', undefined, 1)).rejects.toMatchObject(stale);
    await expect(
      gateway.setPolicyAcceptance(announcement, policy, true, 'linuxdo:7', undefined, undefined, 1)
    ).rejects.toMatchObject(stale);
    expect(readAccess).not.toHaveBeenCalled();
  });

  it('rejects every direct source operation before access or adapter work when the source is disabled', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.markAllRead = vi.fn(async () => ({ confirmed: true }));
    const transport = vi.fn(
      async () =>
        new Response(JSON.stringify({ url: 'https://img.example/node.png' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    const readAccess = vi.fn(async () => ({
      fetcher: transport,
      identityKey: 'nodeseek:user',
      userId: 'user'
    }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess,
      sourceAllowed: () => false
    });
    const item = {
      source: 'nodeseek' as const,
      id: 'message:user',
      kind: 'private-message' as const,
      actor: { name: 'alice' },
      title: 'notification',
      createdAt: null,
      unread: true,
      target: { type: 'private-conversation' as const, conversationId: '9' }
    };
    const detail = { notification: item, title: item.title };
    const operations = [
      gateway.getCategories('nodeseek', 'nodeseek:user'),
      gateway.listPage('nodeseek', { expectedIdentityKey: 'nodeseek:user' }),
      gateway.readUnreadSnapshot('nodeseek'),
      gateway.loadDetail(item, 'nodeseek:user'),
      gateway.markRead(item, detail, 'nodeseek:user'),
      gateway.replyToConversation(item, 'reply', 'nodeseek:user'),
      gateway.uploadReplyImage('nodeseek', {
        expectedIdentityKey: 'nodeseek:user',
        file: { uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png' },
        nodeImageApiKey: 'key'
      }),
      gateway.markAllRead('nodeseek', 'nodeseek:user')
    ];

    await Promise.all(
      operations.map((operation) =>
        expect(operation).rejects.toMatchObject({ reason: 'source-disabled', source: 'nodeseek' })
      )
    );
    expect(readAccess).not.toHaveBeenCalled();
    expect(sourceAdapter.getCategories).not.toHaveBeenCalled();
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();
    expect(sourceAdapter.readUnreadSnapshot).not.toHaveBeenCalled();
    expect(sourceAdapter.loadDetail).not.toHaveBeenCalled();
    expect(sourceAdapter.markRead).not.toHaveBeenCalled();
    expect(sourceAdapter.replyToConversation).not.toHaveBeenCalled();
    expect(sourceAdapter.markAllRead).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('rechecks source membership after access and adapter awaits so a mid-flight disable cannot continue or return data', async () => {
    let allowed = true;
    let resolveAccess!: (access: NotificationAdapterAccess) => void;
    const access = new Promise<NotificationAdapterAccess>((resolve) => {
      resolveAccess = resolve;
    });
    const sourceAdapter = adapter('ok');
    const readAccess = vi.fn(async () => access);
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess,
      sourceAllowed: () => allowed
    });

    const stoppedBeforeAdapter = gateway.listPage('nodeseek');
    await vi.waitFor(() => expect(readAccess).toHaveBeenCalledTimes(1));
    allowed = false;
    resolveAccess({ identityKey: 'nodeseek:user', userId: 'user' });
    await expect(stoppedBeforeAdapter).rejects.toMatchObject({ reason: 'source-disabled' });
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();

    allowed = true;
    let resolvePage!: (page: { quality: 'complete'; items: []; cursor: null; hasMore: false }) => void;
    sourceAdapter.listPage = vi.fn(
      () =>
        new Promise<{ quality: 'complete'; items: []; cursor: null; hasMore: false }>((resolve) => {
          resolvePage = resolve;
        })
    );
    const stoppedAfterAdapter = gateway.listPage('nodeseek');
    await vi.waitFor(() => expect(sourceAdapter.listPage).toHaveBeenCalledTimes(1));
    allowed = false;
    resolvePage({ quality: 'complete' as const, items: [], cursor: null, hasMore: false });
    await expect(stoppedAfterAdapter).rejects.toMatchObject({ reason: 'source-disabled' });
  });

  it('[gateway] stops a multi-request adapter before its next transport when the source is disabled', async () => {
    let allowed = true;
    const transport = vi.fn(async (input: string) => {
      if (input === '/first') allowed = false;
      return new Response('{}', { status: 200 });
    });
    const sourceAdapter = adapter('ok');
    sourceAdapter.markAllRead = vi.fn(async (options) => {
      await options.fetcher!('/first');
      await options.fetcher!('/second');
      return { confirmed: true };
    });
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ fetcher: transport, identityKey: 'nodeseek:user', userId: 'user' }),
      sourceAllowed: () => allowed
    });

    await expect(gateway.markAllRead('nodeseek', 'nodeseek:user')).rejects.toMatchObject({
      reason: 'source-disabled',
      source: 'nodeseek'
    });
    expect(transport.mock.calls.map(([input]) => input)).toEqual(['/first']);
  });

  it.each(['list', 'snapshot', 'detail', 'mutate'] as const)(
    'stops %s before its next private transport when canonical account access closes mid-flight',
    async (operationName) => {
      let privateAccessCurrent = true;
      const firstResponse = Promise.withResolvers<Response>();
      const privateAccessAllowed = vi.fn(() => privateAccessCurrent);
      const transport = vi.fn((input: string) =>
        input === '/first' ? firstResponse.promise : Promise.resolve(new Response('{}', { status: 200 }))
      );
      const committed = vi.fn();
      const runPrivateTransport = async (access: NotificationAdapterAccess) => {
        await access.fetcher!('/first');
        await access.fetcher!('/second');
        committed();
      };
      const sourceAdapter = adapter('ok');
      sourceAdapter.listPage = vi.fn(async (access) => {
        await runPrivateTransport(access);
        return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
      });
      sourceAdapter.readUnreadSnapshot = vi.fn(async (access) => {
        await runPrivateTransport(access);
        return { total: 0, checkedAt: '2026-08-10T00:00:00Z' };
      });
      sourceAdapter.loadDetail = vi.fn(async (item, access) => {
        await runPrivateTransport(access);
        return { notification: item, title: item.title };
      });
      sourceAdapter.markRead = vi.fn(async (_item, _detail, access) => {
        await runPrivateTransport(access);
        return { confirmed: true };
      });
      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: sourceAdapter,
          linuxdo: adapter('ok'),
          yaohuo: adapter('ok')
        },
        privateAccessAllowed,
        readAccess: async () => ({ fetcher: transport, identityKey: 'nodeseek:user', userId: 'user' })
      });
      const item = {
        source: 'nodeseek' as const,
        id: 'reply:user',
        kind: 'reply' as const,
        actor: { name: 'alice' },
        title: 'notification',
        createdAt: null,
        unread: true,
        target: { type: 'information' as const }
      };
      const operations = {
        list: () => gateway.listPage('nodeseek', { expectedIdentityKey: 'nodeseek:user' }),
        snapshot: () => gateway.readUnreadSnapshot('nodeseek'),
        detail: () => gateway.loadDetail(item, 'nodeseek:user'),
        mutate: () => gateway.markRead(item, { notification: item, title: item.title }, 'nodeseek:user')
      };

      const operation = operations[operationName]();
      await vi.waitFor(() => expect(transport.mock.calls[0]?.[0]).toBe('/first'));
      privateAccessCurrent = false;
      firstResponse.resolve(new Response('{}', { status: 200 }));

      await expect(operation).rejects.toMatchObject({ reason: 'private-access-stale', source: 'nodeseek' });
      expect(privateAccessAllowed).toHaveBeenCalledWith('nodeseek', 'nodeseek:user');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(committed).not.toHaveBeenCalled();
    }
  );

  it('uses a separate private write gate during a read-only foreground recovery', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.markAllRead = vi.fn(async () => ({ confirmed: true }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      privateAccessAllowed: () => true,
      privateWriteAllowed: () => false,
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });

    await gateway.listPage('nodeseek', { expectedIdentityKey: 'nodeseek:user' });
    expect(sourceAdapter.listPage).toHaveBeenCalledTimes(1);
    await expect(gateway.markAllRead('nodeseek', 'nodeseek:user')).rejects.toMatchObject({
      reason: 'private-access-stale'
    });
    expect(sourceAdapter.markAllRead).not.toHaveBeenCalled();
  });

  it('does no access or adapter work for an explicit empty aggregate allowlist', async () => {
    const sourceAdapter = adapter('ok');
    const readAccess = vi.fn(async () => ({ identityKey: 'nodeseek:user', userId: 'user' }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess,
      sourceAllowed: () => true
    });

    await expect(gateway.listAllPage({ sources: [] })).resolves.toMatchObject({ items: [], hasMore: false });
    expect(readAccess).not.toHaveBeenCalled();
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();
  });

  it('forwards adapter-owned categories into category-scoped list reads', async () => {
    const sourceAdapter = adapter('ok');
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });

    await expect(gateway.getCategories('nodeseek', 'nodeseek:user')).resolves.toEqual([{ id: 'all', label: '全部' }]);
    await gateway.listPage('nodeseek', { categoryId: 'messages', expectedIdentityKey: 'nodeseek:user' });

    expect(sourceAdapter.listPage).toHaveBeenCalledWith(expect.objectContaining({ categoryId: 'messages' }));
  });

  it('isolates a failed source while returning the other sources', async () => {
    const adapters: Record<NotificationSource, NotificationAdapter> = {
      nodeseek: adapter('ok'),
      linuxdo: adapter('fail'),
      yaohuo: adapter('ok')
    };
    const readAccess = vi.fn(async (source: NotificationSource): Promise<NotificationAdapterAccess> => ({
      identityKey: `${source}:user`,
      userId: 'user'
    }));
    const gateway = createNotificationGateway({ adapters, readAccess });

    const result = await gateway.listAllPage({ sources: notificationSources });

    expect(result.items.map((item) => item.source)).toEqual(['nodeseek', 'yaohuo']);
    expect(result.errors.linuxdo).toMatchObject({ message: 'source unavailable', kind: 'ordinary' });
  });

  it('rejects anonymous or mismatched access before any source request', async () => {
    const sourceAdapter = adapter('ok');
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:old-user', userId: 'new-user' })
    });

    await expect(gateway.listPage('nodeseek')).rejects.toThrow('账号身份尚未确认');
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();
  });

  it('rejects a list retry after the confirmed account changes', async () => {
    const sourceAdapter = adapter('ok');
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:new-user', userId: 'new-user' })
    });

    await expect(gateway.listPage('nodeseek', { expectedIdentityKey: 'nodeseek:old-user' })).rejects.toThrow(
      '账号状态已变化'
    );
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();
  });

  it('rejects a read write when the confirmed account no longer matches the opened notification', async () => {
    const sourceAdapter = adapter('ok');
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:new-user', userId: 'new-user' })
    });
    const item = {
      source: 'nodeseek' as const,
      id: 'reply:old-user',
      kind: 'reply' as const,
      actor: { name: 'alice' },
      title: 'old account notification',
      createdAt: null,
      unread: true,
      target: { type: 'information' as const }
    };

    await expect(
      gateway.markRead(item, { notification: item, title: item.title }, 'nodeseek:old-user')
    ).rejects.toThrow('账号状态已变化');
    expect(sourceAdapter.markRead).not.toHaveBeenCalled();
  });

  it('rejects detail loading when the confirmed account no longer matches the route', async () => {
    const sourceAdapter = adapter('ok');
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:new-user', userId: 'new-user' })
    });
    const item = {
      source: 'nodeseek' as const,
      id: 'reply:old-user',
      kind: 'reply' as const,
      actor: { name: 'alice' },
      title: 'old account notification',
      createdAt: null,
      unread: true,
      target: { type: 'information' as const }
    };

    await expect(gateway.loadDetail(item, 'nodeseek:old-user')).rejects.toThrow('账号状态已变化');
    expect(sourceAdapter.loadDetail).not.toHaveBeenCalled();
  });

  it('rejects mark-all when the confirmed account no longer matches the selected source', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.markAllRead = vi.fn(async () => ({ confirmed: true }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:new-user', userId: 'new-user' })
    });

    await expect(gateway.markAllRead('nodeseek', 'nodeseek:old-user')).rejects.toThrow('账号状态已变化');
    expect(sourceAdapter.markAllRead).not.toHaveBeenCalled();
  });

  it('does not start an adapter write after the caller cancels an in-flight access check', async () => {
    const sourceAdapter = adapter('ok');
    let resolveAccess!: (access: NotificationAdapterAccess) => void;
    const access = new Promise<NotificationAdapterAccess>((resolve) => {
      resolveAccess = resolve;
    });
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => access
    });
    const item = {
      source: 'nodeseek' as const,
      id: 'reply:user',
      kind: 'reply' as const,
      actor: { name: 'alice' },
      title: 'notification',
      createdAt: null,
      unread: true,
      target: { type: 'information' as const }
    };
    const controller = new AbortController();

    const write = gateway.markRead(item, { notification: item, title: item.title }, 'nodeseek:user', controller.signal);
    controller.abort();
    resolveAccess({ identityKey: 'nodeseek:user', userId: 'user' });

    await expect(write).rejects.toMatchObject({ name: 'AbortError' });
    expect(sourceAdapter.markRead).not.toHaveBeenCalled();
  });

  it('returns an unconfirmed reply without persisting its private body in diagnostics', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.replyToConversation = vi.fn(async () => ({ confirmed: false, message: '未确认' }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });
    const item = {
      source: 'nodeseek' as const,
      id: 'message:9',
      kind: 'private-message' as const,
      actor: { name: 'Bob' },
      title: '私信',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '9' }
    };
    const recordedEvents = captureDiagnosticEvents();
    try {
      await expect(gateway.replyToConversation(item, 'PRIVATE_REPLY_BODY', 'nodeseek:user')).resolves.toEqual({
        confirmed: false,
        message: '未确认'
      });
    } finally {
      setDiagnosticWriter(null);
    }

    expect(JSON.stringify(recordedEvents)).not.toContain('PRIVATE_REPLY_BODY');
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: 'notification-reply',
        phase: 'finish',
        outcome: 'partial',
        reason: 'unconfirmed'
      })
    );
    expect(sourceAdapter.replyToConversation).toHaveBeenCalledWith(
      item,
      'PRIVATE_REPLY_BODY',
      expect.objectContaining({ identityKey: 'nodeseek:user' })
    );
  });

  it('keeps NodeImage key rejection separate from the NodeSeek login session', async () => {
    const onSessionExpired = vi.fn();
    const gateway = createNotificationGateway({
      onSessionExpired,
      readAccess: async () => ({
        identityKey: 'nodeseek:user',
        userId: 'user',
        fetcher: async () => new Response('{"message":"Invalid API Key"}', { status: 401 })
      })
    });
    await expect(
      gateway.uploadReplyImage('nodeseek', {
        expectedIdentityKey: 'nodeseek:user',
        file: { uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png' },
        nodeImageApiKey: 'key'
      })
    ).rejects.toMatchObject({ reason: 'missing_credential', nodeImageApiKeyExpired: true });
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('rechecks the private composer guard after preparing an image and before transport', async () => {
    const { prepareUploadImage } = await import('@/platform/media/prepareUploadImage');
    let current = true;
    const cleanup = vi.fn();
    vi.mocked(prepareUploadImage).mockImplementationOnce(async (file) => {
      current = false;
      return { file: { ...file, size: 512 }, cleanup };
    });
    const fetcher = vi.fn(async () => new Response('{}'));
    const gateway = createNotificationGateway({
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user', fetcher })
    });
    await expect(
      gateway.uploadReplyImage('nodeseek', {
        expectedIdentityKey: 'nodeseek:user',
        file: { uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png' },
        nodeImageApiKey: 'key',
        beforeSend: () => {
          if (!current) throw new Error('stale');
        }
      })
    ).rejects.toThrow('stale');
    expect(fetcher).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('stops a private Discourse upload if its route was lost after CSRF', async () => {
    let current = true;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      prepareRequestToSend(init);
      if (url.endsWith('/t/201.json')) return Response.json(privateReplyTopic(201));
      current = false;
      return Response.json(url.endsWith('/session/csrf') ? { csrf: 'test' } : { short_url: '/uploads/test.png' });
    });
    const gateway = createNotificationGateway({
      readAccess: async () => ({ userId: '7', identityKey: 'linuxdo:7', fetcher })
    });
    await expect(
      gateway.uploadReplyImage('linuxdo', {
        expectedIdentityKey: 'linuxdo:7',
        privateConversationId: '201',
        file: { uri: 'file:///sample.png', name: 'sample.png', mimeType: 'image/png' },
        beforeSend: () => {
          if (!current) throw new Error('route lost');
        }
      })
    ).rejects.toThrow('route lost');
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).not.toContain('/uploads.json');
  });

  it('releases the prepared image without uploading when the original conversation becomes public', async () => {
    const { prepareLinuxDoUploadImage } = await import('@/sources/linuxdo/imageUpload');
    const cleanup = vi.fn();
    vi.mocked(prepareLinuxDoUploadImage).mockImplementationOnce(async (file) => ({
      file: { uri: file.uri, name: 'sample.png', mimeType: 'image/png', size: 512 },
      cleanup
    }));
    const fetcher = vi.fn<Fetcher>(async () => Response.json({ ...privateReplyTopic(201), archetype: 'regular' }));
    const gateway = createNotificationGateway({
      readAccess: async () => ({ userId: '7', identityKey: 'linuxdo:7', fetcher })
    });
    await expect(
      gateway.uploadReplyImage('linuxdo', {
        expectedIdentityKey: 'linuxdo:7',
        privateConversationId: '201',
        file: { uri: 'file:///sample.png', name: 'sample.png', mimeType: 'image/png' }
      })
    ).rejects.toThrow('该私信已转为公开主题');
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/t/201.json']);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('uploads private-message images through the existing NodeImage and Discourse clients', async () => {
    const file = {
      uri: 'file:///PRIVATE_IMAGE_NAME.png',
      name: 'PRIVATE_IMAGE_NAME.png',
      mimeType: 'image/png'
    };
    const nodeFetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ url: 'https://img.example/node.png' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    const nodeGateway = createNotificationGateway({
      readAccess: async () => ({
        fetcher: nodeFetcher,
        identityKey: 'nodeseek:user',
        userId: 'user'
      })
    });
    const recordedEvents = captureDiagnosticEvents();
    try {
      await expect(
        nodeGateway.uploadReplyImage('nodeseek', {
          expectedIdentityKey: 'nodeseek:user',
          file,
          nodeImageApiKey: 'PRIVATE_NODEIMAGE_KEY'
        })
      ).resolves.toEqual({ markup: '![PRIVATE_IMAGE_NAME.png](https://img.example/node.png)' });
    } finally {
      setDiagnosticWriter(null);
    }
    expect(nodeFetcher).toHaveBeenCalledWith(
      'https://api.nodeimage.com/api/upload',
      expect.objectContaining({ method: 'POST' })
    );
    expect(JSON.stringify(recordedEvents)).not.toMatch(/PRIVATE_IMAGE_NAME|PRIVATE_NODEIMAGE_KEY/);

    const discourseFetcher = vi.fn<Fetcher>(async (input) => {
      const url = String(input);
      if (url.endsWith('/t/201.json')) return Response.json(privateReplyTopic(201));
      return url.endsWith('/session/csrf')
        ? new Response(JSON.stringify({ csrf: 'csrf-token' }), { status: 200 })
        : new Response(JSON.stringify({ short_url: '/uploads/linux.png' }), { status: 200 });
    });
    const discourseGateway = createNotificationGateway({
      readAccess: async () => ({
        fetcher: discourseFetcher,
        identityKey: 'linuxdo:user',
        userAgent: 'test-agent',
        userId: 'user'
      })
    });
    await expect(
      discourseGateway.uploadReplyImage('linuxdo', {
        expectedIdentityKey: 'linuxdo:user',
        privateConversationId: '201',
        file
      })
    ).resolves.toEqual({ markup: '![PRIVATE_IMAGE_NAME.png](https://linux.do/uploads/linux.png)' });
    expect(discourseFetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://linux.do/t/201.json',
      'https://linux.do/session/csrf',
      'https://linux.do/uploads.json'
    ]);

    const upload = discourseFetcher.mock.calls.at(-1)?.[1];
    expect(upload?.method).toBe('POST');
    expect((upload?.body as FormData).get('for_private_message')).toBe('true');

    const yaohuoSessionExpired = vi.fn();
    const yaohuoFetcher = vi.fn<Fetcher>(
      async () =>
        new Response(JSON.stringify({ code: 200, data: { url: 'https://img.meituan.net/yaohuo-pm.jpg' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    const yaohuoGateway = createNotificationGateway({
      onSessionExpired: yaohuoSessionExpired,
      readAccess: async () => ({
        fetcher: (input, init) =>
          init?.method === 'OPTIONS' ? Promise.resolve(mockYaohuoUploadCapability(input)) : yaohuoFetcher(input, init),
        identityKey: 'yaohuo:7',
        userId: '7'
      })
    });
    const yaohuoFile = { ...file, size: 512 };
    await expect(
      yaohuoGateway.uploadReplyImage('yaohuo', {
        expectedIdentityKey: 'yaohuo:7',
        file: yaohuoFile
      })
    ).resolves.toEqual({ markup: '[img]https://img.meituan.net/yaohuo-pm.jpg[/img]' });
    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://aapi.helioho.st/upload.php',
      expect.objectContaining({ method: 'POST' })
    );

    yaohuoFetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 401, msg: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(
      yaohuoGateway.uploadReplyImage('yaohuo', {
        expectedIdentityKey: 'yaohuo:7',
        file: yaohuoFile
      })
    ).rejects.toThrow('图床上传失败');
    expect(yaohuoSessionExpired).not.toHaveBeenCalled();
  });

  it('keeps LinuxDo composer requests on the captured identity and guards CSRF before POST', async () => {
    let identityCurrent = true;
    const privateAccessAllowed = vi.fn((_source: NotificationSource, identityKey: string) => {
      expect(identityKey).toBe('linuxdo:alice');
      return identityCurrent;
    });
    const transport = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/session/csrf')) {
        identityCurrent = false;
        return new Response(JSON.stringify({ csrf: 'token' }), { status: 200 });
      }
      return new Response(JSON.stringify({ usage_count: 1 }), { status: 200 });
    });
    const gateway = createNotificationGateway({
      privateAccessAllowed,
      readAccess: async () => ({
        fetcher: transport,
        identityKey: 'linuxdo:alice',
        userAgent: 'test-agent',
        userId: 'alice'
      })
    }) as ReturnType<typeof createProductionNotificationGateway> & {
      recordLinuxDoTemplateUse(id: string, expectedIdentityKey: string, signal?: AbortSignal): Promise<void>;
    };

    await expect(gateway.recordLinuxDoTemplateUse('7', 'linuxdo:alice')).rejects.toMatchObject({
      reason: 'private-access-stale'
    });
    expect(transport.mock.calls.map(([url]) => String(url))).toEqual(['https://linux.do/session/csrf']);
    expect(privateAccessAllowed).toHaveBeenCalled();
  });

  it('stops an aborted LinuxDo composer request before reading access', async () => {
    const readAccess = vi.fn(async () => ({ identityKey: 'linuxdo:alice', userId: 'alice' }));
    const gateway = createNotificationGateway({ readAccess }) as ReturnType<
      typeof createProductionNotificationGateway
    > & {
      loadLinuxDoTemplates(expectedIdentityKey: string, signal?: AbortSignal): Promise<unknown[]>;
    };
    const controller = new AbortController();
    controller.abort();

    await expect(gateway.loadLinuxDoTemplates('linuxdo:alice', controller.signal)).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(readAccess).not.toHaveBeenCalled();
  });

  it.each(['complete', 'partial', 'invalid'] as const)(
    'keeps %s stopped sources out of later aggregate pages',
    async (quality) => {
      const adapters = Object.fromEntries(
        (['nodeseek', 'linuxdo', 'yaohuo'] as NotificationSource[]).map((source) => [
          source,
          {
            ...adapter('ok'),
            listPage: vi.fn(async ({ cursor }) => ({
              quality: source === 'nodeseek' ? ('complete' as const) : quality,
              items: [],
              cursor: source === 'nodeseek' && cursor !== '3' ? String(Number(cursor || 1) + 1) : null,
              hasMore: source === 'nodeseek' && cursor !== '3'
            }))
          }
        ])
      ) as unknown as Record<NotificationSource, NotificationAdapter>;
      const gateway = createNotificationGateway({
        adapters,
        readAccess: async (source) => ({ identityKey: `${source}:user`, userId: 'user' })
      });

      const first = await gateway.listAllPage({ sources: notificationSources });
      const second = await gateway.listAllPage({ cursors: first.nextCursors, sources: notificationSources });
      const third = await gateway.listAllPage({ cursors: second.nextCursors, sources: notificationSources });

      expect(adapters.nodeseek.listPage).toHaveBeenCalledTimes(3);
      expect(adapters.linuxdo.listPage).toHaveBeenCalledTimes(1);
      expect(adapters.yaohuo.listPage).toHaveBeenCalledTimes(1);
      expect(third.hasMore).toBe(false);
    }
  );

  it('continues a notification list only with a nonempty advancing cursor', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async ({ cursor }) => ({
      quality: 'complete' as const,
      items: [],
      cursor: cursor === 'same' ? 'same' : cursor === 'current' ? 'next' : null,
      hasMore: true
    }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });

    await expect(gateway.listPage('nodeseek')).resolves.toMatchObject({ cursor: null, hasMore: false });
    await expect(gateway.listPage('nodeseek', { cursor: 'same' })).resolves.toMatchObject({
      cursor: null,
      hasMore: false
    });
    await expect(gateway.listPage('nodeseek', { cursor: 'current' })).resolves.toMatchObject({
      cursor: 'next',
      hasMore: true
    });
  });

  it('records source diagnostics without persisting notification content', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async () => ({
      quality: 'complete' as const,
      items: [
        {
          source: 'nodeseek' as const,
          id: 'private-id',
          kind: 'reply' as const,
          actor: { name: 'PRIVATE_ACTOR' },
          title: 'PRIVATE_TITLE',
          preview: 'PRIVATE_PREVIEW',
          createdAt: null,
          unread: true,
          target: { type: 'information' as const }
        }
      ],
      cursor: null,
      hasMore: false
    }));
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: adapter('ok'),
        yaohuo: adapter('ok')
      },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });
    const events = captureDiagnosticEvents();

    try {
      await gateway.listPage('nodeseek');
    } finally {
      setDiagnosticWriter(null);
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        area: 'source',
        operation: 'notification-list',
        phase: 'finish',
        outcome: 'success',
        source: 'nodeseek',
        itemCount: 1
      })
    );
    expect(JSON.stringify(events)).not.toMatch(/private-id|PRIVATE_ACTOR|PRIVATE_TITLE|PRIVATE_PREVIEW/);
  });

  it('distinguishes parser loss and repeated cursors from an expected empty notification page', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async ({ cursor }) =>
      annotateSourceDiagnosticSummary(
        { quality: 'complete' as const, items: [], cursor: cursor || null, hasMore: Boolean(cursor) },
        {
          parserVariant: 'nodeseek-notifications',
          candidateCount: cursor ? 2 : 0,
          validCount: 0,
          isExpectedEmpty: !cursor
        }
      )
    );
    const gateway = createNotificationGateway({
      adapters: { nodeseek: sourceAdapter, linuxdo: adapter('ok'), yaohuo: adapter('ok') },
      readAccess: async () => ({ identityKey: 'nodeseek:user', userId: 'user' })
    });
    const events = captureDiagnosticEvents();
    try {
      await gateway.listPage('nodeseek');
      await gateway.listPage('nodeseek', { cursor: 'PRIVATE_CURSOR' });
    } finally {
      setDiagnosticWriter(null);
    }
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'parse', isExpectedEmpty: true, isParseEmpty: false })
    );
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'parse', candidateCount: 2, droppedCount: 2, hasRepeatedCursor: true })
    );
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'finish', outcome: 'failure', reason: 'parse_empty' })
    );
    expect(JSON.stringify(events)).not.toContain('PRIVATE_CURSOR');
  });
});
