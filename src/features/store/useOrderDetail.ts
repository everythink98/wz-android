import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StoreSystemStatus } from '@/domain/store/catalog';
import type { StoreOrder } from '@/domain/store/commerce';
import { StoreError } from '@/domain/store/store';
import { AppDialog } from '@/ui/controls/appDialog';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useOrderVisit } from './useOrderVisit';

export function availableOrderActions(order: StoreOrder, status: StoreSystemStatus | undefined) {
  const features = status?.features.orderRead ? status.features : undefined;
  return {
    paying: order.canPay && order.amount !== undefined && features?.orderPayment === true,
    checking: order.canRefresh && features?.orderPayment === true,
    cancelling: order.canCancel && features?.orderCancel === true
  };
}

type Action = keyof ReturnType<typeof availableOrderActions>;
type Feedback = 'cashier-closed' | { error: string };
type Detail =
  | { phase: 'opening'; feedback?: Feedback }
  | { phase: 'cashier' }
  | { phase: 'failed'; message: string }
  | { phase: 'ready' | 'refreshing' | Action; order: StoreOrder; message?: string; revealed?: boolean };

function failure(error: unknown, fallback: string) {
  return error instanceof StoreError && !error.mayHaveSent ? error.message : fallback;
}

function actionMessage(order: StoreOrder, feedback?: Feedback) {
  if (order.status !== 'pending' && order.status !== 'paying') return;
  if (feedback !== 'cashier-closed') return feedback?.error;
  if (!order.paymentConfirming) return '暂未确认付款。如已支付，请先核对支付状态。';
}

export function useOrderDetail(orderNo: string) {
  const { store, live, state, resume, visit, ready, publish } = useOrderVisit<Detail>(
    { phase: 'opening' },
    { phase: 'failed', message: '暂时无法核对当前账号，请刷新订单。' },
    (detail) => detail.phase === 'cashier'
  );
  const client = useQueryClient();
  const { gateway, queryKey } = store;

  // Keep fulfillment data local to this active page. A payment callback, a
  // mutation receipt and a navigation redirect never stand in for the order.
  async function read(signal: AbortSignal, feedback?: Feedback) {
    try {
      const order = await gateway.order(orderNo, signal);
      if (!resume(signal)) return;
      publish({ phase: 'ready', order, message: actionMessage(order, feedback) });
      void client.invalidateQueries({ queryKey: [...queryKey, 'orders'] });
      if (order.status === 'cancelled' || order.status === 'refunded' || order.status === 'expired') {
        void client.invalidateQueries({ queryKey: [...queryKey, 'coupons'] });
        if (order.productId) void client.invalidateQueries({ queryKey: [...queryKey, 'product', order.productId] });
      }
    } catch (error) {
      if (resume(signal)) publish({ phase: 'failed', message: failure(error, '暂时无法核对订单状态，请刷新后重试。') });
    }
  }
  const start = useLatestCallback(() => {
    if (!store.active) {
      if (state.phase !== 'cashier' && state.phase !== 'opening') publish({ phase: 'opening' });
      return;
    }
    if (state.phase !== 'opening') return;
    const signal = visit();
    if (signal) void read(signal, state.feedback);
  });
  useEffect(start, [start, store.active, state.phase]);

  function refresh() {
    const signal = ready();
    if (!signal || (state.phase !== 'ready' && state.phase !== 'failed')) return;
    if (state.phase === 'failed') return publish({ phase: 'opening' });
    publish({ phase: 'refreshing', order: state.order });
    void read(signal);
  }
  async function act(phase: Action) {
    const signal = ready();
    if (!signal || state.phase !== 'ready') return;
    const { order } = state;
    if (!availableOrderActions(order, live.current.status)[phase]) return;
    publish({ phase, order });
    let feedback: Feedback | undefined;
    try {
      if (phase === 'paying') {
        const url = await gateway.paymentUrl(orderNo, signal, order.amount);
        if (!resume(signal)) return;
        if (availableOrderActions(order, live.current.status).paying) {
          // Only a mounted cashier may survive backgrounding. Until then the
          // foreground signal must still cancel LDC checks and WebView setup.
          await live.current.pay(url, signal, () => {
            if (!signal.aborted) publish({ phase: 'cashier' });
          });
          feedback = 'cashier-closed';
        }
      } else if (phase === 'cancelling') {
        await gateway.cancelOrder(orderNo, signal);
      } else {
        await gateway.refreshOrder(orderNo, signal);
      }
    } catch (error) {
      if (signal.aborted || (live.current.active && !resume(signal, error))) return;
      feedback = {
        error: failure(
          error,
          phase === 'cancelling' ? '取消结果未确认，请核对订单状态。' : '支付结果未确认，请核对订单状态。'
        )
      };
    }
    if (signal.aborted) return;
    // A cashier may settle on a different foreground visit. Re-enter through
    // the current page's gateway, deferring the read while still backgrounded.
    if (phase === 'paying') return publish({ phase: 'opening', feedback });
    if (resume(signal)) await read(signal, feedback);
  }
  function cancel() {
    const signal = ready();
    if (!signal || state.phase !== 'ready' || !availableOrderActions(state.order, live.current.status).cancelling)
      return;
    AppDialog.confirm(
      '取消这笔订单？',
      `取消后无法继续支付「${state.order.productName}」。`,
      { text: '确认取消', style: 'destructive', onPress: () => void act('cancelling') },
      { signal, cancelLabel: '保留订单' }
    );
  }
  function setDeliveryVisible(revealed: boolean) {
    if (state.phase === 'ready' && state.order.deliveryContent && ready()) publish({ ...state, revealed });
  }
  return {
    state,
    refresh,
    cancel,
    pay: () => void act('paying'),
    check: () => void act('checking'),
    ready,
    setDeliveryVisible
  };
}
