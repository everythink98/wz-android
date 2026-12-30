import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bindStoreOrder, pendingStoreOrders, reserveStoreOrder, resolveStoreOrder } from './storeOrderJournal';

const storage = await vi.hoisted(async () =>
  (await import('../../../tests/helpers/storageMocks')).memoryOrderJournal()
);
vi.mock('expo', () => storage);
vi.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: vi.fn(async () => crypto.randomUUID().replaceAll('-', ''))
}));

const input = { productId: '7', quantity: 1, expectedAmount: 12 };
const detail = { productId: '7', quantity: 1, amount: 12, paymentConfirming: false };

describe('LD 士多待核对订单', () => {
  beforeEach(() => {
    storage.records.clear();
    vi.clearAllMocks();
  });

  it('isolates buyers and serializes concurrent changes without retaining payment or fulfillment data', async () => {
    const original = { ...input, paymentUrl: 'do-not-save', deliveryContent: 'do-not-save' };
    const [first, second] = await Promise.all([
      reserveStoreOrder('11', original),
      reserveStoreOrder('11', { ...input, productId: '8' })
    ]);
    expect(first.submissionToken).not.toEqual(second.submissionToken);
    await reserveStoreOrder('22', input);
    expect(await pendingStoreOrders('22')).toHaveLength(1);
    expect(await pendingStoreOrders('11')).toEqual([first, second]);
    expect(Array.from(storage.records.values()).join('')).not.toContain('do-not-save');
    await expect(reserveStoreOrder('11', input)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    await bindStoreOrder('11', first, 'E2E_ORDER_31');
    await resolveStoreOrder('11', { ...detail, orderNo: 'E2E_ORDER_31' });
    expect(await pendingStoreOrders('11')).toEqual([second]);
    await resolveStoreOrder('11', second);
    expect(await pendingStoreOrders('11')).toEqual([]);
    expect(await pendingStoreOrders('22')).toHaveLength(1);
  });

  it('does not let a stale completion remove a newer submission for the same product', async () => {
    const first = await reserveStoreOrder('11', input);
    await resolveStoreOrder('11', first);
    const second = await reserveStoreOrder('11', input);
    await resolveStoreOrder('11', first);
    await expect(bindStoreOrder('11', first, 'E2E_ORDER_31')).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    expect(await pendingStoreOrders('11')).toEqual([second]);
  });

  it('does not attach a second number to the same submission (STORE-04)', async () => {
    const order = await reserveStoreOrder('11', input);
    await bindStoreOrder('11', order, 'O1');
    const stored = storage.records.get('11');
    await expect(bindStoreOrder('11', order, 'O2')).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    expect(storage.records.get('11')).toBe(stored);
    await resolveStoreOrder('11', { ...detail, orderNo: 'O2' });
    expect(await pendingStoreOrders('11')).toEqual([{ ...order, orderNo: 'O1' }]);
  });

  it.each(['product', 'submission', 'order'])(
    'preserves conflicting %s evidence for recovery (STORE-04)',
    async (conflict) => {
      const first = await reserveStoreOrder('11', input);
      const second = await reserveStoreOrder('11', { ...input, productId: '9' });
      const changed =
        conflict === 'product'
          ? { intent: input }
          : conflict === 'submission'
            ? { submissionToken: first.submissionToken }
            : { orderNo: 'O1' };
      const stored = JSON.stringify([
        { ...first, orderNo: 'O1' },
        { ...second, ...changed }
      ]);
      storage.records.set('11', stored);
      await expect(reserveStoreOrder('11', { ...input, productId: '10' })).rejects.toMatchObject({
        code: 'ORDER_JOURNAL_INVALID'
      });
      expect(storage.records.get('11')).toBe(stored);
    }
  );

  it('keeps unreadable records intact and rejects unbound accounts before storage access', async () => {
    await expect(reserveStoreOrder('../other', input)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(storage.read).not.toHaveBeenCalled();
    await reserveStoreOrder('11', input);
    const [key] = storage.records.keys();
    for (const damaged of ['{', 'null', '[{}]', '[{"intent":{}}]']) {
      storage.records.set(key, damaged);
      await expect(reserveStoreOrder('11', input)).rejects.toThrow();
      expect(storage.records.get(key)).toBe(damaged);
    }
  });
});
