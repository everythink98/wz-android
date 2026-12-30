import { isRecord } from '@/domain/shared/record';
import { normalizeStoreId } from '@/domain/store/store';
import { STORE_MAX_QUANTITY } from '@/domain/store/commerce';
import type { StoreProduct, StorePurchaseLimit, StoreComment, StorePage } from '@/domain/store/catalog';
import * as read from './storeFields';

function purchaseLimit(row: Record<string, unknown>, shared: boolean): StorePurchaseLimit | undefined {
  const value = row.purchaseLimit ?? row.purchase_limit;
  const raw = isRecord(value) ? value : {};
  const mode = shared ? 'per_user' : (raw.mode ?? row.purchaseLimitType ?? row.purchase_limit_type);
  if (mode !== 'none' && mode !== 'per_order' && mode !== 'per_user') return;
  const quantity = shared
    ? 1
    : mode === 'none'
      ? 0
      : read.count(raw.quantity ?? row.maxPurchaseQuantity ?? row.max_purchase_quantity, 1);
  if (quantity === undefined) return;
  return {
    mode,
    quantity,
    periodDays: shared
      ? 0
      : read.count(raw.periodDays ?? raw.period_days ?? row.purchaseLimitPeriodDays ?? row.purchase_limit_period_days),
    remainingQuantity: read.count(raw.remainingQuantity ?? raw.remaining_quantity),
    purchasedQuantity: read.count(raw.purchasedQuantity ?? raw.purchased_quantity),
    reservedQuantity: read.count(raw.reservedQuantity ?? raw.reserved_quantity),
    nextAvailableAt: read.text(raw.nextAvailableAt ?? raw.next_available_at),
    reached: raw.reached === true,
    bypassed: raw.bypassed === true
  };
}

// The inventory of independent CDKs can be finite even when the seller's raw stock is -1.
function quantityLimit(stock: number | undefined, limit: StorePurchaseLimit | undefined) {
  if (stock === undefined || !limit) return;
  const available = stock === -1 ? STORE_MAX_QUANTITY : Math.min(stock, STORE_MAX_QUANTITY);
  if (limit.mode === 'none' || limit.bypassed) return available;
  if (limit.mode === 'per_order') return Math.min(available, limit.quantity);
  if (limit.reached) return 0;
  return Math.min(available, limit.quantity, limit.remainingQuantity ?? limit.quantity);
}

export function readStoreProduct(row: Record<string, unknown>): StoreProduct {
  const type = row.productType ?? row.product_type;
  const productType = type === 'cdk' || type === 'normal' || type === 'link' || type === 'store' ? type : 'unknown';
  const sharedCdkEnabled = read.flag(row.sharedCdkEnabled ?? row.shared_cdk_enabled);
  const limit = purchaseLimit(row, productType === 'cdk' && sharedCdkEnabled === true);
  const cdkStats = row.cdkStats ?? row.cdk_stats;
  const availableStock = read.count(
    row.availableStock ?? row.available_stock ?? (isRecord(cdkStats) ? cdkStats.available : undefined) ?? row.stock,
    -1
  );
  const price = read.decimal(row.price);
  const discount = read.decimal(row.discount);
  const listedPrice = read.decimal(row.finalPrice ?? row.final_price);
  // The detail endpoint omits final_price. Only a quote authorizes the actual amount.
  const finalPrice =
    listedPrice ??
    (price !== undefined && discount !== undefined && discount <= 1
      ? Math.round(price * discount * 100) / 100
      : undefined);
  const promotion = row.duoPromotion ?? row.duo_promotion;
  return {
    id: read.id(row.id),
    name: read.requiredText(row.name),
    productType,
    description: read.text(row.description),
    imageUrl: read.httpsUrl(row.imageUrl ?? row.image_url),
    categoryId: normalizeStoreId(row.categoryId ?? row.category_id),
    categoryName: read.text(row.categoryName ?? row.category_name),
    sellerUsername: read.text(row.sellerUsername ?? row.seller_username),
    sellerName: read.text(row.sellerName ?? row.seller_name),
    sellerUserId: normalizeStoreId(row.sellerUserId ?? row.seller_user_id),
    sellerSite: read.text(row.sellerSite ?? row.seller_site),
    sellerTrustLevel: read.count(row.sellerTrustLevel ?? row.seller_trust_level),
    sellerAvatar: read.httpsUrl(row.sellerAvatar ?? row.seller_avatar),
    price,
    finalPrice,
    discount,
    availableStock,
    soldCount: read.count(row.soldCount ?? row.sold_count),
    isTestMode: read.flag(row.isTestMode ?? row.is_test_mode),
    isPromoted: (isRecord(promotion) && promotion.kind === 'paid') || read.flag(row.pinIsPaid ?? row.pin_is_paid),
    autoDelivery: read.flag(row.autoDelivery ?? row.auto_delivery),
    sharedCdkEnabled,
    isFavorited: read.flag(row.isFavorited ?? row.is_favorited),
    canPurchase: read.flag(row.canPurchase ?? row.can_purchase),
    purchaseTrustLevel: read.count(row.purchaseTrustLevel ?? row.purchase_trust_level),
    purchaseLimit: limit,
    maxQuantity: quantityLimit(availableStock, limit)
  };
}

function commentModeration(status: unknown): StoreComment['moderation'] {
  if (status === 'pending' || status === 'pending_ai' || status === 'pending_manual') return 'pending';
  if (status === 'rejected' || status === 'ai_rejected' || status === 'manual_rejected') return 'rejected';
}

function commentFields(row: Record<string, unknown>): StoreComment {
  const user = isRecord(row.user) ? row.user : row;
  return {
    id: read.id(row.id),
    content: read.requiredText(row.content),
    moderation: commentModeration(row.status),
    username: read.text(user.username),
    nickname: read.text(user.nickname),
    createdAt: read.text(row.createdAt ?? row.created_at),
    avatarUrl: read.httpsUrl(user.avatarUrl ?? user.avatar_url ?? user.avatar),
    isSeller: read.flag(row.isSeller ?? row.is_seller),
    isPurchased: read.flag(row.isPurchased ?? row.is_purchased),
    rating: read.decimal(row.ratingValue ?? row.rating_value ?? row.rating),
    replyCount: read.count(row.replyCount ?? row.reply_count)
  };
}

export function readStoreReplies(data: Record<string, unknown>, page: number): StorePage<StoreComment> {
  return read.page(read.list(data.replies, commentFields), data.pagination, page);
}

export function readStoreComment(row: Record<string, unknown>): StoreComment {
  const preview = row.replyPreview ?? row.reply_preview;
  return { ...commentFields(row), replyPreview: preview ? readStoreReplies(read.record(preview), 1) : undefined };
}
