import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { storePurchaseBlock, type StoreProduct } from '@/domain/store/catalog';
import {
  isStoreQuantity,
  isUsableStoreCoupon,
  sameStoreOrderIntent,
  type StoreOrderIntent,
  type StoreQuote
} from '@/domain/store/commerce';
import { formatStorePrice, StoreError } from '@/domain/store/store';
import type { MissingStoreOrder, StoreSubmission } from '@/sources/storeGateway';
import { AppDialog } from '@/ui/controls/appDialog';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { StoreContextValue } from './StoreContext';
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

function chosenCoupon({ quote, selection }: Priced) {
  return quote.coupons.find(
    (coupon) => isUsableStoreCoupon(coupon) && (selection === undefined || coupon.claimId === selection)
  );
}

function terms(priced: Priced) {
  const coupon = chosenCoupon(priced);
  const intent: StoreOrderIntent = {
    productId: priced.product.id,
    quantity: priced.quantity,
    ...(coupon ? { couponClaimId: coupon.claimId } : {}),
    expectedAmount: coupon?.payableAmount ?? priced.quote.productSubtotal
  };
  return { coupon, intent };
}

export function checkoutAvailability(
  { product, quantity, quote }: Pick<Draft, 'product' | 'quantity'> & { quote?: StoreQuote },
  { user, status }: Pick<StoreContextValue, 'user' | 'status'>
) {
  const limit = Math.min(product.maxQuantity ?? 0, quote?.remainingQuantity ?? Infinity);
  const block =
    storePurchaseBlock(product, user, status) ||
    (!user || !status?.features.couponClaim || !['normal', 'cdk'].includes(product.productType)
      ? '目前无法核价，请稍后重试。'
      : limit === 0
        ? '暂无可兑换数量，请稍后重新核价。'
        : !isStoreQuantity(quantity) || quantity > limit
          ? '超出本次可兑换数量，请调整数量。'
          : undefined);
  return { limit, block };
}

function sameOffer(before: Priced, after: Priced) {
  const { product, quote } = after;
  return (
    sameStoreOrderIntent(terms(before).intent, terms(after).intent) &&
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

function confirmRetry(offer: Priced, retry: boolean, signal: AbortSignal) {
  const { product, quantity } = offer;
  const { coupon, intent } = terms(offer);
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
    `${quantity} 件 · ${coupon?.name ?? '未使用优惠券'} · ${formatStorePrice(intent.expectedAmount)} LDC`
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
    const { block } = checkoutAvailability({ product, quantity }, live.current);
    if (block) throw new StoreError(block);
  }
  async function quoteDraft(draft: Draft, signal: AbortSignal) {
    const { product, quantity } = draft;
    allowed(product, quantity);
    const quote = await store.gateway.quoteOrder(product.id, quantity, signal);
    if (!resume(signal)) return;
    allowed(product, quantity);
    return selectForQuote(draft, quote);
  }
  async function price(draft: Draft, signal: AbortSignal, previous?: string) {
    const { product, quantity, selection } = draft;
    const next = { product, quantity, selection };
    publish({ ...next, phase: 'pricing' });
    try {
      const editing = await quoteDraft(next, signal);
      if (!editing || !resume(signal)) return;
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
    return quoteDraft({ product, quantity, selection }, signal);
  }

  async function sendOrder(signal: AbortSignal, previous: Preferences, send: () => Promise<StoreSubmission>) {
    try {
      const result = await send();
      if (resume(signal)) receive(result);
    } catch (error) {
      if (!resume(signal, error)) return;
      if (error instanceof StoreError && error.code === 'ORDER_CHANGED')
        return publish({ phase: 'failed', message: error.message });
      await restore(signal, previous, message(error));
    }
  }

  async function submit() {
    const signal = ready();
    if (!signal || state.phase !== 'editing' || checkoutAvailability(state, live.current).block) return;
    const original = terms(state).intent;
    const previous = { quantity: state.quantity, selection: state.selection };
    publish({ ...state, phase: 'checking' });
    try {
      const checked = await checkOffer(previous, signal);
      if (!checked || !resume(signal)) return;
      const { block } = checkoutAvailability(checked, live.current);
      if (block) {
        publish({ ...checked, message: block });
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
    await sendOrder(signal, previous, () => store.gateway.submitOrder(original, signal));
  }

  async function reopenPending(pending: MissingStoreOrder, signal: AbortSignal, previous?: Preferences) {
    const result = await pending.remove(signal);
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
    try {
      if (phase === 'recovering') {
        publish({ phase, pending });
        const result = await pending.check(signal);
        if (resume(signal)) receive(result);
        return;
      }
      if (pending.state !== 'missing' || (phase === 'retrying' && !live.current.status?.features.orderCreate)) return;
      publish({ phase, pending });
      if (phase === 'clearing') return await reopenPending(pending, signal);
      // A missing receipt holds the original terms, not a trusted product snapshot.
      const offer = await checkOffer(previous, signal);
      if (!offer || !resume(signal)) return;
      const canRetry =
        sameStoreOrderIntent(terms(offer).intent, pending.intent) && !checkoutAvailability(offer, live.current).block;
      const confirmed = await confirmRetry(offer, canRetry, signal);
      if (!resume(signal)) return;
      if (!confirmed) return publish(state);
      if (!canRetry) return await reopenPending(pending, signal, previous);
      const checked = await checkOffer(previous, signal);
      if (!checked || !resume(signal)) return;
      if (!sameOffer(offer, checked) || checkoutAvailability(checked, live.current).block)
        return publish({ ...state, message: '商品或优惠已变化，请重新核对后再重试。' });
      return sendOrder(signal, previous, () => pending.retry(signal));
    } catch (error) {
      if (!resume(signal, error)) return;
      if (error instanceof StoreError && error.code === 'ORDER_CHANGED')
        return publish({ phase: 'failed', message: error.message });
      publish({ ...state, message: message(error) });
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
    terms: 'quote' in state ? terms(state) : undefined,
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
