import { prepareRequestToSend } from '@/platform/network/request';
import { describe, it, expect, vi } from 'vitest';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';
import { createRequire } from 'node:module';
import {
  managementHtml,
  managementPage,
  topicActions,
  managementUrl
} from '../../../tests/helpers/yaohuoTopicManagement';
import {
  parseYaohuoManagementAction,
  yaohuoTopicPageUrl,
  type YaohuoTopicOperation
} from '@/domain/forum/yaohuoTopicManagement';
import { UPLOAD_SINGLE_SHOT_HEADER, type Fetcher } from '@/platform/network/request';
import { loadYaohuoTopicManagement, submitYaohuoTopicOperation } from './topicManagement';

function management(i: 4 | 5) {
  const [label, kind, query] = topicActions[i];
  const action = parseYaohuoManagementAction('/bbs/book_view_' + kind + '.aspx?' + query, label, managementPage)!;
  return { kind: 'manage', page: managementPage, action } as const;
}
const del = management(5),
  end = management(4);
const edit = { kind: 'edit', page: { ...managementPage, mode: 'edit' } } as const;
const editUrl = yaohuoTopicPageUrl(edit.page);
const deleted = '<body><div>温馨提示</div><div>已删除</div><a>返回</a><a>返回首页</a></body>';
const passwordForm = (url: string) =>
  '<title>请输入密码</title><div class="needpw-shell"><form method="post" action="' +
  url +
  '">此操作需验证密码<input type="password" name="needpassword"><button type="submit">确认</button></form></div>';
const reply = (url: string) => new Response(null, { status: 302, headers: { Location: url } });
function scenario(...responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher: Fetcher = async (url, init = {}) => {
    prepareRequestToSend(init);
    calls.push({ url, init });
    const response = responses.shift();
    if (!response) throw Error('Unexpected request');
    return response;
  };
  return {
    calls,
    run: (target: YaohuoTopicOperation, password?: string, signal?: AbortSignal) =>
      submitYaohuoTopicOperation(target, password, {
        fetcher,
        signal,
        userAgent: 'test',
        authorId: '42',
        assertCurrent: () => {}
      })
  };
}

