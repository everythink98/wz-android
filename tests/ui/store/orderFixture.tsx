import { jest } from '@jest/globals';
import type { ReactElement } from 'react';
import type { StoreAccess } from '@/platform/network/storeAccess';
import type { StoreGateway } from '@/sources/storeGateway';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { QueryTestWrapper } from '../QueryTestWrapper';

export function orderFixture() {
  return {
    queryKey: ['store', 'buyer'],
    scope: 'buyer',
    user: { uid: '7', username: 'buyer', trustLevel: 2 },
    status: {
      features: { orderRead: true, orderCreate: true, orderCancel: true, orderPayment: true, couponClaim: true }
    },
    owned: true,
    active: true,
    isCurrent: () => true,
    open: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
    pay: jest.fn<StoreAccess['pay']>().mockResolvedValue(undefined),
    openExternal: jest.fn(),
    notify: jest.fn(),
    gateway: {
      product: jest.fn<StoreGateway['product']>().mockResolvedValue({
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
      }),
      quoteOrder: jest.fn<StoreGateway['quoteOrder']>(),
      submitOrder: jest.fn<StoreGateway['submitOrder']>().mockResolvedValue({ state: 'created', orderNo: 'O1' }),
      retryOrder: jest.fn<StoreGateway['retryOrder']>().mockResolvedValue({ state: 'created', orderNo: 'O1' }),
      reopenCheckout: jest.fn<StoreGateway['reopenCheckout']>().mockResolvedValue(undefined),
      recoverOrder: jest.fn<StoreGateway['recoverOrder']>().mockResolvedValue(undefined),
      pendingOrders: jest.fn<StoreGateway['pendingOrders']>().mockResolvedValue([]),
      orders: jest.fn<StoreGateway['orders']>(),
      order: jest.fn<StoreGateway['order']>(),
      cancelOrder: jest.fn<StoreGateway['cancelOrder']>().mockResolvedValue(undefined),
      refreshOrder: jest.fn<StoreGateway['refreshOrder']>().mockResolvedValue(undefined),
      paymentUrl: jest.fn<StoreGateway['paymentUrl']>().mockResolvedValue('https://credit.linux.do/')
    }
  };
}
export function orderPage(screen: ReactElement) {
  return (
    <QueryTestWrapper>
      {screen}
      <AppDialogHost />
    </QueryTestWrapper>
  );
}
