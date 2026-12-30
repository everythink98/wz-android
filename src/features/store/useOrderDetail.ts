import { useEffect } from 'react';
import type { StoreOrder } from '@/domain/store/commerce';
import type { StoreSystemStatus } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { AppDialog } from '@/ui/controls/appDialog';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { orderError, useOrderVisit } from './useOrderVisit';

export function availableOrderActions(order: StoreOrder, status?: StoreSystemStatus) {
  const grants = status?.features;
  return {
    paying: order.canPay && !!grants?.orderPayment,
    checking: order.canRefresh && !!grants?.orderPayment,
    cancelling: order.canCancel && !!grants?.orderCancel
  };
}

type Action = keyof ReturnType<typeof availableOrderActions>;
type Detail =
  | { phase: 'opening' }
  | { phase: 'reading' }
  | { phase: 'cashier' }
  | { phase: 'failed'; message: string }
  | { phase: 'ready' | 'refreshing' | Action; order: StoreOrder; message?: string; revealed?: boolean };

const opening: Detail = { phase: 'opening' };
const unavailable: Detail = { phase: 'failed', message: '暂时无法核对当前账号，请刷新订单。' };

export function useOrderDetail(orderNo: string) {
  const { state, store, live, ready, begin, invalidateOrder } = useOrderVisit<Detail>(opening, (previous) =>
    previous.phase === 'cashier' ? undefined : opening
  );
  const { gateway, status, active, paymentChecks, user } = store;
  const enabled = !!status?.features.orderRead;
  const key = JSON.stringify([user?.uid, orderNo]);

  function paymentReminder(order: StoreOrder) {
    if (order.paymentConfirming) return;
    const reason = paymentChecks.get(key)?.phase;
    if (reason === 'cashier') return '暂未确认付款。如已支付，请先核对支付状态。';
    if (reason === 'lost-receipt') return '支付结果未确认，请核对订单状态。';
  }

  async function run(action?: Action) {
    const order = state.phase === 'ready' ? state.order : undefined;
    if (!enabled || !user || (action && (!order || !availableOrderActions(order, live.current.status)[action]))) return;
    const step = begin(
      order ? { phase: action ?? 'refreshing', order, message: paymentReminder(order) } : { phase: 'reading' }
    );
    if (!step) return;
    const { signal, set, current } = step;
    if (!current()) return set(unavailable);
    let message: string | undefined;
    if (action && order) {
      // 退后台只结束页面。原单已有提醒时继续保留，否则这次核对持有记录，直到回执或明确终态。
      const check = action === 'checking' ? { phase: 'checking' as const } : undefined;
      if (check && !paymentChecks.has(key)) paymentChecks.set(key, check);
      try {
        if (action === 'paying') {
          const url = await gateway.paymentUrl(orderNo, signal, order.amount);
          if (!current()) return set(unavailable);
          if (availableOrderActions(order, live.current.status).paying) {
            await store.pay(url, signal, () => {
              if (signal.aborted) return;
              paymentChecks.set(key, { phase: 'cashier' });
              set({ phase: 'cashier' });
            });
            return set(current() || !live.current.active ? opening : unavailable);
          }
        } else if (action === 'checking') await gateway.refreshOrder(orderNo, signal);
        else await gateway.cancelOrder(orderNo, signal);
      } catch (error) {
        const valid = current(error);
        if (error instanceof StoreError && !error.mayHaveSent) message = orderError(error);
        else if (action === 'cancelling') message = '取消结果未确认，请核对订单状态。';
        else if (check ? paymentChecks.get(key) === check && (valid || error instanceof StoreError) : valid)
          paymentChecks.set(key, { phase: 'lost-receipt' });
        if (!valid) return set(unavailable);
      } finally {
        if (check && paymentChecks.get(key) === check) paymentChecks.delete(key);
      }
    }

    if (!current()) return set(unavailable);
    try {
      const updated = await gateway.order(orderNo, signal);
      if (!current()) return set(unavailable);
      if (
        !updated.paymentConfirming &&
        ['paid', 'delivered', 'completed', 'cancelled', 'expired'].includes(updated.status)
      )
        paymentChecks.delete(key);
      if (action === 'cancelling' && updated.status === 'cancelled') message = undefined;
      const reminder = paymentReminder(updated);
      set({
        phase: 'ready',
        order: updated,
        message: message && reminder ? message + '\n' + reminder : (message ?? reminder)
      });
      invalidateOrder(updated.productId);
    } catch (error) {
      set(current(error) ? { phase: 'failed', message: orderError(error) } : unavailable);
    }
  }
  const read = useLatestCallback(() => {
    void run();
  });
  useEffect(() => {
    if (active && enabled && state.phase === 'opening') read();
  }, [active, enabled, state, read]);

  async function cancel() {
    const signal = ready();
    if (
      state.phase === 'ready' &&
      signal &&
      (await AppDialog.ask(
        '取消这笔订单？',
        state.order.productName,
        { text: '确认取消', style: 'destructive' },
        { signal, cancelLabel: '保留订单' }
      ))
    )
      await run('cancelling');
  }
  return {
    state,
    refresh: () => void run(),
    pay: () => void run('paying'),
    check: () => void run('checking'),
    cancel,
    ready,
    setDeliveryVisible(revealed: boolean) {
      if (state.phase === 'ready' && ready()) begin({ ...state, revealed });
    }
  };
}
