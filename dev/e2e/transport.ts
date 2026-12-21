import { RequestCanceledError } from '@/platform/network/request';
import { v2exRead } from '../../tests/fixtures/v2exRead';
import { htmlResponse, jsonResponse, withResponseUrl } from '../../tests/helpers/jsonResponse';

// In-process responses only. Do not delegate even an unknown image, redirect or write to fetch.
// Give each cold start a fresh thread so retained history cannot satisfy the read check.
export function createOfflineFetch(id: number): typeof fetch {
  const reads = new Map<string, unknown>([
    // Native image loaders do not pass through fetch. Guest rows contain no external media.
    ['https://www.v2ex.com/?tab=all', v2exRead.offlineFront(id)],
    ['https://www.v2ex.com/recent?p=2', v2exRead.page2],
    [
      `https://www.v2ex.com/api/topics/show.json?id=${id}`,
      [{ ...v2exRead.topic[0], id, url: `https://www.v2ex.com/t/${id}` }]
    ],
    [`https://www.v2ex.com/api/replies/show.json?topic_id=${id}&page=1`, v2exRead.replies]
  ]);

  return async (input, init) => {
    const request = typeof input === 'object' && 'url' in input ? input : undefined;
    const url = request?.url ?? String(input);
    const data = reads.get(url);
    if ((init?.signal ?? request?.signal)?.aborted) throw new RequestCanceledError();
    if ((init?.method ?? request?.method ?? 'GET') !== 'GET' || data === undefined)
      throw new Error('离线验收未登记此请求');
    return withResponseUrl(typeof data === 'string' ? htmlResponse(data) : jsonResponse(data), url);
  };
}
