import { describe, expect, it, jest } from '@jest/globals';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as SecureStore from 'expo-secure-store';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { createRoot } from 'test-renderer';
import { createAccountSessionSnapshot, createAccountSessionViewModel } from '@/domain/session/siteSessionState';
import { StoreError, type StoreDestination } from '@/domain/store/store';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { StoreWebViewModal } from '@/features/account/components/StoreWebViewModal';
import { useStoreAccess } from '@/features/account/useStoreAccess';
import { StoreRoute } from '@/features/store/StoreRoute';
import { StoreRouteRuntimeProvider, type StoreRouteRuntimeValue } from '@/features/store/StoreRouteRuntime';
import { useStoreConnection } from '@/features/store/useStoreConnection';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import type { StoreAccess, StoreSession } from '@/platform/network/storeAccess';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';
import { act, fireEvent, pressTexts, render, waitFor } from '../render';

jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(async () => null) }));
jest.mock('expo', () => {
  const expo = jest.requireActual<typeof import('expo')>('expo');
  return {
    ...expo,
    requireNativeModule: (name: string) =>
      name === 'StoreOrderJournal' ? { read: async () => null } : expo.requireNativeModule(name)
  };
});
jest.mock('react-native-webview', () => require('../webViewMock').createWebViewMock());
const mockPhoto = jest.fn();
jest.mock('expo-image', () => {
  const { createElement } = require('react') as typeof import('react');
  const { View } = require('react-native') as typeof import('react-native');
  return {
    Image: (props: Record<string, unknown>) => {
      mockPhoto(props.recyclingKey);
      return createElement(View, { ...props, testID: 'store-photo' });
    }
  };
});

const Stack = createNativeStackNavigator<RootStackParamList>();
const page = { page: 1, total: 1, totalPages: 1 };
const product = {
  id: 8721,
  name: '陶瓷杯',
  product_type: 'normal',
  description: '釉色 **青色**',
  seller_username: 'studio',
  seller_user_id: 12,
  seller_site: 'linux.do',
  price: 30,
  discount: 1,
  availableStock: 3,
  canPurchase: true,
  isFavorited: false,
  is_test_mode: false,
  purchase_trust_level: 0,
  purchase_limit: { mode: 'none' }
};
function shop(url: string) {
  switch (new URL(url).pathname.replace('/api/shop', '')) {
    case '/system-status':
      return {
        mode: 'normal',
        features: {
          publicBrowse: true,
          productListRead: true,
          orderRead: true,
          orderCreate: true,
          orderPayment: true,
          orderCancel: true
        }
      };
    case '/categories':
      return { categories: [] };
    case '/products':
      return { products: [product], pagination: page };
    case '/products/8721':
      return { product };
    case '/products/8721/comments':
      return {
        commentEnabled: true,
        summary: { averageRating: 4.5, ratedCount: 1 },
        comments: [{ id: 5, content: '手感很好', ratingValue: 4.5 }],
        pagination: page
      };
    default:
      throw new Error('unexpected store request');
  }
}
function reply(data: unknown, status = 200) {
  return {
    status,
    ok: status === 200,
    json: async () => (status === 200 ? { success: true, data } : { success: false, error: { code: 'AUTH_REQUIRED' } })
  } as Response;
}

const productWithCatalogLink: Fetcher = async (url) =>
  url.endsWith('/products/8721')
    ? reply({ product: { ...product, description: '[更多杯子](https://ldcstore.com/search?q=mug)' } })
    : reply(shop(url));

function fixture(target: StoreDestination, loggedIn = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const navigation = createNavigationContainerRef<RootStackParamList>();
  const fetcher = jest.fn<Fetcher>(async (url) => reply(shop(url)));
  const connected = jest.fn<Fetcher>(async (url) => reply(shop(url)));
  const session: StoreSession = {
    uid: '34',
    username: 'alice',
    trustLevel: 2,
    isAttached: () => true,
    isCurrent: () => true,
    fetcher: connected
  };
  const access = {
    restore: jest.fn<StoreAccess['restore']>().mockResolvedValue(null),
    connect: jest.fn<StoreAccess['connect']>().mockResolvedValue(session),
    disconnect: jest.fn<StoreAccess['disconnect']>().mockResolvedValue(undefined),
    pay: jest.fn<StoreAccess['pay']>()
  };
  const forum = createAccountSessionSnapshot('linuxdo');
  const runtime: StoreRouteRuntimeValue = {
    active: true,
    enabled: true,
    access,
    login: jest.fn(),
    sessionEpoch: 3,
    session: createAccountSessionViewModel(
      loggedIn
        ? {
            ...forum,
            status: 'logged-in',
            identityTrust: 'confirmed',
            currentUser: testForumUser('linuxdo', 'alice', 'alice')
          }
        : { ...forum, identityTrust: 'none' }
    ),
    fetcher,
    notify: jest.fn()
  };
  const tree = (change?: Partial<StoreRouteRuntimeValue>) => (
    <QueryClientProvider client={client}>
      <StoreRouteRuntimeProvider value={{ ...runtime, ...change }}>
        <NavigationContainer ref={navigation}>
          <Stack.Navigator screenOptions={{ headerShown: false }}>
            <Stack.Screen name="LinuxDoStore" component={StoreRoute} initialParams={target} />
            <Stack.Screen name="Topic">{() => null}</Stack.Screen>
          </Stack.Navigator>
        </NavigationContainer>
        <AppDialogHost />
      </StoreRouteRuntimeProvider>
    </QueryClientProvider>
  );
  const searches = () =>
    connected.mock.calls
      .map(([url]) => new URL(url))
      .filter(({ pathname }) => pathname.endsWith('/products'))
      .map(({ searchParams }) => searchParams.get('search') ?? '');
  return { client, navigation, fetcher, connected, access, runtime, tree, session, searches };
}

async function openLinkedCatalog(query?: string) {
  const context = fixture({ kind: 'catalog', query });
  const { tree, access, session, connected } = context;
  access.restore.mockResolvedValue(session);
  connected.mockImplementation(productWithCatalogLink);
  const view = await render(tree());
  await fireEvent.press(await view.findByText('陶瓷杯'));
  await fireEvent.press(await view.findByText('更多杯子'));
  await view.findByText('陶瓷杯');
  return { ...context, view };
}

async function startGuestLoginFromSearch() {
  const context = fixture({ kind: 'catalog' }, false);
  const { tree, runtime, navigation } = context;
  const view = await render(tree());
  await pressTexts(view, '先逛逛');
  await fireEvent.press(await view.findByLabelText('展开商品搜索'));
  await fireEvent.changeText(view.getByLabelText('搜索商品'), '蓝色杯子');
  await fireEvent.press(view.getByLabelText('提交商品搜索'));
  await pressTexts(view, '连接士多', '登录 L 站');
  expect(runtime.login).toHaveBeenCalledTimes(1);
  expect(navigation.getRootState()?.routes[0].params).not.toHaveProperty('query');
  return { ...context, view };
}

