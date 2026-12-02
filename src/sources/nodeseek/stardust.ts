import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { toIsoString } from '@/domain/forum/html';
import { optionalNonNegativeInteger, NODESEEK_BASE_URL } from './protocol';
import { NODESEEK_ACTION_HEADERS, readNodeSeekActionPayload } from './actionClient';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, RequestCanceledError, type Fetcher } from '@/platform/network/request';

export type NodeSeekStardustPayment = {
  id: number | null;
  payerId: number | null;
  amount: number;
  createdAt: string;
};

export type NodeSeekStardustPaymentPage = {
  records: NodeSeekStardustPayment[];
  continuation: { kind: 'end' } | { kind: 'next'; beforeId: number } | { kind: 'unavailable' };
};

type StardustTotals = {
  participantCount: number | null;
  paymentCount: number;
  totalAmount: number;
  partial?: true;
};

export type NodeSeekStardustStatus = StardustTotals & {
  paid: boolean;
  closed: boolean;
  firstPage?: NodeSeekStardustPaymentPage;
};

export function nodeSeekStardustReceiverName(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('获取支付基础信息失败');
  }
  const payload = value as Record<string, unknown>;
  if (payload.success !== true) throw new Error('获取支付基础信息失败');
  if (payload.allowedOrigin !== true) throw new Error('调用支付的网站未被授权');
  const receiverName = typeof payload.receiver_name === 'string' ? payload.receiver_name.trim() : '';
  if (!receiverName) throw new Error('获取支付基础信息失败');
  return receiverName;
}

function positiveId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseStardustPaymentPage(value: unknown, beforeId?: number): NodeSeekStardustPaymentPage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('NodeSeek Stardust 返回内容格式不正确');
  }
  const payload = value as Record<string, unknown>;
  if (payload.success !== true) {
    const message = typeof payload.message === 'string' ? payload.message.trim() : '';
    throw new Error(message || 'NodeSeek Stardust 返回内容格式不正确');
  }
  if (
    !Array.isArray(payload.records) ||
    !payload.records.every((item) => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
  ) {
    throw new Error('NodeSeek Stardust 返回内容格式不正确');
  }
  const cursor = positiveId(payload.cursor);
  const records = (payload.records as Record<string, unknown>[]).map((record) => ({
    id: positiveId(record.id),
    payerId: positiveId(record.peer_id),
    amount: optionalNonNegativeInteger(record.diff) || 0,
    createdAt: toIsoString(record.created_at)
  }));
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

export function summarizeNodeSeekStardustPaymentPages(pages: readonly NodeSeekStardustPaymentPage[]) {
  const recordIds = new Set<number>();
  const payerIds = new Set<number>();
  let allPayersKnown = true;
  let totalAmount = 0;
  const records: NodeSeekStardustPayment[] = [];
  for (const page of pages) {
    for (const record of page.records) {
      if (record.id !== null) {
        if (recordIds.has(record.id)) continue;
        recordIds.add(record.id);
      }
      if (record.payerId !== null) payerIds.add(record.payerId);
      else allPayersKnown = false;
      records.push(record);
      totalAmount += record.amount;
    }
  }
  const totals: StardustTotals = {
    participantCount: allPayersKnown ? payerIds.size : null,
    paymentCount: records.length,
    totalAmount,
    ...(pages.at(-1)?.continuation.kind !== 'end' && { partial: true })
  };
  return { records, totals };
}

function statusForFirstPage(firstPage: NodeSeekStardustPaymentPage, peerPayload: unknown, oneTime: boolean) {
  const { totals } = summarizeNodeSeekStardustPaymentPages([firstPage]);
  return {
    ...totals,
    paid: peerPayload !== undefined && parseStardustPaymentPage(peerPayload).records.length > 0,
    closed: oneTime && firstPage.records.length > 0
  };
}

export function normalizeNodeSeekStardustStatus({
  listPayload,
  peerPayload,
  oneTime
}: {
  listPayload: unknown;
  peerPayload?: unknown;
  oneTime: boolean;
}) {
  return statusForFirstPage(parseStardustPaymentPage(listPayload), peerPayload, oneTime);
}

async function fetchStardustList({
  beforeId,
  fetcher,
  peerId,
  receive,
  signal,
  userAgent
}: {
  beforeId?: number;
  fetcher: Fetcher;
  peerId?: string;
  receive: NodeSeekStardustReceive;
  signal?: AbortSignal;
  userAgent?: string;
}) {
  const params = new URLSearchParams({
    member_id: receive.receiverMemberId,
    ref_id: String(receive.refId),
    count: '10'
  });
  if (peerId) params.set('peer_id', peerId);
  if (beforeId !== undefined) params.set('before_id', String(beforeId));
  const url = `${NODESEEK_BASE_URL}/api/stardust/list?${params.toString()}`;
  const response = await fetchWithTimeout(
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
    { fetcher, signal }
  );
  const { data, parsedJson } = await readNodeSeekActionPayload(response, url);
  if (!response.ok)
    throw Object.assign(new Error(`NodeSeek Stardust 状态读取失败：HTTP ${response.status}`), {
      status: response.status
    });
  if (!parsedJson) throw new Error('NodeSeek Stardust 返回内容格式不正确');
  return data;
}

export async function fetchNodeSeekStardustPaymentPage(
  options: Omit<Parameters<typeof fetchStardustList>[0], 'peerId'>
): Promise<NodeSeekStardustPaymentPage> {
  const data = await fetchStardustList(options);
  if (options.signal?.aborted) throw new RequestCanceledError();
  return parseStardustPaymentPage(data, options.beforeId);
}

export async function fetchNodeSeekStardustStatus({
  currentMemberId,
  fetcher = fetch,
  receive,
  signal,
  userAgent
}: {
  currentMemberId?: string;
  fetcher?: Fetcher;
  receive: NodeSeekStardustReceive;
  signal?: AbortSignal;
  userAgent?: string;
}): Promise<NodeSeekStardustStatus> {
  const [firstPage, peerPayload] = await Promise.all([
    fetchNodeSeekStardustPaymentPage({ fetcher, receive, signal, userAgent }),
    currentMemberId ? fetchStardustList({ fetcher, peerId: currentMemberId, receive, signal, userAgent }) : undefined
  ]);
  if (signal?.aborted) throw new RequestCanceledError();
  return { ...statusForFirstPage(firstPage, peerPayload, receive.oneTime), firstPage };
}
