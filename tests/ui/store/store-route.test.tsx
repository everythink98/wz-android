import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import * as SecureStore from 'expo-secure-store';
import { Dimensions } from 'react-native';

import { createRoot } from 'test-renderer';

import { type StoreEntry } from '@/domain/store/store';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { StoreWebViewModal } from '@/features/account/components/StoreWebViewModal';
import { useStoreAccess } from '@/features/account/useStoreAccess';
import { StoreRoute } from '@/features/store/StoreRoute';
import { storeSystemStatusKey, type StoreStackParams } from '@/features/store/StoreContext';
import { StoreRouteRuntimeProvider, type StoreRouteRuntimeValue } from '@/features/store/StoreRouteRuntime';
import { useStoreConnection } from '@/features/store/useStoreConnection';
import * as secureRandom from '@/platform/android/secureRandom';
import { prepareRequestToSend, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import type { StoreAccess, StoreSession } from '@/platform/network/storeAccess';
import { loadImage } from '@/platform/media/loadImage';
import { createAppQueryClient } from '@/platform/query/serverState';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';
import { createTestSiteSessionViewModel } from '../../helpers/accountSessions';
import { casePairs } from '../../helpers/casePairs';
import { act, fireEvent, pressLabels, pressTexts, render, waitFor } from '../render';
import { backgroundRoundTrip } from '../account/testAccountNavigation';
import { renderStorePage } from './renderStorePage';
import { shopStatus } from './storePageFixture';
import { Image as mockImage, mockPhoto } from './storePhotoMock';

const mockJournal = new Map<string, string>();
const mockJournalValue = (uid: string) => mockJournal.get(uid) ?? null;
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(async () => null) }));
jest.mock('expo', () => {
  const expo = jest.requireActual<typeof import('expo')>('expo');
  return {
    ...expo,
    requireNativeModule: (name: string) =>
      name === 'StoreOrderJournal'
        ? {
            read: async (uid: string) => mockJournalValue(uid),
            replace: async (uid: string, expected: string | null, next: string) => {
              if (mockJournalValue(uid) !== expected) throw new Error('订单记录已变化');
              mockJournal.set(uid, next);
            }
          }
        : expo.requireNativeModule(name)
  };
});
jest.mock('react-native-webview', () => require('../webViewMock').createWebViewMock());
jest.mock('expo-image', () => require('./storePhotoMock'));
jest.mock('@/platform/media/loadImage', () => ({ loadImage: jest.fn() }));
type DecodedImage = Awaited<ReturnType<typeof loadImage>>;
const decodedImage = () => ({ release: jest.fn() }) as unknown as DecodedImage;

const Stack = createNativeStackNavigator<RootStackParamList>();
const page = { page: 1, total: 1, totalPages: 1 };
const publicCover = 'https://i.imgur.com/PxlOHiu.jpeg';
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
      return shopStatus();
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

function catalogWithCover(imageUrl: string): Fetcher {
  return async (url) =>
    reply(
      new URL(url).pathname.endsWith('/products')
        ? { products: [{ ...product, imageUrl }], pagination: page }
        : shop(url)
    );
}

function forumSession(loggedIn = true) {
  return loggedIn
    ? createTestSiteSessionViewModel('linuxdo', {
        status: 'logged-in',
        currentUser: testForumUser('linuxdo', '34', 'alice')
      })
    : createTestSiteSessionViewModel('linuxdo');
}

const clients: ReturnType<typeof createAppQueryClient>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  mockJournal.clear();
});

function fixture(target: StoreEntry, state: 'guest' | 'forum' | 'restored' = 'forum') {
  const client = createAppQueryClient();
  // Store scopes evict queries before their last observer unsubscribes. The resulting
  // GC timer belongs to an evicted query, so clearing the cache alone cannot cancel it.
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, gcTime: Infinity } });
  clients.push(client);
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
    restore: jest.fn<StoreAccess['restore']>().mockResolvedValue(state === 'restored' ? session : null),
    connect: jest.fn<StoreAccess['connect']>().mockResolvedValue(session),
    disconnect: jest.fn<StoreAccess['disconnect']>().mockResolvedValue(undefined),
    pay: jest.fn<StoreAccess['pay']>()
  };
  const runtime: StoreRouteRuntimeValue = {
    readSignal: new AbortController().signal,
    active: true,
    enabled: true,
    access,
    accountCommand: jest.fn(async () => {}),
    sessionEpoch: 3,
    session: forumSession(state !== 'guest'),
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
  function changeBuyer(buyer: StoreSession, sessionEpoch: number) {
    access.restore.mockResolvedValue(buyer);
    return tree({
      sessionEpoch,
      session: { ...runtime.session, currentUser: testForumUser('linuxdo', buyer.uid, buyer.username) }
    });
  }
  return { client, navigation, fetcher, connected, access, runtime, tree, session, searches, changeBuyer };
}

type Fixture = ReturnType<typeof fixture>;

function connectionProbe({ client, runtime }: Fixture) {
  let connection!: ReturnType<typeof useStoreConnection>;
  function Probe() {
    connection = useStoreConnection('account', true, () => {});
    return null;
  }
  return {
    current: () => connection,
    tree: (
      <QueryClientProvider client={client}>
        <StoreRouteRuntimeProvider value={runtime}>
          <Probe />
        </StoreRouteRuntimeProvider>
      </QueryClientProvider>
    )
  };
}

function reopenStore(navigation: Fixture['navigation'], key: string, params: StoreEntry) {
  return act(async () => navigation.resetRoot({ index: 0, routes: [{ key, name: 'LinuxDoStore', params }] }));
}

async function changeCatalogSearch(view: Awaited<ReturnType<typeof render>>, next: string) {
  if (next) {
    await fireEvent.changeText(view.getByLabelText('搜索商品'), next);
    await fireEvent.press(view.getByLabelText('提交商品搜索'));
  } else await fireEvent.press(view.getByLabelText('清空商品搜索'));
}

async function openLinkedCatalog(query?: string) {
  const context = fixture({ kind: 'catalog', query }, 'restored');
  const { tree, connected } = context;
  connected.mockImplementation(productWithCatalogLink);
  const view = await render(tree());
  await fireEvent.press(await view.findByText('陶瓷杯'));
  await fireEvent.press(await view.findByText('更多杯子'));
  await view.findByText('陶瓷杯');
  return { ...context, view };
}

async function startGuestLoginFromSearch() {
  const context = fixture({ kind: 'catalog' }, 'guest');
  const { tree, runtime, navigation } = context;
  const view = await render(tree());
  await pressTexts(view, '先逛逛');
  await fireEvent.press(await view.findByLabelText('展开商品搜索'));
  await changeCatalogSearch(view, '蓝色杯子');
  await pressTexts(view, '连接士多', '登录 L 站');
  expect(runtime.accountCommand).toHaveBeenCalledTimes(1);
  expect(runtime.accountCommand).toHaveBeenCalledWith({ type: 'open-login', site: 'linuxdo', origin: 'route' });
  expect(navigation.getRootState()?.routes[0].params).not.toHaveProperty('query');
  return { ...context, view };
}

function pendingOrder() {
  return {
    orderNo: 'O1',
    productType: 'normal',
    productName: '陶瓷杯',
    status: 'pending',
    amount: 30,
    paymentUrl: 'https://credit.linux.do/checkout'
  };
}

async function openPendingOrder(context = fixture({ kind: 'orders' }, 'restored')) {
  const { tree, connected } = context;
  const order = pendingOrder();
  const check = jest.fn<Fetcher>();
  const read = jest.fn(async () => reply({ order }));
  connected.mockImplementation(async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/orders')) return reply({ orders: [order], pagination: page });
    if (path.endsWith('/orders/O1')) return read();
    if (path.endsWith('/orders/O1/refresh')) return check(url, init);
    if (path.endsWith('/orders/O1/payment-url')) return reply({ paymentUrl: order.paymentUrl });
    return reply(shop(url));
  });
  const view = await render(tree());
  await fireEvent.press(await view.findByText(order.productName));
  await view.findByLabelText('核对支付状态');
  return { ...context, view, order, check, read };
}

async function openCashier(pause?: 'credit' | 'proxy') {
  const { client, runtime, navigation, tree, fetcher } = fixture({ kind: 'orders' });
  const user = testForumUser('linuxdo', '34', 'alice');
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  jest
    .mocked(SecureStore.getItemAsync)
    .mockResolvedValueOnce(
      [encode({ alg: 'HS256' }), encode({ id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 }), 'fixture'].join(
        '.'
      )
    );
  const order = pendingOrder();
  const read = jest.fn(async () => reply({ order }));
  fetcher.mockImplementation(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/auth/verify')) return reply({ authenticated: true, user: { id: user.id } });
    if (path.endsWith('/orders')) return reply({ orders: [order], pagination: page });
    if (path.endsWith('/orders/O1')) return read();
    if (path.endsWith('/orders/O1/refresh')) return reply({});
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
      client,
      pendingHandoff: () => undefined,
      appActive: active,
      fetcher,
      gateway: { getLinuxDoForumIdentity: async () => identity, getLinuxDoCreditAccount: credit },
      currentUser: () => currentUser,
      runtime: () => ({
        ...owner,
        sourceEnabled: true,
        authenticated: true,
        identityTrust: 'confirmed',
        sessionTransitionPending: open
      }),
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
    fetcher,
    read,
    finish,
    navigation,
    credit,
    release: () => act(async () => wait.resolve()),
    change: (active: boolean, epoch?: number) => view.rerender(<Harness active={active} epoch={epoch} />)
  };
}

