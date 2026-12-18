import { requireNativeModule } from 'expo';
import { isStoreOrderIntent, isStoreOrderNo, type StoreOrderIntent } from '@/domain/store/commerce';
import { StoreError } from '@/domain/store/store';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';

export interface PendingStoreOrder {
  intent: StoreOrderIntent;
  submissionToken: string;
  orderNo?: string;
}

type OrderStorage = {
  read(uid: string): Promise<string | null>;
  replace(uid: string, expected: string | null, next: string): Promise<void>;
};

// Serialize local edits. Native storage also checks the snapshot before
// replacing it, so overlapping runtimes cannot lose a buyer's pending order.
const journal = createKeyedSerialRunner<string>();

function validEntry(entry: unknown): entry is PendingStoreOrder {
  if (!entry || typeof entry !== 'object') return false;
  const value = entry as Partial<PendingStoreOrder>;
  return (
    isStoreOrderIntent(value.intent) &&
    (value.orderNo === undefined || isStoreOrderNo(value.orderNo)) &&
    typeof value.submissionToken === 'string' &&
    /^ord_[0-9a-f]{32}$/.test(value.submissionToken)
  );
}

function parseJournal(raw: string | null): PendingStoreOrder[] {
  if (raw === null) return [];
  const orders: unknown = JSON.parse(raw);
  if (
    Array.isArray(orders) &&
    orders.every(validEntry) &&
    new Set(orders.map(({ intent }) => intent.productId)).size === orders.length &&
    new Set(orders.map(({ submissionToken }) => submissionToken)).size === orders.length
  ) {
    return orders;
  }
  throw new StoreError('待核对订单记录异常，已阻止重复下单。', 'ORDER_JOURNAL_INVALID');
}

type Commit = (orders: PendingStoreOrder[]) => Promise<void>;
function accessJournal<T>(uid: string, operation: (orders: PendingStoreOrder[], commit: Commit) => T | Promise<T>) {
  return journal.run(uid, async () => {
    if (!/^[1-9]\d*$/.test(uid)) throw new StoreError('请先连接 LD 士多。', 'AUTH_REQUIRED');
    try {
      const storage = requireNativeModule<OrderStorage>('StoreOrderJournal');
      const raw = await storage.read(uid);
      return await operation(parseJournal(raw), (orders) => storage.replace(uid, raw, JSON.stringify(orders)));
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw new StoreError('无法读写待核对订单，请稍后重试。', 'ORDER_JOURNAL_UNAVAILABLE');
    }
  });
}

export function pendingStoreOrders(uid: string) {
  return accessJournal(uid, (orders) => orders);
}

export function reserveStoreOrder(uid: string, input: StoreOrderIntent) {
  const { productId, quantity, expectedAmount, couponClaimId } = input;
  return accessJournal(uid, async (orders, commit) => {
    if (orders.some((entry) => entry.intent.productId === productId)) {
      throw new StoreError('这件商品还有一笔订单需要核对。', 'ORDER_UNRESOLVED');
    }
    const entry = {
      intent: { productId, quantity, expectedAmount, couponClaimId },
      submissionToken: 'ord_' + (await nativeSecureRandomHex(16))
    };
    if (!validEntry(entry)) throw new StoreError('请重新确认订单。', 'INVALID_ORDER');
    await commit([...orders, entry]);
    return entry;
  });
}

// Keep the lock until the buyer has reached the authoritative order detail.
export function bindStoreOrder(uid: string, pending: PendingStoreOrder, orderNo: string) {
  return accessJournal(uid, async (orders, commit) => {
    const entry = orders.find((record) => record.submissionToken === pending.submissionToken);
    if (!entry || !isStoreOrderNo(orderNo) || (entry.orderNo && entry.orderNo !== orderNo))
      throw new StoreError('订单记录已变化，请重新核对。', 'ORDER_CHANGED');
    entry.orderNo = orderNo;
    await commit(orders);
  });
}

export function resolveStoreOrder(uid: string, match: { orderNo: string } | { submissionToken: string }) {
  return accessJournal(uid, async (orders, commit) => {
    const rest = orders.filter((entry) =>
      'orderNo' in match ? entry.orderNo !== match.orderNo : entry.submissionToken !== match.submissionToken
    );
    if (rest.length === orders.length) return;
    await commit(rest);
  });
}
