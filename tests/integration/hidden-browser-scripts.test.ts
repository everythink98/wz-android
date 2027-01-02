// @vitest-environment jsdom
import type {} from 'vitest/jsdom';
import { encodeNodeSeekPayload } from '../helpers/nodeSeekPayload';
import { NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS, NODESEEK_BROWSER_FETCH_TIMEOUT_MS } from '@/sources/browserFetchTiming';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { isRecord } from '@/domain/shared/record';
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
import { NODESEEK_LOGIN_PROBE_SCRIPT } from '../../src/sources/loginWebViewScripts';
import { normalizeCategories, parseNodeSeekList } from '@/sources/nodeseek/feedParser';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import {
  createBrowserFetchQueue,
  forumBrowserResponse,
  type BrowserFetchQueueRequest
} from '@/features/account/browserFetchQueue';
import type { BrowserFetchOwner } from '@/platform/network/browserFetchIntent';
import { nodeSeekSearchRejectionHtml } from '../fixtures/nodeSeekSearchEvidence';
import { expectExcludes, expectIncludes, expectNoCalls } from '../unit/checks';

type BrowserMessages = { mock: { calls: readonly (readonly string[])[] } };

function singleBrowserMessage(postMessage: BrowserMessages) {
  expect(postMessage).toHaveBeenCalledTimes(1);
  return JSON.parse(postMessage.mock.calls[0][0]);
}

function expectBrowserResponse(
  postMessage: BrowserMessages,
  site: 'nodeseek' | 'linuxdo',
  fields: Record<string, unknown>
) {
  const payload = singleBrowserMessage(postMessage);
  expect(payload).toMatchObject({ type: `${site}-browser-fetch`, id: site === 'nodeseek' ? 7 : 9, ...fields });
  return payload;
}

function setNodeSeekConfig(value: object) {
  Object.defineProperty(window, '__config__', { configurable: true, value });
}

function nodeSeekResponse({ html, challenge, url }: { html: string; challenge: boolean; url: string }) {
  return forumBrowserResponse(html, challenge, undefined, url);
}

async function expectExpiredNodeSeekSession(payload: Parameters<typeof nodeSeekResponse>[0]) {
  const fetcher = vi.fn(async () => nodeSeekResponse(payload));
  await expect(
    getCurrentUserIdentity({ source: 'nodeseek', fetcher, nodeSeekAuthenticated: true })
  ).rejects.toMatchObject({ reason: 'expired' });
  expect(fetcher).toHaveBeenCalledTimes(1);
}

function nodeSeekBridgePostData(html: string) {
  const data = parseNodeSeekPageDocument(html).embedded?.postData;
  assert(isRecord(data));
  return data;
}

function prepareBrowserPage(
  url: URL,
  title: string,
  html: string,
  innerText?: string,
  receive?: (raw: string) => void
) {
  jsdom.reconfigure({ url: url.href });
  document.title = title;
  document.body.innerHTML = html;
  Object.defineProperty(document.body, 'innerText', {
    configurable: true,
    value: innerText ?? document.body.textContent ?? ''
  });
  const postMessage = vi.fn((raw: string) => receive?.(raw));
  Object.defineProperty(window, 'ReactNativeWebView', { configurable: true, value: { postMessage } });
  return postMessage;
}

function runNodeSeekBrowserFetchScript(
  url: string,
  html: string,
  owner?: BrowserFetchOwner,
  title = '',
  bridge?: { id: number; receive: (raw: string) => void }
) {
  const postMessage = prepareBrowserPage(
    new URL(url, 'https://www.nodeseek.com/'),
    title,
    html,
    undefined,
    bridge?.receive
  );
  const stop = vi.spyOn(window, 'stop').mockImplementation(() => undefined);
  const script = nodeSeekBrowserDocument(bridge?.id ?? 7, owner);
  window.eval(script);
  return { postMessage, stop, evaluateAgain: () => window.eval(script) };
}

