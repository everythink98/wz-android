import { expect, it, vi } from 'vitest';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';
import { loadYaohuoEmoji } from './emojiCatalog';
import { loadYaohuoMentions } from './mentions';

it.each([
  ['emoji', loadYaohuoEmoji, '[]'],
  ['mention', loadYaohuoMentions, '{"success":true,"items":[]}']
] as const)('cancels while reading the %s response body', async (_kind, load, valid) => {
  const controller = new AbortController();
  const body = deferredTextResponse();
  const result = load('huaji', async () => body.response, controller.signal);
  await body.reading;
  controller.abort();
  body.release(valid);
  await expect(result).rejects.toMatchObject({ name: 'RequestCanceledError' });
});

it.each([
  ['emoji', loadYaohuoEmoji],
  ['mention', loadYaohuoMentions]
] as const)('presents an actionable %s error without returning foreign data', async (_type, load) => {
  const login = new Response('<p>身份失效了，请重新登录网站</p>');
  await expect(load('huaji', async () => login)).rejects.toMatchObject({ loginRequired: true, reason: 'expired' });
  await expect(
    load('huaji', async () => new Response('<title>访问验证</title>', { status: 403 }))
  ).rejects.toMatchObject({ loginRequired: true, reason: 'verification' });
  await expect(load('huaji', async () => new Response('<p>bad gateway</p>'))).rejects.toThrow(/格式|搜索|表情/);
  const foreign = Response.json([]);
  Object.defineProperty(foreign, 'url', { value: 'https://elsewhere.invalid/catalog' });
  await expect(load('huaji', async () => foreign)).rejects.toThrow(/妖火|yaohuo/);
});

it('retains permitted source and fallback addresses in the catalog’s original order', async () => {
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    expect(input).toBe('https://www.yaohuo.me/NetCSS/JS/Shared/UbbEmoji/cat-huaji.json');
    expect(init?.credentials).toBe('omit');
    expect(new Headers(init?.headers).get('user-agent')).toBeTruthy();
    return Response.json([
      {
        n: '摸鱼',
        u: ['/NetCSS/Emoji/sample.gif', 'https://cdn.invalid/sample.gif', 'https://user:password@cdn.invalid/x']
      },
      { n: '无有效图片', u: ['javascript:alert(1)'] }
    ]);
  });
  await expect(loadYaohuoEmoji('huaji', fetcher)).resolves.toEqual([
    {
      label: '摸鱼',
      urls: ['https://www.yaohuo.me/NetCSS/Emoji/sample.gif', 'https://cdn.invalid/sample.gif']
    }
  ]);
  await expect(loadYaohuoEmoji('../other', fetcher)).rejects.toThrow('表情分类无效');
  expect(fetcher).toHaveBeenCalledTimes(1);
});