describe('LD 士多原生路由', () => {
  it.each(['首次使用', '已有空记录'])('%s时核价说明变更，重新确认新有效期后只下单一次（STORE-04）', async (journal) => {
    const { tree, connected, session } = fixture({ kind: 'catalog' }, 'restored');
    if (journal === '已有空记录') mockJournal.set(session.uid, '[]');
    const random = jest.spyOn(secureRandom, 'nativeSecureRandomHex').mockResolvedValue('a'.repeat(32));
    let orders = 0;
    let description = '有效期 30 天';
    connected.mockImplementation(async (url, init) => {
      if (url.endsWith('/products/8721')) return reply({ product: { ...product, description } });
      if (url.endsWith('/orders/quote'))
        return reply({ productId: 8721, quantity: 1, productSubtotal: 30, payableAmount: 30, coupons: [] });
      if (url.endsWith('/orders') && init?.method === 'POST') {
        orders++;
        return reply({ orderId: 31, orderNo: 'O1', status: 'pending' });
      }
      if (new URL(url).pathname.endsWith('/orders/O1'))
        return reply({ order: { ...pendingOrder(), buyerUserId: session.uid } });
      return reply(shop(url));
    });
    try {
      const view = await renderStorePage(tree(), '陶瓷杯');
      await fireEvent.press(view.getByText('陶瓷杯'));
      await view.findByText('有效期 30 天');
      await fireEvent.press(await view.findByText('立即兑换'));
      await view.findByLabelText('确认兑换');
      description = '有效期 1 天';
      await pressLabels(view, '确认兑换');
      await view.findByText('有效期 1 天');
      expect(view.getByText(/商品说明已更新/)).toBeTruthy();
      expect(orders).toBe(0);
      await pressLabels(view, '确认兑换');
      await view.findByText('订单编号');
      expect(orders).toBe(1);
    } finally {
      random.mockRestore();
    }
  });

  it.each(['原记录变化', '落盘失败'])('预留订单时%s，保留原始账本且不发送新单（STORE-04）', async (reason) => {
    const { tree, connected, session } = fixture({ kind: 'checkout', productId: '8721' }, 'restored');
    const previous = JSON.stringify([
      { intent: { productId: '12', quantity: 1, expectedAmount: 10 }, submissionToken: 'ord_' + 'b'.repeat(32) }
    ]);
    const random = jest.spyOn(secureRandom, 'nativeSecureRandomHex').mockImplementation(async () => {
      // 模拟读完原文后另一笔交易先写入。
      if (reason === '原记录变化') mockJournal.set(session.uid, previous);
      return 'a'.repeat(32);
    });
    const write = jest.spyOn(mockJournal, 'set');
    if (reason === '落盘失败')
      write.mockImplementationOnce(() => {
        throw new Error('无法写入');
      });
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/orders/quote'))
        return reply({ productId: 8721, quantity: 1, productSubtotal: 30, payableAmount: 30, coupons: [] });
      return reply(shop(url));
    });
    try {
      const view = await render(tree());
      await fireEvent.press(await view.findByLabelText('确认兑换'));
      await view.findByText(/无法读写待核对订单/);
      expect(mockJournal.get(session.uid)).toBe(reason === '原记录变化' ? previous : undefined);
      expect(
        connected.mock.calls.filter(([url, init]) => url.endsWith('/orders') && init?.method === 'POST')
      ).toHaveLength(0);
    } finally {
      write.mockRestore();
      random.mockRestore();
    }
  });

  it('旧买家连点兑换后换号，迟到的订单回执不能打开新买家的订单页（STORE-04）', async () => {
    const { tree, connected, session, changeBuyer } = fixture({ kind: 'checkout', productId: '8721' }, 'restored');
    const created = Promise.withResolvers<Response>();
    const buy: Fetcher = async (url, init) => {
      if (url.endsWith('/orders/quote'))
        return reply({ productId: 8721, quantity: 1, productSubtotal: 30, payableAmount: 30, coupons: [] });
      if (url.endsWith('/orders') && init?.method === 'POST') {
        prepareRequestToSend(init);
        return created.promise;
      }
      return reply(shop(url));
    };
    connected.mockImplementation(buy);
    const bob = jest.fn<Fetcher>(buy);
    const orders = () => [...connected.mock.calls, ...bob.mock.calls].filter(([url]) => url.endsWith('/orders'));
    const random = jest.spyOn(secureRandom, 'nativeSecureRandomHex').mockResolvedValue('a'.repeat(32));
    try {
      const view = await render(tree());
      await view.findByLabelText('确认兑换');
      await pressLabels(view, '确认兑换', '确认兑换');
      await waitFor(() => expect(orders()).toHaveLength(1));
      await view.rerender(changeBuyer({ ...session, uid: '56', username: 'bob', fetcher: bob }, 4));
      await view.findByLabelText('确认兑换');
      expect(orders()[0][1]?.signal?.aborted).toBe(true);
      await act(async () => created.resolve(reply({ orderId: 31, orderNo: 'O1', status: 'pending' })));
      expect(view.getByLabelText('确认兑换')).toBeEnabled();
      expect(orders()).toHaveLength(1);
      expect(bob.mock.calls.some(([url]) => url.includes('/orders/O1'))).toBe(false);
      expect(mockJournal.has('56')).toBe(false);
      expect(JSON.parse(mockJournal.get(session.uid)!)).toHaveLength(1);
    } finally {
      random.mockRestore();
    }
  });

  it('支付核对回执丢失且查单失败，切换订单和买家后仅原买家的原单保留提醒（STORE-05）', async () => {
    const { tree, connected, session, changeBuyer, navigation, access } = fixture({ kind: 'orders' }, 'restored');
    const order = { ...pendingOrder(), buyerUserId: session.uid };
    const other = { ...order, orderNo: 'O2', productName: '茶壶' };
    const sameNumber = { ...order, buyerUserId: '56', productName: '水瓶' };
    let failRead = false;
    const checks: string[] = [];
    connected.mockImplementation(async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/orders')) return reply({ orders: [order, other], pagination: { ...page, total: 2 } });
      if (path.endsWith('/orders/O2')) return reply({ order: other });
      if (path.endsWith('/orders/O1/refresh')) {
        prepareRequestToSend(init);
        checks.push(path);
        failRead = true;
        throw new TypeError('响应中断');
      }
      if (path.endsWith('/orders/O1')) {
        if (failRead) throw new TypeError('查单中断');
        return reply({ order });
      }
      return reply(shop(url));
    });
    const bob = jest.fn<Fetcher>(async (url) =>
      reply(
        new URL(url).pathname.endsWith('/orders') ? { orders: [sameNumber], pagination: page } : { order: sameNumber }
      )
    );
    const view = await render(tree());
    await fireEvent.press(await view.findByText(order.productName));
    await fireEvent.press(await view.findByLabelText('核对支付状态'));
    await view.findByText(/暂时无法连接 LD 士多/);
    failRead = false;
    await pressLabels(view, '刷新订单');
    await view.findByText(/支付结果未确认/);
    await act(async () => navigation.goBack());
    await fireEvent.press(await view.findByText(other.productName));
    await view.findByText('请前往 LDC 收银台完成支付。');
    await act(async () => navigation.goBack());
    await view.rerender(changeBuyer({ ...session, uid: sameNumber.buyerUserId, username: 'bob', fetcher: bob }, 4));
    await fireEvent.press(await view.findByText(sameNumber.productName));
    await view.findByText('请前往 LDC 收银台完成支付。');
    await act(async () => navigation.goBack());
    await view.rerender(changeBuyer(session, 5));
    await fireEvent.press(await view.findByText(order.productName));
    await view.findByText(/支付结果未确认/);
    expect(checks).toEqual(['/api/shop/orders/O1/refresh']);
    expect(bob.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(access.pay).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', '已完成'],
    ['delivered', '已发货'],
    ['paid', '待发货'],
    ['cancelled', '已取消'],
    ['expired', '已过期'],
    ['pending', '待支付']
  ])('支付核对回执丢失，按原订单最新状态显示提醒（%s，STORE-05）', async (status, label) => {
    const { view, order, check, read, access, connected } = await openPendingOrder();
    check.mockImplementation(async (_, init) => {
      prepareRequestToSend(init);
      read.mockResolvedValueOnce(reply({ order: { ...order, status } }));
      throw new TypeError('响应中断');
    });
    await pressLabels(view, '核对支付状态');
    await view.findByText(label);
    expect(!!view.queryByText(/支付结果未确认/)).toBe(status === 'pending');
    await pressLabels(view, '刷新订单');
    await view.findByText('待支付');
    expect(!!view.queryByText(/支付结果未确认/)).toBe(status === 'pending');
    expect(check).toHaveBeenCalledTimes(1);
    expect(connected.mock.calls.some(([url]) => url.endsWith('/payment-url'))).toBe(false);
    expect(access.pay).not.toHaveBeenCalled();
  });

  it.each(['未发出', '已发出', '已发货后收到旧回执'])(
    '核对支付时退后台，按发出情况和新查单结果提示（%s，STORE-05）',
    async (step) => {
      const { tree, view, order, check, read, access } = await openPendingOrder();
      const request = Promise.withResolvers<Response>();
      check.mockImplementation(async (_, init) => {
        if (step !== '未发出') prepareRequestToSend(init);
        return request.promise;
      });
      await pressLabels(view, '核对支付状态');
      await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      await view.rerender(tree({ active: false }));
      if (step === '已发货后收到旧回执') {
        read.mockResolvedValueOnce(reply({ order: { ...order, status: 'delivered' } }));
        await view.rerender(tree());
        await view.findByText('已发货');
        await act(async () => request.reject(new TypeError('网络中断')));
        await pressLabels(view, '刷新订单');
      } else {
        await act(async () => request.reject(new TypeError('网络中断')));
        await view.rerender(tree());
      }
      await view.findByLabelText('刷新订单');
      expect(!!view.queryByText(/支付结果未确认/)).toBe(step === '已发出');
      expect(!!view.queryByText('请前往 LDC 收银台完成支付。')).toBe(step !== '已发出');
      expect(check).toHaveBeenCalledTimes(1);
      expect(access.pay).not.toHaveBeenCalled();
    }
  );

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

  it.each(['前后台', '焦点', '两者', '支付初始化不明', '已完成'])(
    '关窗后已发出的查单作废，迟到结果不能覆盖新核对（%s）',
    async (event) => {
      const { view, change, read, credit, fetcher } = await openCashier();
      const old = Promise.withResolvers<Response>();
      const before = read.mock.calls.length;
      read.mockReturnValueOnce(old.promise);
      await fireEvent.press(await view.findByLabelText('返回查单'));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(before + 1));
      if (event === '支付初始化不明')
        read.mockResolvedValue(reply({ order: { ...pendingOrder(), paymentInitStatus: 'unknown' } }));
      if (event === '已完成') read.mockResolvedValue(reply({ order: { ...pendingOrder(), status: 'completed' } }));
      if (event === '前后台') {
        await change(false);
        await change(true);
      } else if (event === '两者') {
        try {
          for (const active of [false, true])
            await act(async () => {
              focusManager.setFocused(active);
              await change(active);
            });
        } finally {
          focusManager.setFocused(undefined);
        }
      } else await backgroundRoundTrip();
      await view.findByText('订单编号');
      await act(async () =>
        old.resolve(reply({ order: { orderNo: 'O1', productName: '旧订单', status: 'cancelled' } }))
      );
      expect(read).toHaveBeenCalledTimes(before + 2);
      expect(view.queryByText('旧订单')).toBeNull();
      expect(credit).toHaveBeenCalledTimes(1);
      const posts = () =>
        fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => new URL(url).pathname);
      expect(posts()).toEqual([]);
      if (event === '支付初始化不明' || event === '已完成') {
        expect(view.queryByLabelText('继续支付')).toBeNull();
        expect(view.getByText(event === '已完成' ? '已完成' : /请勿重复支付/)).toBeTruthy();
      } else {
        expect(view.getByText(/请先核对支付状态/)).toBeTruthy();
        expect(view.queryByText('请前往 LDC 收银台完成支付。')).toBeNull();
        await fireEvent.press(view.getByLabelText('核对支付状态'));
        await waitFor(() => expect(posts()).toEqual(['/api/shop/orders/O1/refresh']));
      }
    }
  );

  it.each([
    ['credit', '后台'],
    ['credit', '批量前后台'],
    ['proxy', '批量前后台'],
    ['proxy', '前台']
  ] as const)('退后台取消收银台准备，%s 核对在%s完成也不恢复支付', async (pause, settle) => {
    const { view, change, release, credit, read } = await openCashier(pause);
    const before = read.mock.calls.length;
    if (settle === '批量前后台') await backgroundRoundTrip();
    else await change(false);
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
    const { view, change, navigation, read, finish, credit } = await openCashier();
    await view.findByTestId('store-payment-webview');
    const before = read.mock.calls.length;
    if (reason === '离开订单') await act(async () => navigation.goBack());
    else await change(true, 4);
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(before);
    if (reason === '离开订单') {
      await fireEvent.press(await view.findByText('陶瓷杯'));
      await view.findByText(/请先核对支付状态/);
      expect(read).toHaveBeenCalledTimes(before + 1);
      expect(credit).toHaveBeenCalledTimes(1);
    }
  });

  it('两个入口共用的士多状态请求不随第一个入口离开而取消', async () => {
    const { navigation, tree, access, fetcher } = fixture({ kind: 'catalog' }, 'restored');
    const status = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(status.promise);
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

  it.each([3, 4])('已打开的订单在同一账号失去确认时隐藏，核对后回到原订单（会话 %s）', async (sessionEpoch) => {
    const { tree, connected, runtime } = fixture({ kind: 'orders' }, 'restored');
    const order = pendingOrder();
    const details = () => connected.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/orders/O1'));
    connected.mockImplementation(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/orders')) return reply({ orders: [order], pagination: page });
      if (path.endsWith('/orders/O1')) return reply({ order });
      return reply(shop(url));
    });
    const view = await render(tree());
    await fireEvent.press(await view.findByText('陶瓷杯'));
    await view.findByLabelText('刷新订单');
    await view.rerender(
      tree({ session: { ...runtime.session, identityTrust: 'unknown', hasConfirmedAccount: false } })
    );
    expect(view.queryByText('陶瓷杯')).toBeNull();
    await pressTexts(view, '核对 L 站账号');
    expect(runtime.accountCommand).toHaveBeenCalledTimes(1);
    expect(runtime.accountCommand).toHaveBeenCalledWith({ type: 'check-site', site: 'linuxdo' });
    expect(details()).toHaveLength(1);
    await view.rerender(tree({ sessionEpoch }));
    await view.findByLabelText('刷新订单');
    expect(view.getByText('陶瓷杯')).toBeTruthy();
    expect(details()).toHaveLength(2);
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('从订单列表恢复未绑定的原单，矛盾证据仅展示核对，查到后只读原单并移除记录（STORE-04）', async () => {
    const { tree, connected, session, navigation, access } = fixture({ kind: 'orders' }, 'restored');
    const order = { ...pendingOrder(), buyerUserId: session.uid };
    const pending = {
      intent: { productId: '8721', quantity: 1, expectedAmount: 30 },
      submissionToken: 'ord_' + 'a'.repeat(32)
    };
    mockJournal.set(session.uid, JSON.stringify([pending]));
    let lookups = 0;
    connected.mockImplementation(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/orders')) return reply({ orders: [], pagination: page });
      if (path.endsWith('/order-submissions/' + pending.submissionToken))
        return reply({ exists: ++lookups === 2, order: { orderNo: order.orderNo, status: 'pending', orderId: 31 } });
      if (path.endsWith('/orders/' + order.orderNo)) return reply({ order });
      return reply(shop(url));
    });
    const view = await renderStorePage(tree(), '去核对');
    await pressTexts(view, '去核对');
    await view.findByText('上次订单待核对');
    expect(lookups).toBe(1);
    expect(view.queryByLabelText('重试原订单')).toBeNull();
    expect(view.queryByLabelText('核对并移除记录')).toBeNull();
    expect(JSON.parse(mockJournal.get(session.uid)!)).toEqual([pending]);
    await pressLabels(view, '核对订单');
    await view.findByText('订单编号');
    expect(mockJournal.get(session.uid)).toBe('[]');
    await act(async () => navigation.goBack());
    await waitFor(() => expect(view.queryByText('去核对')).toBeNull());
    expect(lookups).toBe(2);
    const paths = connected.mock.calls.map(([url]) => new URL(url).pathname);
    expect(paths.filter((path) => path.endsWith('/orders/' + order.orderNo))).toHaveLength(1);
    expect(paths.some((path) => path.includes('/products/'))).toBe(false);
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(access.pay).not.toHaveBeenCalled();
  });

  it.each(['订单列表', '恢复待核对订单', '返回旧页'])('从%s进入详情，换号后不查原单并可重新选单', async (source) => {
    const { tree, connected, access, runtime, navigation, session, changeBuyer } = fixture(
      { kind: 'orders' },
      'restored'
    );
    const order = { ...pendingOrder(), buyerUserId: session.uid };
    if (source === '恢复待核对订单')
      mockJournal.set(
        session.uid,
        JSON.stringify([
          {
            intent: { productId: '8721', quantity: 1, expectedAmount: 30 },
            submissionToken: 'ord_' + 'a'.repeat(32),
            orderNo: order.orderNo
          }
        ])
      );
    connected.mockImplementation(async (url) =>
      reply(new URL(url).pathname.endsWith('/orders') ? { orders: [order], pagination: page } : { order })
    );
    const view = await render(tree());
    await fireEvent.press(await view.findByText(source === '恢复待核对订单' ? '去核对' : order.productName));
    await view.findByText('订单编号');
    expect(connected.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/orders/O1'))).toHaveLength(1);
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    if (source === '恢复待核对订单') {
      expect(mockJournal.get(session.uid)).toBe('[]');
      await view.rerender(
        tree({ session: { ...runtime.session, identityTrust: 'unknown', hasConfirmedAccount: false } })
      );
      expect(view.queryByText('订单编号')).toBeNull();
    }
    if (source === '返回旧页')
      await act(async () => navigation.navigate('Topic', { topic: createTestTopic('linuxdo', '456', {}) }));
    const next = { ...order, orderNo: 'O2', productName: '茶壶', buyerUserId: '56' };
    const bob = jest.fn<Fetcher>(async (url) =>
      reply(new URL(url).pathname.endsWith('/orders') ? { orders: [next], pagination: page } : { order: next })
    );
    await view.rerender(changeBuyer({ ...session, uid: next.buyerUserId, username: 'bob', fetcher: bob }, 4));
    if (source === '返回旧页') await act(async () => navigation.goBack());
    await waitFor(() => expect(access.restore).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.queryByText('正在核对士多账号')).toBeNull());
    expect(view.queryByText(order.productName)).toBeNull();
    const reads = () => bob.mock.calls.map(([url]) => new URL(url).pathname);
    expect(reads()).not.toContain('/api/shop/orders/O1');
    await fireEvent.press(await view.findByLabelText('查看我的订单'));
    await fireEvent.press(await view.findByText(next.productName));
    await view.findByText('订单编号');
    expect(reads()).toEqual(['/api/shop/orders', '/api/shop/orders/O2']);
  });

  it('旧子页面缺买家时不能借当前账号查单', async () => {
    const { tree, connected, navigation } = fixture({ kind: 'catalog' }, 'restored');
    const view = await renderStorePage(tree(), '陶瓷杯');
    // @ts-expect-error An internal order target must identify its original buyer.
    const target: StoreStackParams['StorePage']['target'] = { kind: 'order', orderNo: 'O1' };
    await act(async () =>
      navigation.resetRoot({
        index: 0,
        routes: [
          {
            name: 'LinuxDoStore',
            params: { kind: 'catalog' },
            state: { routes: [{ name: 'StorePage', params: { target } }] }
          }
        ]
      })
    );
    await view.findByLabelText('查看我的订单');
    expect(connected.mock.calls.some(([url]) => new URL(url).pathname.includes('/orders/'))).toBe(false);
  });

  it('恢复被取消只让当前页回到访客状态，下次进入仍会恢复并提示真实错误', async () => {
    const { tree, access, runtime, navigation } = fixture({ kind: 'personal' });
    access.restore.mockRejectedValueOnce(new RequestCanceledError()).mockRejectedValueOnce(new Error('offline'));
    const view = await renderStorePage(tree(), '连接士多');
    expect(view.queryByText('连接 LD 士多')).toBeNull();
    expect(runtime.notify).not.toHaveBeenCalled();
    await reopenStore(navigation, 'again', { kind: 'personal' });
    await view.findByText('连接 LD 士多');
    expect(access.restore).toHaveBeenCalledTimes(2);
    expect(runtime.notify).toHaveBeenCalledWith('请稍后重新连接 LD 士多');
  });

  it('严格模式重挂载后，当前会话仍能恢复并在离开时取消', async () => {
    const context = fixture({ kind: 'catalog' }, 'restored');
    const probe = connectionProbe(context);
    const root = createRoot({ isStrictMode: true });
    try {
      await act(async () => root.render(probe.tree));
      expect(probe.current().lifetime.aborted).toBe(false);
      expect(probe.current().session).toBe(context.session);
    } finally {
      await act(async () => root.unmount());
    }
    expect(probe.current().lifetime.aborted).toBe(true);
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
    const context = fixture({ kind: 'personal' }, 'restored');
    const { access, session, runtime } = context;
    const deletion = Promise.withResolvers<void>();
    access.disconnect.mockReturnValue(deletion.promise);
    const probe = connectionProbe(context);
    await render(probe.tree);
    await waitFor(() => expect(probe.current().session).toBe(session));
    const { expire, disconnect } = probe.current();
    await act(async () => {
      void disconnect();
      expire();
      expire();
      deletion.resolve();
    });
    expect(access.disconnect).toHaveBeenCalledTimes(1);
    expect(probe.current().phase).toBe('guest');
    expect(runtime.notify).toHaveBeenCalledTimes(1);
    expect(runtime.notify).toHaveBeenCalledWith('已断开士多连接');
  });

  it('断开失败后仍可重试移除同一份授权', async () => {
    const { tree, access } = fixture({ kind: 'personal' }, 'restored');
    const deletion = Promise.withResolvers<void>();
    access.disconnect.mockReturnValueOnce(deletion.promise);
    const view = await renderStorePage(tree(), '@alice');
    await pressTexts(view, '断开连接', '断开');
    expect(access.disconnect).toHaveBeenCalledTimes(1);
    expect(view.queryByText('尚未连接士多')).toBeNull();
    await act(async () => deletion.reject(new Error('storage')));
    expect(view.getByText('@alice')).toBeTruthy();
    await pressTexts(view, '断开连接', '断开');
    expect(access.disconnect).toHaveBeenCalledTimes(2);
    expect(await view.findByText('尚未连接士多')).toBeTruthy();
  });

  it('付款期间账号暂时无法核实，允许手动查单且不重放支付（STORE-05）', async () => {
    const context = fixture({ kind: 'orders' }, 'restored');
    let confirmed = true;
    context.access.restore.mockResolvedValue({ ...context.session, isCurrent: () => confirmed });
    const { view, access, order, read } = await openPendingOrder(context);
    access.pay.mockImplementationOnce(async () => {
      confirmed = false;
    });
    await pressLabels(view, '继续支付');
    expect(view.getByLabelText('刷新订单')).toBeEnabled();
    expect(view.queryByLabelText('继续支付')).toBeNull();
    confirmed = true;
    read.mockResolvedValue(reply({ order: { ...order, status: 'delivered', deliveryContent: '收货样例' } }));
    await pressLabels(view, '刷新订单');
    await view.findByText('查看内容');
    expect(access.pay).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('在付款账号核对期间退回订单列表会取消收银台，保留商城连接', async () => {
    const { view, access, navigation } = await openPendingOrder();
    const checked = Promise.withResolvers<void>();
    const present = jest.fn();
    access.pay.mockImplementation(async (_, signal) => {
      await checked.promise;
      if (!signal.aborted) present();
    });
    await fireEvent.press(await view.findByText('继续支付'));
    await waitFor(() => expect(access.pay).toHaveBeenCalledTimes(1));
    await act(async () => navigation.goBack());
    await act(async () => checked.resolve());
    expect(access.restore.mock.calls[0]![0].aborted).toBe(false);
    expect(present).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/shop/products', '重试'],
    ['/api/shop/categories', '重新加载分类']
  ])('%s 断线后等用户点按，只重读失败项，下拉才一起刷新（STORE-01）', async (failed, label) => {
    const { tree, connected } = fixture({ kind: 'catalog' }, 'restored');
    const requests: string[] = [];
    connected.mockImplementation(async (url, init) => {
      prepareRequestToSend(init);
      const { pathname } = new URL(url);
      const interrupt = pathname === failed && !requests.includes(failed);
      requests.push(pathname);
      if (interrupt) throw new TypeError('Network request failed');
      return reply(shop(url));
    });
    const view = await renderStorePage(tree(), label);
    const both = ['/api/shop/categories', '/api/shop/products'];
    expect(requests.slice().sort()).toEqual(both);
    await pressTexts(view, label);
    await view.findByText('陶瓷杯');
    await waitFor(() => expect(view.queryByText(label)).toBeNull());
    expect(requests.slice(2)).toEqual([failed]);
    await fireEvent(view.getByTestId('store-products'), 'refresh');
    await waitFor(() => expect(requests.slice(3).sort()).toEqual(both));
  });

  it('商品翻页不重绘已有图片，下拉刷新才重试失败的封面', async () => {
    const { tree, connected } = fixture({ kind: 'catalog' }, 'restored');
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
    const view = await renderStorePage(tree(), '加载更多商品');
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

  it('线路切换时等待新线路就绪，返回前台后恢复失败的商品封面', async () => {
    const { tree, connected } = fixture({ kind: 'catalog' }, 'restored');
    connected.mockImplementation(catalogWithCover('https://example.com/mug.png'));
    const first = new AbortController();
    const next = new AbortController();
    const view = await render(tree({ readSignal: first.signal }));
    await fireEvent(await view.findByTestId('store-photo'), 'error', { error: 'network' });
    expect(view.queryByTestId('store-photo')).toBeNull();
    await view.rerender(tree({ readSignal: first.signal, active: false }));
    await view.rerender(tree({ readSignal: first.signal }));
    expect(view.queryByTestId('store-photo')).toBeNull();
    first.abort();
    await view.rerender(tree({ readSignal: undefined }));
    expect(view.queryByTestId('store-photo')).toBeNull();
    await view.rerender(tree({ readSignal: next.signal, active: false }));
    expect(view.queryByTestId('store-photo')).toBeNull();
    await view.rerender(tree({ readSignal: next.signal }));
    await view.findByTestId('store-photo');
    await view.rerender(tree({ readSignal: next.signal, active: false }));
    expect(view.queryByTestId('store-photo')).toBeTruthy();
    await view.rerender(tree({ readSignal: next.signal }));
    await fireEvent(await view.findByTestId('store-photo'), 'error', { error: 'network' });
    await view.rerender(tree({ readSignal: next.signal }));
    expect(view.queryByTestId('store-photo')).toBeNull();
  });

  it('公开 Imgur 封面直连失败才匿名代取一次，两次都失败等下拉刷新（STORE-01）', async () => {
    const original = Dimensions.get('window');
    try {
      Dimensions.set({ window: { ...original, width: 412, height: 873, fontScale: 1 } });
      const { tree, connected } = fixture({ kind: 'catalog' }, 'restored');
      connected.mockImplementation(catalogWithCover(publicCover));
      const view = await render(tree());
      const direct = await view.findByTestId('store-photo');
      const directSource = direct.props.source;
      expect(directSource.uri).toBe(publicCover);
      const onDirectError = direct.props.onError;
      const proxy = Promise.withResolvers<DecodedImage>();
      const load = jest.mocked(loadImage).mockClear().mockReturnValueOnce(proxy.promise);
      await fireEvent(direct, 'error', { error: 'network' });
      const { uri, headers, cacheKey } = load.mock.calls[0]![0] as typeof directSource;
      expect(uri).toBe('https://img.noobzone.ru/getimg.php?url=' + publicCover);
      expect(headers['X-WZ-Forum-Media-Source']).toBe('anonymous');
      expect(Object.keys(headers).filter((name) => /^(cookie|authorization|referer)$/i.test(name))).toEqual([]);
      expect(cacheKey).not.toBe(directSource.cacheKey);
      await act(async () => onDirectError());
      expect(view.queryByTestId('store-photo')).toBeNull();
      mockPhoto.mockClear();
      for (const layout of ['单列', '双列', '单列', '双列']) {
        await fireEvent.press(view.getByLabelText('切换为' + layout));
      }
      expect(mockPhoto).not.toHaveBeenCalledWith(uri);
      expect(load).toHaveBeenCalledTimes(1);
      expect(load.mock.calls[0]![2].aborted).toBe(false);
      await act(async () => proxy.reject(new Error('incomplete')));
      expect(view.queryByTestId('store-photo')).toBeNull();
      await fireEvent.press(view.getByLabelText('切换为单列'));
      expect(view.getByLabelText('切换为双列')).toBeTruthy();
      expect(view.queryByTestId('store-photo')).toBeNull();
      await fireEvent(view.getByTestId('store-products'), 'refresh');
      const singleColumnError = (await view.findByTestId('store-photo')).props.onError;
      await fireEvent.press(view.getByLabelText('切换为双列'));
      await act(async () => {
        onDirectError();
        singleColumnError();
      });
      expect(view.getByTestId('store-photo').props.source.uri).toBe(publicCover);
    } finally {
      await act(() => Dimensions.set({ window: original }));
    }
  });

  it.each(['/cache/cover', null])('代取成功后切列仅重用本地结果，不重复代取（缓存 %s）', async (path) => {
    const original = Dimensions.get('window');
    try {
      Dimensions.set({ window: { ...original, width: 412, height: 873, fontScale: 1 } });
      const { tree, connected } = fixture({ kind: 'catalog' }, 'restored');
      connected.mockImplementation(catalogWithCover(publicCover));
      const result = decodedImage();
      const load = jest.mocked(loadImage).mockClear().mockResolvedValueOnce(result);
      mockImage.getCachePathAsync.mockResolvedValueOnce(path);
      const view = await render(tree());
      await fireEvent(await view.findByTestId('store-photo'), 'error');
      expect(view.getByTestId('store-photo')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('切换为单列'));
      if (path) {
        const photo = view.getByTestId('store-photo');
        expect(photo.props.source.uri).toBe('file://' + path);
        await fireEvent(photo, 'error');
        await fireEvent.press(view.getByLabelText('切换为双列'));
      }
      expect(view.queryByTestId('store-photo')).toBeNull();
      expect(load).toHaveBeenCalledTimes(1);
      expect(result.release).toHaveBeenCalledTimes(1);
    } finally {
      await act(() => Dimensions.set({ window: original }));
    }
  });

  it.each(['后台', '快速切后台', '撤线', '刷新', '失焦'])(
    '代取中途%s取消旧请求，迟到结果不能覆盖新线路（STORE-01）',
    async (reason) => {
      const { tree, connected, runtime, navigation } = fixture({ kind: 'catalog' }, 'restored');
      connected.mockImplementation(catalogWithCover(publicCover));
      const first = new AbortController();
      const proxy = Promise.withResolvers<DecodedImage>();
      const load = jest.mocked(loadImage).mockClear().mockReturnValueOnce(proxy.promise);
      const view = await render(tree({ readSignal: first.signal }));
      await fireEvent(await view.findByTestId('store-photo'), 'error');
      if (reason === '后台') await view.rerender(tree({ readSignal: first.signal, active: false }));
      if (reason === '快速切后台') await backgroundRoundTrip();
      if (reason === '撤线') await act(() => first.abort());
      if (reason === '刷新') await fireEvent(view.getByTestId('store-products'), 'refresh');
      if (reason === '失焦')
        await act(() => navigation.navigate('Topic', { topic: createTestTopic('linuxdo', '456', {}) }));
      expect(load.mock.calls[0]![2].aborted).toBe(true);
      if (reason === '失焦') await act(() => navigation.goBack());
      if (reason === '后台' || reason === '失焦') {
        await view.rerender(tree({ readSignal: first.signal }));
        expect(view.queryByTestId('store-photo')).toBeNull();
      }
      await view.rerender(tree({ readSignal: runtime.readSignal }));
      await view.findByTestId('store-photo');
      const stale = decodedImage();
      await act(async () => proxy.resolve(stale));
      expect(stale.release).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(1);
      expect(view.getByTestId('store-photo').props.source.uri).toBe(publicCover);
    }
  );

  it('线路撤销或士多不在前台时，封面错误不会启动图片代理（STORE-01）', async () => {
    const load = jest.mocked(loadImage).mockClear();
    const { tree, connected } = fixture({ kind: 'product', productId: '8721' }, 'restored');
    connected.mockImplementation(async (url) =>
      reply(url.endsWith('/products/8721') ? { product: { ...product, imageUrl: publicCover } } : shop(url))
    );
    const first = new AbortController();
    const next = new AbortController();
    const view = await render(tree({ readSignal: first.signal }));
    const firstPhoto = await view.findByTestId('store-photo');
    const lateError = firstPhoto.props.onError;
    first.abort();
    await fireEvent(firstPhoto, 'error');
    expect(view.queryByTestId('store-photo')).toBeNull();
    await view.rerender(tree({ readSignal: next.signal }));
    await view.findByTestId('store-photo');
    await act(async () => lateError());
    expect(view.getByTestId('store-photo').props.source.uri).toBe(publicCover);
    await view.rerender(tree({ readSignal: next.signal, active: false }));
    await fireEvent(view.getByTestId('store-photo'), 'error');
    expect(view.queryByTestId('store-photo')).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('同一公开封面在列表、详情和大图共用缓存，商家头像和带参数地址仅留内存', async () => {
    const { tree, connected } = fixture({ kind: 'catalog' }, 'restored');
    const directOnly = [
      { ...product, id: 8722, name: '茶杯', imageUrl: publicCover + '?v=2' },
      { ...product, id: 8723, name: '杯垫', imageUrl: 'https://i.imgur.com.example/mug.png' },
      { ...product, id: 8724, name: '杯盖', imageUrl: publicCover + '#private' }
    ];
    const sellerAvatar = 'https://i.imgur.com/hKWwFrX.jpeg';
    connected.mockImplementation(async (url) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/products')) {
        return reply({
          products: [{ ...product, imageUrl: publicCover }, ...directOnly],
          pagination: page
        });
      }
      if (pathname.endsWith('/products/8721')) {
        return reply({
          product: { ...product, imageUrl: publicCover, sellerAvatar }
        });
      }
      return reply(shop(url));
    });
    const load = jest
      .mocked(loadImage)
      .mockClear()
      .mockImplementation(async () => decodedImage());
    const view = await render(tree());
    const [thumbnail, ...others] = await view.findAllByTestId('store-photo');
    expect(thumbnail.props.source.uri).toBe(publicCover);
    expect(thumbnail.props.cachePolicy).toBe('memory-disk');
    expect(others.map((image) => image.props.source.uri)).toEqual(directOnly.map(({ imageUrl }) => imageUrl));
    for (const image of others) {
      expect(image.props.cachePolicy).toBe('memory');
      await fireEvent(image, 'error');
    }
    expect(load).not.toHaveBeenCalled();
    const originalKey = thumbnail.props.source.cacheKey;
    await fireEvent(thumbnail, 'error');
    const proxyKey = (load.mock.calls[0]![0] as { cacheKey: string }).cacheKey;
    expect(proxyKey).not.toBe(originalKey);
    await fireEvent.press(view.getByTestId('store-product-8721'));
    await view.findByLabelText('查看商品大图');
    const [detail, avatar] = view.getAllByTestId('store-photo');
    expect(avatar.props.source.uri).toBe(sellerAvatar);
    expect(avatar.props.cachePolicy).toBe('memory');
    await fireEvent(avatar, 'error');
    expect(load).toHaveBeenCalledTimes(1);
    expect(detail.props.source.cacheKey).toBe(originalKey);
    expect(detail.props.cachePolicy).toBe('memory-disk');
    await fireEvent(detail, 'error');
    expect(load.mock.calls[1]![0]).toMatchObject({ cacheKey: proxyKey });
    expect(view.getByTestId('store-photo').props.source.release).toBeDefined();
    await fireEvent.press(view.getByLabelText('查看商品大图'));
    const full = () =>
      view.getAllByTestId('store-photo').find((image) => image.props.accessibilityLabel === product.name)!;
    expect(full().props.source.cacheKey).toBe(originalKey);
    expect(full().props.cachePolicy).toBe('memory-disk');
    await fireEvent(full(), 'error');
    expect(full().props.source.release).toBeDefined();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each(['商品说明', '商家网站'])('%s的外链确认随页面失活关闭', async (source) => {
    const { tree, connected } = fixture({ kind: 'product', productId: '8721' }, 'restored');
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

  it.each([
    { inStock: false, stock: 1, price: 60 },
    { inStock: false, stock: 0, price: 30 },
    { inStock: true, stock: 0, price: 30 }
  ])(
    '返回目录时同步价格与库存，保留相邻商品并允许后续刷新（STORE-01，库存 $stock，仅有货 $inStock）',
    async ({ inStock, stock, price }) => {
      const { tree, navigation, connected, searches } = fixture({ kind: 'catalog' }, 'restored');
      connected.mockImplementation(async (url) => {
        if (url.endsWith('/products/8721')) return reply({ product: { ...product, price, availableStock: stock } });
        if (url.endsWith('/restock-subscription')) return reply({ subscribed: false });
        if (new URL(url).pathname.endsWith('/products'))
          return reply({ products: [product, { ...product, id: 8722, name: '保温杯' }], pagination: page });
        return reply(shop(url));
      });
      const view = await renderStorePage(tree(), '陶瓷杯');
      if (inStock) {
        await pressLabels(view, '筛选商品');
        await fireEvent(view.getByLabelText('仅看有货'), 'valueChange', true);
        await pressLabels(view, '应用筛选');
        await view.findByText('陶瓷杯');
      }
      const reads = searches().length;
      await fireEvent.press(view.getByText('陶瓷杯'));
      await view.findByText('手感很好');
      await act(async () => navigation.goBack());
      await view.findByTestId('store-products');
      expect(view.getByText('保温杯')).toBeTruthy();
      if (inStock) expect(view.queryByText('陶瓷杯')).toBeNull();
      else {
        expect(view.getByText(stock ? '库存 1' : '已售罄')).toBeTruthy();
        if (stock) expect(view.getByText('60 LDC')).toBeTruthy();
      }
      expect(searches()).toHaveLength(reads);
      await fireEvent(view.getByTestId('store-products'), 'refresh');
      await view.findByText('陶瓷杯');
      await waitFor(() => expect(view.getAllByText('库存 3')).toHaveLength(2));
      expect(view.queryByText('60 LDC')).toBeNull();
      expect(searches()).toHaveLength(reads + 1);
      expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    }
  );

  it.each(['价格排序', '价格上限'])('仅折扣变化，回到%s目录时重读商品（STORE-01）', async (mode) => {
    const { tree, navigation, connected, searches } = fixture({ kind: 'catalog' }, 'restored');
    let updated = false;
    const latest = { ...product, discount: 1 };
    const other = { ...product, id: 8722, name: '保温杯', price: 18 };
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/products/8721')) {
        updated = true;
        return reply({ product: latest });
      }
      if (!new URL(url).pathname.endsWith('/products')) return reply(shop(url));
      const products = updated ? (mode === '价格上限' ? [other] : [other, latest]) : [{ ...product, discount: 0.5 }];
      return reply({ products, pagination: page });
    });
    const view = await renderStorePage(tree(), '15 LDC');
    if (mode === '价格上限') {
      await pressLabels(view, '筛选商品');
      await fireEvent.changeText(view.getByLabelText('最高价'), '20');
      await pressLabels(view, '应用筛选');
    } else await pressLabels(view, '价格从低到高');
    await fireEvent.press(await view.findByText('陶瓷杯'));
    await view.findByText('30 LDC');
    const reads = searches().length;
    await act(async () => navigation.goBack());
    await view.findByText('保温杯');
    expect(searches()).toHaveLength(reads + 1);
    if (mode === '价格上限') expect(view.queryByText('陶瓷杯')).toBeNull();
    else expect(view.getByText('30 LDC')).toBeTruthy();
  });

  it('目录先刷新后进入详情，较旧的在途读取晚到不能恢复已售罄商品（STORE-01）', async () => {
    const { tree, navigation, connected, searches } = fixture({ kind: 'catalog' }, 'restored');
    const earlier = Promise.withResolvers<Response>();
    const view = await renderStorePage(tree(), '陶瓷杯');
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/products/8721')) return reply({ product: { ...product, availableStock: 0 } });
      if (url.endsWith('/restock-subscription')) return reply({ subscribed: false });
      if (new URL(url).pathname.endsWith('/products')) return earlier.promise;
      return reply(shop(url));
    });
    await fireEvent(view.getByTestId('store-products'), 'refresh');
    await waitFor(() => expect(searches()).toHaveLength(2));
    await fireEvent.press(view.getByText('陶瓷杯'));
    await view.findByText('手感很好');
    await act(async () => earlier.resolve(reply({ products: [product], pagination: page })));
    await act(async () => navigation.goBack());
    await view.findByTestId('store-products');
    expect(view.getByText('已售罄')).toBeTruthy();
    expect(searches()).toHaveLength(2);
  });

  it('结算核价读到售罄，回详情和目录都不可继续兑换且零订单写入（STORE-04）', async () => {
    const { tree, navigation, connected } = fixture({ kind: 'catalog' }, 'restored');
    const refresh = Promise.withResolvers<Response>();
    let details = 0;
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/products/8721')) {
        if (++details > 2) return refresh.promise;
        return reply({ product: { ...product, availableStock: details === 1 ? 3 : 0 } });
      }
      if (url.endsWith('/restock-subscription')) return reply({ subscribed: false });
      return reply(shop(url));
    });
    const view = await renderStorePage(tree(), '陶瓷杯');
    await fireEvent.press(view.getByText('陶瓷杯'));
    await fireEvent.press(await view.findByText('立即兑换'));
    await view.findByText('已售罄');
    expect(details).toBe(2);
    await act(async () => navigation.goBack());
    await view.findByTestId('store-product-details');
    expect(view.queryByText('立即兑换')).toBeNull();
    await act(async () => refresh.resolve(reply({ product: { ...product, availableStock: 0 } })));
    await act(async () => navigation.goBack());
    await view.findByTestId('store-products');
    expect(view.getByText('已售罄')).toBeTruthy();
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('商品更新失败保留说明，重新核实价格库存前不允许兑换', async () => {
    const { tree, connected } = fixture({ kind: 'product', productId: '8721' }, 'restored');
    const view = await renderStorePage(tree(), '手感很好');
    expect(view.getByText('青色')).toBeTruthy();
    expect(view.getByText('立即兑换')).toBeTruthy();
    connected.mockImplementation(async (url) => {
      if (url.endsWith('/products/8721')) throw new TypeError('Network request failed');
      return reply(shop(url));
    });
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await view.findByText('重新加载');
    expect(view.getByText('陶瓷杯')).toBeTruthy();
    expect(view.getByText('青色')).toBeTruthy();
    expect(view.queryByText('立即兑换')).toBeNull();
    connected.mockImplementation(async (url) => reply(shop(url)));
    await pressTexts(view, '重新加载');
    await view.findByText('立即兑换');
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it.each(['切后台', '打开主题'])('%s时撤销首屏读取，快速返回后重新读取且不接收上次访问的回包', async (away) => {
    const { tree, access, connected, navigation } = fixture({ kind: 'catalog' }, 'restored');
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
    const { tree, access, connected } = fixture({ kind: 'orders' }, 'restored');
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

  it('商品说明内的搜索链接使用独立目录，不读写首页的关键词', async () => {
    const { view, navigation } = await openLinkedCatalog('杯子');
    expect(view.getByLabelText('搜索商品').props.value).toBe('mug');
    await fireEvent.press(view.getByLabelText('清空商品搜索'));
    await act(async () => navigation.goBack());
    await view.findByText('更多杯子');
    await act(async () => navigation.goBack());
    expect((await view.findByLabelText('搜索商品')).props.value).toBe('杯子');
  });

  it('入口清空链接搜索后，停用再启用并切换会话不再消费原词', async () => {
    const { tree, searches, navigation } = fixture({ kind: 'catalog', query: 'cup' }, 'restored');
    const view = await render(tree());
    await fireEvent.press(await view.findByLabelText('清空商品搜索'));
    await waitFor(() => expect(searches()).toEqual(['cup', '']));
    await view.rerender(tree({ enabled: false }));
    await view.rerender(tree({ enabled: true, sessionEpoch: 6 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['cup', '', '']);
    expect(navigation.getRootState()?.routes[0].params).not.toHaveProperty('query');
  });

  it.each([
    { transition: '核对后仍是原账号', expired: false, recheck: true, switchUser: false, sessionEpoch: 3 },
    { transition: '401 后核对原账号进入新会话', expired: true, recheck: true, switchUser: false, sessionEpoch: 4 },
    { transition: '未核对原账号进入新会话', expired: false, recheck: false, switchUser: false, sessionEpoch: 4 },
    { transition: '401 后核对换号', expired: true, recheck: true, switchUser: true, sessionEpoch: 4 },
    { transition: '直接换号', expired: false, recheck: false, switchUser: true, sessionEpoch: 4 }
  ])('$transition 时只为主动核对的原账号恢复搜索', async ({ expired, recheck, switchUser, sessionEpoch }) => {
    const { tree, access, session, searches, connected, runtime } = fixture({ kind: 'catalog' }, 'restored');
    const view = await renderStorePage(tree(), '陶瓷杯');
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
    await view.rerender(
      tree({ session: { ...runtime.session, identityTrust: 'unknown', hasConfirmedAccount: false } })
    );
    if (recheck) await pressTexts(view, '核对 L 站账号');
    expect(runtime.accountCommand).toHaveBeenCalledTimes(recheck ? 1 : 0);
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

  it('游客从主题搜索链接直接登录时仅向首次核实的身份交接查询', async () => {
    const { tree, access, session, searches } = fixture({ kind: 'catalog', query: 'termA' }, 'guest');
    const view = await render(tree());
    await pressTexts(view, '登录 L 站');
    access.restore.mockResolvedValue(session);
    const signedIn = forumSession();
    await view.rerender(tree({ session: signedIn, sessionEpoch: 4 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['termA']);
    await view.rerender(tree({ session: signedIn, sessionEpoch: 5 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['termA', '']);
  });

  it('游客从子目录发起登录只交接当前目录的搜索，返回首页不会重发', async () => {
    const { tree, access, session, fetcher, searches, navigation } = fixture({ kind: 'catalog' }, 'guest');
    fetcher.mockImplementation(productWithCatalogLink);
    const view = await render(tree());
    await pressTexts(view, '先逛逛');
    await fireEvent.press(await view.findByText('陶瓷杯'));
    await fireEvent.press(await view.findByText('更多杯子'));
    await pressTexts(view, '连接士多', '登录 L 站');
    access.restore.mockResolvedValue(session);
    await view.rerender(tree({ session: forumSession(), sessionEpoch: 4 }));
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['mug']);
    await act(async () => navigation.goBack());
    await view.findByText('手感很好');
    await act(async () => navigation.goBack());
    await view.findByText('陶瓷杯');
    expect(searches()).toEqual(['mug', '']);
  });

  it.each([
    { next: '白色杯子', transition: '同一账号重新核对' },
    { next: '', transition: '会话编号变化' },
    { next: '白色杯子', transition: '换号' },
    { next: '', transition: '退出后再登录' }
  ])('游客登录成功后修改搜索为「$next」，$transition 不再提交旧关键词', async ({ next, transition }) => {
    const { tree, access, session, searches: queries, view } = await startGuestLoginFromSearch();
    access.restore.mockResolvedValue(session);
    const signedIn = { session: forumSession(), sessionEpoch: 4 };
    await view.rerender(tree(signedIn));
    await waitFor(() => expect(queries()).toEqual(['蓝色杯子']));
    await changeCatalogSearch(view, next);
    await waitFor(() => expect(queries()).toEqual(['蓝色杯子', next]));
    if (transition === '同一账号重新核对') {
      await view.rerender(
        tree({
          ...signedIn,
          session: { ...signedIn.session, identityTrust: 'unknown', hasConfirmedAccount: false }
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

  it.each(['匿名', '未就绪', '断网后重试'])('核对 L 站账号结束且没有账号编号变化也能继续浏览（%s）', async (result) => {
    const { tree, runtime, access } = fixture({ kind: 'catalog' }, 'guest');
    const initial = createTestSiteSessionViewModel('linuxdo', { identityTrust: 'unknown' });
    const command = Promise.withResolvers<void>();
    runtime.session = initial;
    const check = jest.fn(async () => command.promise);
    if (result === '断网后重试') check.mockResolvedValueOnce(undefined);
    runtime.accountCommand = check;
    const view = await renderStorePage(tree(), '核对 L 站账号');
    await pressLabels(view, '核对 L 站账号');
    if (result === '断网后重试') {
      await view.rerender(tree({ session: { ...initial, lastError: '无法联网' } }));
      await pressLabels(view, '核对 L 站账号');
      await view.rerender(tree({ session: { ...initial, isVerifying: true } }));
    }
    expect(view.getByText('正在核对士多账号')).toBeTruthy();
    if (result !== '未就绪') await view.rerender(tree({ session: forumSession(false) }));
    await act(async () => command.resolve());
    expect(view.queryByText('正在核对士多账号')).toBeNull();
    expect(view.getByLabelText(result === '未就绪' ? '核对 L 站账号' : '登录 L 站')).toBeEnabled();
    await pressLabels(view, '先逛逛');
    await view.findByText('陶瓷杯');
    expect(access.restore).not.toHaveBeenCalled();
    expect(access.connect).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(result === '断网后重试' ? 2 : 1);
  });

  it('同一账号选择游客后重进不再等待授权恢复，主动连接后恢复核对', async () => {
    const { tree, navigation, access, session } = fixture({ kind: 'catalog' });
    const view = await renderStorePage(tree(), '先逛逛');
    await pressTexts(view, '先逛逛');
    const reopen = (key: string) => reopenStore(navigation, key, { kind: 'product', productId: '8721' });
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

  it.each(['8721', 'aaaaaaaa-1111-4111-8111-111111111111'])(
    '收藏页取消后重新打开商品 %s，核对完成前禁用旧动作（STORE-03）',
    async (listingId) => {
      const { tree, connected, navigation } = fixture({ kind: 'catalog' }, 'restored');
      const detail = Promise.withResolvers<Response>();
      const writes: string[] = [];
      connected.mockImplementation(async (url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/products')) return reply({ products: [{ ...product, id: listingId }], pagination: page });
        if (path.endsWith('/products/' + listingId))
          return writes.length ? detail.promise : reply({ product: { ...product, isFavorited: true } });
        if (path.endsWith('/favorites'))
          return reply({
            products: writes.length ? [] : [product],
            pagination: { ...page, total: writes.length ? 0 : 1 }
          });
        if (path.endsWith('/products/8721/favorite')) {
          writes.push(init?.method ?? '');
          return reply({});
        }
        return reply(shop(url));
      });
      const view = await render(tree());
      await fireEvent.press(await view.findByText('陶瓷杯'));
      expect(await view.findByLabelText('取消收藏')).toBeEnabled();
      await act(async () => navigation.goBack());
      await fireEvent.press(await view.findByLabelText('我的士多'));
      await fireEvent.press(await view.findByLabelText('我的收藏'));
      await fireEvent.press(await view.findByLabelText('取消收藏 陶瓷杯'));
      await pressLabels(view, '取消收藏');
      await view.findByText('还没有收藏商品');
      await act(async () => navigation.goBack());
      await act(async () => navigation.goBack());
      await fireEvent.press(await view.findByText('陶瓷杯'));
      expect(await view.findByLabelText('取消收藏')).toBeDisabled();
      await act(async () => detail.resolve(reply({ product })));
      expect(await view.findByLabelText('收藏')).toBeEnabled();
      expect(writes).toEqual(['DELETE']);
    }
  );
  it('换买家后不允许沿用旧的断开确认（STORE-02）', async () => {
    const { tree, access, session, changeBuyer } = fixture({ kind: 'personal' }, 'restored');
    const view = await renderStorePage(tree(), '@alice');
    await pressLabels(view, '断开连接');
    expect(view.getByLabelText('断开')).toBeTruthy();
    await view.rerender(changeBuyer({ ...session, uid: '56', username: 'bob' }, 4));
    await view.findByText('@bob');
    expect(view.queryByLabelText('断开')).toBeNull();
    expect(access.disconnect).not.toHaveBeenCalled();
    await pressLabels(view, '断开连接', '断开');
    await view.findByText('尚未连接士多');
    expect(access.disconnect).toHaveBeenCalledTimes(1);
  });

  it('旧买家领取优惠券后换号，迟到的回执不影响新买家（STORE-03）', async () => {
    const { tree, session, connected, changeBuyer, runtime } = fixture({ kind: 'coupon', token: 'sample' }, 'restored');
    const response = Promise.withResolvers<Response>();
    const claim = jest.fn<Fetcher>(async (_, init) => {
      prepareRequestToSend(init);
      return response.promise;
    });
    const campaign = { id: 6, name: '优惠', state: 'active', claimed: false, claimable: true };
    connected.mockImplementation(async (url, init) => {
      if (url.endsWith('/coupons/sample')) return reply(campaign);
      if (url.endsWith('/coupons/sample/claim')) return claim(url, init);
      return reply(shop(url));
    });
    const bob = jest.fn<Fetcher>(async () => reply({ ...campaign, name: '新买家的优惠' }));
    const view = await render(tree());
    await waitFor(() => expect(view.getByLabelText('领取优惠券')).toBeEnabled());
    await pressLabels(view, '领取优惠券', '领取优惠券');
    await waitFor(() => expect(claim).toHaveBeenCalledTimes(1));
    await view.rerender(changeBuyer({ ...session, uid: '56', username: 'bob', fetcher: bob }, 4));
    await view.findByText('新买家的优惠');
    expect(claim.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () =>
      response.resolve(reply({ alreadyClaimed: false, claim: { id: 9, status: 'available' }, campaign }))
    );
    expect(view.getByLabelText('领取优惠券')).toBeEnabled();
    expect(view.queryByText('已领取')).toBeNull();
    expect(bob.mock.calls.map(([url, init]) => [init?.method, new URL(url).pathname])).toEqual([
      ['GET', '/api/shop/coupons/sample']
    ]);
    expect(runtime.notify).not.toHaveBeenCalled();
  });

  it.each(['离开', '网络中断'])('发出前%s无需回查补货状态（STORE-03）', async (reason) => {
    const { tree, connected, runtime } = fixture({ kind: 'product', productId: '8721' }, 'restored');
    const ready = Promise.withResolvers<void>();
    const send = jest.fn();
    let reads = 0;
    connected.mockImplementation(async (url, init) => {
      if (url.endsWith('/products/8721'))
        return reply({ product: { ...product, product_type: 'cdk', availableStock: 0 } });
      if (url.endsWith('/restock-subscription')) {
        if (init?.method === 'POST') {
          await ready.promise;
          prepareRequestToSend(init);
          send();
        } else ++reads;
        return reply({ subscribed: false });
      }
      return reply(shop(url));
    });
    const view = await render(tree());
    await waitFor(() => expect(view.getByLabelText('到货提醒')).toBeEnabled());
    await pressLabels(view, '到货提醒');
    expect(connected.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true);
    if (reason === '离开') await backgroundRoundTrip();
    await act(async () => {
      if (reason === '离开') ready.resolve();
      else ready.reject(new Error('offline'));
    });
    expect(send).not.toHaveBeenCalled();
    expect(reads).toBe(1);
    expect(runtime.notify).toHaveBeenCalledTimes(reason === '离开' ? 0 : 1);
    expect(view.getByLabelText('到货提醒')).toBeEnabled();
  });

  it.each([
    ...casePairs(['到货提醒', '领取优惠券', '标记已读'], ['后台', '批量前后台']),
    ['收藏', '后台'],
    ['取消收藏', '批量前后台']
  ] as const)('%s 已发出，%s打断回执后只回查一次（STORE-03）', async (label, timing) => {
    const target: StoreEntry =
      label === '领取优惠券'
        ? { kind: 'coupon', token: 'sample' }
        : label === '标记已读'
          ? { kind: 'messages' }
          : { kind: 'product', productId: '8721' };
    const { tree, connected, runtime } = fixture(target, 'restored');
    const pending = Promise.withResolvers<Response>();
    const writes: string[] = [];
    const reads: string[] = [];
    connected.mockImplementation(async (url, init) => {
      const path = new URL(url).pathname.replace('/api/shop', '');
      if (init?.method === 'POST' || init?.method === 'DELETE') {
        prepareRequestToSend(init);
        writes.push(init.method + ' ' + path);
        return pending.promise;
      }
      const applied = writes.length > 0;
      if (applied) reads.push(path);
      if (path === '/products/8721')
        return reply({
          product: {
            ...product,
            ...(label === '到货提醒' && { product_type: 'cdk', availableStock: 0 }),
            isFavorited: label === '取消收藏' ? !applied : applied
          }
        });
      if (path.endsWith('/restock-subscription')) return reply({ subscribed: applied });
      if (path === '/coupons/sample')
        return reply({ id: 6, name: '优惠', state: 'active', claimed: applied, claimable: !applied });
      if (path === '/messages/system')
        return reply({ messages: [{ id: 5, title: '进度', isRead: applied }], pagination: page });
      return reply(shop(url));
    });
    const view = await render(tree());
    await waitFor(() => expect(view.getByLabelText(label)).toBeEnabled());
    await pressLabels(view, label);
    await waitFor(() => expect(writes).toHaveLength(1));
    if (label === '收藏') expect(writes).toEqual(['POST /products/8721/favorite']);
    if (label === '取消收藏') expect(writes).toEqual(['DELETE /products/8721/favorite']);
    if (timing === '批量前后台') await backgroundRoundTrip();
    else {
      await view.rerender(tree({ active: false }));
      expect(reads).toEqual([]);
      await view.rerender(tree());
    }
    await act(async () => pending.resolve(reply({})));
    const refreshed =
      label === '领取优惠券'
        ? '/coupons/sample'
        : label === '标记已读'
          ? '/messages/system'
          : label === '到货提醒'
            ? '/products/8721/restock-subscription'
            : '/products/8721';
    expect(reads.filter((path) => path === refreshed)).toHaveLength(1);
    if (label === '到货提醒') expect(await view.findByLabelText('已订阅补货提醒')).toBeDisabled();
    else if (label === '领取优惠券') await view.findByText('已领取');
    else if (label === '标记已读') {
      await view.findByText('进度');
      await waitFor(() => expect(view.queryByLabelText(label)).toBeNull());
    } else await view.findByLabelText(label === '收藏' ? '取消收藏' : '收藏');
    expect(writes).toHaveLength(1);
    expect(runtime.notify).not.toHaveBeenCalled();
  });

  it.each([true, false])('收藏与补货只在点击后各发一次，以重新查询的状态为准（%s）', async (confirmed) => {
    const { tree, connected } = fixture({ kind: 'product', productId: '8721' }, 'restored');
    const item = '/api/shop/products/8721';
    const requests: string[] = [];
    connected.mockImplementation(async (url, init) => {
      const path = new URL(url).pathname;
      requests.push(`${init?.method} ${path}`);
      if (path === item + '/favorite') return reply({});
      if (path === item + '/restock-subscription') {
        const subscribed = init?.method === 'POST' || (confirmed && requests.includes('POST ' + path));
        return reply({ subscribed });
      }
      if (path === item)
        return reply({
          product: {
            ...product,
            product_type: 'cdk',
            availableStock: 0,
            isFavorited: confirmed && requests.includes('POST ' + item + '/favorite')
          }
        });
      return reply(shop(url));
    });
    const view = await renderStorePage(tree(), '到货提醒');
    await waitFor(() => expect(view.getByLabelText('到货提醒')).toBeEnabled());
    expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
    requests.length = 0;
    await pressTexts(view, '收藏');
    await waitFor(() => expect(view.getByLabelText(confirmed ? '取消收藏' : '收藏')).toBeEnabled());
    expect(requests).toEqual(['POST ' + item + '/favorite', 'GET ' + item]);
    await pressTexts(view, '到货提醒');
    if (confirmed) expect(await view.findByText('已订阅补货提醒')).toBeTruthy();
    else await waitFor(() => expect(view.getByLabelText('到货提醒')).toBeEnabled());
    expect(requests).toEqual([
      'POST ' + item + '/favorite',
      'GET ' + item,
      'POST ' + item + '/restock-subscription',
      'GET ' + item + '/restock-subscription'
    ]);
  });
  it.each(['首次进入', '游客收藏'])('%s时连接需要同意条款，成功后只读商品，不重放动作', async (entry) => {
    const { tree, access, connected, fetcher } = fixture({ kind: 'product', productId: '8721' });
    const view = await render(tree());
    if (entry === '游客收藏') {
      await pressTexts(view, '先逛逛');
      await fireEvent.press(await view.findByLabelText('收藏'));
    }
    await fireEvent.press(await view.findByText('使用 L 站账号连接'));
    expect(access.connect).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('checkbox', { name: '我已阅读并同意' }));
    await pressTexts(view, '使用 L 站账号连接');
    expect(await view.findByText('立即兑换')).toBeTruthy();
    expect(view.getByLabelText('收藏')).toBeEnabled();
    expect(access.connect).toHaveBeenCalledTimes(1);
    expect(connected.mock.calls.some(([url]) => url.endsWith('/products/8721'))).toBe(true);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(connected.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(access.pay).not.toHaveBeenCalled();
  });

  it('同一账号进入新会话时立即撤销旧页面，忽略迟到的旧授权', async () => {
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
  it('换号后先恢复新账号，迟到的原账号授权不能覆盖新会话', async () => {
    const { tree, access, session, runtime } = fixture({ kind: 'personal' });
    const pending = Promise.withResolvers<StoreSession>();
    access.restore
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...session, uid: '56', username: 'bob' });
    const view = await render(tree());
    await waitFor(() => expect(access.restore).toHaveBeenCalledTimes(1));
    await view.rerender(
      tree({
        sessionEpoch: runtime.sessionEpoch + 1,
        session: { ...runtime.session, currentUser: testForumUser('linuxdo', 'bob', 'bob') }
      })
    );
    await view.findByText('@bob');
    expect(access.restore.mock.calls[0][0].aborted).toBe(true);
    await act(async () => pending.resolve(session));
    expect(view.getByText('@bob')).toBeTruthy();
    expect(view.queryByText('@alice')).toBeNull();
    expect(access.restore).toHaveBeenCalledTimes(2);
  });
  it('士多 401 移除私有查询，只提示重新连接，不更改论坛账号', async () => {
    const { tree, access, connected, runtime, client } = fixture({ kind: 'product', productId: '8721' }, 'restored');
    connected.mockImplementation(async (url) =>
      new URL(url).pathname === '/api/shop/products/8721'
        ? reply({ product: { ...product, isFavorited: true } })
        : reply(shop(url))
    );
    const view = await renderStorePage(tree(), '手感很好');
    expect(view.getByLabelText('取消收藏')).toBeEnabled();
    const status = client.getQueryData(storeSystemStatusKey);
    expect(status).toBeDefined();
    // The guest page may immediately cache the same product and comments under a new account scope.
    const privateQueries = client.getQueriesData({}).filter(([, data]) => data !== status);
    const loaded = JSON.stringify(privateQueries.map(([, data]) => data));
    expect(loaded).toContain(product.name);
    expect(loaded).toContain('手感很好');
    connected.mockImplementation(async (url) =>
      new URL(url).pathname === '/api/shop/products/8721' ? reply({}, 401) : reply(shop(url))
    );
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await waitFor(() => expect(access.disconnect).toHaveBeenCalledTimes(1));
    expect(await view.findByText('使用 L 站账号连接')).toBeTruthy();
    expect(view.queryByLabelText('取消收藏')).toBeNull();
    for (const [key] of privateQueries) expect(client.getQueryState(key)).toBeUndefined();
    expect(client.getQueryData(storeSystemStatusKey)).toEqual(status);
    expect(runtime.accountCommand).not.toHaveBeenCalled();
  });
  it('停用 linux.do 时不开始恢复、读取或连接', async () => {
    const { tree, fetcher, access } = fixture({ kind: 'catalog' });
    await render(tree({ enabled: false }));
    expect(fetcher).not.toHaveBeenCalled();
    expect(access.restore).not.toHaveBeenCalled();
    expect(access.connect).not.toHaveBeenCalled();
  });
});
