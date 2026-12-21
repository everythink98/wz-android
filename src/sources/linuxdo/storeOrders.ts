import {
  isStoreAmount,
  isStoreOrderIntent,
  isStoreOrderNo,
  isStoreOrderStatus,
  isStoreQuantity,
  sameStoreOrderIntent,
  storeOrderStatusLabel,
  type StoreOrder,
  type StoreOrderIntent,
  type StoreOrderPage,
  type StoreQuote
} from '@/domain/store/commerce';
import { isStorePaymentUrl, normalizeStoreId, StoreError } from '@/domain/store/store';
import {
  bindStoreOrder,
  pendingStoreOrders,
  reserveStoreOrder,
  resolveStoreOrder,
  type PendingStoreOrder
} from '@/platform/storage/storeOrderJournal';
import { readStoreSystemStatus } from './storeCatalog';
import * as read from './storeFields';
import type { StoreRequest } from './storeRequest';

type UnresolvedSubmission = {
  intent: Readonly<StoreOrderIntent>;
  check: (signal?: AbortSignal) => Promise<StoreSubmission>;
};

// Only a negative lookup can grant these actions. Each is bound to the original buyer and submission.
export type MissingStoreOrder = UnresolvedSubmission & {
  state: 'missing';
  retry: (signal?: AbortSignal) => Promise<StoreSubmission>;
  remove: (signal?: AbortSignal) => Promise<StoreSubmission | undefined>;
};

export type StoreSubmission =
  { state: 'created'; orderNo: string } | ({ state: 'unknown' } & UnresolvedSubmission) | MissingStoreOrder;

function resourceId(id: string) {
  const normalized = read.id(id);
  return /^\d+$/.test(normalized) ? Number(normalized) : normalized;
}

function amount(value: unknown) {
  const result = read.decimal(value);
  return isStoreAmount(result) ? result : undefined;
}

function parseQuote(data: Record<string, unknown>, productId: string, quantity: number): StoreQuote {
  if (read.id(data.productId) !== productId || data.quantity !== quantity || !isStoreAmount(data.payableAmount))
    return read.invalid();
  const coupons = read.list(data.coupons, (coupon) => {
    const eligible = coupon.eligible;
    const payableAmount = amount(coupon.payableAmount);
    if (typeof eligible !== 'boolean' || (eligible && payableAmount === undefined)) return read.invalid();
    return {
      claimId: read.id(coupon.claimId),
      name: read.text(read.record(coupon.campaign ?? {}).name) ?? '优惠券',
      eligible,
      payableAmount,
      couponDiscountAmount: amount(coupon.couponDiscountAmount),
      reason: read.text(coupon.reason)
    };
  });
  // payableAmount may include a coupon. Never reuse it as the opt-out price when a coupon is available.
  const subtotal = data.productSubtotal ?? (coupons.some((item) => item.eligible) ? undefined : data.payableAmount);
  if (!isStoreAmount(subtotal) || new Set(coupons.map((item) => item.claimId)).size !== coupons.length)
    return read.invalid();
  const limit = read.record(data.purchaseLimit ?? {});
  return {
    productId,
    quantity,
    originalPrice: amount(data.originalPrice),
    productSubtotal: subtotal,
    coupons,
    remainingQuantity:
      limit.bypassed === true ? undefined : limit.reached === true ? 0 : read.count(limit.remainingQuantity)
  };
}

function orderStatus(value: unknown) {
  const status = value === 'pending_payment' ? 'pending' : read.text(value);
  return status && isStoreOrderStatus(status) ? status : read.invalid();
}

