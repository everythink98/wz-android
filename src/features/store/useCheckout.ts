import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { storePurchaseBlock, type StoreProduct } from '@/domain/store/catalog';
import { isStoreAmount, type StoreOrderIntent, type StoreQuote, type StoreSubmission } from '@/domain/store/commerce';
import { formatStorePrice, StoreError } from '@/domain/store/store';
import { AppDialog } from '@/ui/controls/appDialog';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useOrderVisit } from './useOrderVisit';

// undefined keeps the site's recommended coupon, null preserves a deliberate opt-out.
type CouponSelection = string | undefined | null;
type Draft = { product: StoreProduct; quantity: number; selection: CouponSelection };
type Preferences = Pick<Draft, 'quantity' | 'selection'>;
type Priced = Draft & { quote: StoreQuote };
type Unresolved = Exclude<StoreSubmission, { state: 'created' }>;
type Resolution = 'recovering' | 'retrying' | 'clearing';
type Checkout =
  | { phase: 'opening' }
  | { phase: 'paused'; previous?: Preferences }
  | { phase: 'failed'; message: string; previous?: Preferences }
  | { phase: Resolution; pending: Unresolved }
  | { phase: 'pending'; pending: Unresolved; message?: string }
  | ({ phase: 'pricing' } & Draft)
  | ({ phase: 'quote-failed'; message: string } & Draft)
  | ({ phase: 'editing'; message?: string } & Priced)
  | ({ phase: 'checking' | 'submitting' } & Priced);

function validCoupons(quote: StoreQuote) {
  return quote.coupons.filter((coupon) => coupon.eligible && isStoreAmount(coupon.payableAmount));
}

export function chosenCoupon({ quote, selection }: Pick<Priced, 'quote' | 'selection'>) {
  const eligible = validCoupons(quote);
  return selection === undefined ? eligible[0] : eligible.find((coupon) => coupon.claimId === selection);
}

function purchaseIntent(priced: Priced): StoreOrderIntent {
  const coupon = chosenCoupon(priced);
  return {
    productId: priced.product.id,
    quantity: priced.quantity,
    ...(coupon ? { couponClaimId: coupon.claimId } : {}),
    expectedAmount: coupon?.payableAmount ?? priced.quote.productSubtotal
  };
}

function matchesIntent(offer: Priced, original: StoreOrderIntent) {
  const intent = purchaseIntent(offer);
  return (
    intent.productId === original.productId &&
    intent.quantity === original.quantity &&
    intent.expectedAmount === original.expectedAmount &&
    intent.couponClaimId === original.couponClaimId
  );
}

function sameOffer(before: Priced, after: Priced) {
  const { product, quote } = after;
  return (
    matchesIntent(after, purchaseIntent(before)) &&
    before.quote.productSubtotal === quote.productSubtotal &&
    before.quote.originalPrice === quote.originalPrice &&
    before.product.name === product.name &&
    before.product.sellerUserId === product.sellerUserId &&
    before.product.sellerSite === product.sellerSite &&
    before.product.autoDelivery === product.autoDelivery &&
    before.product.isTestMode === product.isTestMode &&
    before.product.productType === product.productType
  );
}

function exceedsLimit({ quote, quantity }: Priced) {
  return quote.remainingQuantity !== undefined && quantity > quote.remainingQuantity;
}

function confirmRetry(offer: Priced, retry: boolean, signal: AbortSignal) {
  const { product, quantity } = offer;
  const coupon = chosenCoupon(offer);
  const details = [
    product.name,
    [product.sellerUsername ? '@' + product.sellerUsername : product.sellerUserId, product.sellerSite].join(' · '),
    [
      product.productType === 'cdk' ? '卡密' : '普通商品',
      product.isTestMode && '测试商品',
      product.autoDelivery === undefined ? undefined : product.autoDelivery ? '自动发货' : '卖家发货'
    ]
      .filter(Boolean)
      .join(' · '),
    `${quantity} 件 · ${coupon?.name ?? '未使用优惠券'} · ${formatStorePrice(purchaseIntent(offer).expectedAmount)} LDC`
  ].join('\n');
  return AppDialog.ask(
    retry ? '重试这笔订单？' : '原订单条件已变化',
    retry ? details : '原金额、优惠券或限购条件已变化。再次查无原单后，可返回结算页重新选择，不会自动下单。',
    { text: retry ? '重试原订单' : '重新选择' },
    { signal }
  );
}

