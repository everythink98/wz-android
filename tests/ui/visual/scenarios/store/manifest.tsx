import type { StoreProduct, StoreSystemStatus } from '@/domain/store/catalog';
import type { StoreOrder } from '@/domain/store/commerce';
import { CatalogScreen } from '@/features/store/CatalogScreen';
import { CheckoutScreen } from '@/features/store/CheckoutScreen';
import { CouponsScreen } from '@/features/store/CouponsScreen';
import { FavoritesScreen } from '@/features/store/FavoritesScreen';
import { OrderDetailScreen } from '@/features/store/OrderDetailScreen';
import { OrdersScreen } from '@/features/store/OrdersScreen';
import { PersonalScreen } from '@/features/store/PersonalScreen';
import { ProductScreen } from '@/features/store/ProductScreen';
import { StorePageProvider, type StoreContextValue } from '@/features/store/StoreContext';
import { StoreMessagesScreen } from '@/features/store/StoreMessagesScreen';
import { createRenderedVisualScenario, noop, noopAsync, VISUAL_FIXED_TIME } from '../../scenarioFixtures';
import type { VisualScenarioDefinition } from '../../types';

const status: StoreSystemStatus = {
  mode: 'normal',
  features: {
    publicBrowse: true,
    productListRead: true,
    orderRead: true,
    orderCreate: true,
    orderPayment: false,
    orderCancel: false,
    couponRead: true,
    couponClaim: true
  }
};
const product: StoreProduct = {
  id: '1',
  name: '桌面专注时钟 · 自定义主题与多设备同步',
  productType: 'normal',
  categoryId: '1',
  categoryName: '工具',
  description: '支持自定义专注时长和休息提醒。\n兑换后可在订单详情查看使用说明。',
  sellerName: '时光小铺',
  sellerUsername: 'studio',
  sellerUserId: '73',
  sellerSite: 'linux.do',
  price: 18,
  finalPrice: 12.5,
  availableStock: 15,
  soldCount: 38,
  maxQuantity: 3,
  canPurchase: true,
  purchaseTrustLevel: 1,
  isTestMode: false,
  autoDelivery: true
};
const products: StoreProduct[] = [
  product,
  {
    id: '2',
    name: '阅读笔记模板',
    productType: 'normal',
    price: 3,
    availableStock: -1,
    soldCount: 167,
    categoryId: '2'
  },
  { id: '3', name: '活动邀请卡', productType: 'cdk', price: 10, availableStock: 0, soldCount: 50, categoryId: '3' },
  {
    id: '4',
    name: '文件批量重命名工具',
    productType: 'normal',
    price: 5,
    availableStock: 8,
    soldCount: 3,
    categoryId: '1',
    isPromoted: true
  }
];

const order: StoreOrder = {
  orderNo: 'DEMO-01',
  status: 'completed',
  displayStatus: 'completed',
  statusLabel: '已完成',
  productName: product.name,
  sellerUsername: product.sellerUsername,
  amount: 10,
  productSubtotal: 12.5,
  couponDiscountAmount: 2.5,
  quantity: 1,
  canPay: false,
  canCancel: false,
  canRefresh: false,
  paymentConfirming: false,
  createdAt: VISUAL_FIXED_TIME,
  completedAt: VISUAL_FIXED_TIME,
  deliveryContent: '离线示例 · 设置专注时长后即可开始计时。'
};

async function unavailable(): Promise<never> {
  throw new Error('离线预览不执行此操作');
}

