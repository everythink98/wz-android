import { expect, it } from 'vitest';
import { parseHtml } from '../../src/domain/forum/html';
import { createTopicEditTransport } from '../helpers/topicEditingTransport';

it.each([
  ['nodeseek', 'https://www.nodeseek.com/api/content/edit-discussion', 'POST', 'PUT'],
  ['linuxdo', 'https://linux.do/t/-/123.json', 'PUT', 'POST'],
  ['linuxdo', 'https://linux.do/discourse_templates/24/use', 'POST', 'PUT'],
  ['yaohuo', 'https://www.yaohuo.me/bbs/book_view_mod.aspx', 'POST', 'PUT']
] as const)(
  'blocks invalid %s edits before changing the record or returning a configured receipt',
  async (source, url, method, wrongMethod) => {
    const transport = createTopicEditTransport(source);
    const before = { ...transport.state };
    const body = JSON.stringify({ title: '更新标题', content: '更新正文' });
    await expect(transport.fetcher(url, { method: wrongMethod, body })).rejects.toThrow('Unexpected');
    transport.respond(() => new Response('fixture receipt'));
    const wrongOrigin = new URL(url);
    wrongOrigin.port = '8443';
    await expect(transport.fetcher(wrongOrigin.href, { method, body })).rejects.toThrow('Unexpected');
    expect(transport.blockedRequests()).toBe(2);
    expect(transport.writes()).toHaveLength(0);
    expect(transport.state).toEqual(before);
    expect(await (await transport.fetcher(url, { method, body })).text()).toBe('fixture receipt');
  }
);

it('rejects a superseded edit form token without mutating the synthetic server record', async () => {
  const transport = createTopicEditTransport('yaohuo');
  const url = 'https://www.yaohuo.me/bbs/book_view_mod.aspx';
  const formToken = async () => {
    const html = await (await transport.fetcher(url)).text();
    return parseHtml(html).querySelector('input[name="token"]')!.getAttribute('value')!;
  };
  const first = await formToken();
  const current = await formToken();
  const before = { ...transport.state };
  const submit = (token: string) =>
    transport.fetcher(url, {
      method: 'POST',
      body: new URLSearchParams({ token, book_title: '更新标题', book_content: '更新正文' }).toString()
    });

  expect(await (await submit(first)).text()).toContain('token错误');
  expect(transport.state).toEqual(before);
  expect(await (await submit(current)).text()).toContain('修改成功');
  expect(transport.state).toMatchObject({ title: '更新标题', body: '更新正文' });
});
