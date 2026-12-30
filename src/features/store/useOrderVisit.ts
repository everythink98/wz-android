import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { StoreError } from '@/domain/store/store';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';
import { useStore } from './StoreContext';

export function orderError(error: unknown) {
  return error instanceof StoreError ? error.message : '暂时无法核对订单，请重试。';
}

export function useOrderVisit<S extends { phase: string }>(
  initial: S,
  suspend: (current: S) => S | undefined,
  open: () => Promise<void>
) {
  const store = useStore();
  const live = useCommittedRef(store);
  const client = useQueryClient();

  // 结算和订单详情的页面 key 已区分访问范围与商品或订单。这里处理同页暂停和恢复。
  const [state, latest, publish] = useImmediateState<S>(initial);
  const controller = useRef<AbortController | null>(null);
  const reset = useLatestCallback((next: S) => {
    controller.current?.abort();
    controller.current = new AbortController();
    publish(next);
  });
  const pause = useLatestCallback(() => {
    const next = suspend(latest.current);
    // 已挂载的收银台继续持有原操作。
    if (next !== undefined) reset(next);
  });
  useLayoutEffect(() => {
    if (!controller.current || controller.current.signal.aborted) reset(initial);
    const unsubscribe = subscribeBackground(pause);
    return () => {
      unsubscribe();
      controller.current?.abort();
    };
  }, [pause, initial, reset]);
  useLayoutEffect(() => {
    if (!store.owned) reset(initial);
    else if (!store.active) pause();
  }, [store.owned, store.active, pause, initial, reset]);

  // 挂载的收银台未回到初始阶段，恢复前台时不抢先查单。
  const resume = useLatestCallback(open);
  const readable = store.active && !!store.status?.features.orderRead;
  useEffect(() => {
    if (readable && state.phase === initial.phase) void resume();
  }, [readable, state, initial, resume]);

  function activeSignal() {
    const signal = controller.current?.signal;
    if (signal && state === latest.current && !signal.aborted && live.current.active) return signal;
  }
  function ready() {
    const signal = activeSignal();
    if (signal && live.current.isCurrent()) return signal;
  }
  function edit(next: S) {
    if (ready()) publish(next);
  }
  function begin(next: S) {
    const signal = activeSignal();
    if (!signal) return;
    publish(next);
    return {
      signal,
      set: (result: S) => {
        if (!signal.aborted) publish(result);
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
  return { store, live, state, ready, edit, begin, invalidateOrder };
}
