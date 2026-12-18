import { describe, expect, it } from 'vitest';
import { createTopicEditTransport } from '../../../tests/helpers/topicEditingTransport';
import { draftFromTopicEdit } from '@/domain/forum/topicComposer';
import { parseHtml } from '@/domain/forum/html';
import {
  parseYaohuoManagementAction,
  parseYaohuoTopicPage,
  yaohuoTopicPageUrl
} from '@/domain/forum/yaohuoTopicManagement';
import { parseYaohuoTopicDocument } from './topicParser';
import { editYaohuoTopic, loadYaohuoTopicEditContext, loadYaohuoTopicManagement } from './topicEditing';
import {
  managementHtml,
  managementPage,
  managementUrl,
  topicActions
} from '../../../tests/helpers/yaohuoTopicManagement';

describe('Yaohuo topic management', () => {
  async function load(html: string) {
    const requests: [string, string][] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      requests.push([url, init?.method ?? 'GET']);
      return new Response(html);
    };
    const operations = await loadYaohuoTopicManagement(managementPage, '42', { fetcher, userAgent: 'test' });
    expect(requests).toEqual([[managementUrl, 'GET']]);
    return operations;
  }

  it('reads only the admin page and presents the operations actually offered for this topic', async () => {
    expect(await load(managementHtml())).toEqual(
      topicActions.slice(4).map(([label, kind, query]) => ({
        label,
        kind,
        url: 'https://www.yaohuo.me/bbs/book_view_' + kind + '.aspx?' + query
      }))
    );
    expect((await load(managementHtml([topicActions[5]]))).map((op) => op.kind)).toEqual(['del']);
  });

  it.each([
    ['different topic', 'id=123', 'id=321'],
    ['different board', 'classid=177', 'classid=213'],
    ['duplicate topic', 'id=123', 'id=123&amp;ID=321'],
    ['replayed password', 'lpage=1', 'lpage=1&amp;pwdStatus=success'],
    ['wrong action', 'action=go', 'action=godel'],
    ['different operation', 'book_view_del', 'book_view_end'],
    ['foreign origin', '/bbs/book_view_del', 'https://example.org/bbs/book_view_del'],
    ['ambiguous label', '删除帖子', '删除其他帖子']
  ])('does not expose an operation with %s', async (_reason, before, after) => {
    const html = managementHtml([topicActions[5]]);
    const start = html.indexOf('/bbs/book_view_del');
    expect(await load(html.slice(0, start) + html.slice(start).replace(before, after))).toEqual([]);
  });
  it('checks the owner and excludes controls from user content', async () => {
    expect(await load(managementHtml().replace('touserid=42', 'touserid=999'))).toEqual([]);
    expect(await load(managementHtml().replace('class="subtitle"', 'class="post-content"'))).toEqual([]);
    expect(await load(managementHtml([topicActions[4], topicActions[4]]))).toEqual([]);
  });
});

