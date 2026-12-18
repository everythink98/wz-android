import { describe, expect, it, vi } from 'vitest';

const { emptySecureStore } = await vi.hoisted(() => import('../../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);
vi.mock('react-native', () => ({ NativeModules: {} }));

import { readYaohuoAccountStatus } from './accountStatus';
import { readYaohuoJsonResponse, yaohuoLoginRequirementReason } from './sessionParser';
import { htmlResponse, withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../../tests/helpers/yaohuoLogin';

it.each([200, 401])(
  'distinguishes embedded Turnstile from a full challenge on a Yaohuo login page (%i)',
  async (status) => {
    const url = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
    const read = (extra: string) =>
      readYaohuoJsonResponse(
        withResponseUrl(htmlResponse(yaohuoLoginWithTurnstile + extra, { status }), url),
        url,
        'invalid'
      );
    await expect(read('')).rejects.toMatchObject({ reason: 'expired' });
    await expect(read('<form id="challenge-form"></form>')).rejects.toMatchObject({ reason: 'cloudflare' });
    await expect(read('<form id = "challenge-form"></form>')).rejects.toMatchObject({ reason: 'cloudflare' });
    await expect(read('<form id=challenge-form></form>')).rejects.toMatchObject({ reason: 'cloudflare' });
    await expect(read('<!-- <form id="challenge-form"></form> -->')).rejects.toMatchObject({ reason: 'expired' });
  }
);

it('matches the actual Yaohuo login form with canonical or reordered return parameters', () => {
  const form =
    '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>';
  expect(yaohuoLoginRequirementReason(form, 'https://www.yaohuo.me/WapLogin.aspx?back=%2Fbbs%2F&SiteID=1000')).toBe(
    'expired'
  );
  for (const suffix of ['/bbs/?siteid=1000', '/waplogin.aspx?siteid=42', '/waplogin.aspx?siteid=1000&siteid=42']) {
    expect(yaohuoLoginRequirementReason(form, 'https://www.yaohuo.me' + suffix)).toBeUndefined();
  }
});

const readManagedCookieHeader = vi.fn(async () => ({
  status: 'ok' as const,
  header: 'sidyaohuo=safe'
}));

describe('Yaohuo account status', () => {
  it('stops after the signed-in homepage when it already names the current user', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">火友</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readYaohuoAccountStatus({
      fetcher,
      readManagedCookieHeader,
      signal: new AbortController().signal
    });

    expect(result).toMatchObject({
      failed: false,
      session: {
        status: 'logged-in',
        currentUser: { source: 'yaohuo', id: '7', username: '火友' }
      }
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('only reads a missing nickname when required (identityOnly: %s)', async (identityOnly) => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
        );
      }
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000') {
        return new Response(
          '<div class="content"><img class="uinfo-avatar-img" src="/album/upload/7.jpg">昵称:火友 <a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub">贴子(1)</a><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(1)</a></div>'
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readYaohuoAccountStatus({
      fetcher,
      readManagedCookieHeader,
      signal: new AbortController().signal,
      identityOnly
    });

    expect(result).toMatchObject({
      failed: false,
      session: {
        status: 'logged-in',
        currentUser: identityOnly
          ? { id: '7', username: '7' }
          : {
              id: '7',
              username: '火友',
              displayName: '火友',
              avatar: 'https://www.yaohuo.me/album/upload/7.jpg'
            }
      }
    });
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual(
      identityOnly
        ? ['https://www.yaohuo.me/wapindex.aspx?sid=-2']
        : [
            'https://www.yaohuo.me/wapindex.aspx?sid=-2',
            'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000'
          ]
    );
  });

  it('uses only the first topic page as the final nickname fallback', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=45245">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
        );
      }
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=45245&siteid=1000') {
        return new Response(
          '<div class="content">用户:45245 <a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=45245&type=pub">贴子(31)</a><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=45245">回复(1)</a></div>'
        );
      }
      if (input === 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=45245&type=pub') {
        return new Response(
          '<div class="listdata"><a href="/bbs-1.html?classid=177">主题</a>/流金岁月/阅1/2026-05-20 10:00</div><a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=45245&type=pub&page=2">下一页</a>'
        );
      }
      if (input.includes('book_re_my.aspx') || input.includes('page=2')) {
        return new Response('<div>不应读取</div>');
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readYaohuoAccountStatus({
      fetcher,
      readManagedCookieHeader,
      signal: new AbortController().signal
    });

    expect(result).toMatchObject({
      failed: false,
      session: { currentUser: { id: '45245', username: '流金岁月', displayName: '流金岁月' } }
    });
    const requests = fetcher.mock.calls.map(([input]) => input);
    expect(requests).toHaveLength(3);
    expect(requests.join('\n')).not.toContain('book_re_my.aspx');
    expect(requests.join('\n')).not.toContain('page=2');
  });

  it('preserves the proven identity as partial when nickname enrichment fails', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
        );
      }
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000') {
        return new Response('temporarily unavailable', { status: 503 });
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readYaohuoAccountStatus({
      fetcher,
      readManagedCookieHeader,
      signal: new AbortController().signal
    });

    expect(result).toMatchObject({
      failed: true,
      session: {
        status: 'logged-in',
        currentUser: { id: '7', username: '7' }
      }
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('projects only a canonical login form as an expired session', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response('<div class="listdata"><a href="/bbs-123.html">公开主题</a></div>');
      }
      if (input === 'https://www.yaohuo.me/waplogin.aspx?siteid=1000') {
        return new Response(
          '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>'
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readYaohuoAccountStatus({
      fetcher,
      readManagedCookieHeader,
      signal: new AbortController().signal
    });

    expect(result.failed).toBeUndefined();
    expect(result.session.currentUser).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['unknown document', '<main>maintenance</main>'],
    ['verification document', '<title>访问验证</title><script>CAPTCHA_CONFIG={}</script>']
  ])('keeps a %s unknown instead of clearing identity', async (_label, loginHtml) => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response('<div class="listdata"><a href="/bbs-123.html">公开主题</a></div>');
      }
      if (input === 'https://www.yaohuo.me/waplogin.aspx?siteid=1000') return new Response(loginHtml);
      throw new Error(`unexpected ${input}`);
    });

    await expect(
      readYaohuoAccountStatus({
        fetcher,
        readManagedCookieHeader,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/暂时无法确认|访问验证/);
  });

  it('propagates caller cancellation', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          );
        })
    );
    const request = readYaohuoAccountStatus({ fetcher, readManagedCookieHeader, signal: controller.signal });

    controller.abort();

    await expect(request).rejects.toThrow('请求已取消');
  });

  it('leaves the existing 15 second watchdog on each HTTP request', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => new Promise<Response>(() => {}));

    try {
      const request = readYaohuoAccountStatus({
        fetcher,
        readManagedCookieHeader,
        signal: new AbortController().signal
      });
      const assertion = expect(request).rejects.toThrow('请求超时，请稍后重试');

      await vi.advanceTimersByTimeAsync(15_000);

      await assertion;
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