async function openCashier(pause?: 'credit' | 'proxy') {
  const { runtime, navigation, tree, fetcher } = fixture({ kind: 'orders' });
  const user = testForumUser('linuxdo', '34', 'alice');
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  jest
    .mocked(SecureStore.getItemAsync)
    .mockResolvedValueOnce(
      [encode({ alg: 'HS256' }), encode({ id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 }), 'fixture'].join(
        '.'
      )
    );
  const order = {
    orderNo: 'O1',
    productType: 'normal',
    productName: '陶瓷杯',
    status: 'pending',
    amount: 30,
    paymentUrl: 'https://credit.linux.do/checkout'
  };
  const read = jest.fn(async () => reply({ order }));
  fetcher.mockImplementation(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/auth/verify')) return reply({ authenticated: true, user: { id: user.id } });
    if (path.endsWith('/orders')) return reply({ orders: [order], pagination: page });
    if (path.endsWith('/orders/O1')) return read();
    if (path.endsWith('/payment-url')) return reply({ paymentUrl: order.paymentUrl });
    return reply(shop(url));
  });
  let open = false;
  const wait = Promise.withResolvers<void>();
  const identity = { userId: user.id, username: user.username };
  const credit = jest.fn(async () => {
    if (pause === 'credit') await wait.promise;
    return { ...identity, availableBalance: '40', pendingBalance: '0' };
  });
  const proxy = jest.fn(async () => {
    if (pause === 'proxy') await wait.promise;
  });
  const finish = jest.fn(async () => {
    open = false;
    return { status: 'same' as const, session: runtime.session };
  });
  function Harness({ active = true, epoch = runtime.sessionEpoch }: { active?: boolean; epoch?: number }) {
    const { styles } = useReaderThemeStyles(createAccountHostStyles);
    const currentUser = epoch === runtime.sessionEpoch ? user : testForumUser('linuxdo', '35', 'bob');
    const owner = { source: 'linuxdo' as const, identityKey: 'linuxdo:' + currentUser.id, sessionEpoch: epoch };
    const { access, panel } = useStoreAccess({
      appActive: active,
      fetcher,
      gateway: { getLinuxDoForumIdentity: async () => identity, getLinuxDoCreditAccount: credit },
      currentUser: () => currentUser,
      runtime: () => ({ ...owner, authenticated: true, identityTrust: 'confirmed', authSurfaceOpen: open }),
      beginSurface: () => {
        open = true;
        return { ...owner, surface: 'linuxdo-store', generation: 1 };
      },
      finishSurface: finish,
      getUserAgent: () => 'fixture',
      prepareCookieBarrier: async () => {},
      ensureProxyReady: proxy,
      proxyBlocked: () => false
    });
    return (
      <>
        {tree({ active, access, sessionEpoch: epoch, session: { ...runtime.session, currentUser } })}
        {panel && <StoreWebViewModal panel={panel} key={panel.generation} styles={styles} />}
      </>
    );
  }
  const view = await render(<Harness />);
  await fireEvent.press(await view.findByText('陶瓷杯'));
  await fireEvent.press(await view.findByText('继续支付'));
  await waitFor(() => expect(pause === 'credit' ? credit : proxy).toHaveBeenCalledTimes(1));
  return {
    view,
    read,
    finish,
    navigation,
    credit,
    release: () => act(async () => wait.resolve()),
    change: (active: boolean, epoch?: number) => view.rerender(<Harness active={active} epoch={epoch} />)
  };
}

