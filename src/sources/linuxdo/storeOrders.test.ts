import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreError } from '@/domain/store/store';
import { createStoreOrders, type StoreSubmission } from './storeOrders';
import type { StoreRequest } from './storeRequest';

const storage = await vi.hoisted(async () =>
  (await import('../../../tests/helpers/storageMocks')).memoryOrderJournal()
);
vi.mock('expo', () => storage);
vi.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: vi.fn(async () => crypto.randomUUID().replaceAll('-', ''))
}));

// Shaped from LDStatusPro 7e28ede, ld-store/e2e/fixtures.ts and tests/checkout-submission.test.ts.
const input = { productId: '7', quantity: 2, expectedAmount: 20 };
const created = { orderId: 31, orderNo: 'E2E_ORDER_31', status: 'pending' };
const unconfirmed = new StoreError('待核对', 'NETWORK', 0, true);
const uuid = 'bbbbbbbb-2222-4222-8222-222222222222';
const missing = { exists: false, order: null };
const found = { exists: true, order: created };
const detail = {
  ...created,
  buyerUserId: '11',
  buyerSite: 'linux.do',
  productId: 7,
  productType: 'normal',
  productName: '示例物品',
  quantity: 2,
  amount: 20,
  paymentUrl: 'https://credit.linux.do/'
};
const detailPath = '/orders/E2E_ORDER_31?role=buyer';

function missingOrder(result: StoreSubmission | undefined) {
  if (result?.state !== 'missing') throw new Error('Expected an explicit negative lookup');
  return result;
}

function setup(reply: StoreRequest, uid = '11') {
  const request = vi.fn<StoreRequest>(async (path, options) => {
    if (path === '/system-status')
      return {
        mode: 'normal',
        enabled: false,
        features: { orderRead: true, orderCreate: true, orderPayment: true, orderCancel: true, couponClaim: true }
      };
    return reply(path, options);
  });
  return { request, gateway: createStoreOrders(request, uid) };
}

beforeEach(() => {
  storage.records.clear();
  vi.clearAllMocks();
});

