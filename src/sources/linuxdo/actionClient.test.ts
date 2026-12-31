import { formFields } from '../../../tests/helpers/formFields';
import { describe, expect, it, vi } from 'vitest';
import { withResponseUrl } from '../../../tests/helpers/jsonResponse';

it.each([
  { method: 'POST', path: '/posts.json' },
  { method: 'PUT', path: '/posts/789.json' }
] as const)(
  'does not classify an untyped 409 for %s as a definite rejection outside the opening edit',
  async (action) => {
    await expect(
      runLinuxDoAction({
        request: { ...action, headers: {} },
        csrfToken: 'fixture',
        fetcher: async () => Response.json({ errors: ['未确认的冲突'] }, { status: 409 })
      })
    ).rejects.toMatchObject({ status: 409, serverRejected: false });
  }
);

it.each([401, 409, 429])('preserves HTTP %s when the write response is JSON null', async (status) => {
  const request = { method: 'POST' as const, path: '/posts.json', headers: {} };
  await expect(
    runLinuxDoAction({ request, csrfToken: 'fixture', fetcher: async () => Response.json(null, { status }) })
  ).rejects.toMatchObject({ status });
});

const { emptySecureStore } = await vi.hoisted(() => import('../../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

import { loadLinuxDoReplyEditSource, runLinuxDoAction, runLinuxDoInteraction } from './actionClient';
import { buildDiscourseActionRequest } from '@/sources/discourse/actionRequest';
import { discourseReplyReceipt } from './replyReceipt';
import { type Fetcher } from '@/platform/network/request';
import { rejectUnauthorizedResponse } from '@/sources/forumAuthorization';
import { beginDiagnosticTrace, setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { isConfirmedUploadRejection } from '@/platform/network/uploadOutcome';

describe('linux.do action client', () => {
  const likeRequest = () => buildDiscourseActionRequest({ type: 'set-like', postId: 101, active: true });
  const reply = { id: 999, topic_id: 42, post_number: 2 };
  const replyRequest = buildDiscourseActionRequest({ type: 'reply', topicId: 42, content: '待核对的回复' });

  it.each([
    [reply, 'confirmed'],
    [{ post: reply }, 'confirmed'],
    [{ post: reply, errors: ['保存失败'] }, 'unconfirmed'],
    [{ ...reply, error: 'upstream timeout' }, 'unconfirmed'],
    [{ post: reply, success: false }, 'unconfirmed'],
    [{ errors: ['upstream timeout'] }, 'unconfirmed'],
    [{ action: 'enqueued', success: true, errors: ['失败'] }, 'unconfirmed'],
    [{ action: 'enqueued', success: true, post: reply }, 'unconfirmed'],
    [{ action: 'enqueued', success: true }, 'enqueued'],
    [{ success: false, errors: ['禁止回复'] }, 'rejected'],
    [{ post: { ...reply, topic_id: 43 } }, 'unconfirmed'],
    [{ post: { ...reply, post_number: 1 } }, 'unconfirmed']
  ] as const)('checks the HTTP 200 reply receipt %j as %s (WRITE-01)', async (body, expected) => {
    const fetcher = vi.fn(async () => Response.json(body));
    const data = await runLinuxDoAction({ request: replyRequest, csrfToken: 'fixture', fetcher });
    expect(discourseReplyReceipt(data, '42').kind).toBe(expected);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, reply, false],
    [403, reply, false],
    [404, reply, false],
    [422, reply, false],
    [422, { ...reply, topic_id: 43 }, true],
    [422, { ...reply, post_number: 1 }, true],
    [422, { ...reply, id: 0 }, true],
    [422, undefined, true]
  ] as const)(
    'preserves matching reply evidence on HTTP %i with post %j (WRITE-01)',
    async (status, post, rejected) => {
      const fetcher = vi.fn(async () => Response.json({ post, errors: ['保存失败'] }, { status }));
      const result = runLinuxDoAction({
        request: replyRequest,
        csrfToken: 'fixture',
        fetcher: rejectUnauthorizedResponse('linuxdo', fetcher)
      });
      await expect(result).rejects.toMatchObject({
        status,
        serverRejected: rejected,
        ...(status === 401 && { reason: 'http-401' })
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [401, 101, false],
    [404, 101, false],
    [422, 101, false],
    [422, 102, true]
  ] as const)(
    'checks interaction evidence on HTTP %i for returned post %i (WRITE-03)',
    async (status, id, rejected) => {
      const body = { id, actions_summary: [{ id: 2, acted: true }], errors: ['保存失败'] };
      const interaction = { type: 'set-like', postId: 101, active: true } as const;
      const result = runLinuxDoInteraction(interaction, {
        csrfToken: 'fixture',
        fetcher: rejectUnauthorizedResponse('linuxdo', async () => Response.json(body, { status }))
      });
      await expect(result).rejects.toMatchObject({ status, serverRejected: rejected });
    }
  );

  it.each([{}, { id: 99 }, { topic_id: 99 }, { post_number: 4 }, { can_edit: false }])(
    'validates the exact reply and permission when reading edit source with %j',
    async (override) => {
      const fetcher = vi.fn(async () =>
        Response.json({ id: 5, topic_id: 19, post_number: 3, can_edit: true, raw: ' 原始 Markdown\n', ...override })
      );
      const reading = loadLinuxDoReplyEditSource({
        topicId: '19',
        commentId: 5,
        floor: 3,
        fetcher,
        signal: new AbortController().signal,
        userAgent: 'fixture'
      });
      if (Object.keys(override).length) await expect(reading).rejects.toThrow('原站未确认');
      else await expect(reading).resolves.toBe(' 原始 Markdown\n');
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        'https://linux.do/posts/5.json',
        expect.objectContaining({ method: 'GET' })
      );
    }
  );
  it.each([
    ['没有权限执行该操作', 403],
    ['需要等级 Lv3 才能查看', 403],
    ['CSRF token invalid，请先登录', 403],
    ['login settings failed', 500]
  ] as const)('does not request account rechecks for %s during preflight or the write', async (message, status) => {
    for (const csrfToken of [undefined, 'fixture']) {
      const fetcher = vi.fn<Fetcher>(async () => Response.json({ errors: [message] }, { status }));
      const error = await runLinuxDoAction({ request: likeRequest(), csrfToken, fetcher }).catch((error) => error);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ source: 'linuxdo', status, message });
      expect(error).not.toHaveProperty('reason', 'account-recheck-required');
      expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
        csrfToken ? ['https://linux.do/post_actions', 'POST'] : ['https://linux.do/session/csrf', 'GET']
      ]);
    }
  });

  it('preserves an explicit login requirement as an account recheck signal without retrying the write', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.endsWith('/session/csrf')
        ? new Response(JSON.stringify({ csrf: 'token' }))
        : new Response(JSON.stringify({ errors: ['您需要登录才能执行此操作。'] }), { status: 403 })
    );
    await expect(runLinuxDoAction({ request: likeRequest(), fetcher })).rejects.toMatchObject({
      message: '您需要登录才能执行此操作。',
      source: 'linuxdo',
      status: 403,
      kind: 'login-required',
      reason: 'account-recheck-required'
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('gets a CSRF token through the read-only cookie jar and preserves write priority', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input === 'https://linux.do/session/csrf') {
        return new Response(JSON.stringify({ csrf: 'csrf-token' }), {
          headers: { 'content-type': 'application/json' }
        });
      }
      if (input === 'https://linux.do/post_actions') {
        return new Response(JSON.stringify({ success: true }), {
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected ${input}`);
    });

    await runLinuxDoAction({
      userAgent: 'LinuxDo WebView UA',
      request: likeRequest(),
      fetcher
    });

    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://linux.do/session/csrf',
      'https://linux.do/post_actions'
    ]);
    const [[, read], [, write]] = fetcher.mock.calls;
    expect(new Headers(read?.headers).get('User-Agent')).toBe('LinuxDo WebView UA');
    expect(write?.method).toBe('POST');
    const headers = new Headers(write?.headers);
    expect(headers.get('X-CSRF-Token')).toBe('csrf-token');
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(formFields(write?.body)).toEqual({ id: '101', post_action_type_id: '2' });
    for (const [, init] of fetcher.mock.calls) {
      expect(new Headers(init?.headers).has('Cookie')).toBe(false);
      expect(browserFetchIntentFromInit(init)).toEqual({ owner: 'write', priority: 'write' });
    }
  });

  it('lets the server classify an unavailable managed linux.do session', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 401 }));

    await expect(runLinuxDoAction({ request: likeRequest(), fetcher })).rejects.toMatchObject({
      source: 'linuxdo',
      loginRequired: true,
      serverRejected: true
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not treat ordinary permission failures as expired login', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://linux.do/session/csrf') {
        return new Response(JSON.stringify({ csrf: 'csrf-token' }));
      }
      return new Response(JSON.stringify({ errors: ['没有权限执行该操作'] }), { status: 403 });
    });

    await expect(runLinuxDoAction({ request: likeRequest(), fetcher })).rejects.toMatchObject({
      source: 'linuxdo',
      reason: 'permission'
    });
  });

  it('preserves plaintext permission status without exposing the response body', async () => {
    const fetcher = vi.fn(async () => new Response('permission detail '.repeat(1000), { status: 403 }));
    const error = await runLinuxDoAction({
      request: likeRequest(),
      csrfToken: 'test',
      fetcher
    }).catch((error) => error);
    expect(error).toMatchObject({ status: 403, reason: 'permission', message: 'linux.do 请求失败：HTTP 403' });
    expect(error).not.toHaveProperty('loginRequired');
  });

  it('keeps the same challenge cooldown in the diagnostic event and the reading error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const delays: number[] = [];
    setDiagnosticWriter((event) => {
      if (event.phase === 'guard' && typeof event.retryAfterMs === 'number') {
        delays.push(event.retryAfterMs);
        vi.setSystemTime(1_000);
      }
    });
    try {
      const trace = beginDiagnosticTrace('network', 'reading-timings');
      const request = runLinuxDoAction({
        request: { method: 'POST', path: '/topics/timings', headers: {}, body: 'topic_id=42' },
        csrfToken: 'fixture',
        readingDiagnostics: { trace, topicId: '42' },
        fetcher: async () =>
          new Response('<form id="challenge-form"></form>', {
            status: 429,
            headers: { 'content-type': 'text/html', 'Retry-After': new Date(60_000).toUTCString() }
          })
      });
      await expect(request).rejects.toMatchObject({ reason: 'cloudflare', retryAfterMs: 60_000 });
      expect(delays).toEqual([60_000]);
    } finally {
      setDiagnosticWriter(null);
      vi.useRealTimers();
    }
  });

  it('rejects malformed successful JSON and continues to identify Cloudflare before parsing', async () => {
    const request = likeRequest();
    await expect(
      runLinuxDoAction({ request, csrfToken: 'test', fetcher: async () => new Response('invalid json') })
    ).rejects.toThrow('linux.do 返回内容格式不正确');
    await expect(
      runLinuxDoAction({
        request,
        csrfToken: 'test',
        fetcher: async () =>
          new Response('challenge', {
            status: 429,
            headers: { 'cf-mitigated': 'challenge', 'Retry-After': '60' }
          })
      })
    ).rejects.toMatchObject({ reason: 'cloudflare' });
  });

  describe('POST /uploads.json HTTP 422 classification', () => {
    const uploadRequest = {
      method: 'POST' as const,
      path: '/uploads.json',
      headers: {},
      body: new FormData()
    };

    function uploadFailure(
      payload: unknown,
      headers: Record<string, string> = {},
      url = 'https://linux.do/uploads.json'
    ) {
      return runLinuxDoAction({
        request: uploadRequest,
        csrfToken: 'fixture',
        fetcher: async () =>
          withResponseUrl(
            new Response(JSON.stringify(payload), {
              status: 422,
              headers: { 'content-type': 'application/json', ...headers }
            }),
            url
          )
      }).catch((caught) => caught);
    }

    const rejection = { errors: ['该文件类型不允许上传'] };

    it('marks same-origin 422 with a non-empty errors string array as uploadOutcome rejected', async () => {
      const error = await uploadFailure(rejection);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        status: 422,
        message: '该文件类型不允许上传',
        uploadOutcome: 'rejected'
      });
      expect(isConfirmedUploadRejection(error)).toBe(true);
    });

    it.each([
      ['conflicting success signal', { ...rejection, success: true }],
      ['empty errors array', { errors: [] }],
      ['whitespace-only errors array', { errors: ['  '] }],
      ['top-level string array', ['err']],
      ['error field without errors array', { error: '文件过大' }],
      ['message field without errors array', { message: '文件过大' }]
    ])('keeps 422 with %s unknown without setting uploadOutcome rejected', async (_label, payload) => {
      const error = await uploadFailure(payload);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ status: 422 });
      expect(error).not.toHaveProperty('uploadOutcome');
      expect(isConfirmedUploadRejection(error)).toBe(false);
    });

    it('keeps a Cloudflare-mitigated 422 with a JSON errors body unknown', async () => {
      const error = await uploadFailure(rejection, { 'cf-mitigated': 'challenge' });

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ reason: 'cloudflare' });
      expect(error).not.toHaveProperty('uploadOutcome');
      expect(isConfirmedUploadRejection(error)).toBe(false);
    });

    it('keeps a cross-origin 422 with a JSON errors body unknown', async () => {
      const error = await uploadFailure(rejection, {}, 'https://evil.example/uploads.json');

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('无法确认上传回执来自目标站点');
      expect(error).not.toHaveProperty('uploadOutcome');
      expect(isConfirmedUploadRejection(error)).toBe(false);
    });
  });
});
