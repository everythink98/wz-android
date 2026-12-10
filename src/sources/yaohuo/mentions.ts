import type { YaohuoMention } from '@/domain/forum/yaohuoUbbDocument';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { YAOHUO_BASE_URL } from './protocol';
import { readYaohuoJsonResponse } from './sessionParser';

export async function loadYaohuoMentions(query: string, fetcher: Fetcher, signal?: AbortSignal) {
  const target = new URL('/bbs/usersuggest.aspx', YAOHUO_BASE_URL);
  target.searchParams.set('q', query.trim().slice(0, 20));
  const response = await fetchWithTimeout(
    target.href,
    {
      credentials: 'include',
      headers: { accept: 'application/json', 'user-agent': await resolveWebViewUserAgent(undefined, signal) }
    },
    { fetcher, signal }
  );
  const payload = await readYaohuoJsonResponse(response, target.href, '妖火用户列表格式无效');
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('success' in payload) ||
    payload.success !== true ||
    !('items' in payload) ||
    !Array.isArray(payload.items)
  )
    throw new Error('妖火用户列表暂不可用');
  const mentions = new Map<string, YaohuoMention>();
  for (const item of payload.items.slice(0, 300)) {
    if (!item || typeof item !== 'object' || !('id' in item) || !('nick' in item) || typeof item.nick !== 'string')
      continue;
    if (typeof item.id !== 'number' && typeof item.id !== 'string') continue;
    const id = String(item.id);
    const nick = item.nick
      .replace(/[\[\]\r\n]/g, '')
      .replace(/^\s*@+/, '')
      .trim();
    if (/^[1-9]\d{0,9}$/.test(id) && nick && nick.length <= 80 && !mentions.has(id)) mentions.set(id, { id, nick });
  }
  return [...mentions.values()];
}
