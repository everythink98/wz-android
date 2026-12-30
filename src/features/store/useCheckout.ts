import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { storePurchaseBlock, type StoreProduct } from '@/domain/store/catalog';
import { isStoreQuantity, sameStoreOrderIntent } from '@/domain/store/commerce';
import { StoreError, formatStorePrice } from '@/domain/store/store';
import type { StoreSubmission } from '@/sources/storeGateway';
import { AppDialog } from '@/ui/controls/appDialog';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { StoreContextValue } from './StoreContext';
import { confirmProductSummary } from './productStock';
import { orderError, useOrderVisit } from './useOrderVisit';
import { maximum, offerChange, terms, type Offer, type Selection } from './offer';

type Pending = Exclude<StoreSubmission, { state: 'created' }>;
type Checkout = { selection: Selection; message?: string } & (
  | { phase: 'paused' }
  | { phase: 'opening' }
  | { phase: 'failed'; message: string }
  | { phase: 'pending' | 'recovering' | 'retrying' | 'clearing'; pending: Pending }
  | { phase: 'pricing'; product: StoreProduct }
  | { phase: 'quote-failed'; product: StoreProduct; message: string }
  | ({ phase: 'editing' | 'checking' | 'submitting' } & Offer)
);
type Command = 'open' | 'submit' | 'recovering' | 'retrying' | 'clearing' | number;
const initial: Checkout = { phase: 'paused', selection: { quantity: 1 } };

function quoteBlock({ status }: Pick<StoreContextValue, 'status'>) {
  if (!status?.features.orderCreate) return '暂时无法创建订单';
  if (!status.features.couponClaim) return '目前无法核价，请稍后重试。';
}

export function checkoutAvailability(
  draft: Partial<Offer> & { product: StoreProduct; selection: Selection },
  store: Pick<StoreContextValue, 'user' | 'status'>
) {
  const { product, selection, quote } = draft;
  const limit = maximum(product, quote);
  const block =
    quoteBlock(store) ||
    storePurchaseBlock(product, store.user, store.status) ||
    (!limit
      ? '暂无可兑换数量，请稍后重新核价。'
      : selection.quantity > limit
        ? '超出本次可兑换数量，请调整数量。'
        : undefined);
  return { block, limit };
}

function retrySummary(offer: Offer) {
  const { product: p, selection, quote } = offer;
  const intent = terms(offer);
  const coupon = quote.coupons.find((c) => c.claimId === intent.couponClaimId);
  const summary = [
    p.name,
    p.sellerUsername && '@' + p.sellerUsername,
    p.productType === 'cdk' ? '卡密' : '普通商品',
    p.autoDelivery ? '自动发货' : '卖家发货',
    p.isTestMode && '测试商品',
    selection.quantity + ' 件',
    coupon?.name ?? '未使用优惠券',
    formatStorePrice(intent.expectedAmount) + ' LDC'
  ]
    .filter(Boolean)
    .join(' · ');
  return p.description ? summary + '\n\n商品说明\n' + p.description : summary;
}

