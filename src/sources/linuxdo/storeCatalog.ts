import type {
  StoreCategory,
  StoreCommentsPage,
  StoreFilters,
  StoreMerchantPage,
  StoreMerchantRef,
  StorePageParam,
  StoreProductsPage,
  StoreSystemStatus
} from '@/domain/store/catalog';
import { normalizeStoreId, StoreError } from '@/domain/store/store';
import { createStoreCollections } from './storeCollections';
import * as read from './storeFields';
import { readStoreComment, readStoreProduct, readStoreReplies } from './storeProducts';
import type { StoreRequest } from './storeRequest';

export async function readStoreSystemStatus(request: StoreRequest, signal?: AbortSignal): Promise<StoreSystemStatus> {
  const data = await request('/system-status', { signal });
  const status = read.record(data.maintenance ?? data);
  const mode = read.requiredText(status.mode);
  const features = read.record(status.features ?? {});
  const normal = mode === 'normal';
  const active = normal || mode === 'ldc_restricted';
  return {
    mode,
    message: normal ? undefined : (read.text(status.message) ?? read.text(status.reason)),
    features: {
      publicBrowse: normal && features.publicBrowse === true,
      productListRead: normal && features.productListRead === true,
      orderRead: active && features.orderRead === true,
      orderCreate: normal && features.orderCreate === true,
      orderPayment: normal && features.orderPayment === true,
      orderCancel: active && features.orderCancel === true,
      couponRead: active && features.couponRead === true,
      couponClaim: normal && features.couponClaim === true
    }
  };
}

const sortFields = {
  newest: ['created_at', 'DESC'],
  price_asc: ['final_price', 'ASC'],
  price_desc: ['final_price', 'DESC'],
  sales: ['sold_count', 'DESC']
};

function productQuery(filters: StoreFilters, page: StorePageParam) {
  const params = new URLSearchParams();
  if (typeof page === 'number') params.set('page', String(read.pageNumber(page)));
  params.set('pageSize', '20');
  if (typeof page === 'string') params.set('cursor', read.requiredText(page));
  if (filters.categoryId) params.set('categoryId', read.id(filters.categoryId));
  const search = filters.search?.trim();
  if (search) params.set('search', search);
  const sort = filters.sort ?? 'default';
  if (sort !== 'default') {
    const [field, order] = sortFields[sort];
    params.set('sortBy', field);
    params.set('sortOrder', order);
  }
  if (sort === 'default' || search) params.set('ranking', 'auto');
  if (filters.inStock) params.set('inStock', 'true');
  if (filters.priceMin !== undefined) params.set('priceMin', String(read.decimal(filters.priceMin) ?? read.invalid()));
  if (filters.priceMax !== undefined) params.set('priceMax', String(read.decimal(filters.priceMax) ?? read.invalid()));
  return params;
}

