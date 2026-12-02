import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { jsonResponse } from '../../helpers/jsonResponse';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { getFeed } from '@/sources/feedRead';
import type { Fetcher } from '@/platform/network/request';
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
  LinuxDoHiddenBrowserFailureError,
  withLinuxDoConnectSessionRecoveryIntent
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

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined)
}));

vi.mock('react-native', () => ({ NativeModules: {} }));

import { createReadGateway, html, nodeSeekPayload } from './fixtures';

function readLinuxDoAccountWith(
  fetcher: Parameters<typeof readAccountStatus>[1]['fetcher'],
  readManagedCookieHeader: Parameters<typeof readAccountStatus>[1]['readManagedCookieHeader'] = async () => ({
    status: 'ok',
    header: '_t=session'
  })
) {
  return readAccountStatus('linuxdo', {
    fetcher,
    linuxDoUserAgent: 'LinuxDo UA',
    nodeSeekUserAgent: 'NodeSeek UA',
    readManagedCookieHeader,
    signal: new AbortController().signal
  });
}

function readNodeSeekAccountWith(fetcher: Parameters<typeof readAccountStatus>[1]['fetcher']) {
  return readAccountStatus('nodeseek', {
    fetcher,
    linuxDoUserAgent: 'LinuxDo UA',
    nodeSeekUserAgent: 'NodeSeek UA',
    readManagedCookieHeader: async () => ({ status: 'ok', header: 'session=present' }),
    signal: new AbortController().signal
  });
}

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
    setDiagnosticWriter(null);
  });

  it('does not expire the LINUX DO identity for a transport rejection without a session response', async () => {
    const error = Object.assign(new Error('HTTP 401'), { status: 401, reason: 'http-401' });
    await expect(
      readLinuxDoAccountWith(async () => {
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
      const check = readLinuxDoAccountWith(fetcher, readHeader);
      if (next === 'rotates again') await expect(check).rejects.toThrow('凭据已更新');
      else
        await expect(check).resolves.toMatchObject({
          session: next === 'anonymous' ? { status: 'anonymous' } : { currentUser: { username: 'alice' } }
        });
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

  it('uses rendered NodeSeek guest controls for account probes', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743010-1">Public topic</a></div>
        </li>
      </ul>
    `)
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <header>
        <a class="btn" href="/signIn.html">登录</a>
        <a class="btn" href="/register.html">注册</a>
      </header>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    await expect(getNodeSeekCurrentUserIdentity({ fetcher })).rejects.toMatchObject({
      loginRequired: true,
      reason: 'expired'
    });
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('accepts only the bridged explicit-null NodeSeek account state as anonymous', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743010-1">Public topic</a></div>
        </li>
      </ul>
    `)
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <meta name="nodeseekAccountState" content="anonymous">
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    await expect(getNodeSeekCurrentUserIdentity({ fetcher })).rejects.toMatchObject({
      loginRequired: true,
      reason: 'expired'
    });
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps explicit direct NodeSeek account evidence on the fast path', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <link rel="stylesheet" href="/site.css"><style>.unrelated-dialog { display: none }</style>
      <header>
        <a class="btn" href="/signIn.html">登录</a>
        <a class="btn" href="/register.html">注册</a>
      </header>
    `)
    );
    const webViewFetcher = vi.fn(async () => {
      throw new Error('WebView should not run for explicit direct identity evidence');
    });
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    await expect(getNodeSeekCurrentUserIdentity({ fetcher })).rejects.toMatchObject({
      loginRequired: true,
      reason: 'expired'
    });
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for NodeSeek when the HTML is already readable', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <a class="post-title" href="/post-743010-1">NodeSeek normal detail</a>
      <div class="content-item">
        <article class="post-content"><p>正常正文</p></article>
      </div>
    `)
    );
    const webViewFetcher = vi.fn(async () => html('<html>webview fallback should not be used</html>'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const topic = await getTopic({ source: 'nodeseek', id: '743010', fetcher });

    expect(topic.title).toBe('NodeSeek normal detail');
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('keeps WebView fallback disabled when the runtime disallows it', async () => {
    const direct = new Response('<html><div class="cf-turnstile"></div></html>', {
      status: 403,
      headers: { 'cf-mitigated': 'challenge' }
    });
    const webViewFetcher = vi.fn(async () => new Response('private'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      allowWebViewFallback: () => false,
      defaultFetcher: vi.fn(async () => direct),
      webViewFetcher
    });

    await expect(fetcher('https://www.nodeseek.com/api/topics')).resolves.toBe(direct);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for readable NodeSeek lists that include challenge scripts', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743013-1">NodeSeek direct list row</a></div>
          <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
        </li>
      </ul>
    `)
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743014-1">NodeSeek WebView list row</a></div>
          <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
        </li>
      </ul>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const result = await getFeed({ source: 'nodeseek', fetcher });

    expect(result.items.map((item) => item.title)).toEqual(['NodeSeek direct list row']);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for readable NodeSeek details despite security titles and challenge scripts', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <title>NodeSeek | security check</title>
      <div class="cf-turnstile"></div>
      <a class="post-title" href="/post-743015-1">NodeSeek direct detail</a>
      <div class="content-item">
        <article class="post-content"><p>直接正文讨论“正在进行安全验证”提示</p></article>
      </div>
    `)
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <a class="post-title" href="/post-743015-1">NodeSeek WebView detail</a>
      <div class="content-item">
        <article class="post-content"><p>兜底正文</p></article>
      </div>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const topic = await getTopic({ source: 'nodeseek', id: '743015', fetcher });

    expect(topic.title).toBe('NodeSeek direct detail');
    expect(topic.contentHtml).toContain('直接正文讨论');
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('passes JSON through without buffering a duplicate body while preserving challenge headers', async () => {
    const direct = new Response(JSON.stringify({ count: 42 }), { headers: { 'content-type': 'application/json' } });
    const clone = vi.spyOn(direct, 'clone');
    const challenge = new Response('{}', {
      status: 403,
      headers: { 'content-type': 'application/json', 'cf-mitigated': 'challenge' }
    });
    const normalFetcher = vi.fn().mockResolvedValueOnce(direct).mockResolvedValueOnce(challenge);
    const webViewFetcher = vi.fn(async () => new Response('verified'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({ defaultFetcher: normalFetcher, webViewFetcher });
    const url = 'https://www.nodeseek.com/api/example';
    const received = await fetcher(url);
    expect(received).toBe(direct);
    await expect(received.json()).resolves.toEqual({ count: 42 });
    expect(clone.mock.calls.length).toBe(0);
    await fetcher(url);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves a NodeSeek permission 403 without entering verification fallback', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response(
          '<html><title>NodeSeek</title><body><div class="notice">权限不足，需要等级 2 才能查看该主题。</div></body></html>',
          { status: 403, headers: { 'content-type': 'text/html' } }
        )
    );
    const webViewFetcher = vi.fn(async () => html('<html>unexpected fallback</html>'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({ defaultFetcher: normalFetcher, webViewFetcher });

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
    const direct = new Response(body, { status: 403, headers: { 'content-type': 'text/html' } });
    const normalFetcher = vi.fn(async () => direct);
    const webViewFetcher = vi.fn(async () => html('<html>unexpected fallback</html>'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({ defaultFetcher: normalFetcher, webViewFetcher });

    const response = await fetcher('https://www.nodeseek.com/post-743015-1');

    expect(response).toBe(direct);
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe(body);
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses normal fetch for readable embedded NodeSeek details that include challenge scripts', async () => {
    const directPayload = Buffer.from(
      JSON.stringify({
        postData: {
          title: 'NodeSeek direct embedded detail',
          op: { name: 'alice' },
          comments: [
            {
              commentId: 1,
              poster: { name: 'alice' },
              markdown: '直接嵌入正文',
              time: { createdDate: '2026-05-21T00:00:00.000Z' }
            }
          ]
        }
      })
    ).toString('base64');
    const normalFetcher = vi.fn(async () =>
      html(`
      <script>${directPayload}</script>
      <div class="cf-turnstile"></div>
    `)
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <a class="post-title" href="/post-743016-1">NodeSeek WebView embedded detail</a>
      <div class="content-item">
        <article class="post-content"><p>兜底正文</p></article>
      </div>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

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
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: normalFetcher,
        webViewFetcher
      });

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
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => direct),
      webViewFetcher
    });

    const response = await fetcher(
      'https://www.nodeseek.com/api/notification/unread-count',
      withBrowserFetchIntent({}, { owner: 'account', priority: 'background' })
    );

    expect(response).toBe(direct);
    await expect(response.json()).resolves.toEqual(body);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('preserves a non-challenge account HTML denial instead of treating it as missing identity', async () => {
    const direct = new Response('<title>Forbidden</title><div class="notice">权限不足</div>', {
      status: 403,
      headers: { 'content-type': 'text/html' }
    });
    const webViewFetcher = vi.fn(async () => html('<a href="/api/account/signOut">退出</a>'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({ defaultFetcher: async () => direct, webViewFetcher });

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
          ? new Response('<title>NodeSeek | security check</title><body>Checking</body>', {
              status: 403,
              headers: { 'content-type': 'text/html' }
            })
          : jsonResponse(counters)
      );
      const webViewFetcher = vi.fn(async () => jsonResponse(counters));
      const fetcher = createNodeSeekWebViewFallbackFetcher({ defaultFetcher, webViewFetcher });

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
    const payload = Buffer.from(
      JSON.stringify({ user: { member_id: 7, member_name: 'alice', coin: 0, stardust: -2 } })
    ).toString('base64');
    const webViewFetcher = vi.fn<typeof fetch>(async () => html(`<script>${payload}</script>`));
    const fetcher = createNodeSeekWebViewFallbackFetcher({ defaultFetcher, webViewFetcher });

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
    const normalFetcher = vi.fn(async () =>
      html(`
      <html><body><article>
        ${text}
      </article></body></html>
    `)
    );
    const webViewFetcher = vi.fn(async () => html('<html>unexpected fallback</html>'));
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const response = await fetcher(`https://www.nodeseek.com${path}`);

    await expect(response.text()).resolves.toContain(expected);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it.each(['Cloudflare', 'NodeSeek security check'])(
    'reads the browser topic response after a %s 403',
    async (challenge) => {
      const recordedEvents = captureDiagnosticEvents();
      const normalFetcher = vi.fn(
        async () =>
          new Response(
            challenge === 'Cloudflare'
              ? '<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>'
              : '<html><head><title>NodeSeek | security check</title></head><body>Checking your connection</body></html>',
            {
              status: 403,
              headers:
                challenge === 'Cloudflare'
                  ? { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
                  : { 'content-type': 'text/html' }
            }
          )
      );
      const webViewFetcher = vi.fn(async () =>
        html(`
      <a class="post-title" href="/post-743011-1">NodeSeek fallback detail</a>
      <div class="content-item">
        <article class="post-content"><p>兜底正文</p></article>
      </div>
    `)
      );
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: normalFetcher,
        webViewFetcher
      });

      const topic = await getTopic({ source: 'nodeseek', id: '743011', fetcher });

      expect(topic.title).toBe('NodeSeek fallback detail');
      expect(topic.contentHtml).toContain('兜底正文');
      expect(normalFetcher).toHaveBeenCalledTimes(1);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
      const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
      expect(webViewCalls[0]?.[0]).toBe('https://www.nodeseek.com/post-743011-1');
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
    let resolveFallback: ((response: Response) => void) | undefined;
    try {
      const normalFetcher = vi.fn(
        async () =>
          new Response('<html><div class="cf-turnstile"></div></html>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge' }
          })
      );
      const webViewFetcher = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFallback = resolve;
          })
      );
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: normalFetcher,
        webViewFetcher
      });

      const topicPromise = getTopic({
        source: 'nodeseek',
        id: '743023',
        fetcher,
        timeoutMs: 100
      });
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

      resolveFallback?.(
        html(`
        <a class="post-title" href="/post-743023-1">NodeSeek queued fallback detail</a>
        <div class="content-item">
          <article class="post-content"><p>fallback timeout starts after dispatch</p></article>
        </div>
      `)
      );
      await expect(topicPromise).resolves.toMatchObject({
        title: 'NodeSeek queued fallback detail'
      });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps NodeSeek direct and WebView fallback stages on the caller trace', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open');
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: async () =>
        new Response('<html><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        }),
      webViewFetcher: async () =>
        html(`
        <a class="post-title" href="/post-743019-1">NodeSeek shared trace detail</a>
        <div class="content-item"><article class="post-content"><p>正文</p></article></div>
      `)
    });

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
    const payload = Buffer.from(
      JSON.stringify({
        postData: {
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
        }
      })
    ).toString('base64');
    const normalFetcher = vi.fn(
      async () =>
        new Response('<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () =>
      html(`<script id="temp-script" type="application/json">${payload}</script>`)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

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
    try {
      const normalFetcher = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              },
              { once: true }
            );
          })
      );
      const webViewFetcher = vi.fn(async () =>
        html(`
        <a class="post-title" href="/post-743012-1">NodeSeek slow fallback detail</a>
        <div class="content-item">
          <article class="post-content"><p>慢请求兜底正文</p></article>
        </div>
      `)
      );
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: normalFetcher,
        webViewFetcher
      });

      const topicPromise = getTopic({ source: 'nodeseek', id: '743012', fetcher });
      await vi.advanceTimersByTimeAsync(8000);
      const topic = await topicPromise;

      expect(topic.title).toBe('NodeSeek slow fallback detail');
      expect(normalFetcher).toHaveBeenCalledTimes(1);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
      const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
      expect(webViewCalls[0]?.[0]).toBe('https://www.nodeseek.com/post-743012-1');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retries NodeSeek feed through the WebView fallback when normal fetch stalls', async () => {
    vi.useFakeTimers();
    try {
      const normalFetcher = vi.fn(() => new Promise<Response>(() => undefined));
      const webViewFetcher = vi.fn(async () =>
        html(`
        <ul class="post-list">
          <li class="post-list-item">
            <div class="post-title"><a href="/post-743018-1">NodeSeek slow fallback list row</a></div>
            <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
          </li>
        </ul>
      `)
      );
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: normalFetcher,
        webViewFetcher
      });

      const feedPromise = getFeed({ source: 'nodeseek', fetcher });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
      const feed = await feedPromise;

      expect(feed.items.map((item) => item.title)).toEqual(['NodeSeek slow fallback list row']);
      expect(normalFetcher).toHaveBeenCalledTimes(1);
      const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
      expect(webViewCalls[0]?.[0]).toBe('https://www.nodeseek.com/?sortBy=postTime');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('recovers after the configured qualified fallback threshold and resets on direct success', async () => {
    vi.useFakeTimers();
    try {
      let directMode: 'hang' | 'success' = 'hang';
      const feedHtml = `
        <ul class="post-list">
          <li class="post-list-item">
            <div class="post-title"><a href="/post-743018-1">qualified fallback row</a></div>
            <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
          </li>
        </ul>
      `;
      const defaultFetcher = vi.fn(() =>
        directMode === 'success' ? Promise.resolve(html(feedHtml)) : new Promise<Response>(() => undefined)
      );
      const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher,
        webViewFetcher: vi.fn(async () => html(feedHtml)),
        recoveryThreshold: 2,
        recoverReadChannel
      });
      const gateway = createReadGateway({ anonymousFetcher: fetcher, fetcher, nodeSeekUserAgent: () => 'NodeSeek UA' });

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
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['succeeds', 'fails'])(
    'keeps newer NodeSeek fallback evidence when an older recovery %s',
    async (outcome) => {
      const olderRecovery = Promise.withResolvers<unknown>();
      let directMode: 'fallback' | 'success' = 'fallback';
      const feedHtml = `
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743018-1">current evidence</a></div>
          <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
        </li>
      </ul>
    `;
      const recoverReadChannel = vi.fn(() => olderRecovery.promise);
      const fetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: vi.fn(async () => {
          if (directMode === 'success') return html(feedHtml);
          throw new TypeError('Network request failed');
        }),
        webViewFetcher: vi.fn(async () => html(feedHtml)),
        recoveryThreshold: 2,
        recoverReadChannel
      });
      const gateway = createReadGateway({ anonymousFetcher: fetcher, fetcher, nodeSeekUserAgent: () => 'NodeSeek UA' });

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

  it('keeps the NodeSeek threshold count after a failed recovery', async () => {
    const recoverReadChannel = vi.fn(async () => {
      throw new Error('native recovery unavailable');
    });
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => html(`<script>${nodeSeekPayload}</script>`)),
      recoveryThreshold: 2,
      recoverReadChannel
    });
    const gateway = createReadGateway({ anonymousFetcher: fetcher, fetcher, nodeSeekUserAgent: () => 'NodeSeek UA' });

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
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => html(`<script>${nodeSeekPayload}</script>`)),
      recoveryThreshold: 2,
      recoverReadChannel
    });
    const gateway = createReadGateway({ anonymousFetcher: fetcher, fetcher, nodeSeekUserAgent: () => 'NodeSeek UA' });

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
    const recoverReadChannel = vi.fn(async () => {
      throw new Error('native recovery unavailable');
    });
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () =>
        html(`
          <ul class="post-list">
            <li class="post-list-item">
              <div class="post-title"><a href="/post-743018-1">usable fallback</a></div>
              <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
            </li>
          </ul>
        `)
      ),
      recoveryThreshold: 1,
      recoverReadChannel
    });
    const gateway = createReadGateway({ anonymousFetcher: fetcher, fetcher, nodeSeekUserAgent: () => 'NodeSeek UA' });

    const response = await gateway.getFeed({ source: 'nodeseek' });

    expect(response.items.map((item) => item.title)).toEqual(['usable fallback']);
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('does not rotate when a NodeSeek WebView response fails the source parser', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => html('<html><body><div class="content">temporary shell</div></body></html>')),
      recoveryThreshold: 1,
      recoverReadChannel
    });
    const gateway = createReadGateway({
      anonymousFetcher: fallbackFetcher,
      fetcher: fallbackFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    await expect(gateway.getTopic({ source: 'nodeseek', id: '743017' })).rejects.toThrow('NodeSeek 主题解析失败');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('fails closed when a transport fallback has no source-read attempt scope', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => html(`<script>${nodeSeekPayload}</script>`)),
      recoveryThreshold: 1,
      recoverReadChannel
    });

    await expect(fallbackFetcher('https://www.nodeseek.com/?sortBy=postTime')).resolves.toBeInstanceOf(Response);

    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('does not revive an older NodeSeek fallback after a newer direct success', async () => {
    const topicBody = Promise.withResolvers<string>();
    const webViewStarted = Promise.withResolvers<void>();
    const fallbackResponse = html('');
    vi.spyOn(fallbackResponse, 'text').mockImplementation(() => topicBody.promise);
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes('/post-743024-1')) {
          throw new TypeError('Network request failed');
        }
        return html(`
          <ul class="post-list">
            <li class="post-list-item">
              <div class="post-title"><a href="/post-743025-1">newer direct success</a></div>
              <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
            </li>
          </ul>
        `);
      }),
      webViewFetcher: vi.fn(async () => {
        webViewStarted.resolve();
        return fallbackResponse;
      }),
      recoveryThreshold: 1,
      recoverReadChannel
    });
    const gateway = createReadGateway({
      anonymousFetcher: fallbackFetcher,
      fetcher: fallbackFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });
    const topicPromise = gateway.getTopic({ source: 'nodeseek', id: '743024' });

    await webViewStarted.promise;
    const recoverCountBeforeParse = recoverReadChannel.mock.calls.length;
    await gateway.getFeed({ source: 'nodeseek' });
    topicBody.resolve(`
      <a class="post-title" href="/post-743024-1">late parse topic</a>
      <div class="content-item"><article class="post-content"><p>body</p></article></div>
    `);

    await expect(topicPromise).resolves.toMatchObject({ title: 'late parse topic' });
    expect(recoverCountBeforeParse).toBe(0);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it.each(['<html><body>temporary shell</body></html>', '{}'])(
    'does not confirm a swallowed auxiliary NodeSeek poll parse failure for %s',
    async (body) => {
      const payload = Buffer.from(
        JSON.stringify({
          postData: {
            postId: 743026,
            title: 'topic with optional poll',
            op: { name: 'alice' },
            comments: [
              {
                commentId: 1,
                poster: { name: 'alice' },
                markdown: '提交投票 nsapp://vote?id=2443',
                time: { createdDate: '2026-08-09T00:00:00.000Z' }
              }
            ]
          }
        })
      ).toString('base64');
      const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
      const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: vi.fn(async (input: string | URL | Request) => {
          if (String(input).includes('/api/vote/info/2443')) {
            throw new TypeError('Network request failed');
          }
          return html(`<script>${payload}</script>`);
        }),
        webViewFetcher: vi.fn(async () => html(body)),
        recoveryThreshold: 1,
        recoverReadChannel
      });
      const gateway = createReadGateway({
        anonymousFetcher: fallbackFetcher,
        fetcher: fallbackFetcher,
        nodeSeekUserAgent: () => 'NodeSeek UA'
      });

      const topic = await gateway.getTopic({ source: 'nodeseek', id: '743026' });

      expect(topic.title).toBe('topic with optional poll');
      expect(sourceDiagnosticSummary(topic)?.partialErrorCount).toBe(1);
      expect(recoverReadChannel).not.toHaveBeenCalled();
    }
  );

  it('keeps a proven primary NodeSeek fallback when its auxiliary poll succeeds direct', async () => {
    const payload = Buffer.from(
      JSON.stringify({
        postData: {
          postId: 743027,
          title: 'fallback topic with direct poll',
          op: { name: 'alice' },
          comments: [
            {
              commentId: 1,
              poster: { name: 'alice' },
              markdown: '提交投票 nsapp://vote?id=2443',
              time: { createdDate: '2026-08-09T00:00:00.000Z' }
            }
          ]
        }
      })
    ).toString('base64');
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes('/api/vote/info/2443')) {
          return jsonResponse({
            vote: {
              id: 2443,
              title: 'direct poll',
              items: [{ vote_item_id: 1, text: 'A', count: 0 }]
            }
          });
        }
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => html(`<script>${payload}</script>`)),
      recoveryThreshold: 1,
      recoverReadChannel
    });
    const gateway = createReadGateway({
      anonymousFetcher: fallbackFetcher,
      fetcher: fallbackFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    const topic = await gateway.getTopic({ source: 'nodeseek', id: '743027' });

    expect(topic.title).toBe('fallback topic with direct poll');
    expect(topic.polls).toEqual([expect.objectContaining({ id: '2443', title: 'direct poll' })]);
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('rejects an unproven NodeSeek Account fallback before accepting a direct setting page', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async (input: string | URL | Request) => {
        if (new URL(String(input)).pathname === '/') {
          throw new TypeError('Network request failed');
        }
        return html('<div>UID: 42</div><a href="/space/42">alice</a>');
      }),
      webViewFetcher: vi.fn(async () => html('<html><body>temporary shell</body></html>')),
      recoveryThreshold: 1,
      recoverReadChannel
    });

    const account = await readNodeSeekAccountWith(fallbackFetcher);

    expect(account.session.currentUser).toMatchObject({ source: 'nodeseek', id: '42', username: 'alice' });
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('excludes writes, Cloudflare and unsuccessful WebView results from recovery counting', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
    const cloudflare = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(
        async () =>
          new Response('<div class="cf-turnstile"></div>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge' }
          })
      ),
      webViewFetcher: vi.fn(async () => html('<html>verified</html>')),
      recoveryThreshold: 1,
      recoverReadChannel
    });
    const failedFallback = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => new Response('unavailable', { status: 503 })),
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
    try {
      const linuxDoPending = Promise.withResolvers<Response>();
      const sharedDefaultFetcher = vi.fn((input: string | URL | Request) =>
        String(input).startsWith('https://linux.do/') ? linuxDoPending.promise : new Promise<Response>(() => undefined)
      );
      const linuxDoRequest = sharedDefaultFetcher('https://linux.do/latest.json').then((response) => response.text());
      const legacyGlobalRecovery = vi.fn(() => {
        linuxDoPending.reject(new Error('shared OkHttp dispatcher was cancelled'));
      });
      const webViewFetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/') {
          return html(`
            <ul class="post-list">
              <li class="post-list-item">
                <div class="post-title"><a href="/post-743019-1">NodeSeek first slow fallback</a></div>
                <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
              </li>
            </ul>
          `);
        }
        return html(`
          <a class="post-title" href="/post-743020-1">NodeSeek second slow fallback</a>
          <div class="content-item">
            <article class="post-content"><p>second fallback body</p></article>
          </div>
        `);
      });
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
      await expect(topicPromise).resolves.toMatchObject({
        title: 'NodeSeek second slow fallback'
      });
      expect(webViewFetcher).toHaveBeenCalledTimes(2);
      expect(legacyGlobalRecovery).not.toHaveBeenCalled();

      linuxDoPending.resolve(jsonResponse({ topic_list: { topics: [] } }));
      await expect(linuxDoRequest).resolves.toBe('{"topic_list":{"topics":[]}}');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('falls back independently for repeated NodeSeek Cloudflare challenge responses', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <a class="post-title" href="/post-743021-1">NodeSeek Cloudflare fallback detail</a>
      <div class="content-item">
        <article class="post-content"><p>cloudflare fallback body</p></article>
      </div>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    await getTopic({ source: 'nodeseek', id: '743021', fetcher });
    await getTopic({ source: 'nodeseek', id: '743021', fetcher });

    expect(webViewFetcher).toHaveBeenCalledTimes(2);
  });

  it('uses direct fetch for readable NodeSeek search pages', async () => {
    const webViewFetcher = vi.fn(async (input: string) => {
      const query = new URL(input).searchParams.get('q') || '';
      const id = query.toLowerCase() === 'ai' ? '809' : '810';
      return html(`
        <ul class="post-list">
          <li class="post-list-item">
            <div class="post-title"><a href="/post-${id}-1">${query} WebView search result</a></div>
            <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
          </li>
        </ul>
      `);
    });
    const normalFetcher = vi.fn(async (input: string) => {
      const query = new URL(input).searchParams.get('q') || '';
      const id = query.toLowerCase() === 'ai' ? '809' : '810';
      return html(`
        <ul class="post-list">
          <li class="post-list-item">
            <div class="post-title"><a href="/post-${id}-1">${query} direct search result</a></div>
            <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
          </li>
        </ul>
      `);
    });
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const aiSearch = await searchTopics({ source: 'nodeseek', query: 'ai', fetcher, nodeSeekAuthenticated: true });
    const codexSearch = await searchTopics({
      source: 'nodeseek',
      query: 'codex',
      fetcher,
      nodeSeekAuthenticated: true
    });

    expect(aiSearch.items.map((item) => item.id)).toEqual(['809']);
    expect(codexSearch.items.map((item) => item.id)).toEqual(['810']);
    expect(normalFetcher).toHaveBeenCalledTimes(2);
    expect(webViewFetcher).not.toHaveBeenCalled();
    const normalCalls = normalFetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(normalCalls[0]?.[0]).toBe('https://www.nodeseek.com/search?q=ai');
    expect(normalCalls[1]?.[0]).toBe('https://www.nodeseek.com/search?q=codex');
  });

  it('uses direct fetch for empty NodeSeek search pages that include challenge scripts', async () => {
    const normalFetcher = vi.fn(async () =>
      html(`
      <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
      <form action="/search"><input name="q" value="missing"></form>
      <div class="post-list"></div>
      <div class="empty-state">没有找到相关内容</div>
    `)
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743017-1">NodeSeek WebView search row</a></div>
          <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
        </li>
      </ul>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const result = await searchTopics({ source: 'nodeseek', query: 'missing', fetcher, nodeSeekAuthenticated: true });

    expect(result.items).toEqual([]);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('uses the NodeSeek WebView fallback when soft challenge markers have no readable content', async () => {
    const normalFetcher = vi.fn(async () =>
      html('<html><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></html>')
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743018-1">soft challenge WebView search result</a></div>
          <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
        </li>
      </ul>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const result = await searchTopics({ source: 'nodeseek', query: 'soft', fetcher, nodeSeekAuthenticated: true });

    expect(result.items.map((item) => item.id)).toEqual(['743018']);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('uses the NodeSeek WebView fallback for search only after Cloudflare', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () =>
      html(`
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-811-1">cf WebView search result</a></div>
          <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
        </li>
      </ul>
    `)
    );
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const result = await searchTopics({ source: 'nodeseek', query: 'cf', fetcher, nodeSeekAuthenticated: true });

    expect(result.items.map((item) => item.id)).toEqual(['811']);
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
    const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(webViewCalls[0]?.[0]).toBe('https://www.nodeseek.com/search?q=cf');
  });

  it('retries a linux.do JSON read once through the WebView fallback after Cloudflare', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const normalFetcher = vi.fn(
      async () =>
        new Response('<html><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () =>
      jsonResponse({
        id: 42,
        title: 'linux.do WebView fallback topic',
        created_at: '2026-05-21T00:00:00.000Z',
        posts_count: 1,
        post_stream: {
          stream: [1],
          posts: [
            { id: 1, post_number: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-21T00:00:00.000Z' }
          ]
        }
      })
    );
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    expect(topic.title).toBe('linux.do WebView fallback topic');
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
    const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(webViewCalls[0]?.[0]).toBe('https://linux.do/t/42.json');
    const events = recordedEvents.filter(({ operation }) => operation === 'transport-fallback');
    expect(events).toEqual([
      expect.objectContaining({ phase: 'intent', source: 'linuxdo', reason: 'verification_required' }),
      expect.objectContaining({ phase: 'transport', channel: 'direct', status: 403, reason: 'verification_required' }),
      expect.objectContaining({ phase: 'transport', channel: 'webview', status: 200 }),
      expect.objectContaining({ phase: 'finish', outcome: 'success', channel: 'webview' })
    ]);
    expect(JSON.stringify(events)).not.toMatch(/\/t\/42|https?:|cf-turnstile/);
  });

  it('routes an exact Connect recovery GET through the existing WebView only', async () => {
    const defaultFetcher = vi.fn(async () => new Response('unexpected direct response'));
    const webViewFetcher = vi.fn(async () => new Response('<div class="card">official</div>'));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher,
      webViewFetcher
    });

    const response = await fetcher(
      'https://connect.linux.do/',
      withLinuxDoConnectSessionRecoveryIntent({
        headers: { Accept: 'text/html' }
      })
    );

    expect(await response.text()).toContain('official');
    expect(defaultFetcher).not.toHaveBeenCalled();
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
    const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(browserFetchIntentFromInit(webViewCalls[0]?.[1])).toEqual({
      owner: 'account',
      priority: 'foreground'
    });
    expect([...new Headers(webViewCalls[0]?.[1]?.headers).entries()]).toEqual([['accept', 'text/html']]);
  });

  it.each([
    ['Connect query URL', 'https://connect.linux.do/?next=1', 'GET'],
    ['Connect write', 'https://connect.linux.do/', 'POST'],
    ['other linux.do read', 'https://linux.do/latest.json', 'GET'],
    ['external read', 'https://example.com/', 'GET']
  ])('does not force WebView recovery for %s', async (_case, url, method) => {
    const directResponse = new Response('direct');
    const defaultFetcher = vi.fn(async () => directResponse);
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher,
      webViewFetcher: webViewFetcher as never
    });

    await expect(fetcher(url, withLinuxDoConnectSessionRecoveryIntent({ method }))).resolves.toBe(directResponse);

    expect(defaultFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('does not issue a second direct Connect request when WebView recovery is unavailable', async () => {
    const defaultFetcher = vi.fn(async () => new Response('unexpected direct response'));
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      allowWebViewFallback: () => false,
      defaultFetcher,
      webViewFetcher: webViewFetcher as never
    });

    await expect(
      fetcher('https://connect.linux.do/', withLinuxDoConnectSessionRecoveryIntent({}))
    ).rejects.toMatchObject({ reason: 'renderer' });

    expect(defaultFetcher).not.toHaveBeenCalled();
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('does not turn a timed-out HEAD into a GET through the WebView', async () => {
    vi.useFakeTimers();
    try {
      const defaultFetcher = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true
            })
          )
      );
      const webViewFetcher = vi.fn(async () => new Response(''));
      const fetcher = createLinuxDoWebViewFallbackFetcher({ defaultFetcher, webViewFetcher });
      const read = expect(fetcher('https://linux.do/site.json', { method: 'HEAD' })).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(15_000);
      await read;
      expect(webViewFetcher).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rotates only after the eight-second timeout is recovered by WebView', async () => {
    vi.useFakeTimers();
    try {
      const recordedEvents = captureDiagnosticEvents();
      const defaultFetcher = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true
            });
          })
      );
      let resolveWebView!: (response: Response) => void;
      const webViewFetcher = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveWebView = resolve;
          })
      );
      const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 4 }));
      const fetcher = createLinuxDoWebViewFallbackFetcher({
        defaultFetcher,
        recoverReadChannel,
        webViewFetcher
      });
      const gateway = createReadGateway({
        anonymousFetcher: fetcher,
        fetcher,
        linuxDoUserAgent: () => 'LinuxDo UA',
        nodeSeekUserAgent: () => 'NodeSeek UA'
      });
      const request = gateway.getFeed({ source: 'linuxdo' });

      await vi.advanceTimersByTimeAsync(8_000);
      expect(defaultFetcher).toHaveBeenCalledTimes(1);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
      expect(recoverReadChannel).not.toHaveBeenCalled();

      const fallbackResponse = jsonResponse({ topic_list: { topics: [] } });
      resolveWebView(fallbackResponse);

      await expect(request).resolves.toMatchObject({ items: [] });
      expect(recoverReadChannel).toHaveBeenCalledTimes(1);
      const recoveryEvents = recordedEvents.filter((event) => event.source === 'linuxdo');
      expect(recoveryEvents.filter((event) => event.recoveryDecision === 'commit')).toHaveLength(1);
      expect(recoveryEvents.filter((event) => event.recoveryDecision === 'direct-reset')).toHaveLength(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not revive an older linux.do fallback after a newer direct proof', async () => {
    vi.useFakeTimers();
    try {
      const fallbackBody = Promise.withResolvers<string>();
      const fallbackResponse = jsonResponse({ topic_list: { topics: [] } });
      const readFallbackBody = vi.spyOn(fallbackResponse, 'text').mockImplementation(() => fallbackBody.promise);
      let directMode: 'hang' | 'success' = 'hang';
      const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 2 }));
      const fetcher = createLinuxDoWebViewFallbackFetcher({
        defaultFetcher: vi.fn(() =>
          directMode === 'success'
            ? Promise.resolve(jsonResponse({ topic_list: { topics: [] } }))
            : new Promise<Response>(() => undefined)
        ),
        webViewFetcher: vi.fn(async () => fallbackResponse),
        recoverReadChannel
      });
      const gateway = createReadGateway({
        anonymousFetcher: fetcher,
        fetcher,
        linuxDoUserAgent: () => 'LinuxDo UA',
        nodeSeekUserAgent: () => 'NodeSeek UA'
      });
      const olderRead = gateway.getFeed({ source: 'linuxdo' });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(readFallbackBody).toHaveBeenCalledTimes(1);

      directMode = 'success';
      await expect(gateway.getFeed({ source: 'linuxdo' })).resolves.toMatchObject({ items: [] });
      fallbackBody.resolve(JSON.stringify({ topic_list: { topics: [] } }));
      await expect(olderRead).resolves.toMatchObject({ items: [] });

      expect(recoverReadChannel).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('returns successful WebView content even when runtime rotation fails', async () => {
    vi.useFakeTimers();
    try {
      const defaultFetcher = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true
            });
          })
      );
      const fallbackResponse = jsonResponse({ topic_list: { topics: [] } });
      const webViewFetcher = vi.fn(async () => fallbackResponse);
      const recoverReadChannel = vi.fn(async () => {
        throw new Error('rotation failed');
      });
      const fetcher = createLinuxDoWebViewFallbackFetcher({
        defaultFetcher,
        recoverReadChannel,
        webViewFetcher
      });
      const gateway = createReadGateway({
        anonymousFetcher: fetcher,
        fetcher,
        linuxDoUserAgent: () => 'LinuxDo UA',
        nodeSeekUserAgent: () => 'NodeSeek UA'
      });
      const request = gateway.getFeed({ source: 'linuxdo' });

      await vi.advanceTimersByTimeAsync(8_000);

      await expect(request).resolves.toMatchObject({ items: [] });
      expect(defaultFetcher).toHaveBeenCalledTimes(1);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
      expect(recoverReadChannel).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not rotate when a timed-out linux.do WebView response fails JSON parsing', async () => {
    vi.useFakeTimers();
    try {
      const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 5 }));
      const fallbackFetcher = createLinuxDoWebViewFallbackFetcher({
        defaultFetcher: vi.fn(
          (_input: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                once: true
              });
            })
        ),
        webViewFetcher: vi.fn(async () => html('<html><body>temporary shell</body></html>')),
        recoverReadChannel
      });
      const gateway = createReadGateway({
        anonymousFetcher: fallbackFetcher,
        fetcher: fallbackFetcher,
        linuxDoUserAgent: () => 'LinuxDo UA',
        nodeSeekUserAgent: () => 'NodeSeek UA'
      });
      const feedPromise = gateway.getFeed({ source: 'linuxdo' });
      const feedOutcome = feedPromise.then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error })
      );

      await vi.advanceTimersByTimeAsync(8_000);

      expect((await feedOutcome).error).toMatchObject({ message: 'linux.do 返回内容格式不正确' });
      expect(recoverReadChannel).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('commits a source-readable linux.do anonymous Account result', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 5 }));
    const fallbackFetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => jsonResponse({ current_user: null })),
      recoverReadChannel
    });

    const account = await readLinuxDoAccountWith(fallbackFetcher);

    expect(account.session).toMatchObject({ site: 'linuxdo', status: 'anonymous' });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed linux.do Account JSON before recovery commit', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 5 }));
    const fallbackFetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      webViewFetcher: vi.fn(async () => html('<html><body>temporary shell</body></html>')),
      recoverReadChannel
    });

    await expect(readLinuxDoAccountWith(fallbackFetcher)).rejects.toThrow('linux.do 当前用户返回内容格式不正确');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('isolates an invalid NodeSeek aggregate child from another source success', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 6 }));
    const defaultFetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('nodeseek.com')) {
        throw new TypeError('Network request failed');
      }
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
    const fallbackFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher,
      webViewFetcher: vi.fn(async () => html('<html><body>not a NodeSeek feed</body></html>')),
      recoveryThreshold: 1,
      recoverReadChannel
    });

    const result = await getFeed({ source: 'all', limit: 5, fetcher: fallbackFetcher });

    expect(result.items).toEqual([expect.objectContaining({ source: 'linuxdo', title: 'healthy linux.do topic' })]);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('excludes cancellation, writes, HTTP failures and Cloudflare from channel recovery', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 6 }));
    const controller = new AbortController();
    const canceledFetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true
            });
          })
      ),
      recoverReadChannel,
      webViewFetcher: vi.fn() as never
    });
    const responseFetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async (input: string) =>
        input.endsWith('/challenge')
          ? new Response('<div class="cf-turnstile"></div>', {
              status: 403,
              headers: { 'cf-mitigated': 'challenge' }
            })
          : new Response('ordinary failure', { status: 429 })
      ),
      recoverReadChannel,
      webViewFetcher: vi.fn(async () => html('<html>verified</html>'))
    });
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
    const normalFetcher = vi.fn(async () => {
      throw new TypeError('Network request failed');
    });
    const webViewFetcher = vi.fn(async () =>
      jsonResponse({
        current_user: {
          id: 42,
          username: 'alice',
          name: 'Alice'
        }
      })
    );
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 7 }));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      recoverReadChannel,
      webViewFetcher
    });

    const account = await readLinuxDoAccountWith(fetcher);

    expect(account.session.currentUser).toMatchObject({ source: 'linuxdo', username: 'alice' });
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
    const webViewCalls = webViewFetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(browserFetchIntentFromInit(webViewCalls[0]?.[1])).toEqual({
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
    const fallbackResponse = jsonResponse({
      current_user: {
        id: 42,
        username: 'alice'
      }
    });
    const recoverReadChannel = vi.fn(async () => {
      throw new Error('rotation failed');
    });
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      recoverReadChannel,
      webViewFetcher: vi.fn(async () => fallbackResponse)
    });

    await expect(readLinuxDoAccountWith(fetcher)).resolves.toMatchObject({
      session: { currentUser: { source: 'linuxdo', username: 'alice' } }
    });
    expect(recoverReadChannel).toHaveBeenCalledTimes(1);
  });

  it('preserves trusted CF evidence returned by the hidden Account probe', async () => {
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 8 }));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      recoverReadChannel,
      webViewFetcher: vi.fn(
        async () =>
          new Response('<div class="cf-turnstile"></div>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge' }
          })
      )
    });

    const error = await getLinuxDoCurrentUserIdentity({ fetcher }).catch((caught) => caught);

    expect(isLinuxDoCloudflareError(error)).toBe(true);
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('keeps an ordinary hidden Account failure ordinary', async () => {
    const hiddenError = new Error('hidden renderer unavailable');
    const recoverReadChannel = vi.fn(async () => ({ ok: true, generation: 9 }));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      recoverReadChannel,
      webViewFetcher: vi.fn(async () => {
        throw hiddenError;
      })
    });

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
      if (rotated) {
        nativeGeneration += 1;
      }
      return {
        ok: true,
        rotated,
        previousGeneration: expectedGeneration,
        generation: nativeGeneration,
        canceledQueued: 0,
        canceledRunning: 0
      };
    });
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true),
      recoverForumReadChannel
    };
    const nodeSeekFallback = Promise.withResolvers<Response>();
    const linuxDoFallback = Promise.withResolvers<Response>();
    const readNetworkRuntimeGeneration = () => getReadNetworkRuntimeSnapshot().generation;
    const nodeSeekWebViewFetcher = vi.fn(() => nodeSeekFallback.promise);
    const linuxDoWebViewFetcher = vi.fn(() => linuxDoFallback.promise);
    const nodeSeekFetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      readNetworkRuntimeGeneration,
      recoverReadChannel: (expectedGeneration, trace) =>
        recoverReadNetworkRuntime('nodeseek', expectedGeneration, { module, trace }),
      webViewFetcher: nodeSeekWebViewFetcher
    });
    const linuxDoFetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      readNetworkRuntimeGeneration,
      recoverReadChannel: (expectedGeneration, trace) =>
        recoverReadNetworkRuntime('linuxdo', expectedGeneration, { module, trace }),
      webViewFetcher: linuxDoWebViewFetcher
    });

    const nodeSeekRead = createReadGateway({
      anonymousFetcher: nodeSeekFetcher,
      fetcher: nodeSeekFetcher,
      linuxDoUserAgent: () => 'LinuxDo UA',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    }).getFeed({ source: 'nodeseek' });
    const linuxDoRead = readLinuxDoAccountWith(linuxDoFetcher);
    await vi.waitFor(() => {
      expect(nodeSeekWebViewFetcher).toHaveBeenCalledTimes(1);
      expect(linuxDoWebViewFetcher).toHaveBeenCalledTimes(1);
    });
    nodeSeekFallback.resolve(
      html(`
        <ul class="post-list">
          <li class="post-list-item">
            <div class="post-title"><a href="/post-743018-1">captured generation</a></div>
            <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
          </li>
        </ul>
      `)
    );

    await expect(nodeSeekRead).resolves.toMatchObject({
      items: [expect.objectContaining({ title: 'captured generation' })]
    });
    expect(getReadNetworkRuntimeSnapshot().generation).toBe(requestStartGeneration + 1);

    linuxDoFallback.resolve(jsonResponse({ current_user: null }));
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
      new Error('请求已取消'),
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
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: vi.fn(async () => {
        throw directError;
      }),
      webViewFetcher: webViewFetcher as never
    });

    await expect(fetcher(url, withBrowserFetchIntent({ method }, intent))).rejects.toBe(directError);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('keeps linux.do WebView fallback disabled when the runtime disallows it', async () => {
    const direct = new Response('challenge', {
      status: 403,
      headers: { 'cf-mitigated': 'challenge' }
    });
    const webViewFetcher = vi.fn(async () => new Response('private'));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      allowWebViewFallback: () => false,
      defaultFetcher: vi.fn(async () => direct),
      webViewFetcher
    });

    await expect(fetcher('https://linux.do/latest.json')).resolves.toBe(direct);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('allows a slow ordinary direct read to use the full budget when no WebView is available', async () => {
    vi.useFakeTimers();
    try {
      const webViewFetcher = vi.fn<Fetcher>();
      const fetcher = createLinuxDoWebViewFallbackFetcher({
        allowWebViewFallback: () => false,
        webViewFetcher,
        defaultFetcher: () =>
          new Promise((resolve) => setTimeout(() => resolve(Response.json({ valid: true })), 10_000))
      });
      const result = expect(fetcher('https://linux.do/latest.json')).resolves.toMatchObject({ status: 200 });
      const settled = Promise.allSettled([result]);
      await vi.advanceTimersByTimeAsync(10_000);
      await settled;
      await result;
      expect(webViewFetcher).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([200, 403])(
    'routes a clearly signaled challenge document at HTTP %i to existing verification handling without relying on Content-Type',
    async (status) => {
      const blocked = new Response('<form id="challenge-form" action="/cdn-cgi/challenge"></form>', { status });
      blocked.headers.delete('content-type');
      const final = new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
      const webViewFetcher = vi.fn<Fetcher>(async () => final);
      const fetcher = createLinuxDoWebViewFallbackFetcher({ defaultFetcher: async () => blocked, webViewFetcher });
      expect(await fetcher('https://linux.do/latest.json')).toBe(final);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('preserves an ordinary linux.do 429 without opening the WebView fallback', async () => {
    const normalFetcher = vi.fn(async () => new Response('rate limited', { status: 429 }));
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher: webViewFetcher as never
    });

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
      const direct = new Response('<title>Just a moment...</title>', {
        status,
        headers: { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge', ...(wait && { 'Retry-After': wait }) }
      });
      const webViewFetcher = vi.fn(async () => new Response('unexpected second request'));
      const fetcher = createLinuxDoWebViewFallbackFetcher({ defaultFetcher: async () => direct, webViewFetcher });

      expect(await fetcher('https://linux.do/latest.json')).toBe(direct);
      expect(webViewFetcher).not.toHaveBeenCalled();
    }
  );

  it('returns a verification response from the fallback after a direct timeout without reopening the same page', async () => {
    vi.useFakeTimers();
    const direct = Promise.withResolvers<Response>();
    const blocked = new Response('<title>Just a moment...</title>', {
      status: 403,
      headers: { 'Content-Type': 'text/html' }
    });
    const webViewFetcher = vi.fn(async () => blocked);
    const fetcher = createLinuxDoWebViewFallbackFetcher({ defaultFetcher: () => direct.promise, webViewFetcher });
    try {
      const result = fetcher('https://linux.do/latest.json');
      await vi.advanceTimersByTimeAsync(8000);
      expect(await result).toBe(blocked);
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
    } finally {
      direct.resolve(new Response(''));
      vi.useRealTimers();
    }
  });

  it('keeps a confirmed direct challenge typed when the hidden renderer cannot inspect it', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('challenge', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () => {
      throw new Error('linux.do 页面读取进程已停止');
    });
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const error = await fetcher('https://linux.do/latest.json').catch((caught) => caught);

    expect(isLinuxDoCloudflareError(error)).toBe(true);
  });

  it('keeps a confirmed direct challenge typed after an explicit renderer failure', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('challenge', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () => {
      throw new LinuxDoHiddenBrowserFailureError('renderer', 'renderer stopped');
    });
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const error = await fetcher('https://linux.do/latest.json').catch((caught) => caught);

    expect(isLinuxDoCloudflareError(error)).toBe(true);
  });

  it('preserves an explicit hidden-browser size failure', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('challenge', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () => {
      throw new LinuxDoHiddenBrowserFailureError('content-too-large', 'response exceeds bridge limit');
    });
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const error = await fetcher('https://linux.do/latest.json').catch((caught) => caught);

    expect(error).toBeInstanceOf(LinuxDoHiddenBrowserFailureError);
    expect(error).toMatchObject({ reason: 'content-too-large' });
    expect(isLinuxDoCloudflareError(error)).toBe(false);
  });

  it('preserves a final ordinary 429 returned by the hidden WebView', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('challenge', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () => new Response('rate limited', { status: 429 }));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const response = await fetcher('https://linux.do/latest.json');

    expect(response.status).toBe(429);
    expect(await response.text()).toBe('rate limited');
  });

  it('never replays a linux.do write through the hidden WebView', async () => {
    const normalFetcher = vi.fn(
      async () =>
        new Response('challenge', {
          status: 429,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const webViewFetcher = vi.fn(async () => new Response('unexpected replay', { status: 200 }));
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher
    });

    const response = await fetcher('https://linux.do/posts', {
      method: 'POST',
      body: JSON.stringify({ raw: 'reply' })
    });

    expect(response.status).toBe(429);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('does not read ordinary linux.do JSON twice before handing it to callers', async () => {
    const response = jsonResponse({
      id: 42,
      title: 'ordinary linux.do topic',
      created_at: '2026-05-21T00:00:00.000Z',
      posts_count: 1,
      post_stream: {
        stream: [1],
        posts: [
          { id: 1, post_number: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-21T00:00:00.000Z' }
        ]
      }
    });
    response.clone = vi.fn(() => {
      throw new Error('ordinary response should not be cloned');
    });
    const normalFetcher = vi.fn(async () => response);
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: normalFetcher,
      webViewFetcher: webViewFetcher as unknown as typeof normalFetcher
    });

    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    expect(topic.title).toBe('ordinary linux.do topic');
    expect(normalFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });
});
