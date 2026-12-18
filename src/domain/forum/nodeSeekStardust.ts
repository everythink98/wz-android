type NodeSeekStardustPayment = {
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
  paid: boolean | null;
  closed: boolean;
  pages?: readonly NodeSeekStardustPaymentPage[];
};

export function reconcileNodeSeekStardustStatus(previous: NodeSeekStardustStatus | null, next: NodeSeekStardustStatus) {
  if (!previous) return next;
  return {
    ...next,
    closed: previous.closed || next.closed,
    paid: next.paid ?? previous.paid
  };
}

export function nodeSeekStardustStatus({
  pages,
  currentMemberId,
  oneTime,
  peerPage
}: {
  pages: readonly NodeSeekStardustPaymentPage[];
  currentMemberId?: string;
  oneTime: boolean;
  peerPage?: NodeSeekStardustPaymentPage;
}): NodeSeekStardustStatus {
  const { records, totals } = summarizeNodeSeekStardustPaymentPages(pages);
  const payerId = Number(currentMemberId);
  const paid = Boolean(peerPage?.records.length) || records.some((record) => record.payerId === payerId);
  return {
    ...totals,
    pages,
    paid: !paid && currentMemberId && !peerPage ? null : paid,
    closed: oneTime && (records.length > 0 || paid)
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
