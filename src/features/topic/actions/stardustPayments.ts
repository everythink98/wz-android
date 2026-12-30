import {
  nodeSeekStardustStatus,
  reconcileNodeSeekStardustStatus,
  type NodeSeekStardustPaymentPage,
  type NodeSeekStardustStatus
} from '@/domain/forum/nodeSeekStardust';
import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';

export const UNKNOWN_STARDUST_PAYMENT = '付款结果未知，请打开「付款记录」核对，切勿直接重复付款。';
export type PaymentOutcome = 'submitted' | 'canceled' | 'failed' | 'unknown';
type Payment =
  | { phase: 'paying'; oneTime: boolean; closed: boolean }
  | { phase: 'unknown'; review: symbol; oneTime: boolean; closed: boolean }
  | { phase: 'closed'; oneTime: true; closed: true };
type Card = {
  current: () => boolean;
  notify: () => void;
  read: (signal: AbortSignal) => Promise<NodeSeekStardustStatus>;
};
type Snapshot = { status: NodeSeekStardustStatus | null; pending?: AbortController };
type Records = {
  paymentKey: string;
  cards: Set<Card>;
  snapshot: Snapshot;
  oneTime: boolean;
  received: boolean;
  refresh?: AbortController;
};
const idle: Snapshot = { status: null };
const closed: Payment = { phase: 'closed', oneTime: true, closed: true };

export function stardustTransfer(
  payer: string | undefined,
  scope: string | null,
  { receiverMemberId, refId, oneTime }: NodeSeekStardustReceive
) {
  const paymentKey = JSON.stringify([payer, receiverMemberId.replace(/^0+(?=\d)/, ''), refId]);
  return { paymentKey, payer, oneTime, recordsKey: scope && JSON.stringify([scope, paymentKey]) };
}

