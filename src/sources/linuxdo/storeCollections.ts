import { isRecord } from '@/domain/shared/record';
import type {
  StoreCoupon,
  StoreCouponClaim,
  StoreCouponStatus,
  StoreMessage,
  StorePage,
  StoreSystemStatus
} from '@/domain/store/catalog';
import { isStoreOrderNo } from '@/domain/store/commerce';
import { normalizeStoreId, StoreError } from '@/domain/store/store';
import * as read from './storeFields';
import { readStoreProduct } from './storeProducts';
import type { StoreRequest } from './storeRequest';

function couponPath(token: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(token)) throw new StoreError('领券链接无效');
  return `/coupons/${encodeURIComponent(token)}`;
}

function claimOrders(row: Record<string, unknown>) {
  const reserved = row.reservedOrderNo ?? row.reserved_order_no;
  const used = row.usedOrderNo ?? row.used_order_no;
  return {
    reservedOrderNo: isStoreOrderNo(reserved) ? reserved : undefined,
    usedOrderNo: isStoreOrderNo(used) ? used : undefined
  };
}

function readCoupon(row: Record<string, unknown>): StoreCoupon {
  const claim = isRecord(row.claim) ? row.claim : {};
  return {
    id: read.id(row.id),
    name: read.requiredText(row.name),
    description: read.text(row.description),
    sellerUsername: read.text(row.sellerUsername ?? row.seller_username),
    sellerSite: read.text(row.sellerSite ?? row.seller_site),
    sellerUserId: normalizeStoreId(row.sellerUserId ?? row.seller_user_id),
    scopeType: read.text(row.scopeType ?? row.scope_type),
    productName: read.text(row.productName ?? row.product_name),
    productId: normalizeStoreId(row.productId ?? row.product_id),
    discountType: read.text(row.discountType ?? row.discount_type),
    fixedAmount: read.decimal(row.fixedAmount ?? row.fixed_amount),
    percentageBps: read.count(row.percentageBps ?? row.percentage_bps),
    minSpend: read.decimal(row.minSpend ?? row.min_spend),
    startsAt: read.text(row.startsAt ?? row.starts_at),
    expiresAt: read.text(row.expiresAt ?? row.expires_at),
    remainingQuantity: read.count(row.remainingQuantity ?? row.remaining_quantity),
    totalQuantity: read.count(row.totalQuantity ?? row.total_quantity),
    state: read.text(row.state),
    claimed: read.flag(row.claimed),
    claimable: read.flag(row.claimable),
    claimStatus: read.text(claim.status),
    ...claimOrders(claim)
  };
}

function readClaim(row: Record<string, unknown>): StoreCouponClaim {
  return {
    claimId: read.id(row.claimId ?? row.claim_id),
    claimStatus: read.requiredText(row.claimStatus ?? row.claim_status),
    campaign: readCoupon(read.record(row.campaign)),
    usedAt: read.text(row.usedAt ?? row.used_at),
    actualDiscountAmount: read.decimal(row.actualDiscountAmount ?? row.actual_discount_amount),
    invalidReason: read.text(row.invalidReason ?? row.invalid_reason),
    ...claimOrders(row)
  };
}

function readMessage(row: Record<string, unknown>): StoreMessage {
  return {
    id: read.id(row.id),
    title: read.text(row.title),
    content: read.text(row.content),
    messageType: read.text(row.messageType ?? row.message_type),
    link: read.text(row.link),
    isRead: read.flag(row.isRead ?? row.is_read),
    createdAt: read.text(row.createdAt ?? row.created_at)
  };
}

export function createStoreCollections(
  request: StoreRequest,
  systemStatus: (signal?: AbortSignal) => Promise<StoreSystemStatus>
) {
  async function restock(id: string, method: 'GET' | 'POST', signal?: AbortSignal) {
    const productId = read.id(id);
    const data = await request(`/products/${productId}/restock-subscription`, { private: true, signal, method });
    const target = data.productId ?? data.product_id;
    if (
      (target !== undefined && normalizeStoreId(target) !== productId) ||
      typeof data.subscribed !== 'boolean' ||
      (method === 'POST' && !data.subscribed)
    ) {
      if (method === 'POST') throw new StoreError('补货提醒结果待核对，请刷新商品', 'INVALID_RESPONSE', 0, true);
      return read.invalid();
    }
    return data.subscribed;
  }

  return {
    async setFavorite(id: string, add: boolean, signal?: AbortSignal) {
      await request(`/products/${read.id(id)}/favorite`, { private: true, method: add ? 'POST' : 'DELETE', signal });
    },
    restockStatus: (id: string, signal?: AbortSignal) => restock(id, 'GET', signal),
    async subscribeRestock(id: string, signal?: AbortSignal) {
      await restock(id, 'POST', signal);
    },
    async favorites(page = 1, search = '', signal?: AbortSignal) {
      const query = new URLSearchParams({ page: String(read.pageNumber(page)), pageSize: '20' });
      if (search.trim()) query.set('search', search.trim());
      const data = await request(`/favorites?${query}`, { private: true, signal });
      return read.page(read.list(data.products, readStoreProduct), data.pagination, page);
    },
    async coupon(token: string, signal?: AbortSignal) {
      return readCoupon(await request(couponPath(token), { signal }));
    },
    async claimCoupon(token: string, campaignId: string, signal?: AbortSignal) {
      const path = couponPath(token);
      const status = await systemStatus(signal);
      if (!status.features.couponClaim) throw new StoreError(status.message || '暂时无法领取优惠券', 'MAINTENANCE');
      const data = await request(`${path}/claim`, { private: true, method: 'POST', signal });
      const alreadyClaimed = data.alreadyClaimed ?? data.already_claimed;
      if (
        typeof alreadyClaimed !== 'boolean' ||
        !isRecord(data.claim) ||
        !normalizeStoreId(data.claim.id) ||
        !read.text(data.claim.status) ||
        !isRecord(data.campaign) ||
        normalizeStoreId(data.campaign.id) !== campaignId
      ) {
        throw new StoreError('领券结果待核对，请先查看券包', 'INVALID_RESPONSE', 0, true);
      }
      return { alreadyClaimed };
    },
    async coupons(
      status: StoreCouponStatus = 'unused',
      page = 1,
      signal?: AbortSignal
    ): Promise<StorePage<StoreCouponClaim>> {
      const query = new URLSearchParams({ status, page: String(read.pageNumber(page)), pageSize: '20' });
      const data = await request(`/my-coupons?${query}`, { private: true, signal });
      return read.page(read.list(data.items, readClaim), data.pagination, page);
    },
    async messages(page = 1, signal?: AbortSignal): Promise<StorePage<StoreMessage>> {
      const data = await request(`/messages/system?page=${read.pageNumber(page)}&pageSize=20`, {
        private: true,
        signal
      });
      return read.page(read.list(data.messages, readMessage), data.pagination, page);
    },
    async markMessageRead(id: string, signal?: AbortSignal) {
      await request(`/messages/system/${read.id(id)}/read`, { private: true, method: 'POST', signal });
    }
  };
}
