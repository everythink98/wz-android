import {
  nodeSeekStardustStatus,
  reconcileNodeSeekStardustStatus,
  type NodeSeekStardustPaymentPage,
  type NodeSeekStardustStatus
} from '@/domain/forum/nodeSeekStardust';
import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';

export const UNKNOWN_STARDUST_PAYMENT = '付款结果未知，请打开「付款记录」核对，切勿直接重复付款。';

export type PaymentOutcome = 'submitted' | 'canceled' | 'failed' | 'unknown';
type PaymentReview = { oneTime: boolean };
type Payment =
  | { phase: 'paying'; closed: boolean }
  | { phase: 'unknown'; closed: boolean; review: PaymentReview }
  | { phase: 'closed'; closed: true };
type StatusRead = 'initial' | 'refresh' | 'after-payment';
type PaymentRecords = {
  status: NodeSeekStardustStatus | null;
  pending?: { kind: StatusRead; operation: AbortController; result: Promise<NodeSeekStardustStatus | null> };
};
type CardSubscriber = {
  current: () => boolean;
  notify: () => void;
  read: (signal: AbortSignal) => Promise<NodeSeekStardustStatus>;
};
type OpenCards = {
  paymentKey: string;
  listeners: Set<CardSubscriber>;
  records: PaymentRecords;
  page?: AbortController;
  evidence?: 'one-time' | 'payment';
};
const emptyRecords: PaymentRecords = { status: null };
const closedPayment: Payment = { phase: 'closed', closed: true };

export function stardustTransfer(
  payer: string | undefined,
  scope: string | null,
  { receiverMemberId, refId, oneTime }: NodeSeekStardustReceive
) {
  const paymentKey = JSON.stringify([payer, receiverMemberId.replace(/^0+(?=\d)/, ''), refId]);
  return { paymentKey, recordsKey: scope && JSON.stringify([scope, paymentKey]), payer, oneTime };
}

