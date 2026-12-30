import { useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { StoreError } from '@/domain/store/store';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';
import { useStore } from './StoreContext';

export function orderError(error: unknown) {
  return error instanceof StoreError ? error.message : '暂时无法核对订单，请重试。';
}

// 操作必须消费用户点击时看到的那一版。提交给 React 之前先同步替换，连点不能再消费一次。
function orderVisit<S>(initial: S) {
  let value = initial;
  let controller = new AbortController();
  let notify = () => {};
  function set(next: S) {
    value = next;
    notify();
  }
  return {
    subscribe(listener: () => void) {
      notify = listener;
      return () => {
        notify = () => {};
      };
    },
    read: () => value,
    signal: () => controller.signal,
    set,
    reset(next: S) {
      controller.abort();
      controller = new AbortController();
      set(next);
    },
    close: () => controller.abort()
  };
}

export function useOrderVisit<S>(initial: S, suspend: (current: S) => S | undefined) {
  const store = useStore();
  const live = useCommittedRef(store);
  const client = useQueryClient();

  // 结算和订单详情的页面 key 已区分访问范围与商品或订单。这里处理同页暂停和恢复。
  const [visit] = useState(() => orderVisit(initial));
  const state = useSyncExternalStore(visit.subscribe, visit.read);
  const pause = useLatestCallback(() => {
    const next = suspend(visit.read());
    // 唯一例外是已经挂载且仍属于当前页面的收银台。
    if (next !== undefined) visit.reset(next);
  });
  useLayoutEffect(() => {
    if (visit.signal().aborted) visit.reset(initial);
    const unsubscribe = subscribeBackground(pause);
    return () => {
      unsubscribe();
      visit.close();
    };
  }, [visit, pause, initial]);
  useLayoutEffect(() => {
    if (!store.owned) visit.reset(initial);
    else if (!store.active) pause();
  }, [store.owned, store.active, pause, initial, visit]);

  function ready() {
    if (state === visit.read() && !visit.signal().aborted && live.current.active && live.current.isCurrent())
      return visit.signal();
  }
  function begin(next: S) {
    if (state !== visit.read() || visit.signal().aborted || !live.current.active) return;
    const signal = visit.signal();
    visit.set(next);
    return {
      signal,
      set: (result: S) => {
        if (!signal.aborted) visit.set(result);
      },
      current: (error?: unknown) =>
        !signal.aborted &&
        live.current.isCurrent() &&
        !(error instanceof StoreError && (error.code === 'SESSION_CHANGED' || error.status === 401))
    };
  }
  function invalidateOrder(productId?: string) {
    const keys = [['orders'], ['coupons']];
    if (productId) keys.push(['product', productId]);
    for (const key of keys)
      void client.invalidateQueries({ queryKey: [...store.queryKey, ...key], refetchType: 'none' });
  }
  return { store, live, state, ready, begin, invalidateOrder };
}