function runLinuxDoBrowserFetchScript(url: string, html: string, innerText?: string, title = '', owner?: 'feed') {
  const postMessage = prepareBrowserPage(new URL(url, 'https://linux.do/'), title, html, innerText);
  const script = linuxDoBrowserDocument(9, owner);
  window.eval(script);
  return { postMessage, evaluateAgain: () => window.eval(script) };
}

function runLinuxDoBrowserFetchJson(url: string, body: string) {
  return runLinuxDoBrowserFetchScript(url, '<pre></pre>', body);
}

describe('hidden browser fetch scripts', () => {
  it('delivers an expected Connect HTML document immediately even with passive detection enabled', () => {
    vi.useFakeTimers();
    const body = '<main>Connect 账号信息</main><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
    const { postMessage } = runLinuxDoBrowserFetchScript('https://connect.linux.do/', body, undefined, '请稍候');
    expect(singleBrowserMessage(postMessage)).toMatchObject({
      challenge: false,
      body: expect.stringContaining('Connect 账号信息')
    });
    expect(vi.getTimerCount()).toBe(0);
  });
  const nodeSeekAccountScripts = [
    {
      type: 'nodeseek-browser-fetch',
      script: nodeSeekBrowserDocument(7, 'account')
    },
    { type: 'nodeseek-login', script: NODESEEK_LOGIN_PROBE_SCRIPT }
  ] as const;
  it.each([200, 403])('sends the status of the same navigation that produced the account DOM (%i)', (status) => {
    const dom = new JSDOM(
      '<div role="navigation"><a href="/signIn.html">登录</a><a href="/register.html">注册</a></div>',
      { url: 'https://www.nodeseek.com/', runScripts: 'outside-only' }
    );
    const page = dom.window;
    const postMessage = vi.fn();
    Object.defineProperty(page, 'ReactNativeWebView', { value: { postMessage } });
    Object.defineProperty(page.performance, 'getEntriesByType', {
      value: (kind: string) => (kind === 'navigation' ? [{ responseStatus: status }] : [])
    });
    try {
      page.eval(nodeSeekBrowserDocument(7, 'account'));
      expectBrowserResponse(postMessage, 'nodeseek', { challenge: false, documentStatus: status });
    } finally {
      page.close();
    }
  });
  it.each(nodeSeekAccountScripts)(
    'parses the shipped $type script under the WebView 83 ECMAScript grammar',
    ({ script }) => {
      const errors = new Linter().verify(script, [{ languageOptions: { ecmaVersion: 2020, sourceType: 'script' } }]);
      expect(errors).toEqual([]);
    }
  );

  it.each(nodeSeekAccountScripts)(
    'reports visible guest navigation from $type with WebView 83 selectors',
    async ({ type, script }) => {
      const dom = new JSDOM(
        '<div role="navigation"><a href="/signIn.html">登录</a><a href="/register.html">注册</a></div>',
        { url: 'https://www.nodeseek.com/', runScripts: 'outside-only' }
      );
      const page = dom.window;
      const supported = (selector: string) => {
        if (selector.includes(':is(')) throw new page.DOMException('Unsupported selector in WebView 83', 'SyntaxError');
        return selector;
      };
      const querySelector = page.document.querySelector.bind(page.document);
      const querySelectorAll = page.document.querySelectorAll.bind(page.document);
      vi.spyOn(page.document, 'querySelector').mockImplementation((selector) => querySelector(supported(selector)));
      vi.spyOn(page.document, 'querySelectorAll').mockImplementation((selector) =>
        querySelectorAll(supported(selector))
      );
      const postMessage = vi.fn();
      Object.defineProperty(page, 'ReactNativeWebView', { value: { postMessage } });
      try {
        page.eval(script);
        const payload = singleBrowserMessage(postMessage);
        if (type === 'nodeseek-login') {
          expect(payload).toMatchObject({ type, status: 'logged-out', hasChallengeMarker: false });
        } else {
          expect(payload).toMatchObject({ type, challenge: false, id: 7 });
          await expectExpiredNodeSeekSession(payload);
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
    const browser =
      site === 'nodeseek'
        ? runNodeSeekBrowserFetchScript('/', '<main>Loading</main>', 'account-overview')
        : runLinuxDoBrowserFetchScript('/latest.json', '<main>Loading</main>');
    vi.advanceTimersByTime(4_000);
    browser.evaluateAgain();
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(deadline - 4_001);
    expect(browser.postMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expectBrowserResponse(browser.postMessage, site, {
      challenge: false,
      ...(site === 'nodeseek'
        ? { error: expect.stringContaining('账号资料没有加载完成') }
        : { body: expect.stringContaining('<main>Loading</main>') })
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(deadline);
    expect(browser.postMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['nodeseek', 'linuxdo'] as const)('ignores challenge examples in ordinary scripts on %s', (site) => {
    vi.useFakeTimers();
    const markup =
      '<article class="post-content">Ordinary text</article><script>const example="cf_chl_opt"; /* window._cf_chl_opt = {} */</script>';
    const { postMessage } =
      site === 'nodeseek'
        ? runNodeSeekBrowserFetchScript('/post-1-1', markup)
        : runLinuxDoBrowserFetchScript('/search', markup);
    vi.advanceTimersByTime(15000);
    const payload = expectBrowserResponse(postMessage, site, { challenge: false });
    expect(site === 'nodeseek' ? payload.html : payload.body).toContain('Ordinary text');
  });

  it.each(['nodeseek', 'linuxdo'] as const)(
    'withholds the document when a runtime challenge is active on %s',
    (site) => {
      vi.useFakeTimers();
      Object.defineProperty(window, '_cf_chl_opt', { configurable: true, value: {} });
      const markup = '<article class="post-content">Ordinary text</article>';
      const { postMessage } =
        site === 'nodeseek'
          ? runNodeSeekBrowserFetchScript('/post-1-1', markup)
          : runLinuxDoBrowserFetchScript('/search', markup);
      vi.advanceTimersByTime(15000);
      const payload = expectBrowserResponse(postMessage, site, { challenge: true });
      expect(site === 'nodeseek' ? payload.html : payload.body).toBe('');
    }
  );

  afterEach(() => {
    if (vi.isFakeTimers()) {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    document.body.innerHTML = '';
    Reflect.deleteProperty(window, '__wzNodeSeekBrowserFetchDocument');
    Reflect.deleteProperty(window, '__wzLinuxDoBrowserFetchDocument');
    Reflect.deleteProperty(window, '__config__');
    Reflect.deleteProperty(window, '_cf_chl_opt');
    Reflect.deleteProperty(window, '__wzNodeSeekBrowserFetchRequestId');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for visible NodeSeek guest navigation before confirming a browser account probe', async () => {
    vi.useFakeTimers();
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

    await expectExpiredNodeSeekSession(expectBrowserResponse(postMessage, 'nodeseek', { challenge: false }));
  });

  async function expectIdentityFromSettings(postMessage: BrowserMessages) {
    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    const fetcher = vi.fn(async (url: string) =>
      new URL(url).pathname === '/'
        ? nodeSeekResponse(payload)
        : new Response('<a class="Username" href="/space/7">测试账号</a>')
    );
    await expect(
      getCurrentUserIdentity({ source: 'nodeseek', fetcher, nodeSeekAuthenticated: true })
    ).resolves.toMatchObject({ id: '7' });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/', '/setting']);
  }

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
          if (path === '/setting') setNodeSeekConfig({ user: { member_id: 7, member_name: 'fixture' } });
          runNodeSeekBrowserFetchScript(
            path,
            '<main><ul><li class="post-list-item">Public topic</li></ul></main>',
            'account',
            '',
            {
              id: request.id,
              receive(raw) {
                const data = JSON.parse(raw);
                accepted.push(queue.complete(data.id, (pending) => pending.resolve(nodeSeekResponse(data))));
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
    }
  });

  it('settles an explicit null NodeSeek runtime user without waiting for mobile guest controls', async () => {
    setNodeSeekConfig({ user: null });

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

    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    await expectExpiredNodeSeekSession(payload);
    expect(payload.html).not.toContain('Public topic');
    expect(payload.html.length).toBeLessThan(1000);

    evaluateAgain();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });
  it.each([false, undefined, {}])('keeps an unproven NodeSeek runtime user %o unknown', async (user) => {
    vi.useFakeTimers();
    setNodeSeekConfig({ user });

    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      `
          <ul class="post-list">
            <li class="post-list-item">Public topic</li>
          </ul>
        `,
      'account'
    );

    vi.advanceTimersByTime(14_999);
    expect(postMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expectIdentityFromSettings(postMessage);
  });

  it.each([
    { name: 'runtime-only zero balances', coin: 0, stardust: 0, staleEmbedded: false },
    { name: 'runtime identity over stale embedded data', coin: 17, stardust: 8, staleEmbedded: true }
  ])('returns a usable NodeSeek account overview with $name while preserving the homepage', async (scenario) => {
    setNodeSeekConfig({
      user: {
        member_id: 7,
        member_name: '当前用户',
        coin: scenario.coin,
        stardust: scenario.stardust,
        nPost: 5,
        nComment: 64
      }
    });
    const staleEmbedded = encodeNodeSeekPayload({
      user: { member_id: 8, member_name: '旧用户', coin: 999, stardust: 999 },
      allCategory: [{ key: 'tech', cn_text: '技术' }]
    });
    const later = encodeNodeSeekPayload({ allCategory: [{ key: 'other', cn_text: '其他' }] });
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      `${scenario.staleEmbedded ? `<script id="temp-script" type="application/json">${staleEmbedded}</script><script type="application/json">${later}</script>` : ''}
       <ul class="post-list"><li class="post-list-item">
         <div class="post-title"><a href="/post-832584-1">保留首页主题</a></div>
       </li></ul>`,
      'account-overview'
    );

    const payload = singleBrowserMessage(postMessage);
    const fetcher = async () => nodeSeekResponse(payload);
    await expect(getNodeSeekPageAccountOverview({ userId: '7', fetcher })).resolves.toMatchObject({
      userId: '7',
      coin: scenario.coin,
      stardust: scenario.stardust,
      profile: { id: '7', username: '当前用户', topicCount: 5, replyCount: 64 }
    });
    await expect(getNodeSeekPageAccountOverview({ userId: '8', fetcher })).rejects.toThrow('身份不匹配');

    const page = parseNodeSeekPageDocument(payload.html);
    expect(parseNodeSeekList(page, 'feed').items).toEqual([
      expect.objectContaining({ id: '832584', title: '保留首页主题' })
    ]);
    if (scenario.staleEmbedded) {
      expect(normalizeCategories(page.embedded ?? {})).toEqual([{ source: 'nodeseek', id: 'tech', name: '技术' }]);
    }
  });

  it('waits for delayed NodeSeek runtime user while ordinary browser detection runs', async () => {
    vi.useFakeTimers();
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/',
      '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><ul class="post-list"><li class="post-list-item"><div class="post-title"><a href="/post-42-1">Already rendered homepage</a></div></li></ul>',
      'account-overview'
    );
    const prematureMessages = postMessage.mock.calls.length;
    const prematureStops = stop.mock.calls.length;
    setTimeout(() => {
      setNodeSeekConfig({ user: { member_id: 7, member_name: '当前用户', coin: 4, stardust: 2 } });
    }, 500);
    await vi.advanceTimersByTimeAsync(1000);

    const payload = singleBrowserMessage(postMessage);
    await expect(
      getNodeSeekPageAccountOverview({
        userId: '7',
        fetcher: async () => nodeSeekResponse(payload)
      })
    ).resolves.toMatchObject({ userId: '7', coin: 4, stardust: 2 });
    expect(prematureMessages).toBe(0);
    expect(prematureStops).toBe(0);
  });

  it.each([null, undefined])('rejects a stale NodeSeek overview when the runtime user is %s', async (user) => {
    vi.useFakeTimers();
    setNodeSeekConfig({ user });
    const embedded = encodeNodeSeekPayload({
      user: { member_id: 7, member_name: '旧用户', coin: 999, stardust: 999 }
    });
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/',
      `<script id="temp-script">${embedded}</script><li class="post-list-item">Already rendered homepage</li>`,
      'account-overview'
    );
    await vi.advanceTimersByTimeAsync(15000);

    const payload = singleBrowserMessage(postMessage);
    await expect(
      getNodeSeekPageAccountOverview({
        userId: '7',
        fetcher: async () => {
          if (payload.error) throw new Error(payload.error);
          return nodeSeekResponse(payload);
        }
      })
    ).rejects.toThrow(user === null ? '身份不匹配' : '账号资料没有加载完成');
    if (user === undefined) expect(payload.error).toContain('账号资料没有加载完成');
    expect(vi.getTimerCount()).toBe(0);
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
    setNodeSeekConfig({ user: null });
    const { evaluateAgain, postMessage } = runNodeSeekBrowserFetchScript('/', html, owner, title);
    const payload = singleBrowserMessage(postMessage);
    expect(payload).toMatchObject({ challenge: true, html: '' });
    await expect(
      getCurrentUserIdentity({
        source: 'nodeseek',
        nodeSeekAuthenticated: true,
        fetcher: async () => nodeSeekResponse(payload)
      })
    ).rejects.toMatchObject({ source: 'nodeseek', reason: 'cloudflare' });
    evaluateAgain();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('delivers a NodeSeek search rejection to the reader as soon as the page message is present', async () => {
    vi.useFakeTimers();
    const message = '无合理搜索词字段😭';
    const body = nodeSeekSearchRejectionHtml(message);
    const { postMessage } = runNodeSeekBrowserFetchScript('/search?q=3+%E6%8A%98', body, 'search', 'NodeSeek');

    const payload = singleBrowserMessage(postMessage);
    expect(payload).toMatchObject({ challenge: false, html: expect.stringContaining(message) });
    // Android can deliver the page before the HTTP error event reaches the bridge.
    await expect(
      searchNodeSeek('3 折', {
        fetcher: async () => nodeSeekResponse(payload),
        authenticated: true
      })
    ).rejects.toMatchObject({ message });
  });

  const bareSearchForm = `<form action="/search"><input name="q" value="ai" /></form>`;
  const searchConfig = '<script id="temp-script" type="application/json">eyJhbGxDYXRlZ29yeSI6W119</script>';
  it.each([
    ['does not treat NodeSeek search page config as post detail data', searchConfig, false],
    ['fails bare NodeSeek search pages at the read deadline instead of returning them as empty results', '', true]
  ] as const)('%s', (_, config, timeout) => {
    vi.useFakeTimers();
    const { postMessage } = runNodeSeekBrowserFetchScript(
      '/search?q=ai',
      `
        <main>
          ${config ? config + '\n          ' : ''}${bareSearchForm}
        </main>
      `
    );
    expect(postMessage).not.toHaveBeenCalled();
    if (timeout) {
      vi.advanceTimersByTime(15000);
      const payload = expectBrowserResponse(postMessage, 'nodeseek', {
        error: 'NodeSeek 搜索页结果没有加载完成，请重试'
      });
      expect(payload.html).toBeUndefined();
    }
  });

  it('waits for the NodeSeek security check to yield readable content without stopping the page', () => {
    vi.useFakeTimers();
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-42-1',
      '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><p>Checking your connection</p>',
      undefined,
      'NodeSeek | security check'
    );
    vi.advanceTimersByTime(4000);
    expectNoCalls({ postMessage, stop });

    document.title = 'Recovered topic';
    document.body.innerHTML = '<article class="post-content"><p>Recovered body</p></article>';
    vi.advanceTimersByTime(500);

    const payload = singleBrowserMessage(postMessage);
    expect(payload).toMatchObject({ challenge: false });
    expect(payload.html).toContain('Recovered body');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  const interactiveChallenge = `
      <main>
        <h1>Just a moment...</h1>
        <div class="cf-turnstile"></div>
      </main>
    `;

  it('rejects a NodeSeek detection page that never yields readable content', () => {
    vi.useFakeTimers();
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-42-1',
      '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><p>Checking your connection</p>',
      'topic'
    );
    vi.advanceTimersByTime(14500);
    expectNoCalls({ postMessage, stop });
    vi.advanceTimersByTime(500);
    const payload = singleBrowserMessage(postMessage);
    expect(forumBrowserResponse(payload.html, payload.challenge).status).toBe(403);
    expect(payload).toMatchObject({ challenge: true, html: '' });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'account'] as const)('returns raw NodeSeek JSON bodies immediately for owner %s', (owner) => {
    vi.useFakeTimers();
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/session/csrf',
      `
      <pre>{"csrf":"dynamic-token"}</pre>
    `,
      owner
    );

    expectBrowserResponse(postMessage, 'nodeseek', { challenge: false, html: '{"csrf":"dynamic-token"}' });
    expect(stop).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [10000, '文'],
    [12000, '文'],
    [20000, '文'],
    [900000, 'x']
  ] as const)('keeps the NodeSeek JSON bridge atomic for a %i-character message', (size, character) => {
    // Synthetic payload exercises the bridge boundary, not a claimed upstream response field.
    const body = JSON.stringify({ message: character.repeat(size) });
    const { postMessage, evaluateAgain } = runNodeSeekBrowserFetchScript('/api/account/status', `<pre>${body}</pre>`);
    evaluateAgain();
    const payload = singleBrowserMessage(postMessage);
    if (size === 900000) {
      expect(payload.error).toBe('NodeSeek 页面内容过大，已停止读取');
      expect(payload.html).toBeUndefined();
      return;
    }
    expect(payload.error).toBeUndefined();
    expect(payload.challenge).toBe(false);
    expect(JSON.parse(payload.html)).toEqual(JSON.parse(body));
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

    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    expect(payload.html).toContain('本帖已经被用户设为私有');
    expect(stop).toHaveBeenCalled();
  });

  it.each([
    ['/post-777283-1', false],
    ['/post-777284-1', true]
  ] as const)('bounds a huge NodeSeek page at %s (embedded post = %s)', (url, embedded) => {
    const article = `<article class="post-content">${'x'.repeat(950000)}</article>`;
    const script = '<script id="temp-script" type="application/json">eyJwb3N0RGF0YSI6eyJwb3N0SWQiOjc3NzI4NH19</script>';
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      url,
      `
      <main>
        ${embedded ? script + '\n        ' : ''}${article}
      </main>
    `
    );
    if (!embedded) {
      const payload = expectBrowserResponse(postMessage, 'nodeseek', { error: 'NodeSeek 页面内容过大，已停止读取' });
      expect(payload.html).toBeUndefined();
      return;
    }
    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    expect(parseNodeSeekPageDocument(payload.html).embedded).toMatchObject({ postData: { postId: 777284 } });
    expect(payload.html.length).toBeLessThan(1000);
    expect(stop).toHaveBeenCalled();
  });

  it('returns NodeSeek window config post data when the rendered page has no temp script', () => {
    const encode = vi.spyOn(window, 'btoa');
    setNodeSeekConfig({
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

    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    expect(encode.mock.calls.length).toBeLessThanOrEqual(1);
    expect(nodeSeekBridgePostData(payload.html).comments).toMatchObject([
      {
        commentId: 10990421,
        floorIndex: 9,
        markdown: '原始 **Markdown**',
        content: '&lt;literal&gt; &amp;lt; <p>渲染后的 Markdown</p>',
        signature: '&lt;signature&gt;<a href="/space/54874">个人签名</a>',
        poster: { uid: 54874, isMe: true }
      },
      {
        commentId: 10990422,
        content: '<p><a href="/member?t=KWEOO">@KWEOO</a> <a href="/post-777286-1#6">#6</a> 最新版没找到</p>'
      }
    ]);
    expect(stop).toHaveBeenCalled();
  });

  const originalBodies = ['original main', 'original Alice', 'original Bob'] as const;
  const mainRow = [100, '0', 'main'] as const;
  const aliceRow = [101, '1', 'Alice'] as const;
  const bobRow = [102, '2', 'Bob'] as const;
  const conflictingRow = [101, '1', 'wrong'] as const;
  it.each([
    { name: 'missing reply', rows: [mainRow, bobRow], expected: ['main', 'original Alice', 'Bob'] },
    { name: 'reordered replies', rows: [bobRow, mainRow, aliceRow], expected: ['main', 'Alice', 'Bob'] },
    { name: 'duplicate comment ID', rows: [conflictingRow, aliceRow] },
    { name: 'duplicate floor', rows: [aliceRow, [null, '1', 'wrong']] },
    { name: 'conflicting ID and floor', rows: [[101, '2', 'wrong']] },
    {
      name: 'ID and floor in different rows',
      rows: [
        [101, 'comment-101', 'wrong'],
        [null, '1', 'also wrong']
      ]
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
      rows: [conflictingRow, [101, '40', 'other']]
    },
    {
      name: 'ambiguous rendered floor when the payload has only an ID',
      omit: 'floor',
      rows: [conflictingRow, [140, '1', 'other']]
    },
    { name: 'duplicate embedded ID', duplicate: 'id', rows: [conflictingRow] },
    { name: 'duplicate embedded floor', duplicate: 'floor', rows: [conflictingRow] }
  ])('keeps NodeSeek author and body identity with $name', ({ rows, expected = originalBodies, duplicate, omit }) => {
    const comments = ['main', 'Alice', 'Bob'].map((name, floorIndex) => ({
      commentId: omit === 'id' && floorIndex === 1 ? null : 100 + floorIndex,
      floorIndex: omit === 'floor' && floorIndex === 1 ? null : floorIndex,
      content: `<p>original ${name}</p>`,
      poster: { uid: 10 + floorIndex, name }
    }));
    if (duplicate === 'id') comments[2].commentId = 101;
    if (duplicate === 'floor') comments[2].floorIndex = 1;
    const original = structuredClone(comments);
    setNodeSeekConfig({ postData: { postId: 123, comments } });
    const html = rows
      .map(
        ([commentId, id, body]) =>
          `<div class="content-item" id="${id}"${commentId === null ? '' : ` data-comment-id="${commentId}"`}><article class="post-content"><p>${body}</p></article></div>`
      )
      .join('');
    const { postMessage } = runNodeSeekBrowserFetchScript('/post-123-1', html);
    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    const data = nodeSeekBridgePostData(payload.html);
    expect(comments).toEqual(original);
    expect(data.comments).toEqual(
      original.map((comment, index) => ({ ...comment, content: `<p>${expected[index]}</p>` }))
    );
    const detail = normalizePostData(data, '123', 'https://www.nodeseek.com/post-123-1');
    expect(detail.contentHtml).toBe(`<p>${expected[0]}</p>`);
    expect(detail.replies.map(({ author, commentId, contentHtml }) => ({ author, commentId, contentHtml }))).toEqual([
      { author: 'Alice', commentId: omit === 'id' ? undefined : 101, contentHtml: `<p>${expected[1]}</p>` },
      { author: 'Bob', commentId: duplicate === 'id' ? 101 : 102, contentHtml: `<p>${expected[2]}</p>` }
    ]);
  });

  it.each(['empty label', 'visible mask'])('waits for a rendered NodeSeek poll with a pending %s', (pending) => {
    vi.useFakeTimers();
    const { postMessage, stop } = runNodeSeekBrowserFetchScript(
      '/post-42-1',
      `<article class="post-content">投票</article><div class="embed-vote">
        ${pending === 'visible mask' ? '<div class="form-mask"></div>' : ''}
        <input name="vote-item" id="vote-1" value="a">
        <label for="vote-1">${pending === 'empty label' ? '' : '选项甲'}</label>
      </div>`,
      'topic'
    );
    vi.advanceTimersByTime(500);
    expectNoCalls({ postMessage, stop });
    if (pending === 'empty label') document.querySelector('label')!.textContent = '选项甲';
    else document.querySelector('.form-mask')!.remove();
    vi.advanceTimersByTime(500);
    expectBrowserResponse(postMessage, 'nodeseek', { challenge: false, html: expect.stringContaining('选项甲') });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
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
    setNodeSeekConfig({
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
    expect(stop).toHaveBeenCalledOnce();
    const payload = expectBrowserResponse(postMessage, 'nodeseek', { challenge: false });
    const topic =
      transport === 'bridge'
        ? normalizePostData(nodeSeekBridgePostData(payload.html), '777286', 'https://www.nodeseek.com/post-777286-1')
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
      expectIncludes(prepared.contentHtml, 'https://example.com/report.png', '/member?t=alice', '/post-777286-1#6');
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

  it('does not send linux.do challenge page HTML through the bridge', () => {
    const { postMessage } = runLinuxDoBrowserFetchScript('/latest.json', interactiveChallenge);

    const payload = expectBrowserResponse(postMessage, 'linuxdo', { challenge: true });
    expect(payload.body).toBe('');
  });

  function feedPreload(path: string, currentUser: string, owner?: 'feed') {
    const { postMessage } = runLinuxDoBrowserFetchScript(
      path,
      '<meta name="shared_session_key" content="test-only"><script id="data-preloaded" type="application/json">' +
        JSON.stringify({ siteSettings: { test: true }, currentUser }) +
        '</script>',
      undefined,
      '',
      owner
    );
    return String(singleBrowserMessage(postMessage).body);
  }

  it('forwards only numeric category mutes with a signed feed subscription', () => {
    const invalid = ['21', 4.5, null, Number.MAX_SAFE_INTEGER + 1];
    const user = {
      username: 'private-user',
      muted_category_ids: [...invalid, 12],
      indirectly_muted_category_ids: [13, ...invalid]
    };
    const body = feedPreload('/latest', JSON.stringify(user), 'feed');
    const doc = new DOMParser().parseFromString(body, 'text/html');
    const result = JSON.parse(doc.querySelector('#data-preloaded')!.textContent!);
    expect(result.currentUser).toEqual({ muted_category_ids: [12], indirectly_muted_category_ids: [13] });
    expect(body).not.toContain('private-user');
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
      expectExcludes(message, 'private-user', 'private-token', 'private site content');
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

  it('preserves a linux.do JSON endpoint body even when its DOM includes preloaded rules', () => {
    const body = '{"custom_emoji":[]}';
    const { postMessage } = runLinuxDoBrowserFetchScript(
      '/emojis.json',
      '<script id="data-preloaded" type="application/json">{"siteSettings":{"authorized_extensions":"png"}}</script>',
      body
    );
    expect(singleBrowserMessage(postMessage)).toMatchObject({ body, challenge: false });
  });

  it('does not turn marker text on an ordinary linux.do HTML page into a challenge', () => {
    vi.useFakeTimers();
    const { postMessage } = runLinuxDoBrowserFetchScript(
      '/search?q=cf-turnstile',
      `
        <main><article>普通页面文字提到 cf-turnstile 和 challenge-platform。</article></main>
      `
    );

    vi.advanceTimersByTime(8000);

    const payload = expectBrowserResponse(postMessage, 'linuxdo', { challenge: false });
    expect(payload.body).toContain('普通页面文字');
  });

  it('reports an oversized linux.do bridge payload without classifying it as Cloudflare', () => {
    const body = JSON.stringify({ items: ['x'.repeat(950000)] });
    const { postMessage } = runLinuxDoBrowserFetchJson('/latest.json', body);

    const payload = expectBrowserResponse(postMessage, 'linuxdo', {
      challenge: false,
      failureReason: 'content-too-large',
      error: 'linux.do 页面内容过大，已停止读取'
    });
    expect(payload.body).toBeUndefined();
  });
});
