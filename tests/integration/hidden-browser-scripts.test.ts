// @vitest-environment jsdom
import { NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS, NODESEEK_BROWSER_FETCH_TIMEOUT_MS } from '@/sources/browserFetchTiming';
import type {} from 'vitest/jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Linter } from 'eslint';
import { JSDOM } from 'jsdom';
import { linuxDoBrowserDocument, nodeSeekBrowserDocument } from '@/sources/browserDocuments';
import {
  normalizePostData,
  parseRenderedNodeSeekTopicHtml,
  prepareNodeSeekForumContent
} from '@/sources/nodeseek/topicParser';
import { parseNodeSeekPageDocument } from '@/sources/nodeseek/protocol';
import { getNodeSeekPageAccountOverview } from '@/sources/nodeseek/accountData';
import { getCurrentUserIdentity } from '@/sources/sourceRead';
import { searchNodeSeek } from '@/sources/nodeseek/reader';
import { NODESEEK_LOGIN_PROBE_SCRIPT } from '@/platform/network/loginWebViewScripts';
import { normalizeCategories, parseHtmlTopics } from '@/sources/nodeseek/feedParser';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import {
  createBrowserFetchQueue,
  forumBrowserResponse,
  type BrowserFetchQueueRequest
} from '@/features/account/browserFetchQueue';
import type { BrowserFetchOwner } from '@/platform/network/browserFetchIntent';
import { nodeSeekSearchRejectionHtml } from '../fixtures/nodeSeekSearchEvidence';

function runNodeSeekBrowserFetchScript(
  url: string,
  html: string,
  owner?: BrowserFetchOwner,
  title = '',
  bridge?: { id: number; receive: (raw: string) => void }
) {
  jsdom.reconfigure({ url: new URL(url, 'https://www.nodeseek.com/').href });
  document.title = title;
  document.body.innerHTML = html;
  Object.defineProperty(document.body, 'innerText', {
    configurable: true,
    value: document.body.textContent ?? ''
  });
  const postMessage = vi.fn((raw: string) => bridge?.receive(raw));
  Object.defineProperty(window, 'ReactNativeWebView', {
    configurable: true,
    value: { postMessage }
  });
  const stop = vi.spyOn(window, 'stop').mockImplementation(() => undefined);

  const script = nodeSeekBrowserDocument(bridge?.id ?? 7, owner);
  window.eval(script);

  return {
    evaluateAgain: () => window.eval(script),
    postMessage,
    stop
  };
}

function runLinuxDoBrowserFetchScript(url: string, html: string, innerText?: string, title = '') {
  jsdom.reconfigure({ url: new URL(url, 'https://linux.do/').href });
  document.title = title;
  document.body.innerHTML = html;
  Object.defineProperty(document.body, 'innerText', {
    configurable: true,
    value: innerText ?? document.body.textContent ?? ''
  });
  const postMessage = vi.fn();
  Object.defineProperty(window, 'ReactNativeWebView', {
    configurable: true,
    value: { postMessage }
  });

  const script = linuxDoBrowserDocument(9);
  window.eval(script);

  return { postMessage, evaluateAgain: () => window.eval(script) };
}

function runLinuxDoBrowserFetchJson(url: string, body: string) {
  return runLinuxDoBrowserFetchScript(url, '<pre></pre>', body);
}

