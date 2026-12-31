import { linuxDoSnapshot, confirmFixtureAccounts, loginRuntimeDefaults } from './loginRuntimeFixture';
import { backgroundRoundTrip } from './testAccountNavigation';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NavigationContainer, StackActions } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { InfiniteData } from '@tanstack/react-query';
import type { StorePage } from '@/domain/store/catalog';
import type { StoreOrder } from '@/domain/store/commerce';
import { navigationRef, pushTopicRoute } from '@/app/appNavigation';
import { parseTopicOpenLink } from '@/domain/forum/links';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import { parseStoreLink, type StoreEntry } from '@/domain/store/store';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { StoreRoute } from '@/features/store/StoreRoute';
import { StoreRouteRuntimeProvider } from '@/features/store/StoreRouteRuntime';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { loadAccountSessionSnapshot, saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { StoreAccessError } from '@/sources/storeAuthorization';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { actStart } from '../../helpers/actAndWait';
import { confirmedSessionSnapshot } from '../../helpers/accountSessions';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor } from '../render';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';

jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({ defaultTestID: 'reading-webview' })
);
jest.mock('../../../src/features/account/linuxDoLoginInitialization', () => ({
  ...jest.requireActual<typeof import('../../../src/features/account/linuxDoLoginInitialization')>(
    '../../../src/features/account/linuxDoLoginInitialization'
  ),
  waitForLinuxDoLoginInitialization: async () => true
}));
jest.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: async (bytes: number) => 'c'.repeat(bytes * 2)
}));
jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  setLinuxDoMediaRecheck: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async () => ({ status: 'ok', header: 'test-session=fixture' }))
}));

const connect =
  'https://connect.linux.do/oauth2/authorize?client_id=test&state=test&response_type=code&redirect_uri=https%3A%2F%2Fapi1.ldcstore.com%2Fapi%2Fauth%2Fcallback';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const callback = 'https://ldcstore.com/auth/callback#ldsp_oauth=' + encode({ c: 'a'.repeat(43), s: 'test', exp: 1 });
const payment = 'https://credit.linux.do/checkout';
const shop = 'https://api2.ldcstore.com/api/shop/';
const user = { id: '7', site: 'linux.do' };
const token = [
  encode({ alg: 'HS256' }),
  encode({ ...user, exp: Math.floor(Date.now() / 1000) + 3600 }),
  'fixture'
].join('.');
const envelope = (data: unknown) => Response.json({ success: true, data });
const forumUser = () => Response.json({ current_user: { id: 7, username: 'alice' } });
const Stack = createNativeStackNavigator<RootStackParamList>();
const order = {
  orderNo: 'O1',
  productType: 'normal',
  productName: '陶瓷杯',
  status: 'pending',
  amount: 30,
  paymentUrl: payment
};
const pagination = { page: 1, total: 1, totalPages: 1 };

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('account-session.migration.v1', '1');
  jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
  jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
  jest.spyOn(SecureStore, 'deleteItemAsync').mockResolvedValue(undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

async function mount(
  beforeRequest?: () => Promise<void>,
  readCurrentNetworkProxyStatus?: () => CurrentNetworkProxyStatus,
  initialAccount: 'confirmed' | 'restored' = 'confirmed'
) {
  const controller = new AbortController();
  const currentUser = jest.fn(async () => forumUser());
  const readOrder = jest.fn(async () => envelope({ order }));
  const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url) => {
    if (url === 'https://linux.do/session/current.json') return currentUser();
    if (url === 'https://credit.linux.do/api/v1/oauth/user-info')
      return Response.json({
        error_msg: '',
        data: { id: '7', username: 'alice', available_balance: '5', pending_balance: '0' }
      });
    if (url.startsWith('https://api1.ldcstore.com/api/auth/init?'))
      return envelope({ auth_url: connect, state: 'test' });
    if (url === shop + 'auth/exchange') return envelope({ token, user });
    if (url === shop + 'auth/verify') return envelope({ authenticated: true, user });
    const path = url.split('?')[0];
    if (path === shop + 'system-status')
      return envelope({
        mode: 'normal',
        features: { publicBrowse: true, productListRead: true, orderRead: true, orderPayment: true }
      });
    if (path === shop + 'categories') return envelope({ categories: [] });
    if (path === shop + 'products') return envelope({ products: [], pagination: { ...pagination, total: 0 } });
    if (path === shop + 'orders') return envelope({ orders: [order], pagination });
    if (path === shop + 'orders/O1') return readOrder();
    if (path === shop + 'orders/O1/payment-url') return envelope({ paymentUrl: payment });
    throw new Error('unexpected request');
  });
  const notify = jest.fn();
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  if (initialAccount === 'restored') appQueryClient.clear();
  let runtime!: ReturnType<typeof useAccountRuntime>;
  function Harness({
    blocked,
    active = true,
    enabled = true,
    target
  }: {
    blocked?: boolean;
    active?: boolean;
    enabled?: boolean;
    target?: StoreEntry;
  }) {
    runtime = useAccountRuntime({
      ...loginRuntimeDefaults(),
      appActive: active,
      ...(beforeRequest && { beforeRequest }),
      ...(readCurrentNetworkProxyStatus && { readCurrentNetworkProxyStatus }),
      isMoreSectionActive: () => true,
      isAccountCenterFocused: () => false,
      visibleContentSources: enabled ? ['linuxdo'] : [],
      fetcher,
      notify,
      webViewBlockMessage: blocked ? '网络未就绪' : ''
    });
    return (
      <>
        {runtime.hosts.element}
        <AppDialogHost />
        {target && (
          <StoreRouteRuntimeProvider
            value={{
              active,
              enabled,
              session: runtime.read.accountSessionViewModels.linuxdo,
              sessionEpoch: runtime.read.forumSessionEpochs.linuxdo,
              access: runtime.center.store,
              readSignal: undefined,
              fetcher,
              notify,
              accountCommand: runtime.center.handleAccountCenterCommand
            }}
          >
            <NavigationContainer ref={navigationRef}>
              <Stack.Navigator screenOptions={{ headerShown: false }}>
                <Stack.Screen
                  name="LinuxDoStore"
                  component={StoreRoute}
                  initialParams={target}
                  options={{ freezeOnBlur: false }}
                />
                <Stack.Screen name="Topic">{() => null}</Stack.Screen>
              </Stack.Navigator>
            </NavigationContainer>
          </StoreRouteRuntimeProvider>
        )}
      </>
    );
  }
  const view = await settleLocalIdentityRestore('linuxdo', () => render(<Harness />, { wrapper: QueryTestWrapper }));
  await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
  if (initialAccount === 'confirmed') await confirmFixtureAccounts(() => runtime, 'linuxdo');
  return {
    access: runtime.center.store,
    runtime: () => runtime,
    controller,
    fetcher,
    currentUser,
    readOrder,
    notify,
    view,
    show: (target?: StoreEntry, active = true) => view.rerender(<Harness target={target} active={active} />),
    disable: () => view.rerender(<Harness enabled={false} />),
    block: () => view.rerender(<Harness blocked />)
  };
}

