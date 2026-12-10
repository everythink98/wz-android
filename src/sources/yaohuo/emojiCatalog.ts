import { YAOHUO_EMOJI_CATEGORIES, normalizeYaohuoEmoji } from '@/domain/forum/yaohuoUbbDocument';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { YAOHUO_BASE_URL } from './protocol';
import { readYaohuoJsonResponse } from './sessionParser';

export async function loadYaohuoEmoji(category: string, fetcher: Fetcher, signal?: AbortSignal) {
  if (!YAOHUO_EMOJI_CATEGORIES.some(({ id }) => id === category)) throw new Error('表情分类无效');
  const url = YAOHUO_BASE_URL + '/NetCSS/JS/Shared/UbbEmoji/cat-' + category + '.json';
  const response = await fetchWithTimeout(
    url,
    {
      credentials: 'omit',
      headers: { accept: 'application/json', 'user-agent': await resolveWebViewUserAgent(undefined, signal) }
    },
    { fetcher, signal }
  );
  const payload = await readYaohuoJsonResponse(response, url, '表情目录格式无效');
  if (!Array.isArray(payload)) throw new Error('表情目录格式无效');
  return payload.slice(0, 600).flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('n' in entry) || !('u' in entry)) return [];
    const emoji = normalizeYaohuoEmoji({ label: entry.n, urls: entry.u });
    return emoji ? [emoji] : [];
  });
}
