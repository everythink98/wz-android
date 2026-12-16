import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bindStoreOrder, pendingStoreOrders, reserveStoreOrder, resolveStoreOrder } from './storeOrderJournal';

const storage = await vi.hoisted(async () => (await import('../../../tests/helpers/storageMocks')).memorySecureStore());
vi.mock('expo-secure-store', () => storage);
vi.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: vi.fn(async () => crypto.randomUUID().replaceAll('-', ''))
}));

const input = { productId: '7', quantity: 1, expectedAmount: 12 };

describe('LD 士多待核对订单', () => {
  beforeEach(() => {
    storage.__store.clear();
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
    expect(Array.from(storage.__store.values()).join('')).not.toContain('do-not-save');
    await expect(reserveStoreOrder('11', input)).rejects.toMatchObject({ code: 'ORDER_UNRESOLVED' });
    await bindStoreOrder('11', first, 'E2E_ORDER_31');
    await resolveStoreOrder('11', { orderNo: 'E2E_ORDER_31' });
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

  it('keeps unreadable records intact and rejects unbound accounts before storage access', async () => {
    await expect(reserveStoreOrder('../other', input)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(storage.getItemAsync).not.toHaveBeenCalled();
    await reserveStoreOrder('11', input);
    const [key] = storage.__store.keys();
    for (const damaged of ['{', 'null', '[{}]', '[{"intent":{}}]']) {
      storage.__store.set(key, damaged);
      await expect(reserveStoreOrder('11', input)).rejects.toThrow();
      expect(storage.__store.get(key)).toBe(damaged);
    }
  });
});
