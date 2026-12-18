import { useIsFocused } from '@react-navigation/native';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft } from 'lucide-react-native';
import { useCallback, useContext, useLayoutEffect, useState } from 'react';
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
  type CatalogSearches,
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

function useStoreGate(target: StoreDestination, page: string) {
  const { user, status } = useStore();
  const { error, reload, phase, confirmed, checkAccount } = useStoreOwner();
  const { session: forum } = useStoreRouteRuntime();
  if (user && !confirmed) {
    if (forum.loggingOut || forum.isVerifying) return <LoadingState text={forum.summaryLabel} />;
    return (
      <RecoverableEmptyState
        message="继续使用士多前，需要先确认当前 L 站账号。"
        actionLabel={storeAccountActionLabel(forum)}
        onAction={() => checkAccount(page)}
      />
    );
  }
  if (!status) {
    if (error) return <RecoverableEmptyState message={error} actionLabel="重新加载" onAction={reload} />;
    return <LoadingState text="正在打开士多" />;
  }
  if (phase === 'restoring' || phase === 'awaiting-account') return <LoadingState text="正在核对士多账号" />;
  if (phase === 'disconnecting') return <LoadingState text="正在断开士多连接" />;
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
  return null;
}

function Content({ target, page }: { target: StoreDestination; page: string }) {
  const { user, connect } = useStore();
  const { phase, catalogs } = useStoreOwner();
  const gate = useStoreGate(target, page);
  if (target.kind === 'catalog') {
    return (
      <CatalogScreen
        categoryName={target.categoryName}
        gate={gate}
        search={catalogs.term(page) ?? target.query?.trim() ?? null}
        onSearchChange={(term) => catalogs.change(page, term)}
      />
    );
  }
  if (gate) return gate;
  const resolving = phase === 'connecting' || phase === 'resuming';
  switch (target.kind) {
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
  const {
    catalogs: { change },
    phase,
    confirmed,
    skip,
    checkAccount,
    confirm
  } = useStoreOwner();
  const { target } = route.params;
  // The entry page exists before the nested navigator persists its first
  // action. Its lifetime is the outer store visit even if the stack remounts.
  const page = navigation.getState().routes[0]?.key === route.key ? 'entry' : route.key;
  useLayoutEffect(() => {
    if (target.kind !== 'catalog') return;
    if (target.query !== undefined) {
      change(page, target.query.trim() || null);
      navigation.replaceParams({ target: { kind: 'catalog', categoryName: target.categoryName } });
    }
    return navigation.addListener('beforeRemove', () => change(page, null));
  }, [page, target, navigation, change]);
  return (
    <StorePageProvider value={value}>
      <Content target={target} page={page} />
      {value.active && phase === 'prompt' ? (
        <ConnectSheet confirmed={confirmed} skip={skip} confirm={confirmed ? confirm : () => checkAccount(page)} />
      ) : null}
    </StorePageProvider>
  );
}

function StoreNavigator({
  target,
  owner,
  catalogs,
  onLogin
}: {
  target: StoreDestination;
  owner: string;
  catalogs: CatalogSearches;
  onLogin: (page: string) => void;
}) {
  const runtime = useStoreRouteRuntime();
  const focused = useIsFocused();
  const { styles, theme } = useReaderThemeStyles(createPersonalStyles);
  const insets = useContext(SafeAreaInsetsContext);
  const connection = useStoreConnection(owner, focused, onLogin);
  const { lifetime } = connection;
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
        catalogs,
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
            headerShown: route.params.target.kind !== 'catalog',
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
            )
          })}
        >
          <Stack.Screen name="StorePage" component={StorePage} initialParams={{ target }} />
        </Stack.Navigator>
      </View>
    </StoreOwnerProvider>
  );
}

type SearchOrigin = 'guest' | 'unknown' | `account:${string}`;

interface CatalogVisit {
  owner: string;
  terms: Record<string, { value: string; origin: SearchOrigin }>;
  awaitingLogin?: string;
}

function useCatalogVisits(owner: string, confirmed: boolean, origin: SearchOrigin) {
  const [visit, setVisit] = useState<CatalogVisit>({ owner, terms: {} });
  const { terms, awaitingLogin } = visit;
  // Login can claim a guest search once. An account check can resume a
  // search across session epochs only for the account that submitted it.
  if (visit.owner !== owner || (awaitingLogin && confirmed)) {
    const pending = awaitingLogin && terms[awaitingLogin];
    if (awaitingLogin && pending && (pending.origin === 'guest' || pending.origin === origin)) {
      setVisit({
        owner,
        terms: {
          ...(visit.owner === owner ? terms : {}),
          [awaitingLogin]: confirmed ? { ...pending, origin } : pending
        },
        awaitingLogin: confirmed ? undefined : awaitingLogin
      });
    } else {
      setVisit({ owner, terms: {} });
    }
  }
  const change = useCallback(
    (page: string, term: string | null) => {
      setVisit((previous) => {
        if (previous.owner !== owner) return previous;
        const terms = { ...previous.terms };
        if (term === null) delete terms[page];
        else terms[page] = { value: term, origin };
        return { owner, terms, awaitingLogin: previous.awaitingLogin === page ? undefined : previous.awaitingLogin };
      });
    },
    [origin, owner]
  );
  function onLogin(page: string) {
    setVisit((previous) => {
      if (previous.owner !== owner) return previous;
      const search = previous.terms[page];
      return { ...previous, awaitingLogin: search?.value && search.origin !== 'unknown' ? page : undefined };
    });
  }
  return { catalogs: { term: (page: string) => terms[page]?.value, change }, onLogin };
}

export function StoreRoute({ route, navigation }: NativeStackScreenProps<RootStackParamList, 'LinuxDoStore'>) {
  const { enabled, identity, confirmed, session } = useStoreRouteRuntime();
  const owner = JSON.stringify([route.key, identity]);
  const origin: SearchOrigin = session.currentUser
    ? `account:${session.currentUser.id}`
    : session.identityTrust === 'none'
      ? 'guest'
      : 'unknown';
  const visits = useCatalogVisits(owner, confirmed, origin);
  const target = route.params;
  useLayoutEffect(() => {
    if (enabled && target.kind === 'catalog' && target.query !== undefined)
      navigation.replaceParams({ kind: 'catalog', categoryName: target.categoryName });
  }, [navigation, target, enabled]);
  if (!enabled) return <ContentSourceDisabledState source="linuxdo" navigation={navigation} />;
  return <StoreNavigator key={owner} owner={owner} target={target} {...visits} />;
}
