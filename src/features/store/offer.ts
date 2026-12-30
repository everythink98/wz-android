import type { StoreProduct } from '@/domain/store/catalog';
import {
  isUsableStoreCoupon,
  sameStoreOrderIntent,
  STORE_MAX_QUANTITY,
  type StoreOrderIntent,
  type StoreQuote
} from '@/domain/store/commerce';

export type Selection = { quantity: number; coupon?: string | null };
export type Offer = { product: StoreProduct; quote: StoreQuote; selection: Selection };

export function maximum(product: StoreProduct, quote?: StoreQuote) {
  return Math.min(product.maxQuantity ?? STORE_MAX_QUANTITY, quote?.remainingQuantity ?? STORE_MAX_QUANTITY);
}

export function terms({ quote, selection }: Offer) {
  const coupon = quote.coupons.find(
    (item) => isUsableStoreCoupon(item) && (selection.coupon === undefined || item.claimId === selection.coupon)
  );
  const intent: StoreOrderIntent = {
    productId: quote.productId,
    quantity: quote.quantity,
    expectedAmount: coupon?.payableAmount ?? quote.productSubtotal,
    ...(coupon && { couponClaimId: coupon.claimId })
  };
  return { intent, coupon };
}

export function confirmOffer(a: Offer, b: Offer): StoreOrderIntent | string {
  const old = a.product,
    current = b.product;
  // 有效期等兑换条件只写在商品说明中，金额和券相同也需重新确认。
  if (old.description !== current.description) return current.description ? '商品说明已更新' : '商品说明已移除';
  const { intent } = terms(b);
  const unchanged =
    sameStoreOrderIntent(terms(a).intent, intent) &&
    a.quote.productSubtotal === b.quote.productSubtotal &&
    a.quote.originalPrice === b.quote.originalPrice &&
    old.id === current.id &&
    old.name === current.name &&
    old.productType === current.productType &&
    old.sellerSite === current.sellerSite &&
    old.sellerUserId === current.sellerUserId &&
    old.sellerUsername === current.sellerUsername &&
    old.autoDelivery === current.autoDelivery &&
    old.sharedCdkEnabled === current.sharedCdkEnabled &&
    old.price === current.price &&
    old.finalPrice === current.finalPrice;
  return unchanged ? intent : '商品或优惠已变化';
}
