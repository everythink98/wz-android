import { describe, expect, it, vi } from 'vitest';
import { storePurchaseBlock } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { createStoreCatalog } from './storeCatalog';
import type { StoreRequest } from './storeRequest';

// LDStatusPro 7e28ede (ld-store/src/contracts) and anonymous /api/shop response shapes.
const uuid = 'aaaaaaaa-1111-4111-8111-111111111111';
const listing = {
  id: 7,
  name: '服务',
  product_type: 'cdk',
  seller_site: 'linux.do',
  seller_user_id: '21',
  seller_username: 'merchant',
  price: 115,
  discount: 0.77,
  stock: -1,
  availableStock: 31,
  canPurchase: true,
  is_test_mode: false,
  purchase_limit: { mode: 'none', quantity: 0 },
  purchase_trust_level: 1
};
const pagination = { page: 1, pageSize: 20, total: 1, totalPages: 1 };
const features = {
  publicBrowse: true,
  productListRead: true,
  orderRead: true,
  orderCreate: true,
  orderPayment: true,
  orderCancel: true,
  couponRead: true,
  couponClaim: true
};
const normal = { mode: 'normal', features };
const buyer = { uid: '11', trustLevel: 1 };

function setup() {
  const request = vi.fn<StoreRequest>();
  return { request, gateway: createStoreCatalog(request) };
}