export function createStardustPayments() {
  // Guards follow the transfer across visits. Records live only while this session has a card open.
  const receipts = new Map<string, Payment>();
  const listeners = new Map<string, Set<() => void>>();
  const openCards = new Map<string, OpenCards>();
  const publish = (key: string, payment?: Payment) => {
    if (payment) receipts.set(key, payment);
    else receipts.delete(key);
    listeners.get(key)?.forEach((listener) => listener());
  };
  // A marker and a receipt may arrive in either order, including from different copies of the card.
  const observe = (group: OpenCards, evidence: 'one-time' | 'payment') => {
    if (!group.evidence) group.evidence = evidence;
    if (group.evidence === evidence) return;
    const payment = receipts.get(group.paymentKey);
    if (!payment?.closed) publish(group.paymentKey, payment ? { ...payment, closed: true } : closedPayment);
  };
  const updateRecords = (group: OpenCards, records: PaymentRecords) => {
    group.records = records;
    if (records.status?.paymentCount || records.status?.paid) observe(group, 'payment');
    group.listeners.forEach((listener) => {
      if (listener.current()) listener.notify();
    });
  };
  const replaceFirstPage = (group: OpenCards, status: NodeSeekStardustStatus) => {
    group.page?.abort();
    group.page = undefined;
    updateRecords(group, { status: reconcileNodeSeekStardustStatus(group.records.status, status) });
  };
  const loadStatus = async (key: string | null, kind: StatusRead, oneTime = false) => {
    const group = key && openCards.get(key);
    if (!group) return;
    if (oneTime) observe(group, 'one-time');
    const { pending, status } = group.records;
    if (kind === 'initial' && status) return;
    if (kind !== 'after-payment' && pending) return;
    let owner: CardSubscriber | undefined;
    for (const card of group.listeners) if (card.current()) owner = card;
    if (!owner) return;
    pending?.operation.abort();
    group.page?.abort();
    group.page = undefined;
    const operation = new AbortController();
    const result = owner.read(operation.signal).catch(() => null);
    updateRecords(group, { status, pending: { kind, operation, result } });
    const next = await result;
    if (operation.signal.aborted) return;
    if (next) replaceFirstPage(group, next);
    else updateRecords(group, { status: group.records.status });
  };
  const refreshAfterPayment = async (key: string, origin: OpenCards | undefined) => {
    const group = openCards.get(key);
    if (!group) return;
    // Keep the later visit's first page as a fallback. A prior payment cannot confirm this transfer.
    const pending = group.records.pending;
    if (group !== origin && pending) {
      await pending.result;
      if (pending.operation.signal.aborted || openCards.get(key) !== group || group.records.pending) return;
    }
    await loadStatus(key, 'after-payment');
  };
  return {
    subscribe(key: string, listener: () => void) {
      const group = listeners.get(key) ?? new Set<() => void>();
      listeners.set(key, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size && listeners.get(key) === group) listeners.delete(key);
      };
    },
    snapshot: (key: string) => receipts.get(key),
    subscribeRecords(key: string | null, paymentKey: string, listener: CardSubscriber) {
      if (!key) return () => {};
      const group: OpenCards = openCards.get(key) ?? { paymentKey, listeners: new Set(), records: emptyRecords };
      openCards.set(key, group);
      group.listeners.add(listener);
      return () => {
        group.listeners.delete(listener);
        if (group.listeners.size || openCards.get(key) !== group) return;
        openCards.delete(key);
        group.records.pending?.operation.abort();
        group.page?.abort();
      };
    },
    records: (key: string | null) => (key && openCards.get(key)?.records) || emptyRecords,
    loadStatus,
    beginPage(key: string, operation: AbortController, beforeId?: number) {
      const group = openCards.get(key);
      if (!group) return;
      const { pending, status } = group.records;
      // Only a fresh first page can supersede an initial read. A cursor belongs to the old first page.
      if (beforeId === undefined && pending?.kind === 'initial') {
        pending.operation.abort();
        updateRecords(group, { status });
      }
      group.page?.abort();
      group.page = operation;
    },
    observePayment(key: string | null) {
      const group = key && openCards.get(key);
      if (group) observe(group, 'payment');
    },
    acceptPages(
      { paymentKey, recordsKey, payer, oneTime }: ReturnType<typeof stardustTransfer>,
      pages: readonly NodeSeekStardustPaymentPage[],
      review?: PaymentReview
    ) {
      const group = recordsKey && openCards.get(recordsKey);
      if (!group || group.paymentKey !== paymentKey) return;
      const status = nodeSeekStardustStatus({ pages, currentMemberId: payer, oneTime: review?.oneTime ?? oneTime });
      if (!review) {
        group.page = undefined;
        // Keep a successful continuation visible if the newer first page fails. Its read retains ownership.
        updateRecords(group, {
          ...group.records,
          status: reconcileNodeSeekStardustStatus(group.records.status, status)
        });
        return;
      }
      const payment = receipts.get(paymentKey);
      if (payment?.phase !== 'unknown' || payment.review !== review || pages.at(-1)?.continuation.kind !== 'end')
        return;
      group.records.pending?.operation.abort();
      replaceFirstPage(group, status);
      const closed = receipts.get(paymentKey)?.closed || (review.oneTime && status.closed);
      publish(paymentKey, closed ? closedPayment : undefined);
    },
    paymentCommand(
      payer: string | undefined,
      scope: string | null,
      send: (receive: NodeSeekStardustReceive) => Promise<PaymentOutcome>
    ) {
      return async (input: NodeSeekStardustReceive): Promise<PaymentOutcome> => {
        const receive = { ...input };
        const { paymentKey: key, recordsKey, oneTime } = stardustTransfer(payer, scope, receive);
        if (!scope || receipts.has(key)) return 'canceled';
        const origin = recordsKey ? openCards.get(recordsKey) : undefined;
        const singleUse = oneTime || origin?.evidence === 'one-time';
        publish(key, { phase: 'paying', closed: false });
        let outcome: PaymentOutcome | undefined;
        try {
          outcome = await send(receive);
          return outcome;
        } finally {
          const group = recordsKey && openCards.get(recordsKey);
          if (group && outcome === 'submitted') observe(group, 'payment');
          const closed = Boolean(receipts.get(key)?.closed) || (outcome === 'submitted' && singleUse);
          if (outcome === 'unknown') publish(key, { phase: 'unknown', closed, review: { oneTime: singleUse } });
          else publish(key, closed ? closedPayment : undefined);
          if (recordsKey && outcome && outcome !== 'canceled') void refreshAfterPayment(recordsKey, origin);
        }
      };
    }
  };
}
