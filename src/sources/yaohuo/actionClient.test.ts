import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginDiagnosticTrace, setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

afterEach(() => setDiagnosticWriter(null));

import { runYaohuoAction } from './actionClient';
import {
  buildYaohuoDeleteFavoriteRequest,
  buildYaohuoDeleteReplyRequest,
  buildYaohuoFavoriteRequest,
  buildYaohuoMessageReplyRequest,
  buildYaohuoReplyRequest,
  buildYaohuoVoteRequest
} from './actionRequest';

function htmlResponse(body: string, status = 200, url = 'https://www.yaohuo.me/bbs/book_re.aspx') {
  const response = new Response(body, {
    status,
    headers: { 'content-type': 'text/html' }
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function messageResponse(html: string) {
  return htmlResponse(html, 200, 'https://www.yaohuo.me/bbs/messagelist_add.aspx');
}

it.each([
  { matches: true, action: '/bbs/book_re_del.aspx', accepted: true },
  { matches: false, action: '/bbs/book_re_del.aspx', accepted: false },
  { matches: true, action: 'https://[', accepted: false }
])(
  'settles a deletion confirmation with reply match $matches and action $action',
  async ({ matches, action, accepted }) => {
    const request = buildYaohuoDeleteReplyRequest({
      deletePath: '/bbs/Book_re_del.aspx?action=go&id=42&classid=177&reid=9',
      expectedTopicId: '42',
      expectedReplyId: 9
    });
    const fields = {
      action: 'godel',
      id: '42',
      reid: matches ? '9' : '99',
      classid: '177',
      __CSRFToken: 'test-form-value',
      siteid: '1000',
      page: '1',
      lpage: '1',
      ot: ''
    };
    const form =
      `<form method="post" action="${action}">` +
      Object.entries(fields)
        .map(([name, value]) => '<input type="hidden" name="' + name + '" value="' + value + '">')
        .join('') +
      '<button type="button">返回</button><button type="submit">确定删除！</button></form>';
    const read = vi.fn(async (url: string) => htmlResponse(form, 200, url));
    const commit = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual(fields);
      return htmlResponse('<div class="tip">删除成功</div>', 200, url);
    });
    const result = await runYaohuoAction({ request, fetcher: read, deleteReplyCommitFetcher: commit });
    expect(commit).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(result.status).toBe(accepted ? 'confirmed' : 'unknown');
  }
);

function replyForm(token = 'fresh-form-token', target?: { floor: number; userId: number }) {
  return `<form action="/bbs/book_re.aspx" method="post">
    <input name="id" value="123" type="hidden" />
    <input name="classid" value="177" type="hidden" />
    ${target ? `<input name="reply" value="${target.floor}" type="hidden" /><input name="touserid" value="${target.userId}" type="hidden" />` : ''}
    <input name="__CSRFToken" value="${token}" type="hidden" />
    <textarea name="content"></textarea>
  </form>`;
}

function replyFetcher(html: string) {
  return vi.fn(async (url: string, init?: RequestInit) =>
    htmlResponse(init?.method === 'GET' ? replyForm() : html, 200, url)
  );
}

function fileReplyFetcher(changeForm: (html: string) => string = (html) => html) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return htmlResponse('<div class="tip">评论成功</div>', 200, url);
    if (url.endsWith('/bbs-123.html'))
      return htmlResponse(
        `${replyForm()}<a href="/bbs/book_re_addfile.aspx?action=class&amp;siteid=1000&amp;id=123">文件回复</a>`,
        200,
        url
      );
    return htmlResponse(
      changeForm(`
      <form id="uploadForm" name="f" action="/bbs/book_re_addfile.aspx" method="post" enctype="multipart/form-data">
        <input type="hidden" name="action" value="gomod">
        <input type="hidden" name="classid" value="177">
        <input type="hidden" name="siteid" value="1000">
        <input type="hidden" name="lpage" value="2">
        <input type="hidden" name="id" value="123">
        <input type="hidden" name="request_id" value="fresh-request">
        <input type="hidden" name="__CSRFToken" value="fresh-file-token">
        <select name="face"><option value="">无表情</option><option value="淡定.gif">淡定</option></select>
        <textarea name="book_content" required></textarea>
        <input id="multiFileSelect" type="file" accept=".txt,.zip,.jpg,.doc,.wma" multiple>
        <input type="hidden" name="num" value="1">
        <button id="submitBtn" name="g" type="submit">回复</button>
      </form>
    `),
      200,
      url
    );
  });
}

const files = [
  { uri: 'file:///draft.txt', name: 'draft.txt', mimeType: 'text/plain', size: 16 },
  { uri: 'file:///draft.md', name: 'draft.md', mimeType: 'text/markdown', size: 8 }
];

function favoriteForm(token = 'fresh-fav-token', classId = '177') {
  return `<form class="fav-form" action="/bbs/Share.aspx" method="post">
    <input name="__CSRFToken" value="${token}" type="hidden" />
    <input name="action" value="fav" type="hidden" />
    <input name="siteid" value="1000" type="hidden" />
    <input name="classid" value="${classId}" type="hidden" />
    <input name="id" value="123" type="hidden" />
  </form>`;
}

function favoriteFetcher(result: () => Response) {
  return vi.fn(async (url: string) =>
    url.endsWith('/bbs-123.html') ? htmlResponse(`${favoriteForm()}${replyForm()}`, 200, url) : result()
  );
}

function voteContainer(token = 'fresh-vote-token') {
  return `<div class="vote-container" data-vote-url="/bbs/book_view_toVote.aspx" data-vote-csrf="${token}">
    <button class="vote-button" data-siteid="1000" data-id="123" data-classid="177" data-vid="7" data-vpage="1" data-lpage="1">选项一</button>
    <button class="vote-button" data-siteid="1000" data-id="123" data-classid="177" data-vid="8" data-vpage="1" data-lpage="1">选项二</button>
  </div>`;
}

function voteFetcher(html: string) {
  return vi.fn(async (url: string) => htmlResponse(url.endsWith('/bbs-123.html') ? voteContainer() : html, 200, url));
}

