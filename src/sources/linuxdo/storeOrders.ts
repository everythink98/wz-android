import {
  isStoreAmount,
  isStoreOrderIntent,
  isStoreOrderNo,
  isStoreOrderStatus,
  isStoreQuantity,
  sameStoreOrderIntent,
  type StoreOrder,
  type StoreOrderIntent,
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

// 旧订单允许缺项。详情会解除下单限制，所有实际返回的标识和数量都要有效且相符。
function orderField<T>(detail: boolean, parse: (raw: unknown) => T | undefined, ...values: unknown[]) {
  let result: T | undefined;
  for (const raw of values) {
    if (raw == null) continue;
    const value = parse(raw);
    if (!detail) return value;
    if (value === undefined || (result !== undefined && result !== value)) return read.invalid();
    result = value;
  }
  return result;
}

function parseOrder(row: Record<string, unknown>, uid: string, detailNo?: string): StoreOrder {
  const orderNo = orderField(
    !!detailNo,
    (value) => (isStoreOrderNo(value) ? value : undefined),
    row.orderNo,
    row.order_no
  );
  const status = orderStatus(row.status);
  if (!orderNo || (detailNo && detailNo !== orderNo)) return read.invalid();
  if (
    [row.buyerUserId, row.buyer_user_id].some((id) => id != null && normalizeStoreId(id) !== uid) ||
    [row.buyerSite, row.buyer_site].some((site) => site != null && site !== 'linux.do')
  )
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
    refundStatus,
    productName: read.text(product.name ?? row.productName ?? row.product_name) ?? '商品订单',
    productId: orderField(!!detailNo, normalizeStoreId, row.productId, row.product_id, product.id),
    sellerUsername: read.text(row.sellerUsername ?? row.seller_username),
    amount: total,
    originalPrice: amount(row.originalPrice ?? row.original_price),
    productSubtotal: amount(row.productSubtotal ?? row.product_subtotal),
    couponDiscountAmount: amount(row.couponDiscountAmount ?? row.coupon_discount_amount),
    quantity: orderField(!!detailNo, (value) => read.count(value, 1), row.quantity, row.productQuantity),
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
// 同一买家在不同页面可以遇到同一商品或订单。不排队执行第二次确认。
const checking = new Set<string>();
async function exclusive<T>(key: string, task: () => Promise<T>) {
  if (checking.has(key)) throw new StoreError('正在核对这笔订单，请稍后重试。', 'ORDER_BUSY');
  checking.add(key);
  try {
    return await task();
  } finally {
    checking.delete(key);
  }
}
function orderSubmissions(
  request: StoreRequest,
  buyer: () => string,
  allow: (feature: 'orderCreate', signal?: AbortSignal) => Promise<void>
) {
  const pendingOrders = async () => (await pendingStoreOrders(buyer())).map((record) => record.intent);
  const find = async (id: string) => (await pendingStoreOrders(buyer())).find((item) => item.intent.productId === id);
  const key = (id: string) => buyer() + '/product/' + id;

  async function created(record: PendingStoreOrder, orderNo: string): Promise<StoreSubmission> {
    await bindStoreOrder(buyer(), record, orderNo);
    return { state: 'created', orderNo };
  }

  // 恢复、手动核对和重试共享这次查单。只有明确查无原单才执行用户刚确认的动作。
  async function lookup(
    record: PendingStoreOrder,
    signal?: AbortSignal,
    action: 'check' | 'retry' | 'remove' = 'check'
  ): Promise<StoreSubmission | undefined> {
    const { intent, submissionToken, orderNo } = record;
    if (orderNo) return { state: 'created', orderNo };
    const original = async () => {
      const latest = await find(intent.productId);
      if (!latest || latest.submissionToken !== submissionToken || !sameStoreOrderIntent(intent, latest.intent))
        throw new StoreError('待核对订单已变化，请重新查看。', 'ORDER_CHANGED');
      return latest;
    };
    const repeat = (action: 'check' | 'retry' | 'remove', signal?: AbortSignal) =>
      exclusive(key(intent.productId), async () => lookup(await original(), signal, action));
    const check = async (signal?: AbortSignal) => (await repeat('check', signal))!;
    let match;
    try {
      match = await request('/order-submissions/' + submissionToken, { signal, private: true });
      if (match.exists === true) return created(record, createdNumber(match.order));
    } catch (error) {
      if (interrupted(error, signal)) throw error;
      return { state: 'unknown', intent, check };
    }
    if (match.exists !== false || match.order !== null) return { state: 'unknown', intent, check };
    if (action === 'check')
      return {
        state: 'missing',
        intent,
        check,
        retry: async (signal) => (await repeat('retry', signal))!,
        remove: (signal) => repeat('remove', signal)
      };
    if (signal?.aborted) throw new StoreError('当前页面或账号已变化，请重新确认', 'SESSION_CHANGED');
    if (action === 'remove') {
      if (!(await resolveStoreOrder(buyer(), record)))
        throw new StoreError('待核对订单已变化，请重新查看。', 'ORDER_CHANGED');
      return;
    }
    await allow('orderCreate', signal);
    const latest = await original();
    return latest.orderNo ? { state: 'created', orderNo: latest.orderNo } : send(latest, signal);
  }
  async function send(record: PendingStoreOrder, signal?: AbortSignal): Promise<StoreSubmission> {
    const { productId, couponClaimId, quantity, expectedAmount } = record.intent;
    const body = {
      productId: resourceId(productId),
      quantity,
      expectedAmount,
      submissionToken: record.submissionToken,
      ...(couponClaimId && { couponClaimId: resourceId(couponClaimId) })
    };
    if (signal?.aborted) throw new StoreError('当前页面或账号已变化，请重新确认', 'SESSION_CHANGED');
    try {
      const receipt = await request('/orders', { method: 'POST', private: true, signal, body });
      return created(record, createdNumber(receipt));
    } catch (error) {
      if (interrupted(error, signal)) throw error;
      if (
        error instanceof StoreError &&
        !error.mayHaveSent &&
        error.status >= 400 &&
        error.status < 500 &&
        !['ORDER_SUBMISSION_CONFLICT', 'PUBLIC_ID_REQUIRED'].includes(error.code)
      ) {
        await resolveStoreOrder(buyer(), record);
        throw error;
      }
      return (await lookup(record, signal))!;
    }
  }
  async function submitOrder(intent: StoreOrderIntent, signal?: AbortSignal) {
    if (!isStoreOrderIntent(intent)) throw new StoreError('请重新确认订单。', 'INVALID_ORDER');
    return exclusive(key(intent.productId), async () => {
      await allow('orderCreate', signal);
      return send(await reserveStoreOrder(buyer(), intent), signal);
    });
  }
  async function recoverOrder(productId: string, signal?: AbortSignal) {
    return exclusive(key(productId), async () => {
      const record = await find(productId);
      return record && lookup(record, signal);
    });
  }
  return { pendingOrders, submitOrder, recoverOrder };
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
  const { submitOrder, recoverOrder, pendingOrders } = orderSubmissions(request, buyer, requireFeature);

  async function orders(page = 1, signal?: AbortSignal) {
    const owner = buyer();
    const result = await request('/orders?role=buyer&page=' + read.pageNumber(page) + '&pageSize=20', {
      private: true,
      signal
    });
    const rows = read.list(result.orders, (row) => parseOrder(row, owner));
    if (new Set(rows.map((row) => row.orderNo)).size !== rows.length) return read.invalid();
    return read.page(rows, result.pagination, page);
  }

  async function order(orderNo: string, signal?: AbortSignal) {
    const owner = buyer();
    if (!isStoreOrderNo(orderNo)) return read.invalid();
    const data = await request('/orders/' + orderNo + '?role=buyer', { private: true, signal });
    const result = parseOrder(read.record(data.order), owner, orderNo);
    try {
      await resolveStoreOrder(owner, result);
    } catch (error) {
      // A local cleanup failure leaves the submission locked. The verified buyer detail is still usable.
      if (
        !(error instanceof StoreError) ||
        !['ORDER_JOURNAL_INVALID', 'ORDER_JOURNAL_UNAVAILABLE'].includes(error.code)
      )
        throw error;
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
