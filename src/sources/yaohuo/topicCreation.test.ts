import { formFields } from '../../../tests/helpers/formFields';
import { describe, expect, it, vi } from 'vitest';
import { withCapturedDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { captureYaohuoFileParts } from '../../../tests/helpers/yaohuoFileParts';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';
import { emptyTopicDraft, type CreateTopicInput, type YaohuoTopicKind } from '@/domain/forum/topicComposer';
import { uploadTransportFromInit } from '@/platform/network/request';
import { createYaohuoTopic, loadYaohuoTopicCreationContext } from './topicCreation';

const paths: Record<YaohuoTopicKind, string> = {
  normal: 'book_view_add',
  gift: 'book_view_sendmoney',
  poll: 'book_view_addvote',
  resources: 'book_view_addurl',
  files: 'book_view_addfile'
};
function input(kind: YaohuoTopicKind = 'normal'): CreateTopicInput {
  return {
    draft: {
      ...emptyTopicDraft('yaohuo', 'one'),
      source: 'yaohuo',
      title: '合法发帖标题',
      categoryId: '213',
      kind,
      reward: '1000',
      gift: { total: '2000', perPerson: '200' },
      poll: { options: ['甲', '乙', '丙'], giftEnabled: true, total: '3000', perPerson: '300' },
      resources: [
        { title: '资源一', url: 'https://example.com/a', size: '1MB', extension: 'zip', description: '备注一' },
        { title: '资源二', url: 'https://example.com/b', size: '', extension: '', description: '' }
      ],
      attachments: [
        {
          id: 'one',
          uri: 'file:///cache/test.zip',
          name: 'test.zip',
          mimeType: 'application/zip',
          size: 20,
          kind: 'yaohuo-file',
          status: 'queued',
          description: '文件说明'
        }
      ]
    },
    body: '合法正文第一行\n合法正文第二行超过字数限制'
  };
}
function form(kind: YaohuoTopicKind, action = `/bbs/${paths[kind]}.aspx`, categoryId = '213') {
  return `<form name="f" method="post" action="${action}" data-submit-guard="true" ${kind === 'files' ? 'enctype="multipart/form-data"' : ''}>
    <input type="hidden" name="__CSRFToken" value="fresh-token" />
    <input name="action" type="hidden" value="gomod"><input name="classid" type="hidden" value="${categoryId}">
    <input name="siteid" type="hidden" value="1000">
    <input name="book_title" minlength="5" maxlength="25" required><textarea name="book_content" minlength="15" required></textarea>
    ${kind === 'normal' ? '<input type="number" name="sendmoney" min="1000" maxlength="8">' : '<input type="hidden" name="page" value="">'}
    ${kind === 'gift' || kind === 'poll' ? '<input name="freerule1" type="hidden" value="0"><input name="freemoney" type="number"><input name="freerule2" type="number">' : ''}
    ${kind === 'files' ? '<input name="request_id" type="hidden" value="request-once"><input type="file" accept=".zip,.png" multiple>' : ''}
    <button type="submit" name="g" id="submitBtn">发表新帖</button></form>`;
}

describe('Yaohuo topic creation', () => {
  it('distinguishes a file post redirect to the real login page from an unverified destination without resending', async () => {
    for (const [location, login] of [
      ['/waplogin.aspx?siteid=1000', true],
      ['/bbs-12.html', false]
    ] as const) {
      const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'GET'
          ? new Response(form('files'))
          : new Response('<div class="tip">发布失败</div>', { status: 303, headers: { location } })
      );
      const result = await createYaohuoTopic({ input: input('files'), fetcher, userAgent: 'test' });
      expect(result.status).toBe('unknown');
      expect(result.message.includes('登录')).toBe(login);
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
      expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('cache-control')).toBe('no-cache, no-store');
    }
  });
  it('discovers posting categories from the quick-post directory before opening a category form', async () => {
    const categories = [
      { id: '177', name: '版块甲' },
      { id: '213', name: '版块乙' }
    ];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      if (url === 'https://www.yaohuo.me/wapindex.aspx?classid=206')
        return new Response(
          '<title>快速发帖</title>' +
            categories.map(({ id, name }) => `<a href="/bbs/book_view_add.aspx?classid=${id}">${name}</a>`).join('') +
            '<a href="/bbs/book_view_add.aspx?classid=177">重复入口</a>' +
            '<a href="/bbs/book_list.aspx?classid=2">浏览版块</a>' +
            '<a href="https://evil.test/bbs/book_view_add.aspx?classid=1">外站</a>'
        );
      if (url.includes('book_view_addurl'))
        return new Response(
          form('resources', undefined, '177') + '<a href="/bbs/book_view_addfile.aspx?classid=177">本地上传</a>'
        );
      if (url.includes('book_view_addfile')) return new Response(form('files', undefined, '177'));
      return new Response(
        form('normal', undefined, '177') +
          ['gift', 'poll', 'resources']
            .map((kind) => `<a href="/bbs/${paths[kind as YaohuoTopicKind]}.aspx?classid=177">类型</a>`)
            .join('')
      );
    });
    expect(await loadYaohuoTopicCreationContext({ fetcher, userAgent: 'test' })).toMatchObject({
      categories,
      kinds: ['normal', 'gift', 'poll', 'resources', 'files'],
      allowedFileExtensions: ['zip', 'png'],
      titleMin: 5,
      titleMax: 25,
      bodyMin: 15
    });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname + new URL(url).search)).toEqual([
      '/wapindex.aspx?classid=206',
      '/bbs/book_view_add.aspx?classid=177',
      '/bbs/book_view_addurl.aspx?classid=177&num=1',
      '/bbs/book_view_addfile.aspx?classid=177'
    ]);
  });

  it('submits the normal form as sent by SubmitGuard, with the current board and exact UTF-8 UBB text', async () => {
    const data = input();
    if (data.draft.source !== 'yaohuo') throw new Error('Expected Yaohuo');
    data.draft.reward = '';
    data.body = '中文 & + = % 😊\n[b]正文加粗[/b]\r\n第二行';
    const fetcher = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(init?.method === 'GET' ? form('normal') : '<div class="tip">发表成功！</div>')
    );
    await createYaohuoTopic({ input: data, fetcher, userAgent: 'test' });
    const [url, request] = fetcher.mock.calls[1]!;
    expect(url).toBe('https://www.yaohuo.me/bbs/book_view_add.aspx');
    expect(request).toMatchObject({
      method: 'POST',
      credentials: 'include',
      headers: {
        origin: 'https://www.yaohuo.me',
        referer: url + '?classid=213',
        'content-type': 'application/x-www-form-urlencoded'
      }
    });
    expect(formFields(request?.body)).toEqual({
      __CSRFToken: 'fresh-token',
      action: 'gomod',
      classid: '213',
      siteid: '1000',
      book_title: '合法发帖标题',
      book_content: '中文 & + = % 😊\r\n[b]正文加粗[/b]\r\n第二行',
      sendmoney: ''
    });
  });

  it('submits once for identical posting forms alongside an unrelated board', async () => {
    const requested = form('normal');
    const forms = form('normal', undefined, '177') + requested + requested;
    const fetcher = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(init?.method === 'GET' ? forms : '<div class="tip">发表成功！</div>')
    );
    await expect(createYaohuoTopic({ input: input(), fetcher, userAgent: 'test' })).resolves.toMatchObject({
      status: 'posted'
    });
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
    expect(new URLSearchParams(String(fetcher.mock.calls[1]?.[1]?.body)).get('classid')).toBe('213');
  });

  it('does not dispatch a publication with a missing or ambiguous form identity', async () => {
    for (const html of [
      form('normal').replace('fresh-token', ''),
      form('normal').replace('name="action"', 'disabled name="action"'),
      form('normal').replace('</form>', '<input type="hidden" name="classid" value="777"></form>'),
      form('normal') + form('normal').replace('fresh-token', 'other-token'),
      form('normal').replace('data-submit-guard="true"', '').replace('name="g"', 'name="classid" value="177"'),
      form('normal', '/bbs/book_view_add.aspx?classid=777'),
      form('files').replace('request-once', '')
    ]) {
      const fetcher = vi.fn(async () => new Response(html));
      await expect(
        createYaohuoTopic({ input: input(html.includes('addfile') ? 'files' : 'normal'), fetcher, userAgent: 'test' })
      ).rejects.toThrow('表单');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['normal', 'gift', 'poll', 'resources'] as const)(
    'refreshes the %s form and sends only active fields, retaining repeated names',
    async (kind) => {
      const fetcher = vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Response(
            init?.method === 'GET' ? form(kind) : '<div class="tip">发表成功！<a href="/bbs-12.html">查看帖子</a></div>'
          )
      );
      expect(await createYaohuoTopic({ input: input(kind), fetcher, userAgent: 'test' })).toMatchObject({
        status: 'posted',
        topic: { id: '12' }
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      const [url, init] = fetcher.mock.calls[1]!;
      expect(url).toBe(`https://www.yaohuo.me/bbs/${paths[kind]}.aspx`);
      expect(uploadTransportFromInit(init)).toBeUndefined();
      const fields = new URLSearchParams(String(init?.body));
      expect(fields.has('g')).toBe(false);
      expect(fields.get('__CSRFToken')).toBe('fresh-token');
      expect(fields.get('book_content')).toContain('\r\n');
      expect(fields.get('classid')).toBe('213');
      expect(fields.has('book_file')).toBe(false);
      expect(fields.getAll('sendmoney')).toEqual(kind === 'normal' ? ['1000'] : []);
      if (kind !== 'poll') expect(fields.has('vote')).toBe(false);
      if (kind !== 'resources') expect([...fields.keys()].filter((name) => name.startsWith('file_'))).toEqual([]);
      if (kind === 'normal' || kind === 'resources') {
        expect(fields.has('freemoney')).toBe(false);
        expect(fields.has('freerule2')).toBe(false);
      }
      if (kind === 'gift') {
        expect(fields.get('freemoney')).toBe('2000');
        expect(fields.get('freerule2')).toBe('200');
      }
      if (kind === 'poll') {
        expect(fields.getAll('vote')).toEqual(['甲', '乙', '丙']);
        expect(fields.get('freemoney')).toBe('3000');
        expect(fields.get('freerule2')).toBe('300');
        expect(fields.get('num')).toBe('3');
      }
      if (kind === 'resources') {
        expect(fields.getAll('file_title')).toEqual(['资源一', '资源二']);
        expect(fields.getAll('file_url')).toEqual(['https://example.com/a', 'https://example.com/b']);
        expect(fields.getAll('file_size')).toEqual(['1MB', '']);
        expect(fields.getAll('file_ext')).toEqual(['zip', '']);
        expect(fields.getAll('file_info')).toEqual(['备注一', '']);
        expect(fields.get('num')).toBe('2');
      }
    }
  );

  it('keeps both optional gift inputs empty on a poll without a gift', async () => {
    const data = input('poll');
    if (data.draft.source !== 'yaohuo') throw new Error('Expected Yaohuo');
    data.draft.poll.giftEnabled = false;
    const fetcher = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(init?.method === 'GET' ? form('poll') : '<div class="tip">发表成功！</div>')
    );
    await createYaohuoTopic({ input: data, fetcher, userAgent: 'test' });
    const fields = new URLSearchParams(String(fetcher.mock.calls[1]![1]?.body));
    expect(fields.get('freemoney')).toBe('');
    expect(fields.get('freerule2')).toBe('');
  });

  it('uploads files only with final multipart publication and preserves per-file descriptions', async () => {
    const fileParts = captureYaohuoFileParts();
    const publication = input('files');
    publication.draft.attachments.push({
      id: 'two',
      uri: 'file:///cache/photo.png',
      name: 'photo.png',
      mimeType: 'image/png',
      size: 30,
      kind: 'yaohuo-file',
      status: 'queued',
      description: '图片说明'
    });
    const fetcher = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(init?.method === 'GET' ? form('files') : '<div class="tip">发表成功！</div>')
    );
    expect(await createYaohuoTopic({ input: publication, fetcher, userAgent: 'test' })).toHaveProperty(
      'status',
      'posted'
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    const init = fetcher.mock.calls[1]![1];
    expect(uploadTransportFromInit(fetcher.mock.calls[0]![1])).toBeUndefined();
    expect(uploadTransportFromInit(init)).toBeDefined();
    expect(init?.body).toBeInstanceOf(FormData);
    expect(new Headers(init?.headers).has('content-type')).toBe(false);
    const fields = init?.body as FormData;
    expect(fileParts(fields)).toEqual([
      ['book_file', { uri: 'file:///cache/test.zip', name: 'test.zip', type: 'application/zip' }],
      ['book_file_info', '文件说明'],
      ['book_file', { uri: 'file:///cache/photo.png', name: 'photo.png', type: 'image/png' }],
      ['book_file_info', '图片说明']
    ]);
    expect(fields.getAll('book_file')).toHaveLength(2);
    expect(fields.getAll('book_file_info')).toEqual(['文件说明', '图片说明']);
    expect(fields.get('request_id')).toBe('request-once');
    expect(fields.get('num')).toBe('2');
  });

  it.each(['GET', 'POST'])('cancels while reading the publication %s response body', async (method) => {
    const controller = new AbortController();
    const body = deferredTextResponse();
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === method ? body.response : new Response(form('normal'))
    );
    const result = createYaohuoTopic({ input: input(), userAgent: 'test', fetcher, signal: controller.signal });
    await body.reading;
    controller.abort();
    body.release('<div class="tip">发表成功！</div>');
    await expect(result).rejects.toMatchObject({ name: 'RequestCanceledError' });
    expect(fetcher).toHaveBeenCalledTimes(method === 'GET' ? 1 : 2);
  });

  it.each([
    ['<a href="/bbs-12.html">其他帖子</a>', 'unknown'],
    ['<title>访问验证</title><input name="captcha">', 'unknown'],
    ['<p>身份失效了，请重新登录网站</p>', 'unknown'],
    ['<div class="tip">妖晶不足</div>', 'rejected'],
    ['<div class="tip">操作失败，妖晶不足</div>', 'rejected'],
    ['<div class="tip">服务器错误</div>', 'unknown'],
    ['操作失败', 'unknown'],
    ['<div class="tip">发表成功！<a href="/bbs-12.html?classid=177">查看帖子</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="/bbs-12.html?classid=177">返回</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="/bbs-12.html?id=34">查看帖子</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="/bbs-12.html?id=34">返回</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="/bbs/book_view.aspx?id=12&amp;ID=34">返回</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="https://example.org/bbs-12.html">返回</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="/bbs-12.html?classid=213&amp;CLASSID=177">查看帖子</a></div>', 'unknown'],
    ['<div class="tip">发表成功！<a href="/">返回</a></div>', 'posted'],
    ['<div class="tip">发表成功！<a href="/help.aspx?id=1">返回</a></div>', 'posted'],
    ['<div class="tip">发表成功！<a href="/bbs-12.html?id=12">返回</a></div>', 'posted'],
    ['发表成功！', 'posted'],
    ['<div class="quote"><div class="tip">发表成功！</div></div>', 'unknown'],
    ['<div class="post-content">发表成功！</div>', 'unknown'],
    ['<div class="tip"><span class="quote">发表成功！</span></div>', 'unknown'],
    ['<div class="tip">发表成功！</div><div class="tip">余额不足</div>', 'unknown'],
    ['<div class="tip">发表成功，但发生错误，等待审核</div>', 'unknown'],
    ['<div class="tip">发表成功，但处理失败，等待审核</div>', 'unknown'],
    ['<div class="tip">发布成功，请勿重复提交</div>', 'unknown'],
    ['<div class="tip">发表成功，等待审核</div>', 'enqueued'],
    ['<div class="tip">发表成功，等待审核<a href="/help.aspx?id=1">审核说明</a></div>', 'enqueued'],
    ['<div class="tip">发表成功，等待审核<a href="/bbs-12.html?classid=213">返回</a></div>', 'enqueued'],
    ['<div class="tip">发表成功，等待审核<a href="/bbs-12.html?classid=177">返回</a></div>', 'unknown'],
    ['<div class="tip">发表成功，等待审核<a href="/bbs-12.html?id=34">查看帖子</a></div>', 'unknown']
  ])('classifies submission response %s as %s', async (html, status) => {
    const fetcher = vi.fn(
      async (_url: string, init?: RequestInit) => new Response(init?.method === 'GET' ? form('normal') : html)
    );
    expect(await createYaohuoTopic({ input: input(), fetcher, userAgent: 'test' })).toHaveProperty('status', status);
  });

  it('opens the posted topic from the standalone tea house receipt without confusing the draft notice with success', async () => {
    const data = input();
    data.draft.categoryId = '177';
    const receipt = `<head><title>发表新主题</title><meta http-equiv="refresh"></head><body>
      <div class="newMessage"></div><div class="upload-container">
      <a href="/">首页</a> <a href="/bbslist-177.html">妖火茶馆</a> 发表新主题
      <div>草稿保存成功!</div><div>发表主题成功！</div><div>获得妖晶:30、经验:1</div>
      <a href="/bbs-123.html">进入主题</a> <a href="/">返回首页</a></div><script>window.example = "secret-value"</script></body>`;
    const submit = async (html: string) => {
      const fetcher = vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Response(init?.method === 'GET' ? form('normal', undefined, '177') : html)
      );
      const result = await createYaohuoTopic({ input: data, userAgent: 'test', fetcher });
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
      return result;
    };
    const events = await withCapturedDiagnosticEvents(async () => {
      expect(await submit(receipt)).toMatchObject({
        status: 'posted',
        topic: {
          id: '123',
          source: 'yaohuo',
          categoryId: '177',
          title: data.draft.title,
          url: 'https://www.yaohuo.me/bbs-123.html'
        }
      });
      expect((await submit(receipt.replace('发表主题成功！', ''))).status).toBe('unknown');
    });
    expect(events.filter((e) => e.phase === 'finish')).toMatchObject([
      {
        operation: 'createTopic',
        source: 'yaohuo',
        status: 200,
        receiptStatus: 'posted',
        hasTip: false,
        hasTopicEntry: true
      },
      {
        operation: 'createTopic',
        source: 'yaohuo',
        status: 200,
        receiptStatus: 'unknown',
        hasTip: false,
        hasTopicEntry: true
      }
    ]);
    expect(JSON.stringify(events)).not.toMatch(
      /secret-value|bbs-123|合法发帖标题|合法正文|获得妖晶|fresh-token|进入主题/
    );
    for (const page of [
      receipt.replace('发表主题成功！', '发表主题失败！'),
      receipt.replace('发表主题成功！', '<script>发表主题成功！</script>'),
      receipt.replace('/bbs-123.html', 'https://example.org/bbs-123.html'),
      receipt.replace('进入主题</a>', '进入主题</a><a href="/bbs-321.html">进入主题</a>'),
      receipt.replace('upload-container', 'bbscontent'),
      `<div class="quote">${receipt}</div>`,
      `<form>${receipt}</form>`,
      receipt.replace('发表主题成功！', '发表主题成功！但发生错误'),
      receipt.replace('进入主题', '其他帖子'),
      receipt + form('normal', undefined, '177')
    ])
      expect((await submit(page)).status).toBe('unknown');
  });

  it('recognizes the tea house form validation notice on a 200 response without trusting hints inside the form', async () => {
    const data = input();
    data.draft.categoryId = '177';
    const current = form('normal', undefined, '177');
    const notice = '标题最少5字，内容最少15字！';
    const tip = `<div class="tip"><b>${notice}</b></div>`;
    const post = async (receipt: string) => {
      const fetcher = vi.fn(
        async (_url: string, init?: RequestInit) => new Response(init?.method === 'GET' ? current : receipt)
      );
      return createYaohuoTopic({ input: data, fetcher, userAgent: 'test' });
    };
    expect(await post(`<div class="upload-container">${tip}<div class="content">${current}</div></div>`)).toEqual({
      status: 'rejected',
      message: notice
    });
    expect(await post(current.replace('</form>', tip + '</form>'))).toHaveProperty('status', 'unknown');
    expect(await post(current + '<div class="tip">发表成功，等待审核' + '。'.repeat(200) + '</div>')).toHaveProperty(
      'status',
      'unknown'
    );
    const other = form('normal');
    expect(await post(`<div class="upload-container">${tip}<div class="content">${other}</div></div>`)).toHaveProperty(
      'status',
      'unknown'
    );
  });

  it('keeps a short standalone notice for manual review without trusting arbitrary page or post text', async () => {
    const notice = '操作状态待确认';
    const tip = `<div class="tip"><b>${notice}</b></div>`;
    for (const html of [tip, `<div class="bbscontent">${tip}</div>`, `<p>${notice}</p>`]) {
      const fetcher = vi.fn(
        async (_url: string, init?: RequestInit) => new Response(init?.method === 'GET' ? form('normal') : html)
      );
      const result = await createYaohuoTopic({ input: input(), fetcher, userAgent: 'test' });
      expect(result.status).toBe('unknown');
      expect(result.message.includes(notice)).toBe(html === tip);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });

  it.each([400, 401, 403, 408, 409, 422, 500])(
    'keeps HTTP %s unknown unless a posting tip explicitly rejects publication',
    async (status) => {
      for (const [html, expected] of [
        ['Request timed out', 'unknown'],
        ['<div class="tip">服务器错误</div>', 'unknown'],
        ['<div class="tip">操作失败</div>', 'unknown'],
        ['<div class="tip">妖晶不足</div>', 'rejected']
      ] as const) {
        const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
          init?.method === 'GET' ? new Response(form('normal')) : new Response(html, { status })
        );
        expect(await createYaohuoTopic({ input: input(), fetcher, userAgent: 'test' })).toHaveProperty(
          'status',
          expected
        );
        expect(fetcher).toHaveBeenCalledTimes(2);
      }
    }
  );

  it('does not send if the fresh form changes origin or category', async () => {
    for (const html of [
      form('normal', 'https://evil.test/bbs/book_view_add.aspx'),
      form('normal').replace('value="213"', 'value="999"')
    ]) {
      const fetcher = vi.fn(async () => new Response(html));
      await expect(createYaohuoTopic({ input: input(), fetcher, userAgent: 'test' })).rejects.toThrow('匹配');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['captcha', 200, '<title>访问验证</title>', 'verification'],
    ['cloudflare', 503, '', 'cloudflare'],
    ['login page', 200, '请先登录网站', 'expired']
  ] as const)('keeps the Yaohuo posting rule failure reason for %s', async (_, status, html, reason) => {
    const fetcher = vi.fn(
      async () =>
        new Response(html, { status, headers: reason === 'cloudflare' ? { 'cf-mitigated': 'challenge' } : {} })
    );
    await expect(loadYaohuoTopicCreationContext({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
      source: 'yaohuo',
      reason
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops before dispatch when the form read requires verification', async () => {
    const fetcher = vi.fn(async () => new Response('<title>访问验证</title>'));
    await expect(createYaohuoTopic({ input: input(), fetcher, userAgent: 'test' })).rejects.toMatchObject({
      loginRequired: true,
      reason: 'verification'
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reconciles live #multiFileSelect accept with file-common.js dynamic book_file extensions (.md/.py/.xlsx, no .wma/.doc)', async () => {
    const liveFileForm = `<form method="post" action="/bbs/book_view_addfile.aspx" enctype="multipart/form-data">
      <input name="action" type="hidden" value="gomod"><input name="classid" type="hidden" value="213">
      <input name="siteid" type="hidden" value="1000"><input name="__CSRFToken" type="hidden" value="fresh-token">
      <input name="request_id" type="hidden" value="0123456789abcdef01234567">
      <input name="book_title" minlength="5" maxlength="50"><textarea name="book_content" minlength="15"></textarea>
      <input type="file" id="multiFileSelect" accept=".txt,.zip,.rar,.7z,.apk,.jpg,.jpeg,.png,.gif,.webp,.heic,.heif,.torrent,.mp3,.wma,.wav,.pdf,.xls,.doc,.docx" multiple>
      <button type="submit" name="g" id="submitBtn">发表文件帖</button></form>`;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('<div class="tip">发表成功！</div>');
      if (url.includes('classid=206'))
        return new Response('<a href="/bbs/book_view_add.aspx?classid=213">悬赏问答</a>');
      if (url.includes('book_view_addurl'))
        return new Response(
          form('resources', undefined, '213') + '<a href="/bbs/book_view_addfile.aspx?classid=213">本地</a>'
        );
      if (url.includes('book_view_addfile')) return new Response(liveFileForm);
      return new Response(
        form('normal', undefined, '213') + '<a href="/bbs/book_view_addurl.aspx?classid=213">资源</a>'
      );
    });
    const context = await loadYaohuoTopicCreationContext({ fetcher, userAgent: 'test' });
    expect(context.source).toBe('yaohuo');
    if (context.source !== 'yaohuo') throw new Error('expected yaohuo');
    expect(context.allowedFileExtensions).toEqual(expect.arrayContaining(['md', 'py', 'xlsx', 'zip', 'png']));
    expect(context.allowedFileExtensions).not.toContain('wma');
    expect(context.allowedFileExtensions).not.toContain('doc');

    const mdInput = input('files');
    mdInput.draft.attachments[0] = {
      ...mdInput.draft.attachments[0]!,
      name: 'notes.md',
      mimeType: 'text/markdown'
    };
    await expect(createYaohuoTopic({ input: mdInput, fetcher, userAgent: 'test' })).resolves.toHaveProperty(
      'status',
      'posted'
    );

    const docInput = input('files');
    docInput.draft.attachments[0] = {
      ...docInput.draft.attachments[0]!,
      name: 'legacy.doc',
      mimeType: 'application/msword'
    };
    await expect(createYaohuoTopic({ input: docInput, fetcher, userAgent: 'test' })).rejects.toThrow('文件格式不支持');
  });
});
