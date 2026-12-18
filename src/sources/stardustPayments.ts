import {
  nodeSeekStardustStatus,
  summarizeNodeSeekStardustPaymentPages,
  type NodeSeekStardustStatus
} from '@/domain/forum/nodeSeekStardust';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { fetchNodeSeekStardustPaymentPage, type NodeSeekStardustRead } from '@/sources/nodeseek/stardust';
export { nodeSeekStardustReceiverName } from '@/sources/nodeseek/stardust';
export { fetchNodeSeekStardustPaymentPage, type NodeSeekStardustRead };

export async function fetchNodeSeekStardustStatus({
  currentMemberId,
  fetcher = fetch,
  ...read
}: Omit<NodeSeekStardustRead, 'fetcher'> & {
  currentMemberId?: string;
  fetcher?: Fetcher;
}): Promise<NodeSeekStardustStatus> {
  const [overall, peer] = await Promise.allSettled([
    fetchNodeSeekStardustPaymentPage({ ...read, fetcher }),
    currentMemberId ? fetchNodeSeekStardustPaymentPage({ ...read, fetcher, peerId: currentMemberId }) : undefined
  ]);
  const { receive, signal } = read;
  if (signal?.aborted) throw new RequestCanceledError();
  const peerPage = peer.status === 'fulfilled' ? peer.value : undefined;
  if (overall.status === 'fulfilled') {
    return nodeSeekStardustStatus({ pages: [overall.value], currentMemberId, oneTime: receive.oneTime, peerPage });
  }
  // A verified personal payment proves closure, but is never the first page of the public payment list.
  if (!peerPage?.records.length) throw overall.reason;
  const { totals } = summarizeNodeSeekStardustPaymentPages([peerPage]);
  return { ...totals, paid: true, closed: receive.oneTime, partial: true };
}
