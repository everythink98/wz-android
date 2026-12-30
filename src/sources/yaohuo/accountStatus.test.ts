import { describe, expect, it, vi } from 'vitest';
import type { Fetcher } from '@/platform/network/request';

const { emptySecureStore } = await vi.hoisted(() => import('../../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);
vi.mock('react-native', () => ({ NativeModules: {} }));

import { readYaohuoAccountStatus } from './accountStatus';
import { readYaohuoJsonResponse, yaohuoLoginRequirementReason } from './sessionParser';
import { htmlResponse, withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { guestPages, signedInHome, signedInPages } from '../../../tests/helpers/yaohuoAccountPages';
import { pendingFetch } from '../../../tests/helpers/pendingFetch';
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

function accountStatus(fetcher: Fetcher, identityOnly?: boolean) {
  return readYaohuoAccountStatus({
    fetcher,
    readManagedCookieHeader,
    signal: new AbortController().signal,
    ...(identityOnly === undefined ? {} : { identityOnly })
  });
}

describe('Yaohuo account status', () => {
  it('stops after the signed-in homepage when it already names the current user', async () => {
    const fetcher = signedInPages('火友');

    const result = await accountStatus(fetcher);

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
    const fetcher = signedInPages(
      '空间',
      () =>
        new Response(
          '<div class="content"><img class="uinfo-avatar-img" src="/album/upload/7.jpg">昵称:火友 <a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub">贴子(1)</a><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(1)</a></div>'
        )
    );
    const result = await accountStatus(fetcher, identityOnly);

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
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') return signedInHome('45245', '空间');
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

    const result = await accountStatus(fetcher);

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
    const fetcher = signedInPages('空间', () => new Response('temporarily unavailable', { status: 503 }));

    const result = await accountStatus(fetcher);

    expect(result).toMatchObject({
      failed: true,
      session: {
        status: 'logged-in',
        currentUser: { id: '7', username: '7' }
      }
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('projects a canonical login form as an anonymous account', async () => {
    const fetcher = guestPages(
      '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>'
    );

    const result = await accountStatus(fetcher);

    expect(result.failed).toBeUndefined();
    expect(result.session.status).toBe('anonymous');
    expect(result.session.currentUser).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['unknown document', '<main>maintenance</main>'],
    ['verification document', '<title>访问验证</title><script>CAPTCHA_CONFIG={}</script>']
  ])('keeps a %s unknown instead of clearing identity', async (_label, loginHtml) => {
    const fetcher = guestPages(loginHtml);
    await expect(accountStatus(fetcher)).rejects.toThrow(/暂时无法确认|访问验证/);
  });

  it.each(['before dispatch', 'in flight'])('propagates caller cancellation %s', async (phase) => {
    const controller = new AbortController();
    const fetcher = pendingFetch();
    const request = readYaohuoAccountStatus({ fetcher, readManagedCookieHeader, signal: controller.signal });
    if (phase === 'in flight') await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(request).rejects.toThrow('请求已取消');
    expect(fetcher).toHaveBeenCalledTimes(phase === 'in flight' ? 1 : 0);
  });

  it.each(['homepage', 'login page'])('starts a separate 15 second watchdog on the %s', async (page) => {
    vi.useFakeTimers();
    try {
      const fetcher = pendingFetch(false);
      if (page === 'login page') {
        fetcher.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              setTimeout(() => resolve(htmlResponse('<main>公开主题</main>')), 1_000);
            })
        );
      }
      const settled = vi.fn();
      const request = accountStatus(fetcher);
      void request.then(settled, settled);

      if (page === 'login page') {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fetcher).toHaveBeenNthCalledWith(
          2,
          'https://www.yaohuo.me/waplogin.aspx?siteid=1000',
          expect.anything()
        );
      }
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledTimes(1);
      await expect(request).rejects.toThrow('请求超时，请稍后重试');
      expect(fetcher).toHaveBeenCalledTimes(page === 'login page' ? 2 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
