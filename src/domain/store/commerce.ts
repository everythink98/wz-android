import { normalizeStoreId } from './store';

interface StoreQuoteCoupon {
  claimId: string;
  name: string;
  eligible: boolean;
  reason?: string;
  payableAmount?: number;
  couponDiscountAmount?: number;
}

export function isUsableStoreCoupon(coupon: StoreQuoteCoupon) {
  return coupon.eligible && isStoreAmount(coupon.payableAmount);
}

export interface StoreQuote {
  productId: string;
  quantity: number;
  originalPrice?: number;
  productSubtotal: number;
  coupons: StoreQuoteCoupon[];
  remainingQuantity?: number;
}

export interface StoreOrderIntent {
  productId: string;
  quantity: number;
  expectedAmount: number;
  couponClaimId?: string;
}

export function sameStoreOrderIntent(a: StoreOrderIntent, b: StoreOrderIntent) {
  return (
    a.productId === b.productId &&
    a.quantity === b.quantity &&
    a.expectedAmount === b.expectedAmount &&
    a.couponClaimId === b.couponClaimId
  );
}

export interface StoreOrder {
  orderNo: string;
  status: string;
  displayStatus: string;
  refundStatus?: string;
  productName: string;
  productId?: string;
  sellerUsername?: string;
  amount?: number;
  originalPrice?: number;
  productSubtotal?: number;
  couponDiscountAmount?: number;
  quantity?: number;
  createdAt?: string;
  paidAt?: string;
  deliveredAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  refundedAt?: string;
  expireAt?: string;
  fulfillmentDeadline?: string;
  deliveryType?: 'auto' | 'manual';
  deliveryContent?: string;
  canPay: boolean;
  canCancel: boolean;
  canRefresh: boolean;
  paymentConfirming: boolean;
}

const labels = new Map([
  ['pending', '待支付'],
  ['paying', '支付中'],
  ['paid', '待发货'],
  ['delivered', '已发货'],
  ['completed', '已完成'],
  ['cancelled', '已取消'],
  ['expired', '已过期'],
  ['refund_pending', '退款中'],
  ['refunded', '已退款'],
  ['refund_failed', '退款失败'],
  ['external_dispute', '已转 Credit 处理'],
  ['uploaded', '已上传'],
  ['failed', '上传失败']
]);

export function isStoreOrderStatus(status: string) {
  return labels.has(status);
}

export function storeOrderStatus(order: StoreOrder) {
  const status = order.paymentConfirming ? 'paying' : order.displayStatus;
  return { status, label: labels.get(status) ?? '未知状态' };
}

export function isStoreAmount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    value >= 0 &&
    Number.isSafeInteger(Math.round(value * 100)) &&
    Number(value.toFixed(2)) === value
  );
}

export const STORE_MAX_QUANTITY = 5000;

export function isStoreQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= STORE_MAX_QUANTITY;
}

export function isStoreOrderNo(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function isStoreOrderIntent(value: unknown): value is StoreOrderIntent {
  if (!value || typeof value !== 'object') return false;
  const intent = value as Partial<StoreOrderIntent>;
  return (
    typeof intent.productId === 'string' &&
    normalizeStoreId(intent.productId) === intent.productId &&
    isStoreQuantity(intent.quantity) &&
    isStoreAmount(intent.expectedAmount) &&
    (intent.couponClaimId === undefined || normalizeStoreId(intent.couponClaimId) === intent.couponClaimId)
  );
}
