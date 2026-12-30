import { jest } from '@jest/globals';
import { useId, useMemo, type PropsWithChildren } from 'react';
import type { StoreSystemStatus } from '@/domain/store/catalog';
import { StorePageProvider, storeQueryKey, type StoreContextValue } from '@/features/store/StoreContext';
import type { StoreGateway } from '@/sources/storeGateway';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { QueryTestWrapper } from '../QueryTestWrapper';

export function shopStatus(): StoreSystemStatus {
  return {
    mode: 'normal',
    features: {
      publicBrowse: true,
      productListRead: true,
      couponRead: true,
      couponClaim: true,
      orderRead: true,
      orderCreate: true,
      orderPayment: true,
      orderCancel: true
    }
  };
}

// 单页只提供展示数据和可观察的外部操作。换号、跨页与回执归属走 StoreRoute。
export function storePageFixture(user?: StoreContextValue['user']) {
  return {
    active: true,
    user,
    status: shopStatus(),
    open: jest.fn<StoreContextValue['open']>(),
    replace: jest.fn<StoreContextValue['replace']>(),
    back: jest.fn<StoreContextValue['back']>(),
    connect: jest.fn<StoreContextValue['connect']>(),
    disconnect: jest.fn<StoreContextValue['disconnect']>().mockResolvedValue(undefined),
    openExternal: jest.fn<StoreContextValue['openExternal']>(),
    pay: jest.fn<StoreContextValue['pay']>().mockResolvedValue(undefined),
    paymentChecks: new Map(),
    notify: jest.fn<StoreContextValue['notify']>(),
    gateway: {
      systemStatus: jest.fn<StoreGateway['systemStatus']>(),
      categories: jest.fn<StoreGateway['categories']>(),
      products: jest.fn<StoreGateway['products']>(),
      merchant: jest.fn<StoreGateway['merchant']>(),
      product: jest.fn<StoreGateway['product']>(),
      comments: jest.fn<StoreGateway['comments']>(),
      replies: jest.fn<StoreGateway['replies']>(),
      restockStatus: jest.fn<StoreGateway['restockStatus']>(),
      subscribeRestock: jest.fn<StoreGateway['subscribeRestock']>(),
      externalLink: jest.fn<StoreGateway['externalLink']>(),
      favorites: jest.fn<StoreGateway['favorites']>(),
      setFavorite: jest.fn<StoreGateway['setFavorite']>(),
      coupons: jest.fn<StoreGateway['coupons']>(),
      coupon: jest.fn<StoreGateway['coupon']>(),
      claimCoupon: jest.fn<StoreGateway['claimCoupon']>(),
      messages: jest.fn<StoreGateway['messages']>(),
      markMessageRead: jest.fn<StoreGateway['markMessageRead']>(),
      quoteOrder: jest.fn<StoreGateway['quoteOrder']>(),
      submitOrder: jest.fn<StoreGateway['submitOrder']>(),
      recoverOrder: jest.fn<StoreGateway['recoverOrder']>(),
      pendingOrders: jest.fn<StoreGateway['pendingOrders']>(),
      orders: jest.fn<StoreGateway['orders']>(),
      order: jest.fn<StoreGateway['order']>(),
      cancelOrder: jest.fn<StoreGateway['cancelOrder']>(),
      refreshOrder: jest.fn<StoreGateway['refreshOrder']>(),
      paymentUrl: jest.fn<StoreGateway['paymentUrl']>()
    }
  };
}

export function storePageWrapper(current: () => ReturnType<typeof storePageFixture>) {
  return function StoreTestPage({ children }: PropsWithChildren) {
    const page = current();
    const scope = useId();
    const queryKey = useMemo(() => storeQueryKey(scope), [scope]);
    const { isCurrent } = useScopedVisit(page.active ? scope : null);
    return (
      <QueryTestWrapper>
        <StorePageProvider value={{ ...page, scope, queryKey, owned: true, isCurrent }}>{children}</StorePageProvider>
        <AppDialogHost />
      </QueryTestWrapper>
    );
  };
}