function deliveryText(value: unknown) {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) value = value.join('\n');
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parseOrder(row: Record<string, unknown>, uid: string, detailNo?: string): StoreOrder {
  const orderNo = row.orderNo ?? row.order_no;
  const status = orderStatus(row.status);
  const buyerId = row.buyerUserId ?? row.buyer_user_id;
  const site = row.buyerSite ?? row.buyer_site;
  if (!isStoreOrderNo(orderNo) || (detailNo && detailNo !== orderNo)) return read.invalid();
  if ((buyerId != null && normalizeStoreId(buyerId) !== uid) || (site != null && site !== 'linux.do'))
    throw new StoreError('该订单与当前账号不符，请重新连接 LD 士多。', 'ORDER_OWNER_MISMATCH');
  const product = read.record(row.product ?? {});
  const productType =
    row.product_type ?? row.type ?? row.productType ?? product.product_type ?? product.type ?? product.productType;
  const platformOrder = productType === 'normal' || productType === 'cdk';
  const refundStatus = read.text(row.refundStatus ?? row.refund_status);
  const displayStatus =
    refundStatus === 'refunded' || refundStatus === 'external_dispute'
      ? refundStatus
      : orderStatus(row.displayStatus ?? row.display_status ?? status);
  const paymentInit = read.text(row.paymentInitStatus ?? row.payment_init_status ?? row.paymentState);
  const pending = status === 'pending' && displayStatus === 'pending';
  const paymentConfirming =
    status === 'paying' ||
    displayStatus === 'paying' ||
    (pending && ['pending', 'creating', 'unknown'].includes(paymentInit ?? ''));
  const deliveryType = row.deliveryType ?? row.delivery_type;
  const delivered = ['delivered', 'completed'].includes(status) && ['delivered', 'completed'].includes(displayStatus);
  const total = amount(row.amount ?? row.totalPrice ?? row.total_price);
  return {
    orderNo,
    status,
    displayStatus,
    statusLabel: storeOrderStatusLabel(paymentConfirming ? 'paying' : displayStatus),
    refundStatus,
    productName: read.text(product.name ?? row.productName ?? row.product_name) ?? '商品订单',
    productId: normalizeStoreId(row.productId ?? row.product_id ?? product.id),
    sellerUsername: read.text(row.sellerUsername ?? row.seller_username),
    amount: total,
    originalPrice: amount(row.originalPrice ?? row.original_price),
    productSubtotal: amount(row.productSubtotal ?? row.product_subtotal),
    couponDiscountAmount: amount(row.couponDiscountAmount ?? row.coupon_discount_amount),
    quantity: read.count(row.quantity ?? row.productQuantity, 1),
    createdAt: read.text(row.createdAt ?? row.created_at),
    paidAt: read.text(row.paidAt ?? row.paid_at),
    deliveredAt: read.text(row.deliveredAt ?? row.delivered_at),
    completedAt: read.text(row.completedAt ?? row.completed_at),
    cancelledAt: read.text(row.cancelledAt ?? row.cancelled_at),
    refundedAt: read.text(row.refundedAt ?? row.refunded_at),
    expireAt: read.text(row.payExpiredAt ?? row.expireAt ?? row.expiredAt),
    fulfillmentDeadline: read.text(read.record(row.fulfillment ?? {}).deadlineAt ?? row.fulfillmentDeadlineAt),
    deliveryType: deliveryType === 'auto' || deliveryType === 'manual' ? deliveryType : undefined,
    deliveryContent:
      detailNo && delivered
        ? (deliveryText(row.cdk) ?? deliveryText(row.deliveryContent) ?? deliveryText(row.delivery_content))
        : undefined,
    canPay:
      pending &&
      platformOrder &&
      !paymentConfirming &&
      total !== undefined &&
      isStorePaymentUrl(row.paymentUrl ?? row.payment_url),
    canCancel: pending && !paymentConfirming,
    canRefresh: platformOrder && status === 'pending' && (pending || displayStatus === 'paying'),
    paymentConfirming
  };
}

function createdNumber(value: unknown) {
  const row = read.record(value);
  if (!isStoreOrderNo(row.orderNo) || !(read.text(row.orderId) || read.count(row.orderId, 1))) return read.invalid();
  return row.orderNo;
}

function interrupted(error: unknown, signal?: AbortSignal) {
  return signal?.aborted || (error instanceof StoreError && (error.status === 401 || error.code === 'SESSION_CHANGED'));
}

// A repeat tap must never queue a second mutation, even across two gateway instances.
const active = new Set<string>();
async function exclusive<T>(key: string, task: () => Promise<T>) {
  if (active.has(key)) throw new StoreError('正在核对这笔订单，请稍后重试。', 'ORDER_BUSY');
  active.add(key);
  try {
    return await task();
  } finally {
    active.delete(key);
  }
}

