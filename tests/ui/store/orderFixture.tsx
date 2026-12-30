import { storePageFixture } from './storePageFixture';

export function orderFixture() {
  const page = storePageFixture({ uid: '7', username: 'buyer', trustLevel: 2 });
  const { gateway } = page;
  gateway.product.mockResolvedValue({
    id: '1',
    name: '计时器',
    sellerUsername: 'seller',
    sellerUserId: '8',
    sellerSite: 'linux.do',
    productType: 'normal',
    price: 20,
    availableStock: 4,
    maxQuantity: 3,
    canPurchase: true,
    isTestMode: false,
    purchaseTrustLevel: 1
  });
  gateway.submitOrder.mockResolvedValue({ state: 'created', orderNo: 'O1' });
  gateway.recoverOrder.mockResolvedValue(undefined);
  gateway.pendingOrders.mockResolvedValue([]);
  gateway.cancelOrder.mockResolvedValue(undefined);
  gateway.refreshOrder.mockResolvedValue(undefined);
  gateway.paymentUrl.mockResolvedValue('https://credit.linux.do/');
  return page;
}
