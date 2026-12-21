import { inactiveReadingDependencies } from '../../helpers/reading';
import { aggregateQueryPlan } from '../../helpers/readPlans';
import { nodeSeekComment, encodeNodeSeekPayload, encodeNodeSeekPostData } from '../../helpers/nodeSeekPayload';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { htmlResponse, jsonResponse } from '../../helpers/jsonResponse';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs as scope } from '@/platform/query/sessionEpochs';
import { removeDeletedYaohuoTopic } from '@/platform/query/topicViews';
import * as v2exReader from '@/sources/v2ex/reader';
import { getFeed } from '@/sources/feedRead';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { registerForumReadResponseEvidence, runForumSourceReadAttempt } from '@/sources/forumSourceReadAttempt';
import { loadLinuxDoInteractionConfig } from '@/sources/linuxdo/interactionConfig';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import { loadLinuxDoTopicEditContext } from '@/sources/linuxdo/topicEditing';
import { loadNodeSeekTopicEditContext } from '@/sources/nodeseek/topicEditing';
import { getLinuxDoCreditTransactions } from '@/sources/linuxdo/credit';
import { getLinuxDoLevelProfile } from '@/sources/linuxdo/level';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { searchTopics } from '@/sources/searchRead';
import { getTopic } from '@/sources/sourceRead';
import { readAccountStatus } from '@/sources/accountRead';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { browserFetchIntentFromInit, withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import {
  createLinuxDoWebViewFallbackFetcher,
  LinuxDoHiddenBrowserFailureError
} from '@/sources/linuxdo/browserFallback';
import { getLinuxDoCurrentUserIdentity } from '@/sources/linuxdo/account';
import { createNodeSeekWebViewFallbackFetcher } from '@/sources/nodeseek/browserFallback';
import { getNodeSeekCurrentUserIdentity, getNodeSeekReplies } from '@/sources/nodeseek/reader';
import { nodeSeekNotificationAdapter } from '@/sources/nodeseek/notifications';
import { getNodeSeekPageAccountOverview } from '@/sources/nodeseek/accountData';
import { forumBrowserResponse } from '@/features/account/browserFetchQueue';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  setDiagnosticWriter,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { recoverReadNetworkRuntime } from '@/platform/network/networkProxy';
import { getReadNetworkRuntimeSnapshot } from '@/platform/network/readNetworkRuntime';

const { emptySecureStore } = await vi.hoisted(() => import('../../helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

vi.mock('react-native', () => ({ NativeModules: {} }));

import { htmlFetcher, createReadGateway, html, nodeSeekPayload } from './fixtures';
import { expectCalledOnce } from '../../unit/checks';
import { textFetcher } from '../../helpers/textFetcher';

const TURNSTILE_HTML = '<html><div class="cf-turnstile"></div></html>';
const JUST_A_MOMENT_TURNSTILE_HTML = '<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>';
const EMPTY_LINUXDO_FEED = { topic_list: { topics: [] } };

function nodeSeekFallback(
  defaultFetcher: Fetcher,
  webViewFetcher: Fetcher,
  extra?: Omit<Parameters<typeof createNodeSeekWebViewFallbackFetcher>[0], 'defaultFetcher' | 'webViewFetcher'>
) {
  return createNodeSeekWebViewFallbackFetcher({ defaultFetcher, webViewFetcher, ...extra });
}

function linuxDoFallback(
  defaultFetcher: Fetcher,
  webViewFetcher: Fetcher,
  extra?: Omit<Parameters<typeof createLinuxDoWebViewFallbackFetcher>[0], 'defaultFetcher' | 'webViewFetcher'>
) {
  return createLinuxDoWebViewFallbackFetcher({ defaultFetcher, webViewFetcher, ...extra });
}

function readGateway(fetcher: Fetcher) {
  return createReadGateway({
    ...inactiveReadingDependencies(),
    onSessionExpired: () => undefined,
    requestAccountRecheck: () => undefined,
    pendingLinuxDoReadRecheck: () => undefined,
    anonymousFetcher: fetcher,
    fetcher,
    linuxDoUserAgent: () => 'LinuxDo UA',
    nodeSeekUserAgent: () => 'NodeSeek UA'
  });
}

function challengeResponse(body = TURNSTILE_HTML, status = 403) {
  return new Response(body, { status, headers: { 'cf-mitigated': 'challenge' } });
}

function failedDirectFetcher() {
  return vi.fn(async () => {
    throw new TypeError('Network request failed');
  });
}

function abortableHangingFetcher(errorFactory: () => unknown = () => new DOMException('aborted', 'AbortError')) {
  return vi.fn(
    (_input: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(errorFactory()), { once: true });
      })
  );
}

function recoverySpy(generation = 2) {
  return vi.fn(async () => ({ ok: true, generation }));
}

function failingRecoverySpy(message = 'native recovery unavailable') {
  return vi.fn(async () => {
    throw new Error(message);
  });
}

function nodeSeekListHtml(id: string | number, title: string, extra = '') {
  return `${extra}<ul class="post-list"><li class="post-list-item"><div class="post-title"><a href="/post-${id}-1">${title}</a></div><div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div></li></ul>`;
}

function nodeSeekDetailHtml(id: string | number, title: string, body = '正文', extra = '') {
  return `${extra}<a class="post-title" href="/post-${id}-1">${title}</a><div class="content-item"><article class="post-content"><p>${body}</p></article></div>`;
}

function linuxDoTopicJson(id: number, title: string) {
  return jsonResponse({
    id,
    title,
    created_at: '2026-05-21T00:00:00.000Z',
    posts_count: 1,
    post_stream: {
      stream: [1],
      posts: [
        { id: 1, post_number: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-21T00:00:00.000Z' }
      ]
    }
  });
}

function pollTopicPayload(postId: number, title: string) {
  return encodeNodeSeekPostData({
    postId,
    title,
    op: { name: 'alice' },
    comments: [
      nodeSeekComment(1, 'alice', '提交投票 nsapp://vote?id=2443', { createdDate: '2026-08-09T00:00:00.000Z' })
    ]
  });
}

function linuxDoAccountFallback(webViewFetcher: Fetcher, recoverReadChannel: () => Promise<unknown>) {
  return linuxDoFallback(failedDirectFetcher(), webViewFetcher, { recoverReadChannel });
}

function callArg<T = string>(mock: { mock: { calls: unknown[][] } }, callIndex = 0, argIndex = 0) {
  return mock.mock.calls[callIndex]?.[argIndex] as T | undefined;
}

function readAccountWith(
  site: 'linuxdo' | 'nodeseek',
  fetcher: Parameters<typeof readAccountStatus>[1]['fetcher'],
  readManagedCookieHeader?: Parameters<typeof readAccountStatus>[1]['readManagedCookieHeader']
) {
  return readAccountStatus(site, {
    fetcher,
    linuxDoUserAgent: 'LinuxDo UA',
    nodeSeekUserAgent: 'NodeSeek UA',
    readManagedCookieHeader:
      readManagedCookieHeader ??
      (async () => ({ status: 'ok', header: site === 'linuxdo' ? '_t=session' : 'session=present' })),
    signal: new AbortController().signal
  });
}

it.each([3, 4])(
  'does not restore a deleted Yaohuo topic from %i original entries on the next aggregate page (WRITE-07)',
  async (count) => {
    const list = Array.from(
      { length: count },
      (_, index) =>
        `<div class="listdata"><a href="/bbs-${index + 1}.html">topic ${index + 1}</a>/alice/阅1/05-20 10:0${index}</div>`
    ).join('');
    const options = {
      source: 'all',
      includedSources: ['yaohuo', 'v2ex'],
      limit: 2,
      fetcher: vi.fn(async (url: string) => {
        if (!url.includes('book_list.aspx')) throw new Error('Unexpected request');
        return new Response(list);
      })
    } as const;
    const client = new QueryClient();
    const key = forumQueryKeys.feed(aggregateQueryPlan('feed'));
    const adapter = vi.spyOn(v2exReader, 'getV2exFeed').mockResolvedValue({ items: [], errors: {}, hasMore: false });
    try {
      const first = await getFeed(options);
      expect(first.items).toHaveLength(2);
      const next = { ...options, page: first.nextPage!, cursor: first.nextCursor! };
      const before = await getFeed(next);
      expect(before.items).toHaveLength(count - 2);
      const [deleted, ...others] = before.items;
      const data = { pages: [first], pageParams: [{ page: 1 }] };
      client.setQueryData(key, data);
      removeDeletedYaohuoTopic(client, { sessionEpoch: scope.yaohuo, topicId: deleted.id, authorId: '7' });
      const page = client.getQueryData<typeof data>(key)!.pages[0];
      expect(page.items).toEqual(first.items);
      if (others.length) {
        const after = await getFeed({ ...options, page: page.nextPage!, cursor: page.nextCursor! });
        expect(after.items).toEqual(others);
      } else {
        expect(page.hasMore).toBe(false);
        expect(page.nextPage).toBeNull();
        expect(page.nextCursor).toBeFalsy();
      }
      expect(options.fetcher).toHaveBeenCalledTimes(1);
    } finally {
      adapter.mockRestore();
      client.clear();
    }
  }
);

describe('Android local sources', () => {
  it.each(['interaction', 'creation', 'edit', 'node-edit', 'credit', 'level'] as const)(
    'commits typed read responses for %s',
    async (operation) => {
      if (operation === 'level') {
        vi.spyOn(AsyncStorage, 'getItem').mockResolvedValueOnce(null);
        vi.spyOn(AsyncStorage, 'setItem').mockResolvedValueOnce();
      }
      const source = operation === 'node-edit' ? 'nodeseek' : 'linuxdo';
      const fixture = createTopicEditTransport(source);
      const commits: string[] = [];
      const paths: string[] = [];
      const transport: Fetcher = async (url, init) => {
        const path = new URL(url).pathname;
        let response: Response;
        if (operation === 'level')
          response = jsonResponse({ user_summary: { user: { username: 'proof', trust_level: 1 }, days_visited: 4 } });
        else if (operation === 'credit')
          response = jsonResponse(
            path.includes('current')
              ? { current_user: { id: 42, username: 'proof' } }
              : {
                  error_msg: '',
                  data: path.includes('user-info')
                    ? { id: '42', username: 'proof', available_balance: '5', pending_balance: '1' }
                    : { page: 1, page_size: 20, total: 0, orders: [] }
                }
          );
        else response = await fixture.fetcher(url, init);
        paths.push(path);
        registerForumReadResponseEvidence(init, response, {
          source,
          kind: 'fallback',
          ordinal: paths.length,
          commit: async () => {
            commits.push(path);
          }
        });
        return response;
      };
      await runForumSourceReadAttempt<unknown>(
        source,
        transport,
        (fetcher) => {
          const options = { fetcher, userAgent: 'fixture', identityKey: `${source}:42`, topicId: '123' };
          switch (operation) {
            case 'interaction':
              return loadLinuxDoInteractionConfig(options);
            case 'creation':
              return loadLinuxDoTopicCreationContext(options);
            case 'node-edit':
              return loadNodeSeekTopicEditContext(options);
            case 'edit':
              return loadLinuxDoTopicEditContext(options);
            case 'level':
              return getLinuxDoLevelProfile(options);
            case 'credit':
              return getLinuxDoCreditTransactions({ ...options, userId: '42', username: 'proof', page: 1 });
          }
        },
        () => true
      );
      expect(commits.sort()).toEqual(paths.sort());
      expect(commits.length).toBeGreaterThan(0);
    }
  );

  afterEach(() => {
    if (vi.isFakeTimers()) {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    setDiagnosticWriter(null);
  });

  it('does not expire the LINUX DO identity for a transport rejection without a session response', async () => {
    const error = Object.assign(new Error('HTTP 401'), { status: 401, reason: 'http-401' });
    await expect(
      readAccountWith('linuxdo', async () => {
        throw error;
      })
    ).rejects.toBe(error);
  });

  it.each(['same', 'anonymous', 'rotates again'] as const)(
    'rechecks an anonymous result from a superseded LINUX DO login cookie once (%s)',
    async (next) => {
      let generation = 0;
      const readHeader = async () => ({ status: 'ok' as const, header: `_t=fixture-${generation}` });
      const fetcher = vi.fn(async () => {
        if (generation === 0 || next === 'rotates again') {
          generation++;
          return new Response(null, { status: 404 });
        }
        return next === 'anonymous'
          ? Response.json({ error_type: 'not_logged_in' }, { status: 403 })
          : Response.json({ current_user: { username: 'alice' } });
      });
      const check = readAccountWith('linuxdo', fetcher, readHeader);
      if (next === 'rotates again') await expect(check).rejects.toThrow('凭据已更新');
      else
        await expect(check).resolves.toMatchObject({
          session: next === 'anonymous' ? { status: 'anonymous' } : { currentUser: { username: 'alice' } }
        });
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    [
      'guest controls',
      '<header><a class="btn" href="/signIn.html">登录</a><a class="btn" href="/register.html">注册</a></header>'
    ],
    ['explicit-null account bridge', '<meta name="nodeseekAccountState" content="anonymous">']
  ])('recognizes a NodeSeek guest from rendered %s', async (_source, content) => {
    const normalFetcher = htmlFetcher(nodeSeekListHtml(743010, 'Public topic'));
    const webViewFetcher = htmlFetcher(content);
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    await expect(getNodeSeekCurrentUserIdentity({ fetcher })).rejects.toMatchObject({
      loginRequired: true,
      reason: 'expired'
    });
    expectCalledOnce({ normalFetcher, webViewFetcher });
  });

  it('keeps explicit direct NodeSeek account evidence on the fast path', async () => {
    const normalFetcher = htmlFetcher(
      '<link rel="stylesheet" href="/site.css"><style>.unrelated-dialog { display: none }</style><header><a class="btn" href="/signIn.html">登录</a><a class="btn" href="/register.html">注册</a></header>'
    );
    const webViewFetcher = vi.fn(async () => {
      throw new Error('WebView should not run for explicit direct identity evidence');
    });
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    await expect(getNodeSeekCurrentUserIdentity({ fetcher })).rejects.toMatchObject({
      loginRequired: true,
      reason: 'expired'
    });
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for NodeSeek when the HTML is already readable', async () => {
    const normalFetcher = htmlFetcher(nodeSeekDetailHtml(743010, 'NodeSeek normal detail', '正常正文'));
    const webViewFetcher = htmlFetcher('<html>webview fallback should not be used</html>');
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const topic = await getTopic({ source: 'nodeseek', id: '743010', fetcher });

    expect(topic.title).toBe('NodeSeek normal detail');
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('keeps WebView fallback disabled when the runtime disallows it', async () => {
    const direct = challengeResponse();
    const webViewFetcher = textFetcher('private');
    const fetcher = nodeSeekFallback(
      vi.fn(async () => direct),
      webViewFetcher,
      {
        allowWebViewFallback: () => false
      }
    );

    await expect(fetcher('https://www.nodeseek.com/api/topics')).resolves.toBe(direct);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for readable NodeSeek lists that include challenge scripts', async () => {
    const normalFetcher = htmlFetcher(
      nodeSeekListHtml(
        743013,
        'NodeSeek direct list row',
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>'
      )
    );
    const webViewFetcher = htmlFetcher(nodeSeekListHtml(743014, 'NodeSeek WebView list row'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const result = await getFeed({ source: 'nodeseek', fetcher });

    expect(result.items.map((item) => item.title)).toEqual(['NodeSeek direct list row']);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for readable NodeSeek details despite security titles and challenge scripts', async () => {
    const normalFetcher = htmlFetcher(
      nodeSeekDetailHtml(
        743015,
        'NodeSeek direct detail',
        '直接正文讨论“正在进行安全验证”提示',
        '<title>NodeSeek | security check</title><div class="cf-turnstile"></div>'
      )
    );
    const webViewFetcher = htmlFetcher(nodeSeekDetailHtml(743015, 'NodeSeek WebView detail', '兜底正文'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const topic = await getTopic({ source: 'nodeseek', id: '743015', fetcher });

    expect(topic.title).toBe('NodeSeek direct detail');
    expect(topic.contentHtml).toContain('直接正文讨论');
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('passes JSON through without buffering a duplicate body while preserving challenge headers', async () => {
    const direct = jsonResponse({ count: 42 });
    const clone = vi.spyOn(direct, 'clone');
    const challenge = jsonResponse({}, { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    const normalFetcher = vi.fn().mockResolvedValueOnce(direct).mockResolvedValueOnce(challenge);
    const webViewFetcher = textFetcher('verified');
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);
    const url = 'https://www.nodeseek.com/api/example';
    const received = await fetcher(url);
    expect(received).toBe(direct);
    await expect(received.json()).resolves.toEqual({ count: 42 });
    expect(clone.mock.calls.length).toBe(0);
    await fetcher(url);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves a NodeSeek permission 403 without entering verification fallback', async () => {
    const normalFetcher = vi.fn(async () =>
      htmlResponse(
        '<html><title>NodeSeek</title><body><div class="notice">权限不足，需要等级 2 才能查看该主题。</div></body></html>',
        { status: 403 }
      )
    );
    const webViewFetcher = htmlFetcher('<html>unexpected fallback</html>');
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const topic = await getTopic({ source: 'nodeseek', id: '743015', fetcher });

    expect(topic.accessRequirement).toMatchObject({ type: 'level', label: '需等级' });
    expect(topic.contentHtml).toContain('权限不足，需要等级 2');
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('preserves a readable NodeSeek 403 with the security-check title without entering verification fallback', async () => {
    const body = `
      <title>NodeSeek | security check</title>
      <a class="post-title" href="/post-743015-1">NodeSeek readable detail</a>
      <article class="post-content"><p>可读正文仍保留原始 HTTP 状态</p></article>
    `;
    const direct = htmlResponse(body, { status: 403 });
    const normalFetcher = vi.fn(async () => direct);
    const webViewFetcher = htmlFetcher('<html>unexpected fallback</html>');
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const response = await fetcher('https://www.nodeseek.com/post-743015-1');

    expect(response).toBe(direct);
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe(body);
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for readable embedded NodeSeek details that include challenge scripts', async () => {
    const directPayload = encodeNodeSeekPostData({
      title: 'NodeSeek direct embedded detail',
      op: { name: 'alice' },
      comments: [nodeSeekComment(1, 'alice', '直接嵌入正文', { createdDate: '2026-05-21T00:00:00.000Z' })]
    });
    const normalFetcher = htmlFetcher(`<script>${directPayload}</script><div class="cf-turnstile"></div>`);
    const webViewFetcher = htmlFetcher(nodeSeekDetailHtml(743016, 'NodeSeek WebView embedded detail', '兜底正文'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const decode = vi.spyOn(JSON, 'parse');
    try {
      const topic = await getTopic({ source: 'nodeseek', id: '743016', fetcher });
      expect(topic.title).toBe('NodeSeek direct embedded detail');
      const data = Buffer.from(directPayload, 'base64').toString();
      expect(decode.mock.calls.filter(([input]) => input === data).length).toBe(1);
    } finally {
      decode.mockRestore();
    }
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each([200, 403])(
    'does not send NodeSeek JSON business responses with status %i to the verification WebView',
    async (status) => {
      const normalFetcher = vi.fn(async () =>
        Response.json(
          {
            ok: true,
            message:
              'ordinary API data mentioning cf-turnstile, challenge-platform and <title>NodeSeek | security check</title>'
          },
          { status }
        )
      );
      const webViewFetcher = vi.fn(async () => jsonResponse({ ok: false, message: 'unexpected fallback' }));
      const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

      const response = await fetcher('https://www.nodeseek.com/api/account/status');

      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
      expect(webViewFetcher).not.toHaveBeenCalled();
    }
  );

  it.each([200, 403])('preserves a background account JSON response with status %i', async (status) => {
    const body = { message: 'business response', atMe: 2, reply: 1, messageCount: 3 };
    const direct = Response.json(body, { status });
    const webViewFetcher = vi.fn(async () => jsonResponse({ message: 'unexpected fallback' }));
    const fetcher = nodeSeekFallback(
      vi.fn(async () => direct),
      webViewFetcher
    );

    const response = await fetcher(
      'https://www.nodeseek.com/api/notification/unread-count',
      withBrowserFetchIntent({}, { owner: 'account', priority: 'background' })
    );

    expect(response).toBe(direct);
    await expect(response.json()).resolves.toEqual(body);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'cancel', 'body-error'] as const)(
    'settles a NodeSeek HTML body inspection on %s',
    async (reason) => {
      vi.useFakeTimers();
      const body = Promise.withResolvers<string>();
      const response = htmlResponse('fixture');
      const clone = new Response();
      const read = vi.spyOn(clone, 'text').mockReturnValue(body.promise);
      vi.spyOn(response, 'clone').mockReturnValue(clone);
      const web = htmlFetcher('recovered');
      const controller = new AbortController();
      const fetcher = nodeSeekFallback(async () => response, web);
      const operation = fetcher('https://www.nodeseek.com/post-1-1', { signal: controller.signal });
      const check =
        reason === 'cancel' ? expect(operation).rejects.toThrow() : expect(operation).resolves.toBeInstanceOf(Response);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledOnce();
        if (reason === 'cancel') controller.abort();
        else if (reason === 'body-error') body.reject(new Error('body read failed'));
        else await vi.advanceTimersByTimeAsync(8_100);
        await check;
        expect(web).toHaveBeenCalledTimes(reason === 'cancel' ? 0 : 1);
      } finally {
        body.resolve('');
      }
    }
  );

  it('preserves a non-challenge account HTML denial instead of treating it as missing identity', async () => {
    const direct = htmlResponse('<title>Forbidden</title><div class="notice">权限不足</div>', { status: 403 });
    const webViewFetcher = htmlFetcher('<a href="/api/account/signOut">退出</a>');
    const fetcher = nodeSeekFallback(async () => direct, webViewFetcher);

    const response = await fetcher(
      'https://www.nodeseek.com/',
      withBrowserFetchIntent({}, { owner: 'account', priority: 'background' })
    );

    expect(response).toBe(direct);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'reads NodeSeek unread counters through the managed transport after challenge=%s',
    async (challenge) => {
      const counters = { atMe: 2, reply: 1, message: 3 };
      const defaultFetcher = vi.fn<typeof fetch>(async () =>
        challenge
          ? htmlResponse('<title>NodeSeek | security check</title><body>Checking</body>', { status: 403 })
          : jsonResponse(counters)
      );
      const webViewFetcher = vi.fn(async () => jsonResponse(counters));
      const fetcher = nodeSeekFallback(defaultFetcher, webViewFetcher);

      await expect(
        nodeSeekNotificationAdapter.readUnreadSnapshot({
          fetcher,
          identityKey: 'nodeseek:7',
          userId: '7',
          userAgent: 'WebView UA'
        })
      ).resolves.toMatchObject({ total: 6 });
      expect(browserFetchIntentFromInit(defaultFetcher.mock.calls[0]?.[1])).toEqual({
        owner: 'account',
        priority: 'background'
      });
      expect(webViewFetcher).toHaveBeenCalledTimes(challenge ? 1 : 0);
    }
  );

  it('recovers NodeSeek account data when direct HTML has identity controls but no embedded user', async () => {
    const defaultFetcher = vi.fn<typeof fetch>(async () =>
      html('<a class="Username" href="/space/7">alice</a><ul><li class="post-list-item">Feed</li></ul>')
    );
    const payload = encodeNodeSeekPayload({ user: { member_id: 7, member_name: 'alice', coin: 0, stardust: -2 } });
    const webViewFetcher = vi.fn<typeof fetch>(async () => html(`<script>${payload}</script>`));
    const fetcher = nodeSeekFallback(defaultFetcher, webViewFetcher);

    await expect(getNodeSeekPageAccountOverview({ userId: '7', fetcher })).resolves.toMatchObject({
      coin: 0,
      stardust: -2
    });
    expect(browserFetchIntentFromInit(defaultFetcher.mock.calls[0]?.[1])).toEqual({
      owner: 'account-overview',
      priority: 'foreground'
    });
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves a bridged NodeSeek JSON business denial that mentions a security title', async () => {
    const body = JSON.stringify({ message: '<title>NodeSeek | security check</title>' });
    await expect(
      nodeSeekNotificationAdapter.readUnreadSnapshot({
        identityKey: 'nodeseek:7',
        userId: '7',
        userAgent: 'WebView UA',
        fetcher: async () =>
          forumBrowserResponse(body, false, 403, 'https://www.nodeseek.com/api/notification/unread-count')
      })
    ).rejects.toMatchObject({ loginRequired: true });
  });

  it.each([
    {
      label: 'plain Cloudflare discussion text',
      path: '/help/cloudflare',
      text: 'Ordinary documentation mentioning cf-turnstile and challenge-platform.',
      expected: 'Ordinary documentation'
    },
    {
      label: 'Chinese verification discussion text',
      path: '/help/security-copy',
      text: '普通文档讨论“正在进行安全验证”和“安全服务防护恶意自动程序”的提示文案。',
      expected: '普通文档'
    }
  ])('does not treat $label as a NodeSeek challenge page', async ({ expected, path, text }) => {
    const normalFetcher = htmlFetcher(`
      <html><body><article>
        ${text}
      </article></body></html>
    `);
    const webViewFetcher = htmlFetcher('<html>unexpected fallback</html>');
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const response = await fetcher(`https://www.nodeseek.com${path}`);

    await expect(response.text()).resolves.toContain(expected);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each(['Cloudflare', 'NodeSeek security check'])(
    'reads the browser topic response after a %s 403',
    async (challenge) => {
      const recordedEvents = captureDiagnosticEvents();
      const normalFetcher = vi.fn(async () =>
        challenge === 'Cloudflare'
          ? htmlResponse(JUST_A_MOMENT_TURNSTILE_HTML, { status: 403, headers: { 'cf-mitigated': 'challenge' } })
          : htmlResponse(
              '<html><head><title>NodeSeek | security check</title></head><body>Checking your connection</body></html>',
              { status: 403 }
            )
      );
      const webViewFetcher = htmlFetcher(nodeSeekDetailHtml(743011, 'NodeSeek fallback detail', '兜底正文'));
      const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

      const topic = await getTopic({ source: 'nodeseek', id: '743011', fetcher });

      expect(topic.title).toBe('NodeSeek fallback detail');
      expect(topic.contentHtml).toContain('兜底正文');
      expectCalledOnce({ normalFetcher, webViewFetcher });
      expect(callArg(webViewFetcher)).toBe('https://www.nodeseek.com/post-743011-1');
      const events = recordedEvents.filter(({ operation }) => operation === 'transport-fallback');
      expect(events).toEqual([
        expect.objectContaining({ phase: 'intent', source: 'nodeseek', reason: 'verification_required' }),
        expect.objectContaining({
          phase: 'transport',
          channel: 'direct',
          status: 403,
          reason: 'verification_required'
        }),
        expect.objectContaining({ phase: 'transport', channel: 'webview', status: 200 }),
        expect.objectContaining({ phase: 'finish', outcome: 'success', channel: 'webview' })
      ]);
      expect(JSON.stringify(events)).not.toMatch(/743011|post-|https?:|cf-turnstile/);
    }
  );

  it('starts the caller timeout handoff when NodeSeek enters the WebView fallback', async () => {
    vi.useFakeTimers();
    const fallback = Promise.withResolvers<Response>();
    const normalFetcher = vi.fn(async () => challengeResponse());
    const webViewFetcher = vi.fn(() => fallback.promise);
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const topicPromise = getTopic({ source: 'nodeseek', id: '743023', fetcher, timeoutMs: 100 });
    let outcome: { topic?: Awaited<typeof topicPromise>; error?: unknown } | undefined;
    void topicPromise.then(
      (topic) => {
        outcome = { topic };
      },
      (error) => {
        outcome = { error };
      }
    );

    await vi.advanceTimersByTimeAsync(200);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
    expect(outcome).toBeUndefined();

    fallback.resolve(
      html(nodeSeekDetailHtml(743023, 'NodeSeek queued fallback detail', 'fallback timeout starts after dispatch'))
    );
    await expect(topicPromise).resolves.toMatchObject({ title: 'NodeSeek queued fallback detail' });
  });

  it('keeps NodeSeek direct and WebView fallback stages on the caller trace', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open');
    const fallbackFetcher = nodeSeekFallback(
      async () => challengeResponse(),
      async () => html(nodeSeekDetailHtml(743019, 'NodeSeek shared trace detail'))
    );

    const topic = await getTopic({
      source: 'nodeseek',
      id: '743019',
      fetcher: withDiagnosticFetcher(trace, fallbackFetcher)
    });
    finishDiagnosticTrace(trace, 'success');

    expect(topic.title).toBe('NodeSeek shared trace detail');
    expect(new Set(events.map((event) => event.traceId))).toEqual(new Set([trace.traceId]));
    expect(events.filter((event) => event.phase === 'intent')).toHaveLength(1);
    expect(events.filter((event) => event.phase === 'finish')).toHaveLength(1);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'transport', channel: 'direct', state: 'fallback' }),
        expect.objectContaining({ phase: 'transport', channel: 'webview', state: 'finish' })
      ])
    );
  });

  it('keeps NodeSeek edit metadata when replies use the WebView fallback', async () => {
    const payload = encodeNodeSeekPostData({
      postId: 806638,
      comments: [
        {
          commentId: 100,
          floorIndex: 0,
          poster: { name: 'gijia', uid: 18478 },
          markdown: '论坛邮箱！',
          time: { createdDate: '2026-07-04T06:06:00.000Z' }
        },
        {
          commentId: 812345,
          floorIndex: 12,
          poster: { name: '凡想世界', uid: 54874, isMe: true },
          markdown: 'Bd',
          time: { createdDate: '2026-07-04T06:34:00.000Z' }
        }
      ]
    });
    const normalFetcher = vi.fn(async () => challengeResponse(JUST_A_MOMENT_TURNSTILE_HTML));
    const webViewFetcher = htmlFetcher(`<script id="temp-script" type="application/json">${payload}</script>`);
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const replies = await getNodeSeekReplies('806638', {
      fetcher,
      order: 'oldest',
      position: { kind: 'start' },
      limit: 30
    });

    expect(replies.items[0]).toMatchObject({
      author: '凡想世界',
      authorId: '54874',
      commentId: 812345,
      floor: 12,
      contentMarkdown: 'Bd',
      canEdit: true,
      canLike: false
    });
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('retries NodeSeek topic details through the WebView fallback when normal fetch stalls', async () => {
    vi.useFakeTimers();
    const normalFetcher = abortableHangingFetcher(() => Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const webViewFetcher = htmlFetcher(nodeSeekDetailHtml(743012, 'NodeSeek slow fallback detail', '慢请求兜底正文'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const topicPromise = getTopic({ source: 'nodeseek', id: '743012', fetcher });
    await vi.advanceTimersByTimeAsync(8000);
    const topic = await topicPromise;

    expect(topic.title).toBe('NodeSeek slow fallback detail');
    expectCalledOnce({ normalFetcher, webViewFetcher });
    expect(callArg(webViewFetcher)).toBe('https://www.nodeseek.com/post-743012-1');
  });

  it('retries NodeSeek feed through the WebView fallback when normal fetch stalls', async () => {
    vi.useFakeTimers();
    const normalFetcher = vi.fn(() => new Promise<Response>(() => undefined));
    const webViewFetcher = htmlFetcher(nodeSeekListHtml(743018, 'NodeSeek slow fallback list row'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const feedPromise = getFeed({ source: 'nodeseek', fetcher });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
    const feed = await feedPromise;

    expect(feed.items.map((item) => item.title)).toEqual(['NodeSeek slow fallback list row']);
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(callArg(webViewFetcher)).toBe('https://www.nodeseek.com/?sortBy=postTime');
  });

  it('recovers after the configured qualified fallback threshold and resets on direct success', async () => {
    vi.useFakeTimers();
    let directMode: 'hang' | 'success' = 'hang';
    const feedHtml = nodeSeekListHtml(743018, 'qualified fallback row');
    const defaultFetcher = vi.fn(() =>
      directMode === 'success' ? Promise.resolve(html(feedHtml)) : new Promise<Response>(() => undefined)
    );
    const recoverReadChannel = recoverySpy(2);
    const fetcher = nodeSeekFallback(defaultFetcher, htmlFetcher(feedHtml), {
      recoveryThreshold: 2,
      recoverReadChannel
    });
    const gateway = readGateway(fetcher);

    const firstFallback = gateway.getFeed({ source: 'nodeseek' });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(firstFallback).resolves.toMatchObject({ items: [expect.objectContaining({ source: 'nodeseek' })] });
    expect(recoverReadChannel).not.toHaveBeenCalled();

    const secondFallback = gateway.getFeed({ source: 'nodeseek' });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(secondFallback).resolves.toMatchObject({ items: [expect.objectContaining({ source: 'nodeseek' })] });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);

    directMode = 'success';
    await expect(gateway.getFeed({ source: 'nodeseek' })).resolves.toMatchObject({
      items: [expect.objectContaining({ source: 'nodeseek' })]
    });
    directMode = 'hang';
    const afterReset = gateway.getFeed({ source: 'nodeseek' });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(afterReset).resolves.toMatchObject({ items: [expect.objectContaining({ source: 'nodeseek' })] });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it.each(['succeeds', 'fails'])(
    'keeps newer NodeSeek fallback evidence when an older recovery %s',
    async (outcome) => {
      const olderRecovery = Promise.withResolvers<unknown>();
      let directMode: 'fallback' | 'success' = 'fallback';
      const feedHtml = nodeSeekListHtml(743018, 'current evidence');
      const recoverReadChannel = vi.fn(() => olderRecovery.promise);
      const fetcher = nodeSeekFallback(
        vi.fn(async () => {
          if (directMode === 'success') return html(feedHtml);
          throw new TypeError('Network request failed');
        }),
        htmlFetcher(feedHtml),
        { recoveryThreshold: 2, recoverReadChannel }
      );
      const gateway = readGateway(fetcher);

      await expect(gateway.getFeed({ source: 'nodeseek' })).resolves.toMatchObject({
        items: [expect.objectContaining({ title: 'current evidence' })]
      });
      const olderRead = gateway.getFeed({ source: 'nodeseek' });
      await vi.waitFor(() => expect(recoverReadChannel).toHaveBeenCalledTimes(1));

      directMode = 'success';
      await gateway.getFeed({ source: 'nodeseek' });
      directMode = 'fallback';
      await gateway.getFeed({ source: 'nodeseek' });
      expect(recoverReadChannel).toHaveBeenCalledTimes(1);

      if (outcome === 'succeeds') olderRecovery.resolve({ ok: true, generation: 2 });
      else olderRecovery.reject(new Error('older recovery failed'));
      await expect(olderRead).resolves.toMatchObject({
        items: [expect.objectContaining({ title: 'current evidence' })]
      });
      await gateway.getFeed({ source: 'nodeseek' });

      expect(recoverReadChannel).toHaveBeenCalledTimes(2);
    }
  );

  function recoveryGateway(recoverReadChannel: () => Promise<unknown>) {
    const fetcher = nodeSeekFallback(failedDirectFetcher(), htmlFetcher(`<script>${nodeSeekPayload}</script>`), {
      recoveryThreshold: 2,
      recoverReadChannel
    });
    return readGateway(fetcher);
  }

  it('keeps the NodeSeek threshold count after a failed recovery', async () => {
    const recoverReadChannel = failingRecoverySpy();
    const gateway = recoveryGateway(recoverReadChannel);

    await gateway.getFeed({ source: 'nodeseek' });
    expect(recoverReadChannel).not.toHaveBeenCalled();
    await gateway.getFeed({ source: 'nodeseek' });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
    await expect(gateway.getFeed({ source: 'nodeseek' })).resolves.toMatchObject({
      items: [expect.objectContaining({ title: 'NodeSeek topic' })]
    });

    expect(recoverReadChannel).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer NodeSeek recovery owner when an older recovery succeeds', async () => {
    const olderRecovery = Promise.withResolvers<unknown>();
    const newerRecovery = Promise.withResolvers<unknown>();
    const recoverReadChannel = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => olderRecovery.promise)
      .mockImplementationOnce(() => newerRecovery.promise)
      .mockResolvedValue({ ok: true, generation: 2 });
    const gateway = recoveryGateway(recoverReadChannel);

    await gateway.getFeed({ source: 'nodeseek' });
    const olderRead = gateway.getFeed({ source: 'nodeseek' });
    await vi.waitFor(() => expect(recoverReadChannel).toHaveBeenCalledTimes(1));
    const newerRead = gateway.getFeed({ source: 'nodeseek' });
    await vi.waitFor(() => expect(recoverReadChannel).toHaveBeenCalledTimes(2));

    olderRecovery.resolve({ ok: true, generation: 2 });
    await olderRead;
    await gateway.getFeed({ source: 'nodeseek' });
    newerRecovery.resolve({ ok: true, generation: 2 });
    await newerRead;

    expect(recoverReadChannel).toHaveBeenCalledTimes(3);
  });

  it('preserves a successful WebView result when native recovery fails', async () => {
    const recoverReadChannel = failingRecoverySpy();
    const fetcher = nodeSeekFallback(failedDirectFetcher(), htmlFetcher(nodeSeekListHtml(743018, 'usable fallback')), {
      recoveryThreshold: 1,
      recoverReadChannel
    });
    const gateway = readGateway(fetcher);

    const response = await gateway.getFeed({ source: 'nodeseek' });

    expect(response.items.map((item) => item.title)).toEqual(['usable fallback']);
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('does not rotate when a NodeSeek WebView response fails the source parser', async () => {
    const recoverReadChannel = recoverySpy(2);
    const fallbackFetcher = nodeSeekFallback(
      failedDirectFetcher(),
      htmlFetcher('<html><body><div class="content">temporary shell</div></body></html>'),
      { recoveryThreshold: 1, recoverReadChannel }
    );
    const gateway = readGateway(fallbackFetcher);

    await expect(gateway.getTopic({ source: 'nodeseek', id: '743017' })).rejects.toThrow('NodeSeek 主题解析失败');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('fails closed when a transport fallback has no source-read attempt scope', async () => {
    const recoverReadChannel = recoverySpy(2);
    const fallbackFetcher = nodeSeekFallback(
      failedDirectFetcher(),
      htmlFetcher(`<script>${nodeSeekPayload}</script>`),
      { recoveryThreshold: 1, recoverReadChannel }
    );

    await expect(fallbackFetcher('https://www.nodeseek.com/?sortBy=postTime')).resolves.toBeInstanceOf(Response);

    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('does not revive an older NodeSeek fallback after a newer direct success', async () => {
    const topicBody = Promise.withResolvers<string>();
    const webViewStarted = Promise.withResolvers<void>();
    const fallbackResponse = html('');
    vi.spyOn(fallbackResponse, 'text').mockImplementation(() => topicBody.promise);
    const recoverReadChannel = recoverySpy(2);
    const fallbackFetcher = nodeSeekFallback(
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes('/post-743024-1')) throw new TypeError('Network request failed');
        return html(nodeSeekListHtml(743025, 'newer direct success'));
      }),
      vi.fn(async () => {
        webViewStarted.resolve();
        return fallbackResponse;
      }),
      { recoveryThreshold: 1, recoverReadChannel }
    );
    const gateway = readGateway(fallbackFetcher);
    const topicPromise = gateway.getTopic({ source: 'nodeseek', id: '743024' });

    await webViewStarted.promise;
    const recoverCountBeforeParse = recoverReadChannel.mock.calls.length;
    await gateway.getFeed({ source: 'nodeseek' });
    topicBody.resolve(nodeSeekDetailHtml(743024, 'late parse topic', 'body'));

    await expect(topicPromise).resolves.toMatchObject({ title: 'late parse topic' });
    expect(recoverCountBeforeParse).toBe(0);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it.each(['<html><body>temporary shell</body></html>', '{}'])(
    'does not confirm a swallowed auxiliary NodeSeek poll parse failure for %s',
    async (body) => {
      const payload = pollTopicPayload(743026, 'topic with optional poll');
      const recoverReadChannel = recoverySpy(2);
      const fallbackFetcher = nodeSeekFallback(
        vi.fn(async (input: string | URL | Request) => {
          if (String(input).includes('/api/vote/info/2443')) throw new TypeError('Network request failed');
          return html(`<script>${payload}</script>`);
        }),
        htmlFetcher(body),
        { recoveryThreshold: 1, recoverReadChannel }
      );
      const gateway = readGateway(fallbackFetcher);

      const topic = await gateway.getTopic({ source: 'nodeseek', id: '743026' });

      expect(topic.title).toBe('topic with optional poll');
      expect(sourceDiagnosticSummary(topic)?.partialErrorCount).toBe(1);
      expect(recoverReadChannel).not.toHaveBeenCalled();
    }
  );

  it('keeps a proven primary NodeSeek fallback when its auxiliary poll succeeds direct', async () => {
    const payload = pollTopicPayload(743027, 'fallback topic with direct poll');
    const recoverReadChannel = recoverySpy(2);
    const fallbackFetcher = nodeSeekFallback(
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes('/api/vote/info/2443')) {
          return jsonResponse({
            vote: { id: 2443, title: 'direct poll', items: [{ vote_item_id: 1, text: 'A', count: 0 }] }
          });
        }
        throw new TypeError('Network request failed');
      }),
      htmlFetcher(`<script>${payload}</script>`),
      { recoveryThreshold: 1, recoverReadChannel }
    );
    const gateway = readGateway(fallbackFetcher);

    const topic = await gateway.getTopic({ source: 'nodeseek', id: '743027' });

    expect(topic.title).toBe('fallback topic with direct poll');
    expect(topic.polls).toEqual([expect.objectContaining({ id: '2443', title: 'direct poll' })]);
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('rejects an unproven NodeSeek Account fallback before accepting a direct setting page', async () => {
    const recoverReadChannel = recoverySpy(2);
    const fallbackFetcher = nodeSeekFallback(
      vi.fn(async (input: string | URL | Request) => {
        if (new URL(String(input)).pathname === '/') throw new TypeError('Network request failed');
        return html('<div>UID: 42</div><a href="/space/42">alice</a>');
      }),
      htmlFetcher('<html><body>temporary shell</body></html>'),
      { recoveryThreshold: 1, recoverReadChannel }
    );

    const account = await readAccountWith('nodeseek', fallbackFetcher);

    expect(account.session.currentUser).toMatchObject({ source: 'nodeseek', id: '42', username: 'alice' });
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('excludes writes, Cloudflare and unsuccessful WebView results from recovery counting', async () => {
    const recoverReadChannel = recoverySpy(2);
    const cloudflare = nodeSeekFallback(
      vi.fn(async () => challengeResponse('<div class="cf-turnstile"></div>')),
      htmlFetcher('<html>verified</html>'),
      { recoveryThreshold: 1, recoverReadChannel }
    );
    const failedFallback = nodeSeekFallback(failedDirectFetcher(), textFetcher('unavailable', { status: 503 }), {
      recoveryThreshold: 1,
      recoverReadChannel
    });

    await cloudflare('https://www.nodeseek.com/challenge');
    await failedFallback('https://www.nodeseek.com/read');
    await expect(failedFallback('https://www.nodeseek.com/write', { method: 'POST', body: 'value' })).rejects.toThrow(
      'Network request failed'
    );

    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('keeps repeated NodeSeek direct failures isolated from shared proxy state', async () => {
    vi.useFakeTimers();
    const linuxDoPending = Promise.withResolvers<Response>();
    const sharedDefaultFetcher = vi.fn((input: string | URL | Request) =>
      String(input).startsWith('https://linux.do/') ? linuxDoPending.promise : new Promise<Response>(() => undefined)
    );
    const linuxDoRequest = sharedDefaultFetcher('https://linux.do/latest.json').then((response) => response.text());
    const legacyGlobalRecovery = vi.fn(() => {
      linuxDoPending.reject(new Error('shared OkHttp dispatcher was cancelled'));
    });
    const webViewFetcher = vi.fn(async (input: string) =>
      new URL(input).pathname === '/'
        ? html(nodeSeekListHtml(743019, 'NodeSeek first slow fallback'))
        : html(nodeSeekDetailHtml(743020, 'NodeSeek second slow fallback', 'second fallback body'))
    );
    const options = {
      defaultFetcher: sharedDefaultFetcher,
      webViewFetcher,
      recoverNodeSeekNetwork: legacyGlobalRecovery
    } as Parameters<typeof createNodeSeekWebViewFallbackFetcher>[0] & {
      recoverNodeSeekNetwork: () => void;
    };
    const fetcher = createNodeSeekWebViewFallbackFetcher(options);

    const feedPromise = getFeed({ source: 'nodeseek', fetcher });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(feedPromise).resolves.toMatchObject({
      items: [expect.objectContaining({ title: 'NodeSeek first slow fallback' })]
    });
    const topicPromise = getTopic({ source: 'nodeseek', id: '743020', fetcher });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(topicPromise).resolves.toMatchObject({ title: 'NodeSeek second slow fallback' });
    expect(webViewFetcher).toHaveBeenCalledTimes(2);
    expect(legacyGlobalRecovery).not.toHaveBeenCalled();

    linuxDoPending.resolve(jsonResponse(EMPTY_LINUXDO_FEED));
    await expect(linuxDoRequest).resolves.toBe('{"topic_list":{"topics":[]}}');
  });

  it('falls back independently for repeated NodeSeek Cloudflare challenge responses', async () => {
    const normalFetcher = vi.fn(async () => challengeResponse(JUST_A_MOMENT_TURNSTILE_HTML));
    const webViewFetcher = htmlFetcher(
      nodeSeekDetailHtml(743021, 'NodeSeek Cloudflare fallback detail', 'cloudflare fallback body')
    );
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    await getTopic({ source: 'nodeseek', id: '743021', fetcher });
    await getTopic({ source: 'nodeseek', id: '743021', fetcher });

    expect(webViewFetcher).toHaveBeenCalledTimes(2);
  });

  it('uses direct fetch for readable NodeSeek search pages', async () => {
    const searchRow = (label: string) =>
      vi.fn(async (input: string) => {
        const query = new URL(input).searchParams.get('q') || '';
        const id = query.toLowerCase() === 'ai' ? '809' : '810';
        return html(nodeSeekListHtml(id, `${query} ${label} search result`));
      });
    const webViewFetcher = searchRow('WebView');
    const normalFetcher = searchRow('direct');
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const search = (query: string) => searchTopics({ source: 'nodeseek', query, fetcher, nodeSeekAuthenticated: true });
    const aiSearch = await search('ai');
    const codexSearch = await search('codex');

    expect(aiSearch.items.map((item) => item.id)).toEqual(['809']);
    expect(codexSearch.items.map((item) => item.id)).toEqual(['810']);
    expect(normalFetcher).toHaveBeenCalledTimes(2);
    expect(webViewFetcher).not.toHaveBeenCalled();
    expect(callArg(normalFetcher, 0)).toBe('https://www.nodeseek.com/search?q=ai');
    expect(callArg(normalFetcher, 1)).toBe('https://www.nodeseek.com/search?q=codex');
  });

  it('uses direct fetch for empty NodeSeek search pages that include challenge scripts', async () => {
    const normalFetcher = htmlFetcher(`
      <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
      <form action="/search"><input name="q" value="missing"></form>
      <div class="post-list"></div>
      <div class="empty-state">没有找到相关内容</div>
    `);
    const webViewFetcher = htmlFetcher(nodeSeekListHtml(743017, 'NodeSeek WebView search row'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const result = await searchTopics({ source: 'nodeseek', query: 'missing', fetcher, nodeSeekAuthenticated: true });

    expect(result.items).toEqual([]);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses the NodeSeek WebView fallback when soft challenge markers have no readable content', async () => {
    const normalFetcher = htmlFetcher(
      '<html><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></html>'
    );
    const webViewFetcher = htmlFetcher(nodeSeekListHtml(743018, 'soft challenge WebView search result'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const result = await searchTopics({ source: 'nodeseek', query: 'soft', fetcher, nodeSeekAuthenticated: true });

    expect(result.items.map((item) => item.id)).toEqual(['743018']);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('uses the NodeSeek WebView fallback for search only after Cloudflare', async () => {
    const normalFetcher = vi.fn(async () => challengeResponse(JUST_A_MOMENT_TURNSTILE_HTML));
    const webViewFetcher = htmlFetcher(nodeSeekListHtml(811, 'cf WebView search result'));
    const fetcher = nodeSeekFallback(normalFetcher, webViewFetcher);

    const result = await searchTopics({ source: 'nodeseek', query: 'cf', fetcher, nodeSeekAuthenticated: true });

    expect(result.items.map((item) => item.id)).toEqual(['811']);
    expectCalledOnce({ normalFetcher, webViewFetcher });
    expect(callArg(webViewFetcher)).toBe('https://www.nodeseek.com/search?q=cf');
  });

  it('retries a linux.do JSON read once through the WebView fallback after Cloudflare', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const normalFetcher = vi.fn(async () => challengeResponse());
    const webViewFetcher = vi.fn(async () => linuxDoTopicJson(42, 'linux.do WebView fallback topic'));
    const fetcher = linuxDoFallback(normalFetcher, webViewFetcher);

    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    expect(topic.title).toBe('linux.do WebView fallback topic');
    expectCalledOnce({ normalFetcher, webViewFetcher });
    expect(callArg(webViewFetcher)).toBe('https://linux.do/t/42.json');
    const events = recordedEvents.filter(({ operation }) => operation === 'transport-fallback');
    expect(events).toEqual([
      expect.objectContaining({ phase: 'intent', source: 'linuxdo', reason: 'verification_required' }),
      expect.objectContaining({ phase: 'transport', channel: 'direct', status: 403, reason: 'verification_required' }),
      expect.objectContaining({ phase: 'transport', channel: 'webview', status: 200 }),
      expect.objectContaining({ phase: 'finish', outcome: 'success', channel: 'webview' })
    ]);
    expect(JSON.stringify(events)).not.toMatch(/\/t\/42|https?:|cf-turnstile/);
  });

  it('does not turn a timed-out HEAD into a GET through the WebView', async () => {
    vi.useFakeTimers();
    const webViewFetcher = textFetcher('');
    const fetcher = linuxDoFallback(abortableHangingFetcher(), webViewFetcher);
    const read = expect(fetcher('https://linux.do/site.json', { method: 'HEAD' })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(15_000);
    await read;
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('rotates only after the eight-second timeout is recovered by WebView', async () => {
    vi.useFakeTimers();
    const recordedEvents = captureDiagnosticEvents();
    const defaultFetcher = abortableHangingFetcher();
    const webView = Promise.withResolvers<Response>();
    const webViewFetcher = vi.fn(() => webView.promise);
    const recoverReadChannel = recoverySpy(4);
    const fetcher = linuxDoFallback(defaultFetcher, webViewFetcher, { recoverReadChannel });
    const gateway = readGateway(fetcher);
    const request = gateway.getFeed({ source: 'linuxdo' });

    await vi.advanceTimersByTimeAsync(8_000);
    expectCalledOnce({ defaultFetcher, webViewFetcher });
    expect(recoverReadChannel).not.toHaveBeenCalled();

    webView.resolve(jsonResponse(EMPTY_LINUXDO_FEED));

    await expect(request).resolves.toMatchObject({ items: [] });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
    const recoveryEvents = recordedEvents.filter((event) => event.source === 'linuxdo');
    expect(recoveryEvents.filter((event) => event.recoveryDecision === 'commit')).toHaveLength(1);
    expect(recoveryEvents.filter((event) => event.recoveryDecision === 'direct-reset')).toHaveLength(0);
  });

  it('does not revive an older linux.do fallback after a newer direct proof', async () => {
    vi.useFakeTimers();
    const fallbackBody = Promise.withResolvers<string>();
    const fallbackResponse = jsonResponse(EMPTY_LINUXDO_FEED);
    const readFallbackBody = vi.spyOn(fallbackResponse, 'text').mockImplementation(() => fallbackBody.promise);
    let directMode: 'hang' | 'success' = 'hang';
    const recoverReadChannel = recoverySpy(2);
    const fetcher = linuxDoFallback(
      vi.fn(() =>
        directMode === 'success'
          ? Promise.resolve(jsonResponse(EMPTY_LINUXDO_FEED))
          : new Promise<Response>(() => undefined)
      ),
      vi.fn(async () => fallbackResponse),
      { recoverReadChannel }
    );
    const gateway = readGateway(fetcher);
    const olderRead = gateway.getFeed({ source: 'linuxdo' });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(readFallbackBody).toHaveBeenCalledTimes(1);

    directMode = 'success';
    await expect(gateway.getFeed({ source: 'linuxdo' })).resolves.toMatchObject({ items: [] });
    fallbackBody.resolve(JSON.stringify(EMPTY_LINUXDO_FEED));
    await expect(olderRead).resolves.toMatchObject({ items: [] });

    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('returns successful WebView content even when runtime rotation fails', async () => {
    vi.useFakeTimers();
    const defaultFetcher = abortableHangingFetcher();
    const webViewFetcher = vi.fn(async () => jsonResponse(EMPTY_LINUXDO_FEED));
    const recoverReadChannel = failingRecoverySpy('rotation failed');
    const fetcher = linuxDoFallback(defaultFetcher, webViewFetcher, { recoverReadChannel });
    const gateway = readGateway(fetcher);
    const request = gateway.getFeed({ source: 'linuxdo' });

    await vi.advanceTimersByTimeAsync(8_000);

    await expect(request).resolves.toMatchObject({ items: [] });
    expectCalledOnce({ defaultFetcher, webViewFetcher, recoverReadChannel });
  });

  it('does not rotate when a timed-out linux.do WebView response fails JSON parsing', async () => {
    vi.useFakeTimers();
    const recoverReadChannel = recoverySpy(5);
    const fallbackFetcher = linuxDoFallback(
      abortableHangingFetcher(),
      htmlFetcher('<html><body>temporary shell</body></html>'),
      { recoverReadChannel }
    );
    const gateway = readGateway(fallbackFetcher);
    const feedOutcome = gateway.getFeed({ source: 'linuxdo' }).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error })
    );

    await vi.advanceTimersByTimeAsync(8_000);

    expect((await feedOutcome).error).toMatchObject({ message: 'linux.do 返回内容格式不正确' });
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('commits a source-readable linux.do anonymous Account result', async () => {
    const recoverReadChannel = recoverySpy(5);
    const fallbackFetcher = linuxDoAccountFallback(
      vi.fn(async () => jsonResponse({ current_user: null })),
      recoverReadChannel
    );

    const account = await readAccountWith('linuxdo', fallbackFetcher);

    expect(account.session).toMatchObject({ site: 'linuxdo', status: 'anonymous' });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed linux.do Account JSON before recovery commit', async () => {
    const recoverReadChannel = recoverySpy(5);
    const fallbackFetcher = linuxDoAccountFallback(
      htmlFetcher('<html><body>temporary shell</body></html>'),
      recoverReadChannel
    );

    await expect(readAccountWith('linuxdo', fallbackFetcher)).rejects.toThrow('linux.do 当前用户返回内容格式不正确');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('isolates an invalid NodeSeek aggregate child from another source success', async () => {
    const recoverReadChannel = recoverySpy(6);
    const defaultFetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('nodeseek.com')) throw new TypeError('Network request failed');
      if (url.includes('linux.do')) {
        return jsonResponse({
          topic_list: {
            topics: [
              {
                id: 301,
                title: 'healthy linux.do topic',
                slug: 'healthy-topic',
                created_at: '2026-08-09T00:00:00.000Z',
                bumped_at: '2026-08-09T00:00:00.000Z',
                posts_count: 1
              }
            ]
          },
          users: []
        });
      }
      return html('');
    });
    const fallbackFetcher = nodeSeekFallback(
      defaultFetcher,
      htmlFetcher('<html><body>not a NodeSeek feed</body></html>'),
      { recoveryThreshold: 1, recoverReadChannel }
    );

    const result = await getFeed({ source: 'all', limit: 5, fetcher: fallbackFetcher });

    expect(result.items).toEqual([expect.objectContaining({ source: 'linuxdo', title: 'healthy linux.do topic' })]);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('excludes cancellation, writes, HTTP failures and Cloudflare from channel recovery', async () => {
    const recoverReadChannel = recoverySpy(6);
    const controller = new AbortController();
    const canceledFetcher = linuxDoFallback(abortableHangingFetcher(), vi.fn() as never, { recoverReadChannel });
    const responseFetcher = linuxDoFallback(
      vi.fn(async (input: string) =>
        input.endsWith('/challenge')
          ? challengeResponse('<div class="cf-turnstile"></div>')
          : new Response('ordinary failure', { status: 429 })
      ),
      htmlFetcher('<html>verified</html>'),
      { recoverReadChannel }
    );
    const canceled = canceledFetcher('https://linux.do/latest.json', { signal: controller.signal });
    controller.abort();

    await expect(canceled).rejects.toBeTruthy();
    await responseFetcher('https://linux.do/challenge');
    await responseFetcher('https://linux.do/rate-limited');
    await responseFetcher('https://linux.do/posts', { method: 'POST', body: 'value' });

    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('settles the canonical Account probe through one hidden read after a direct network error', async () => {
    const allEvents = captureDiagnosticEvents();
    const normalFetcher = failedDirectFetcher();
    const webViewFetcher = vi.fn(async () =>
      jsonResponse({ current_user: { id: 42, username: 'alice', name: 'Alice' } })
    );
    const recoverReadChannel = recoverySpy(7);
    const fetcher = linuxDoFallback(normalFetcher, webViewFetcher, { recoverReadChannel });

    const account = await readAccountWith('linuxdo', fetcher);

    expect(account.session.currentUser).toMatchObject({ source: 'linuxdo', username: 'alice' });
    expectCalledOnce({ normalFetcher, webViewFetcher, recoverReadChannel });
    expect(browserFetchIntentFromInit(callArg<RequestInit>(webViewFetcher, 0, 1))).toEqual({
      owner: 'account',
      priority: 'background'
    });
    const parent = allEvents.find(
      (event) => event.area === 'session' && event.operation === 'refresh' && event.phase === 'intent'
    );
    assert.isDefined(parent, 'expected the account refresh intent');
    const events = allEvents.filter((event) => event.owner === 'account');
    expect(events).toEqual([
      expect.objectContaining({ phase: 'transport', channel: 'direct', owner: 'account', reason: 'network_error' }),
      expect.objectContaining({ phase: 'transport', channel: 'webview', owner: 'account', state: 'start' }),
      expect.objectContaining({ phase: 'transport', channel: 'webview', owner: 'account', status: 200 })
    ]);
    expect(events.every((event) => event.traceId === parent.traceId && event.requestId === events[0].requestId)).toBe(
      true
    );
    expect(events[0].requestId).toMatch(/^request-/);
    expect(allEvents.filter((event) => event.traceId === parent.traceId && event.phase === 'finish')).toEqual([
      expect.objectContaining({ outcome: 'success' })
    ]);
    expect(allEvents).toContainEqual(
      expect.objectContaining({
        operation: 'rotate-read-runtime',
        parentTraceId: parent.traceId,
        requestId: events[0].requestId
      })
    );
    expect(
      JSON.stringify(events, (key, value) =>
        ['time', 'appSessionId', 'traceId', 'requestId', 'parentTraceId', 'durationMs'].includes(key)
          ? undefined
          : value
      )
    ).not.toMatch(/session\/current|https?:|cookie|alice|42/iu);
  });

  it('preserves the recovered Account result when runtime rotation fails', async () => {
    const fallbackResponse = jsonResponse({ current_user: { id: 42, username: 'alice' } });
    const recoverReadChannel = failingRecoverySpy('rotation failed');
    const fetcher = linuxDoAccountFallback(
      vi.fn(async () => fallbackResponse),
      recoverReadChannel
    );

    await expect(readAccountWith('linuxdo', fetcher)).resolves.toMatchObject({
      session: { currentUser: { source: 'linuxdo', username: 'alice' } }
    });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('preserves trusted CF evidence returned by the hidden Account probe', async () => {
    const recoverReadChannel = recoverySpy(8);
    const fetcher = linuxDoAccountFallback(
      vi.fn(async () => challengeResponse('<div class="cf-turnstile"></div>')),
      recoverReadChannel
    );

    const error = await getLinuxDoCurrentUserIdentity({ fetcher }).catch((caught) => caught);

    expect(isLinuxDoCloudflareError(error)).toBe(true);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('keeps an ordinary hidden Account failure ordinary', async () => {
    const hiddenError = new Error('hidden renderer unavailable');
    const recoverReadChannel = recoverySpy(9);
    const fetcher = linuxDoAccountFallback(
      vi.fn(async () => {
        throw hiddenError;
      }),
      recoverReadChannel
    );

    await expect(getLinuxDoCurrentUserIdentity({ fetcher })).rejects.toBe(hiddenError);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('keeps concurrent cross-source fallback evidence on its request-start generation', async () => {
    const requestStartGeneration = getReadNetworkRuntimeSnapshot().generation;
    let nativeGeneration = requestStartGeneration;
    const nativeRotations: boolean[] = [];
    const recoverForumReadChannel = vi.fn(async (_source: string, expectedGeneration: number) => {
      const rotated = expectedGeneration === nativeGeneration;
      nativeRotations.push(rotated);
      if (rotated) nativeGeneration += 1;
      return {
        ok: true,
        rotated,
        previousGeneration: expectedGeneration,
        generation: nativeGeneration,
        canceledQueued: 0,
        canceledRunning: 0
      };
    });
    const module = { acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true), recoverForumReadChannel };
    const nodeSeekPending = Promise.withResolvers<Response>();
    const linuxDoPending = Promise.withResolvers<Response>();
    const readNetworkRuntimeGeneration = () => getReadNetworkRuntimeSnapshot().generation;
    const nodeSeekWebViewFetcher = vi.fn(() => nodeSeekPending.promise);
    const linuxDoWebViewFetcher = vi.fn(() => linuxDoPending.promise);
    const nodeSeekFetcher = nodeSeekFallback(failedDirectFetcher(), nodeSeekWebViewFetcher, {
      readNetworkRuntimeGeneration,
      recoverReadChannel: (expectedGeneration, trace) =>
        recoverReadNetworkRuntime('nodeseek', expectedGeneration, { module, trace })
    });
    const linuxDoFetcher = linuxDoFallback(failedDirectFetcher(), linuxDoWebViewFetcher, {
      readNetworkRuntimeGeneration,
      recoverReadChannel: (expectedGeneration, trace) =>
        recoverReadNetworkRuntime('linuxdo', expectedGeneration, { module, trace })
    });

    const nodeSeekRead = readGateway(nodeSeekFetcher).getFeed({ source: 'nodeseek' });
    const linuxDoRead = readAccountWith('linuxdo', linuxDoFetcher);
    await vi.waitFor(() => {
      expectCalledOnce({ nodeSeekWebViewFetcher, linuxDoWebViewFetcher });
    });
    nodeSeekPending.resolve(html(nodeSeekListHtml(743018, 'captured generation')));

    await expect(nodeSeekRead).resolves.toMatchObject({
      items: [expect.objectContaining({ title: 'captured generation' })]
    });
    expect(getReadNetworkRuntimeSnapshot().generation).toBe(requestStartGeneration + 1);

    linuxDoPending.resolve(jsonResponse({ current_user: null }));
    await expect(linuxDoRead).resolves.toMatchObject({ session: { status: 'anonymous' } });

    expect(recoverForumReadChannel).toHaveBeenCalledTimes(2);
    expect(recoverForumReadChannel.mock.calls.map(([, expectedGeneration]) => expectedGeneration)).toEqual([
      requestStartGeneration,
      requestStartGeneration
    ]);
    expect(nativeRotations).toEqual([true, false]);
    expect(module.acknowledgeReadNetworkRuntimeApply).toHaveBeenCalledTimes(1);
    expect(nativeGeneration).toBe(requestStartGeneration + 1);
    expect(getReadNetworkRuntimeSnapshot().generation).toBe(requestStartGeneration + 1);
  });

  it.each([
    [
      'timeout',
      'https://linux.do/session/current.json',
      { owner: 'account', priority: 'background' } as const,
      new Error('请求超时'),
      'GET'
    ],
    [
      'cancel',
      'https://linux.do/session/current.json',
      { owner: 'account', priority: 'background' } as const,
      new RequestCanceledError(),
      'GET'
    ],
    [
      'foreground Account',
      'https://linux.do/session/current.json',
      { owner: 'account', priority: 'foreground' } as const,
      new TypeError('Network request failed'),
      'GET'
    ],
    [
      'topic owner',
      'https://linux.do/session/current.json',
      { owner: 'topic', priority: 'foreground' } as const,
      new TypeError('Network request failed'),
      'GET'
    ],
    [
      'other URL',
      'https://linux.do/latest.json',
      { owner: 'account', priority: 'background' } as const,
      new TypeError('Network request failed'),
      'GET'
    ],
    [
      'write',
      'https://linux.do/session/current.json',
      { owner: 'account', priority: 'background' } as const,
      new TypeError('Network request failed'),
      'POST'
    ]
  ])('does not use Account fallback for %s', async (_case, url, intent, directError, method) => {
    const webViewFetcher = vi.fn();
    const fetcher = linuxDoFallback(
      vi.fn(async () => {
        throw directError;
      }),
      webViewFetcher as never
    );

    await expect(fetcher(url, withBrowserFetchIntent({ method }, intent))).rejects.toBe(directError);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('keeps linux.do WebView fallback disabled when the runtime disallows it', async () => {
    const direct = challengeResponse('challenge');
    const webViewFetcher = textFetcher('private');
    const fetcher = linuxDoFallback(
      vi.fn(async () => direct),
      webViewFetcher,
      {
        allowWebViewFallback: () => false
      }
    );

    await expect(fetcher('https://linux.do/latest.json')).resolves.toBe(direct);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('allows a slow ordinary direct read to use the full budget when no WebView is available', async () => {
    vi.useFakeTimers();
    const webViewFetcher = vi.fn<Fetcher>();
    const fetcher = linuxDoFallback(
      () => new Promise((resolve) => setTimeout(() => resolve(Response.json({ valid: true })), 10_000)),
      webViewFetcher,
      { allowWebViewFallback: () => false }
    );
    const result = expect(fetcher('https://linux.do/latest.json')).resolves.toMatchObject({ status: 200 });
    const settled = Promise.allSettled([result]);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    await result;
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each([200, 403])(
    'routes a clearly signaled challenge document at HTTP %i to existing verification handling without relying on Content-Type',
    async (status) => {
      const blocked = new Response('<form id="challenge-form" action="/cdn-cgi/challenge"></form>', { status });
      blocked.headers.delete('content-type');
      const final = challengeResponse('');
      const webViewFetcher = vi.fn<Fetcher>(async () => final);
      const fetcher = linuxDoFallback(async () => blocked, webViewFetcher);
      expect(await fetcher('https://linux.do/latest.json')).toBe(final);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('preserves an ordinary linux.do 429 without opening the WebView fallback', async () => {
    const normalFetcher = textFetcher('rate limited', { status: 429 });
    const webViewFetcher = vi.fn();
    const fetcher = linuxDoFallback(normalFetcher, webViewFetcher as never);

    const response = await fetcher('https://linux.do/latest.json');

    expect(response.status).toBe(429);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each([
    [429, null],
    [429, '60'],
    [503, '60']
  ] as const)(
    'returns the original HTTP %i challenge with Retry-After %s without a second request',
    async (status, wait) => {
      const direct = htmlResponse('<title>Just a moment...</title>', {
        status,
        headers: { 'cf-mitigated': 'challenge', ...(wait && { 'Retry-After': wait }) }
      });
      const webViewFetcher = textFetcher('unexpected second request');
      const fetcher = linuxDoFallback(async () => direct, webViewFetcher);

      expect(await fetcher('https://linux.do/latest.json')).toBe(direct);
      expect(webViewFetcher).not.toHaveBeenCalled();
    }
  );

  it('returns a verification response from the fallback after a direct timeout without reopening the same page', async () => {
    vi.useFakeTimers();
    const direct = Promise.withResolvers<Response>();
    const blocked = htmlResponse('<title>Just a moment...</title>', { status: 403 });
    const webViewFetcher = vi.fn(async () => blocked);
    const fetcher = linuxDoFallback(() => direct.promise, webViewFetcher);
    try {
      const result = fetcher('https://linux.do/latest.json');
      await vi.advanceTimersByTimeAsync(8000);
      expect(await result).toBe(blocked);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
    } finally {
      direct.resolve(new Response(''));
    }
  });

  async function hiddenBrowserFailure(failure: Error) {
    const fetcher = linuxDoFallback(
      async () => challengeResponse('challenge'),
      vi.fn<Fetcher>().mockRejectedValue(failure)
    );
    return fetcher('https://linux.do/latest.json').catch((caught) => caught);
  }

  it('keeps a confirmed direct challenge typed when the hidden renderer cannot inspect it', async () => {
    const error = await hiddenBrowserFailure(new Error('linux.do 页面读取进程已停止'));
    expect(isLinuxDoCloudflareError(error)).toBe(true);
  });

  it('hands off a header-confirmed linux.do topic challenge while its response body is still pending', async () => {
    vi.useFakeTimers();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stream = controller;
      },
      cancel
    });
    const browser = vi.fn(async () => {
      throw new Error('renderer unavailable');
    });
    const fetcher = linuxDoFallback(
      async () => new Response(body, { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
      browser
    );
    const result = getTopic({ source: 'linuxdo', id: '42', fetcher }).catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(browser).toHaveBeenCalledTimes(1);
      expect(isLinuxDoCloudflareError(await result)).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      if (!cancel.mock.calls.length) stream.close();
      await result;
    }
  });

  it('keeps a confirmed direct challenge typed after an explicit renderer failure', async () => {
    const error = await hiddenBrowserFailure(new LinuxDoHiddenBrowserFailureError('renderer', 'renderer stopped'));

    expect(isLinuxDoCloudflareError(error)).toBe(true);
  });

  it('preserves an explicit hidden-browser size failure', async () => {
    const error = await hiddenBrowserFailure(
      new LinuxDoHiddenBrowserFailureError('content-too-large', 'response exceeds bridge limit')
    );

    expect(error).toBeInstanceOf(LinuxDoHiddenBrowserFailureError);
    expect(error).toMatchObject({ reason: 'content-too-large' });
    expect(isLinuxDoCloudflareError(error)).toBe(false);
  });

  it('preserves a final ordinary 429 returned by the hidden WebView', async () => {
    const normalFetcher = vi.fn(async () => challengeResponse('challenge'));
    const webViewFetcher = textFetcher('rate limited', { status: 429 });
    const fetcher = linuxDoFallback(normalFetcher, webViewFetcher);

    const response = await fetcher('https://linux.do/latest.json');

    expect(response.status).toBe(429);
    expect(await response.text()).toBe('rate limited');
  });

  it('never replays a linux.do write through the hidden WebView', async () => {
    const normalFetcher = vi.fn(async () => challengeResponse('challenge', 429));
    const webViewFetcher = textFetcher('unexpected replay', { status: 200 });
    const fetcher = linuxDoFallback(normalFetcher, webViewFetcher);

    const response = await fetcher('https://linux.do/posts', {
      method: 'POST',
      body: JSON.stringify({ raw: 'reply' })
    });

    expect(response.status).toBe(429);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('does not read ordinary linux.do JSON twice before handing it to callers', async () => {
    const response = linuxDoTopicJson(42, 'ordinary linux.do topic');
    response.clone = vi.fn(() => {
      throw new Error('ordinary response should not be cloned');
    });
    const normalFetcher = vi.fn(async () => response);
    const webViewFetcher = vi.fn();
    const fetcher = linuxDoFallback(normalFetcher, webViewFetcher as unknown as typeof normalFetcher);

    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    expect(topic.title).toBe('ordinary linux.do topic');
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });
});