async function openStoreConnect({ show, view }: Awaited<ReturnType<typeof mount>>) {
  await show({ kind: 'personal' });
  await fireEvent.press(await view.findByRole('checkbox', { name: '我已阅读并同意' }));
  await fireEvent.press(view.getByText('使用 L 站账号连接'));
  return view.findByTestId('store-connect-webview');
}

async function openLinkedTopic() {
  const target = parseTopicOpenLink(
    'exp+wz-android://open-topic?url=' + encodeURIComponent('https://linux.do/t/topic/456')
  );
  await act(async () => expect(pushTopicRoute(target!)).toBe(true));
  expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
}

async function replaceConnectWithReading() {
  const app = await mount();
  await openStoreConnect(app);
  const resume = jest.fn(async () => 'completed' as const);
  await act(async () => {
    expect(
      await app.runtime().hosts.showLinuxDoVerification('读取需要验证', {
        queryKey: ['store-recovery'],
        isCurrent: () => true,
        resume
      })
    ).toBe(true);
  });
  await app.view.findByTestId('reading-webview');
  return { ...app, resume };
}

describe('LD store windows', () => {
  it('checks the restored forum account before offering store authorization (STORE-02)', async () => {
    const { runtime, show, view, currentUser, fetcher } = await mount(undefined, undefined, 'restored');
    await show({ kind: 'personal' });
    const check = await view.findByText('核对 L 站账号');
    expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
      currentUser: { username: 'alice' },
      identityTrust: 'unknown',
      hasConfirmedAccount: false
    });
    expect(currentUser).not.toHaveBeenCalled();
    expect(view.queryByRole('checkbox')).toBeNull();

    currentUser.mockImplementation(async () => Response.json({ current_user: { id: 8, username: 'bob' } }));
    await fireEvent.press(check);
    await view.findByText(/使用 L 站账号 @bob/);
    expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true);
    expect(view.getByRole('checkbox', { name: '我已阅读并同意' })).not.toBeChecked();
    expect(view.getByText('使用 L 站账号连接')).toBeDisabled();
    expect(fetcher.mock.calls.some(([url]) => url.includes('/auth/') || url.includes('/orders'))).toBe(false);
    expect(view.queryByTestId('store-connect-webview')).toBeNull();
  });

  it.each([
    { pending: false, disconnect: false },
    { pending: false, disconnect: true },
    { pending: true, disconnect: false },
    { pending: true, disconnect: true }
  ])(
    'returns to orders after opening another store from a topic (restore pending $pending, disconnect $disconnect)',
    async ({ pending, disconnect }) => {
      const { view, show, fetcher, currentUser } = await mount();
      const firstCheck = Promise.withResolvers<Response>();
      const credential = jest.mocked(SecureStore.getItemAsync);
      if (pending) currentUser.mockImplementationOnce(() => firstCheck.promise);
      else credential.mockResolvedValueOnce(token);
      const checks = currentUser.mock.calls.length;
      await show({ kind: 'catalog' });
      await fireEvent.press(await view.findByLabelText('我的订单'));
      if (pending) await waitFor(() => expect(currentUser).toHaveBeenCalledTimes(checks + 1));
      else await view.findByText('陶瓷杯');
      await openLinkedTopic();

      credential.mockResolvedValueOnce(token);
      const destination = parseStoreLink('https://ldcstore.com/');
      await act(async () => navigationRef.dispatch(StackActions.push('LinuxDoStore', destination)));
      await fireEvent.press(await view.findByLabelText('我的士多'));
      await view.findByText('@alice');
      if (pending) await act(async () => firstCheck.resolve(forumUser()));
      if (disconnect) {
        credential.mockResolvedValueOnce(token);
        await fireEvent.press(view.getByText('断开连接'));
        await fireEvent.press(await view.findByText('断开'));
        await view.findByText('尚未连接士多');
      }
      await act(async () => navigationRef.goBack());
      await act(async () => navigationRef.goBack());
      expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
      if (!disconnect) credential.mockResolvedValueOnce(token);
      await act(async () => navigationRef.goBack());
      if (disconnect) {
        await view.findByText('连接士多后即可查看我的订单');
        expect(view.queryByText('陶瓷杯')).toBeNull();
        expect(view.queryByText('连接 LD 士多')).toBeNull();
      } else {
        await fireEvent.press(await view.findByText('陶瓷杯'));
        await view.findByText('继续支付');
      }
      expect(fetcher.mock.calls.filter(([url]) => url === shop + 'auth/verify')).toHaveLength(
        1 + Number(!pending) + Number(!disconnect)
      );
      expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    }
  );

  it.each(['linked topic', 'background', 'batched background'])(
    'does not reopen a pending Connect when returning from %s',
    async (exit) => {
      const { view, show, currentUser, fetcher } = await mount();
      await show({ kind: 'personal' });
      await fireEvent.press(await view.findByRole('checkbox', { name: '我已阅读并同意' }));
      const identity = Promise.withResolvers<Response>();
      currentUser.mockImplementationOnce(() => identity.promise);
      const checks = currentUser.mock.calls.length;
      await fireEvent.press(view.getByText('使用 L 站账号连接'));
      await waitFor(() => expect(currentUser).toHaveBeenCalledTimes(checks + 1));
      if (exit === 'linked topic') {
        await openLinkedTopic();
        await act(async () => navigationRef.goBack());
      } else if (exit === 'background') {
        await show({ kind: 'personal' }, false);
        await show({ kind: 'personal' });
      } else await backgroundRoundTrip();
      await act(async () => identity.resolve(forumUser()));
      expect(fetcher.mock.calls.some(([url]) => url.includes('/auth/init?'))).toBe(false);
      expect(view.queryByTestId('store-connect-webview', { includeHiddenElements: true })).toBeNull();
      await view.findByText('连接士多');
    }
  );

  it('lets reading verification take over Connect without an error or a second modal', async () => {
    const { view, notify, resume } = await replaceConnectWithReading();
    expect(notify).not.toHaveBeenCalledWith('请稍后重新连接 LD 士多');
    expect(view.queryByText('连接 LD 士多', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByText('检测并继续'));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    await fireEvent.press(await view.findByText('连接士多'));
    await view.findByText('使用 L 站账号连接');
  });

  it.each(['Connect', 'restore'] as const)('keeps the account switch notice when %s is canceled', async (step) => {
    const app = await mount();
    const { notify, view, currentUser, runtime, fetcher } = app;
    const bob = () => Response.json({ current_user: { id: 8, username: 'bob' } });
    if (step === 'Connect') {
      const page = await openStoreConnect(app);
      currentUser.mockImplementation(async () => bob());
      await act(async () => {
        page.props.onMainFrameLoadStart({ nativeEvent: { url: callback } });
      });
    } else {
      await act(async () => void runtime().center.linuxDoCredit.connectSilently());
      await view.findByTestId('linuxdo-credit-silent-webview', { includeHiddenElements: true });
      const check = Promise.withResolvers<Response>();
      currentUser.mockImplementationOnce(() => check.promise).mockImplementation(async () => bob());
      await act(async () => runtime().hosts.closePanels());
      await app.show({ kind: 'personal' });
      await view.findByText('正在核对士多账号');
      await act(async () => check.resolve(bob()));
    }
    await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob'));
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('已切换为'));
    expect(notify).not.toHaveBeenCalledWith('请稍后重新连接 LD 士多');
    expect(fetcher.mock.calls.some(([url]) => url === shop + 'auth/exchange')).toBe(false);
  });

  async function startReadingHandoff(action: 'check' | 'close') {
    const app = await replaceConnectWithReading();
    const { show, view, currentUser } = app;
    await show();
    const release = Promise.withResolvers<void>();
    const barrier = jest.mocked(setLinuxDoCookieResponseBarrier);
    barrier.mockClear();
    barrier.mockImplementationOnce(() => release.promise);
    const checks = currentUser.mock.calls.length;
    await fireEvent.press(action === 'close' ? view.getByLabelText('关闭') : view.getByText('检测并继续'));
    await waitFor(() => expect(barrier.mock.calls.at(-1)?.[0]).toBe(false));
    jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(token);
    await show({ kind: 'personal' });
    expect(currentUser).toHaveBeenCalledTimes(checks);
    return { ...app, checks, release };
  }

  it('waits for the reading handoff before restoring the replaced store', async () => {
    const { view, release, notify, resume, runtime } = await startReadingHandoff('check');
    expect(notify).not.toHaveBeenCalledWith('请先确认当前 L 站登录状态');
    expect(view.queryByText('连接 LD 士多')).toBeNull();
    await view.findByText('正在核对士多账号');
    await act(async () => release.resolve());
    await view.findByText('@alice');
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('offers a recheck if cookie release fails during the reading handoff', async () => {
    const { view, release, runtime, resume } = await startReadingHandoff('check');
    await act(async () => release.reject(new Error('release failed')));
    await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false));
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('blocked');
    await act(async () => runtime().hosts.closePanels());
    await fireEvent.press(await view.findByText('核对 L 站账号'));
    await view.findByText('@alice');
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(['background', 'batched background'])(
    'cancels Connect preparation on %s without mounting or probing the forum',
    async (exit) => {
      const ready = Promise.withResolvers<void>();
      const { access, controller, runtime, show, currentUser, view } = await mount(() => ready.promise);
      const ticket = await runtime().write.ensureWritableSession('linuxdo');
      const { pending } = await actStart(() => access.connect(controller.signal).catch((error: unknown) => error));
      await waitFor(() => expect(runtime().hosts.surfaces.linuxdo).toBe(true));
      if (exit === 'batched background') await backgroundRoundTrip();
      else await show(undefined, false);
      await act(async () => ready.resolve());
      expect(view.queryByTestId('store-connect-webview', { includeHiddenElements: true })).toBeNull();
      await expect(pending).resolves.toBeNull();
      expect(currentUser).toHaveBeenCalledTimes(1);
      expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(true);
      await show();
      expect(view.queryByTestId('store-connect-webview')).toBeNull();
    }
  );

  it.each(['online', 'offline', 'background redirect', 'background error'] as const)(
    'checks the original order only after the forum handoff succeeds (cashier exit: %s)',
    async (exit) => {
      const { currentUser, readOrder, show, view, runtime } = await mount();
      jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(token);
      const orders = { kind: 'orders' } as const;
      await show(orders);
      await fireEvent.press(await view.findByText('陶瓷杯'));
      await fireEvent.press(await view.findByText('继续支付'));
      const page = await view.findByTestId('store-payment-webview');
      const hasOrderList = () =>
        appQueryClient
          .getQueriesData<InfiniteData<StorePage<StoreOrder>>>({ queryKey: forumQueryKeys.source('linuxdo') })
          .some(([, data]) => data?.pages?.some((page) => page.items?.some((item) => item.orderNo === order.orderNo)));
      expect(hasOrderList()).toBe(true);
      const readsBeforeClose = readOrder.mock.calls.length;
      const handoff = Promise.withResolvers<Response>();
      const checks = currentUser.mock.calls.length;
      currentUser.mockImplementationOnce(() => handoff.promise);
      const background = exit === 'background redirect' || exit === 'background error';
      if (!background) await fireEvent.press(view.getByLabelText('返回查单'));
      else {
        await show(orders, false);
        if (exit === 'background redirect')
          await fireEvent(page, 'loadStart', {
            nativeEvent: { url: 'https://ldcstore.com/pay/signal?result=success' }
          });
        else await fireEvent(page, 'error', { nativeEvent: { url: payment, code: -11, description: 'SSL error' } });
      }
      await waitFor(() => expect(currentUser).toHaveBeenCalledTimes(checks + 1));
      expect(hasOrderList()).toBe(true);
      expect(view.queryByText('连接 LD 士多')).toBeNull();
      expect(view.queryByText('核对 L 站账号')).toBeNull();
      expect(readOrder).toHaveBeenCalledTimes(readsBeforeClose);
      if (exit === 'online') {
        await act(async () => handoff.resolve(forumUser()));
        await view.findByText(/请先核对支付状态/);
        expect(readOrder).toHaveBeenCalledTimes(readsBeforeClose + 1);
        expect(hasOrderList()).toBe(true);
        return;
      }
      await act(async () => handoff.reject(new Error('offline')));
      await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false));
      if (background) await show(orders);
      expect(hasOrderList()).toBe(false);
      expect(view.queryByText('刷新订单')).toBeNull();
      expect(readOrder).toHaveBeenCalledTimes(readsBeforeClose);
      const retry = Promise.withResolvers<Response>();
      currentUser.mockImplementationOnce(() => retry.promise);
      await fireEvent.press(await view.findByText('核对 L 站账号'));
      await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.isVerifying).toBe(true));
      expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false);
      expect(readOrder).toHaveBeenCalledTimes(readsBeforeClose);
      await act(async () => retry.resolve(forumUser()));
      await view.findByText('继续支付');
      expect(readOrder).toHaveBeenCalledTimes(readsBeforeClose + 1);
      expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true);
      expect(view.queryByText('连接 LD 士多')).toBeNull();
      expect(view.queryByTestId('store-payment-webview')).toBeNull();
    }
  );

  it.each(['credit', 'packet'] as const)(
    'waits for the closing %s document before restoring the store',
    async (source) => {
      const { runtime, show, currentUser, view, fetcher, notify } = await mount();
      const check = Promise.withResolvers<Response>();
      const grant =
        source === 'packet' ? await act(async () => runtime().hosts.beginLinuxDoPacketAuthorization()) : null;
      if (source === 'credit') {
        await act(async () => void runtime().center.linuxDoCredit.connectSilently());
        await view.findByTestId('linuxdo-credit-silent-webview', { includeHiddenElements: true });
      } else await grant!.ready;
      currentUser.mockImplementationOnce(() => check.promise);
      jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(token);
      await act(async () => {
        if (grant) void grant.close('navigation-away');
        else runtime().hosts.closePanels();
      });
      await show({ kind: 'catalog' });
      await waitFor(() => expect(currentUser).toHaveBeenCalledTimes(1));
      await view.findByText('正在核对士多账号');
      expect(view.queryByText('连接 LD 士多')).toBeNull();
      expect(notify).not.toHaveBeenCalledWith('请先确认当前 L 站登录状态');
      expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true);
      await act(async () => check.resolve(forumUser()));
      await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url.startsWith(shop + 'products'))).toBe(true));
      expect(fetcher.mock.calls.filter(([url]) => url === shop + 'auth/verify')).toHaveLength(1);
      expect(currentUser).toHaveBeenCalledTimes(2);
      expect(view.queryByText('连接 LD 士多')).toBeNull();
    }
  );

  it('reports a live proxy block just before opening Connect and releases the untouched session', async () => {
    const ready = Promise.withResolvers<void>();
    let proxy: CurrentNetworkProxyStatus = { mode: 'proxy', applyKind: 'applied', blockMessage: '' };
    const { access, controller, runtime, view } = await mount(
      () => ready.promise,
      () => proxy
    );
    const ticket = await runtime().write.ensureWritableSession('linuxdo');
    const { pending } = await actStart(() => access.connect(controller.signal));
    await waitFor(() => expect(runtime().hosts.surfaces.linuxdo).toBe(true));
    await act(async () => {
      proxy = { mode: 'proxy', applyKind: 'applying', blockMessage: '正在切换代理' };
      ready.resolve();
      await expect(pending).rejects.toThrow('网络尚未就绪');
    });
    expect(view.queryByTestId('store-connect-webview')).toBeNull();
    expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(true);
  });

  it.each(['proxy', 'cookie', 'abort', 'abort + late cookie failure'] as const)(
    'returns an untouched forum session without a network check after %s interrupted preparation',
    async (reason) => {
      const ready = Promise.withResolvers<void>();
      const { access, runtime, view, controller, fetcher } = await mount(() => ready.promise);
      const ticket = await runtime().write.ensureWritableSession('linuxdo');
      const barrier = jest.mocked(setLinuxDoCookieResponseBarrier);
      const blocked = Promise.withResolvers<void>();
      barrier.mockClear();
      if (reason === 'cookie') barrier.mockRejectedValueOnce(new Error('unavailable'));
      if (reason === 'abort + late cookie failure') barrier.mockImplementationOnce(() => blocked.promise);
      const { pending } = await actStart(() => access.connect(controller.signal).catch((error: unknown) => error));
      await waitFor(() => expect(barrier.mock.calls.some(([blocked]) => blocked)).toBe(true));
      fetcher.mockRejectedValue(new Error('offline'));
      if (reason.startsWith('abort')) await act(async () => controller.abort());
      await act(async () => {
        if (reason === 'abort + late cookie failure') blocked.reject(new Error('unavailable'));
        if (reason === 'proxy') ready.reject(new Error('offline'));
        else ready.resolve();
        await pending;
      });
      expect(await pending).toBeInstanceOf(reason.startsWith('abort') ? RequestCanceledError : StoreAccessError);
      expect(view.queryByTestId('store-connect-webview')).toBeNull();
      expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(true);
      const stored = await loadAccountSessionSnapshot('linuxdo');
      expect(stored).toMatchObject({ identityTrust: 'unknown', currentUser: { username: 'alice' } });
      expect(stored?.handoffPending).toBeUndefined();
      expect(fetcher.mock.calls.filter(([url]) => url === 'https://linux.do/session/current.json').length).toBe(1);
      expect(barrier.mock.calls.at(-1)?.[0]).toBe(false);
    }
  );

  it('reports a cashier failure to the order screen and hands cookies back before returning', async () => {
    const { access, controller, runtime, view } = await mount();
    jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(token);
    await act(async () => {
      await access.restore(controller.signal);
    });
    const { accountSessionViewModels, readGateway } = runtime().read;
    const userId = accountSessionViewModels.linuxdo.currentUser!.id;
    const plan = readGateway.getReadPlan('linuxdo', 'account-data');
    const next = resolveForumReadPlan(
      'linuxdo',
      'account-data',
      true,
      confirmedSessionSnapshot('linuxdo', 'linuxdo:' + userId, plan.sessionEpoch + 1)
    );
    const keys = (['ldc-account', 'ldc-transactions'] as const).map((kind) => ({
      original: forumQueryKeys.accountData({ plan, kind, userId }),
      later: forumQueryKeys.accountData({ plan: next, kind, userId }),
      other: forumQueryKeys.accountData({ plan, kind, userId: 'bob' })
    }));
    for (const group of keys) for (const key of Object.values(group)) appQueryClient.setQueryData(key, {});
    const { pending } = await actStart(() => access.pay(payment, controller.signal).catch((error: unknown) => error));
    const page = await view.findByTestId('store-payment-webview');
    for (const { original } of keys) expect(appQueryClient.getQueryState(original)?.isInvalidated).toBe(false);
    await fireEvent(page, 'error', { nativeEvent: { url: payment, code: -11, description: 'SSL error' } });
    expect(await pending).toBeInstanceOf(StoreAccessError);
    expect(await pending).toMatchObject({ message: expect.stringContaining('收银台') });
    for (const { original, later, other } of keys) {
      expect(appQueryClient.getQueryState(original)?.isInvalidated).toBe(true);
      expect(appQueryClient.getQueryState(later)?.isInvalidated).toBe(false);
      expect(appQueryClient.getQueryState(other)?.isInvalidated).toBe(false);
    }
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
  });

  it('accepts only one outstanding Connect approval and does not exchange a rejected approval', async () => {
    const { access, view, controller, fetcher } = await mount();
    const { pending } = await actStart(() => access.connect(controller.signal).catch((error: unknown) => error));
    const page = await view.findByTestId('store-connect-webview');
    const url = 'https://connect.linux.do/oauth2/approve/example';
    await act(() => page.props.onLoadEnd({ nativeEvent: { url: connect } }));
    const navigate = page.props.onShouldStartLoadWithRequest;
    await act(() => {
      expect(navigate({ url, isTopFrame: true })).toBe(true);
      expect(navigate({ url, isTopFrame: true })).toBe(false);
      page.props.onMainFrameLoadStart({ nativeEvent: { url } });
      expect(navigate({ url, isTopFrame: true })).toBe(false);
    });
    expect(view.getByText('正在等待授权结果…')).toBeTruthy();
    await act(() => page.props.onHttpError({ nativeEvent: { url, statusCode: 400 } }));
    expect(await pending).toMatchObject({ message: expect.stringContaining('HTTP 400') });
    expect(fetcher.mock.calls.some(([url]) => url === shop + 'auth/exchange')).toBe(false);
  });

  it.each(['before', 'after'] as const)(
    'rejects Connect HTTP 400 %s the main-frame start without a navigation request',
    async (order) => {
      const { access, view, controller, fetcher, currentUser } = await mount();
      const { pending } = await actStart(() => access.connect(controller.signal).catch((error: unknown) => error));
      const page = await view.findByTestId('store-connect-webview');
      await fireEvent(page, 'loadEnd', { nativeEvent: { url: connect } });
      const { onHttpError, onMainFrameLoadStart, onLoadEnd } = page.props;
      const checks = currentUser.mock.calls.length;
      const url = 'https://connect.linux.do/oauth2/approve/example';
      const reject = () => onHttpError({ nativeEvent: { url, statusCode: 400 } });
      if (order === 'before') {
        await act(reject);
        expect(view.getByTestId('store-connect-webview')).toBe(page);
      }
      await act(() => {
        onMainFrameLoadStart({ nativeEvent: { url } });
        if (order === 'after') reject();
        onLoadEnd({ nativeEvent: { url } });
        onMainFrameLoadStart({ nativeEvent: { url: callback } });
      });
      expect(view.queryByTestId('store-connect-webview')).toBeNull();
      expect(await pending).toMatchObject({ message: expect.stringContaining('HTTP 400') });
      expect(currentUser).toHaveBeenCalledTimes(checks + 1);
      expect(fetcher.mock.calls.some(([url]) => url === shop + 'auth/exchange')).toBe(false);
    }
  );

  it('keeps deferred Connect failures and late callbacks inside the closed authorization', async () => {
    const { access, view, controller } = await mount();
    const { pending } = await actStart(() => access.connect(controller.signal));
    const page = await view.findByTestId('store-connect-webview');
    const { onHttpError, onMainFrameLoadStart } = page.props;
    const url = 'https://connect.linux.do/oauth2/approve/example';
    await act(() => onHttpError({ nativeEvent: { url, statusCode: 400 } }));
    await fireEvent.press(view.getByLabelText('关闭'));
    await expect(pending).resolves.toBeNull();
    const { pending: reopened } = await actStart(() => access.connect(controller.signal));
    const current = await view.findByTestId('store-connect-webview');
    await act(() => {
      onMainFrameLoadStart({ nativeEvent: { url } });
      onHttpError({ nativeEvent: { url, statusCode: 400 } });
      current.props.onMainFrameLoadStart({ nativeEvent: { url } });
    });
    expect(view.getByText('正在等待授权结果…')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('关闭'));
    await expect(reopened).resolves.toBeNull();
  });

  it('holds exchange until the Connect page unmounts and the forum handoff settles, then opens a separate cashier', async () => {
    const { access, runtime, view, controller, fetcher } = await mount();
    const { pending } = await actStart(() => access.connect(controller.signal));
    const page = await view.findByTestId('store-connect-webview');
    expect(runtime().center.store).toBe(access);
    expect(runtime().hosts.surfaces.linuxdo).toBe(true);
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('blocked');
    expect(page.props.source.uri).toBe(connect);
    expect(page.props.androidNavigationAllowedOrigins).toContain('https://api1.ldcstore.com');
    expect(page.props.injectedJavaScript).toBeUndefined();
    expect(page.props.onMessage).toBeUndefined();
    const intercept = page.props.onShouldStartLoadWithRequest;
    const approval = { url: 'https://connect.linux.do/oauth2/approve/example', isTopFrame: true };
    const relay = { url: 'https://api1.ldcstore.com:443/api/auth/callback?code=test&state=test', isTopFrame: true };
    await act(() => {
      expect(intercept(approval)).toBe(true);
      expect(intercept(relay)).toBe(true);
      page.props.onMainFrameLoadStart({ nativeEvent: relay });
      expect(intercept(approval)).toBe(false);
    });
    await fireEvent(page, 'loadEnd', { nativeEvent: relay });
    expect(intercept(approval)).toBe(false);
    expect(intercept({ url: 'https://api1.ldcstore.com/api/auth/other', isTopFrame: true })).toBe(false);
    expect(intercept({ url: callback, isTopFrame: false })).toBe(false);
    expect(intercept({ url: payment, isTopFrame: true })).toBe(false);
    const released = Promise.withResolvers<void>();
    jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementationOnce(() => released.promise);
    await act(async () => {
      expect(intercept({ url: callback, isTopFrame: true })).toBe(false);
      expect(intercept({ url: callback, isTopFrame: true })).toBe(false);
    });
    expect(view.queryByTestId('store-connect-webview')).toBeNull();
    const exchanges = () => fetcher.mock.calls.filter(([url]) => url === shop + 'auth/exchange').length;
    expect(exchanges()).toBe(0);
    await act(async () => released.resolve());
    const session = await pending;
    expect(session?.uid).toBe('7');
    expect(session?.isCurrent()).toBe(true);
    expect(exchanges()).toBe(1);
    const { pending: paid } = await actStart(() => access.pay(payment, controller.signal));
    const cashier = await view.findByTestId('store-payment-webview');
    expect(cashier.props.source).toEqual({ uri: payment });
    expect(cashier.props.injectedJavaScript).toBeUndefined();
    expect(cashier.props.onMessage).toBeUndefined();
    expect(cashier.props.androidNavigationAllowedOrigins).toEqual(['https://credit.linux.do', 'https://ldcstore.com']);
    expect(cashier.props.onShouldStartLoadWithRequest({ url: connect, isTopFrame: true })).toBe(false);
    await act(async () => {
      expect(
        cashier.props.onShouldStartLoadWithRequest({
          url: 'https://ldcstore.com/pay/signal?result=success',
          isTopFrame: true
        })
      ).toBe(false);
    });
    await expect(paid).resolves.toBeUndefined();
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
    expect(exchanges()).toBe(1);
  });

  it.each(['account switch', 'same-account reauthentication'])(
    'drops a pending Connect callback after %s during the forum handoff',
    async (change) => {
      const { access, controller, view, fetcher, runtime } = await mount();
      const { pending } = await actStart(() => access.connect(controller.signal).catch((error: unknown) => error));
      const page = await view.findByTestId('store-connect-webview');
      const released = Promise.withResolvers<void>();
      jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementationOnce(() => released.promise);
      await act(async () => {
        page.props.onMainFrameLoadStart({ nativeEvent: { url: callback } });
      });
      expect(view.queryByTestId('store-connect-webview')).toBeNull();
      await act(async () => {
        if (change === 'account switch') {
          fetcher.mockResolvedValueOnce(Response.json({ current_user: { id: 8, username: 'bob' } }));
        } else {
          runtime().hosts.element.props.status.onConfirmedReauthentication('linuxdo');
        }
        released.resolve();
      });
      expect(await pending).toBeInstanceOf(RequestCanceledError);
      expect(fetcher.mock.calls.some(([url]) => url === shop + 'auth/exchange')).toBe(false);
    }
  );

  it('closes a pending payment if the store session expires and cannot resume from the old WebView', async () => {
    const { access, controller, view, fetcher } = await mount();
    jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(token);
    await act(async () => {
      await access.restore(controller.signal);
    });
    const { pending } = await actStart(() => access.pay(payment, controller.signal).catch((error: unknown) => error));
    const page = await view.findByTestId('store-payment-webview');
    const navigate = page.props.onShouldStartLoadWithRequest;
    await act(async () => access.disconnect());
    expect(view.queryByTestId('store-payment-webview')).toBeNull();
    expect(await pending).toBeInstanceOf(RequestCanceledError);
    expect(navigate({ url: payment, isTopFrame: true })).toBe(false);
    expect(fetcher.mock.calls.some(([url]) => url === shop + 'auth/exchange')).toBe(false);
  });

  it.each(['abort', 'hardware', 'manual', 'proxy'] as const)(
    'revokes the grant on %s and ignores late return events',
    async (reason) => {
      const { access, runtime, controller, view, fetcher, block } = await mount();
      const { pending } = await actStart(() => access.connect(controller.signal).catch((error: unknown) => error));
      const page = await view.findByTestId('store-connect-webview');
      const navigate = page.props.onShouldStartLoadWithRequest;
      if (reason === 'abort') await act(async () => controller.abort());
      if (reason === 'hardware')
        await act(async () => {
          runtime().hosts.closeTopmostSurface();
        });
      if (reason === 'manual') await fireEvent.press(view.getByLabelText('关闭'));
      if (reason === 'proxy') await block();
      expect(view.queryByTestId('store-connect-webview')).toBeNull();
      expect(navigate({ url: callback, isTopFrame: true })).toBe(false);
      if (reason === 'abort') expect(await pending).toBeInstanceOf(RequestCanceledError);
      else if (reason === 'proxy') expect(await pending).toBeInstanceOf(Error);
      else expect(await pending).toBeNull();
      expect(fetcher.mock.calls.some(([url]) => url === shop + 'auth/exchange')).toBe(false);
      expect(fetcher.mock.calls.filter(([url]) => url === 'https://linux.do/session/current.json').length).toBe(2);
      expect(runtime().hosts.surfaces.linuxdo).toBe(false);
    }
  );
});