describe('LD 士多目录', () => {
  it('limits capabilities to explicit grants in each maintenance mode', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce(normal)
      .mockResolvedValueOnce({ maintenance: { mode: 'ldc_restricted', message: '维护', features } })
      .mockResolvedValueOnce({ mode: 'full', features })
      .mockResolvedValueOnce({ mode: 'normal', features: { orderCreate: 'true' } });
    expect((await gateway.systemStatus()).features).toEqual(features);
    expect(await gateway.systemStatus()).toMatchObject({
      message: '维护',
      features: {
        publicBrowse: false,
        productListRead: false,
        orderRead: true,
        orderCreate: false,
        orderPayment: false,
        orderCancel: true,
        couponRead: true,
        couponClaim: false
      }
    });
    expect(Object.values((await gateway.systemStatus()).features)).not.toContain(true);
    expect((await gateway.systemStatus()).features).toMatchObject({ orderCreate: false, couponClaim: false });
  });

  it('reads public products without search and restarts a stale ranking once, preserving search and filters', async () => {
    const { request, gateway } = setup();
    const ranked = {
      products: [{ ...listing, id: uuid, final_price: 88.55 }],
      pagination: { ...pagination, total: 28, totalPages: 2, hasMore: true, nextCursor: 'x+y' }
    };
    const stale = new StoreError('过期', 'RANKING_CURSOR_STALE', 409);
    request
      .mockResolvedValueOnce({ categories: [{ id: 2, name: '公益站', product_count: 28 }] })
      .mockResolvedValueOnce(ranked)
      .mockRejectedValueOnce(stale)
      .mockResolvedValueOnce({ products: [listing], pagination })
      .mockRejectedValue(stale);
    expect(await gateway.categories()).toMatchObject([{ id: '2', name: '公益站', productCount: 28 }]);
    expect(await gateway.products()).toMatchObject({ items: [{ id: uuid, finalPrice: 88.55 }], nextPage: 'x+y' });
    expect(request).toHaveBeenLastCalledWith(
      '/products?page=1&pageSize=20&ranking=auto',
      expect.objectContaining({ private: false })
    );
    const filters = {
      search: '  A&B ',
      categoryId: '2',
      sort: 'price_asc' as const,
      priceMin: 0,
      priceMax: 90,
      inStock: true
    };
    const signal = new AbortController().signal;
    const retry = await gateway.products(filters, 'x+y', signal);
    expect(retry).toMatchObject({ items: [{ id: '7' }], restarted: true, nextPage: undefined });
    const query =
      '&categoryId=2&search=A%26B&sortBy=final_price&sortOrder=ASC&ranking=auto&inStock=true&priceMin=0&priceMax=90';
    expect(request.mock.calls.slice(2)).toEqual([
      ['/products?pageSize=20&cursor=x%2By' + query, { private: true, signal }],
      ['/products?page=1&pageSize=20' + query, { private: true, signal }]
    ]);
    await expect(gateway.products(filters, 'stale')).rejects.toBe(stale);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('resolves numbered pages and does not restart arbitrary errors, aborted requests or loops', async () => {
    const { request, gateway } = setup();
    const stale = new StoreError('过期', 'RANKING_CURSOR_STALE', 409);
    request
      .mockResolvedValueOnce({ products: [], pagination: { ...pagination, total: 30, totalPages: 2 } })
      .mockRejectedValueOnce(new StoreError('其他', 'OTHER', 409))
      .mockRejectedValueOnce(stale)
      .mockResolvedValueOnce({ products: [], pagination: { ...pagination, hasMore: true, nextCursor: 'loop' } });
    expect((await gateway.products({ sort: 'sales' })).nextPage).toBe(2);
    expect(request.mock.calls[0][0]).toEqual('/products?page=1&pageSize=20&sortBy=sold_count&sortOrder=DESC');
    await expect(gateway.products({}, 'cursor')).rejects.toMatchObject({ code: 'OTHER' });
    const controller = new AbortController();
    controller.abort();
    await expect(gateway.products({}, 'cursor', controller.signal)).rejects.toBe(stale);
    await expect(gateway.products({}, 'loop')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('uses available CDK inventory, server limits and trust rules when deciding on checkout', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce({ product: { ...listing, shared_cdk_enabled: true } })
      .mockResolvedValueOnce({ product: { ...listing, availableStock: undefined, cdkStats: { available: 2 } } })
      .mockResolvedValueOnce({
        product: {
          ...listing,
          purchase_limit: { mode: 'per_user', quantity: 3, remaining_quantity: 0, reserved_quantity: 1 }
        }
      })
      .mockResolvedValueOnce({
        product: { ...listing, availableStock: -1, purchaseLimit: { mode: 'per_order', quantity: 5 } }
      })
      .mockResolvedValueOnce({ product: { ...listing, availableStock: 0 } });
    const shared = await gateway.product(uuid);
    expect(shared).toMatchObject({
      id: '7',
      maxQuantity: 1,
      finalPrice: 88.55,
      purchaseLimit: { mode: 'per_user', quantity: 1 }
    });
    expect((await gateway.product('7')).maxQuantity).toBe(2);
    const exhausted = await gateway.product('7');
    expect(exhausted.purchaseLimit?.reservedQuantity).toBe(1);
    expect(storePurchaseBlock(exhausted, buyer, normal)).toBe('已达限购');
    const capped = await gateway.product('7');
    expect(capped.maxQuantity).toBe(5);
    expect(storePurchaseBlock(capped, buyer, normal)).toBeUndefined();
    expect(storePurchaseBlock(capped, { ...buyer, trustLevel: 0 }, normal)).toContain('TL1');
    expect(storePurchaseBlock(capped, { ...buyer, uid: '21' }, normal)).toContain('自己的商品');
    expect(storePurchaseBlock({ ...capped, isTestMode: true }, buyer, normal)).toContain('仅限卖家');
    expect(storePurchaseBlock({ ...capped, canPurchase: undefined }, buyer, normal)).toContain('核实');
    expect(storePurchaseBlock({ ...capped, productType: 'store' }, undefined, normal)).toContain('TL1');
    expect(storePurchaseBlock(await gateway.product('7'), buyer, normal)).toBe('已售罄');
  });

  it('caps unlimited or abundant stock at the checkout quantity limit', async () => {
    const { request, gateway } = setup();
    for (const availableStock of [-1, 5001]) {
      request.mockResolvedValueOnce({ product: { ...listing, availableStock } });
      expect((await gateway.product('7')).maxQuantity).toBe(5000);
    }
  });

  it('does not substitute a different merchant when a link has no stable user id', async () => {
    const { request, gateway } = setup();
    const merchant = { username: 'other', site: 'linux.do', userId: '21' };
    request.mockResolvedValue({ merchant, stats: {} });
    await expect(gateway.merchant({ username: 'seller' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(gateway.merchant({ username: 'seller', site: 'linux.do' }, 2)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('accepts a renamed merchant by stable identity and rejects a different account or site', async () => {
    const { request, gateway } = setup();
    const merchant = { username: 'Seller', site: 'linux.do', userId: '21' };
    request.mockResolvedValue({ merchant, stats: {} });
    await expect(gateway.merchant({ username: 'seller' })).resolves.toMatchObject({ merchant });
    await expect(gateway.merchant({ ...merchant, username: 'before' })).resolves.toMatchObject({ merchant });
    await expect(gateway.merchant({ ...merchant, userId: '22' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(gateway.merchant({ ...merchant, site: 'idcflare.com' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('accepts the historical product alias direction and rejects an unrelated UUID', async () => {
    const { request, gateway } = setup();
    const current = { ...listing, id: uuid };
    request.mockResolvedValueOnce({ product: listing }).mockResolvedValue({ product: current });
    await expect(gateway.product(uuid)).resolves.toHaveProperty('id', '7');
    await expect(gateway.product(uuid)).resolves.toHaveProperty('id', uuid);
    await expect(gateway.product('7')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(gateway.product('bbbbbbbb-1111-4111-8111-111111111111')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('pages merchant inventory by site and userId and keeps comment replies separate from preview', async () => {
    const { request, gateway } = setup();
    const merchant = { username: 'seller', userId: '21', site: 'linux.do' };
    const preview = {
      replies: [{ id: 33, content: '回复', is_seller: true, status: 'ai_approved' }],
      pagination: { page: 1, pageSize: 10, total: 11, totalPages: 2 }
    };
    request
      .mockResolvedValueOnce({
        merchant,
        products: [listing],
        stats: { onlineCount: 28 },
        pagination: { page: 1, pageSize: 24, hasMore: true }
      })
      .mockResolvedValueOnce({
        commentEnabled: true,
        summary: { averageRating: 4.5, ratedCount: 2 },
        pagination,
        comments: [
          { id: 22, content: '评价', is_purchased: true, rating_value: 4, status: 'approved', replyPreview: preview }
        ]
      })
      .mockResolvedValueOnce({
        replies: [{ id: 44, content: '更多回复', status: 'manual_rejected' }],
        pagination: { page: 2, pageSize: 10, total: 11, totalPages: 2 }
      });
    expect(await gateway.merchant(merchant)).toMatchObject({
      nextPage: 2,
      stats: { onlineCount: 28 },
      items: [{ id: '7' }]
    });
    expect(await gateway.comments('7')).toMatchObject({
      averageRating: 4.5,
      items: [
        {
          rating: 4,
          isPurchased: true,
          replyPreview: { nextPage: 2, items: [{ isSeller: true, moderation: undefined }] }
        }
      ]
    });
    expect(await gateway.replies('22', 2)).toMatchObject({
      items: [{ id: '44', moderation: 'rejected' }],
      nextPage: undefined
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/merchants/seller?site=linux.do&userId=21&page=1',
      '/products/7/comments?page=1&pageSize=10&includeReplyPreview=1',
      '/comments/22/replies?page=2&pageSize=10'
    ]);
  });

  it('distinguishes private pending comments from disabled comments', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce({
        commentEnabled: true,
        summary: {},
        comments: [{ id: 22, content: '评价', status: 'pending_manual' }],
        pagination
      })
      .mockResolvedValueOnce({
        commentEnabled: false,
        disabledReason: '该物品暂未开启评论',
        summary: {},
        comments: [],
        pagination: { ...pagination, total: 0, totalPages: 0 }
      });
    expect((await gateway.comments('7')).items[0].moderation).toBe('pending');
    expect(await gateway.comments('7')).toMatchObject({
      commentEnabled: false,
      disabledReason: '该物品暂未开启评论',
      items: []
    });
  });

  it('rejects malformed identifiers and wrong product identities before exposing external addresses', async () => {
    const { request, gateway } = setup();
    await expect(gateway.product('../orders')).rejects.toThrow();
    await expect(gateway.merchant({ username: '..' })).rejects.toThrow();
    await expect(gateway.claimCoupon('../orders', '6')).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    request
      .mockResolvedValueOnce({ product: listing })
      .mockResolvedValueOnce({ paymentLink: 'https://seller.example/item' })
      .mockResolvedValueOnce({ paymentLink: 'https://seller.example@other.example/item' })
      .mockResolvedValueOnce({ paymentLink: 'javascript:alert(1)' });
    await expect(gateway.product('8')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(await gateway.externalLink('7')).toBe('https://seller.example/item');
    await expect(gateway.externalLink('7')).rejects.toThrow();
    await expect(gateway.externalLink('7')).rejects.toThrow();
  });
});

describe('LD 士多收藏、优惠券与系统消息', () => {
  const campaign = { id: 6, name: '店铺券', sellerUsername: 'merchant', scopeType: 'seller', fixedAmount: '5.00' };
  it('keeps favorite writes explicit and requires a matching subscription receipt', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce({ products: [listing], pagination })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ productId: 7, subscribed: false })
      .mockResolvedValueOnce({ productId: 8, subscribed: true });
    expect(await gateway.favorites(1, ' A & B ')).toMatchObject({ items: [{ id: '7' }] });
    await gateway.setFavorite('7', true);
    await gateway.setFavorite('7', false);
    expect(await gateway.restockStatus('7')).toBe(false);
    await expect(gateway.subscribeRestock('7')).rejects.toMatchObject({ mayHaveSent: true });
    expect(request.mock.calls.map(([url, options]) => [url, options?.method ?? 'GET', options?.private])).toEqual([
      ['/favorites?page=1&pageSize=20&search=A+%26+B', 'GET', true],
      ['/products/7/favorite', 'POST', true],
      ['/products/7/favorite', 'DELETE', true],
      ['/products/7/restock-subscription', 'GET', true],
      ['/products/7/restock-subscription', 'POST', true]
    ]);
  });

  it('keeps claim and reservation details from coupon links and the wallet, with no invented campaign status', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce({ ...campaign, claimed: true, claim: { status: 'reserved', reservedOrderNo: 'ORD_1' } })
      .mockResolvedValueOnce({
        items: [{ claimId: uuid, claimStatus: 'used', used_order_no: 'ORD_2', campaign }],
        pagination
      });
    expect(await gateway.coupon('sample')).toMatchObject({
      claimStatus: 'reserved',
      reservedOrderNo: 'ORD_1',
      fixedAmount: 5
    });
    const wallet = await gateway.coupons('used');
    expect(wallet.items[0]).toMatchObject({
      claimId: uuid,
      claimStatus: 'used',
      usedOrderNo: 'ORD_2',
      campaign: { state: undefined, scopeType: 'seller' }
    });
    expect(request).toHaveBeenLastCalledWith(
      '/my-coupons?status=used&page=1&pageSize=20',
      expect.objectContaining({ private: true })
    );
  });

  it('同一领券链接收到另一活动的有效回执，仅允许核对（STORE-03）', async () => {
    const { request, gateway } = setup();
    request.mockResolvedValueOnce(normal).mockResolvedValueOnce({
      campaign: { ...campaign, id: 7 },
      claim: { id: uuid, status: 'available' },
      alreadyClaimed: false
    });
    await expect(gateway.claimCoupon('sample', '6')).rejects.toMatchObject({ mayHaveSent: true });
    expect(request.mock.calls.filter(([path]) => path === '/coupons/sample/claim')).toHaveLength(1);
  });

  it('rechecks maintenance before each claim and does not retry an unconfirmed claim', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce({ mode: 'ldc_restricted', features: { couponClaim: false } })
      .mockResolvedValueOnce(normal)
      .mockResolvedValueOnce({ campaign, claim: { id: uuid, status: 'available' }, alreadyClaimed: true })
      .mockResolvedValueOnce(normal)
      .mockResolvedValueOnce({});
    await expect(gateway.claimCoupon('sample', '6')).rejects.toMatchObject({ mayHaveSent: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await gateway.claimCoupon('sample', '6')).toEqual({ alreadyClaimed: true });
    await expect(gateway.claimCoupon('sample', '6')).rejects.toMatchObject({ mayHaveSent: true });
    expect(request).toHaveBeenLastCalledWith(
      '/coupons/sample/claim',
      expect.objectContaining({ method: 'POST', private: true })
    );
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('does not mark a message as read when fetching it, and accepts database counts encoded as strings', async () => {
    const { request, gateway } = setup();
    request
      .mockResolvedValueOnce({
        messages: [{ id: uuid, title: '已补货', messageType: 'product_restock', link: '/product/7', isRead: false }],
        pagination: { ...pagination, total: '21', totalPages: 2 },
        summary: { totalUnread: 1 }
      })
      .mockResolvedValueOnce({});
    expect(await gateway.messages()).toMatchObject({
      total: 21,
      nextPage: 2,
      items: [{ messageType: 'product_restock', link: '/product/7', isRead: false }]
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      '/messages/system?page=1&pageSize=20',
      expect.objectContaining({ private: true })
    );
    await gateway.markMessageRead(uuid);
    expect(request).toHaveBeenLastCalledWith(
      '/messages/system/' + uuid + '/read',
      expect.objectContaining({ method: 'POST', private: true })
    );
  });
});