// 付款结果随进程保留。查到的记录只属于仍在查看它们的登录会话。
export function createStardustPayments() {
  const payments = new Map<string, Payment>();
  const listeners = new Map<string, Set<() => void>>();
  const views = new Map<string, Records>();
  const recordsFor = (key: string | null) => (key ? views.get(key) : undefined);
  function update(key: string, value?: Payment) {
    if (value) payments.set(key, value);
    else payments.delete(key);
    listeners.get(key)?.forEach((notify) => notify());
  }
  function publish(view: Records, snapshot: Snapshot) {
    view.snapshot = snapshot;
    for (const card of view.cards) if (card.current()) card.notify();
  }
  // 卡片只持有本次读取。付款或核对期间获知的一次性限制随该笔付款保留。
  function observe(view: Records, evidence: { oneTime?: boolean; received?: boolean }) {
    const payment = payments.get(view.paymentKey);
    view.received ||= !!evidence.received;
    view.oneTime ||= !!evidence.oneTime || !!payment?.oneTime;
    if (!view.oneTime || payment?.closed) return;
    if (payment) {
      if (!payment.oneTime || view.received)
        update(view.paymentKey, { ...payment, oneTime: true, closed: view.received });
    } else if (view.received) update(view.paymentKey, closed);
  }
  function accept(view: Records, next: NodeSeekStardustStatus, pending?: AbortController) {
    const status = reconcileNodeSeekStardustStatus(view.snapshot.status, next);
    if (status.paymentCount || status.paid || status.closed) observe(view, { received: true });
    publish(view, { status, pending });
  }
  async function loadStatus(key: string | null, kind: 'initial' | 'refresh' | 'after-payment', oneTime = false) {
    const view = recordsFor(key);
    if (!view) return;
    observe(view, { oneTime });
    const { status, pending } = view.snapshot;
    if (kind === 'initial' && (status || pending)) return;
    const card = Array.from(view.cards).find((c) => c.current());
    if (!card) return;
    const operation = new AbortController();
    view.refresh?.abort();
    view.refresh = undefined;
    publish(view, { status, pending: operation });
    operation.signal.addEventListener('abort', () => pending?.abort(), { once: true });
    try {
      const next = await card.read(operation.signal);
      if (operation.signal.aborted || !Array.from(view.cards).some((c) => c.current())) return;
      // 付款前的在途结果可补空白，但不能覆盖更新的记录。
      if (view.snapshot.pending === operation) {
        pending?.abort();
        accept(view, next);
      } else if (!view.snapshot.status) accept(view, next, view.snapshot.pending);
    } catch {
      // 读取失败保留已确认的记录和付款占用。
    } finally {
      if (view.snapshot.pending === operation) publish(view, { status: view.snapshot.status });
    }
  }
  return {
    snapshot: (key: string) => payments.get(key),
    subscribe(key: string, notify: () => void) {
      const callbacks = listeners.get(key) ?? new Set<() => void>();
      callbacks.add(notify);
      listeners.set(key, callbacks);
      return () => {
        callbacks.delete(notify);
        if (!callbacks.size) listeners.delete(key);
      };
    },
    records: (key: string | null) => recordsFor(key)?.snapshot ?? idle,
    subscribeRecords(key: string | null, paymentKey: string, card: Card) {
      if (!key) return () => {};
      const view = views.get(key) ?? {
        paymentKey,
        cards: new Set<Card>(),
        snapshot: idle,
        oneTime: false,
        received: false
      };
      views.set(key, view);
      view.cards.add(card);
      return () => {
        view.cards.delete(card);
        if (!view.cards.size) {
          views.delete(key);
          view.snapshot.pending?.abort();
          view.refresh?.abort();
        }
      };
    },
    loadStatus,
    refreshRecords(key: string, operation: AbortController) {
      const view = views.get(key);
      if (!view) return operation.abort();
      view.snapshot.pending?.abort();
      view.refresh?.abort();
      view.refresh = operation;
    },
    observePayment(key: string | null) {
      const view = recordsFor(key);
      if (view) observe(view, { received: true });
    },
    acceptPages(
      { paymentKey, recordsKey, payer, oneTime }: ReturnType<typeof stardustTransfer>,
      pages: readonly NodeSeekStardustPaymentPage[],
      review?: symbol
    ) {
      const view = recordsFor(recordsKey);
      if (!view || view.paymentKey !== paymentKey || !pages.length) return;
      const payment = payments.get(paymentKey);
      if (
        review &&
        (payment?.phase !== 'unknown' || payment.review !== review || pages.at(-1)?.continuation.kind !== 'end')
      )
        return;
      observe(view, { oneTime });
      if (review) view.snapshot.pending?.abort();
      accept(
        view,
        nodeSeekStardustStatus({ pages, currentMemberId: payer, oneTime: view.oneTime }),
        review ? undefined : view.snapshot.pending
      );
      if (review) update(paymentKey, payments.get(paymentKey)?.closed ? closed : undefined);
    },
    paymentCommand(
      payer: string | undefined,
      scope: string | null,
      send: (receive: NodeSeekStardustReceive) => Promise<PaymentOutcome>
    ) {
      return async (input: NodeSeekStardustReceive): Promise<PaymentOutcome> => {
        const { paymentKey: key, recordsKey, oneTime } = stardustTransfer(payer, scope, input);
        if (payments.has(key)) return 'canceled';
        const single = oneTime || Array.from(views.values()).some((view) => view.paymentKey === key && view.oneTime);
        update(key, { phase: 'paying', oneTime: single, closed: false });
        let result: PaymentOutcome = 'failed';
        try {
          return (result = await send(input));
        } finally {
          const paid = result === 'submitted';
          const attempt = payments.get(key)!;
          if (result === 'unknown') update(key, { ...attempt, phase: 'unknown', review: Symbol() });
          else update(key, attempt.closed || (paid && attempt.oneTime) ? closed : undefined);
          if (paid || result === 'unknown') void loadStatus(recordsKey, 'after-payment', attempt.oneTime);
        }
      };
    }
  };
}