function merchantQuery(ref: StoreMerchantRef, page: number) {
  const username = ref.username.trim();
  if (!username || username === '.' || username === '..' || /[\\/\x00-\x1f?#]/.test(username)) return read.invalid();
  const query = new URLSearchParams();
  if (ref.site) {
    if (ref.site !== 'linux.do' && ref.site !== 'idcflare.com') return read.invalid();
    query.set('site', ref.site);
  }
  if (ref.userId) query.set('userId', String(read.count(ref.userId, 1) ?? read.invalid()));
  query.set('page', String(read.pageNumber(page)));
  return `/merchants/${encodeURIComponent(username)}?${query}`;
}

export function createStoreCatalog(request: StoreRequest) {
  const systemStatus = (signal?: AbortSignal) => readStoreSystemStatus(request, signal);

  async function products(
    filters: StoreFilters = {},
    page: StorePageParam = 1,
    signal?: AbortSignal
  ): Promise<StoreProductsPage> {
    const params = productQuery(filters, page);
    let data: Record<string, unknown>;
    try {
      data = await request(`/products?${params}`, { private: params.has('search'), signal });
    } catch (error) {
      if (
        typeof page !== 'string' ||
        signal?.aborted ||
        !(error instanceof StoreError) ||
        error.status !== 409 ||
        error.code !== 'RANKING_CURSOR_STALE'
      )
        throw error;
      return { ...(await products(filters, 1, signal)), restarted: true };
    }
    const pagination = read.record(data.pagination);
    const result = read.page(
      read.list(data.products, readStoreProduct),
      pagination,
      typeof page === 'number' ? page : undefined
    );
    const cursor = read.text(pagination.nextCursor ?? pagination.next_cursor);
    if (result.nextPage && cursor === page) return read.invalid();
    return { ...result, nextPage: result.nextPage && (cursor ?? result.nextPage) };
  }

  return {
    systemStatus,
    products,
    ...createStoreCollections(request, systemStatus),
    async categories(signal?: AbortSignal): Promise<StoreCategory[]> {
      const data = await request('/categories', { signal });
      return read.list(data.categories, (row) => ({
        id: read.id(row.id),
        name: read.requiredText(row.name),
        icon: read.text(row.icon),
        productCount: read.count(row.productCount ?? row.product_count),
        visibilityTrustLevel: read.count(row.visibilityTrustLevel ?? row.visibility_trust_level)
      }));
    },
    async product(id: string, signal?: AbortSignal) {
      const productId = read.id(id);
      const data = await request(`/products/${productId}`, { signal });
      const product = readStoreProduct(read.record(data.product));
      // An old numeric listing may be resolved through its public UUID.
      if (product.id !== productId && !(productId.includes('-') && /^\d+$/.test(product.id))) return read.invalid();
      return product;
    },
    async externalLink(id: string, signal?: AbortSignal) {
      const data = await request(`/products/${read.id(id)}/external-link`, { signal });
      return read.httpsUrl(data.paymentLink ?? data.payment_link) ?? read.invalid();
    },
    async comments(productId: string, page = 1, signal?: AbortSignal): Promise<StoreCommentsPage> {
      const data = await request(
        `/products/${read.id(productId)}/comments?page=${read.pageNumber(page)}&pageSize=10&includeReplyPreview=1`,
        { signal }
      );
      const summary = read.record(data.summary);
      return {
        ...read.page(read.list(data.comments, readStoreComment), data.pagination, page),
        commentEnabled: read.flag(data.commentEnabled ?? data.comment_enabled) ?? read.invalid(),
        disabledReason: read.text(data.disabledReason ?? data.disabled_reason),
        averageRating: read.decimal(summary.averageRating ?? summary.average_rating),
        ratedCount: read.count(summary.ratedCount ?? summary.rated_count)
      };
    },
    async replies(commentId: string, page = 1, signal?: AbortSignal) {
      const data = await request(`/comments/${read.id(commentId)}/replies?page=${read.pageNumber(page)}&pageSize=10`, {
        signal
      });
      return readStoreReplies(data, page);
    },
    async merchant(ref: StoreMerchantRef, page = 1, signal?: AbortSignal): Promise<StoreMerchantPage> {
      const data = await request(merchantQuery(ref, page), { signal });
      const row = read.record(data.merchant);
      const stats = read.record(data.stats);
      const userId = normalizeStoreId(row.userId ?? row.user_id);
      const site = read.text(row.site);
      const username = read.requiredText(row.username);
      const sameAccount = ref.userId
        ? userId === ref.userId
        : username.toLowerCase() === ref.username.trim().toLowerCase();
      if (!sameAccount || (ref.site && site !== ref.site)) return read.invalid();
      const items = read.list(data.products ?? [], readStoreProduct);
      return {
        ...(data.pagination === undefined ? { items } : read.page(items, data.pagination, page)),
        merchant: {
          username,
          userId,
          site,
          name: read.text(row.name),
          avatar: read.httpsUrl(row.avatar),
          trustLevel: read.count(row.trustLevel ?? row.trust_level)
        },
        stats: {
          onlineCount: read.count(stats.onlineCount ?? stats.online_count),
          totalListedCount: read.count(stats.totalListedCount ?? stats.total_listed_count),
          totalSoldCount: read.count(stats.totalSoldCount ?? stats.total_sold_count)
        }
      };
    }
  };
}