describe('LD 士多原生路由', () => {
  it('短暂切到后台保留原收银台，回到前台关窗后仅核对原订单', async () => {
    const { view, change, read, finish, credit } = await openCashier();
    const page = await view.findByTestId('store-payment-webview');
    const before = read.mock.calls.length;
    await change(false);
    expect(view.queryByText('陶瓷杯')).toBeNull();
    expect(view.getByTestId('store-payment-webview')).toBe(page);
    expect(finish).not.toHaveBeenCalled();
    await change(true);
    expect(view.getByTestId('store-payment-webview')).toBe(page);
    expect(read).toHaveBeenCalledTimes(before);
    await fireEvent.press(view.getByLabelText('返回查单'));
    await view.findByText(/请先核对支付状态/);
    expect(read).toHaveBeenCalledTimes(before + 1);
    expect(credit).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it('后台收到收银台回跳后等到前台才查原单，不按成功参数推定付款', async () => {
    const { view, change, read, credit } = await openCashier();
    const page = await view.findByTestId('store-payment-webview');
    const before = read.mock.calls.length;
    await change(false);
    await fireEvent(page, 'loadStart', { nativeEvent: { url: 'https://ldcstore.com/pay/signal?result=success' } });
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(read).toHaveBeenCalledTimes(before);
    await change(true);
    await view.findByText(/请先核对支付状态/);
    expect(read).toHaveBeenCalledTimes(before + 1);
    expect(credit).toHaveBeenCalledTimes(1);
  });

  it('关窗后已发出的查单随退后台作废，迟到结果不能覆盖前台新核对', async () => {
    const { view, change, read } = await openCashier();
    const old = Promise.withResolvers<Response>();
    const before = read.mock.calls.length;
    read.mockReturnValueOnce(old.promise);
    await fireEvent.press(await view.findByLabelText('返回查单'));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(before + 1));
    await change(false);
    await change(true);
    await view.findByText(/请先核对支付状态/);
    await act(async () => old.resolve(reply({ order: { orderNo: 'O1', productName: '旧订单', status: 'cancelled' } })));
    expect(read).toHaveBeenCalledTimes(before + 2);
    expect(view.getByText(/请先核对支付状态/)).toBeTruthy();
    expect(view.queryByText('旧订单')).toBeNull();
  });

  it('收银台关闭后退后台仍撤销取消确认，订单发货后也不自动恢复展开内容', async () => {
    const { view, change, read } = await openCashier();
    await fireEvent.press(await view.findByLabelText('返回查单'));
    await fireEvent.press(await view.findByText('取消订单'));
    expect(view.getByTestId('app-dialog')).toBeTruthy();
    await change(false);
    expect(view.queryByTestId('app-dialog')).toBeNull();
    const delivered = {
      orderNo: 'O1',
      productName: '陶瓷杯',
      status: 'delivered',
      amount: 30,
      deliveryContent: '收货样例'
    };
    read.mockImplementation(async () => reply({ order: delivered }));
    await change(true);
    await fireEvent.press(await view.findByText('查看内容'));
    expect(view.getByText('收货样例')).toBeTruthy();
    await change(false);
    expect(view.queryByText('收货样例')).toBeNull();
    expect(view.queryByText('30 LDC')).toBeNull();
    await change(true);
    await view.findByText('查看内容');
    expect(view.queryByText('收货样例')).toBeNull();
    expect(view.queryByTestId('app-dialog')).toBeNull();
  });

  it.each([
    ['credit', '后台'],
    ['credit', '前台'],
    ['proxy', '后台'],
    ['proxy', '前台']
  ] as const)('退后台取消收银台准备，%s 核对在%s完成也不恢复支付', async (pause, settle) => {
    const { view, change, release, credit, read } = await openCashier(pause);
    const before = read.mock.calls.length;
    await change(false);
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    if (settle === '前台') await change(true);
    await release();
    if (settle === '后台') {
      expect(view.queryByTestId('store-payment-webview')).toBeNull();
      expect(read).toHaveBeenCalledTimes(before);
      await change(true);
    }
    await view.findByText('继续支付');
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(credit).toHaveBeenCalledTimes(1);
  });

  it.each(['离开订单', '切换账号'])('已挂载的收银台在%s时关闭，旧回调不能读取原订单', async (reason) => {
    const { view, change, navigation, read, finish } = await openCashier();
    await view.findByTestId('store-payment-webview');
    const before = read.mock.calls.length;
    if (reason === '离开订单') await act(async () => navigation.goBack());
    else await change(true, 4);
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(before);
  });

  it('两个入口共用的士多状态请求不随第一个入口离开而取消', async () => {
    const { navigation, tree, access, session, fetcher } = fixture({ kind: 'catalog' });
    const status = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(status.promise);
    access.restore.mockResolvedValue(session);
    const view = await render(tree());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const first = {
      key: navigation.getRootState()!.routes[0].key,
      name: 'LinuxDoStore',
      params: { kind: 'catalog' }
    } as const;
    const second = { ...first, key: 'second' };
    await act(async () => navigation.resetRoot({ index: 1, routes: [first, second] }));
    await waitFor(() => expect(access.restore).toHaveBeenCalledTimes(2));
    await act(async () => navigation.resetRoot({ index: 0, routes: [second] }));
    expect(access.restore.mock.calls[0][0].aborted).toBe(true);
    await act(async () => status.resolve(reply(shop(fetcher.mock.calls[0][0]))));
    await view.findByText('陶瓷杯');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('已打开的订单在同一账号失去确认时隐藏，核对后回到原订单', async () => {
    const { tree, access, connected, runtime, session } = fixture({ kind: 'orders' });
    access.restore.mockResolvedValue(session);
    const order = { orderNo: 'O1', productType: 'normal', productName: '陶瓷杯', status: 'pending', amount: 30 };
    connected.mockImplementation(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/orders')) return reply({ orders: [order], pagination: page });
      if (path.endsWith('/orders/O1')) return reply({ order });
      return reply(shop(url));
    });
    const view = await render(tree());
    await fireEvent.press(await view.findByText('陶瓷杯'));
    await view.findByLabelText('刷新订单');
    await view.rerender(tree({ session: { ...runtime.session, identityTrust: 'unknown', canWrite: false } }));
    expect(view.queryByText('陶瓷杯')).toBeNull();
    await pressTexts(view, '核对 L 站账号');
    expect(runtime.login).toHaveBeenCalledTimes(1);
    await view.rerender(tree());
    await view.findByLabelText('刷新订单');
    expect(view.getByText('陶瓷杯')).toBeTruthy();
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('恢复被取消只让当前页回到访客状态，下次进入仍会恢复并提示真实错误', async () => {
    const { tree, access, runtime, navigation } = fixture({ kind: 'personal' });
    access.restore.mockRejectedValueOnce(new RequestCanceledError()).mockRejectedValueOnce(new Error('offline'));
    const view = await render(tree());
    await view.findByText('连接士多');
    expect(view.queryByText('连接 LD 士多')).toBeNull();
    expect(runtime.notify).not.toHaveBeenCalled();
    await act(async () =>
      navigation.resetRoot({
        index: 0,
        routes: [{ key: 'again', name: 'LinuxDoStore', params: { kind: 'personal' } }]
      })
    );
    await view.findByText('连接 LD 士多');
    expect(access.restore).toHaveBeenCalledTimes(2);
    expect(runtime.notify).toHaveBeenCalledWith('请稍后重新连接 LD 士多');
  });

  it('账号需要验证时，恢复按钮使用与验证操作一致的文案', async () => {
    const { tree, access, runtime, session } = fixture({ kind: 'personal' });
    access.restore.mockResolvedValue(session);
    const view = await render(tree());
    await view.findByText('@alice');
    const verification = createAccountSessionViewModel({
      ...createAccountSessionSnapshot('linuxdo'),
      currentUser: runtime.session.currentUser,
      status: 'verification-required'
    });
    await view.rerender(tree({ session: verification }));
    await pressTexts(view, '验证 L 站账号');
    expect(runtime.login).toHaveBeenCalledTimes(1);
  });

  it.each([3, 4])('从搜索核对已知 L 站账号后，按原词恢复查询（会话 %s）', async (sessionEpoch) => {
    const { tree, access, connected, runtime, session } = fixture({ kind: 'catalog' });
    access.restore.mockResolvedValue(session);
    const view = await render(tree({ session: { ...runtime.session, identityTrust: 'unknown', canWrite: false } }));
    await pressTexts(view, '先逛逛');
    await fireEvent.press(await view.findByLabelText('展开商品搜索'));
    await fireEvent.changeText(view.getByLabelText('搜索商品'), '蓝色杯子');
    await fireEvent.press(view.getByLabelText('提交商品搜索'));
    await pressTexts(view, '连接士多', '核对 L 站账号');
    expect(runtime.login).toHaveBeenCalledTimes(1);
    expect(access.restore).not.toHaveBeenCalled();
    await view.rerender(tree({ sessionEpoch }));
    await waitFor(() =>
      expect(connected.mock.calls.some(([url]) => new URL(url).searchParams.get('search') === '蓝色杯子')).toBe(true)
    );
    expect(view.getByLabelText('搜索商品').props.value).toBe('蓝色杯子');
    expect(access.restore).toHaveBeenCalledTimes(1);
    expect(access.connect).not.toHaveBeenCalled();
  });

  it('严格模式重挂载后，当前会话仍能恢复并在离开时取消', async () => {
    const { client, access, session, runtime } = fixture({ kind: 'catalog' });
    access.restore.mockResolvedValue(session);
    let connection!: ReturnType<typeof useStoreConnection>;
    function Probe() {
      connection = useStoreConnection('account', true, () => {});
      return null;
    }
    const root = createRoot({ isStrictMode: true });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <StoreRouteRuntimeProvider value={runtime}>
              <Probe />
            </StoreRouteRuntimeProvider>
          </QueryClientProvider>
        )
      );
      expect(connection.lifetime.aborted).toBe(false);
      expect(connection.session).toBe(session);
    } finally {
      await act(async () => root.unmount());
    }
    expect(connection.lifetime.aborted).toBe(true);
  });

  it.each(['页面被覆盖后到期', '处理到期时离开'])(
    '主题覆盖士多期间不提示过期，返回后只处理一次（%s）',
    async (timing) => {
      jest.useFakeTimers();
      const { tree, navigation, access, session, runtime } = fixture({ kind: 'personal' });
      access.connect.mockResolvedValue({ ...session, validUntil: Date.now() + 60000 });
      const deletion = Promise.withResolvers<void>();
      access.disconnect.mockReturnValueOnce(deletion.promise);
      const view = await render(tree());
      try {
        await fireEvent.press(await view.findByRole('checkbox', { name: '我已阅读并同意' }));
        await pressTexts(view, '使用 L 站账号连接');
        await view.findByText('@alice');
        const signal = access.connect.mock.calls[0][0];
        const expiring = timing === '处理到期时离开';
        if (expiring) await act(async () => jest.advanceTimersByTimeAsync(61000));
        await act(async () => navigation.navigate('Topic', { topic: createTestTopic('linuxdo', '456', {}) }));
        expect(navigation.getCurrentRoute()?.name).toBe('Topic');
        if (!expiring) await act(async () => jest.advanceTimersByTimeAsync(61000));
        expect(signal.aborted).toBe(false);
        expect(access.disconnect).toHaveBeenCalledTimes(expiring ? 1 : 0);
        await act(async () => deletion.resolve());
        expect(runtime.notify).not.toHaveBeenCalled();
        await act(async () => navigation.goBack());
        await view.findByText('连接 LD 士多');
        expect(access.disconnect).toHaveBeenCalledTimes(1);
        if (!expiring) expect(runtime.notify).toHaveBeenCalledWith('士多授权已过期，请重新连接');
      } finally {
        deletion.resolve();
        await view.unmount();
        jest.useRealTimers();
      }
    }
  );

  it('主动断开期间到达的多个过期回调不会再删凭据或覆盖游客选择', async () => {
    const { client, access, session, runtime } = fixture({ kind: 'personal' });
    access.restore.mockResolvedValue(session);
    const deletion = Promise.withResolvers<void>();
    access.disconnect.mockReturnValue(deletion.promise);
    let connection!: ReturnType<typeof useStoreConnection>;
    function Probe() {
      connection = useStoreConnection('account', true, () => {});
      return null;
    }
    await render(
      <QueryClientProvider client={client}>
        <StoreRouteRuntimeProvider value={runtime}>
          <Probe />
        </StoreRouteRuntimeProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(connection.session).toBe(session));
    const { expire, disconnect } = connection;
    await act(async () => {
      void disconnect();
      expire();
      expire();
      deletion.resolve();
    });
    expect(access.disconnect).toHaveBeenCalledTimes(1);
    expect(connection.phase).toBe('guest');
    expect(runtime.notify).toHaveBeenCalledTimes(1);
    expect(runtime.notify).toHaveBeenCalledWith('已断开士多连接');
  });

  it('连接弹层只留内侧安全区，条款与按钮提供 48 dp 触控区', async () => {
    const { tree } = fixture({ kind: 'personal' });
    const view = await render(
      <SafeAreaInsetsContext.Provider value={{ top: 24, bottom: 32, left: 0, right: 0 }}>
        {tree()}
      </SafeAreaInsetsContext.Provider>
    );
    const sheet = await view.findByTestId('modal-sheet');
    expect(sheet).toHaveStyle({ paddingBottom: 32 });
    expect(sheet).not.toHaveStyle({ marginBottom: 32 });
    expect(view.getByRole('link', { name: '《士多服务条款》' })).toHaveStyle({ minHeight: 48 });
    for (const label of ['使用 L 站账号连接', '先逛逛'])
      expect(view.getByLabelText(label)).toHaveStyle({ minHeight: 48 });
  });

  it.each([false, true])('离开士多后只向原会话报告断开失败（切换会话 %s）', async (changed) => {
    const { tree, access, session, runtime, navigation } = fixture({ kind: 'personal' });
    const deletion = Promise.withResolvers<void>();
    access.restore.mockResolvedValueOnce(session).mockImplementationOnce(async () => {
      // Credential reads wait for the preceding deletion under the same key.
      await deletion.promise.catch(() => undefined);
      return session;
    });
    access.disconnect.mockReturnValueOnce(deletion.promise);
    const view = await render(tree());
    await view.findByText('@alice');
    await pressTexts(view, '断开连接', '断开');
    await view.findByText('正在断开士多连接');
    if (changed) await view.rerender(tree({ sessionEpoch: runtime.sessionEpoch + 1 }));
    else
      await act(async () =>
        navigation.resetRoot({
          index: 0,
          routes: [{ key: 'reopened', name: 'LinuxDoStore', params: { kind: 'personal' } }]
        })
      );
    expect(access.restore.mock.calls[0]![0].aborted).toBe(true);
    const error = new StoreError('无法移除本机 LD 士多授权，请重试');
    await act(async () => deletion.reject(error));
    await view.findByText('@alice');
    if (changed) expect(runtime.notify).not.toHaveBeenCalled();
    else expect(runtime.notify).toHaveBeenCalledWith(error.message);
  });

  it('断开失败后仍可重试移除同一份授权', async () => {
    const { tree, access, session } = fixture({ kind: 'personal' });
    access.restore.mockResolvedValue(session);
    const deletion = Promise.withResolvers<void>();
    access.disconnect.mockReturnValueOnce(deletion.promise);
    const view = await render(tree());
    await view.findByText('@alice');
    await pressTexts(view, '断开连接', '断开');
    expect(access.disconnect).toHaveBeenCalledTimes(1);
    expect(view.queryByText('尚未连接士多')).toBeNull();
    await act(async () => deletion.reject(new Error('storage')));
    expect(view.getByText('@alice')).toBeTruthy();
    await pressTexts(view, '断开连接', '断开');
    expect(access.disconnect).toHaveBeenCalledTimes(2);
    expect(await view.findByText('尚未连接士多')).toBeTruthy();
  });

  it('在付款账号核对期间退回订单列表会取消收银台，保留商城连接', async () => {
    const { tree, access, connected, session, navigation } = fixture({ kind: 'orders' });
    const paymentUrl = 'https://credit.linux.do/checkout';
    const order = {
      orderNo: 'O1',
      productType: 'normal',
      productName: '陶瓷杯',
      status: 'pending',
      amount: 30,
      paymentUrl
    };
    connected.mockImplementation(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/orders')) return reply({ orders: [order], pagination: page });
      if (path.endsWith('/orders/O1')) return reply({ order });
      if (path.endsWith('/payment-url')) return reply({ paymentUrl });
      return reply(shop(url));
    });
    const checked = Promise.withResolvers<void>();
    const present = jest.fn();
    access.restore.mockResolvedValue(session);
    access.pay.mockImplementation(async (_, signal) => {
      await checked.promise;
      if (!signal.aborted) present();
    });
    const view = await render(tree());
    await fireEvent.press(await view.findByText('陶瓷杯'));
    await fireEvent.press(await view.findByText('继续支付'));
    await waitFor(() => expect(access.pay).toHaveBeenCalledTimes(1));
    await act(async () => navigation.goBack());
    await act(async () => checked.resolve());
    expect(access.restore.mock.calls[0]![0].aborted).toBe(false);
    expect(present).not.toHaveBeenCalled();
  });

  it('商品翻页不重绘已有图片，下拉刷新才重试失败的封面', async () => {
    const { tree, access, session, connected } = fixture({ kind: 'catalog' });
    access.restore.mockResolvedValue(session);
    connected.mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (!pathname.endsWith('/products')) return reply(shop(url));
      const next = searchParams.get('page') === '2';
      return reply({
        products: next
          ? [{ ...product, id: 8723, name: '第二页商品' }]
          : [
              { ...product, imageUrl: 'https://example.com/mug.png' },
              { ...product, id: 8722, name: '茶杯', imageUrl: 'https://example.com/tea.png' }
            ],
        pagination: { page: next ? 2 : 1, total: 3, totalPages: 2 }
      });
    });
    const view = await render(tree());
    await view.findByText('加载更多商品');
    await fireEvent(view.getAllByTestId('store-photo')[0], 'error', { error: 'unavailable' });
    expect(view.getAllByTestId('store-photo')).toHaveLength(1);
    mockPhoto.mockClear();
    await pressTexts(view, '加载更多商品');
    await view.findByText('第二页商品');
    expect(mockPhoto).not.toHaveBeenCalled();
    expect(view.getAllByTestId('store-photo')).toHaveLength(1);
    await fireEvent(view.getByTestId('store-products'), 'refresh');
    await waitFor(() => expect(view.getAllByTestId('store-photo')).toHaveLength(2));
  });

  it('商品封面加载失败后移除无效的大图入口，商品说明和兑换仍可用', async () => {
    const { tree, access, session, connected } = fixture({ kind: 'product', productId: '8721' });
    access.restore.mockResolvedValue(session);
    connected.mockImplementation(async (url) =>
      reply(
        url.endsWith('/products/8721')
          ? { product: { ...product, imageUrl: 'https://example.com/mug.png' } }
          : shop(url)
      )
    );
    const view = await render(tree());
    await view.findByLabelText('查看商品大图');
    await fireEvent(view.getByTestId('store-photo'), 'error', { error: 'unavailable' });
    expect(view.queryByLabelText('查看商品大图')).toBeNull();
    expect(view.getByText('商品说明')).toBeTruthy();
    expect(view.getByLabelText('立即兑换')).toBeEnabled();
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await fireEvent.press(await view.findByLabelText('查看商品大图'));
    expect(view.getByLabelText('关闭大图')).toBeTruthy();
    await view.rerender(tree({ active: false }));
    expect(view.queryByLabelText('关闭大图')).toBeNull();
  });

  it.each(['商品说明', '商家网站'])('%s的外链确认随页面失活关闭', async (source) => {
    const { tree, access, session, connected } = fixture({ kind: 'product', productId: '8721' });
    access.restore.mockResolvedValue(session);
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/external-link')) return reply({ paymentLink: 'https://seller.example/item' });
      if (url.endsWith('/products/8721'))
        return reply({
          product: { ...product, product_type: 'store', description: '[查看说明](https://seller.example/doc)' }
        });
      return reply(shop(url));
    });
    const view = await render(tree());
    await fireEvent.press(await view.findByText(source === '商品说明' ? '查看说明' : '前往商家网站'));
    const title = source === '商品说明' ? '打开外部链接？' : '前往商家网站？';
    await view.findByText(title);
    await view.rerender(tree({ active: false }));
    expect(view.queryByText(title)).toBeNull();
  });

  it('商品更新失败保留说明，重新核实价格库存前不允许兑换', async () => {
    const { tree, access, session, connected } = fixture({ kind: 'product', productId: '8721' });
    access.restore.mockResolvedValue(session);
    const view = await render(tree());
    await view.findByText('手感很好');
    expect(view.getByText('立即兑换')).toBeTruthy();
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/products/8721')) throw new TypeError('Network request failed');
      return reply(shop(url));
    });
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await view.findByText('重新加载');
    expect(view.getByText('陶瓷杯')).toBeTruthy();
    expect(view.queryByText('立即兑换')).toBeNull();
    connected.mockImplementation(async (url) => reply(shop(url)));
    await pressTexts(view, '重新加载');
    await view.findByText('立即兑换');
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it.each(['isVerifying', 'loggingOut'] as const)(
    '初次进入时等待论坛状态确定，不闪现连接提示（%s）',
    async (activity) => {
      const { tree, runtime, access, session } = fixture({ kind: 'catalog' });
      access.restore.mockResolvedValue(session);
      const view = await render(tree({ session: { ...runtime.session, canWrite: false, [activity]: true } }));
      expect(view.queryByText('连接 LD 士多')).toBeNull();
      expect(access.restore).not.toHaveBeenCalled();
      await view.rerender(tree());
      await view.findByText('陶瓷杯');
      expect(access.restore).toHaveBeenCalledTimes(1);
    }
  );

  it('恢复已有士多授权时只请求一份登录后的商品和分类', async () => {
    const { tree, access, session, fetcher, connected } = fixture({ kind: 'catalog' });
    const pending = Promise.withResolvers<StoreSession>();
    access.restore.mockReturnValueOnce(pending.promise);
    const view = await render(tree());
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    await view.findByText('正在核对士多账号');
    await act(async () => pending.resolve(session));
    await view.findByText('陶瓷杯');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(connected).toHaveBeenCalledTimes(2);
  });

  it.each(['切后台', '打开主题'])('%s时撤销首屏读取，快速返回后重新读取且不接收上次访问的回包', async (away) => {
    const { tree, access, session, connected, navigation } = fixture({ kind: 'catalog' });
    access.restore.mockResolvedValue(session);
    const first = Promise.withResolvers<Response>();
    const requests: RequestInit[] = [];
    connected.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith('/products')) {
        requests.push(init ?? {});
        if (requests.length === 1) return first.promise;
      }
      return reply(shop(url));
    });
    const view = await render(tree());
    await waitFor(() => expect(requests).toHaveLength(1));
    if (away === '切后台') {
      await view.rerender(tree({ active: false }));
      await view.rerender(tree());
    } else {
      await act(async () => navigation.navigate('Topic', { topic: createTestTopic('linuxdo', '456', {}) }));
      await act(async () => navigation.goBack());
    }
    await act(async () => first.resolve(reply({ products: [{ ...product, name: '旧商品' }], pagination: page })));
    expect(requests).toHaveLength(2);
    expect(requests[0].signal?.aborted).toBe(true);
    await view.findByText('陶瓷杯');
    expect(view.queryByText('旧商品')).toBeNull();
    expect(view.queryByText('当前页面或账号已变化，请重新确认')).toBeNull();
    expect(access.restore).toHaveBeenCalledTimes(1);
  });

  it('切后台后回到买家订单，上一轮读取迟到的 401 不会让新页面掉线', async () => {
    const { tree, access, session, connected } = fixture({ kind: 'orders' });
    access.restore.mockResolvedValue(session);
    const first = Promise.withResolvers<Response>();
    const order = { orderNo: 'O1', productType: 'normal', productName: '陶瓷杯', status: 'pending', amount: 30 };
    connected.mockReturnValueOnce(first.promise).mockResolvedValue(reply({ orders: [order], pagination: page }));
    const view = await render(tree());
    await waitFor(() => expect(connected).toHaveBeenCalledTimes(1));
    await view.rerender(tree({ active: false }));
    await view.rerender(tree());
    await view.findByText('陶瓷杯');
    await act(async () => first.resolve(reply(null, 401)));
    expect(connected).toHaveBeenCalledTimes(2);
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(access.disconnect).not.toHaveBeenCalled();
    expect(view.queryByText('未能读取待核对订单')).toBeNull();
    expect(view.getByText('陶瓷杯')).toBeTruthy();
  });

  it('商品列表暂时关闭时可以原地重试服务状态', async () => {
    const { tree, fetcher, access, session } = fixture({ kind: 'catalog' });
    access.restore.mockResolvedValue(session);
    fetcher.mockResolvedValueOnce(
      reply({ mode: 'maintenance', features: { publicBrowse: false, productListRead: false } })
    );
    const view = await render(tree());
    await view.findByText('重新加载');
    await pressTexts(view, '重新加载');
    await view.findByText('陶瓷杯');
  });

  it('商品说明内的搜索链接使用独立目录，不读写首页的关键词', async () => {
    const { view, navigation } = await openLinkedCatalog('杯子');
    expect(view.getByLabelText('搜索商品').props.value).toBe('mug');
    await fireEvent.press(view.getByLabelText('清空商品搜索'));
    await act(async () => navigation.goBack());
    await view.findByText('更多杯子');
    await act(async () => navigation.goBack());
    expect((await view.findByLabelText('搜索商品')).props.value).toBe('杯子');
  });

  it.each(['', '替代词'])('子目录修改链接搜索为「%s」，换号不发送原词或上一账号的搜索', async (next) => {
    const { tree, access, session, searches, runtime, navigation, view } = await openLinkedCatalog();
    if (next) {
      await fireEvent.changeText(view.getByLabelText('搜索商品'), next);
      await fireEvent.press(view.getByLabelText('提交商品搜索'));
    } else await fireEvent.press(view.getByLabelText('清空商品搜索'));
    await waitFor(() => expect(searches()).toEqual(['', 'mug', next]));
    access.restore.mockResolvedValue({ ...session, uid: '56', username: 'bob' });
    await view.rerender(
      tree({
        sessionEpoch: 4,
        session: { ...runtime.session, currentUser: testForumUser('linuxdo', 'bob', 'bob') }
      })
    );
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['', 'mug', next, '']);
    expect(navigation.getCurrentRoute()?.params).not.toHaveProperty('target.query');
  });

  it('入口清空链接搜索后，停用再启用并切换会话不再消费原词', async () => {
    const { tree, access, session, searches, navigation } = fixture({ kind: 'catalog', query: 'cup' });
    access.restore.mockResolvedValue(session);
    const view = await render(tree());
    await fireEvent.press(await view.findByLabelText('清空商品搜索'));
    await waitFor(() => expect(searches()).toEqual(['cup', '']));
    await view.rerender(tree({ enabled: false }));
    await view.rerender(tree({ enabled: true, sessionEpoch: 6 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['cup', '', '']);
    expect(navigation.getRootState()?.routes[0].params).not.toHaveProperty('query');
  });

  describe.each([
    { state: '仍连接', expired: false },
    { state: '返回 401', expired: true }
  ])('商品搜索后士多$state', ({ expired }) => {
    it.each([
      { transition: '核对后仍是原账号', recheck: true, switchUser: false, sessionEpoch: 3 },
      { transition: '核对后原账号进入新会话', recheck: true, switchUser: false, sessionEpoch: 4 },
      { transition: '未核对原账号进入新会话', recheck: false, switchUser: false, sessionEpoch: 4 },
      { transition: '核对后换号', recheck: true, switchUser: true, sessionEpoch: 4 },
      { transition: '直接换号', recheck: false, switchUser: true, sessionEpoch: 4 }
    ])('$transition 时只为主动核对的原账号恢复搜索', async ({ recheck, switchUser, sessionEpoch }) => {
      const { tree, access, session, searches, connected, runtime } = fixture({ kind: 'catalog' });
      access.restore.mockResolvedValue(session);
      const view = await render(tree());
      await view.findByText('陶瓷杯');
      await fireEvent.press(view.getByLabelText('展开商品搜索'));
      await fireEvent.changeText(view.getByLabelText('搜索商品'), '杯子');
      if (expired)
        connected.mockImplementation(async (url) =>
          new URL(url).searchParams.get('search') === '杯子' ? reply(null, 401) : reply(shop(url))
        );
      await fireEvent.press(view.getByLabelText('提交商品搜索'));
      if (expired) await view.findByText('先逛逛');
      await waitFor(() => expect(searches()).toEqual(['', '杯子']));
      expect(access.disconnect).toHaveBeenCalledTimes(expired ? 1 : 0);
      await view.rerender(tree({ session: { ...runtime.session, identityTrust: 'unknown', canWrite: false } }));
      if (recheck) await pressTexts(view, '核对 L 站账号');
      expect(runtime.login).toHaveBeenCalledTimes(recheck ? 1 : 0);
      connected.mockImplementation(async (url) => reply(shop(url)));
      if (switchUser) {
        access.restore.mockResolvedValue({ ...session, uid: '56', username: 'bob' });
        await view.rerender(
          tree({
            sessionEpoch,
            session: { ...runtime.session, currentUser: testForumUser('linuxdo', 'bob', 'bob') }
          })
        );
      } else {
        await view.rerender(tree({ sessionEpoch }));
      }
      await view.findByText('陶瓷杯');
      expect(searches()).toEqual(['', '杯子', recheck && !switchUser ? '杯子' : '']);
      if (recheck && !switchUser) {
        await view.rerender(tree({ sessionEpoch: sessionEpoch + 1 }));
        await view.findByText('陶瓷杯');
        expect(searches()).toEqual(['', '杯子', '杯子', '']);
      }
      expect(access.connect).not.toHaveBeenCalled();
    });
  });

  it('在子目录核对账号且会话未变时，当前目录与首页都保留各自的搜索', async () => {
    const { tree, runtime, navigation, view } = await openLinkedCatalog('杯子');
    await view.rerender(tree({ session: { ...runtime.session, identityTrust: 'unknown', canWrite: false } }));
    await pressTexts(view, '核对 L 站账号');
    await view.rerender(tree());
    expect((await view.findByLabelText('搜索商品')).props.value).toBe('mug');
    await act(async () => navigation.goBack());
    await view.findByText('更多杯子');
    await act(async () => navigation.goBack());
    expect((await view.findByLabelText('搜索商品')).props.value).toBe('杯子');
  });

  it('游客从主题搜索链接直接登录时仅向首次核实的身份交接查询', async () => {
    const { tree, access, session, searches } = fixture({ kind: 'catalog', query: 'termA' }, false);
    const view = await render(tree());
    await pressTexts(view, '登录 L 站');
    access.restore.mockResolvedValue(session);
    const signedIn = fixture({ kind: 'catalog' }).runtime.session;
    await view.rerender(tree({ session: signedIn, sessionEpoch: 4 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['termA']);
    await view.rerender(tree({ session: signedIn, sessionEpoch: 5 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['termA', '']);
  });

  it('游客从子目录发起登录只交接当前目录的搜索，返回首页不会重发', async () => {
    const { tree, access, session, fetcher, searches, navigation } = fixture({ kind: 'catalog' }, false);
    fetcher.mockImplementation(productWithCatalogLink);
    const view = await render(tree());
    await pressTexts(view, '先逛逛');
    await fireEvent.press(await view.findByText('陶瓷杯'));
    await fireEvent.press(await view.findByText('更多杯子'));
    await pressTexts(view, '连接士多', '登录 L 站');
    access.restore.mockResolvedValue(session);
    await view.rerender(tree({ session: fixture({ kind: 'catalog' }).runtime.session, sessionEpoch: 4 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['mug']);
    await act(async () => navigation.goBack());
    await view.findByText('手感很好');
    await act(async () => navigation.goBack());
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['mug', '']);
  });

  it('游客从搜索进入论坛登录时，换到已核实的论坛身份后仍保留本次查询', async () => {
    const { tree, access, session, connected, navigation, view } = await startGuestLoginFromSearch();
    access.restore.mockResolvedValue(session);
    const signedIn = fixture({ kind: 'catalog' }).runtime.session;
    await view.rerender(tree({ session: signedIn, sessionEpoch: 4 }));
    await waitFor(() =>
      expect(connected.mock.calls.some(([url]) => new URL(url).searchParams.get('search') === '蓝色杯子')).toBe(true)
    );
    expect(view.getByLabelText('搜索商品').props.value).toBe('蓝色杯子');
    expect(navigation.getCurrentRoute()?.params).not.toHaveProperty('target.query');
    expect(access.connect).not.toHaveBeenCalled();
  });
  it('游客取消登录并清空商品搜索后，稍后登录不会重新提交旧关键词', async () => {
    const { tree, access, session, connected, view } = await startGuestLoginFromSearch();
    await fireEvent.press(await view.findByLabelText('清空商品搜索'));
    await view.findByText('陶瓷杯');
    access.restore.mockResolvedValue(session);
    await view.rerender(tree({ session: fixture({ kind: 'catalog' }).runtime.session, sessionEpoch: 4 }));
    await view.findByText('陶瓷杯');
    expect(connected.mock.calls.some(([url]) => new URL(url).pathname.endsWith('/products'))).toBe(true);
    expect(connected.mock.calls.some(([url]) => new URL(url).searchParams.has('search'))).toBe(false);
    await fireEvent.press(view.getByLabelText('展开商品搜索'));
    expect(view.getByLabelText('搜索商品').props.value).toBe('');
  });

  it.each(
    ['', '白色杯子'].flatMap((next) =>
      ['同一账号重新核对', '会话编号变化', '换号', '退出后再登录'].map((transition) => ({ next, transition }))
    )
  )('游客登录成功后修改搜索为「$next」，$transition 不再提交旧关键词', async ({ next, transition }) => {
    const { tree, access, session, searches: queries, view } = await startGuestLoginFromSearch();
    access.restore.mockResolvedValue(session);
    const signedIn = { session: fixture({ kind: 'catalog' }).runtime.session, sessionEpoch: 4 };
    await view.rerender(tree(signedIn));
    await waitFor(() => expect(queries()).toEqual(['蓝色杯子']));
    if (next) {
      await fireEvent.changeText(view.getByLabelText('搜索商品'), next);
      await fireEvent.press(view.getByLabelText('提交商品搜索'));
    } else await fireEvent.press(view.getByLabelText('清空商品搜索'));
    await waitFor(() => expect(queries()).toEqual(['蓝色杯子', next]));
    if (transition === '同一账号重新核对') {
      await view.rerender(
        tree({
          ...signedIn,
          session: { ...signedIn.session, identityTrust: 'unknown', canWrite: false }
        })
      );
      await pressTexts(view, '核对 L 站账号');
      await view.rerender(tree(signedIn));
    } else if (transition === '换号') {
      access.restore.mockResolvedValue({ ...session, uid: '56', username: 'bob' });
      await view.rerender(
        tree({
          ...signedIn,
          session: { ...signedIn.session, currentUser: testForumUser('linuxdo', 'bob', 'bob') }
        })
      );
    } else {
      if (transition === '退出后再登录') await view.rerender(tree({ sessionEpoch: 5 }));
      await view.rerender(tree({ ...signedIn, sessionEpoch: 6 }));
    }
    await view.findByText('陶瓷杯');
    expect(queries()).toEqual(['蓝色杯子', next, transition === '同一账号重新核对' ? next : '']);
  });

  it('同一账号选择游客后重进不再等待授权恢复，主动连接后恢复核对', async () => {
    const { tree, navigation, access, session } = fixture({ kind: 'catalog' });
    const view = await render(tree());
    await view.findByText('先逛逛');
    await pressTexts(view, '先逛逛');
    const reopen = (key: string) =>
      act(async () =>
        navigation.resetRoot({
          index: 0,
          routes: [{ key, name: 'LinuxDoStore', params: { kind: 'product', productId: '8721' } }]
        })
      );
    await reopen('as-guest');
    await view.findByText('连接后兑换');
    expect(access.restore).toHaveBeenCalledTimes(1);
    await pressTexts(view, '连接后兑换');
    await fireEvent.press(view.getByRole('checkbox', { name: '我已阅读并同意' }));
    await pressTexts(view, '使用 L 站账号连接');
    await view.findByText('立即兑换');
    access.restore.mockResolvedValue(session);
    await reopen('as-member');
    await view.findByText('立即兑换');
    expect(access.restore).toHaveBeenCalledTimes(2);
    expect(access.connect).toHaveBeenCalledTimes(1);
  });

  it('同一会话选过先逛逛后再次进入不打断浏览，仍能主动连接', async () => {
    const { tree, navigation, runtime } = fixture({ kind: 'catalog' }, false);
    const view = await render(tree());
    await pressTexts(view, '先逛逛');
    await act(async () =>
      navigation.resetRoot({
        index: 0,
        routes: [{ key: 'another-entry', name: 'LinuxDoStore', params: { kind: 'product', productId: '8721' } }]
      })
    );
    expect(await view.findByText('连接后兑换')).toBeTruthy();
    expect(view.queryByText('先逛逛')).toBeNull();
    await pressTexts(view, '连接后兑换');
    expect(view.getByText('先逛逛')).toBeTruthy();
    expect(runtime.login).not.toHaveBeenCalled();
  });
  it('收藏与补货只在点击后各发一次，随后通过商品与订阅查询核对状态', async () => {
    const { tree, connected, access, session } = fixture({ kind: 'product', productId: '8721' });
    access.restore.mockResolvedValue(session);
    const changes: string[] = [];
    connected.mockImplementation(async (url, init) => {
      const endpoint = new URL(url).pathname.split('/').at(-1)!;
      if (init?.method === 'POST') changes.push(endpoint);
      if (endpoint === 'favorite') return reply({});
      if (endpoint === 'restock-subscription') return reply({ subscribed: changes.includes('restock-subscription') });
      if (endpoint === '8721')
        return reply({
          product: { ...product, product_type: 'cdk', availableStock: 0, isFavorited: changes.includes('favorite') }
        });
      return reply(shop(url));
    });
    const view = await render(tree());
    await view.findByText('到货提醒');
    expect(changes).toEqual([]);
    await pressTexts(view, '收藏');
    expect(await view.findByText('取消收藏')).toBeTruthy();
    await pressTexts(view, '到货提醒');
    expect(await view.findByText('已订阅补货提醒')).toBeTruthy();
    expect(changes).toEqual(['favorite', 'restock-subscription']);
  });
  it('跳过授权，浏览商品与评价，返回后仍保留商品列表', async () => {
    const { tree, navigation, access } = fixture({ kind: 'catalog' }, false);
    const view = await render(tree());
    await pressTexts(view, '先逛逛');
    await fireEvent.press(await view.findByText('陶瓷杯'));
    expect(await view.findByText('手感很好')).toBeTruthy();
    expect(view.getByText('青色')).toBeTruthy();
    await pressTexts(view, '连接后兑换');
    expect(view.getByText('登录 L 站')).toBeTruthy();
    await pressTexts(view, '先逛逛');
    await act(async () => navigation.goBack());
    expect(await view.findByLabelText('展开商品搜索')).toBeTruthy();
    expect(access.restore).not.toHaveBeenCalled();
    expect(access.connect).not.toHaveBeenCalled();
  });
  it('连接需要本人同意条款。连接完成后使用私有读取，不重放商品动作', async () => {
    const { tree, access, connected } = fixture({ kind: 'product', productId: '8721' });
    const view = await render(tree());
    await fireEvent.press(await view.findByText('使用 L 站账号连接'));
    expect(access.connect).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('checkbox', { name: '我已阅读并同意' }));
    await pressTexts(view, '使用 L 站账号连接');
    expect(await view.findByText('立即兑换')).toBeTruthy();
    expect(access.connect).toHaveBeenCalledTimes(1);
    expect(connected.mock.calls.some(([url]) => url.endsWith('/products/8721'))).toBe(true);
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(access.pay).not.toHaveBeenCalled();
  });
  it('换号后立即撤销旧页面，对迟到的旧账号授权结果不再显示', async () => {
    const { tree, access, session, connected, runtime } = fixture({ kind: 'personal' });
    const pending = Promise.withResolvers<StoreSession>();
    access.restore.mockReturnValueOnce(pending.promise);
    const view = await render(tree());
    await waitFor(() => expect(access.restore).toHaveBeenCalledTimes(1));
    await view.rerender(tree({ sessionEpoch: runtime.sessionEpoch + 1 }));
    expect(access.restore.mock.calls[0][0].aborted).toBe(true);
    await act(async () => pending.resolve(session));
    expect(await view.findByText('尚未连接士多')).toBeTruthy();
    expect(view.queryByText('@alice')).toBeNull();
    expect(connected).not.toHaveBeenCalled();
  });
  it('士多 401 移除私有查询，只提示重新连接，不更改论坛账号', async () => {
    const { tree, access, session, connected, runtime, client } = fixture({ kind: 'product', productId: '8721' });
    access.restore.mockResolvedValue(session);
    connected.mockResolvedValue(reply({}, 401));
    const view = await render(tree());
    await waitFor(() => expect(access.disconnect).toHaveBeenCalledTimes(1));
    expect(await view.findByText('使用 L 站账号连接')).toBeTruthy();
    expect(
      client
        .getQueryCache()
        .getAll()
        .some((query) => String(query.queryKey[3]).includes('"34"'))
    ).toBe(false);
    expect(runtime.login).not.toHaveBeenCalled();
  });
  it('停用 linux.do 时不开始恢复、读取或连接', async () => {
    const { tree, fetcher, access } = fixture({ kind: 'catalog' });
    await render(tree({ enabled: false }));
    expect(fetcher).not.toHaveBeenCalled();
    expect(access.restore).not.toHaveBeenCalled();
    expect(access.connect).not.toHaveBeenCalled();
  });
});
