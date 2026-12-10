import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import {
  summarizeNodeSeekStardustPaymentPages,
  type NodeSeekStardustPaymentPage,
  type NodeSeekStardustStatus
} from '@/domain/forum/nodeSeekStardust';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { fetchNodeSeekStardustPaymentPage } from '@/sources/nodeseek/stardust';
export { nodeSeekStardustReceiverName } from '@/sources/nodeseek/stardust';
export { fetchNodeSeekStardustPaymentPage };

function statusForFirstPage(
  firstPage: NodeSeekStardustPaymentPage,
  peerPage: NodeSeekStardustPaymentPage | undefined,
  oneTime: boolean
) {
  const { totals } = summarizeNodeSeekStardustPaymentPages([firstPage]);
  return {
    ...totals,
    paid: peerPage !== undefined && peerPage.records.length > 0,
    closed: oneTime && firstPage.records.length > 0
  };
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
  const [firstPage, peerPage] = await Promise.all([
    fetchNodeSeekStardustPaymentPage({ fetcher, receive, signal, userAgent }),
    currentMemberId
      ? fetchNodeSeekStardustPaymentPage({ fetcher, peerId: currentMemberId, receive, signal, userAgent })
      : undefined
  ]);
  if (signal?.aborted) throw new RequestCanceledError();
  return { ...statusForFirstPage(firstPage, peerPage, receive.oneTime), firstPage };
}
