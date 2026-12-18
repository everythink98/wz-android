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
import { textFetcher } from '../../../tests/helpers/textFetcher';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json'
    }
  });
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

  it('delegates NodeSeek write authentication to the native exact-url cookie jar', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true }));

    await runNodeSeekAction({
      request: buildNodeSeekAttendanceRequest({ random: false }),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    const calls = fetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('cookie');
  });

  it('reads the authoritative NodeSeek poll snapshot with vote headers', async () => {
    const fetcher = vi.fn(async () =>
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
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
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
    const calls = fetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('cookie');
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('content-type');
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('x-csrf-challenge');
    expect(browserFetchIntentFromInit(calls[0]?.[1])).toEqual({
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

  it('sends NodeSeek write requests with browser-like action headers and omits JSON content-type on bodyless POSTs (P3-NS-3)', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true }));

    await runNodeSeekAction({
      request: buildNodeSeekAttendanceRequest({ random: false }),
      fetcher,
      userAgent: 'native-provider-user-agent'
    });

    expect(fetcher).toHaveBeenCalledWith(
      'https://www.nodeseek.com/api/attendance?random=false',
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
          'user-agent': 'native-provider-user-agent',
          'x-requested-with': 'XMLHttpRequest'
        }),
        body: undefined,
        signal: expect.any(AbortSignal)
      })
    );
    expect(fetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          'content-type': expect.anything(),
          'x-csrf-challenge': expect.anything(),
          'sec-ch-ua': expect.anything(),
          'sec-ch-ua-mobile': expect.anything(),
          'sec-ch-ua-platform': expect.anything()
        })
      })
    );
    const calls = fetcher.mock.calls as unknown as [string, RequestInit?][];
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('cookie');
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('content-type');
    expect(calls[0]?.[1]?.headers).not.toHaveProperty('x-csrf-challenge');
    expect(browserFetchIntentFromInit(calls[0]?.[1])).toEqual({
      owner: 'write',
      priority: 'write'
    });
  });

  it('uses the current NodeSeek WebView user agent for write requests when provided', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true }));
    const userAgent = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36';

    await runNodeSeekAction({
      request: buildNodeSeekAttendanceRequest({ random: false }),
      fetcher,
      userAgent
    });

    expect(fetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          'user-agent': userAgent
        })
      })
    );
  });

  it('sends content write requests with the request csrf-token header and no preflight', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true }));

    await runNodeSeekAction({
      request: buildNodeSeekReplyRequest({ postId: 801061, content: '测试回复', csrfToken: 'fixed-csrf-token' }),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.nodeseek.com/api/content/new-comment',
      expect.objectContaining({
        headers: expect.objectContaining({
          'content-type': 'application/json',
          'csrf-token': 'fixed-csrf-token',
          'x-csrf-challenge': 'simple-token'
        })
      })
    );
    const calls = fetcher.mock.calls as unknown as [unknown, RequestInit?][];
    const init = calls[0]?.[1];
    expect(init?.headers).not.toEqual(
      expect.objectContaining({
        'X-CSRF-Token': expect.any(String)
      })
    );
  });

  it('surfaces the high risk action message without retrying repeatedly', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ message: 'high risk action' }, 403));

    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher
      })
    ).rejects.toThrow('high risk action');

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves a Stardust server message and otherwise uses the send fallback', async () => {
    const request = buildNodeSeekStardustSendRequest({
      receive: { receiverMemberId: '42', amount: 2, refId: 100, description: 'Pay', oneTime: true }
    });
    await expect(
      runNodeSeekAction({ request, fetcher: vi.fn(async () => jsonResponse({ message: '余额不足' }, 400)) })
    ).rejects.toThrow('余额不足');
    await expect(runNodeSeekAction({ request, fetcher: vi.fn(async () => jsonResponse({}, 400)) })).rejects.toThrow(
      '转账失败'
    );
  });

  it('marks rejected login cookies and times out stuck write requests', async () => {
    const rejectedFetcher = vi.fn(async () => jsonResponse({}, 401));
    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: rejectedFetcher
      })
    ).rejects.toMatchObject({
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
    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: stuckFetcher,
        timeoutMs: 1
      })
    ).rejects.toThrow('请求超时，请稍后重试');
  });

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
    await expect(
      runNodeSeekAction({ request: buildNodeSeekAttendanceRequest({ random: false }), fetcher })
    ).rejects.toMatchObject({ source: 'nodeseek', reason: 'cloudflare', status, serverRejected: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not mark generic 403 refusals as expired login cookies', async () => {
    const rejectedFetcher = vi.fn(async () => jsonResponse({}, 403));

    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: rejectedFetcher
      })
    ).rejects.not.toMatchObject({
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

    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: failedSuccessFetcher
      })
    ).rejects.toMatchObject({ message: '今日已签到', serverRejected: true });

    const errorFetcher = vi.fn(async () => jsonResponse({ error: 'csrf invalid' }));
    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: errorFetcher
      })
    ).rejects.toThrow('csrf invalid');

    const messageFetcher = vi.fn(async () => jsonResponse({ message: 'high risk action' }));
    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: messageFetcher
      })
    ).rejects.toThrow('high risk action');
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
        runNodeSeekAction({ request, fetcher: async () => jsonResponse(body, status) })
      ).rejects.toMatchObject({ status, serverRejected: false });
    }
    expect(isConfirmedNodeSeekAction(body)).toBe(false);
  });

  it('only marks confirmed client or application rejections as retry-safe', async () => {
    const clientFailure = vi.fn(async () => jsonResponse({ message: 'invalid poll' }, 422));
    const serverFailure = vi.fn(async () => jsonResponse({ message: 'upstream failed' }, 503));

    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: clientFailure
      })
    ).rejects.toMatchObject({ status: 422, serverRejected: true });
    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher: serverFailure
      })
    ).rejects.toMatchObject({ status: 503, serverRejected: false });
  });

  it.each([408, 409, 503])('requires an explicit attendance rejection for HTTP %s to be retry-safe', async (status) => {
    for (const random of [false, true]) {
      await expect(
        runNodeSeekAction({
          request: buildNodeSeekAttendanceRequest({ random }),
          fetcher: async () => jsonResponse({}, status)
        })
      ).rejects.toMatchObject({ status, serverRejected: false });
      await expect(
        runNodeSeekAction({
          request: buildNodeSeekAttendanceRequest({ random }),
          fetcher: async () => jsonResponse({ success: false, message: '签到被拒绝' }, status)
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
    await expect(runNodeSeekAction({ request, fetcher: async () => jsonResponse({}, status) })).rejects.toMatchObject({
      status,
      serverRejected: false
    });
    await expect(
      runNodeSeekAction({
        request,
        fetcher: async () => jsonResponse({ success: false, message: '发送被拒绝' }, status)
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

    await expect(
      runNodeSeekAction({
        request: buildNodeSeekAttendanceRequest({ random: false }),
        fetcher
      })
    ).rejects.toThrow('NodeSeek 返回内容格式不正确');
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
