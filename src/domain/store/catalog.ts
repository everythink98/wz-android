export interface StoreSystemStatus {
  mode: string;
  message?: string;
  features: {
    publicBrowse: boolean;
    productListRead: boolean;
    orderRead: boolean;
    orderCreate: boolean;
    orderPayment: boolean;
    orderCancel: boolean;
    couponRead: boolean;
    couponClaim: boolean;
  };
}

export type StorePageParam = number | string;

export interface StorePage<T, Next extends StorePageParam = number> {
  items: T[];
  nextPage?: Next;
  total?: number;
}

export type StoreSort = 'default' | 'newest' | 'price_asc' | 'price_desc' | 'sales';

export interface StoreFilters {
  categoryId?: string;
  search?: string;
  sort?: StoreSort;
  inStock?: boolean;
  priceMin?: number;
  priceMax?: number;
}

export interface StoreCategory {
  id: string;
  name: string;
  icon?: string;
  productCount?: number;
  visibilityTrustLevel?: number;
}

export interface StorePurchaseLimit {
  mode: 'none' | 'per_order' | 'per_user';
  quantity: number;
  periodDays?: number;
  remainingQuantity?: number;
  purchasedQuantity?: number;
  reservedQuantity?: number;
  nextAvailableAt?: string;
  reached: boolean;
  bypassed: boolean;
}

export interface StoreProduct {
  id: string;
  name: string;
  productType: 'normal' | 'cdk' | 'link' | 'store' | 'unknown';
  description?: string;
  imageUrl?: string;
  categoryId?: string;
  categoryName?: string;
  sellerUsername?: string;
  sellerName?: string;
  sellerUserId?: string;
  sellerSite?: string;
  sellerTrustLevel?: number;
  sellerAvatar?: string;
  price?: number;
  finalPrice?: number;
  discount?: number;
  availableStock?: number;
  soldCount?: number;
  isTestMode?: boolean;
  isPromoted?: boolean;
  autoDelivery?: boolean;
  sharedCdkEnabled?: boolean;
  isFavorited?: boolean;
  canPurchase?: boolean;
  purchaseTrustLevel?: number;
  purchaseLimit?: StorePurchaseLimit;
  maxQuantity?: number;
}

export interface StoreProductsPage extends StorePage<StoreProduct, StorePageParam> {
  restarted?: boolean;
}

export interface StoreMerchantRef {
  username: string;
  site?: string;
  userId?: string;
}

export interface StoreMerchantPage extends StorePage<StoreProduct> {
  merchant: StoreMerchantRef & {
    name?: string;
    avatar?: string;
    trustLevel?: number;
  };
  stats: {
    onlineCount?: number;
    totalListedCount?: number;
    totalSoldCount?: number;
  };
}

export interface StoreComment {
  id: string;
  username?: string;
  nickname?: string;
  content: string;
  moderation?: 'pending' | 'rejected';
  createdAt?: string;
  avatarUrl?: string;
  isSeller?: boolean;
  isPurchased?: boolean;
  rating?: number;
  replyCount?: number;
  replyPreview?: StorePage<StoreComment>;
}

export interface StoreCommentsPage extends StorePage<StoreComment> {
  commentEnabled: boolean;
  disabledReason?: string;
  averageRating?: number;
  ratedCount?: number;
}

export type StoreCouponStatus = 'unused' | 'used' | 'expired';

export interface StoreCoupon {
  id: string;
  name: string;
  description?: string;
  sellerUsername?: string;
  sellerSite?: string;
  sellerUserId?: string;
  scopeType?: string;
  productName?: string;
  productId?: string;
  discountType?: string;
  fixedAmount?: number;
  percentageBps?: number;
  minSpend?: number;
  startsAt?: string;
  expiresAt?: string;
  remainingQuantity?: number;
  totalQuantity?: number;
  state?: string;
  claimed?: boolean;
  claimable?: boolean;
  claimStatus?: string;
  reservedOrderNo?: string;
  usedOrderNo?: string;
}

export interface StoreCouponClaim {
  claimId: string;
  claimStatus: string;
  campaign: StoreCoupon;
  reservedOrderNo?: string;
  usedOrderNo?: string;
  usedAt?: string;
  actualDiscountAmount?: number;
  invalidReason?: string;
}

export interface StoreMessage {
  id: string;
  title?: string;
  content?: string;
  messageType?: string;
  link?: string;
  isRead?: boolean;
  createdAt?: string;
}

export function storeProductPrice(product: StoreProduct) {
  return product.finalPrice ?? product.price;
}

export function storePurchaseBlock(
  product: StoreProduct,
  buyer: { uid: string; trustLevel?: number } | undefined,
  status: StoreSystemStatus | undefined
): string | undefined {
  if (product.productType === 'link') return '外链已停用';
  if (product.productType === 'unknown') return '暂不支持此商品类型';
  const level = product.purchaseTrustLevel;
  const trustBlock =
    level === undefined
      ? '购买资格暂时无法核实'
      : level > 0 && (buyer?.trustLevel === undefined || buyer.trustLevel < level)
        ? `需达到 TL${level}`
        : undefined;
  if (product.productType === 'store') return trustBlock;
  if (!status?.features.orderCreate) return status?.message || '暂时无法创建订单';
  if (product.availableStock === 0) return '已售罄';
  if (product.canPurchase === false) return '暂停销售';
  if (!buyer) return undefined;
  if (
    product.canPurchase !== true ||
    product.maxQuantity === undefined ||
    product.isTestMode === undefined ||
    !product.sellerUserId ||
    !product.sellerSite
  )
    return '购买资格暂时无法核实';
  const ownProduct = product.sellerSite === 'linux.do' && product.sellerUserId === buyer.uid;
  if (product.isTestMode && !ownProduct) return '测试商品仅限卖家兑换';
  if (!product.isTestMode && ownProduct) return '不能兑换自己的商品';
  if (product.maxQuantity === 0) return '已达限购';
  return trustBlock;
}