export function useCheckout(productId: string) {
  const client = useQueryClient();
  const { state, store, live, ready, begin, invalidateOrder } = useOrderVisit<Checkout>(initial, ({ selection }) => ({
    phase: 'paused',
    selection
  }));
  const { gateway, active } = store;

  async function run(command: Command) {
    let selection = state.selection;
    let busy: Checkout;
    const pending = state.phase === 'pending' ? state.pending : undefined;
    if (command === 'open') busy = { phase: 'opening', selection };
    else if (command === 'submit') {
      if (state.phase !== 'editing' || checkoutAvailability(state, live.current).block) return;
      busy = { ...state, phase: 'checking' };
    } else if (typeof command === 'number') {
      if (
        (state.phase !== 'editing' && state.phase !== 'quote-failed') ||
        !isStoreQuantity(command) ||
        command > checkoutAvailability(state, live.current).limit
      )
        return;
      selection = { ...selection, quantity: command };
      busy = { phase: 'pricing', product: state.product, selection };
    } else {
      if (!pending || (command !== 'recovering' && pending.state !== 'missing')) return;
      busy = { phase: command, pending, selection };
    }
    const step = begin(busy);
    if (!step) return;
    const { signal, set, current } = step;
    const pendingView = (pending: Pending, message?: string) => set({ phase: 'pending', pending, selection, message });
    const opened = (result: StoreSubmission) => {
      if (!current()) return;
      if (result.state === 'created') store.replace({ kind: 'order', orderNo: result.orderNo });
      else {
        selection = { quantity: result.intent.quantity, coupon: result.intent.couponClaimId ?? null };
        pendingView(result);
      }
    };
    function guard() {
      if (!current()) throw new StoreError('暂时无法核对当前账号，请重新加载。', 'SESSION_CHANGED');
    }
    async function price(known?: StoreProduct): Promise<Offer> {
      guard();
      const reason = quoteBlock(live.current);
      if (reason) throw new StoreError(reason);
      const product = known ?? (await gateway.product(productId, signal));
      guard();
      if (!known) {
        // 核价前读取的也是完整商品详情。即使已售罄，也要更新详情和列表。
        client.setQueriesData<StoreProduct>({ queryKey: [...store.queryKey, 'product'] }, (old) =>
          old?.id === product.id ? product : undefined
        );
        confirmProductSummary(client, store.queryKey, product);
      }
      if (product.id !== productId) {
        if (command === 'open') store.replace({ kind: 'checkout', productId: product.id });
        throw new StoreError('商品编号已变化，请先核对原订单。');
      }
      const block = storePurchaseBlock(product, live.current.user, live.current.status);
      if (block) throw new StoreError(block);
      const quantity = Math.min(selection.quantity, maximum(product));
      const quote = await gateway.quoteOrder(productId, quantity, signal);
      guard();
      return { product, quote, selection: { ...selection, quantity } };
    }
    async function review(message?: string) {
      const result = await gateway.recoverOrder(productId, signal);
      if (result) return opened(result);
      const offer = await price();
      set({ ...offer, phase: 'editing', message });
    }

    try {
      guard();
      if (command === 'open') return await review();
      if (command === 'recovering' && pending) return opened(await pending.check(signal));
      if (typeof command === 'number' && busy.phase === 'pricing') {
        set({ ...(await price(busy.product)), phase: 'editing' });
        return;
      }
      let offer: Offer;
      if (pending?.state === 'missing') {
        const previous = command === 'retrying' ? await price() : undefined;
        const matches =
          previous &&
          !checkoutAvailability(previous, live.current).block &&
          sameStoreOrderIntent(pending.intent, terms(previous));
        if (!matches) {
          const yes = previous
            ? await AppDialog.ask(
                '原订单条件已变化',
                '原金额、优惠券或限购条件已变化。再次查无原单后，可返回结算页重新选择，不会自动下单。',
                { text: '重新选择' },
                { signal }
              )
            : await AppDialog.ask(
                '移除这条待核对记录？',
                '仅在士多再次确认没有这笔订单时移除本机记录。不会提交或取消订单。',
                { text: '确认移除', style: 'destructive' },
                { signal, cancelLabel: '保留记录' }
              );
          if (!yes) return pendingView(pending);
          guard();
          const result = await pending.remove(signal);
          guard();
          if (result) return opened(result);
          if (!previous) {
            store.notify('未查到这笔订单，已移除本机记录');
            return store.back();
          }
          return set({ ...previous, phase: 'editing' });
        }
        if (!(await AppDialog.ask('重试这笔订单？', retrySummary(previous), { text: '重试原订单' }, { signal })))
          return pendingView(pending);
        offer = previous;
      } else if (state.phase === 'editing') offer = state;
      else return;

      const fresh = await price();
      const change = offerChange(offer, fresh);
      const { block } = checkoutAvailability(fresh, live.current);
      if (change || block) {
        const message = block ?? change + '，请核对后重新确认。';
        return pending ? pendingView(pending, message) : set({ ...fresh, phase: 'editing', message });
      }
      try {
        if (!pending) set({ ...fresh, phase: 'submitting' });
        const result =
          pending?.state === 'missing' ? await pending.retry(signal) : await gateway.submitOrder(terms(fresh), signal);
        opened(result);
      } catch (error) {
        if (!current(error) || (error instanceof StoreError && error.code === 'ORDER_CHANGED')) throw error;
        await review(orderError(error));
      } finally {
        if (current()) invalidateOrder(productId);
      }
    } catch (error) {
      const message = orderError(error);
      if (pending && current(error)) pendingView(pending, message);
      else if (busy.phase === 'pricing' && current(error)) set({ ...busy, phase: 'quote-failed', message });
      else set({ phase: 'failed', message, selection });
    }
  }

  const start = useLatestCallback(() => {
    void run('open');
  });
  useEffect(() => {
    if (active && state.phase === 'paused') start();
  }, [active, state, start]);
  const intent = 'quote' in state ? terms(state) : undefined;
  return {
    state,
    terms:
      intent && 'quote' in state
        ? { intent, coupon: state.quote.coupons.find((item) => item.claimId === intent.couponClaimId) }
        : undefined,
    reload: () => void run('open'),
    setQuantity: (quantity: number) => void run(quantity),
    selectCoupon: (coupon: string | null) => {
      if (state.phase === 'editing' && ready())
        begin({ ...state, selection: { ...state.selection, coupon }, message: undefined });
    },
    submit: () => void run('submit'),
    lookup: () => void run('recovering'),
    retry: () => void run('retrying'),
    confirmClear: () => void run('clearing')
  };
}
