import { requireNativeModule } from 'expo';
import {
  isStoreOrderIntent,
  isStoreOrderNo,
  sameStoreOrderIntent,
  type StoreOrder,
  type StoreOrderIntent
} from '@/domain/store/commerce';
import { StoreError } from '@/domain/store/store';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';

export interface PendingStoreOrder {
  intent: StoreOrderIntent;
  submissionToken: string;
  orderNo?: string;
}

interface Journal {
  read(uid: string): Promise<string | null>;
  replace(uid: string, expected: string | null, next: string): Promise<void>;
}

const buyers = createKeyedSerialRunner<string>();
type Rows = PendingStoreOrder[];
function checked(value: unknown): Rows {
  const seen = new Set<string>();
  const unique = (key: string) => !seen.has(key) && seen.add(key);
  if (
    Array.isArray(value) &&
    value.every(
      (row) =>
        isStoreOrderIntent(row?.intent) &&
        unique('product:' + row.intent.productId) &&
        typeof row.submissionToken === 'string' &&
        /^ord_[a-f0-9]{32}$/.test(row.submissionToken) &&
        unique(row.submissionToken) &&
        (row.orderNo === undefined || (isStoreOrderNo(row.orderNo) && unique('order:' + row.orderNo)))
    )
  )
    return value;
  throw new StoreError('待核对订单记录异常，已阻止重复下单。', 'ORDER_JOURNAL_INVALID');
}

// 按买家串行，并让原生账本比较读取的原文。只在提交成功后交付新记录。
async function journal(uid: string, edit?: (rows: Rows) => Rows | Promise<Rows>) {
  if (!/^[1-9]\d*$/.test(uid)) throw new StoreError('请先连接 LD 士多。', 'AUTH_REQUIRED');
  return buyers.run(uid, async () => {
    try {
      const storage = requireNativeModule<Journal>('StoreOrderJournal');
      const raw = await storage.read(uid);
      const before = raw === null ? [] : checked(JSON.parse(raw));
      if (!edit) return before;
      const after = await edit(before);
      if (after !== before) await storage.replace(uid, raw, JSON.stringify(checked(after)));
      return after;
    } catch (error) {
      if (error instanceof StoreError) throw error;
      if (error instanceof SyntaxError)
        throw new StoreError('待核对订单记录异常，已阻止重复下单。', 'ORDER_JOURNAL_INVALID');
      throw new StoreError('无法读写待核对订单，请稍后重试。', 'ORDER_JOURNAL_UNAVAILABLE');
    }
  });
}

export const pendingStoreOrders = (uid: string) => journal(uid);

export async function reserveStoreOrder(uid: string, input: StoreOrderIntent) {
  if (!isStoreOrderIntent(input)) throw new StoreError('请重新确认订单。', 'INVALID_ORDER');
  const { productId, quantity, expectedAmount, couponClaimId } = input;
  const rows = await journal(uid, async (previous) => {
    if (previous.some((row) => row.intent.productId === productId))
      throw new StoreError('这件商品还有一笔订单需要核对。', 'ORDER_UNRESOLVED');
    const submissionToken = 'ord_' + (await nativeSecureRandomHex(16));
    return [...previous, { intent: { productId, quantity, expectedAmount, couponClaimId }, submissionToken }];
  });
  return rows[rows.length - 1];
}

export function sameStoreSubmission(row: PendingStoreOrder, target: PendingStoreOrder) {
  return row.submissionToken === target.submissionToken && sameStoreOrderIntent(row.intent, target.intent);
}

export async function bindStoreOrder(uid: string, pending: PendingStoreOrder, orderNo: string) {
  await journal(uid, (rows) => {
    const target = rows.find((row) => sameStoreSubmission(row, pending));
    if (!target || (target.orderNo && target.orderNo !== orderNo))
      throw new StoreError('订单记录已变化，请重新核对。', 'ORDER_CHANGED');
    return target.orderNo ? rows : rows.map((row) => (row === target ? { ...row, orderNo } : row));
  });
}

type BuyerDetail = Pick<StoreOrder, 'orderNo' | 'productId' | 'quantity' | 'amount' | 'paymentConfirming'>;

export async function resolveStoreOrder(uid: string, match: BuyerDetail | PendingStoreOrder) {
  let removed = false;
  await journal(uid, (rows) => {
    const target = rows.find((row) =>
      'submissionToken' in match ? !row.orderNo && sameStoreSubmission(row, match) : row.orderNo === match.orderNo
    );
    if (!target) return rows;
    if (!('submissionToken' in match)) {
      const { productId, quantity, expectedAmount } = target.intent;
      // 部分买家详情只有单号和金额。核对每一项实际返回的商品信息。
      if (
        match.amount !== expectedAmount ||
        (match.productId !== undefined && match.productId !== productId) ||
        (match.quantity !== undefined && match.quantity !== quantity)
      )
        throw new StoreError('订单详情与下单时不符，请重新核对。', 'ORDER_CHANGED');
      if (match.paymentConfirming) return rows;
    }
    removed = true;
    return rows.filter((row) => row !== target);
  });
  return removed;
}