describe('LD 士多报价和订单恢复', () => {
  it.each([true, false])(
    'uses the couponClaim grant for quotes even when orderCreate differs (%s)',
    async (couponClaim) => {
      const { gateway, request } = setup(async () => ({
        productId: 7,
        quantity: 5000,
        productSubtotal: 10,
        payableAmount: 10,
        coupons: []
      }));
      request.mockResolvedValueOnce({ mode: 'normal', features: { couponClaim, orderCreate: !couponClaim } });
      const quote = gateway.quoteOrder('7', 5000);
      if (couponClaim) {
        await expect(quote).resolves.toHaveProperty('quantity', 5000);
        expect(request.mock.calls.map(([path]) => path)).toEqual(['/system-status', '/orders/quote']);
      } else {
        await expect(quote).rejects.toMatchObject({ code: 'STORE_MAINTENANCE' });
        expect(request.mock.calls.map(([path]) => path)).toEqual(['/system-status']);
      }
    }
  );

  it('keeps zero amounts explicit and omits optional coupon fields in the actual request bodies', async () => {
    const { gateway, request } = setup(async (path) => {
      if (path === '/orders/quote')
        return { productId: uuid, quantity: 1, productSubtotal: 0, payableAmount: 0, coupons: [] };
      if (path === '/orders') return { ...created, orderId: uuid, status: 'paid', paymentUrl: null };
      return { order: { ...detail, productId: uuid, status: 'paid', paymentUrl: null, quantity: 1, amount: 0 } };
    });
    const quote = await gateway.quoteOrder(uuid, 1);
    expect(quote.productSubtotal).toBe(0);
    await gateway.submitOrder({ productId: uuid, quantity: 1, expectedAmount: quote.productSubtotal });
    const posts = request.mock.calls
      .filter(([, options]) => options?.method === 'POST')
      .map(([path, options]) => [path, options?.body]);
    expect(posts).toStrictEqual([
      ['/orders/quote', { productId: uuid, quantity: 1 }],
      ['/orders', { productId: uuid, quantity: 1, expectedAmount: 0, submissionToken: expect.any(String) }]
    ]);
    expect(await gateway.order(created.orderNo)).toMatchObject({ status: 'paid', amount: 0, canPay: false });
    expect(await gateway.pendingOrders()).toEqual([]);
  });

  it('keeps the quoted subtotal, applicable coupons, opt-out amount, and purchase limit distinct', async () => {
    const data = {
      productId: 7,
      quantity: 2,
      originalPrice: 22,
      productSubtotal: 20,
      payableAmount: 16,
      purchaseLimit: { remainingQuantity: 3 },
      coupons: [
        { claimId: uuid, campaign: { name: '商品券' }, eligible: true, couponDiscountAmount: 4, payableAmount: 16 },
        { claimId: 4, eligible: false, reason: '订单占用中' }
      ]
    };
    const { gateway, request } = setup(async () => data);
    const quote = await gateway.quoteOrder('7', 2);
    expect(request).toHaveBeenLastCalledWith(
      '/orders/quote',
      expect.objectContaining({
        private: true,
        method: 'POST',
        body: { productId: 7, quantity: 2 }
      })
    );
    expect(quote).toMatchObject({
      productId: '7',
      quantity: 2,
      originalPrice: 22,
      productSubtotal: 20,
      remainingQuantity: 3,
      coupons: [
        { claimId: uuid, name: '商品券', eligible: true, payableAmount: 16 },
        { claimId: '4', eligible: false, reason: '订单占用中' }
      ]
    });
    for (const change of [
      { productId: 8 },
      { quantity: 1 },
      { productSubtotal: undefined },
      { payableAmount: 0.005 },
      { coupons: [{ claimId: 2, eligible: true }] }
    ]) {
      await expect(setup(async () => ({ ...data, ...change })).gateway.quoteOrder('7', 2)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE'
      });
    }
  });

  it('persists before dispatch, recovers lost responses without a second write and only releases after detail', async () => {
    const calls: string[] = [];
    let journalAtDispatch: string | undefined;
    const { gateway, request } = setup(async (path) => {
      calls.push(path);
      if (path === '/orders') {
        journalAtDispatch = storage.records.get('11');
        throw unconfirmed;
      }
      if (path === detailPath) return { order: detail };
      return found;
    });
    const intent = { ...input, couponClaimId: uuid };
    const response = gateway.submitOrder(intent);
    await expect(createStoreOrders(request, '11').submitOrder(intent)).rejects.toMatchObject({ code: 'ORDER_BUSY' });
    await expect(response).resolves.toEqual({ state: 'created', orderNo: created.orderNo });
    const body = request.mock.calls.find(([path]) => path === '/orders')?.[1]?.body;
    expect(body).toEqual({ ...intent, productId: 7, submissionToken: expect.stringMatching(/^ord_[0-9a-f]{32}$/) });
    expect(JSON.parse(journalAtDispatch ?? 'null')).toEqual([{ intent, submissionToken: body?.submissionToken }]);
    expect(calls).toEqual(['/orders', '/order-submissions/' + body?.submissionToken]);
    expect(await gateway.pendingOrders()).toEqual([intent]);
    await expect(gateway.submitOrder(intent)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    expect(await gateway.recoverOrder('7')).toEqual({ state: 'created', orderNo: created.orderNo });
    await gateway.order(created.orderNo);
    expect(await gateway.pendingOrders()).toEqual([]);
    expect(calls.filter((path) => path === '/orders')).toHaveLength(1);
    for (const [path, options] of request.mock.calls) {
      if (path !== '/system-status') expect(options?.private).toBe(true);
    }
  });

  it('only explicitly retries the original intent following a fresh missing result across gateway recreation', async () => {
    const writes: unknown[] = [];
    const intent = { ...input, productId: uuid, couponClaimId: '4' };
    const { gateway, request } = setup(async (path, options) => {
      if (path === '/orders') {
        writes.push(options?.body);
        if (writes.length === 1) throw unconfirmed;
        return created;
      }
      return missing;
    });
    expect(await gateway.submitOrder(intent)).toMatchObject({ state: 'missing', intent });
    const recovered = createStoreOrders(request, '11');
    expect(await createStoreOrders(request, '12').recoverOrder(uuid)).toBeUndefined();
    const original = missingOrder(await recovered.recoverOrder(uuid));
    expect(original.intent).toEqual(intent);
    expect(writes).toHaveLength(1);
    expect(await original.retry()).toMatchObject({ state: 'created', orderNo: created.orderNo });
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[1]).toMatchObject({ ...intent, couponClaimId: 4 });
  });

  it.each(['check', 'retry', 'remove'] as const)(
    'cannot %s a later identical submission from an older checkout',
    async (action) => {
      const { gateway, request } = setup(async (path) => {
        if (path === '/orders') throw unconfirmed;
        return missing;
      });
      const old = missingOrder(await gateway.submitOrder(input));
      const otherPage = createStoreOrders(request, '11');
      const recovered = missingOrder(await otherPage.recoverOrder(input.productId));
      await recovered.remove();
      const latest = missingOrder(await otherPage.submitOrder(input));
      const writes = request.mock.calls.filter(([path]) => path === '/orders');
      expect(writes).toHaveLength(2);
      expect(writes[0][1]?.body?.submissionToken).not.toBe(writes[1][1]?.body?.submissionToken);
      const calls = request.mock.calls.length;
      await expect(old[action]()).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      expect(request).toHaveBeenCalledTimes(calls);
      expect(await gateway.pendingOrders()).toEqual([input]);
      expect(await latest.check()).toMatchObject({ state: 'missing', intent: input });
    }
  );

  it.each([{ quantity: 1 }, { expectedAmount: 30 }, { couponClaimId: '6' }])(
    'rejects a journal entry with a reused submission id but altered terms %j',
    async (change) => {
      const { gateway, request } = setup(async (path) => {
        if (path === '/orders') throw unconfirmed;
        return missing;
      });
      const original = missingOrder(await gateway.submitOrder(input));
      const [record] = JSON.parse(storage.records.get('11')!);
      storage.records.set('11', JSON.stringify([{ ...record, intent: { ...input, ...change } }]));
      const calls = request.mock.calls.length;
      await expect(original.retry()).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      await expect(original.remove()).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      expect(request).toHaveBeenCalledTimes(calls);
    }
  );

  it.each(['retry', 'remove'] as const)('查无原单返回前，另一页已更换账本记录，停止 %s（STORE-04）', async (action) => {
    const { gateway, request } = setup(async (path) => {
      if (path === '/orders') throw unconfirmed;
      return missing;
    });
    const original = missingOrder(await gateway.submitOrder(input));
    const changed = { ...input, quantity: 1 };
    request.mockImplementationOnce(async () => {
      const [record] = JSON.parse(storage.records.get('11')!);
      storage.records.set('11', JSON.stringify([{ ...record, intent: changed }]));
      return missing;
    });
    await expect(original[action]()).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(1);
    expect(await gateway.pendingOrders()).toEqual([changed]);
  });

  it('allows reselecting only after a fresh negative lookup and never creates an order from that choice', async () => {
    let reply: typeof missing | typeof found | undefined = missing;
    const { gateway, request } = setup(async (path) => {
      if (path === '/orders' || !reply) throw unconfirmed;
      return reply;
    });
    const original = missingOrder(await gateway.submitOrder(input));
    reply = undefined;
    expect(await original.remove()).toMatchObject({ state: 'unknown' });
    expect(await gateway.pendingOrders()).toEqual([input]);
    reply = missing;
    expect(await original.remove()).toBeUndefined();
    expect(await gateway.pendingOrders()).toEqual([]);
    expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(1);
    const later = missingOrder(await gateway.submitOrder(input));
    reply = found;
    expect(await later.remove()).toEqual({ state: 'created', orderNo: created.orderNo });
    expect(await gateway.pendingOrders()).toEqual([input]);
  });

  it('keeps the original lookup key across a public ID cutover until a second negative lookup', async () => {
    const { gateway, request } = setup(async (path) => {
      if (path === '/orders') throw new StoreError('编号已变化', 'PUBLIC_ID_REQUIRED', 400);
      return missing;
    });
    const original = missingOrder(await gateway.submitOrder(input));
    expect(original.intent).toEqual(input);
    expect(await gateway.pendingOrders()).toEqual([input]);
    expect(await original.remove()).toBeUndefined();
    expect(await gateway.pendingOrders()).toEqual([]);
    const paths = request.mock.calls.map(([path]) => path);
    expect(paths).toEqual(['/system-status', '/orders', expect.stringMatching(/^\/order-submissions\//), paths[2]]);
  });

  it('reopens an unresolved checkout, rechecks once, and never issues another order after finding it', async () => {
    const first = setup(async () => {
      throw unconfirmed;
    });
    const intent = { ...input, couponClaimId: '4' };
    expect(await first.gateway.submitOrder(intent)).toMatchObject({ state: 'unknown', intent });
    const posted = first.request.mock.calls.find(([path]) => path === '/orders')?.[1]?.body;
    expect(posted).toStrictEqual({
      productId: 7,
      quantity: 2,
      couponClaimId: 4,
      expectedAmount: 20,
      submissionToken: expect.any(String)
    });
    const second = setup(async () => found);
    expect(await second.gateway.pendingOrders()).toEqual([intent]);
    expect(await second.gateway.recoverOrder('7')).toEqual({ state: 'created', orderNo: created.orderNo });
    expect(second.request.mock.calls.map(([path]) => path)).toEqual(['/order-submissions/' + posted?.submissionToken]);
    await expect(second.gateway.submitOrder(intent)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    expect(second.request.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
  });

  it('cannot treat malformed receipts, ambiguous conflicts or failed lookups as proof of absence', async () => {
    for (const error of [
      new StoreError('冲突', 'ORDER_SUBMISSION_CONFLICT', 409),
      new StoreError('编号', 'PUBLIC_ID_REQUIRED', 400),
      undefined
    ]) {
      const { gateway, request } = setup(async (path) => {
        if (path !== '/orders') return { exists: false };
        if (error) throw error;
        return { orderNo: created.orderNo };
      });
      const uncertain = await gateway.submitOrder(input);
      if (uncertain.state !== 'unknown') throw new Error('Expected an uncertain receipt');
      expect(uncertain.intent).toEqual(input);
      expect(uncertain).not.toHaveProperty('retry');
      expect(uncertain).not.toHaveProperty('remove');
      request.mockRejectedValueOnce(unconfirmed);
      expect(await uncertain.check()).toMatchObject({ state: 'unknown', intent: input });
      request.mockResolvedValueOnce(found);
      expect(await uncertain.check()).toMatchObject({ state: 'created' });
      expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(1);
      storage.records.clear();
    }
  });

  it('does not retry or remove a submission when a negative lookup also includes an order (STORE-04)', async () => {
    let reply: unknown = missing;
    const { gateway, request } = setup(async (path) => {
      if (path === '/orders') throw unconfirmed;
      return reply as Record<string, unknown>;
    });
    const previous = missingOrder(await gateway.submitOrder(input));
    reply = { exists: false, order: created };
    for (const action of [previous.retry, previous.remove]) {
      const result = await action();
      expect(result?.state).toBe('unknown');
      expect(result).not.toHaveProperty('retry');
      expect(result).not.toHaveProperty('remove');
    }
    expect(await gateway.pendingOrders()).toEqual([input]);
    expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(1);
  });

  it('does not re-enter the network after a cancelled submission until the same buyer resumes', async () => {
    const controller = new AbortController();
    const { gateway, request } = setup(async (path) => {
      if (path !== '/orders') return found;
      controller.abort();
      throw unconfirmed;
    });
    await expect(gateway.submitOrder(input, controller.signal)).rejects.toBe(unconfirmed);
    expect(request.mock.calls.some(([path]) => path.startsWith('/order-submissions/'))).toBe(false);
    expect(await gateway.pendingOrders()).toEqual([input]);
    expect(await gateway.recoverOrder('7')).toMatchObject({ state: 'created' });
  });

  it('preserves the original intent when a session changes during dispatch', async () => {
    const { gateway, request } = setup(async () => {
      throw new StoreError('账号变化', 'SESSION_CHANGED', 0, true);
    });
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    expect(request.mock.calls.map(([path]) => path)).toEqual(['/system-status', '/orders']);
    expect(await gateway.pendingOrders()).toEqual([input]);
  });

  it('checks feature availability before dispatch and keeps writes disabled when maintenance begins', async () => {
    const request = vi.fn<StoreRequest>(async (path) =>
      path === detailPath ? { order: detail } : { mode: 'ldc_restricted', features: { orderRead: true } }
    );
    const gateway = createStoreOrders(request, '11');
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'STORE_MAINTENANCE' });
    await expect(gateway.quoteOrder('7', 1)).rejects.toMatchObject({ code: 'STORE_MAINTENANCE' });
    await expect(gateway.cancelOrder(created.orderNo)).rejects.toMatchObject({ code: 'STORE_MAINTENANCE' });
    await expect(gateway.refreshOrder(created.orderNo)).rejects.toMatchObject({ code: 'STORE_MAINTENANCE' });
    expect(request.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
    expect(storage.replace).not.toHaveBeenCalled();
  });

  it('blocks invalid inputs, storage failure, and duplicate submissions, but releases definite rejections', async () => {
    const { gateway, request } = setup(async () => {
      throw new StoreError('请重新确认', 'ORDER_PRICE_CHANGED', 409);
    });
    const disconnected = createStoreOrders(request, undefined);
    await expect(disconnected.submitOrder(input)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    for (const patch of [
      { productId: '0' },
      { quantity: 0 },
      { quantity: 5001 },
      { expectedAmount: NaN },
      { expectedAmount: 0.011 }
    ]) {
      await expect(gateway.submitOrder({ ...input, ...patch })).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
    storage.replace.mockRejectedValueOnce(new Error('unavailable'));
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_JOURNAL_UNAVAILABLE' });
    expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(0);
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_PRICE_CHANGED' });
    expect(await gateway.pendingOrders()).toEqual([]);
  });

  it('does not send a new submission if the encrypted journal cannot be read or synced to disk', async () => {
    const { gateway, request } = setup(async () => {
      throw unconfirmed;
    });
    storage.read.mockRejectedValueOnce(new Error('decryption failed'));
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_JOURNAL_UNAVAILABLE' });
    storage.replace.mockRejectedValueOnce(new Error('sync failed'));
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_JOURNAL_UNAVAILABLE' });
    expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(0);
    expect(storage.records.size).toBe(0);
  });

  it('preserves the original submission after a failure between replacing the journal and syncing its directory', async () => {
    const { gateway, request } = setup(async (path) => (path === '/orders' ? created : missing));
    storage.replace.mockImplementationOnce(async (uid, _expected, next) => {
      storage.records.set(uid, next);
      throw new Error('directory sync failed');
    });
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_JOURNAL_UNAVAILABLE' });
    const restored = createStoreOrders(request, '11');
    // A durable file alone does not grant a retry while the v1 handoff is incomplete.
    storage.read.mockRejectedValueOnce(new Error('order journal handoff failed'));
    await expect(restored.recoverOrder(input.productId)).rejects.toMatchObject({ code: 'ORDER_JOURNAL_UNAVAILABLE' });
    expect(request.mock.calls.some(([path]) => path === '/orders' || path.startsWith('/order-submissions/'))).toBe(
      false
    );
    const original = missingOrder(await restored.recoverOrder(input.productId));
    expect(original.intent).toEqual(input);
    storage.read.mockRejectedValueOnce(new Error('order journal unavailable'));
    await expect(original.retry()).rejects.toMatchObject({ code: 'ORDER_JOURNAL_UNAVAILABLE' });
    await expect(restored.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    expect(request.mock.calls.some(([path]) => path === '/orders')).toBe(false);
    expect(await original.retry()).toEqual({ state: 'created', orderNo: created.orderNo });
    const lookups = request.mock.calls.filter(([path]) => path.startsWith('/order-submissions/'));
    const posts = request.mock.calls.filter(([path]) => path === '/orders');
    expect(posts).toHaveLength(1);
    expect(lookups.map(([path]) => path)).toEqual(
      Array(2).fill('/order-submissions/' + posts[0][1]?.body?.submissionToken)
    );
  });
});

describe('LD 士多买家订单', () => {
  it('keeps verified buyer orders accessible with a damaged journal but rejects new submissions', async () => {
    const { gateway, request } = setup(async (path) => {
      if (path === '/orders') return created;
      if (path.endsWith('/payment-url')) return { paymentUrl: detail.paymentUrl, status: 'pending' };
      return { order: detail };
    });
    await gateway.submitOrder(input);
    const [key] = storage.records.keys();
    storage.records.set(key, '[{}]');
    expect(await gateway.order(created.orderNo)).toMatchObject({ orderNo: created.orderNo });
    expect(await gateway.paymentUrl(created.orderNo, undefined, 20)).toBe(detail.paymentUrl);
    await gateway.refreshOrder(created.orderNo);
    await gateway.cancelOrder(created.orderNo);
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_JOURNAL_INVALID' });
    expect(request.mock.calls.filter(([, options]) => options?.method === 'POST').map(([path]) => path)).toEqual([
      '/orders',
      '/orders/E2E_ORDER_31/refresh',
      '/orders/E2E_ORDER_31/cancel'
    ]);
    expect(storage.records.get(key)).toBe('[{}]');
  });

  it('returns the delivered detail if journal cleanup fails and retries cleanup on the next read', async () => {
    const { gateway } = setup(async (path) =>
      path === '/orders' ? created : { order: { ...detail, status: 'delivered', deliveryContent: '示例内容' } }
    );
    await gateway.submitOrder(input);
    storage.replace.mockRejectedValueOnce(new Error('unavailable'));
    expect((await gateway.order(created.orderNo)).deliveryContent).toBe('示例内容');
    expect(await gateway.pendingOrders()).toEqual([input]);
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    await gateway.order(created.orderNo);
    expect(await gateway.pendingOrders()).toEqual([]);
  });

  it('uses nonblank delivery text when the primary field is empty and preserves the original spacing', async () => {
    const delivery = '  示例内容\n';
    for (const fields of [
      { cdk: [], deliveryContent: delivery },
      { cdk: '  ', deliveryContent: delivery },
      { cdk: [' ', ''], deliveryContent: ' ', delivery_content: delivery }
    ]) {
      const { gateway } = setup(async () => ({ order: { ...detail, status: 'delivered', ...fields } }));
      expect((await gateway.order(created.orderNo)).deliveryContent).toBe(delivery);
    }
  });

  it('only returns delivery content for a matching, delivered buyer detail, and never saves it', async () => {
    const delivered = { ...detail, status: 'delivered', deliveryType: 'auto', cdk: ['示例内容一', '示例内容二'] };
    const { gateway, request } = setup(async (path) =>
      path === detailPath
        ? { order: delivered }
        : { orders: [delivered], pagination: { page: 1, pageSize: 20, total: 21, totalPages: 2 } }
    );
    const page = await gateway.orders();
    expect(request).toHaveBeenCalledWith(
      '/orders?role=buyer&page=1&pageSize=20',
      expect.objectContaining({ private: true })
    );
    expect(page.nextPage).toBe(2);
    expect(page.items[0].deliveryContent).toBeUndefined();
    expect(await gateway.order(created.orderNo)).toMatchObject({
      deliveryContent: '示例内容一\n示例内容二',
      canPay: false,
      canRefresh: false,
      canCancel: false
    });
    request.mockResolvedValueOnce({ order: { ...delivered, displayStatus: 'refunded' } });
    expect((await gateway.order(created.orderNo)).deliveryContent).toBeUndefined();
    request.mockResolvedValueOnce({ order: { ...delivered, refundStatus: 'refunded' } });
    expect((await gateway.order(created.orderNo)).deliveryContent).toBeUndefined();
    request.mockResolvedValueOnce({ order: { ...delivered, buyerUserId: '12' } });
    await expect(gateway.order(created.orderNo)).rejects.toMatchObject({ code: 'ORDER_OWNER_MISMATCH' });
    request.mockResolvedValueOnce({ order: { ...delivered, buyerUserId: ['11'] } });
    await expect(gateway.order(created.orderNo)).rejects.toMatchObject({ code: 'ORDER_OWNER_MISMATCH' });
    request.mockResolvedValueOnce({ order: { ...delivered, orderNo: 'OTHER' } });
    await expect(gateway.order(created.orderNo)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(storage.replace).not.toHaveBeenCalled();
  });

  it('treats pending initialization as read-only and keeps the same order until payment is resolved', async () => {
    const { gateway, request } = setup(async (path) =>
      path === '/orders' ? created : { order: { ...detail, paymentInitStatus: 'unknown' } }
    );
    await gateway.submitOrder(input);
    const pending = await gateway.order(created.orderNo);
    expect(pending).toMatchObject({ paymentConfirming: true, canPay: false, canCancel: false });
    await expect(gateway.cancelOrder(created.orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    await expect(gateway.paymentUrl(created.orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    request.mockResolvedValueOnce({ order: { ...detail, status: 'invalid' } });
    await expect(gateway.order(created.orderNo)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(await gateway.pendingOrders()).toEqual([input]);
    request.mockResolvedValueOnce({ order: { ...detail, status: 'paid' } });
    expect(await gateway.order(created.orderNo)).toMatchObject({ displayStatus: 'paid', paymentConfirming: false });
    expect(await gateway.pendingOrders()).toEqual([]);
  });

  it('does not initiate a platform payment or a payment sync for a link or external store item', async () => {
    for (const productType of ['link', 'store', 'unknown']) {
      const { gateway, request } = setup(async () => ({ order: { ...detail, productType } }));
      await expect(gateway.paymentUrl(created.orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      await expect(gateway.refreshOrder(created.orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      expect(request.mock.calls.map(([path]) => path)).toEqual([detailPath, detailPath]);
    }
  });

  it('obtains a fresh trusted URL, checks payment and cancels only on explicit buyer action', async () => {
    let paymentUrl = detail.paymentUrl;
    const { gateway, request } = setup(async (path) => {
      if (path === detailPath) return { order: detail };
      if (path.endsWith('/payment-url')) return { paymentUrl, status: 'pending' };
      return {};
    });
    await expect(gateway.paymentUrl(created.orderNo, undefined, 19)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    expect(request.mock.calls.some(([path]) => path.endsWith('/payment-url'))).toBe(false);
    expect(await gateway.paymentUrl(created.orderNo, undefined, 20)).toBe(paymentUrl);
    paymentUrl = 'https://credit.linux.do.example.invalid/';
    await expect(gateway.paymentUrl(created.orderNo)).rejects.toMatchObject({ code: 'INVALID_PAYMENT_URL' });
    await gateway.refreshOrder(created.orderNo);
    await gateway.cancelOrder(created.orderNo);
    expect(request.mock.calls.filter(([, options]) => options?.method === 'POST').map(([path]) => path)).toEqual([
      '/orders/E2E_ORDER_31/refresh',
      '/orders/E2E_ORDER_31/cancel'
    ]);
  });

  it.each([
    [{ quantity: 0 }, 'INVALID_RESPONSE'],
    [{ productId: 'invalid' }, 'INVALID_RESPONSE'],
    [{ productId: undefined, product: { id: 0 } }, 'INVALID_RESPONSE'],
    [{ product: { id: 8 } }, 'INVALID_RESPONSE'],
    [{ product_id: 8 }, 'INVALID_RESPONSE'],
    [{ productQuantity: 3 }, 'INVALID_RESPONSE'],
    [{ order_no: 'E2E_ORDER_57' }, 'INVALID_RESPONSE'],
    [{ buyer_user_id: 12 }, 'ORDER_OWNER_MISMATCH'],
    [{ buyer_site: 'idcflare.com' }, 'ORDER_OWNER_MISMATCH']
  ] as const)('买家详情含非法或矛盾字段时保留待核对记录 %j（STORE-04）', async (patch, code) => {
    const { gateway, request } = setup(async (path) =>
      path === '/orders' ? created : { order: { ...detail, ...patch } }
    );
    const { orderNo } = created;
    await gateway.submitOrder(input);
    await expect(gateway.order(orderNo)).rejects.toMatchObject({ code });
    await expect(gateway.paymentUrl(orderNo)).rejects.toMatchObject({ code });
    await expect(gateway.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    expect(await gateway.pendingOrders()).toEqual([input]);
    expect(request.mock.calls.some(([path]) => path.endsWith('/payment-url'))).toBe(false);
  });

  it('旧买家详情省略商品和数量时仍按单号和金额核对（STORE-04）', async () => {
    const { gateway } = setup(async (path) => (path === '/orders' ? created : { order: { ...created, amount: 20 } }));
    const { orderNo } = created;
    await gateway.submitOrder(input);
    expect(await gateway.pendingOrders()).toEqual([input]);
    await expect(gateway.order(orderNo)).resolves.toMatchObject({ orderNo, amount: 20 });
    expect(await gateway.pendingOrders()).toEqual([]);
  });

  it.each([
    { productId: 8 },
    { quantity: 1 },
    { amount: 19 },
    { amount: 21, status: 'paying' },
    { quantity: undefined, productId: 8 },
    { productId: undefined, quantity: 3 },
    { amount: undefined }
  ])(
    'keeps a recovered order locked when the buyer detail conflicts with the purchase %j (STORE-04)',
    async (patch) => {
      let mismatch = true;
      const { gateway, request } = setup(async (path) => {
        if (path === '/orders') throw unconfirmed;
        if (path.startsWith('/order-submissions/')) return found;
        if (path === detailPath) return { order: mismatch ? { ...detail, ...patch } : detail };
        throw new Error('Unexpected order action');
      });
      const { orderNo } = created;
      await expect(gateway.submitOrder(input)).resolves.toEqual({ state: 'created', orderNo });
      const resumed = createStoreOrders(request, '11');
      await expect(resumed.order(orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      await expect(resumed.paymentUrl(orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      await expect(resumed.cancelOrder(orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      await expect(resumed.refreshOrder(orderNo)).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
      await expect(resumed.submitOrder(input)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
      expect(await resumed.pendingOrders()).toEqual([input]);
      expect(request.mock.calls.filter(([path]) => path === '/orders')).toHaveLength(1);
      expect(request.mock.calls.some(([path]) => path.startsWith('/orders/' + orderNo + '/'))).toBe(false);
      mismatch = false;
      await expect(resumed.order(orderNo)).resolves.toMatchObject({ orderNo, canPay: true });
      expect(await resumed.pendingOrders()).toEqual([]);
    }
  );
});