describe('hidden browser fetch scripts', () => {
  it('delivers an expected Connect HTML document immediately even with passive detection enabled', () => {
    vi.useFakeTimers();
    try {
      const body =
        '<main>Connect 账号信息</main><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
      const { postMessage } = runLinuxDoBrowserFetchScript('https://connect.linux.do/', body, undefined, '请稍候');
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({
        challenge: false,
        body: expect.stringContaining('Connect 账号信息')
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  const nodeSeekAccountScripts = [
    {
      type: 'nodeseek-browser-fetch',
      script: nodeSeekBrowserDocument(7, 'account')
    },
    { type: 'nodeseek-login', script: NODESEEK_LOGIN_PROBE_SCRIPT }
  ] as const;

  it.each(nodeSeekAccountScripts)(
    'parses the shipped $type script under the WebView 83 ECMAScript grammar',
    ({ script }) => {
      const errors = new Linter().verify(script, [{ languageOptions: { ecmaVersion: 2020, sourceType: 'script' } }]);
      expect(errors).toEqual([]);
    }
  );

  it.each(nodeSeekAccountScripts)(
    'reports visible guest navigation from $type with WebView 83 selectors',
    ({ type, script }) => {
      const dom = new JSDOM(
        '<div role="navigation"><a href="/signIn.html">登录</a><a href="/register.html">注册</a></div>',
        { url: 'https://www.nodeseek.com/', runScripts: 'outside-only' }
      );
      const page = dom.window;
      const querySelectorAll = page.document.querySelectorAll.bind(page.document);
      vi.spyOn(page.document, 'querySelectorAll').mockImplementation((selector) => {
        if (selector.includes(':is(')) throw new page.DOMException('Unsupported selector in WebView 83', 'SyntaxError');
        return querySelectorAll(selector);
      });
      const postMessage = vi.fn();
      Object.defineProperty(page, 'ReactNativeWebView', { value: { postMessage } });
      try {
        page.eval(script);
        expect(postMessage).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(postMessage.mock.calls[0]![0]);
        if (type === 'nodeseek-login') {
          expect(payload).toMatchObject({ type, status: 'logged-out', hasChallengeMarker: false });
        } else {
          expect(payload).toMatchObject({ type, challenge: false, id: 7 });
          const result = parseNodeSeekPageDocument(payload.html).root;
          expect(result.querySelector('meta[name="nodeseekAccountState"]')?.getAttribute('content')).toBe('anonymous');
        }
      } finally {
        Reflect.get(page, '__WZ_ACCOUNT_PAGE_OBSERVER__')?.observer.disconnect();
        page.close();
      }
    }
  );

  it.each([
    { site: 'nodeseek', deadline: 15_000 },
    { site: 'linuxdo', deadline: 8_000 }
  ] as const)('settles one $site document at its original deadline after reinjection', ({ site, deadline }) => {
    vi.useFakeTimers();
    try {
      const browser =
        site === 'nodeseek'
          ? runNodeSeekBrowserFetchScript('/', '<main>Loading</main>', 'account-overview')
          : runLinuxDoBrowserFetchScript('/latest.json', '<main>Loading</main>');
      vi.advanceTimersByTime(4_000);
      browser.evaluateAgain();
      vi.setSystemTime(Date.now() - 60_000);
      vi.advanceTimersByTime(deadline - 4_000);
      expect(browser.postMessage).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(deadline);
      expect(browser.postMessage).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['Just a moment...', '  Just a moment...  ', '\t请完成验证…\n', '  checking your browser!  '])(
    'recognizes a challenge title in both generated scripts: %j',
    (title) => {
      vi.useFakeTimers();
      try {
        vi.spyOn(document, 'title', 'get').mockReturnValue(title);
        const nodeSeek = runNodeSeekBrowserFetchScript('/', 'challenge', undefined, title);
        const linuxDo = runLinuxDoBrowserFetchScript('/latest', 'challenge', undefined, title);
        for (const { postMessage } of [nodeSeek, linuxDo]) {
          expect(postMessage).toHaveBeenCalledTimes(1);
          expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({ challenge: true });
        }
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    }
  );

  afterEach(() => {
    document.body.innerHTML = '';
    Reflect.deleteProperty(window, '__wzNodeSeekBrowserFetchDocument');
    Reflect.deleteProperty(window, '__wzLinuxDoBrowserFetchDocument');
    delete (window as typeof window & { __config__?: unknown }).__config__;
    delete (
      window as typeof window & {
        __wzNodeSeekBrowserFetchRequestId?: number;
      }
    ).__wzNodeSeekBrowserFetchRequestId;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns rendered NodeSeek search pages even when they have no post list items', () => {
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/search?q=plasma%E6%95%99%E7%A8%8B',
      `
      <main>
        <form action="/search"><input name="q" value="plasma教程" /></form>
        <section class="empty-state">没有找到相关帖子</section>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      challenge: false
    });
    expect(payload.html).toContain('没有找到相关帖子');
    expect(stop).toHaveBeenCalled();
  });

  it('waits for visible NodeSeek guest navigation before confirming a browser account probe', async () => {
    vi.useFakeTimers();
    try {
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/',
        `
        <ul class="post-list">
          <li class="post-list-item"><article><header>
            <a class="btn" href="/signIn.html">登录</a><a class="btn" href="/register.html">注册</a>
          </header></article></li>
        </ul>
        <style>.desktop-account { display: none }</style>
        <nav class="desktop-account"><a href="/signIn.html">登录</a><a href="/register.html">注册</a></nav>
      `,
        'account'
      );

      expect(postMessage).not.toHaveBeenCalled();

      document.body.innerHTML += `
        <header>
          <a class="btn" href="/signIn.html">登录</a>
          <a class="btn" href="/register.html">注册</a>
        </header>
      `;
      vi.advanceTimersByTime(500);

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
      expect(payload.html).toContain('/signIn.html');
      expect(payload.html).toContain('/register.html');
      const fetcher = vi.fn(async () => forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url));
      await expect(
        getCurrentUserIdentity({ source: 'nodeseek', fetcher, nodeSeekAuthenticated: true })
      ).rejects.toMatchObject({ reason: 'expired' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps browser-hidden guest controls unknown after the deadline and checks settings', async () => {
    vi.useFakeTimers();
    const css = document.createElement('style');
    document.head.append(css);
    css.sheet!.insertRule('.unavailable-account-nav { display:none }');
    try {
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/',
        '<header class="unavailable-account-nav"><a href="/signIn.html">登录</a><a href="/register.html">注册</a></header>',
        'account'
      );
      expect(postMessage).not.toHaveBeenCalled();
      vi.advanceTimersByTime(15_000);
      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]![0]);
      const fetcher = vi.fn(async (url: string) =>
        new URL(url).pathname === '/'
          ? forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url)
          : new Response('<a class="Username" href="/space/7">测试账号</a>')
      );
      await expect(
        getCurrentUserIdentity({ source: 'nodeseek', fetcher, nodeSeekAuthenticated: true })
      ).resolves.toMatchObject({ id: '7' });
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/', '/setting']);
    } finally {
      css.remove();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('reads settings after an ordinary account homepage reaches its document deadline in the active browser queue', async () => {
    vi.useFakeTimers();
    const paths: string[] = [];
    const accepted: boolean[] = [];
    let nextId = 0;
    const queue = createBrowserFetchQueue<BrowserFetchQueueRequest & { resolve: (response: Response) => void }>({
      canStart: () => true,
      stopLoading: () => {},
      timeoutMs: NODESEEK_BROWSER_FETCH_TIMEOUT_MS,
      documentTimeoutMs: NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS,
      timeoutMessage: 'NodeSeek 页面读取超时',
      onActiveRequest: (request) => {
        if (!request) return;
        const path = new URL(request.url).pathname;
        paths.push(path);
        setTimeout(() => {
          if (path === '/') queue.documentLoaded(request.id);
          if (path === '/setting')
            Object.defineProperty(window, '__config__', {
              configurable: true,
              value: { user: { member_id: 7, member_name: 'fixture' } }
            });
          runNodeSeekBrowserFetchScript(
            path,
            '<main><ul><li class="post-list-item">Public topic</li></ul></main>',
            'account',
            '',
            {
              id: request.id,
              receive(raw) {
                const data = JSON.parse(raw);
                accepted.push(
                  queue.complete(data.id, (pending) =>
                    pending.resolve(forumBrowserResponse(data.html, data.challenge, undefined, data.url))
                  )
                );
              }
            }
          );
        }, 400);
      }
    });
    try {
      const identity = getCurrentUserIdentity({
        source: 'nodeseek',
        nodeSeekAuthenticated: true,
        fetcher: (url, init) =>
          new Promise<Response>((resolve, reject) =>
            queue.enqueue({ id: ++nextId, url: String(url), abortSignal: init?.signal ?? undefined, resolve, reject })
          )
      });
      const result = identity.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(17_000);
      expect(paths).toEqual(['/', '/setting']);
      expect(accepted).toEqual([true, true]);
      await expect(result).resolves.toMatchObject({ id: '7', username: 'fixture' });
    } finally {
      queue.dispose();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('settles an explicit null NodeSeek runtime user without waiting for mobile guest controls', () => {
    Object.defineProperty(window, '__config__', {
      configurable: true,
      value: { user: null }
    });

    const { evaluateAgain, postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      `
      <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
      <ul class="post-list">
        <li class="post-list-item">Public topic</li>
      </ul>
    `,
      'account'
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload.html).toContain('nodeseekAccountState');
    expect(payload.html).not.toContain('Public topic');
    expect(payload.html.length).toBeLessThan(1000);

    evaluateAgain();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each([false, undefined, {}])('keeps an unproven NodeSeek runtime user %o unknown', (user) => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, '__config__', {
        configurable: true,
        value: { user }
      });

      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/',
        `
          <ul class="post-list">
            <li class="post-list-item">Public topic</li>
          </ul>
        `,
        'account'
      );

      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'runtime-only zero balances', coin: 0, stardust: 0, staleEmbedded: false },
    { name: 'runtime-only negative balances', coin: -2, stardust: -4, staleEmbedded: false },
    { name: 'runtime identity over stale embedded data', coin: 17, stardust: 8, staleEmbedded: true }
  ])('returns a usable NodeSeek account overview with $name while preserving the homepage', async (scenario) => {
    Object.defineProperty(window, '__config__', {
      configurable: true,
      value: {
        user: {
          member_id: 7,
          member_name: '当前用户',
          coin: scenario.coin,
          stardust: scenario.stardust,
          nPost: 5,
          nComment: 64
        }
      }
    });
    const staleEmbedded = Buffer.from(
      JSON.stringify({
        user: { member_id: 8, member_name: '旧用户', coin: 999, stardust: 999 },
        allCategory: [{ key: 'tech', cn_text: '技术' }]
      })
    ).toString('base64');
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      `${scenario.staleEmbedded ? `<script id="temp-script" type="application/json">${staleEmbedded}</script>` : ''}
       <ul class="post-list"><li class="post-list-item">
         <div class="post-title"><a href="/post-832584-1">保留首页主题</a></div>
       </li></ul>`,
      'account-overview'
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]![0]);
    const fetcher = async () => forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url);
    await expect(getNodeSeekPageAccountOverview({ userId: '7', fetcher })).resolves.toMatchObject({
      userId: '7',
      coin: scenario.coin,
      stardust: scenario.stardust,
      profile: { id: '7', username: '当前用户', topicCount: 5, replyCount: 64 }
    });
    await expect(getNodeSeekPageAccountOverview({ userId: '8', fetcher })).rejects.toThrow('身份不匹配');

    const page = parseNodeSeekPageDocument(payload.html);
    expect(parseHtmlTopics(page)).toEqual([expect.objectContaining({ id: '832584', title: '保留首页主题' })]);
    if (scenario.staleEmbedded) {
      expect(normalizeCategories(page.embedded ?? {})).toEqual([{ source: 'nodeseek', id: 'tech', name: '技术' }]);
    }
  });

  it('waits for delayed NodeSeek runtime user while ordinary browser detection runs', async () => {
    vi.useFakeTimers();
    try {
      const { postMessage, stop } = runNodeSeekBrowserFetchScript(
        '/',
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><ul class="post-list"><li class="post-list-item"><div class="post-title"><a href="/post-42-1">Already rendered homepage</a></div></li></ul>',
        'account-overview'
      );
      const prematureMessages = postMessage.mock.calls.length;
      const prematureStops = stop.mock.calls.length;
      setTimeout(() => {
        Object.defineProperty(window, '__config__', {
          configurable: true,
          value: { user: { member_id: 7, member_name: '当前用户', coin: 4, stardust: 2 } }
        });
      }, 500);
      await vi.advanceTimersByTimeAsync(1000);

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]![0]);
      await expect(
        getNodeSeekPageAccountOverview({
          userId: '7',
          fetcher: async () => forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url)
        })
      ).resolves.toMatchObject({ userId: '7', coin: 4, stardust: 2 });
      expect(prematureMessages).toBe(0);
      expect(prematureStops).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([null, undefined])('rejects a stale NodeSeek overview when the runtime user is %s', async (user) => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, '__config__', { configurable: true, value: { user } });
      const embedded = Buffer.from(
        JSON.stringify({ user: { member_id: 7, member_name: '旧用户', coin: 999, stardust: 999 } })
      ).toString('base64');
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/',
        `<script id="temp-script">${embedded}</script><li class="post-list-item">Already rendered homepage</li>`,
        'account-overview'
      );
      await vi.advanceTimersByTimeAsync(15000);

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]![0]);
      await expect(
        getNodeSeekPageAccountOverview({
          userId: '7',
          fetcher: async () => {
            if (payload.error) throw new Error(payload.error);
            return forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url);
          }
        })
      ).rejects.toThrow(user === null ? '身份不匹配' : '账号资料没有加载完成');
      if (user === undefined) expect(payload.error).toContain('账号资料没有加载完成');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('returns a NodeSeek feed homepage immediately without waiting for runtime account data', () => {
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      '<li class="post-list-item"><a href="/post-832584-1">Public homepage</a></li>',
      'feed'
    );
    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]![0]);
    expect(parseHtmlTopics(parseNodeSeekPageDocument(payload.html))).toEqual([
      expect.objectContaining({ id: '832584', title: 'Public homepage' })
    ]);
  });

  it('does not accept stale overview data when a challenge overlays the public homepage', () => {
    const embedded = Buffer.from(JSON.stringify({ user: { member_id: 7, member_name: '旧用户', coin: 999 } })).toString(
      'base64'
    );
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      `<script>${embedded}</script><li class="post-list-item">Already rendered homepage</li>`,
      'account-overview',
      'Just a moment...'
    );
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({ challenge: true, html: '' });
  });

  it.each([
    {
      owner: 'account',
      marker: 'title over public content',
      title: 'Just a moment...',
      html: '<li class="post-list-item">Public topic</li>'
    },
    {
      owner: 'account',
      marker: 'Turnstile over public content',
      title: '',
      html: '<div class="cf-turnstile"></div><li class="post-list-item">Public topic</li>'
    },
    {
      owner: 'account-overview',
      marker: 'title over an explicit null runtime user',
      title: 'Just a moment...',
      html: '<main>Checking this request</main>'
    }
  ] as const)('keeps a strong $marker as verification-required for $owner', async ({ owner, title, html }) => {
    Object.defineProperty(window, '__config__', { configurable: true, value: { user: null } });
    const { evaluateAgain, postMessage } = runNodeSeekBrowserFetchScript('/', html, owner, title);
    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]![0]);
    expect(payload).toMatchObject({ challenge: true, html: '' });
    await expect(
      getCurrentUserIdentity({
        source: 'nodeseek',
        nodeSeekAuthenticated: true,
        fetcher: async () => forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url)
      })
    ).rejects.toMatchObject({ source: 'nodeseek', reason: 'cloudflare' });
    evaluateAgain();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('delivers a NodeSeek search rejection to the reader as soon as the page message is present', async () => {
    vi.useFakeTimers();
    try {
      const message = '无合理搜索词字段😭';
      const body = nodeSeekSearchRejectionHtml(message);
      const { postMessage } = runNodeSeekBrowserFetchScript('/search?q=3+%E6%8A%98', body, 'search', 'NodeSeek');

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]![0]);
      expect(payload).toMatchObject({ challenge: false, html: expect.stringContaining(message) });
      // Android can deliver the page before the HTTP error event reaches the bridge.
      await expect(
        searchNodeSeek('3 折', {
          fetcher: async () => forumBrowserResponse(payload.html, payload.challenge, undefined, payload.url),
          authenticated: true
        })
      ).rejects.toMatchObject({ message });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps NodeSeek search verification ahead of the search rejection page', () => {
    const body = nodeSeekSearchRejectionHtml('无合理搜索词字段😭');
    const { postMessage } = runNodeSeekBrowserFetchScript('/search?q=3+%E6%8A%98', body, 'search', 'Just a moment...');

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({ challenge: true, html: '' });
  });

  it('waits for NodeSeek search results instead of returning the bare search form', () => {
    vi.useFakeTimers();
    try {
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/search?q=ai',
        `
        <main>
          <form action="/search"><input name="q" value="ai" /></form>
        </main>
      `
      );

      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not treat NodeSeek search page config as post detail data', () => {
    vi.useFakeTimers();
    try {
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/search?q=ai',
        `
        <main>
          <script id="temp-script" type="application/json">eyJhbGxDYXRlZ29yeSI6W119</script>
          <form action="/search"><input name="q" value="ai" /></form>
        </main>
      `
      );

      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('fails bare NodeSeek search pages at the read deadline instead of returning them as empty results', () => {
    vi.useFakeTimers();
    try {
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/search?q=ai',
        `
        <main>
          <form action="/search"><input name="q" value="ai" /></form>
        </main>
      `
      );

      vi.advanceTimersByTime(15000);

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
      expect(payload).toMatchObject({
        type: 'nodeseek-browser-fetch',
        id: 7,
        error: 'NodeSeek 搜索页结果没有加载完成，请重试'
      });
      expect(payload.html).toBeUndefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('waits for the NodeSeek security check to yield readable content without stopping the page', () => {
    vi.useFakeTimers();
    try {
      const { postMessage, stop } = runNodeSeekBrowserFetchScript(
        '/post-42-1',
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><p>Checking your connection</p>',
        undefined,
        'NodeSeek | security check'
      );
      vi.advanceTimersByTime(4000);
      expect(postMessage).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();

      document.title = 'Recovered topic';
      document.body.innerHTML = '<article class="post-content"><p>Recovered body</p></article>';
      vi.advanceTimersByTime(500);

      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({ challenge: false });
      expect(JSON.parse(postMessage.mock.calls[0]![0]).html).toContain('Recovered body');
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('returns interactive Cloudflare challenge pages immediately', () => {
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/search?q=plasma%E6%95%99%E7%A8%8B',
      `
      <main>
        <h1>Just a moment...</h1>
        <div class="cf-turnstile"></div>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      challenge: true
    });
    expect(payload.html).toBe('');
    expect(stop).toHaveBeenCalled();
  });

  it('rejects a NodeSeek detection page that never yields readable content', () => {
    vi.useFakeTimers();
    try {
      const { postMessage, stop } = runNodeSeekBrowserFetchScript(
        '/post-42-1',
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><p>Checking your connection</p>',
        'topic'
      );
      vi.advanceTimersByTime(14500);
      expect(postMessage).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]![0]);
      expect(forumBrowserResponse(payload.html, payload.challenge).status).toBe(403);
      expect(payload).toMatchObject({ challenge: true, html: '' });
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([undefined, 'account'] as const)('returns raw NodeSeek JSON bodies immediately for owner %s', (owner) => {
    vi.useFakeTimers();
    try {
      const { postMessage, stop } = runNodeSeekBrowserFetchScript(
        '/session/csrf',
        `
      <pre>{"csrf":"dynamic-token"}</pre>
    `,
        owner
      );

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
      expect(payload).toMatchObject({
        type: 'nodeseek-browser-fetch',
        id: 7,
        challenge: false,
        html: '{"csrf":"dynamic-token"}'
      });
      expect(stop).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps Cloudflare marker text inside NodeSeek browser-fetched JSON as data', () => {
    const body = JSON.stringify({ message: 'ordinary cf-turnstile challenge-platform data' });
    const { postMessage, stop } = runNodeSeekBrowserFetchScript('/api/account/status', `<pre>${body}</pre>`);

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      challenge: false,
      html: body
    });
    expect(stop).toHaveBeenCalled();
  });

  it.each([10000, 12000, 20000])('preserves a %i-character JSON payload across the NodeSeek bridge', (size) => {
    // Synthetic payload exercises the bridge boundary, not a claimed upstream response field.
    const body = JSON.stringify({ message: '文'.repeat(size) });
    const { postMessage, evaluateAgain } = runNodeSeekBrowserFetchScript('/api/account/status', `<pre>${body}</pre>`);
    evaluateAgain();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload.error).toBeUndefined();
    expect(payload.challenge).toBe(false);
    expect(JSON.parse(payload.html)).toEqual(JSON.parse(body));
  });

  it('rejects oversized NodeSeek JSON instead of returning a truncated success', () => {
    const body = JSON.stringify({ message: 'x'.repeat(900000) });
    const { postMessage, evaluateAgain } = runNodeSeekBrowserFetchScript('/api/account/status', `<pre>${body}</pre>`);
    evaluateAgain();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload.error).toBe('NodeSeek 页面内容过大，已停止读取');
    expect(payload.html).toBeUndefined();
  });

  it('returns readable NodeSeek content before its subresources finish loading', () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-777280-1',
      `
      <main>
        <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
        <article class="post-content"><p>正常正文讨论 cf-turnstile</p><img src="https://images.example/pending.jpg"></article>
      </main>
    `
    );

    expect(document.readyState).toBe('interactive');
    expect(document.images[0]?.complete).toBe(false);
    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      challenge: false
    });
    expect(payload.html).toContain('正常正文');
    expect(payload.html).toContain('https://images.example/pending.jpg');
    expect(stop).toHaveBeenCalled();
  });

  it('returns the real NodeSeek private-post notice without waiting for timeout', () => {
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-777282-1',
      `
      <section id="nsk-frame">
        <div id="nsk-body" class="nsk-container">
          <div id="nsk-body-left">
            <div>本帖已经被用户设为私有，您没有阅读权限</div>
          </div>
        </div>
      </section>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      challenge: false
    });
    expect(payload.html).toContain('本帖已经被用户设为私有');
    expect(stop).toHaveBeenCalled();
  });

  it('returns a clear error instead of sending oversized WebView bridge messages', () => {
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/post-777283-1',
      `
      <main>
        <article class="post-content">${'x'.repeat(950000)}</article>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      error: 'NodeSeek 页面内容过大，已停止读取'
    });
    expect(payload.html).toBeUndefined();
  });

  it('returns only NodeSeek embedded post data when the rendered page is huge', () => {
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-777284-1',
      `
      <main>
        <script id="temp-script" type="application/json">eyJwb3N0RGF0YSI6eyJwb3N0SWQiOjc3NzI4NH19</script>
        <article class="post-content">${'x'.repeat(950000)}</article>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'nodeseek-browser-fetch',
      id: 7,
      challenge: false
    });
    expect(payload.html).toContain('id="temp-script"');
    expect(payload.html.length).toBeLessThan(1000);
    expect(stop).toHaveBeenCalled();
  });

  it('returns NodeSeek window config post data when the rendered page has no temp script', () => {
    const encode = vi.spyOn(window, 'btoa');
    Object.defineProperty(window, '__config__', {
      configurable: true,
      value: {
        postData: {
          postId: 777286,
          comments: [
            {
              commentId: 10990421,
              floorIndex: 9,
              markdown: '原始 **Markdown**',
              poster: { uid: 54874, isMe: true }
            },
            {
              commentId: 10990422,
              floorIndex: 10,
              content: '@KWEOO #6 最新版没找到',
              poster: { uid: 1 }
            }
          ]
        }
      }
    });
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-777286-1',
      `
      <main>
        <div id="9" data-comment-id="10990421" class="content-item">
          <article class="post-content">&lt;literal&gt; &amp;lt; <p>渲染后的 Markdown</p></article>
          <div class="signature">&lt;signature&gt;<a href="/space/54874">个人签名</a></div>
        </div>
        <div id="10" data-comment-id="10990422" class="content-item">
          <article class="post-content">
            <p><a href="/member?t=KWEOO">@KWEOO</a> <a href="/post-777286-1#6">#6</a> 最新版没找到</p>
          </article>
        </div>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload.html).toContain('id="temp-script"');
    const encoded = payload.html.match(/<script[^>]*id="temp-script"[^>]*>([\s\S]*?)<\/script>/)?.[1] || '';
    const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    expect(data.postData.comments[0]).toMatchObject({
      commentId: 10990421,
      floorIndex: 9,
      markdown: '原始 **Markdown**',
      content: '&lt;literal&gt; &amp;lt; <p>渲染后的 Markdown</p>',
      signature: '&lt;signature&gt;<a href="/space/54874">个人签名</a>',
      poster: { uid: 54874, isMe: true }
    });
    expect(data.postData.comments[1]).toMatchObject({
      commentId: 10990422,
      content: '<p><a href="/member?t=KWEOO">@KWEOO</a> <a href="/post-777286-1#6">#6</a> 最新版没找到</p>'
    });
    expect(stop).toHaveBeenCalled();
  });

  it.each([
    {
      name: 'missing reply',
      rows: [
        [100, '0', 'main'],
        [102, '2', 'Bob']
      ],
      expected: ['main', 'original Alice', 'Bob']
    },
    {
      name: 'reordered replies',
      rows: [
        [102, '2', 'Bob'],
        [100, '0', 'main'],
        [101, '1', 'Alice']
      ],
      expected: ['main', 'Alice', 'Bob']
    },
    {
      name: 'duplicate comment ID',
      rows: [
        [101, '1', 'wrong'],
        [101, '1', 'Alice']
      ],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'duplicate floor',
      rows: [
        [101, '1', 'Alice'],
        [null, '1', 'wrong']
      ],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'conflicting ID and floor',
      rows: [[101, '2', 'wrong']],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'ID and floor in different rows',
      rows: [
        [101, 'comment-101', 'wrong'],
        [null, '1', 'also wrong']
      ],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'comment-prefixed element ID',
      rows: [[null, 'comment-101', 'Alice']],
      expected: ['original main', 'Alice', 'original Bob']
    },
    {
      name: 'unique floor zero',
      rows: [
        [null, '1', 'Alice'],
        [null, '0', 'main']
      ],
      expected: ['main', 'Alice', 'original Bob']
    },
    {
      name: 'ambiguous rendered ID when the payload has only a floor',
      omit: 'id',
      rows: [
        [101, '1', 'wrong'],
        [101, '40', 'other']
      ],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'ambiguous rendered floor when the payload has only an ID',
      omit: 'floor',
      rows: [
        [101, '1', 'wrong'],
        [140, '1', 'other']
      ],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'duplicate embedded ID',
      duplicate: 'id',
      rows: [[101, '1', 'wrong']],
      expected: ['original main', 'original Alice', 'original Bob']
    },
    {
      name: 'duplicate embedded floor',
      duplicate: 'floor',
      rows: [[101, '1', 'wrong']],
      expected: ['original main', 'original Alice', 'original Bob']
    }
  ])('keeps NodeSeek author and body identity with $name', ({ rows, expected, duplicate, omit }) => {
    const comments = ['main', 'Alice', 'Bob'].map((name, floorIndex) => ({
      commentId: omit === 'id' && floorIndex === 1 ? null : 100 + floorIndex,
      floorIndex: omit === 'floor' && floorIndex === 1 ? null : floorIndex,
      content: `<p>original ${name}</p>`,
      poster: { uid: 10 + floorIndex, name }
    }));
    if (duplicate === 'id') comments[2].commentId = 101;
    if (duplicate === 'floor') comments[2].floorIndex = 1;
    Object.defineProperty(window, '__config__', {
      configurable: true,
      value: { postData: { postId: 123, comments } }
    });
    const html = rows
      .map(
        ([commentId, id, body]) =>
          `<div class="content-item" id="${id}"${commentId === null ? '' : ` data-comment-id="${commentId}"`}><article class="post-content"><p>${body}</p></article></div>`
      )
      .join('');
    const { postMessage } = runNodeSeekBrowserFetchScript('/post-123-1', html);
    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0][0]);
    const encoded = payload.html.match(/id="temp-script"[^>]*>([\s\S]*?)<\/script>/)[1];
    const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).postData;
    expect(data.comments).toEqual(
      comments.map((comment, index) => ({ ...comment, content: `<p>${expected[index]}</p>` }))
    );
    const detail = normalizePostData(data, '123', 'https://www.nodeseek.com/post-123-1');
    expect(detail.contentHtml).toBe(`<p>${expected[0]}</p>`);
    expect(detail.replies.map(({ author, commentId, contentHtml }) => ({ author, commentId, contentHtml }))).toEqual([
      { author: 'Alice', commentId: omit === 'id' ? undefined : 101, contentHtml: `<p>${expected[1]}</p>` },
      { author: 'Bob', commentId: duplicate === 'id' ? 101 : 102, contentHtml: `<p>${expected[2]}</p>` }
    ]);
  });

  it('does not wait for vote widgets when NodeSeek embedded post data is ready', () => {
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-777285-1',
      `
      <main>
        <script id="temp-script" type="application/json">eyJwb3N0RGF0YSI6eyJwb3N0SWQiOjc3NzI4NX19</script>
        <div class="embed-vote">
          <div class="form-mask"></div>
          <input name="vote-item" id="vote-1" value="">
          <label for="vote-1"></label>
        </div>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload.html).toContain('id="temp-script"');
    expect(stop).toHaveBeenCalled();
  });

  it.each(['vote-42', 'vote-&quot;42', 'vote-]42'])('recognizes the associated vote label for %s', (id) => {
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/post-42-1',
      `
      <article class="post-content">投票</article><div class="embed-vote">
        <input name="vote-item" id="${id}" value="a">
        <label for="${id}"><span class="vote-item-text">选项甲</span></label>
      </div>`,
      'topic'
    );
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({
      challenge: false,
      html: expect.stringContaining('选项甲')
    });
  });

  it.each(
    ['empty', 'partial', 'complete'].flatMap((state) =>
      ['bridge', 'rendered'].map((transport) => ({ state, transport }))
    )
  )('preserves full terminal source through $state $transport content', ({ state, transport }) => {
    const markdown = [
      ':::: tabs',
      '::: tab-item Report',
      '```ansi',
      '\u001b[32mfirst line',
      'last line\u001b[0m',
      '```',
      '```text',
      'ordinary code',
      '```',
      '```ansi',
      'second report',
      '```',
      ':::',
      '::: tab-item Image',
      '![report](https://example.com/report.png)',
      ':::',
      '::::'
    ].join('\n');
    const content = `<div class="nsk-magic-tabs">
      <div class="nsk-magic-tab-title">Report</div>
      <div class="nsk-magic-tab-body">
        <div class="terminal-container"><div class="xterm">
          <div class="xterm-helpers"><textarea></textarea><style>.xterm { color: red; }</style></div>
          <div class="xterm-rows"><div>${state === 'empty' ? '' : 'first line'}</div><div>${state === 'complete' ? 'last line' : ''}</div></div>
        </div></div>
        <pre><code class="language-text">ordinary code</code></pre>
        <a href="/member?t=alice">@alice</a> <a href="/post-777286-1#6">#6</a>
        <pre><code class="language-ansi">second report</code></pre>
      </div>
      <div class="nsk-magic-tab-title">Image</div>
      <div class="nsk-magic-tab-body"><img src="https://example.com/report.png" alt="report"></div>
    </div>`;
    Object.defineProperty(window, '__config__', {
      configurable: true,
      value: {
        postData: {
          postId: 777286,
          title: 'Report',
          comments: [
            { commentId: 1, floorIndex: 0, markdown, poster: { name: 'alice' } },
            {
              commentId: 2,
              floorIndex: 1,
              markdown: markdown.replace('first line', 'reply first line').replace('last line', 'reply last line'),
              poster: { name: 'bob' }
            }
          ]
        }
      }
    });
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-777286-1',
      [1, 2]
        .map(
          (id, floor) =>
            `<div id="${floor}" data-comment-id="${id}" class="content-item"><article class="post-content">${content}</article></div>`
        )
        .join('')
    );
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0][0]);
    const encoded = payload.html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
    const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const topic =
      transport === 'bridge'
        ? normalizePostData(data.postData, '777286', 'https://www.nodeseek.com/post-777286-1')
        : parseRenderedNodeSeekTopicHtml(
            parseNodeSeekPageDocument(`<h1>Report</h1>${payload.html}${document.body.innerHTML}`),
            '777286'
          )!;
    const opening = prepareNodeSeekForumContent(topic.contentHtml, { role: 'opening', topicId: topic.id });
    for (const [role, prepared] of [
      ['opening', opening],
      ['reply', topic.replies[0].preparedContent!]
    ] as const) {
      const rows = requirePreparedForumContent(prepared, prepared.contentHtml, {
        role,
        source: 'nodeseek',
        topicId: role === 'opening' ? topic.id : undefined
      }).rows;
      const code = rows.filter((row) => row.type === 'codeBlock');
      expect(code.map((row) => row.text)).toEqual([
        role === 'opening' ? 'first line\nlast line' : 'reply first line\nreply last line',
        'ordinary code',
        'second report'
      ]);
      expect(code.map((row) => row.variant)).toEqual(['terminal', 'terminal', 'terminal']);
      expect(code[0].runs.map((run) => run.style?.color)).toContain('rgb(0, 187, 0)');
      expect(rows.find((row) => row.type === 'terminalReportHeader')?.tabs.map((tab) => tab.title)).toEqual([
        'Report',
        'Image'
      ]);
      expect(prepared.contentHtml).toContain('https://example.com/report.png');
      expect(prepared.contentHtml).toContain('/member?t=alice');
      expect(prepared.contentHtml).toContain('/post-777286-1#6');
      expect(prepared.contentHtml).not.toContain('xterm-helpers');
    }
  });

  it.each([0, 2])('keeps rendered terminal text when %i source blocks cannot pair uniquely', (count) => {
    const topic = normalizePostData(
      {
        postId: 777286,
        title: 'Report',
        comments: [
          {
            commentId: 1,
            floorIndex: 0,
            poster: { name: 'alice' },
            content: '<div class="terminal-container"><pre>rendered text</pre></div>',
            markdown: Array.from({ length: count }, (_, index) => `\`\`\`ansi\nSOURCE ${index}\n\`\`\``).join('\n')
          }
        ]
      },
      '777286',
      'https://www.nodeseek.com/post-777286-1'
    );
    expect(topic.contentHtml).toContain('rendered');
    expect(topic.contentHtml).not.toContain('SOURCE');
  });

  it.each(['comment-id', 'floor'].flatMap((identity) => ['source', 'rendered'].map((side) => ({ identity, side }))))(
    'does not restore terminal source for an ambiguous $side $identity',
    ({ identity, side }) => {
      const data = {
        postId: 777286,
        title: 'Report',
        comments: [
          { commentId: 1, floorIndex: 0, markdown: 'opening', poster: { name: 'op' } },
          { commentId: 2, floorIndex: 1, markdown: '```ansi\nALICE FULL\n```', poster: { name: 'alice' } },
          {
            commentId: side === 'source' && identity === 'comment-id' ? 2 : 3,
            floorIndex: side === 'source' && identity === 'floor' ? 1 : 2,
            markdown: '```ansi\nBOB FULL\n```',
            poster: { name: 'bob' }
          }
        ]
      };
      const html = `<script>${Buffer.from(JSON.stringify({ postData: data })).toString('base64')}</script>
      <h1>Report</h1><div id="0" data-comment-id="1" class="content-item"><article class="post-content">opening</article></div>
      ${['alice', 'bob']
        .map(
          (
            author,
            index
          ) => `<li id="${side === 'rendered' && identity === 'floor' ? 1 : index + 1}" ${identity === 'comment-id' ? `data-comment-id="${side === 'rendered' ? 2 : index + 2}"` : ''} class="content-item">
          <a href="/space/${index + 2}" class="author-name">${author}</a>
          <article class="post-content"><div class="terminal-container"><pre>${author} rendered</pre></div></article></li>`
        )
        .join('')}`;
      const parsed = parseNodeSeekPageDocument(html);
      expect(parsed.embedded?.postData).toEqual(data);
      const topic = parseRenderedNodeSeekTopicHtml(parsed, '777286')!;
      expect(topic.replies).toHaveLength(2);
      expect(topic.replies[0].contentHtml).toContain('alice');
      expect(topic.replies[1].contentHtml).toContain('bob');
      expect(topic.replies.map((reply) => reply.contentHtml).join('')).not.toContain('FULL');
    }
  );

  it('does not turn marker text on an incomplete NodeSeek page into a challenge', () => {
    vi.useFakeTimers();
    try {
      const { postMessage } = runNodeSeekBrowserFetchScript(
        '/search?q=cf-turnstile',
        `
        <main>
          <form action="/search"><input name="q" value="cf-turnstile" /></form>
          <p>普通页面文字提到 cf-turnstile 和 challenge-platform。</p>
        </main>
      `
      );

      vi.advanceTimersByTime(15000);

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
      expect(payload).toMatchObject({
        type: 'nodeseek-browser-fetch',
        id: 7,
        challenge: false,
        error: 'NodeSeek 搜索页结果没有加载完成，请重试'
      });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not send linux.do challenge page HTML through the bridge', () => {
    const { postMessage } = runLinuxDoBrowserFetchScript(
      '/latest.json',
      `
      <main>
        <h1>Just a moment...</h1>
        <div class="cf-turnstile"></div>
      </main>
    `
    );

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'linuxdo-browser-fetch',
      id: 9,
      challenge: true
    });
    expect(payload.body).toBe('');
  });

  it.each(['script', 'attribute'] as const)(
    'compacts readable linux.do %s rules before challenge detection and the bridge limit',
    async (format) => {
      const settings = {
        min_topic_title_length: 6,
        max_topic_title_length: 255,
        min_first_post_length: 20,
        max_post_length: 64000,
        authorized_extensions: 'png|pdf',
        site_description: 'Preserve &quot; and </script><p>literal</p>'
      };
      const preload = JSON.stringify({
        siteSettings: JSON.stringify(settings),
        currentUser: JSON.stringify({ username: 'private-user', token: 'private-token' }),
        site: 'private site content'
      });
      const markup =
        format === 'script'
          ? `<script id="data-preloaded" type="application/json">${preload.replace(/</g, '\\u003c')}</script>`
          : `<div data-preloaded="${preload.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></div>`;
      const { postMessage } = runLinuxDoBrowserFetchScript(
        '/latest',
        `${markup}<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><main>${'dynamic page '.repeat(80_000)}</main>`,
        format === 'script' ? 'LINUX DO 普通页面' : '{"topic_list":{"topics":[]}}'
      );
      expect(document.documentElement.outerHTML.length).toBeGreaterThan(900_000);
      expect(postMessage).toHaveBeenCalledTimes(1);
      const message = postMessage.mock.calls[0]![0] as string;
      expect(message.length).toBeLessThan(900_000);
      expect(message).not.toContain('private-user');
      expect(message).not.toContain('private-token');
      expect(message).not.toContain('private site content');
      const payload = JSON.parse(message);
      expect(payload).toMatchObject({ type: 'linuxdo-browser-fetch', id: 9, challenge: false });
      const fetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/latest')) return forumBrowserResponse(payload.body, false, undefined, url);
        const response = Response.json(
          url.endsWith('/site.json')
            ? { categories: [{ id: 4, name: '技术', permission: 1 }] }
            : { current_user: { id: 1, trust_level: 2 } }
        );
        Object.defineProperty(response, 'url', { value: url, configurable: true });
        return response;
      });
      await expect(loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' })).resolves.toMatchObject({
        titleMin: 6,
        titleMax: 255,
        bodyMin: 20,
        bodyMax: 64000,
        allowedExtensions: ['png', 'pdf']
      });
      const parsed = new DOMParser().parseFromString(payload.body, 'text/html');
      const retained = JSON.parse(parsed.querySelector('#data-preloaded')!.textContent!);
      expect(Object.keys(retained)).toEqual(['siteSettings']);
      expect(retained.siteSettings).toEqual(settings);
    }
  );

  it('returns linux.do JSON bodies larger than 12 KB without truncating them', () => {
    const body = JSON.stringify({ items: ['x'.repeat(13000)] });
    const { postMessage } = runLinuxDoBrowserFetchJson('/latest.json', body);

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'linuxdo-browser-fetch',
      id: 9,
      challenge: false,
      body
    });
  });

  it('preserves a linux.do JSON endpoint body even when its DOM includes preloaded rules', () => {
    const body = '{"custom_emoji":[]}';
    const { postMessage } = runLinuxDoBrowserFetchScript(
      '/emojis.json',
      '<script id="data-preloaded" type="application/json">{"siteSettings":{"authorized_extensions":"png"}}</script>',
      body
    );
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0]![0])).toMatchObject({ body, challenge: false });
  });

  it('keeps Cloudflare marker text inside linux.do browser-fetched JSON as data', () => {
    const body = JSON.stringify({ items: ['ordinary cf-turnstile challenge-platform data'] });
    const { postMessage } = runLinuxDoBrowserFetchJson('/search.json', body);

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'linuxdo-browser-fetch',
      id: 9,
      challenge: false,
      body
    });
  });

  it('does not turn marker text on an ordinary linux.do HTML page into a challenge', () => {
    vi.useFakeTimers();
    try {
      const { postMessage } = runLinuxDoBrowserFetchScript(
        '/search?q=cf-turnstile',
        `
        <main><article>普通页面文字提到 cf-turnstile 和 challenge-platform。</article></main>
      `
      );

      vi.advanceTimersByTime(8000);

      expect(postMessage).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
      expect(payload).toMatchObject({
        type: 'linuxdo-browser-fetch',
        id: 9,
        challenge: false
      });
      expect(payload.body).toContain('普通页面文字');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('reports an oversized linux.do bridge payload without classifying it as Cloudflare', () => {
    const body = JSON.stringify({ items: ['x'.repeat(950000)] });
    const { postMessage } = runLinuxDoBrowserFetchJson('/latest.json', body);

    expect(postMessage).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(postMessage.mock.calls[0]?.[0] || '{}');
    expect(payload).toMatchObject({
      type: 'linuxdo-browser-fetch',
      id: 9,
      challenge: false,
      failureReason: 'content-too-large',
      error: 'linux.do 页面内容过大，已停止读取'
    });
    expect(payload.body).toBeUndefined();
  });
});