describe('Yaohuo own opening edits', () => {
  it('rejects changed ending parameters, unrelated controls and password redirects', () => {
    const url = yaohuoTopicPageUrl(managementPage);
    expect(parseYaohuoTopicPage(url, 'manage', '123')).toEqual(managementPage);
    const end = '/bbs/book_view_end.aspx?' + topicActions[4][2];
    for (const target of [end.replace('tops=2', 'tops=1'), end.replace('tops=2&', ''), end + '&pwdStatus=success']) {
      expect(parseYaohuoManagementAction(target, '结束帖子', managementPage)).toBeUndefined();
    }
    expect(
      parseYaohuoTopicPage(
        yaohuoTopicPageUrl({ ...managementPage, mode: 'edit' }) + '&pwdStatus=success',
        'edit',
        '123'
      )
    ).toBeUndefined();
  });
  const admin = '/bbs/Book_View_admin.aspx?siteid=1000&classid=177&id=123&lpage=1';
  const opening =
    '<div class="subtitle"><a href="/bbs/userinfo.aspx?touserid=42">作者</a></div><div class="subtitle2"><a href="' +
    admin +
    '">管理</a></div>';
  it.each(['123', '456'])(
    'handles the standalone edit success page for topic %s and sends the empty reward field',
    async (id) => {
      const transport = createTopicEditTransport('yaohuo');
      const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
      const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
      const requests: string[] = [];
      const fetcher: typeof transport.fetcher = async (url, init) => {
        requests.push(init?.method ?? 'GET');
        if (init?.method !== 'POST') return transport.fetcher(url, init);
        const fields = new URLSearchParams(String(init.body));
        expect(fields.get('additionalReward')).toBe('');
        expect(fields.get('book_title')).toBe(draft.title);
        return new Response(
          '<title>修改帖子内容</title><div class="upload-container"><div>修改帖子成功！</div> 正在返回帖子... <a href="/bbs-' +
            id +
            '.html">返回主题</a><a href="/bbs/book_view_admin.aspx?id=' +
            id +
            '">返回管理</a></div>'
        );
      };
      const result = await editYaohuoTopic({ ...options, fetcher, draft: { ...draft, body: draft.body + '。' } });
      expect(result.status).toBe(id === '123' ? 'saved' : 'unknown');
      expect(requests.filter((m) => m === 'POST')).toHaveLength(1);
      if (id === '123') expect(requests).toEqual(['GET', 'GET', 'POST']);
    }
  );
  it('recognizes the management page only for the current post and outside user content', () => {
    function read(html: string) {
      return parseYaohuoTopicDocument(parseHtml(html), html, { id: '123', url: 'https://www.yaohuo.me/bbs-123.html' });
    }
    expect(read(opening)).toMatchObject({
      canEdit: true,
      yaohuoManagement: { mode: 'manage', topicId: '123', categoryId: '177', page: '1' }
    });
    for (const other of [
      admin.replace('id=123', 'id=321'),
      admin + '&id=321',
      'https://example.org' + admin,
      admin + '&action=delete',
      admin.replace('admin', 'del')
    ]) {
      expect(read(opening.replace(admin, other)).yaohuoManagement).toBeUndefined();
    }
    expect(read('<div class="bbscontent">' + opening + '</div>').yaohuoManagement).toBeUndefined();
  });

  it('recognizes the original password prompt for the owned edit before reading any editable fields', async () => {
    const visits: string[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      visits.push(init?.method ?? 'GET');
      if (url.endsWith('/bbs-123.html')) return new Response(opening);
      return new Response(
        '<title>请输入密码</title><form method="post" action="/bbs/book_view_mod.aspx?action=go&id=123&siteid=1000&classid=177&lpage=1">此操作需验证密码<input type="password" name="needpassword"><button type="submit">确认</button></form>'
      );
    };
    await expect(
      loadYaohuoTopicEditContext({ fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' })
    ).rejects.toMatchObject({
      page: { mode: 'edit', topicId: '123', categoryId: '177', page: '1' }
    });
    expect(visits).toEqual(['GET', 'GET']);
  });

  it('selects the target post editor when another form comes first', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const fetcher: typeof transport.fetcher = async (url, init) => {
      const response = await transport.fetcher(url, init);
      return new Response('<form action="/search" method="get"><input name="q"></form>' + (await response.text()));
    };
    expect(
      (await loadYaohuoTopicEditContext({ fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' }))
        .original.body
    ).toBe(transport.state.body);
  });

  it.each(['server failure', 'interrupted write', 'unrelated page', 'unrelated error text'])(
    'keeps a dispatched reward edit unknown after %s',
    async (variant) => {
      const transport = createTopicEditTransport('yaohuo');
      const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
      const draft = { ...draftFromTopicEdit(await loadYaohuoTopicEditContext(options)), additionalReward: '1000' };
      transport.respond(() => {
        if (variant === 'interrupted write') throw new Error('中断');
        if (variant === 'unrelated error text') return new Response('<main>昨日的失败记录</main>');
        if (variant === 'server failure') return new Response('<div class="tip">服务器错误</div>', { status: 502 });
        const response = new Response('<div class="tip">修改成功！</div>');
        Object.defineProperty(response, 'url', { value: 'https://www.yaohuo.me/bbs-456.html' });
        return response;
      });
      expect((await editYaohuoTopic({ ...options, draft })).status).toBe('unknown');
      expect(transport.writes()).toHaveLength(1);
    }
  );
  it.each(['literal', 'escaped'])('preserves %s textarea markup when only the title changes', async (encoding) => {
    const transport = createTopicEditTransport('yaohuo');
    const body = '  示例 <b>文字</b> &amp; 末尾\n';
    transport.state.body = body;
    const fetcher: typeof transport.fetcher = async (url, init) => {
      const response = await transport.fetcher(url, init);
      if (encoding !== 'literal' || init?.method === 'POST' || !url.includes('book_view_mod')) return response;
      return new Response((await response.text()).replaceAll('&lt;', '<'));
    };
    const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    const result = await editYaohuoTopic({ ...options, draft: { ...draft, title: '只修改标题' } });
    expect(result.status).toBe('saved');
    expect(new URLSearchParams(transport.writes()[0]!.body).get('book_content')).toBe(body.replace(/\n/g, '\r\n'));
  });

  it('decodes edit links and form actions exactly once', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const visits: URL[] = [];
    const fetcher: typeof transport.fetcher = async (url, init) => {
      visits.push(new URL(url));
      const response = await transport.fetcher(url, init);
      if (init?.method === 'POST') return response;
      return new Response(
        (await response.text())
          .replace('siteid=1000"', 'siteid=1000&amp;label=a&amp;amp;b"')
          .replace('action="/bbs/book_view_mod.aspx"', 'action="/bbs/book_view_mod.aspx?label=a&amp;amp;b"')
      );
    };
    const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    expect((await editYaohuoTopic({ ...options, draft: { ...draft, title: '只修改标题' } })).status).toBe('saved');
    const forms = visits.filter((url) => url.pathname.endsWith('book_view_mod.aspx'));
    expect(forms).toHaveLength(3);
    expect(forms.every((url) => url.searchParams.has('amp;b') && !url.searchParams.has('b'))).toBe(true);
  });

  it('decodes form text exactly once so a body-only edit leaves entity literals in the title intact', async () => {
    const transport = createTopicEditTransport('yaohuo');
    transport.state.title = '示例 &amp; &lt; &quot;';
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const context = await loadYaohuoTopicEditContext(options);
    expect(context.original.title).toBe(transport.state.title);
    expect(
      await editYaohuoTopic({ ...options, draft: { ...draftFromTopicEdit(context), body: '只修改正文' } })
    ).toHaveProperty('status', 'saved');
    expect(new URLSearchParams(transport.writes()[0]!.body).get('book_title')).toBe(transport.state.title);
  });

  it('preserves raw UBB and obtains a fresh token without persisting it in context', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const context = await loadYaohuoTopicEditContext(options);
    expect(context.original.body).toBe(transport.state.body);
    expect(JSON.stringify(context)).not.toContain('fixture-edit-token');
    const draft = { ...draftFromTopicEdit(context), title: '修改标题', additionalReward: '1000' };
    expect(await editYaohuoTopic({ ...options, draft })).toHaveProperty('status', 'saved');
    const fields = new URLSearchParams(transport.writes()[0]!.body);
    expect(fields.get('token')).toBe('fixture-edit-token-2');
    expect(fields.get('book_content')).toBe(context.original.body.replace(/\n/g, '\r\n'));
    expect(fields.get('additionalReward')).toBe('1000');
    expect(fields.get('id')).toBe('123');
  });

  it('checks ownership and conflicting raw content before saving', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    transport.state.title = '另一处更改';
    expect(await editYaohuoTopic({ ...options, draft: { ...draft, body: '本机更改' } })).toHaveProperty(
      'status',
      'conflict'
    );
    transport.state.owner = '84';
    await expect(loadYaohuoTopicEditContext(options)).rejects.toThrow('本人');
    expect(transport.writes()).toHaveLength(0);
  });

  it('recognizes explicit rejection and does not infer reward payment from matching content', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    transport.respond(() => new Response('<div class="tip">余额不足</div>'));
    expect(await editYaohuoTopic({ ...options, draft: { ...draft, additionalReward: '1000' } })).toHaveProperty(
      'status',
      'rejected'
    );
    transport.respond(() => new Response('<html>跳转</html>'));
    expect(await editYaohuoTopic({ ...options, draft: { ...draft, additionalReward: '1000' } })).toHaveProperty(
      'status',
      'unknown'
    );
    expect(transport.writes()).toHaveLength(2);
  });

  it.each(['matching', 'crlf', 'changed', 'unavailable'] as const)(
    'uses one readback to resolve an ambiguous plain-edit receipt when the original is %s',
    async (readback) => {
      const transport = createTopicEditTransport('yaohuo');
      let posted = false;
      let reads = 0;
      const fetcher: typeof transport.fetcher = async (input, init) => {
        if (init?.method !== 'POST') {
          reads += 1;
          if (posted && readback === 'unavailable') throw new Error('readback unavailable');
        }
        return transport.fetcher(input, init);
      };
      const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
      const draft = {
        ...draftFromTopicEdit(await loadYaohuoTopicEditContext(options)),
        body: '本机修改的完整原文\n[custom]保留[/custom]'
      };
      transport.respond((_path, body) => {
        posted = true;
        if (readback === 'matching' || readback === 'crlf') {
          const fields = new URLSearchParams(body);
          transport.state.title = fields.get('book_title')!;
          transport.state.body =
            readback === 'crlf'
              ? fields.get('book_content')!.replace(/\r\n?/g, '\n').replaceAll('\n', '\r\n')
              : fields.get('book_content')!;
        }
        return new Response('<html>正在跳转</html>');
      });

      const result = await editYaohuoTopic({ ...options, draft });

      const matches = readback === 'matching' || readback === 'crlf';
      expect(result.status).toBe(matches ? 'saved' : 'unknown');
      if (matches) expect(result.message).toBe('已回读确认修改');
      expect(transport.writes()).toHaveLength(1);
      // Each edit context reads the topic and its current form; failed readback stops at its first read.
      expect(reads).toBe(readback === 'unavailable' ? 5 : 6);
    }
  );

  it.each(['login', 'verification'] as const)(
    'returns unknown when a dispatched Yaohuo edit receives a post-dispatch %s page',
    async (kind) => {
      const transport = createTopicEditTransport('yaohuo');
      const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
      const draft = { ...draftFromTopicEdit(await loadYaohuoTopicEditContext(options)), additionalReward: '1000' };
      transport.respond(() => {
        if (kind === 'verification')
          return new Response('<title>访问验证</title><script>window.CAPTCHA_CONFIG={}</script>');
        const response = new Response(
          '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>'
        );
        Object.defineProperty(response, 'url', { value: 'https://www.yaohuo.me/waplogin.aspx?siteid=1000' });
        return response;
      });
      expect((await editYaohuoTopic({ ...options, draft })).status).toBe('unknown');
      expect(transport.writes()).toHaveLength(1);
    }
  );

  it('supports __CSRFToken, validates target edit link, normalizes CRLF, sends submit g and Referer, and maps board names', async () => {
    const requests: { url: string; method: string; headers: Headers; body: string }[] = [];
    const fetcher = async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const method = init?.method || 'GET';
      const body = String(init?.body || '');
      requests.push({ url: url.href, method, headers: new Headers(init?.headers), body });
      if (url.pathname === '/bbs-123.html') {
        return new Response(
          '<div class="subtitle"><a href="/bbs/userinfo.aspx?touserid=42">本人</a></div>' +
            '<a href="/bbs/book_list.aspx?classid=177">全局导航</a>' +
            '<a href="/bbs/book_view_mod.aspx?action=go&id=999&classid=177&siteid=1000">他帖修改</a>' +
            '<a href="/bbs/Book_View_Mod.aspx?action=go&id=123&classid=213&siteid=1000">修改本帖</a>'
        );
      }
      if (url.pathname.toLowerCase() === '/bbs/book_view_mod.aspx' && method === 'GET') {
        return new Response(
          '<form method="post" action="/bbs/book_view_mod.aspx">' +
            '<input type="hidden" name="action" value="gomod">' +
            '<input type="hidden" name="id" value="123">' +
            '<input type="hidden" name="classid" value="213">' +
            '<input type="hidden" name="siteid" value="1000">' +
            '<input type="hidden" name="__CSRFToken" value="csrf-edit-1">' +
            '<input name="book_title" minlength="5" maxlength="50" value="原标题长度足够">' +
            '<textarea name="book_content" minlength="15">第一行\n第二行超过十五个字符的原始内容</textarea>' +
            '<button type="submit" name="g" value="确认修改">确认修改</button>' +
            '</form>'
        );
      }
      if (url.pathname.toLowerCase() === '/bbs/book_view_mod.aspx' && method === 'POST') {
        return new Response('<div class="tip">修改成功！</div>');
      }
      throw new Error(`unexpected ${url.href}`);
    };
    const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const context = await loadYaohuoTopicEditContext(options);
    expect(context.rules.categories).toEqual([{ id: '213', name: '悬赏问答' }]);
    const draft = { ...draftFromTopicEdit(context), body: '更新第一行\n更新第二行超过十五个字符的正文' };
    const result = await editYaohuoTopic({ ...options, draft });
    expect(result.status).toBe('saved');
    const post = requests.find((entry) => entry.method === 'POST')!;
    const fields = new URLSearchParams(post.body);
    expect(fields.get('__CSRFToken')).toBe('csrf-edit-1');
    expect(fields.get('g')).toBe('确认修改');
    expect(fields.get('book_content')).toBe('更新第一行\r\n更新第二行超过十五个字符的正文');
    expect(post.headers.get('referer')).toContain('id=123');
    expect(post.headers.get('referer')).toContain('classid=213');
  });

  it('normalizes CRLF from server textarea on read so consecutive edits do not false-conflict', async () => {
    let serverBody = '第一行\r\n第二行超过十五个字符的原始内容';
    const fetcher = async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const method = init?.method || 'GET';
      if (url.pathname === '/bbs-123.html') {
        return new Response(
          '<div class="subtitle"><a href="/bbs/userinfo.aspx?userid=42">本人</a></div>' +
            '<a href="/bbs/book_view_mod.aspx?action=go&id=123&classid=213&siteid=1000">修改本帖</a>'
        );
      }
      if (url.pathname === '/bbs/book_view_mod.aspx' && method === 'GET') {
        return new Response(
          '<form method="post" action="/bbs/book_view_mod.aspx">' +
            '<input type="hidden" name="action" value="gomod">' +
            '<input type="hidden" name="id" value="123">' +
            '<input type="hidden" name="classid" value="213">' +
            '<input type="hidden" name="siteid" value="1000">' +
            '<input type="hidden" name="__CSRFToken" value="csrf-crlf-1">' +
            '<input name="book_title" maxlength="50" value="原标题长度足够">' +
            `<textarea name="book_content">${serverBody}</textarea>` +
            '<input name="additionalReward" type="number">' +
            '</form>'
        );
      }
      if (url.pathname === '/bbs/book_view_mod.aspx' && method === 'POST') {
        const fields = new URLSearchParams(String(init?.body || ''));
        serverBody = fields.get('book_content')!;
        return new Response('<div class="tip">修改成功！</div>');
      }
      throw new Error(`unexpected ${url.href}`);
    };
    const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const firstContext = await loadYaohuoTopicEditContext(options);
    expect(firstContext.original.body).toBe('第一行\n第二行超过十五个字符的原始内容');
    const secondEditorDraft = {
      ...draftFromTopicEdit(firstContext),
      body: '另一个编辑器保留的新正文内容'
    };
    expect(
      await editYaohuoTopic({
        ...options,
        draft: { ...draftFromTopicEdit(firstContext), additionalReward: '1000' }
      })
    ).toMatchObject({ status: 'saved' });
    expect(serverBody).toBe('第一行\r\n第二行超过十五个字符的原始内容');
    expect(await editYaohuoTopic({ ...options, draft: secondEditorDraft })).toMatchObject({ status: 'saved' });
    expect(serverBody).toBe('另一个编辑器保留的新正文内容');
  });
});
