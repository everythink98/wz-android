import { describe, expect, it, vi } from 'vitest';
import {
  fetchNodeSeekVoteInfo,
  isConfirmedNodeSeekAction,
  nodeSeekCreatedPollId,
  runNodeSeekAction
} from './actionClient';
import {
  buildNodeSeekAttendanceRequest,
  buildNodeSeekReplyRequest,
  buildNodeSeekStardustSendRequest
} from './actionRequest';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { RequestTimeoutError, type Fetcher } from '@/platform/network/request';
import { requireForumAuthorization } from '@/sources/forumAuthorization';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';
import { textFetcher } from '../../../tests/helpers/textFetcher';
import { jsonResponse } from '../../../tests/helpers/jsonResponse';

function checkIn(fetcher: Fetcher, timeoutMs?: number) {
  return runNodeSeekAction({ request: buildNodeSeekAttendanceRequest({ random: false }), fetcher, timeoutMs });
}

describe('runNodeSeekAction', () => {
  it('preserves the HTTP status when the vote info endpoint returns a plain error page', async () => {
    await expect(
      fetchNodeSeekVoteInfo({
        pollId: '12',
        userAgent: 'test-agent',
        fetcher: async () => new Response('unavailable', { status: 502 })
      })
    ).rejects.toMatchObject({ status: 502 });
  });

  it('reads the authoritative NodeSeek poll snapshot with vote headers', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      jsonResponse({
        vote: {
          id: 2443,
          uid: 54874,
          locked: false,
          voted: true,
          items: [
            { vote_item_id: 71, text: '选项 A', count: 2, voted: false },
            { vote_item_id: 72, text: '选项 B', count: 6, voted: true }
          ]
        }
      })
    );

    const poll = await fetchNodeSeekVoteInfo({
      pollId: '2443',
      fetcher,
      userAgent: 'current-webview-ua'
    });

    expect(poll).toMatchObject({
      id: '2443',
      ownerId: '54874',
      closed: false,
      voted: true,
      options: [
        { id: '71', count: 2, selected: false },
        { id: '72', count: 6, selected: true }
      ]
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://www.nodeseek.com/api/vote/info/2443',
      expect.objectContaining({
        headers: expect.objectContaining({
          accept: 'application/json, text/plain, */*',
          'user-agent': 'current-webview-ua',
          'x-dynamic-sign': 'a'.repeat(40)
        }),
        signal: expect.any(AbortSignal)
      })
    );
    const init = fetcher.mock.calls[0]![1];
    const headers = new Headers(init?.headers);
    for (const name of ['cookie', 'content-type', 'x-csrf-challenge']) expect(headers.has(name), name).toBe(false);
    expect(browserFetchIntentFromInit(init)).toEqual({
      owner: 'write',
      priority: 'write'
    });
  });

  it('does not derive poll management rights from a malformed uid', async () => {
    const poll = await fetchNodeSeekVoteInfo({
      pollId: '2443',
      fetcher: vi.fn(async () =>
        jsonResponse({
          vote: {
            id: 2443,
            uid: 'member-54874',
            items: [{ vote_item_id: 71, text: '选项 A' }]
          }
        })
      )
    });

    expect(poll).not.toHaveProperty('ownerId');
  });

  it.each([
    [false, undefined],
    [true, 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36']
  ] as const)(
    'uses native cookies and browser headers for bodyless check-in (random=%s)',
    async (random, userAgent) => {
      const fetcher = vi.fn<Fetcher>(async () => jsonResponse({ success: true }));

      await runNodeSeekAction({ request: buildNodeSeekAttendanceRequest({ random }), fetcher, userAgent });

      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        `https://www.nodeseek.com/api/attendance?random=${random}`,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            accept: 'application/json, text/plain, */*',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
            origin: 'https://www.nodeseek.com',
            referer: 'https://www.nodeseek.com/',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            'sec-fetch-site': 'same-origin',
            'x-requested-with': 'XMLHttpRequest'
          }),
          body: undefined,
          signal: expect.any(AbortSignal)
        })
      );
      const init = fetcher.mock.calls[0]![1];
      const headers = new Headers(init?.headers);
      if (userAgent) expect(headers.get('user-agent')).toBe(userAgent);
      for (const name of [
        'cookie',
        'content-type',
        'x-csrf-challenge',
        'sec-ch-ua',
        'sec-ch-ua-mobile',
        'sec-ch-ua-platform'
      ]) {
        expect(headers.has(name), name).toBe(false);
      }
      expect(browserFetchIntentFromInit(init)).toEqual({ owner: 'write', priority: 'write' });
    }
  );

  it('sends content write requests with the request csrf-token header and no preflight', async () => {
    const fetcher = vi.fn<Fetcher>(async () => jsonResponse({ success: true }));

    const content = '    谢谢分享  \n';
    await runNodeSeekAction({
      request: buildNodeSeekReplyRequest({ postId: 801061, content, csrfToken: 'fixed-csrf-token' }),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://www.nodeseek.com/api/content/new-comment',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          referer: 'https://www.nodeseek.com/post-801061-1',
          'content-type': 'application/json',
          'csrf-token': 'fixed-csrf-token',
          'x-csrf-challenge': 'simple-token'
        })
      })
    );
    const init = fetcher.mock.calls[0]![1];
    expect(JSON.parse(String(init?.body))).toEqual({ content, mode: 'new-comment', postId: 801061 });
    expect(new Headers(init?.headers).has('X-CSRF-Token')).toBe(false);
  });

  it('surfaces the high risk action message without retrying repeatedly', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ message: 'high risk action' }, { status: 403 }));

    await expect(checkIn(fetcher)).rejects.toThrow('high risk action');

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves a Stardust server message and otherwise uses the send fallback', async () => {
    const request = buildNodeSeekStardustSendRequest({
      receive: { receiverMemberId: '42', amount: 2, refId: 100, description: 'Pay', oneTime: true }
    });
    await expect(
      runNodeSeekAction({ request, fetcher: vi.fn(async () => jsonResponse({ message: '余额不足' }, { status: 400 })) })
    ).rejects.toThrow('余额不足');
    await expect(
      runNodeSeekAction({ request, fetcher: vi.fn(async () => jsonResponse({}, { status: 400 })) })
    ).rejects.toThrow('转账失败');
  });

  it('marks rejected login cookies and times out stuck write requests', async () => {
    const rejectedFetcher = vi.fn(async () => jsonResponse({}, { status: 401 }));
    await expect(checkIn(rejectedFetcher)).rejects.toMatchObject({
      source: 'nodeseek',
      loginRequired: true
    });

    const stuckFetcher = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        })
    );
    await expect(checkIn(stuckFetcher, 1)).rejects.toThrow('请求超时，请稍后重试');
  });

  it.each(['vote', 'write', 'unauthorized write'])(
    'keeps the deadline active while reading the %s response body',
    async (kind) => {
      vi.useFakeTimers();
      try {
        const unauthorized = kind === 'unauthorized write';
        const body = deferredTextResponse({ status: unauthorized ? 401 : 200 });
        const fetcher = vi.fn<Fetcher>(async (_input, init) =>
          unauthorized ? requireForumAuthorization('nodeseek', body.response, init?.method, 'http-401') : body.response
        );
        const operation =
          kind === 'vote'
            ? fetchNodeSeekVoteInfo({ fetcher, pollId: '2443', userAgent: 'test', timeoutMs: 50 })
            : checkIn(fetcher, 50);
        const result = operation.catch((error: unknown) => error);
        await body.reading;
        await vi.advanceTimersByTimeAsync(50);
        body.release(
          JSON.stringify({
            success: true,
            vote: {
              id: 2443,
              uid: 7,
              items: [
                { vote_item_id: 71, text: 'A' },
                { vote_item_id: 72, text: 'B' }
              ]
            }
          })
        );
        expect(await result).toBeInstanceOf(RequestTimeoutError);
        expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('identifies a verification page after one write attempt', async () => {
    const fetcher = textFetcher('<title>NodeSeek | security check</title>', {
      status: 403,
      headers: { 'content-type': 'text/html' }
    });

    await expect(
      runNodeSeekAction({ request: { path: '/api/attendance?random=false', method: 'POST', headers: {} }, fetcher })
    ).rejects.toMatchObject({ source: 'nodeseek', reason: 'cloudflare', status: 403, serverRejected: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([200, 429, 502])('keeps an unlabelled HTML verification response at HTTP %i uncertain', async (status) => {
    const fetcher = vi.fn(
      async () =>
        new Response('<title>Just a moment</title><form id="challenge-form"></form>', {
          status,
          headers: { 'content-type': 'text/html' }
        })
    );
    await expect(checkIn(fetcher)).rejects.toMatchObject({
      source: 'nodeseek',
      reason: 'cloudflare',
      status,
      serverRejected: false
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not mark generic 403 refusals as expired login cookies', async () => {
    const rejectedFetcher = vi.fn(async () => jsonResponse({}, { status: 403 }));

    await expect(checkIn(rejectedFetcher)).rejects.not.toMatchObject({
      source: 'nodeseek',
      loginRequired: true
    });
  });

  it('treats HTTP 200 NodeSeek error payloads as failed write actions', async () => {
    const failedSuccessFetcher = vi.fn(async () =>
      jsonResponse({
        success: false,
        message: '今日已签到'
      })
    );

    await expect(checkIn(failedSuccessFetcher)).rejects.toMatchObject({ message: '今日已签到', serverRejected: true });

    const errorFetcher = vi.fn(async () => jsonResponse({ error: 'csrf invalid' }));
    await expect(checkIn(errorFetcher)).rejects.toThrow('csrf invalid');

    const messageFetcher = vi.fn(async () => jsonResponse({ message: 'high risk action' }));
    await expect(checkIn(messageFetcher)).rejects.toThrow('high risk action');
  });

  it.each([
    [200, { success: true, errors: ['operation failed'] }],
    [200, { success: true, error: 'upstream timeout' }],
    [200, { error: 'upstream timeout' }],
    [408, { errors: ['operation failed'] }],
    [409, { error: 'upstream timeout' }],
    [499, { error: 'upstream timeout' }],
    [503, { error: 'upstream timeout' }]
  ] as const)('keeps a contradictory or transport error unconfirmed (HTTP %i, %j)', async (status, body) => {
    const payment = buildNodeSeekStardustSendRequest({
      receive: { receiverMemberId: '42', amount: 2, refId: 100, description: 'Pay', oneTime: true }
    });
    for (const request of [payment, buildNodeSeekAttendanceRequest({ random: false })]) {
      await expect(
        runNodeSeekAction({ request, fetcher: async () => jsonResponse(body, { status }) })
      ).rejects.toMatchObject({ status, serverRejected: false });
    }
    expect(isConfirmedNodeSeekAction(body)).toBe(false);
  });

  it('only marks confirmed client or application rejections as retry-safe', async () => {
    const clientFailure = vi.fn(async () => jsonResponse({ message: 'invalid poll' }, { status: 422 }));
    const serverFailure = vi.fn(async () => jsonResponse({ message: 'upstream failed' }, { status: 503 }));

    await expect(checkIn(clientFailure)).rejects.toMatchObject({ status: 422, serverRejected: true });
    await expect(checkIn(serverFailure)).rejects.toMatchObject({ status: 503, serverRejected: false });
  });

  it.each([408, 409, 503])('requires an explicit attendance rejection for HTTP %s to be retry-safe', async (status) => {
    for (const random of [false, true]) {
      await expect(
        runNodeSeekAction({
          request: buildNodeSeekAttendanceRequest({ random }),
          fetcher: async () => jsonResponse({}, { status })
        })
      ).rejects.toMatchObject({ status, serverRejected: false });
      await expect(
        runNodeSeekAction({
          request: buildNodeSeekAttendanceRequest({ random }),
          fetcher: async () => jsonResponse({ success: false, message: '签到被拒绝' }, { status })
        })
      ).rejects.toMatchObject({ status, serverRejected: true });
    }
  });

  it.each([408, 409])('requires an explicit private reply rejection for HTTP %s to be retry-safe', async (status) => {
    const request = {
      path: '/api/notification/message/send',
      method: 'POST' as const,
      headers: {},
      body: JSON.stringify({ receiverUid: 9, content: '收到', markdown: true })
    };
    await expect(
      runNodeSeekAction({ request, fetcher: async () => jsonResponse({}, { status }) })
    ).rejects.toMatchObject({
      status,
      serverRejected: false
    });
    await expect(
      runNodeSeekAction({
        request,
        fetcher: async () => jsonResponse({ success: false, message: '发送被拒绝' }, { status })
      })
    ).rejects.toMatchObject({ status, serverRejected: true });
  });

  it('extracts a created poll id from supported NodeSeek response envelopes', () => {
    expect(nodeSeekCreatedPollId({ data: { id: 3023 } })).toBe('3023');
    expect(() => nodeSeekCreatedPollId({ success: true })).toThrow('结果未知');
  });

  it('rejects HTTP 200 non-JSON action responses', async () => {
    const fetcher = textFetcher('<html>login</html>', {
      status: 200,
      headers: {
        'content-type': 'text/html'
      }
    });

    await expect(checkIn(fetcher)).rejects.toThrow('NodeSeek 返回内容格式不正确');
  });
});
it.each(['8', undefined])(
  'rejects a write readback whose returned poll ID is %s rather than the requested ID',
  async (id) => {
    await expect(
      fetchNodeSeekVoteInfo({
        pollId: '7',
        userAgent: 'fixture',
        fetcher: async () => jsonResponse({ id, items: [{ id: 'a', text: 'option' }] })
      })
    ).rejects.toThrow();
  }
);