function selectForQuote(draft: Draft, quote: StoreQuote): Extract<Checkout, { phase: 'editing' }> {
  const selected = { ...draft, quote, phase: 'editing' as const };
  if (draft.selection && !chosenCoupon(selected)) {
    return { ...selected, selection: null, message: '所选优惠券已不可用，请重新选择或确认不使用。' };
  }
  return selected;
}

function message(error: unknown) {
  return error instanceof StoreError ? error.message : '暂时无法核对订单，请重试。';
}

export function useCheckout(productId: string) {
  const { store, live, state, resume, ready, visit, publish } = useOrderVisit<Checkout>(
    { phase: 'opening' },
    { phase: 'failed', message: '暂时无法核对当前账号，请重新加载。' }
  );
  const client = useQueryClient();
  function allowed(product: StoreProduct, quantity: number) {
    const { user, status } = live.current;
    const reason = storePurchaseBlock(product, user, status);
    if (reason) throw new StoreError(reason);
    if (!user || !status?.features.couponClaim || !['normal', 'cdk'].includes(product.productType))
      throw new StoreError('目前无法核价，请稍后重试。');
    if (!product.maxQuantity || quantity < 1 || quantity > product.maxQuantity)
      throw new StoreError('购买上限已变化，请重新选择数量。');
  }
  async function price(draft: Draft, signal: AbortSignal, previous?: string) {
    const { product, quantity, selection } = draft;
    const next = { product, quantity, selection };
    publish({ ...next, phase: 'pricing' });
    try {
      allowed(product, quantity);
      const quote = await store.gateway.quoteOrder(product.id, quantity, signal);
      if (!resume(signal)) return;
      const editing = selectForQuote(next, quote);
      publish({ ...editing, message: editing.message ?? previous });
    } catch (error) {
      if (resume(signal)) publish({ ...next, phase: 'quote-failed', message: message(error) });
    }
  }
  function receive(result: StoreSubmission, feedback?: string) {
    const { replace, queryKey } = live.current;
    void client.invalidateQueries({ queryKey: [...queryKey, 'orders'] });
    if (result.state === 'created') {
      void client.invalidateQueries({ queryKey: [...queryKey, 'coupons'] });
      void client.invalidateQueries({ queryKey: [...queryKey, 'product', productId] });
      replace({ kind: 'order', orderNo: result.orderNo });
    } else {
      publish({ phase: 'pending', pending: result, message: feedback });
    }
  }
  async function restore(signal: AbortSignal, previous?: Preferences, feedback?: string) {
    publish({ phase: 'opening' });
    try {
      const pending = await store.gateway.recoverOrder(productId, signal);
      if (!resume(signal)) return;
      if (pending) return receive(pending, feedback);
      const product = await store.gateway.product(productId, signal);
      if (!resume(signal)) return;
      if (product.id !== productId) return store.replace({ kind: 'checkout', productId: product.id });
      allowed(product, 1);
      const quantity = Math.min(previous?.quantity ?? 1, product.maxQuantity ?? 1);
      const selection = previous?.selection;
      await price({ product, quantity, selection }, signal, feedback);
    } catch (error) {
      if (resume(signal)) publish({ phase: 'failed', message: message(error), previous });
    }
  }
  const start = useLatestCallback(() => {
    if (!store.active) {
      const previous =
        'product' in state
          ? { quantity: state.quantity, selection: state.selection }
          : 'previous' in state
            ? state.previous
            : undefined;
      publish({ phase: 'paused', previous });
      return;
    }
    const previous = state.phase === 'paused' ? state.previous : undefined;
    const signal = visit();
    if (signal) void restore(signal, previous);
  });
  useEffect(start, [start, store.active]);

  async function checkOffer({ quantity: requested, selection }: Preferences, signal: AbortSignal) {
    const product = await store.gateway.product(productId, signal);
    if (!resume(signal)) return;
    if (product.id !== productId) {
      if (state.phase === 'editing') return store.replace({ kind: 'checkout', productId: product.id });
      throw new StoreError('商品编号已变化，请先核对原订单。');
    }
    // A reduced limit can only lead back to selection, never a smaller retry.
    const quantity = state.phase === 'pending' ? Math.min(requested, product.maxQuantity ?? requested) : requested;
    allowed(product, quantity);
    const quote = await store.gateway.quoteOrder(productId, quantity, signal);
    if (!resume(signal)) return;
    allowed(product, quantity);
    return selectForQuote({ product, quantity, selection }, quote);
  }

  async function submit() {
    const signal = ready();
    if (!signal || state.phase !== 'editing') return;
    const original = purchaseIntent(state);
    const previous = { quantity: state.quantity, selection: state.selection };
    publish({ ...state, phase: 'checking' });
    try {
      const checked = await checkOffer(previous, signal);
      if (!checked || !resume(signal)) return;
      if (exceedsLimit(checked)) {
        publish({ ...checked, message: '兑换数量超过剩余额度，请调整数量。' });
        return;
      }
      if (!sameOffer(state, checked)) {
        publish({ ...checked, message: checked.message ?? '商品或优惠已变化，请核对本单金额后重新确认。' });
        return;
      }
      publish({ ...checked, phase: 'submitting' });
    } catch (error) {
      if (resume(signal)) publish({ phase: 'failed', message: message(error), previous });
      return;
    }
    try {
      const result = await store.gateway.submitOrder(original, signal);
      if (resume(signal)) receive(result);
    } catch (error) {
      if (resume(signal, error)) await restore(signal, previous, message(error));
    }
  }

  async function reopenPending(pending: Unresolved, signal: AbortSignal, previous?: Preferences) {
    const result = await store.gateway.reopenCheckout(pending.intent, signal);
    if (!resume(signal)) return;
    if (result) return receive(result);
    const { queryKey, notify, back } = live.current;
    void client.invalidateQueries({ queryKey: [...queryKey, 'orders', 'pending'] });
    if (previous) return restore(signal, previous);
    notify('未查到这笔订单，已移除本机记录');
    back();
  }

  async function resolvePending(phase: Resolution) {
    const signal = ready();
    if (!signal || state.phase !== 'pending') return;
    const pending = state.pending;
    const previous = { quantity: pending.intent.quantity, selection: pending.intent.couponClaimId ?? null };
    if (phase !== 'recovering' && pending.state !== 'missing') return;
    if (phase === 'retrying' && !live.current.status?.features.orderCreate) return;
    publish({ phase, pending });
    if (phase !== 'recovering') {
      try {
        // Recheck the original submission even if the product was removed or its ID changed.
        if (phase === 'clearing') return await reopenPending(pending, signal);
        // The journal holds the original intent, not a trusted product snapshot.
        const offer = await checkOffer(previous, signal);
        if (!offer || !resume(signal)) return;
        const canRetry = matchesIntent(offer, pending.intent) && !exceedsLimit(offer);
        const confirmed = await confirmRetry(offer, canRetry, signal);
        if (!resume(signal)) return;
        if (!confirmed) return publish(state);
        if (!canRetry) return await reopenPending(pending, signal, previous);
        const checked = await checkOffer(previous, signal);
        if (!checked || !resume(signal)) return;
        if (!sameOffer(offer, checked) || exceedsLimit(checked)) {
          return publish({ ...state, message: '商品或优惠已变化，请重新核对后再重试。' });
        }
      } catch (error) {
        if (resume(signal)) publish({ ...state, message: message(error) });
        return;
      }
    }
    try {
      const result =
        phase === 'retrying'
          ? await store.gateway.retryOrder(pending.intent, signal)
          : await store.gateway.recoverOrder(productId, signal);
      if (!resume(signal)) return;
      if (result) receive(result);
      else await restore(signal, previous);
    } catch (error) {
      if (resume(signal, error)) await restore(signal, previous, message(error));
    }
  }
  function confirmClear() {
    const signal = ready();
    if (!signal || state.phase !== 'pending' || state.pending.state !== 'missing') return;
    AppDialog.confirm(
      '移除这条待核对记录？',
      '仅在士多再次确认没有这笔订单时移除本机记录。不会提交或取消订单。',
      { text: '确认移除', style: 'destructive', onPress: () => void resolvePending('clearing') },
      { signal, cancelLabel: '保留记录' }
    );
  }
  return {
    state,
    reload: () => {
      const signal = ready();
      if (signal && state.phase === 'failed') void restore(signal, state.previous);
    },
    setQuantity: (quantity: number) => {
      const signal = ready();
      if (signal && (state.phase === 'editing' || state.phase === 'quote-failed'))
        void price({ ...state, quantity }, signal);
    },
    selectCoupon: (selection: string | null) => {
      if (ready() && state.phase === 'editing') publish({ ...state, selection, message: undefined });
    },
    submit: () => void submit(),
    lookup: () => void resolvePending('recovering'),
    retry: () => void resolvePending('retrying'),
    confirmClear
  };
}
