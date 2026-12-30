import { expect, it, vi } from 'vitest';
import { loadYaohuoMentions } from './mentions';

vi.mock('@/platform/android/resolveWebViewUserAgent', () => ({ resolveWebViewUserAgent: async () => 'fixture-agent' }));

it('sends the percent-encoded nickname to the same-origin suggestion endpoint and filters invalid members', async () => {
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    expect(new URL(input).origin).toBe('https://www.yaohuo.me');
    expect(new URL(input).pathname).toBe('/bbs/usersuggest.aspx');
    expect(new URL(input).searchParams.get('q')).toBe('名字 &/?');
    expect(init).toMatchObject({ credentials: 'include', headers: { 'user-agent': 'fixture-agent' } });
    return Response.json({
      success: true,
      items: [
        { id: 12, nick: '  @[名字] ' },
        { id: '12', nick: '重复' },
        { id: '0', nick: '无效' },
        { id: '13', nick: '另一个人' }
      ]
    });
  });
  await expect(loadYaohuoMentions('  名字 &/? ', fetcher)).resolves.toEqual([
    { id: '12', nick: '名字' },
    { id: '13', nick: '另一个人' }
  ]);
});

it('recognizes the suggestion endpoint’s signed-out response without treating any 401 as an expired login', async () => {
  await expect(
    loadYaohuoMentions('甲', async () => Response.json({ success: false, error: '请先登录' }, { status: 401 }))
  ).rejects.toMatchObject({ reason: 'expired', loginRequired: true });
  const empty = loadYaohuoMentions('甲', async () => new Response('', { status: 401 }));
  await expect(empty).rejects.toMatchObject({ status: 401 });
  await expect(empty).rejects.not.toHaveProperty('loginRequired', true);
  await expect(empty).rejects.not.toHaveProperty('reason', 'expired');
});
