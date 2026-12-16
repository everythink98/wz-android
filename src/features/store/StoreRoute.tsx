import { useIsFocused } from '@react-navigation/native';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ReceiptText, UserRound } from 'lucide-react-native';
import { useContext } from 'react';
import { View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { StoreError, type StoreDestination } from '@/domain/store/store';
import { createStoreGateway } from '@/sources/storeGateway';
import { IconButton } from '@/ui/controls/ButtonControls';
import { ContentSourceDisabledState, LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { goBackFromFocusedRoute } from '@/ui/navigation/appRouteActions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { fillSpace } from '@/ui/theme/layout';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CatalogScreen } from './CatalogScreen';
import { CheckoutScreen } from './CheckoutScreen';
import { ConnectSheet } from './ConnectSheet';
import { CouponScreen } from './CouponScreen';
import { CouponsScreen } from './CouponsScreen';
import { FavoritesScreen } from './FavoritesScreen';
import { MerchantScreen } from './MerchantScreen';
import { OrderDetailScreen } from './OrderDetailScreen';
import { OrdersScreen } from './OrdersScreen';
import { PersonalScreen } from './PersonalScreen';
import { createPersonalStyles } from './personalStyles';
import { ProductScreen } from './ProductScreen';
import {
  StoreOwnerProvider,
  StorePageProvider,
  useStore,
  useStoreOwner,
  useStorePage,
  type StorePageProps,
  type StoreStackParams
} from './StoreContext';
import { StoreMessagesScreen } from './StoreMessagesScreen';
import { storeAccountActionLabel, useStoreRouteRuntime } from './StoreRouteRuntime';
import { useStoreConnection } from './useStoreConnection';

const Stack = createNativeStackNavigator<StoreStackParams>();
const titles: Record<StoreDestination['kind'], string> = {
  catalog: 'LD 士多',
  product: '商品详情',
  merchant: '商家店铺',
  coupon: '领取优惠券',
  checkout: '确认订单',
  order: '订单详情',
  orders: '我的订单',
  personal: '我的士多',
  favorites: '我的收藏',
  messages: '系统消息',
  coupons: '优惠券'
};

function Content({ target }: { target: StoreDestination }) {
  const { user, connect, status } = useStore();
  const { error, reload, phase, confirmed, clearSavedSearch } = useStoreOwner();
  const { session: forum, login } = useStoreRouteRuntime();
  if (user && !confirmed) {
    if (forum.loggingOut || forum.isVerifying) return <LoadingState text={forum.summaryLabel} />;
    return (
      <RecoverableEmptyState
        message="继续使用士多前，需要先确认当前 L 站账号。"
        actionLabel={storeAccountActionLabel(forum)}
        onAction={login}
      />
    );
  }
  if (!status) {
    if (error) return <RecoverableEmptyState message={error} actionLabel="重新加载" onAction={reload} />;
    return <LoadingState text="正在打开士多" />;
  }
  if (phase === 'restoring' || phase === 'awaiting-account') return <LoadingState text="正在核对士多账号" />;
  if (phase === 'disconnecting') return <LoadingState text="正在断开士多连接" />;
  const resolving = phase === 'connecting' || phase === 'resuming';
  const listing = target.kind === 'catalog' || target.kind === 'merchant';
  if (
    (listing && !status.features.productListRead) ||
    ((listing || target.kind === 'product') && !status.features.publicBrowse)
  ) {
    return (
      <RecoverableEmptyState
        message={error || status.message || '商品浏览暂时不可用'}
        actionLabel="重新加载"
        onAction={reload}
      />
    );
  }
  switch (target.kind) {
    case 'catalog':
      return (
        <CatalogScreen categoryName={target.categoryName} query={target.query} onSearchChange={clearSavedSearch} />
      );
    case 'merchant':
      return <MerchantScreen merchant={target.merchant} />;
    case 'product':
      return <ProductScreen productId={target.productId} />;
    case 'personal':
      if (resolving) return <LoadingState text="正在核对士多账号" />;
      return <PersonalScreen />;
    case 'coupon':
      return <CouponScreen token={target.token} />;
  }
  if (resolving) return <LoadingState text="正在核对士多账号" />;
  if (!user)
    return (
      <RecoverableEmptyState
        message={'连接士多后即可查看' + titles[target.kind]}
        actionLabel="连接士多"
        onAction={connect}
      />
    );
  switch (target.kind) {
    case 'checkout':
      return <CheckoutScreen productId={target.productId} />;
    case 'order':
      return <OrderDetailScreen orderNo={target.orderNo} />;
    case 'orders':
      return <OrdersScreen />;
    case 'favorites':
      return <FavoritesScreen />;
    case 'coupons':
      return <CouponsScreen />;
    case 'messages':
      return <StoreMessagesScreen />;
  }
}

function StorePage({ navigation, route }: StorePageProps) {
  const value = useStorePage(navigation);
  return (
    <StorePageProvider value={value}>
      <Content target={route.params.target} />
    </StorePageProvider>
  );
}

function StoreNavigator({
  target,
  owner,
  setPendingSearch
}: {
  target: StoreDestination;
  owner: string;
  setPendingSearch: (term: string | undefined) => void;
}) {
  const runtime = useStoreRouteRuntime();
  const focused = useIsFocused();
  const { styles, theme } = useReaderThemeStyles(createPersonalStyles);
  const insets = useContext(SafeAreaInsetsContext);
  const connection = useStoreConnection(owner, focused, setPendingSearch);
  const { lifetime, phase } = connection;
  const active = runtime.active && focused;
  const status = useQuery({
    queryKey: ['forum', 'linuxdo', 'ldc-store', 'system-status'],
    enabled: active,
    queryFn: ({ signal }) =>
      createStoreGateway({
        fetcher: runtime.fetcher,
        lifetime: signal,
        canRead: () => !signal.aborted,
        canWrite: () => false,
        onExpired: () => {}
      }).systemStatus(),
    staleTime: 30000,
    refetchOnMount: true,
    retry: false
  });
  const error = status.error
    ? status.error instanceof StoreError
      ? status.error.message
      : '暂时无法读取士多状态'
    : undefined;
  return (
    <StoreOwnerProvider
      value={{
        ...connection,
        clearSavedSearch: target.kind === 'catalog' && target.query ? () => setPendingSearch(undefined) : undefined,
        status: status.data,
        error,
        reload: () => {
          if (active && !lifetime.aborted) void status.refetch({ cancelRefetch: false });
        }
      }}
    >
      <View style={[fillSpace, { paddingBottom: insets?.bottom ?? 0 }]}>
        <Stack.Navigator
          screenOptions={({ navigation, route }) => ({
            animation: 'slide_from_right',
            headerShadowVisible: false,
            headerBackVisible: false,
            headerTitleAllowFontScaling: true,
            headerTitleStyle: styles.headerTitle,
            contentStyle: { backgroundColor: theme.background },
            headerStyle: { backgroundColor: theme.surface },
            title: titles[route.params.target.kind],
            headerLeft: () => (
              <IconButton
                iconOnly
                icon={ChevronLeft}
                iconSize={24}
                label="返回"
                onPress={() => goBackFromFocusedRoute(navigation)}
              />
            ),
            headerRight: () =>
              route.params.target.kind === 'catalog' ? (
                <View style={styles.heading}>
                  <IconButton
                    iconOnly
                    icon={ReceiptText}
                    label="我的订单"
                    onPress={() => {
                      if (navigation.isFocused()) navigation.push('StorePage', { target: { kind: 'orders' } });
                    }}
                  />
                  <IconButton
                    iconOnly
                    icon={UserRound}
                    label="我的士多"
                    onPress={() => {
                      if (navigation.isFocused()) navigation.push('StorePage', { target: { kind: 'personal' } });
                    }}
                  />
                </View>
              ) : null
          })}
        >
          <Stack.Screen name="StorePage" component={StorePage} initialParams={{ target }} />
        </Stack.Navigator>
      </View>
      {active && phase === 'prompt' ? (
        <ConnectSheet confirmed={connection.confirmed} skip={connection.skip} confirm={connection.confirm} />
      ) : null}
    </StoreOwnerProvider>
  );
}

export function StoreRoute({ route, navigation }: NativeStackScreenProps<RootStackParamList, 'LinuxDoStore'>) {
  const { session, sessionEpoch, enabled } = useStoreRouteRuntime();
  if (!enabled) return <ContentSourceDisabledState source="linuxdo" navigation={navigation} />;
  const owner = JSON.stringify([route.key, sessionEpoch, session.currentUser?.id]);
  // Logging into the forum changes the owner and rebuilds the private stack.
  // Only an explicitly submitted guest search can continue through that change.
  return (
    <StoreNavigator
      key={owner}
      owner={owner}
      target={route.params}
      setPendingSearch={(query) => {
        if (navigation.isFocused() && route.params.kind === 'catalog') navigation.setParams({ kind: 'catalog', query });
      }}
    />
  );
}