describe('Yaohuo native owner actions (WRITE-07)', () => {
  it('keeps the admin and operation URLs exact through the React Native fetch polyfill', async () => {
    const { Request: NativeRequest } = createRequire(import.meta.url)('whatwg-fetch') as { Request: typeof Request };
    const urls: string[] = [];
    const fetcher: Fetcher = async (url, init) => {
      const actual = new NativeRequest(url, init).url;
      urls.push(actual);
      const response = new Response(url === managementUrl ? managementHtml() : passwordForm(url));
      return Object.defineProperty(response, 'url', { value: actual });
    };
    const options = { fetcher, userAgent: 'test', authorId: '42', assertCurrent: () => {} };
    expect(await loadYaohuoTopicManagement(managementPage, '42', options)).toEqual([end.action, del.action]);
    for (const target of [end, del])
      expect(await submitYaohuoTopicOperation(target, undefined, options)).toBe('password');
    expect(urls).toEqual([managementUrl, end.action.url, del.action.url]);
  });
  it('accepts the direct deletion receipt without asking for or sending a password', async () => {
    const flow = scenario(new Response(deleted));
    expect(await flow.run(del)).toBe('deleted');
    expect(flow.calls.map(({ url, init }) => [url, init.method, init.body])).toEqual([
      [del.action.url, 'GET', undefined]
    ]);
  });
  it('uses the actual owner link exactly once after confirmation and only the password field on verification', async () => {
    const url = del.action.url;
    const flow = scenario(new Response(passwordForm(url)), reply(url + '&pwdStatus=success'), new Response(deleted));
    expect(await flow.run(del)).toBe('password');
    expect(flow.calls).toHaveLength(1);
    expect(await flow.run(del, 'a+& 中')).toBe('deleted');
    expect(
      flow.calls.map((c) => [
        c.url,
        c.init.method,
        c.init.body,
        new Headers(c.init.headers).get(UPLOAD_SINGLE_SHOT_HEADER)
      ])
    ).toEqual([
      [url, 'GET', undefined, '1'],
      [url, 'POST', 'needpassword=a%2B%26+%E4%B8%AD', '1'],
      [url + '&pwdStatus=success', 'GET', undefined, '1']
    ]);
    expect(new Headers(flow.calls[0]!.init.headers).get('referer')).toBe(managementUrl);
    expect(new Headers(flow.calls[1]!.init.headers).get('referer')).toBe(url);
  });
  it('only prompts for a matching form and never forwards credentials across posts or operations', async () => {
    for (const input of [
      passwordForm(end.action.url),
      passwordForm(del.action.url.replace('id=123', 'id=999')),
      passwordForm(del.action.url).replace('</form>', '<input name="other"></form>'),
      '<div class="bbscontent">' + deleted + '</div>',
      '<form>温馨提示 已删除</form>',
      '删除失败'
    ]) {
      const flow = scenario(new Response(input));
      expect(await flow.run(del)).toBe('unknown');
      expect(flow.calls).toHaveLength(1);
    }
  });
  it.each([false, true])('keeps deletion unknown after canceling a response body (redirect %s)', async (redirect) => {
    const body = deferredTextResponse();
    const controller = new AbortController();
    const flow = redirect
      ? scenario(reply(del.action.url + '&pwdStatus=success'), body.response)
      : scenario(body.response);
    const result = flow.run(del, redirect ? 'test' : undefined, controller.signal);
    await body.reading;
    controller.abort();
    body.release(deleted);
    expect(await result).toBe('unknown');
    expect(flow.calls.map(({ init }) => init.method)).toEqual(redirect ? ['POST', 'GET'] : ['GET']);
  });

  it('reports not-sent when the session changes before dispatch', async () => {
    const fetcher = vi.fn<Fetcher>();
    const assertCurrent = vi.fn(() => {
      throw new Error('会话已变化');
    });
    const result = await submitYaohuoTopicOperation(del, undefined, {
      fetcher,
      userAgent: 'test',
      authorId: '42',
      assertCurrent
    });
    expect(result).toBe('not-sent');
    expect(assertCurrent).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not retry uncertain writes, follow arbitrary redirects or treat password status as deletion', async () => {
    for (const res of [
      reply(del.action.url),
      reply(end.action.url + '&pwdStatus=success'),
      reply('https://example.org'),
      new Response('密码验证成功'),
      new Response(deleted, { status: 500 })
    ]) {
      const flow = scenario(res);
      expect(await flow.run(del, 'test')).toBe('unknown');
      expect(flow.calls).toHaveLength(1);
    }
    const absent = scenario();
    expect(await absent.run(del)).toBe('unknown');
    expect(absent.calls).toHaveLength(1);
  });
  const editor =
    '<form method="post" action="/bbs/book_view_mod.aspx"><input name="book_title" value="标题"><textarea name="book_content">编辑正文</textarea><input type="hidden" name="classid" value="177"><input type="hidden" name="id" value="123"><input type="hidden" name="token" value="fixture"></form>';
  it('consumes the verified edit continuation once and passes its actual form to the editor without saving', async () => {
    const flow = scenario(
      new Response(passwordForm(editUrl)),
      reply(editUrl + '&pwdStatus=success'),
      new Response(editor)
    );
    expect(await flow.run(edit, 'bad')).toBe('password');
    const result = await flow.run(edit, 'next');
    expect(result).toMatchObject({
      kind: 'verified-edit',
      context: {
        source: 'yaohuo',
        identityKey: 'yaohuo:42',
        topicId: '123',
        original: { title: '标题', body: '编辑正文', categoryId: '177' }
      }
    });
    expect(JSON.stringify(result)).not.toContain('fixture');
    expect(flow.calls.map((c) => [c.url, c.init.method, c.init.body])).toEqual([
      [editUrl, 'POST', 'needpassword=bad'],
      [editUrl, 'POST', 'needpassword=next'],
      [editUrl + '&pwdStatus=success', 'GET', undefined]
    ]);
  });
  it('rejects an unrelated or incomplete edit form and never repeats a verification', async () => {
    for (const body of [
      editor.replace('123', '124'),
      editor.replace('177', '122'),
      editor.replace('name="token"', 'name="other"'),
      '<div>ok</div>'
    ]) {
      const flow = scenario(reply(editUrl + '&pwdStatus=success'), new Response(body));
      expect(await flow.run(edit, 'test')).toBe('unknown');
      expect(flow.calls).toHaveLength(2);
    }
    const lost = scenario(reply(editUrl + '&pwdStatus=success'), new Response(passwordForm(editUrl)));
    expect(await lost.run(edit, 'test')).toBe('verification-lost');
    expect(lost.calls).toHaveLength(2);
    const direct = scenario(new Response(editor));
    expect(await direct.run(edit, 'test')).toMatchObject({ kind: 'verified-edit' });
    expect(direct.calls).toHaveLength(1);
  });
  it.each([false, true])(
    'verifies that the same topic is closed after ending (password required: %s)',
    async (gated) => {
      const post =
        '<div class="subtitle"><a href="/bbs/userinfo.aspx?touserid=42">楼主</a></div><div class="subtitle2"><a href="' +
        managementUrl +
        '">管理</a></div><div class="bbscontent">正文</div>';
      const status = '<div class="tipmini">楼主(ID42)结束原因：已解决</div>';
      for (const [html, result] of [
        [post + status, 'ended'],
        [post, 'unknown'],
        [post.replace('touserid=42', 'touserid=43') + status, 'unknown'],
        [post + '<blockquote>' + status + '</blockquote>', 'unknown']
      ]) {
        const url = end.action.url;
        const next = url + '&pwdStatus=success';
        const flow = scenario(
          ...(gated ? [new Response(passwordForm(url)), reply(next)] : []),
          new Response(''),
          new Response(html)
        );
        if (gated) expect(await flow.run(end)).toBe('password');
        expect(await flow.run(end, gated ? 'fixture' : undefined)).toBe(result);
        expect(flow.calls.map((c) => [c.url, c.init.method, c.init.body])).toEqual([
          [url, 'GET', undefined],
          ...(gated
            ? [
                [url, 'POST', 'needpassword=fixture'],
                [next, 'GET', undefined]
              ]
            : []),
          ['https://www.yaohuo.me/bbs-123.html', 'GET', undefined]
        ]);
      }
    }
  );
  it('refuses changed targets and malformed edit credentials before dispatch', async () => {
    const flow = scenario();
    await expect(flow.run({ ...del, page: { ...del.page, topicId: '555' } }, 'test')).rejects.toThrow();
    await expect(flow.run(edit)).rejects.toThrow();
    expect(flow.calls).toHaveLength(0);
  });
});