export function createStoreOrders(request: StoreRequest, uid: string | undefined) {
  function buyer() {
    if (!uid || !/^[1-9]\d*$/.test(uid)) throw new StoreError('请先连接 LD 士多。', 'AUTH_REQUIRED');
    return uid;
  }

  async function requireFeature(
    feature: 'orderCreate' | 'couponClaim' | 'orderCancel' | 'orderPayment',
    signal?: AbortSignal
  ) {
    buyer();
    const status = await readStoreSystemStatus(request, signal);
    if (!status.features[feature])
      throw new StoreError(status.message || '商城维护中，请稍后重试。', 'STORE_MAINTENANCE');
  }

  async function quoteOrder(productId: string, quantity: number, signal?: AbortSignal) {
    if (!isStoreQuantity(quantity)) return read.invalid();
    const body = { productId: resourceId(productId), quantity };
    await requireFeature('couponClaim', signal);
    const data = await request('/orders/quote', { private: true, method: 'POST', body, signal });
    return parseQuote(data, productId, quantity);
  }

  async function created(record: PendingStoreOrder, orderNo: string): Promise<StoreSubmission> {
    await bindStoreOrder(buyer(), record, orderNo);
    return { state: 'created', orderNo };
  }

  async function lookup(record: PendingStoreOrder, signal?: AbortSignal): Promise<StoreSubmission> {
    if (record.orderNo) return { state: 'created', orderNo: record.orderNo };
    const intent = Object.freeze({ ...record.intent });
    const check = (signal?: AbortSignal) => withOriginalOrder(record, signal);
    try {
      const result = await request('/order-submissions/' + record.submissionToken, { private: true, signal });
      if (result.exists === false && result.order === null) {
        return {
          state: 'missing',
          intent,
          check,
          retry: (signal) =>
            withOriginalOrder(record, signal, async (current) => {
              await requireFeature('orderCreate', signal);
              return send(current, true, signal);
            }),
          remove: (signal) =>
            withOriginalOrder(record, signal, async (current) => {
              await resolveStoreOrder(buyer(), current);
              return undefined;
            })
        };
      }
      if (result.exists === true) return created(record, createdNumber(result.order));
    } catch (error) {
      if (interrupted(error, signal)) throw error;
    }
    return { state: 'unknown', intent, check };
  }

  async function send(record: PendingStoreOrder, retry: boolean, signal?: AbortSignal): Promise<StoreSubmission> {
    const { productId, quantity, expectedAmount, couponClaimId } = record.intent;
    let orderNo: string;
    try {
      const response = await request('/orders', {
        private: true,
        method: 'POST',
        signal,
        body: {
          productId: resourceId(productId),
          quantity,
          expectedAmount,
          submissionToken: record.submissionToken,
          ...(couponClaimId ? { couponClaimId: resourceId(couponClaimId) } : {})
        }
      });
      orderNo = createdNumber(response);
    } catch (error) {
      if (
        error instanceof StoreError &&
        !error.mayHaveSent &&
        error.status < 500 &&
        !['INVALID_RESPONSE', 'ORDER_SUBMISSION_CONFLICT', 'PUBLIC_ID_REQUIRED'].includes(error.code)
      ) {
        // A failed retry preflight says nothing about the first attempt.
        if (!retry || [400, 409, 422].includes(error.status)) await resolveStoreOrder(buyer(), record);
        throw error;
      }
      if (interrupted(error, signal)) throw error;
      return lookup(record, signal);
    }
    return created(record, orderNo);
  }

  async function pendingOrders() {
    return (await pendingStoreOrders(buyer())).map((item) => item.intent);
  }

  function checkoutKey(productId: string) {
    return buyer() + '/product/' + read.id(productId);
  }

  async function submitOrder(intent: StoreOrderIntent, signal?: AbortSignal) {
    if (!isStoreOrderIntent(intent)) return read.invalid();
    const snapshot = { ...intent };
    return exclusive(checkoutKey(snapshot.productId), async () => {
      await requireFeature('orderCreate', signal);
      const record = await reserveStoreOrder(buyer(), snapshot);
      return send(record, false, signal);
    });
  }

  async function recoverOrder(productId: string, signal?: AbortSignal) {
    return exclusive(checkoutKey(productId), async () => {
      const record = (await pendingStoreOrders(buyer())).find((entry) => entry.intent.productId === productId);
      if (record) return lookup(record, signal);
    });
  }

  async function withOriginalOrder<T = never>(
    expected: PendingStoreOrder,
    signal: AbortSignal | undefined,
    onMissing?: (record: PendingStoreOrder) => Promise<T>
  ): Promise<StoreSubmission | T> {
    return exclusive(checkoutKey(expected.intent.productId), async () => {
      const record = (await pendingStoreOrders(buyer())).find(
        (entry) => entry.submissionToken === expected.submissionToken
      );
      if (!record || !sameStoreOrderIntent(record.intent, expected.intent))
        throw new StoreError('待核对订单已变化，请重新查看。', 'ORDER_CHANGED');
      const result = await lookup(record, signal);
      if (!onMissing || result.state !== 'missing') return result;
      if (signal?.aborted) throw new StoreError('当前页面或账号已变化，请重新确认', 'SESSION_CHANGED');
      return onMissing(record);
    });
  }

  async function orders(page = 1, signal?: AbortSignal): Promise<StoreOrderPage> {
    const owner = buyer();
    const result = await request('/orders?role=buyer&page=' + read.pageNumber(page) + '&pageSize=20', {
      private: true,
      signal
    });
    const rows = read.list(result.orders, (row) => parseOrder(row, owner));
    if (new Set(rows.map((row) => row.orderNo)).size !== rows.length) return read.invalid();
    const { nextPage } = read.page(rows, result.pagination, page);
    return { orders: rows, nextPage };
  }

  async function order(orderNo: string, signal?: AbortSignal) {
    const owner = buyer();
    if (!isStoreOrderNo(orderNo)) return read.invalid();
    const data = await request('/orders/' + orderNo + '?role=buyer', { private: true, signal });
    const result = parseOrder(read.record(data.order), owner, orderNo);
    if (!result.paymentConfirming) {
      try {
        await resolveStoreOrder(owner, { orderNo });
      } catch (error) {
        // A local cleanup failure leaves the submission locked. The verified buyer detail is still usable.
        if (
          !(error instanceof StoreError) ||
          !['ORDER_JOURNAL_INVALID', 'ORDER_JOURNAL_UNAVAILABLE'].includes(error.code)
        )
          throw error;
      }
    }
    return result;
  }

  async function action<T>(
    orderNo: string,
    kind: 'canPay' | 'canRefresh' | 'canCancel',
    signal: AbortSignal | undefined,
    invoke: (current: StoreOrder) => Promise<T>
  ) {
    return exclusive(buyer() + '/order/' + orderNo, async () => {
      const current = await order(orderNo, signal);
      if (!current[kind]) throw new StoreError('订单状态已变化，请刷新后核对。', 'ORDER_CHANGED');
      await requireFeature(kind === 'canCancel' ? 'orderCancel' : 'orderPayment', signal);
      return invoke(current);
    });
  }

  return {
    quoteOrder,
    pendingOrders,
    submitOrder,
    recoverOrder,
    orders,
    order,
    paymentUrl(orderNo: string, signal?: AbortSignal, expectedAmount?: number) {
      return action(orderNo, 'canPay', signal, async (current) => {
        if (expectedAmount !== undefined && current.amount !== expectedAmount)
          throw new StoreError('订单金额已变化，请刷新核对。', 'ORDER_CHANGED');
        const data = await request('/orders/' + orderNo + '/payment-url', { private: true, signal });
        if (
          !isStorePaymentUrl(data.paymentUrl) ||
          (data.orderNo !== undefined && data.orderNo !== orderNo) ||
          (data.status !== undefined && orderStatus(data.status) !== 'pending')
        )
          throw new StoreError('暂时无法核实支付链接，请刷新订单。', 'INVALID_PAYMENT_URL');
        return data.paymentUrl;
      });
    },
    cancelOrder(orderNo: string, signal?: AbortSignal) {
      return action(orderNo, 'canCancel', signal, async () => {
        await request('/orders/' + orderNo + '/cancel', { private: true, method: 'POST', signal });
      });
    },
    refreshOrder(orderNo: string, signal?: AbortSignal) {
      return action(orderNo, 'canRefresh', signal, async () => {
        await request('/orders/' + orderNo + '/refresh', { private: true, method: 'POST', signal });
      });
    }
  };
}
