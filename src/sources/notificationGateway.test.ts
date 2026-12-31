import { unexpectedFetch } from '../../tests/helpers/unexpectedFetch';
import { eventPayload, withCapturedDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { jsonResponse } from '../../tests/helpers/jsonResponse';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../tests/helpers/uploadReceipt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { htmlResponse, linuxDoUploadRuleResponse } from '../../tests/helpers/linuxDoComposerResponses';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';

import type { NotificationAdapter, NotificationAdapterAccess } from './notificationAdapter';
import type { ForumNotification } from '@/domain/notifications/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { createNotificationGateway as createProductionNotificationGateway } from './notificationGateway';
import { completeNotificationPage } from '../../tests/helpers/notificationFixtures';
import { expectNoCalls } from '../../tests/unit/checks';

type GatewayOptions = Parameters<typeof createProductionNotificationGateway>[0];
type TestGatewayOptions = Pick<GatewayOptions, 'readAccess'> & Partial<GatewayOptions>;
function writeOptions(expectedSessionEpoch: number) {
  return {
    queryClient: appQueryClient,
    expectedSessionEpoch,
    signal: new AbortController().signal,
    dispatchState: { mayHaveSent: false }
  };
}

const EMPTY_PAGE = completeNotificationPage();
const LOGIN_REQUIRED_BODY = '{"errors":["您需要登录才能执行此操作。"]}';
const SAMPLE_IMAGE_FILE = { uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png' };
const SAMPLE_LINUXDO_FILE = { uri: 'file:///sample.png', name: 'sample.png', mimeType: 'image/png' };
const YAOHUO_REPLY_FORM_HTML =
  '<form action="/bbs/messagelist_add.aspx" method="post">' +
  '<input type="hidden" name="action" value="add" />' +
  '<input type="hidden" name="toid" value="9" />' +
  '<input type="hidden" name="touseridlist" value="9" />' +
  '<textarea name="content"></textarea></form>';

vi.mock('@/platform/media/prepareUploadImage', () => ({
  prepareUploadImage: vi.fn(async (file) => ({
    file: { ...file, uri: 'file:///converted.webp', name: 'image.webp', mimeType: 'image/webp' },
    cleanup: vi.fn()
  }))
}));
vi.mock('@/platform/media/boundedUploadImage', () => ({
  prepareBoundedUploadImage: vi.fn(async (file: unknown) => ({ file, cleanup: () => undefined })),
  validateUploadArtifact: () => 128
}));

afterEach(() => appQueryClient.clear());

function accessFor(
  source: NotificationSource,
  userId = 'user',
  extra: Partial<NotificationAdapterAccess> = {}
): NotificationAdapterAccess {
  return { fetcher: unexpectedFetch, identityKey: `${source}:${userId}`, userId, ...extra };
}

function makeNotification(overrides: Partial<ForumNotification> = {}): ForumNotification {
  return {
    source: 'nodeseek',
    id: 'reply:user',
    kind: 'reply',
    actor: { name: 'alice' },
    title: 'notification',
    createdAt: null,
    unread: true,
    target: { type: 'information' },
    ...overrides
  };
}

function privateMessageItem(source: NotificationSource, overrides: Partial<ForumNotification> = {}): ForumNotification {
  return makeNotification({
    source,
    id: 'message:9',
    kind: 'private-message',
    actor: { name: 'Bob', id: '9' },
    title: 'Private message',
    unread: false,
    target:
      source === 'yaohuo'
        ? { type: 'message-detail', messageId: '9', url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?id=9' }
        : { type: 'private-conversation', conversationId: '9' },
    ...overrides
  });
}

function createNotificationGateway(options: TestGatewayOptions) {
  return createProductionNotificationGateway({
    onSessionExpired: vi.fn(),
    requestAccountRecheck: vi.fn(),
    requestSessionEpoch: () => 0,
    privateWriteAllowed: () => true,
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
        ...EMPTY_PAGE,
        items: [makeNotification({ source, id: `${source}-1`, kind: 'system', actor: { name: source }, title: source })]
      };
    }),
    readUnreadSnapshot: vi.fn(async () => ({ total: 1, checkedAt: '2026-08-03T00:00:00Z' })),
    loadDetail: vi.fn(async (item) => ({ notification: item, title: item.title })),
    replyToConversation: vi.fn(async () => ({ kind: 'confirmed' as const })),
    markRead: vi.fn(async () => ({ confirmed: true }))
  };
}

function withNodeSeekAdapter(nodeseek: NotificationAdapter) {
  return { nodeseek, linuxdo: adapter('ok'), yaohuo: adapter('ok') };
}

function nodeSeekGateway(
  sourceAdapter: NotificationAdapter,
  overrides: Partial<TestGatewayOptions> = {},
  userId = 'user'
) {
  return createNotificationGateway({
    adapters: withNodeSeekAdapter(sourceAdapter),
    readAccess: async () => accessFor('nodeseek', userId),
    ...overrides
  });
}

function fetcherGateway(
  source: NotificationSource,
  fetcher: Fetcher,
  overrides: Partial<TestGatewayOptions> = {},
  userId = '7'
) {
  return createNotificationGateway({
    readAccess: () => accessFor(source, userId, { fetcher }),
    ...overrides
  });
}

function accountRecheckGateway(source: NotificationSource, fetcher: Fetcher) {
  const requestAccountRecheck = vi.fn();
  const onSessionExpired = vi.fn();
  const gateway = fetcherGateway(source, fetcher, {
    requestAccountRecheck,
    onSessionExpired,
    requestSessionEpoch: () => 9
  });
  return { gateway, requestAccountRecheck, onSessionExpired };
}

describe('notification gateway', () => {
  it.each(['confirmed', 'enqueued'] as const)(
    'keeps the %s reply receipt if access closes after dispatch',
    async (kind) => {
      const sourceAdapter = adapter('ok');
      let epoch = 1;
      const receipt = kind === 'confirmed' ? { kind } : { kind, message: '等待审核' };
      sourceAdapter.replyToConversation = async () => {
        epoch++;
        return receipt;
      };
      const gateway = nodeSeekGateway(sourceAdapter, { requestSessionEpoch: () => epoch });
      await expect(
        gateway.replyToConversation(makeNotification(), 'reply', {
          ...writeOptions(1),
          expectedIdentityKey: 'nodeseek:user',
          dispatchState: { mayHaveSent: true }
        })
      ).resolves.toEqual(receipt);
    }
  );

  const nodeImage = { expectedIdentityKey: 'nodeseek:user', file: SAMPLE_IMAGE_FILE, nodeImageApiKey: 'key' };
  const privateImage = { expectedIdentityKey: 'linuxdo:7', privateConversationId: '201', file: SAMPLE_LINUXDO_FILE };

  const historyItem = makeNotification({
    source: 'linuxdo',
    id: 'pm:201',
    kind: 'private-message',
    actor: { name: 'PRIVATE_SENDER' },
    title: 'PRIVATE_TITLE',
    unread: false,
    target: { type: 'private-conversation', conversationId: '201' }
  });
  const announcement = makeNotification({
    source: 'linuxdo',
    id: 'notice:41',
    kind: 'system',
    actor: { name: 'PRIVATE_ACTOR' },
    title: 'PRIVATE_TITLE',
    unread: false,
    target: { type: 'topic-post', topicId: '293017', postId: '777', url: 'https://linux.do/t/topic/293017' }
  });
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
  const privateReplyTopic = (id: number) => ({ id, archetype: 'private_message', details: { can_create_post: true } });
  const historyMetadata = () => ({
    id: 201,
    title: 'PRIVATE_TITLE',
    archetype: 'private_message',
    posts_count: 4,
    created_at: '2026-10-01T00:00:00Z',
    post_stream: { stream: [1, 2, 3, 4], posts: [] }
  });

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
    const gateway = fetcherGateway('linuxdo', fetcher);
    const recordedEvents = await withCapturedDiagnosticEvents(async () => {
      await expect(gateway.loadEarlierMessages(historyItem, '4', 'linuxdo:7')).resolves.toMatchObject({
        olderCursor: null,
        messages: [{ id: '1' }, { id: '2' }, { id: '3' }]
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(recordedEvents.map(eventPayload))).not.toMatch(/PRIVATE_|post_ids|bob/);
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
      const gateway = fetcherGateway('linuxdo', fetcher, {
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
    const gateway = fetcherGateway('nodeseek', fetcher);
    await expect(
      gateway.loadEarlierMessages({ ...historyItem, source: 'nodeseek' }, '4', 'nodeseek:7')
    ).rejects.toThrow('历史分页');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['nodeseek', 'POST', '/api/notification/message/send'],
    ['linuxdo', 'PUT', '/policy/accept']
  ] as const)('settles only dispatched %s receipts under the original session', async (source, method, path) => {
    let epoch = 0;
    let changeBeforeSend = true;
    const sent: string[] = [];
    const requestAccountRecheck = vi.fn();
    const onSessionExpired = vi.fn();
    let reply = () => Response.json({ success: true });
    const gateway = fetcherGateway(
      source,
      async (url, init) => {
        if (init?.method !== method) {
          prepareRequestToSend(init);
          return Response.json({ csrf: 'fixture' });
        }
        if (changeBeforeSend) epoch++;
        prepareRequestToSend(init);
        sent.push(new URL(url).pathname);
        epoch++;
        return reply();
      },
      { requestSessionEpoch: () => epoch, requestAccountRecheck, onSessionExpired }
    );
    const write = (options: ReturnType<typeof writeOptions>) =>
      source === 'nodeseek'
        ? gateway.replyToConversation(privateMessageItem(source), 'reply', {
            ...options,
            expectedIdentityKey: 'nodeseek:7'
          })
        : gateway.setPolicyAcceptance(announcement, policy, true, {
            ...options,
            expectedIdentityKey: 'linuxdo:7',
            assertPolicyCurrent: () => {}
          });
    const blocked = writeOptions(epoch);
    await expect(write(blocked)).rejects.toMatchObject({ reason: 'private-access-stale' });
    expect(blocked.dispatchState.mayHaveSent).toBe(false);
    expect(sent).toEqual([]);
    changeBeforeSend = false;
    const started = writeOptions(epoch);
    await expect(write(started)).resolves.toMatchObject(
      source === 'nodeseek' ? { kind: 'confirmed' } : { confirmed: true }
    );
    expect(started.dispatchState.mayHaveSent).toBe(true);
    expect(sent).toEqual([path]);
    for (const status of [source === 'nodeseek' ? 200 : 403, 401]) {
      reply = () => Response.json({ success: false, message: 'private server message' }, { status });
      const rejected = writeOptions(epoch);
      await expect(write(rejected)).rejects.toMatchObject({
        reason: 'private-access-stale',
        message: '账号状态已变化',
        serverRejected: true
      });
      expect(rejected.dispatchState.mayHaveSent).toBe(true);
    }
    reply = () => Response.json({ success: true }, { status: 401 });
    const conflict = writeOptions(epoch);
    const failure = await write(conflict).catch((error: unknown) => error);
    expect(failure).toMatchObject({ reason: 'private-access-stale' });
    expect(failure).not.toMatchObject({ serverRejected: true });
    expect(conflict.dispatchState.mayHaveSent).toBe(true);
    expect(sent).toEqual([path, path, path, path]);
    expectNoCalls({ requestAccountRecheck, onSessionExpired });
  });

  it('confirms a policy independently of notification read and records only bounded diagnostic state', async () => {
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
      Response.json(new URL(url).pathname === '/session/csrf' ? { csrf: 'PRIVATE_CSRF' } : { success: 'OK' })
    );
    const gateway = fetcherGateway('linuxdo', fetcher);
    const recordedEvents = await withCapturedDiagnosticEvents(async () => {
      await expect(
        gateway.setPolicyAcceptance(announcement, policy, true, {
          ...writeOptions(0),
          expectedIdentityKey: 'linuxdo:7',
          assertPolicyCurrent: () => {}
        })
      ).resolves.toEqual({
        confirmed: true
      });
    });
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.method || 'GET', init?.body])).toEqual(
      [
        ['/session/csrf', 'GET', undefined],
        ['/policy/accept', 'PUT', 'post_id=777']
      ]
    );
    expect(JSON.stringify(recordedEvents.map(eventPayload))).not.toMatch(/PRIVATE_|293017|2604181600/);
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
      const gateway = fetcherGateway('linuxdo', fetcher, {
        sourceAllowed: () => (change === 'disabled' ? allowed : true),
        privateWriteAllowed: () => (change === 'identity' ? allowed : true)
      });
      const assertPolicyCurrent = () => {
        if (change === 'policy version' && !allowed) throw new Error('公告状态已变化，请刷新后重试');
      };
      await expect(
        gateway.setPolicyAcceptance(announcement, policy, true, {
          ...writeOptions(0),
          expectedIdentityKey: 'linuxdo:7',
          signal: controller.signal,
          assertPolicyCurrent
        })
      ).rejects.toBeInstanceOf(Error);
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/session/csrf']);
    }
  );

  it('rejects a policy from another post before any transport', async () => {
    const fetcher = vi.fn();
    const gateway = fetcherGateway('linuxdo', fetcher);
    await expect(
      gateway.setPolicyAcceptance(announcement, { ...policy, postId: '778' }, true, {
        ...writeOptions(0),
        expectedIdentityKey: 'linuxdo:7',
        assertPolicyCurrent: () => {}
      })
    ).rejects.toThrow('公告');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['recheck', 'preparation', 'receipt', 'unchanged'] as const)(
    'keeps the private reply on the route of its first read (switch during %s)',
    async (phase) => {
      const route = new AbortController();
      const admission = vi.fn(async () => route.signal);
      const methods: string[] = [];
      const gateway = fetcherGateway(
        'linuxdo',
        async (url, init) => {
          const write = init?.method === 'POST';
          if (write && phase === 'preparation') route.abort();
          prepareRequestToSend(init);
          methods.push(init?.method ?? 'GET');
          if (methods.length === 1) return new Response('unauthorized', { status: 401 });
          if (write && phase === 'receipt') route.abort();
          if (url.endsWith('/t/9.json')) return Response.json(privateReplyTopic(9));
          return Response.json(write ? {} : { csrf: 'fixture' });
        },
        {
          getReadRouteSignal: admission,
          requestAccountRecheck: async () => {
            if (phase === 'recheck') route.abort();
            return true;
          }
        }
      );
      const options = { ...writeOptions(0), expectedIdentityKey: 'linuxdo:7' };
      const result = gateway.replyToConversation(privateMessageItem('linuxdo'), 'fixture', options);
      const dispatched = phase === 'receipt' || phase === 'unchanged';
      if (dispatched) await expect(result).resolves.toMatchObject({ kind: 'unconfirmed' });
      else await expect(result).rejects.toMatchObject({ name: 'RequestCanceledError' });
      expect(options.dispatchState.mayHaveSent).toBe(dispatched);
      expect(methods.filter((method) => method === 'POST')).toHaveLength(dispatched ? 1 : 0);
      if (phase === 'recheck') expect(methods).toEqual(['GET']);
      expect(admission).toHaveBeenCalledOnce();
    }
  );

  it.each([1, 2, 3])('stops unsent NodeSeek mark-all groups when the route changes after POST %i', async (sent) => {
    const route = new AbortController();
    const paths: string[] = [];
    const gateway = fetcherGateway(
      'nodeseek',
      async (url, init) => {
        prepareRequestToSend(init);
        if (init?.method === 'POST') paths.push(new URL(url).pathname);
        if (paths.length === sent) route.abort();
        return Response.json({ success: true });
      },
      { getReadRouteSignal: async () => route.signal }
    );
    const request = { ...writeOptions(0), expectedIdentityKey: 'nodeseek:7' };
    const result = gateway.markAllRead('nodeseek', request);
    if (sent === 3) await expect(result).resolves.toEqual({ confirmed: true });
    else await expect(result).rejects.toMatchObject({ name: 'RequestCanceledError' });
    expect(paths).toHaveLength(sent);
    expect(new Set(paths).size).toBe(sent);
    expect(request.dispatchState.mayHaveSent).toBe(true);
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
        return source === 'yaohuo' ? new Response(YAOHUO_REPLY_FORM_HTML) : Response.json({ csrf: 'fixture' });
      }
      if (stopBeforeDispatch) throw new Error('transport preparation failed');
      prepareRequestToSend(init);
      writes();
      return source === 'yaohuo' ? new Response('<div>无法确定结果</div>') : Response.json({});
    };
    const gateway = fetcherGateway(source, fetcher);
    const item = privateMessageItem(source);
    await expect(
      gateway.replyToConversation(item, 'fixture', {
        ...writeOptions(0),
        expectedIdentityKey: `${source}:7`,
        dispatchState
      })
    ).rejects.toThrow('transport preparation failed');
    expect(dispatchState.mayHaveSent).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    stopBeforeDispatch = false;
    await expect(
      gateway.replyToConversation(item, 'fixture', {
        ...writeOptions(0),
        expectedIdentityKey: `${source}:7`,
        dispatchState
      })
    ).resolves.toMatchObject({ kind: 'unconfirmed' });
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
          const rules = linuxDoUploadRuleResponse(url, '7');
          if (rules) return rules;
          if (url.endsWith('/t/9.json')) return Response.json(privateReplyTopic(9));
          return source === 'yaohuo' ? new Response(YAOHUO_REPLY_FORM_HTML) : Response.json({ csrf: 'fixture' });
        }
        preparing.resolve();
        await prepared.promise;
        return transport(url, prepareRequestToSend(init));
      };
      const onSessionExpired = vi.fn();
      const gateway = fetcherGateway(source, fetcher, {
        onSessionExpired,
        privateWriteAllowed: () => current,
        requestSessionEpoch: () => epoch
      });
      const item = privateMessageItem(source, { unread: true, remoteGroup: 'message' });
      const run = () => {
        const identityKey = `${source}:7`;
        if (operation === 'upload')
          return gateway.uploadReplyImage(source, {
            ...writeOptions(epoch),
            beforeSend: () => {},
            expectedIdentityKey: identityKey,
            privateConversationId: '9',
            file: SAMPLE_IMAGE_FILE,
            nodeImageApiKey: 'fixture'
          });
        if (operation === 'reply')
          return gateway.replyToConversation(item, 'fixture', {
            ...writeOptions(epoch),
            expectedIdentityKey: identityKey
          });
        if (operation === 'mark-all-read')
          return gateway.markAllRead(source, { ...writeOptions(epoch), expectedIdentityKey: identityKey });
        return gateway.markRead(
          item,
          { notification: item, title: item.title, unreadMessageIds: ['9'] },
          { ...writeOptions(epoch), expectedIdentityKey: identityKey }
        );
      };
      const request = run();
      const rejected = expect(request).rejects.toMatchObject({ reason: 'private-access-stale' });
      try {
        await preparing.promise;
        if (change === 'session') epoch++;
        else current = false;
        prepared.resolve();
        await rejected;
        expectNoCalls({ transport, onSessionExpired });

        current = true;
        await expect(run()).resolves.toMatchObject(
          operation === 'upload'
            ? { markup: expect.stringContaining('image.png') }
            : operation === 'reply'
              ? { kind: 'confirmed' }
              : { confirmed: true }
        );
        expect(transport.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(expectedPaths);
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
      readAccess: (source) => accessFor(source, '7'),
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
    const normalPage = await partial.listPage(accessFor('nodeseek'));
    partial.listPage = vi.fn(async () => ({
      ...normalPage,
      quality: 'partial' as const,
      historyNotice: 'partial history'
    }));
    invalid.listPage = vi.fn(async () => ({
      ...EMPTY_PAGE,
      items: [privateMessageItem('linuxdo')],
      historyNotice: 'invalid history',
      quality: 'invalid' as const
    }));
    const gateway = createNotificationGateway({
      adapters: { nodeseek: partial, linuxdo: invalid, yaohuo: adapter('fail') },
      readAccess: async (source) => accessFor(source)
    });
    const result = await gateway.listAllPage({ sources: notificationSources });
    expect(result.items).toEqual(normalPage.items);
    expect(result.errors.yaohuo).toMatchObject({ message: 'source unavailable', kind: 'ordinary' });
    expect(result.historyNotices).toEqual({ nodeseek: 'partial history' });
    expect(result.qualities).toEqual({ nodeseek: 'partial', linuxdo: 'invalid', yaohuo: 'invalid' });
    expect(result.errors).toMatchObject({
      nodeseek: { kind: 'ordinary', retryable: true },
      linuxdo: { kind: 'ordinary', retryable: true }
    });
    expect(result.hasMore).toBe(false);
  });

  it('records changed private access as stale rather than a new login failure', async () => {
    const gateway = nodeSeekGateway(adapter('ok'), { privateAccessAllowed: () => false });
    const recordedEvents = await withCapturedDiagnosticEvents(async () => {
      await expect(gateway.listPage('nodeseek')).rejects.toMatchObject({ reason: 'private-access-stale' });
    });
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({ phase: 'finish', outcome: 'stale', reason: 'stale' })
    );
  });

  it('expires the captured notification epoch only for raw HTTP 401', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async (options) => {
      await options.fetcher?.('https://www.nodeseek.com/notification');
      return EMPTY_PAGE;
    });
    const transport = vi
      .fn<NonNullable<NotificationAdapterAccess['fetcher']>>()
      .mockResolvedValueOnce(new Response('<html>login</html>', { status: 401 }))
      .mockResolvedValueOnce(new Response('<html>forbidden</html>', { status: 403 }));
    const onSessionExpired = vi.fn();
    const gateway = nodeSeekGateway(sourceAdapter, {
      onSessionExpired,
      readAccess: async () => accessFor('nodeseek', '42', { fetcher: transport }),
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
    const gateway = fetcherGateway('linuxdo', fetcher, {
      adapters: { linuxdo, nodeseek: adapter('ok'), yaohuo: adapter('ok') },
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
    const gateway = fetcherGateway('linuxdo', fetcher, { requestAccountRecheck });
    await expect(gateway.listPage('linuxdo')).rejects.toMatchObject({ reason: 'cloudflare' });
    expect(requestAccountRecheck).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404])('requests account reconciliation for an explicit login-required HTTP %s', async (status) => {
    const { gateway, requestAccountRecheck, onSessionExpired } = accountRecheckGateway(
      'linuxdo',
      async () => new Response(LOGIN_REQUIRED_BODY, { status })
    );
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
      const fetcher = vi.fn(async () => new Response('{"error":"USER NOT FOUND"}', { status: 500 }));
      const { gateway, requestAccountRecheck, onSessionExpired } = accountRecheckGateway('nodeseek', fetcher);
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

  it('rechecks the account when newer chat messages require login without replaying the request', async () => {
    const item = makeNotification({
      source: 'linuxdo',
      kind: 'chat',
      target: { type: 'chat-channel', channelId: '71' }
    });
    const fetcher = vi.fn<Fetcher>(async () => new Response(LOGIN_REQUIRED_BODY, { status: 404 }));
    const { gateway, requestAccountRecheck, onSessionExpired } = accountRecheckGateway('linuxdo', fetcher);
    await expect(gateway.loadLaterMessages(item, '103', 'linuxdo:7')).rejects.toMatchObject({
      reason: 'account-recheck-required'
    });
    expect(requestAccountRecheck).toHaveBeenCalledExactlyOnceWith('linuxdo', 9, expect.any(String));
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [input, init] = fetcher.mock.calls[0]!;
    const url = new URL(input);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(url.pathname).toBe('/chat/api/channels/71/messages');
    expect(url.searchParams.get('target_message_id')).toBe('103');
    expect(url.searchParams.get('direction')).toBe('future');
  });

  it('reports authentication loss from guarded LinuxDo notification consumers without replaying writes', async () => {
    const operations: ((gateway: ReturnType<typeof createNotificationGateway>) => Promise<unknown>)[] = [
      (gateway) => gateway.getCategories('linuxdo', 'linuxdo:7'),
      (gateway) => gateway.readUnreadSnapshot('linuxdo'),
      (gateway) => gateway.loadDetail(historyItem, 'linuxdo:7'),
      (gateway) => gateway.loadEarlierMessages(historyItem, '2', 'linuxdo:7'),
      (gateway) =>
        gateway.setPolicyAcceptance(announcement, policy, true, {
          ...writeOptions(9),
          expectedIdentityKey: 'linuxdo:7',
          assertPolicyCurrent: () => {}
        }),
      (gateway) =>
        gateway.markRead(
          { ...announcement, remoteReadId: '1' },
          { notification: announcement, title: announcement.title },
          { ...writeOptions(9), expectedIdentityKey: 'linuxdo:7' }
        ),
      (gateway) => gateway.markAllRead('linuxdo', { ...writeOptions(9), expectedIdentityKey: 'linuxdo:7' }),
      (gateway) =>
        gateway.replyToConversation(historyItem, 'draft', { ...writeOptions(9), expectedIdentityKey: 'linuxdo:7' }),
      (gateway) =>
        gateway.uploadReplyImage('linuxdo', {
          ...writeOptions(9),
          beforeSend: () => {},
          ...privateImage,
          file: SAMPLE_IMAGE_FILE
        }),
      (gateway) => gateway.resolveLinuxDoUpload('upload://image.png', 'linuxdo:7'),
      (gateway) => gateway.loadLinuxDoPollCapabilities('linuxdo:7'),
      (gateway) => gateway.loadLinuxDoTemplates('linuxdo:7'),
      (gateway) => gateway.recordLinuxDoTemplateUse('7', { ...writeOptions(9), expectedIdentityKey: 'linuxdo:7' })
    ];
    for (const run of operations) {
      const requestAccountRecheck = vi.fn();
      // /latest is an HTML boot document. Only the JSON endpoints carry the login rejection.
      const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
        url.endsWith('/latest')
          ? htmlResponse('<html></html>', url)
          : new Response(LOGIN_REQUIRED_BODY, { status: 404 })
      );
      const gateway = createNotificationGateway({
        requestAccountRecheck,
        requestSessionEpoch: () => 9,
        readAccess: () => accessFor('linuxdo', '7', { username: 'alice', fetcher })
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
    const gateway = fetcherGateway('linuxdo', async () => new Response(body, { status: Number(status) }), {
      requestAccountRecheck,
      onSessionExpired
    });
    await expect(gateway.listPage('linuxdo')).rejects.toBeInstanceOf(Error);
    expectNoCalls({ requestAccountRecheck, onSessionExpired });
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
        return EMPTY_PAGE;
      });
      const gateway = nodeSeekGateway(sourceAdapter, {
        onSessionExpired,
        readAccess,
        requestSessionEpoch: () => epoch
      });
      const request = gateway.listPage('nodeseek');
      const stale = expect(request).rejects.toMatchObject({ reason: 'private-access-stale' });
      await vi.waitFor(() => expect(readAccess).toHaveBeenCalledTimes(1));
      epoch = 10;
      access.resolve(
        accessFor('nodeseek', '42', {
          fetcher: async () => new Response('', { status: result === 'http-401' ? 401 : 200 })
        })
      );
      await stale;
      expectNoCalls({ listPage: sourceAdapter.listPage, onSessionExpired });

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
      const fetcher = vi.fn(async () => {
        current = false;
        if (change === 'aborted') controller.abort();
        return new Response(LOGIN_REQUIRED_BODY, { status: 404 });
      });
      const gateway = fetcherGateway('linuxdo', fetcher, {
        requestAccountRecheck,
        onSessionExpired,
        requestSessionEpoch: () => (current || change !== 'epoch' ? 9 : 10),
        sourceAllowed: () => current || change !== 'disabled',
        privateAccessAllowed: () => current || change !== 'identity'
      });
      const expected =
        change === 'aborted'
          ? { name: 'AbortError' }
          : { source: 'linuxdo', reason: change === 'disabled' ? 'source-disabled' : 'private-access-stale' };
      await expect(gateway.listPage('linuxdo', { signal: controller.signal })).rejects.toMatchObject(expected);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expectNoCalls({ requestAccountRecheck, onSessionExpired });
    }
  );

  it('rejects queued notification actions from an earlier login before reading the same account again', async () => {
    const readAccess = vi.fn(() => {
      throw new Error('stale action');
    });
    const gateway = createNotificationGateway({ readAccess, requestSessionEpoch: () => 2 });
    const stale = { reason: 'private-access-stale' };
    await expect(
      gateway.markAllRead('nodeseek', { ...writeOptions(1), expectedIdentityKey: 'nodeseek:1' })
    ).rejects.toMatchObject(stale);
    await expect(gateway.loadLaterMessages(historyItem, '2', 'linuxdo:7', undefined, 1)).rejects.toMatchObject(stale);
    await expect(
      gateway.setPolicyAcceptance(announcement, policy, true, {
        ...writeOptions(1),
        expectedIdentityKey: 'linuxdo:7',
        assertPolicyCurrent: () => {}
      })
    ).rejects.toMatchObject(stale);
    expect(readAccess).not.toHaveBeenCalled();
  });

  it('rejects every direct source operation before access or adapter work when the source is disabled', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.markAllRead = vi.fn(async () => ({ confirmed: true }));
    const transport = vi.fn(async () => jsonResponse({ url: 'https://img.example/node.png' }));
    const readAccess = vi.fn(async () => accessFor('nodeseek', 'user', { fetcher: transport }));
    const gateway = nodeSeekGateway(sourceAdapter, { readAccess, sourceAllowed: () => false });
    const item = makeNotification({
      id: 'message:user',
      kind: 'private-message',
      target: { type: 'private-conversation', conversationId: '9' }
    });
    const inbox = inboxRequests(gateway, item, 'nodeseek:user');
    const operations = [
      gateway.getCategories('nodeseek', 'nodeseek:user'),
      inbox.listPage(),
      gateway.readUnreadSnapshot('nodeseek'),
      inbox.loadDetail(),
      inbox.markRead(),
      gateway.replyToConversation(item, 'reply', { ...writeOptions(0), expectedIdentityKey: 'nodeseek:user' }),
      gateway.uploadReplyImage('nodeseek', { ...writeOptions(0), beforeSend: () => {}, ...nodeImage }),
      inbox.markAllRead()
    ];

    await Promise.all(
      operations.map((operation) =>
        expect(operation).rejects.toMatchObject({ reason: 'source-disabled', source: 'nodeseek' })
      )
    );
    expectNoCalls({
      readAccess,
      getCategories: sourceAdapter.getCategories,
      listPage: sourceAdapter.listPage,
      readUnreadSnapshot: sourceAdapter.readUnreadSnapshot,
      loadDetail: sourceAdapter.loadDetail,
      markRead: sourceAdapter.markRead,
      replyToConversation: sourceAdapter.replyToConversation,
      markAllRead: sourceAdapter.markAllRead,
      transport
    });
  });

  it('rechecks source membership after access and adapter awaits so a mid-flight disable cannot continue or return data', async () => {
    let allowed = true;
    const access = Promise.withResolvers<NotificationAdapterAccess>();
    const sourceAdapter = adapter('ok');
    const readAccess = vi.fn(async () => access.promise);
    const gateway = nodeSeekGateway(sourceAdapter, { readAccess, sourceAllowed: () => allowed });

    const stoppedBeforeAdapter = gateway.listPage('nodeseek');
    await vi.waitFor(() => expect(readAccess).toHaveBeenCalledTimes(1));
    allowed = false;
    access.resolve(accessFor('nodeseek'));
    await expect(stoppedBeforeAdapter).rejects.toMatchObject({ reason: 'source-disabled' });
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();

    allowed = true;
    const page = Promise.withResolvers<typeof EMPTY_PAGE>();
    sourceAdapter.listPage = vi.fn(() => page.promise);
    const stoppedAfterAdapter = gateway.listPage('nodeseek');
    await vi.waitFor(() => expect(sourceAdapter.listPage).toHaveBeenCalledTimes(1));
    allowed = false;
    page.resolve(EMPTY_PAGE);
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
    const gateway = nodeSeekGateway(sourceAdapter, {
      readAccess: async () => accessFor('nodeseek', 'user', { fetcher: transport }),
      sourceAllowed: () => allowed
    });

    await expect(
      gateway.markAllRead('nodeseek', { ...writeOptions(0), expectedIdentityKey: 'nodeseek:user' })
    ).rejects.toMatchObject({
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
        return EMPTY_PAGE;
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
      const gateway = nodeSeekGateway(sourceAdapter, {
        privateAccessAllowed,
        privateWriteAllowed: privateAccessAllowed,
        readAccess: async () => accessFor('nodeseek', 'user', { fetcher: transport })
      });
      const item = makeNotification();
      const operations = {
        list: () => gateway.listPage('nodeseek', { expectedIdentityKey: 'nodeseek:user' }),
        snapshot: () => gateway.readUnreadSnapshot('nodeseek'),
        detail: () => gateway.loadDetail(item, 'nodeseek:user'),
        mutate: () =>
          gateway.markRead(
            item,
            { notification: item, title: item.title },
            { ...writeOptions(0), expectedIdentityKey: 'nodeseek:user' }
          )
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
    const gateway = nodeSeekGateway(sourceAdapter, { privateWriteAllowed: () => false });

    await gateway.listPage('nodeseek', { expectedIdentityKey: 'nodeseek:user' });
    expect(sourceAdapter.listPage).toHaveBeenCalledTimes(1);
    await expect(
      gateway.markAllRead('nodeseek', { ...writeOptions(0), expectedIdentityKey: 'nodeseek:user' })
    ).rejects.toMatchObject({
      reason: 'private-access-stale'
    });
    expect(sourceAdapter.markAllRead).not.toHaveBeenCalled();
  });

  it('does no access or adapter work for an explicit empty aggregate allowlist', async () => {
    const sourceAdapter = adapter('ok');
    const readAccess = vi.fn(async () => accessFor('nodeseek'));
    const gateway = nodeSeekGateway(sourceAdapter, { readAccess });

    await expect(gateway.listAllPage({ sources: [] })).resolves.toMatchObject({ items: [], hasMore: false });
    expectNoCalls({ readAccess, listPage: sourceAdapter.listPage });
  });

  it('rejects anonymous or mismatched access before any source request', async () => {
    const sourceAdapter = adapter('ok');
    const gateway = nodeSeekGateway(sourceAdapter, {
      readAccess: async () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:old-user', userId: 'new-user' })
    });

    await expect(gateway.listPage('nodeseek')).rejects.toThrow('账号身份尚未确认');
    expect(sourceAdapter.listPage).not.toHaveBeenCalled();
  });

  function inboxRequests(gateway: ReturnType<typeof nodeSeekGateway>, item: ForumNotification, identity: string) {
    return {
      listPage: () => gateway.listPage(item.source, { expectedIdentityKey: identity }),
      markRead: () =>
        gateway.markRead(
          item,
          { notification: item, title: item.title },
          { ...writeOptions(0), expectedIdentityKey: identity }
        ),
      loadDetail: () => gateway.loadDetail(item, identity),
      markAllRead: () => gateway.markAllRead(item.source, { ...writeOptions(0), expectedIdentityKey: identity })
    };
  }

  it.each([
    ['rejects a list retry after the confirmed account changes', 'listPage'],
    ['rejects a read write when the confirmed account no longer matches the opened notification', 'markRead'],
    ['rejects detail loading when the confirmed account no longer matches the route', 'loadDetail'],
    ['rejects mark-all when the confirmed account no longer matches the selected source', 'markAllRead']
  ] as const)('%s', async (_, operation) => {
    const sourceAdapter = adapter('ok');
    if (operation === 'markAllRead') sourceAdapter.markAllRead = vi.fn(async () => ({ confirmed: true }));
    const gateway = nodeSeekGateway(sourceAdapter, {}, 'new-user');
    const item = makeNotification({ id: 'reply:old-user', title: 'old account notification' });
    const requests = inboxRequests(gateway, item, 'nodeseek:old-user');
    await expect(requests[operation]()).rejects.toThrow('账号状态已变化');
    expect(sourceAdapter[operation]).not.toHaveBeenCalled();
  });

  it('does not start an adapter write after the caller cancels an in-flight access check', async () => {
    const sourceAdapter = adapter('ok');
    const access = Promise.withResolvers<NotificationAdapterAccess>();
    const gateway = nodeSeekGateway(sourceAdapter, { readAccess: async () => access.promise });
    const item = makeNotification();
    const controller = new AbortController();

    const write = gateway.markRead(
      item,
      { notification: item, title: item.title },
      { ...writeOptions(0), expectedIdentityKey: 'nodeseek:user', signal: controller.signal }
    );
    controller.abort();
    access.resolve(accessFor('nodeseek'));

    await expect(write).rejects.toMatchObject({ name: 'AbortError' });
    expect(sourceAdapter.markRead).not.toHaveBeenCalled();
  });

  it('returns an unconfirmed reply without persisting its private body in diagnostics', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.replyToConversation = vi.fn(async () => ({ kind: 'unconfirmed' as const, message: '未确认' }));
    const gateway = nodeSeekGateway(sourceAdapter);
    const item = privateMessageItem('nodeseek', { actor: { name: 'Bob' }, title: '私信' });
    const recordedEvents = await withCapturedDiagnosticEvents(async () => {
      await expect(
        gateway.replyToConversation(item, 'PRIVATE_REPLY_BODY', {
          ...writeOptions(0),
          expectedIdentityKey: 'nodeseek:user'
        })
      ).resolves.toEqual({
        kind: 'unconfirmed' as const,
        message: '未确认'
      });
    });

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
    const gateway = fetcherGateway(
      'nodeseek',
      async () => new Response('{"message":"Invalid API Key"}', { status: 401 }),
      { onSessionExpired },
      'user'
    );
    await expect(
      gateway.uploadReplyImage('nodeseek', { ...writeOptions(0), beforeSend: () => {}, ...nodeImage })
    ).rejects.toMatchObject({
      reason: 'missing_credential',
      nodeImageApiKeyExpired: true
    });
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
    const gateway = fetcherGateway('nodeseek', fetcher, {}, 'user');
    await expect(
      gateway.uploadReplyImage('nodeseek', {
        ...writeOptions(0),
        ...nodeImage,
        beforeSend: () => {
          if (!current) throw new Error('stale');
        }
      })
    ).rejects.toThrow('stale');
    expect(fetcher).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('does not repopulate private upload rules after a session change during the response body', async () => {
    const { prepareBoundedUploadImage } = await import('@/platform/media/boundedUploadImage');
    vi.mocked(prepareBoundedUploadImage).mockClear();
    let epoch = 0;
    const started = Promise.withResolvers<void>();
    const body = Promise.withResolvers<string>();
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      prepareRequestToSend(init);
      const response = linuxDoUploadRuleResponse(url, '7');
      if (!response) throw new Error('Unexpected upload request');
      if (url.endsWith('/latest')) {
        response.text = () => {
          started.resolve();
          return body.promise;
        };
      }
      return response;
    });
    const gateway = fetcherGateway('linuxdo', fetcher, { requestSessionEpoch: () => epoch });
    const pending = gateway.uploadReplyImage('linuxdo', { ...writeOptions(0), ...privateImage, beforeSend: () => {} });
    await started.promise;
    epoch++;
    appQueryClient.removeQueries({ queryKey: forumQueryKeys.source('linuxdo') });
    body.resolve('<html></html>');
    await expect(pending).rejects.toMatchObject({ reason: 'private-access-stale' });
    expect(
      appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules(privateImage.expectedIdentityKey, 0))
    ).toBeUndefined();
    expect(prepareBoundedUploadImage).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname).sort()).toEqual([
      '/latest',
      '/session/current.json',
      '/site.json'
    ]);
  });

  it('stops a private Discourse upload if its route was lost after CSRF', async () => {
    let current = true;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      prepareRequestToSend(init);
      const rules = linuxDoUploadRuleResponse(url, '7');
      if (rules) return rules;
      if (url.endsWith('/t/201.json')) return Response.json(privateReplyTopic(201));
      current = false;
      return Response.json(url.endsWith('/session/csrf') ? { csrf: 'test' } : { short_url: '/uploads/test.png' });
    });
    const gateway = fetcherGateway('linuxdo', fetcher);
    await expect(
      gateway.uploadReplyImage('linuxdo', {
        ...writeOptions(0),
        ...privateImage,
        beforeSend: () => {
          if (!current) throw new Error('route lost');
        }
      })
    ).rejects.toThrow('route lost');
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).not.toContain('/uploads.json');
  });

  it('releases the prepared image without uploading when the original conversation becomes public', async () => {
    const { prepareBoundedUploadImage } = await import('@/platform/media/boundedUploadImage');
    const cleanup = vi.fn();
    vi.mocked(prepareBoundedUploadImage).mockImplementationOnce(async (file) => ({
      file: { uri: file.uri, name: 'sample.png', mimeType: 'image/png', size: 512 },
      cleanup
    }));
    const fetcher = vi.fn<Fetcher>(
      async (url) =>
        linuxDoUploadRuleResponse(url, '7') ?? Response.json({ ...privateReplyTopic(201), archetype: 'regular' })
    );
    const gateway = fetcherGateway('linuxdo', fetcher);
    await expect(
      gateway.uploadReplyImage('linuxdo', { ...writeOptions(0), beforeSend: () => {}, ...privateImage })
    ).rejects.toThrow('该私信已转为公开主题');
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname).sort()).toEqual([
      '/latest',
      '/session/current.json',
      '/site.json',
      '/t/201.json'
    ]);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('uploads private-message images through the existing NodeImage and Discourse clients', async () => {
    const file = {
      uri: 'file:///PRIVATE_IMAGE_NAME.png',
      name: 'PRIVATE_IMAGE_NAME.png',
      mimeType: 'image/png'
    };
    const nodeFetcher = vi.fn(async () => jsonResponse({ url: 'https://img.example/node.png' }));
    const nodeGateway = fetcherGateway('nodeseek', nodeFetcher, {}, 'user');
    const recordedEvents = await withCapturedDiagnosticEvents(async () => {
      await expect(
        nodeGateway.uploadReplyImage('nodeseek', {
          ...writeOptions(0),
          beforeSend: () => {},
          expectedIdentityKey: 'nodeseek:user',
          file,
          nodeImageApiKey: 'PRIVATE_NODEIMAGE_KEY'
        })
      ).resolves.toEqual({ markup: '![PRIVATE_IMAGE_NAME.png](https://img.example/node.png)' });
    });
    expect(nodeFetcher).toHaveBeenCalledWith(
      'https://api.nodeimage.com/api/upload',
      expect.objectContaining({ method: 'POST' })
    );
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        source: 'nodeseek',
        operation: 'notification-upload',
        phase: 'finish',
        outcome: 'success'
      })
    );
    expect(JSON.stringify(recordedEvents)).not.toMatch(/PRIVATE_IMAGE_NAME|PRIVATE_NODEIMAGE_KEY/);

    const discourseFetcher = vi.fn<Fetcher>(async (input) => {
      const url = String(input);
      const rules = linuxDoUploadRuleResponse(url, 'user');
      if (rules) return rules;
      if (url.endsWith('/t/201.json')) return Response.json(privateReplyTopic(201));
      return Response.json(
        url.endsWith('/session/csrf') ? { csrf: 'csrf-token' } : { short_url: '/uploads/linux.png' }
      );
    });
    const discourseGateway = createNotificationGateway({
      readAccess: async () => accessFor('linuxdo', 'user', { fetcher: discourseFetcher, userAgent: 'test-agent' })
    });
    await expect(
      discourseGateway.uploadReplyImage('linuxdo', {
        ...writeOptions(0),
        beforeSend: () => {},
        expectedIdentityKey: 'linuxdo:user',
        privateConversationId: '201',
        file
      })
    ).resolves.toEqual({ markup: '![PRIVATE_IMAGE_NAME.png](https://linux.do/uploads/linux.png)' });
    const paths = discourseFetcher.mock.calls.map(([url]) => String(url));
    expect(paths.slice(0, 3).sort()).toEqual([
      'https://linux.do/latest',
      'https://linux.do/session/current.json',
      'https://linux.do/site.json'
    ]);
    expect(paths.slice(3)).toEqual([
      'https://linux.do/t/201.json',
      'https://linux.do/session/csrf',
      'https://linux.do/uploads.json'
    ]);

    const upload = discourseFetcher.mock.calls.at(-1)?.[1];
    expect(upload?.method).toBe('POST');
    expect((upload?.body as FormData).get('for_private_message')).toBe('true');

    const yaohuoSessionExpired = vi.fn();
    const yaohuoFetcher = vi.fn<Fetcher>(async () =>
      jsonResponse({ code: 200, data: { url: 'https://img.meituan.net/yaohuo-pm.jpg' } })
    );
    const yaohuoGateway = fetcherGateway(
      'yaohuo',
      (input, init) =>
        init?.method === 'OPTIONS' ? Promise.resolve(mockYaohuoUploadCapability(input)) : yaohuoFetcher(input, init),
      { onSessionExpired: yaohuoSessionExpired }
    );
    const yaohuoFile = { ...file, size: 512 };
    const uploadYaohuo = () =>
      yaohuoGateway.uploadReplyImage('yaohuo', {
        ...writeOptions(0),
        beforeSend: () => {},
        expectedIdentityKey: 'yaohuo:7',
        file: yaohuoFile
      });
    await expect(uploadYaohuo()).resolves.toEqual({ markup: '[img]https://img.meituan.net/yaohuo-pm.jpg[/img]' });
    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://aapi.helioho.st/upload.php',
      expect.objectContaining({ method: 'POST' })
    );

    yaohuoFetcher.mockResolvedValueOnce(jsonResponse({ code: 401, msg: 'unauthorized' }, { status: 401 }));
    await expect(uploadYaohuo()).rejects.toThrow('图床上传失败');
    expect(yaohuoSessionExpired).not.toHaveBeenCalled();
  });

  it('keeps LinuxDo composer requests on the captured identity and guards CSRF before POST', async () => {
    let identityCurrent = true;
    const privateAccessAllowed = vi.fn((_source: NotificationSource, identityKey: string) => {
      expect(identityKey).toBe('linuxdo:alice');
      return identityCurrent;
    });
    const transport = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/session/csrf')) {
        identityCurrent = false;
        return Response.json({ csrf: 'token' });
      }
      return Response.json({ usage_count: 1 });
    });
    const gateway = createNotificationGateway({
      privateWriteAllowed: privateAccessAllowed,
      readAccess: async () => accessFor('linuxdo', 'alice', { fetcher: transport, userAgent: 'test-agent' })
    });

    await expect(
      gateway.recordLinuxDoTemplateUse('7', { ...writeOptions(0), expectedIdentityKey: 'linuxdo:alice' })
    ).rejects.toMatchObject({
      reason: 'private-access-stale'
    });
    expect(transport.mock.calls.map(([url]) => String(url))).toEqual(['https://linux.do/session/csrf']);
    expect(privateAccessAllowed).toHaveBeenCalled();
  });

  it('stops an aborted LinuxDo composer request before reading access', async () => {
    const readAccess = vi.fn(async () => accessFor('linuxdo', 'alice'));
    const gateway = createNotificationGateway({ readAccess });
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
        notificationSources.map((source) => [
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
        readAccess: async (source) => accessFor(source)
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
      ...EMPTY_PAGE,
      cursor: cursor === 'same' ? 'same' : cursor === 'current' ? 'next' : null,
      hasMore: true
    }));
    const gateway = nodeSeekGateway(sourceAdapter);

    await expect(gateway.getCategories('nodeseek', 'nodeseek:user')).resolves.toEqual([{ id: 'all', label: '全部' }]);
    await expect(gateway.listPage('nodeseek', { categoryId: 'messages' })).resolves.toMatchObject({
      cursor: null,
      hasMore: false
    });
    expect(sourceAdapter.listPage).toHaveBeenCalledWith(expect.objectContaining({ categoryId: 'messages' }));
    await expect(gateway.listPage('nodeseek', { cursor: 'same' })).resolves.toMatchObject({
      cursor: null,
      hasMore: false,
      quality: 'partial'
    });
    await expect(gateway.listPage('nodeseek', { cursor: 'current' })).resolves.toMatchObject({
      cursor: 'next',
      hasMore: true
    });
  });

  it('records source diagnostics without persisting notification content', async () => {
    const sourceAdapter = adapter('ok');
    sourceAdapter.listPage = vi.fn(async () => ({
      ...EMPTY_PAGE,
      items: [
        makeNotification({
          id: 'private-id',
          actor: { name: 'PRIVATE_ACTOR' },
          title: 'PRIVATE_TITLE',
          preview: 'PRIVATE_PREVIEW'
        })
      ]
    }));
    const gateway = nodeSeekGateway(sourceAdapter);
    const events = await withCapturedDiagnosticEvents(async () => {
      await gateway.listPage('nodeseek');
    });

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
        { ...EMPTY_PAGE, cursor: cursor || null, hasMore: Boolean(cursor) },
        {
          parserVariant: 'nodeseek-notifications',
          candidateCount: cursor ? 2 : 0,
          validCount: 0,
          isExpectedEmpty: !cursor
        }
      )
    );
    const gateway = nodeSeekGateway(sourceAdapter);
    const events = await withCapturedDiagnosticEvents(async () => {
      await gateway.listPage('nodeseek');
      await gateway.listPage('nodeseek', { cursor: 'PRIVATE_CURSOR' });
    });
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