const preview: StoreContextValue = {
  owned: true,
  active: true,
  isCurrent: () => true,
  scope: 'preview',
  queryKey: ['store-preview'],
  status,
  user: { uid: '92', username: 'reader', trustLevel: 2 },
  open: noop,
  replace: noop,
  back: noop,
  connect: noop,
  disconnect: noopAsync,
  openExternal: noop,
  pay: unavailable,
  notify: noop,
  gateway: {
    systemStatus: async () => status,
    categories: async () => ['工具', '设计', '活动'].map((name, index) => ({ id: String(index + 1), name })),
    products: async (filters) => ({
      items: products.filter((item) => !filters?.categoryId || filters.categoryId === item.categoryId)
    }),
    product: async () => product,
    comments: async () => ({
      commentEnabled: true,
      averageRating: 5,
      ratedCount: 1,
      items: [
        {
          id: '1',
          username: 'reader',
          content: '设置提醒很方便。',
          rating: 5,
          isPurchased: true,
          createdAt: VISUAL_FIXED_TIME
        }
      ]
    }),
    orders: async () => ({ orders: [order] }),
    order: async () => order,
    pendingOrders: async () => [{ productId: '4', quantity: 1, expectedAmount: 5 }],
    recoverOrder: async () => undefined,
    quoteOrder: async (productId, quantity) => ({
      productId,
      quantity,
      originalPrice: quantity * 18,
      productSubtotal: quantity * 12.5,
      coupons: [
        {
          claimId: '1',
          name: '店铺优惠券',
          eligible: true,
          couponDiscountAmount: 2.5,
          payableAmount: quantity * 12.5 - 2.5
        }
      ]
    }),
    merchant: unavailable,
    replies: unavailable,
    externalLink: unavailable,
    favorites: async (_page, search) => ({ items: products.filter((item) => item.name.includes(search || '')) }),
    setFavorite: unavailable,
    restockStatus: unavailable,
    subscribeRestock: unavailable,
    coupons: async (tab) => ({
      items:
        tab === 'unused'
          ? [
              {
                claimId: '1',
                claimStatus: 'available',
                campaign: {
                  id: '1',
                  name: '专注时钟优惠券',
                  state: 'active',
                  scopeType: 'product',
                  productId: product.id,
                  productName: product.name,
                  discountType: 'percentage',
                  percentageBps: 8000,
                  minSpend: 10
                }
              }
            ]
          : []
    }),
    coupon: unavailable,
    claimCoupon: unavailable,
    messages: async () => ({
      items: [
        {
          id: '1',
          title: '专注时钟已补货',
          content: product.name,
          messageType: 'product_restock',
          isRead: false,
          createdAt: VISUAL_FIXED_TIME
        },
        {
          id: '2',
          title: '兑换已完成',
          content: '请在订单详情中查看使用说明。',
          isRead: true,
          createdAt: VISUAL_FIXED_TIME
        }
      ]
    }),
    markMessageRead: unavailable,
    submitOrder: unavailable,
    retryOrder: unavailable,
    reopenCheckout: unavailable,
    cancelOrder: unavailable,
    refreshOrder: unavailable,
    paymentUrl: unavailable
  }
};

export const storeVisualScenarios: readonly VisualScenarioDefinition[] = [
  createRenderedVisualScenario('store', 'store.catalog', 'LD 士多 · 游客首页', ['STORE-01'], ['catalog'], () => (
    <StorePageProvider value={{ ...preview, user: undefined }}>
      <CatalogScreen search={null} onSearchChange={noop} />
    </StorePageProvider>
  )),
  createRenderedVisualScenario('store', 'store.product', 'LD 士多 · 商品详情', ['STORE-01'], ['product'], () => (
    <StorePageProvider value={preview}>
      <ProductScreen productId={product.id} />
    </StorePageProvider>
  )),
  createRenderedVisualScenario(
    'store',
    'store.personal',
    'LD 士多 · 我的士多',
    ['STORE-02', 'STORE-03'],
    ['account'],
    () => (
      <StorePageProvider value={preview}>
        <PersonalScreen />
      </StorePageProvider>
    )
  ),
  createRenderedVisualScenario('store', 'store.checkout', 'LD 士多 · 核价与优惠券', ['STORE-04'], ['checkout'], () => (
    <StorePageProvider value={preview}>
      <CheckoutScreen productId={product.id} />
    </StorePageProvider>
  )),
  createRenderedVisualScenario('store', 'store.orders', 'LD 士多 · 我的订单', ['STORE-04'], ['orders'], () => (
    <StorePageProvider value={preview}>
      <OrdersScreen />
    </StorePageProvider>
  )),
  createRenderedVisualScenario(
    'store',
    'store.order-detail',
    'LD 士多 · 已完成订单',
    ['STORE-04'],
    ['orders', 'delivery'],
    () => (
      <StorePageProvider value={preview}>
        <OrderDetailScreen orderNo={order.orderNo} />
      </StorePageProvider>
    )
  ),
  createRenderedVisualScenario('store', 'store.favorites', 'LD 士多 · 我的收藏', ['STORE-03'], ['favorites'], () => (
    <StorePageProvider value={preview}>
      <FavoritesScreen />
    </StorePageProvider>
  )),
  createRenderedVisualScenario('store', 'store.coupons', 'LD 士多 · 优惠券', ['STORE-03'], ['coupons'], () => (
    <StorePageProvider value={preview}>
      <CouponsScreen />
    </StorePageProvider>
  )),
  createRenderedVisualScenario('store', 'store.messages', 'LD 士多 · 系统消息', ['STORE-03'], ['messages'], () => (
    <StorePageProvider value={preview}>
      <StoreMessagesScreen />
    </StorePageProvider>
  )),
  {
    id: 'store.authorization',
    kind: 'device-only',
    title: 'LD 士多 · 账号授权',
    capabilityIds: ['STORE-02'],
    tags: ['store', 'oauth'],
    note: '在设备上核对 Linux DO Connect 授权结果与当前 L 站账号。'
  },
  {
    id: 'store.payment',
    kind: 'device-only',
    title: 'LD 士多 · LDC 收银台',
    capabilityIds: ['STORE-05'],
    tags: ['store', 'payment'],
    note: '在获准的设备验收中核对收银台身份、金额和返回后的订单状态。'
  }
];
