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

export function terms({ quote, selection }: Offer): StoreOrderIntent {
  const usable = quote.coupons.filter(isUsableStoreCoupon);
  const coupon = selection.coupon === undefined ? usable[0] : usable.find((item) => item.claimId === selection.coupon);
  return {
    productId: quote.productId,
    quantity: quote.quantity,
    expectedAmount: coupon?.payableAmount ?? quote.productSubtotal,
    ...(coupon && { couponClaimId: coupon.claimId })
  };
}

export function offerChange(a: Offer, b: Offer) {
  const old = a.product,
    current = b.product;
  // 有效期等兑换条件只写在商品说明中，金额和券相同也需重新确认。
  if (old.description !== current.description) return current.description ? '商品说明已更新' : '商品说明已移除';
  const unchanged =
    sameStoreOrderIntent(terms(a), terms(b)) &&
    b.quote.quantity <= maximum(current, b.quote) &&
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
  if (!unchanged) return '商品或优惠已变化';
}