describe('runYaohuoAction', () => {
  it.each([
    ['GET', 403],
    ['POST', 503]
  ] as const)('classifies a Yaohuo %s challenge without repeating the action', async (method, status) => {
    const normal = fileReplyFetcher();
    const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === method
        ? new Response('', { status, headers: { 'cf-mitigated': 'challenge' } })
        : normal(url, init)
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoReplyRequest({ topicId: 123, classId: 177, content: '保留附件', files }),
        fetcher
      })
    ).rejects.toMatchObject({ source: 'yaohuo', reason: 'cloudflare', status });
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(
      method === 'GET' ? ['GET'] : ['GET', 'GET', 'POST']
    );
  });
  it('keeps a plain forbidden Yaohuo action distinct from a challenge', async () => {
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: async () => new Response('禁止访问', { status: 403 })
      })
    ).rejects.toThrow('妖火请求失败：HTTP 403');
  });
  it.each([
    ['', ''],
    [undefined, '淡定.gif']
  ])(
    'respects an explicit empty file reply face and keeps the upstream default when omitted',
    async (face, expected) => {
      const fetcher = fileReplyFetcher((html) => html.replace('value="淡定.gif"', 'value="淡定.gif" selected'));
      const request = buildYaohuoReplyRequest({ topicId: 123, content: '回复', face, files });
      await runYaohuoAction({ request, fetcher });
      expect((fetcher.mock.calls[2]![1]!.body as FormData).get('face')).toBe(expected);
    }
  );

  it('retains the caller user agent for the file form and POST and reports the credential stage', async () => {
    const fetcher = fileReplyFetcher();
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('reply', 'submit');
    const request = buildYaohuoReplyRequest({ topicId: 123, content: '回复', files });
    await runYaohuoAction({
      request: { ...request, path: '/bbs/Book_Re_AddFile.aspx', headers: { 'User-Agent': 'reader-agent' } },
      fetcher,
      trace
    });
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('user-agent'))).toEqual([
      'reader-agent',
      'reader-agent',
      'reader-agent'
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'credential', source: 'yaohuo', hasReplyForm: true })
    );
  });

  it.each([
    ['/WapLogin.aspx?siteid=1000', true],
    ['/bbs-123.html', false],
    ['https://elsewhere.invalid/waplogin.aspx?siteid=1000', false]
  ])('handles a held 302 to %s with one file reply POST', async (location, login) => {
    const forms = fileReplyFetcher();
    const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Response(null, { status: 302, headers: { location } }) : forms(url, init)
    );
    const result = runYaohuoAction({
      request: buildYaohuoReplyRequest({ topicId: 123, content: '回复', files }),
      fetcher
    });
    if (login) await expect(result).rejects.toMatchObject({ loginRequired: true });
    else await expect(result).resolves.toMatchObject({ status: 'unknown' });
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'POST']);
  });
  it('posts a file reply with the live file form, one multipart part and description per file', async () => {
    const fetcher = fileReplyFetcher();
    const result = await runYaohuoAction({
      request: buildYaohuoReplyRequest({
        topicId: 123,
        classId: 177,
        content: '第一行\n第二行',
        face: '淡定.gif',
        files
      }),
      fetcher
    });
    expect(result).toEqual({ status: 'confirmed', message: '评论成功' });
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.method])).toEqual([
      ['/bbs-123.html', 'GET'],
      ['/bbs/book_re_addfile.aspx', 'GET'],
      ['/bbs/book_re_addfile.aspx', 'POST']
    ]);
    const posted = fetcher.mock.calls[2]![1]!;
    const body = posted.body as FormData;
    expect(new Headers(posted.headers).has('content-type')).toBe(false);
    expect(Object.fromEntries(body)).toMatchObject({
      id: '123',
      classid: '177',
      siteid: '1000',
      action: 'gomod',
      lpage: '2',
      request_id: 'fresh-request',
      __CSRFToken: 'fresh-file-token',
      face: '淡定.gif',
      book_content: '第一行\r\n第二行',
      num: '2'
    });
    expect(body.getAll('book_file')).toHaveLength(2);
    expect(body.getAll('book_file_info')).toEqual(['', '']);
    for (const field of ['content', 'sendmsg', 'sendmsg2', 'reply', 'touserid', 'g']) {
      expect(body.has(field)).toBe(false);
    }
  });

  it.each(['topic changed', 'request ID missing', 'unsupported extension'])(
    'stops a file reply before dispatch when %s',
    async (scenario) => {
      const fetcher = fileReplyFetcher((form) =>
        scenario === 'topic changed'
          ? form.replace('name="id" value="123"', 'name="id" value="124"')
          : scenario === 'request ID missing'
            ? form.replace('value="fresh-request"', 'value=""')
            : form.replace('.txt,.zip', '.zip')
      );
      await expect(
        runYaohuoAction({ request: buildYaohuoReplyRequest({ topicId: 123, content: '回复', files }), fetcher })
      ).rejects.toThrow();
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
    }
  );
  it.each([
    { constraint: '', sent: true },
    { constraint: '&classid=201', sent: true },
    { constraint: '&classid=177', sent: false },
    { constraint: '&classid=201&classid=177', sent: false }
  ])('uses the verified board for a floor link with "$constraint"', async ({ constraint, sent }) => {
    const onBoard = (value: string) => value.replace('value="177"', 'value="201"');
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        expect(new URLSearchParams(String(init.body)).get('classid')).toBe('201');
        return htmlResponse('<div class="tip">评论成功</div>');
      }
      if (url.endsWith('/bbs-123.html')) return htmlResponse(onBoard(replyForm('fresh')), 200, url);
      if (new URL(url).searchParams.has('tofloor'))
        return htmlResponse(
          `<a class="replyicon" href="/bbs/book_re.aspx?id=123&reply=11&touserid=22${constraint}">回复</a>`,
          200,
          url
        );
      return htmlResponse(onBoard(replyForm('fresh', { floor: 11, userId: 22 })), 200, url);
    });
    const result = runYaohuoAction({
      request: buildYaohuoReplyRequest({
        topicId: '123',
        classId: '201',
        content: '回帖',
        replyFloor: 11,
        toUserId: 22
      }),
      fetcher
    });
    if (sent) await expect(result).resolves.toMatchObject({ status: 'confirmed' });
    else await expect(result).rejects.toThrow('定向回复');
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(sent ? 1 : 0);
  });
  it('reads a fresh reply form before each submit and preserves the intended reply fields', async () => {
    let reads = 0;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        if (url.endsWith('/bbs-123.html')) return htmlResponse(replyForm(`quick-${++reads}`), 200, url);
        if (new URL(url).searchParams.has('tofloor'))
          return htmlResponse(
            '<a class="replyicon" href="/bbs/book_re.aspx?id=123&classid=177&reply=11&touserid=22">回复</a>',
            200,
            url
          );
        return htmlResponse(replyForm(`token-${reads}`, { floor: 11, userId: 22 }), 200, url);
      }
      const body = new URLSearchParams(String(init?.body));
      return htmlResponse(
        `<div class="tip">${body.get('__CSRFToken') === `token-${reads}` && reads > 0 ? '评论成功' : '页面已过期，请刷新后重试'}</div>`
      );
    });
    const request = buildYaohuoReplyRequest({
      topicId: '123',
      classId: '177',
      content: '生日快乐',
      face: '微笑',
      replyFloor: 11,
      toUserId: 22
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({
        status: 'confirmed',
        message: '评论成功'
      });
      const [url, init] = fetcher.mock.calls.at(-1)!;
      expect(url).toBe('https://www.yaohuo.me/bbs/book_re.aspx');
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
        ...Object.fromEntries(new URLSearchParams(request.body)),
        __CSRFToken: `token-${attempt}`
      });
      expect(init?.headers).toMatchObject({
        referer: 'https://www.yaohuo.me/bbs/book_re.aspx?id=123&classid=177&reply=11&touserid=22'
      });
    }
    expect(reads).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(8);
  });

  it.each([
    '页面已过期，请刷新后重试',
    '操作太频繁，请稍后再试',
    '请先输入验证码',
    '评论成功了吗',
    '回复成功！页面已过期，请刷新后重试'
  ])('does not confirm the original reply rejection: %s', async (message) => {
    const fetcher = replyFetcher(`<div class="tip">${message}</div>`);
    await expect(
      runYaohuoAction({
        request: buildYaohuoReplyRequest({ topicId: '123', classId: '177', content: '生日快乐' }),
        fetcher
      })
    ).resolves.toEqual({ status: 'unknown', message });
  });

  it.each([
    ['missing token', replyForm('')],
    ['another form', replyForm().replace('book_re.aspx', 'sendmoney_freeMain.aspx')],
    ['another topic', replyForm().replace('value="123"', 'value="456"')],
    ['foreign action', replyForm().replace('/bbs/book_re.aspx', 'https://example.com/bbs/book_re.aspx')]
  ])('does not POST when the current reply form has %s', async (_kind, html) => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('reply', 'submit');
    const fetcher = vi.fn(async (url: string) => htmlResponse(html, 200, url));
    await expect(
      runYaohuoAction({
        request: buildYaohuoReplyRequest({ topicId: '123', classId: '177', content: '生日快乐' }),
        fetcher,
        trace
      })
    ).rejects.toThrow('无法读取妖火回复验证信息，请刷新后重试');
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: trace.traceId,
        phase: 'credential',
        source: 'yaohuo',
        hasReplyForm: _kind === 'missing token',
        hasCsrfToken: false,
        isSameOrigin: true
      })
    );
    expect(JSON.stringify(events)).not.toMatch(/fresh-form-token|生日快乐/);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs-123.html',
      expect.objectContaining({ method: 'GET', body: undefined })
    );
  });

  it.each(['OK', ' \r\nOK\t '])('confirms the original AJAX private-message acknowledgment: %j', async (html) => {
    const request = buildYaohuoMessageReplyRequest({
      content: '收到',
      fields: { action: 'add', toid: '9', ajax: '1' }
    });
    const fetcher = vi.fn(async () => messageResponse(html));

    await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({
      status: 'confirmed',
      message: '发送信息成功！'
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['OK!', 'NOT OK', '<div>OK</div>', '{"success":true}', '未知状态码'])(
    'leaves an unrecognized AJAX private-message response unconfirmed: %s',
    async (html) => {
      const request = buildYaohuoMessageReplyRequest({
        content: '收到',
        fields: { action: 'add', toid: '9', ajax: '1' }
      });
      const fetcher = vi.fn(async () => messageResponse(html));

      await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({
        status: 'unknown',
        message: '操作结果无法确认，请刷新原帖核对'
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['REPEAT', '刚刚已经给对方发过相同的内容了'],
    ['NULL', '请填写对方ID和内容'],
    ['WAITING', '操作太快了，请稍后再试'],
    ['MAX1', '一次最多发给100人，请分批发送'],
    ['MAX', '今天的发信数量已达上限，明天再来吧'],
    ['LOCK', '你已被加入黑名单，暂时不能发信'],
    ['ALLERR', '只有站长才能群发给全站会员'],
    ['BLOCKED', '对方设置了不接收你的私信'],
    ['NOTEXSIT', '对方ID不存在，请检查后再发']
  ])('marks the original AJAX private-message rejection as not sent: %s', async (code, message) => {
    const request = buildYaohuoMessageReplyRequest({
      content: '收到',
      fields: { action: 'add', toid: '9', ajax: '1' }
    });
    const fetcher = vi.fn(async () => messageResponse(` \n${code}\t `));

    await expect(runYaohuoAction({ request, fetcher })).rejects.toMatchObject({ message, serverRejected: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '0'])(
    'does not confirm an OK response without the AJAX private-message request: %s',
    async (ajax) => {
      const request = buildYaohuoMessageReplyRequest({ content: '收到', fields: { action: 'add', toid: '9' } });
      const body = new URLSearchParams(request.body);
      if (ajax) body.set('ajax', ajax);
      else body.delete('ajax');

      await expect(
        runYaohuoAction({
          request: { ...request, body: body.toString() },
          fetcher: vi.fn(async () => messageResponse('OK'))
        })
      ).resolves.toEqual({ status: 'unknown', message: '操作结果无法确认，请刷新原帖核对' });
    }
  );

  it('continues to confirm the exact legacy private-message success text', async () => {
    const request = buildYaohuoMessageReplyRequest({ content: '收到', fields: { action: 'add', toid: '9' } });

    await expect(
      runYaohuoAction({ request, fetcher: vi.fn(async () => messageResponse('<div class="tip">发送成功</div>')) })
    ).resolves.toEqual({ status: 'unknown', message: '操作结果无法确认，请刷新原帖核对' });
    await expect(
      runYaohuoAction({ request, fetcher: vi.fn(async () => messageResponse('<div class="tip">发送信息成功！</div>')) })
    ).resolves.toEqual({ status: 'confirmed', message: '发送信息成功！' });
  });

  it('identifies a private reply rejection only from the action notice', async () => {
    const request = buildYaohuoMessageReplyRequest({ content: '收到', fields: { action: 'add', toid: '9' } });
    await expect(
      runYaohuoAction({ request, fetcher: vi.fn(async () => messageResponse('<div class="tip">内容不能为空</div>')) })
    ).rejects.toMatchObject({ serverRejected: true });
    await expect(
      runYaohuoAction({ request, fetcher: vi.fn(async () => messageResponse('<main>之前的消息：失败</main>')) })
    ).resolves.toMatchObject({ status: 'unknown' });
  });

  it('sends yaohuo writes through the native read-only cookie jar', async () => {
    const fetcher = replyFetcher('<div class="tip">评论成功</div>');

    const result = await runYaohuoAction({
      request: buildYaohuoReplyRequest({
        topicId: '123',
        classId: '177',
        content: '谢谢分享'
      }),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_re.aspx',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://www.yaohuo.me',
          referer: 'https://www.yaohuo.me/bbs-123.html',
          'sec-fetch-site': 'same-origin',
          'user-agent': 'native-provider-user-agent'
        }),
        body: expect.any(String),
        signal: expect.any(AbortSignal)
      })
    );
    expect((fetcher.mock.calls as unknown as [string, RequestInit?][])[0]?.[1]?.headers).not.toHaveProperty('cookie');
    expect(fetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          'sec-ch-ua': expect.anything(),
          'sec-ch-ua-mobile': expect.anything(),
          'sec-ch-ua-platform': expect.anything()
        })
      })
    );
    expect(result).toMatchObject({ status: 'confirmed', message: '评论成功' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('runs the live favorite action once and accepts its favorites-page redirect', async () => {
    const fetcher = favoriteFetcher(() =>
      htmlResponse(
        `
      <html>
        <head><title>收藏夹</title></head>
        <body>
          <div class="modern-list-item">
            <a href="/bbs-123.html" class="modern-list-item-title">测试主题</a>
            <button data-fav-id="987" title="删除收藏"></button>
          </div>
          <div>我的收藏列表以及完整站点导航、分类和页脚内容。这个页面足够长，不能只靠短文本猜测操作结果。</div>
          <div>收藏主题、站内公告、论坛入口和其他页面内容。</div>
          <div>更多导航文字用于还原妖火当前线上收藏成功后的完整收藏夹页面。</div>
        </body>
      </html>
    `,
        200,
        'https://www.yaohuo.me/bbs/favlist.aspx'
      )
    );

    const result = await runYaohuoAction({
      request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      'https://www.yaohuo.me/bbs/Share.aspx?format=json',
      expect.objectContaining({
        method: 'POST',
        body: '__CSRFToken=fresh-fav-token&action=fav&siteid=1000&classid=177&id=123',
        signal: expect.any(AbortSignal)
      })
    );
    expect(result).toMatchObject({
      status: 'confirmed',
      message: '收藏成功',
      favoriteId: 987
    });
  });

  it('does not send the favorite action with a stale board', async () => {
    const fetcher = vi.fn(async (url: string) =>
      htmlResponse(replyForm().replace('value="177"', 'value="201"'), 200, url)
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher
      })
    ).rejects.toThrow('原站未确认妖火收藏目标或版块');
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/bbs-123.html']);
  });

  it('reads a fresh cancellation token and posts the intended favorite record once', async () => {
    const events = captureDiagnosticEvents();
    let tokenReads = 0;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return htmlResponse(JSON.stringify({ success: true, token: `fresh-favorite-token-${++tokenReads}` }), 200, url);
      }
      const body = new URLSearchParams(String(init?.body));
      return htmlResponse(
        JSON.stringify({
          success: tokenReads > 0 && body.get('__CSRFToken') === `fresh-favorite-token-${tokenReads}`,
          message: '删除成功'
        }),
        200,
        url
      );
    });
    const request = buildYaohuoDeleteFavoriteRequest({ favoriteId: '987' });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(
        runYaohuoAction({ request, fetcher, trace: beginDiagnosticTrace('topic', 'favorite') })
      ).resolves.toEqual({
        status: 'confirmed',
        message: '已取消收藏'
      });
      expect(fetcher.mock.calls.at(-2)).toEqual([
        'https://www.yaohuo.me/bbs/favlist.aspx?action=csrftoken&siteid=1000',
        expect.objectContaining({ method: 'GET', body: undefined, cache: 'no-store' })
      ]);
      const [url, init] = fetcher.mock.calls.at(-1)!;
      expect(url).toBe('https://www.yaohuo.me/bbs/favlist.aspx');
      expect(init).toMatchObject({
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }
      });
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
        action: 'delete',
        siteid: '1000',
        favtypeid: '0',
        id: '987',
        ajax: '1',
        __CSRFToken: `fresh-favorite-token-${attempt}`
      });
    }
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(events)).not.toContain('fresh-favorite-token-');
  });

  it.each([
    ['missing token', JSON.stringify({ success: true })],
    ['empty token', JSON.stringify({ success: true, token: '  ' })],
    ['non-string token', JSON.stringify({ success: true, token: 123 })],
    ['rejected token', JSON.stringify({ success: false, token: 'untrusted-token' })],
    ['non-boolean success', JSON.stringify({ success: 'true', token: 'untrusted-token' })],
    ['invalid JSON', '<html>普通收藏列表</html>']
  ])('does not POST a favorite cancellation with %s', async (_kind, response) => {
    const fetcher = vi.fn(async (url: string) => htmlResponse(response, 200, url));
    await expect(
      runYaohuoAction({ request: buildYaohuoDeleteFavoriteRequest({ favoriteId: '987' }), fetcher })
    ).rejects.toThrow('无法读取妖火收藏验证信息，请刷新后重试');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://www.yaohuo.me/bbs/favlist.aspx?action=csrftoken&siteid=1000');
  });

  it('does not trust a cancellation token redirected outside yaohuo', async () => {
    const fetcher = vi.fn(async () =>
      htmlResponse(
        JSON.stringify({ success: true, token: 'foreign-token' }),
        200,
        'https://example.com/bbs/favlist.aspx'
      )
    );
    await expect(
      runYaohuoAction({ request: buildYaohuoDeleteFavoriteRequest({ favoriteId: '987' }), fetcher })
    ).rejects.toThrow('无法读取妖火收藏验证信息，请刷新后重试');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not clear the favorite style when original cancellation is rejected', async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
      htmlResponse(
        JSON.stringify(
          init?.method === 'GET'
            ? { success: true, token: 'fresh-favorite-token' }
            : { success: false, code: 'csrf_invalid', message: '删除失败' }
        ),
        200,
        url
      )
    );

    await expect(
      runYaohuoAction({
        request: buildYaohuoDeleteFavoriteRequest({ favoriteId: '987' }),
        fetcher
      })
    ).rejects.toThrow('删除失败');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
  });

  it('reports an unconfirmed favorite removal for a null JSON receipt', async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
      htmlResponse(init?.method === 'GET' ? JSON.stringify({ success: true, token: 'fixture' }) : 'null', 200, url)
    );
    await expect(
      runYaohuoAction({ request: buildYaohuoDeleteFavoriteRequest({ favoriteId: '987' }), fetcher })
    ).rejects.toThrow('取消收藏结果无法确认');
  });

  it.each(['/bbs/', ''])(
    'follows yaohuo reply delete confirmation links with base %j before reporting success',
    async (base) => {
      const fetcher = vi.fn(async (url: string) => {
        if (url.includes('action=go&')) {
          return htmlResponse(
            `
          <html>
            <body>
              论坛回复 删除操作 删除自己回帖扣2倍币和经验
              <a href="${base}book_re_del.aspx?action=godel&amp;reid=32656658&amp;id=1560268&amp;siteid=1000&amp;classid=177&amp;lpage=&amp;page=1&amp;ot=&amp;token=fixed-token">确定删除！</a>
            </body>
          </html>
        `,
            200,
            url
          );
        }
        return htmlResponse('<div class="tip">删除成功</div>', 200, url);
      });

      const result = await runYaohuoAction({
        request: buildYaohuoDeleteReplyRequest({
          expectedTopicId: '1560268',
          deletePath: '/bbs/Book_re_del.aspx?action=go&siteid=1000&classid=177&page=1&reid=32656658&id=1560268'
        }),
        fetcher
      });

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenNthCalledWith(
        2,
        'https://www.yaohuo.me/bbs/book_re_del.aspx?action=godel&reid=32656658&id=1560268&siteid=1000&classid=177&lpage=&page=1&ot=&token=fixed-token',
        expect.objectContaining({
          method: 'GET',
          body: undefined
        })
      );
      expect(result).toMatchObject({ status: 'confirmed', message: '删除成功' });
    }
  );

  it('marks a reply deletion unknown when its confirmation link is missing', async () => {
    const fetcher = vi.fn(async (url: string) =>
      htmlResponse(
        `
      <html><body>
        <div>论坛回复 删除操作</div>
        <button type="submit">确认删除</button>
      </body></html>
    `,
        200,
        url
      )
    );

    const result = await runYaohuoAction({
      request: buildYaohuoDeleteReplyRequest({
        expectedTopicId: '1560268',
        deletePath: '/bbs/Book_re_del.aspx?action=go&siteid=1000&classid=177&page=1&reid=32656658&id=1560268'
      }),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: 'unknown',
      message: '操作结果无法确认，请刷新原帖核对'
    });
  });

  it.each([
    ['another topic', 'id=456&reid=9'],
    ['another reply', 'id=123&reid=10'],
    ['duplicate topic', 'id=123&id=456&reid=9'],
    ['case-varied topic', 'id=123&ID=456&reid=9'],
    ['duplicate reply', 'id=123&reid=9&reid=10'],
    ['case-varied reply', 'id=123&reid=9&REID=10'],
    ['duplicate action', 'id=123&reid=9&action=go'],
    ['case-varied action', 'id=123&reid=9&ACTION=go']
  ])('does not follow a deletion confirmation for %s', async (_target, fields) => {
    const fetcher = vi.fn(async (url: string) =>
      htmlResponse(
        `<a href="/bbs/book_re_del.aspx?action=godel&${fields}&siteid=1000&classid=177&token=fresh-token">确定删除！</a>`,
        200,
        url
      )
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoDeleteReplyRequest({
          expectedTopicId: '123',
          deletePath: '/bbs/book_re_del.aspx?action=go&siteid=1000&classid=177&reid=9&id=123'
        }),
        fetcher
      })
    ).resolves.toEqual({ status: 'unknown', message: '操作结果无法确认，请刷新原帖核对' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_re_del.aspx?action=go&siteid=1000&classid=177&reid=9&id=123',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it.each([
    [
      'reply deletion',
      buildYaohuoDeleteReplyRequest({
        expectedTopicId: '123',
        deletePath: '/bbs/book_re_del.aspx?action=godel&siteid=1000&classid=177&reid=9&id=123'
      })
    ],
    ['vote', buildYaohuoVoteRequest({ topicId: '123', classId: '177', voteId: '7' })]
  ])('does not confirm %s from an inconclusive action notice', async (_action, request) => {
    for (const message of [
      '页面已过期，请刷新后重试',
      '操作太频繁，请稍后再试',
      '请先输入验证码',
      '请求处理中',
      '操作没有成功',
      '成功后才能返回',
      '删除成功了吗',
      '投票成功后才能查看结果'
    ]) {
      const fetcher = voteFetcher(`<div class="tip">${message}</div>`);
      await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({ status: 'unknown', message });
      expect(fetcher).toHaveBeenCalledTimes(request.method === 'POST' ? 2 : 1);
    }
  });

  it.each([
    [
      'reply deletion',
      buildYaohuoDeleteReplyRequest({
        expectedTopicId: '123',
        deletePath: '/bbs/book_re_del.aspx?action=godel&siteid=1000&classid=177&reid=9&id=123'
      }),
      '删除成功！ 跳转中...返回',
      '投票成功'
    ],
    ['vote', buildYaohuoVoteRequest({ topicId: '123', classId: '177', voteId: '7' }), '投票成功', '删除成功']
  ])('confirms %s only from its own completion notice', async (_action, request, success, otherAction) => {
    const fetcher = voteFetcher(`<div class="tip">${success}</div>`);
    await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({ status: 'confirmed', message: success });
    await expect(
      runYaohuoAction({
        request,
        fetcher: voteFetcher(`<div class="tip">${otherAction}</div>`)
      })
    ).resolves.toEqual({ status: 'unknown', message: otherAction });
  });

  it('reads fresh vote metadata before posting all chosen options exactly once', async () => {
    let reads = 0;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.endsWith('/bbs-123.html')) {
        return htmlResponse(voteContainer(`fresh-vote-token-${++reads}`), 200, url);
      }
      const body = new URLSearchParams(String(init?.body));
      return htmlResponse(
        `<div class="tip">${reads > 0 && body.get('__CSRFToken') === `fresh-vote-token-${reads}` ? '投票成功' : '投票失败'}</div>`,
        200,
        url
      );
    });
    const request = buildYaohuoVoteRequest({ topicId: '123', classId: '177', voteIds: ['7', '8'] });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({
        status: 'confirmed',
        message: '投票成功'
      });
      expect(fetcher.mock.calls.at(-2)).toEqual([
        'https://www.yaohuo.me/bbs-123.html',
        expect.objectContaining({ method: 'GET', body: undefined })
      ]);
      const [url, init] = fetcher.mock.calls.at(-1)!;
      expect(url).toBe('https://www.yaohuo.me/bbs/book_view_toVote.aspx');
      expect(init).toMatchObject({
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }
      });
      const body = new URLSearchParams(String(init?.body));
      expect(body.getAll('vid')).toEqual(['7', '8']);
      expect(Object.fromEntries(body)).toMatchObject({
        __CSRFToken: `fresh-vote-token-${attempt}`,
        siteid: '1000',
        classid: '177',
        id: '123',
        vpage: '1',
        lpage: '1'
      });
    }
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['already voted', `<body data-has-voted="true">${voteContainer()}</body>`],
    ['disabled choice', voteContainer().replace('data-vid="7"', 'data-vid="7" disabled')],
    ['missing token', voteContainer('')],
    [
      'foreign action',
      voteContainer().replace('/bbs/book_view_toVote.aspx', 'https://example.com/bbs/book_view_toVote.aspx')
    ],
    ['another action', voteContainer().replace('book_view_toVote.aspx', 'book_re.aspx')],
    ['another topic', voteContainer().replaceAll('data-id="123"', 'data-id="456"')],
    ['another site', voteContainer().replaceAll('data-siteid="1000"', 'data-siteid="2000"')],
    ['another choice', voteContainer().replace('data-vid="7"', 'data-vid="9"')],
    ['another category', voteContainer().replaceAll('data-siteid="1000"', 'data-siteid="1000" data-classid="213"')],
    ['ambiguous container', voteContainer() + voteContainer()]
  ])('does not POST a vote with %s', async (_kind, html) => {
    const fetcher = vi.fn(async (url: string) => htmlResponse(html, 200, url));
    await expect(
      runYaohuoAction({ request: buildYaohuoVoteRequest({ topicId: '123', classId: '177', voteId: '7' }), fetcher })
    ).rejects.toThrow('无法读取妖火投票验证信息，请刷新后重试');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://www.yaohuo.me/bbs-123.html');
  });

  it('does not POST a vote after the topic read redirects outside yaohuo', async () => {
    const fetcher = vi.fn(async () => htmlResponse(voteContainer(), 200, 'https://example.com/bbs-123.html'));
    await expect(
      runYaohuoAction({ request: buildYaohuoVoteRequest({ topicId: '123', classId: '177', voteId: '7' }), fetcher })
    ).rejects.toThrow('无法读取妖火投票验证信息，请刷新后重试');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('still posts an enabled choice when another option is disabled', async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
      htmlResponse(
        init?.method === 'GET'
          ? voteContainer().replace('data-vid="8"', 'data-vid="8" disabled')
          : '<div class="tip">投票成功</div>',
        200,
        url
      )
    );
    await expect(
      runYaohuoAction({ request: buildYaohuoVoteRequest({ topicId: '123', classId: '177', voteId: '7' }), fetcher })
    ).resolves.toEqual({ status: 'confirmed', message: '投票成功' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not report long full pages without a tip as submitted', async () => {
    const fetcher = favoriteFetcher(() =>
      htmlResponse(`
      <html>
        <head><title>妖火论坛</title></head>
        <body>
          <div class="content">这里是完整论坛页面，不是操作结果提示。页面内容很长，可能是操作失败后返回的普通页面。</div>
          <div>请回到帖子页面检查实际状态，避免把失败误认为成功。</div>
          <div>这些导航、页脚、公告和列表内容都不应该被当成操作成功提示。</div>
        </body>
      </html>
    `)
    );

    const result = await runYaohuoAction({
      request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
      fetcher
    });

    expect(result).toMatchObject({
      status: 'unknown',
      message: '操作结果无法确认，请刷新原帖核对'
    });
  });

  it('does not treat a cross-origin favorites path as a successful favorite', async () => {
    const fetcher = favoriteFetcher(() =>
      htmlResponse(
        `
      <html><body>
        <div>这是其他来源返回的完整收藏夹页面，路径相同也不能作为妖火收藏成功的证据。</div>
        <div>页面包含足够多的导航、列表和页脚文字，必须继续保持结果不确定。</div>
        <div>不能因为最终路径名字相同就把外站页面当作妖火的成功跳转。</div>
      </body></html>
    `,
        200,
        'https://example.com/bbs/favlist.aspx'
      )
    );

    const result = await runYaohuoAction({
      request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
      fetcher
    });

    expect(result).toMatchObject({
      status: 'unknown',
      message: '操作结果无法确认，请刷新原帖核对'
    });
  });

  it.each([
    ['评论成功', '<html>评论成功</html>'],
    [
      '回复成功！ 获得妖晶:30，获得经验:0 跳转中...返回',
      '<div class="tip"><strong>回复成功！</strong> 获得妖晶:30，获得经验:0 <span>跳转中...</span><a>返回</a></div>'
    ]
  ])('confirms the original reply success response: %s', async (message, html) => {
    const fetcher = replyFetcher(html);

    const result = await runYaohuoAction({
      request: buildYaohuoReplyRequest({
        topicId: '123',
        classId: '177',
        content: '谢谢分享'
      }),
      fetcher
    });

    expect(result).toMatchObject({ status: 'confirmed', message });
  });

  it.each([
    ['empty', '<html></html>'],
    ['unrecognized short', '<html>请求处理中</html>'],
    ['ambiguous success wording', '<html>评论成功了吗</html>']
  ])('marks %s action text unknown without a success oracle', async (_kind, html) => {
    const fetcher = replyFetcher(html);

    const result = await runYaohuoAction({
      request: buildYaohuoReplyRequest({
        topicId: '123',
        classId: '177',
        content: '谢谢分享'
      }),
      fetcher
    });

    expect(result).toEqual({
      status: 'unknown',
      message: '操作结果无法确认，请刷新原帖核对'
    });
  });

  it('rejects short yaohuo failure tips', async () => {
    const reply = buildYaohuoReplyRequest({ topicId: '123', classId: '177', content: '示例' });
    await expect(
      runYaohuoAction({ request: reply, fetcher: replyFetcher('<div class="tip">余额不足</div>') })
    ).rejects.toMatchObject({ message: '余额不足', serverRejected: true });
    const deletion = buildYaohuoDeleteReplyRequest({
      expectedTopicId: '123',
      deletePath: '/bbs/book_re_del.aspx?action=go&id=123&reid=8&classid=177'
    });
    const noConfirmation = vi.fn(async () => htmlResponse('<div class="tip">权限不足</div>'));
    await expect(runYaohuoAction({ request: deletion, fetcher: noConfirmation })).rejects.toMatchObject({
      message: '权限不足',
      serverRejected: true
    });
    expect(noConfirmation).toHaveBeenCalledTimes(1);
    const failedReplyFetcher = replyFetcher('<div class="tip">评论失败</div>');
    await expect(
      runYaohuoAction({
        request: buildYaohuoReplyRequest({
          topicId: '123',
          classId: '177',
          content: '谢谢分享'
        }),
        fetcher: failedReplyFetcher
      })
    ).rejects.toThrow('评论失败');

    const deniedFavoriteFetcher = favoriteFetcher(() =>
      htmlResponse('<html>权限不足</html>', 200, 'https://www.yaohuo.me/bbs/Share.aspx?id=123')
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: deniedFavoriteFetcher
      })
    ).rejects.toThrow('权限不足');
  });

  it('rejects long yaohuo failure tips before shortening the message', async () => {
    const fetcher = replyFetcher(`
      <div class="tip">
        评论失败，当前内容未能提交。请检查当前账号状态、帖子权限、重复提交限制和内容格式后再试，
        这段失败提示超过八十个字，不能因为过长就被当成操作已提交，也不能隐藏原始失败原因。
      </div>
    `);

    await expect(
      runYaohuoAction({
        request: buildYaohuoReplyRequest({
          topicId: '123',
          classId: '177',
          content: '谢谢分享'
        }),
        fetcher
      })
    ).rejects.toThrow('评论失败');
  });

  it('rejects yaohuo failure text inside nested tip markup', async () => {
    const fetcher = favoriteFetcher(() =>
      htmlResponse(
        '<div class="tip"><span>提示</span>权限不足</div>',
        200,
        'https://www.yaohuo.me/bbs/Share.aspx?id=123'
      )
    );

    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher
      })
    ).rejects.toThrow('权限不足');
  });

  it('times out stuck yaohuo write requests', async () => {
    const stuckFetcher = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        })
    );

    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: stuckFetcher,
        timeoutMs: 1
      })
    ).rejects.toThrow('请求超时，请稍后重试');
  });

  it('surfaces login and captcha pages as a relogin flow', async () => {
    const loginFetcher = vi.fn(async () =>
      htmlResponse(
        `
      <script src="/NetCSS/CSS/Login/Gocaptcha/gocaptcha.global.js"></script>
      <form name="login" method="post">
        <input id="logname" name="logname" />
        <input id="password" name="logpass" type="password" />
      </form>
    `,
        200,
        'https://www.yaohuo.me/waplogin.aspx?siteid=1000'
      )
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: loginFetcher
      })
    ).rejects.toMatchObject({
      loginRequired: true,
      reason: 'expired'
    });

    const captchaFetcher = vi.fn(async () =>
      htmlResponse('<script>window.CAPTCHA_CONFIG={}</script><div>访问验证</div>')
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: captchaFetcher
      })
    ).rejects.toMatchObject({
      loginRequired: true,
      reason: 'verification'
    });
  });

  it('submits live form.fav-form via POST /bbs/Share.aspx?format=json with __CSRFToken and parses favId / REPEAT / CSRF_EXPIRED', async () => {
    const topicHtml = `
      <div class="content">[标题] 测试</div>
      <form class="fav-form" action="/bbs/Share.aspx" method="POST">
        <input type="hidden" name="__CSRFToken" value="live-fav-csrf-token" />
        <input type="hidden" name="action" value="fav" />
        <input type="hidden" name="siteid" value="1000" />
        <input type="hidden" name="classid" value="177" />
        <input type="hidden" name="id" value="123" />
        <button type="submit">收藏</button>
      </form>
      ${replyForm()}
    `;
    const jsonResp = (payload: unknown, url = 'https://www.yaohuo.me/bbs/Share.aspx?format=json') => {
      const response = new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      });
      Object.defineProperty(response, 'url', { value: url });
      return response;
    };
    const okFetcher = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'GET'
        ? htmlResponse(topicHtml, 200, url)
        : jsonResp({ ok: true, code: 'OK', message: '收藏成功', data: { favId: 987, token: 'next-tok' } })
    );
    const okResult = await runYaohuoAction({
      request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
      fetcher: okFetcher
    });
    expect(okResult).toEqual({ status: 'confirmed', message: '收藏成功', favoriteId: 987 });
    const [postUrl, postInit] = okFetcher.mock.calls[1]!;
    expect(postUrl).toBe('https://www.yaohuo.me/bbs/Share.aspx?format=json');
    expect(postInit?.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(postInit?.body)))).toEqual({
      __CSRFToken: 'live-fav-csrf-token',
      action: 'fav',
      siteid: '1000',
      classid: '177',
      id: '123'
    });

    const repeatFetcher = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'GET'
        ? htmlResponse(topicHtml, 200, url)
        : jsonResp({ ok: true, code: 'REPEAT', message: '已收藏过此贴', data: { favId: '987' } })
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: repeatFetcher
      })
    ).resolves.toEqual({ status: 'confirmed', message: '已收藏过此贴', favoriteId: 987 });

    const expiredFetcher = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'GET'
        ? htmlResponse(topicHtml, 200, url)
        : jsonResp({ ok: false, code: 'CSRF_EXPIRED', message: '页面已过期' })
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: expiredFetcher
      })
    ).rejects.toMatchObject({ serverRejected: true });

    const needLoginFetcher = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'GET'
        ? htmlResponse(topicHtml, 200, url)
        : jsonResp({ ok: false, code: 'NEED_LOGIN', message: '请先登录' })
    );
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '123', classId: '177' }),
        fetcher: needLoginFetcher
      })
    ).rejects.toMatchObject({ loginRequired: true, reason: 'expired' });
  });

  it.each([true, false])(
    'sends the topic author checkbox for a directed reply when checked: %s',
    async (notifyTopicAuthor) => {
      const liveDirectedForm = `
      <form class="custom-form" action="/bbs/book_re.aspx?siteid=1000&amp;classid=177&amp;id=123" method="POST">
        <input type="hidden" name="__CSRFToken" value="live-reply-token" />
        <input type="hidden" name="action" value="add" />
        <input type="hidden" name="id" value="123" />
        <input type="hidden" name="siteid" value="1000" />
        <input type="hidden" name="lpage" value="" />
        <input type="hidden" name="classid" value="177" />
        <input type="hidden" name="reply" value="11" />
        <input type="hidden" name="touserid" value="22" />
        <input type="hidden" name="view" value="book_re" />
        <input type="hidden" name="ot" value="0" />
        <select name="sendmsg2"><option value="1" selected>通知对方</option><option value="0">不予通知</option></select>
        <label><input name="sendmsg" type="checkbox" value="1" />通知楼主</label>
        <textarea name="content"></textarea>
        <input type="submit" name="g" value="快速回复" />
      </form>
    `;
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return htmlResponse('<div class="tip">评论成功</div>', 200, url);
        if (url.endsWith('/bbs-123.html')) return htmlResponse(replyForm('quick-tok'), 200, url);
        if (new URL(url).searchParams.has('tofloor'))
          return htmlResponse(
            '<a class="replyicon" href="/bbs/book_re.aspx?siteid=1000&classid=177&reply=11&id=123&touserid=22&ot=0">回</a>',
            200,
            url
          );
        return htmlResponse(liveDirectedForm, 200, url);
      });
      const request = buildYaohuoReplyRequest({
        topicId: '123',
        classId: '177',
        content: '第一行\n$(foo)',
        face: '淡定.gif',
        replyFloor: 11,
        toUserId: 22,
        notifyTopicAuthor
      });
      await expect(runYaohuoAction({ request, fetcher })).resolves.toEqual({
        status: 'confirmed',
        message: '评论成功'
      });
      const postBody = new URLSearchParams(String(fetcher.mock.calls.at(-1)?.[1]?.body));
      expect(postBody.getAll('sendmsg')).toEqual(notifyTopicAuthor ? ['1'] : []);
      expect(postBody.getAll('sendmsg2')).toEqual(['1']);
      expect(postBody.get('face')).toBe('淡定.gif');
      expect(postBody.get('g')).toBe('快速回复');
      expect(postBody.get('content')).toBe('第一行[br]$ (foo)');
      expect(postBody.has('sid')).toBe(false);

      const deleteReq = buildYaohuoDeleteReplyRequest({
        expectedTopicId: '123',
        deletePath: '/bbs/book_re_del.aspx?action=go&id=123&reid=8&classid=177&sid=leaked'
      });
      expect(new URLSearchParams(deleteReq.path.split('?')[1] || '').has('sid')).toBe(false);

      const captchaFetcher = vi.fn(async (url: string, _init?: RequestInit) =>
        htmlResponse(`<script>window.REQUIRES_CAPTCHA = true;</script>${replyForm('tok')}`, 200, url)
      );
      await expect(
        runYaohuoAction({
          request: buildYaohuoReplyRequest({ topicId: '123', classId: '177', content: '正文' }),
          fetcher: captchaFetcher
        })
      ).rejects.toMatchObject({ loginRequired: true, reason: 'verification' });
      expect(captchaFetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    }
  );

  it('reconciles missing data.favId from /bbs/favlist.aspx after live Share.aspx?format=json ok:true, and fails closed if unconfirmed', async () => {
    const topicHtml = `
      <div class="content">[标题] 实测主题标题</div>
      <form class="fav-form" action="/bbs/Share.aspx" method="POST">
        <input type="hidden" name="__CSRFToken" value="live-fav-csrf-token" />
        <input type="hidden" name="action" value="fav" />
        <input type="hidden" name="siteid" value="1000" />
        <input type="hidden" name="classid" value="177" />
        <input type="hidden" name="id" value="1615469" />
        <button type="submit">收藏</button>
      </form>
      <form action="/bbs/book_re.aspx" method="post">
        <input name="id" value="1615469" type="hidden" />
        <input name="classid" value="177" type="hidden" />
        <textarea name="content"></textarea>
      </form>
    `;
    const favListHtml = `
      <title>我的收藏</title>
      <div class="modern-list-item">
        <a href="/bbs-1615469.html">实测主题标题</a>
        <button data-fav-id="1456999">置顶</button>
        <button data-fav-id="1456999">移动</button>
        <button data-fav-id="1456999">删除</button>
      </div>
    `;
    const jsonResp = (payload: unknown) => {
      const response = new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      });
      Object.defineProperty(response, 'url', { value: 'https://www.yaohuo.me/bbs/Share.aspx?format=json' });
      return response;
    };

    const reconciledFetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonResp({ ok: true, code: 'OK', message: '已收藏', data: { token: 'next-tok-36' } });
      }
      if (url.includes('/bbs/favlist.aspx')) return htmlResponse(favListHtml, 200, url);
      return htmlResponse(topicHtml, 200, url);
    });
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '1615469', classId: '177' }),
        fetcher: reconciledFetcher
      })
    ).resolves.toEqual({ status: 'confirmed', message: '已收藏', favoriteId: 1456999 });
    expect(reconciledFetcher.mock.calls.map(([u]) => new URL(u).pathname)).toEqual([
      '/bbs-1615469.html',
      '/bbs/Share.aspx',
      '/bbs/favlist.aspx'
    ]);

    const fallbackFetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonResp({ ok: true, code: 'OK', message: '已收藏', data: { token: 'next-tok-36' } });
      }
      const parsed = new URL(url);
      if (parsed.pathname === '/bbs/favlist.aspx' && parsed.searchParams.has('key')) {
        return htmlResponse('<title>我的收藏</title><div class="modern-empty">暂无收藏</div>', 200, url);
      }
      if (parsed.pathname === '/bbs/favlist.aspx') {
        return htmlResponse(favListHtml, 200, url);
      }
      return htmlResponse(topicHtml, 200, url);
    });
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '1615469', classId: '177' }),
        fetcher: fallbackFetcher
      })
    ).resolves.toEqual({ status: 'confirmed', message: '已收藏', favoriteId: 1456999 });

    const unconfirmedFetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonResp({ ok: true, code: 'OK', message: '已收藏', data: { token: 'next-tok-36' } });
      }
      if (url.includes('/bbs/favlist.aspx')) {
        return htmlResponse('<title>我的收藏</title><div class="modern-empty">暂无收藏</div>', 200, url);
      }
      return htmlResponse(topicHtml, 200, url);
    });
    await expect(
      runYaohuoAction({
        request: buildYaohuoFavoriteRequest({ topicId: '1615469', classId: '177' }),
        fetcher: unconfirmedFetcher
      })
    ).resolves.toEqual({ status: 'unknown', message: '操作结果无法确认，请刷新原帖核对' });
  });

  it('rejects ajax PM reply CSRFERR definitively as serverRejected instead of unknown', async () => {
    const fetcher = vi.fn(async (url: string) => htmlResponse('CSRFERR', 200, url));
    await expect(
      runYaohuoAction({
        request: buildYaohuoMessageReplyRequest({
          content: '收到',
          fields: { action: 'gomod', toid: '14030449', touseridlist: '33126' },
          ajax: true
        }),
        fetcher
      })
    ).rejects.toMatchObject({ serverRejected: true, message: expect.stringContaining('验证已过期') });
  });
});
