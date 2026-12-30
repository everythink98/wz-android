import type { NodeSeekStardustPaymentPage } from '@/domain/forum/nodeSeekStardust';
import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { toIsoString } from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import { optionalNonNegativeInteger, NODESEEK_BASE_URL } from './protocol';
import { isConfirmedNodeSeekAction, NODESEEK_ACTION_HEADERS, readNodeSeekActionPayload } from './actionClient';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, RequestCanceledError, type Fetcher } from '@/platform/network/request';

export function nodeSeekStardustReceiverName(payload: unknown) {
  if (!isRecord(payload) || payload.success !== true) throw new Error('获取支付基础信息失败');
  if (payload.allowedOrigin !== true) throw new Error('调用支付的网站未被授权');
  const receiverName = typeof payload.receiver_name === 'string' ? payload.receiver_name.trim() : '';
  if (!receiverName) throw new Error('获取支付基础信息失败');
  return receiverName;
}

function positiveId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseStardustPaymentPage(
  payload: unknown,
  { receive, beforeId, peerId }: PaymentPageRead
): NodeSeekStardustPaymentPage {
  if (!isRecord(payload)) throw new Error('NodeSeek Stardust 返回内容格式不正确');
  if (!isConfirmedNodeSeekAction(payload)) {
    const message = typeof payload.message === 'string' ? payload.message.trim() : '';
    throw new Error(message || 'NodeSeek Stardust 返回内容格式不正确');
  }
  if (!Array.isArray(payload.records)) throw new Error('NodeSeek Stardust 返回内容格式不正确');
  const cursor = positiveId(payload.cursor);
  const records: NodeSeekStardustPaymentPage['records'] = [];
  for (const record of payload.records) {
    if (!isRecord(record)) continue;
    const payerId = positiveId(record.peer_id);
    const amount = optionalNonNegativeInteger(record.diff);
    if (amount === undefined) continue;
    if (record.member_id !== undefined && positiveId(record.member_id) !== Number(receive.receiverMemberId)) continue;
    if (record.ref_id !== undefined && positiveId(record.ref_id) !== receive.refId) continue;
    if (peerId && record.peer_id !== undefined && payerId !== Number(peerId)) continue;
    records.push({ id: positiveId(record.id), payerId, amount, createdAt: toIsoString(record.created_at) });
  }
  // A matching row can prove payment, but a page with discarded rows cannot complete a review.
  if (records.length !== payload.records.length) {
    if (!records.length) throw new Error('NodeSeek Stardust 返回内容格式不正确');
    return { records, continuation: { kind: 'unavailable' } };
  }
  return {
    records,
    continuation:
      payload.exist_more === false
        ? { kind: 'end' }
        : payload.exist_more === true &&
            records.length > 0 &&
            cursor !== null &&
            (beforeId === undefined || cursor < beforeId)
          ? { kind: 'next', beforeId: cursor }
          : { kind: 'unavailable' }
  };
}

export type NodeSeekStardustRead = {
  fetcher: Fetcher;
  receive: NodeSeekStardustReceive;
  signal?: AbortSignal;
  userAgent?: string;
  onPayment?: () => void;
};

type PaymentPageRead = NodeSeekStardustRead & { beforeId?: number; peerId?: string };

async function fetchStardustList({ beforeId, fetcher, peerId, receive, signal, userAgent }: PaymentPageRead) {
  const params = new URLSearchParams({
    member_id: receive.receiverMemberId,
    ref_id: String(receive.refId),
    count: '10'
  });
  if (peerId) params.set('peer_id', peerId);
  if (beforeId !== undefined) params.set('before_id', String(beforeId));
  const url = `${NODESEEK_BASE_URL}/api/stardust/list?${params.toString()}`;
  const { response, data, parsedJson } = await fetchWithTimeout(
    url,
    withBrowserFetchIntent(
      {
        method: 'GET',
        headers: {
          ...NODESEEK_ACTION_HEADERS,
          'user-agent': (await resolveWebViewUserAgent(userAgent, signal)).trim()
        }
      },
      { owner: 'topic', priority: 'foreground' }
    ),
    { fetcher, signal },
    (response) => readNodeSeekActionPayload(response, url)
  );
  if (!response.ok)
    throw Object.assign(new Error(`NodeSeek Stardust 状态读取失败：HTTP ${response.status}`), {
      status: response.status
    });
  if (!parsedJson) throw new Error('NodeSeek Stardust 返回内容格式不正确');
  return data;
}

export async function fetchNodeSeekStardustPaymentPage(options: PaymentPageRead): Promise<NodeSeekStardustPaymentPage> {
  const data = await fetchStardustList(options);
  if (options.signal?.aborted) throw new RequestCanceledError();
  const page = parseStardustPaymentPage(data, options);
  // Either list proves payment immediately. The transfer owner reconciles all cards' one-time markers.
  if (page.records.length) options.onPayment?.();
  return page;
}
