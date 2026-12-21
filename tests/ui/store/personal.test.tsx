import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { StoreCoupon, StoreMessage, StoreProduct } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { CouponScreen } from '@/features/store/CouponScreen';
import * as tickets from '@/features/store/CouponTicket';
import { CouponsScreen } from '@/features/store/CouponsScreen';
import { FavoritesScreen } from '@/features/store/FavoritesScreen';
import { PersonalScreen } from '@/features/store/PersonalScreen';
import { ProductActions } from '@/features/store/ProductActions';
import { StoreMessagesScreen } from '@/features/store/StoreMessagesScreen';
import { appQueryClient } from '@/platform/query/serverState';
import type { StoreGateway } from '@/sources/storeGateway';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, pressLabels, render, waitFor } from '../render';
import { renderStorePage } from './renderStorePage';

jest.mock('@/features/store/StoreContext', () => ({ useStore: () => mockStore }));
jest.mock('@/features/store/StoreImage', () => ({
  ...jest.requireActual<typeof import('@/features/store/StoreImage')>('@/features/store/StoreImage'),
  StoreImage: () => mockStore.renderImage()
}));

const campaign: StoreCoupon = {
  id: '5',
  name: '鲜花优惠',
  state: 'active',
  scopeType: 'product',
  productId: '8',
  productName: '绣球花',
  discountType: 'percentage',
  percentageBps: 8500,
  minSpend: 0,
  claimed: false,
  claimable: true
};
const account = { uid: '2', username: 'reader', trustLevel: 0 };
function store() {
  return {
    active: true,
    isCurrent: () => true,
    scope: 'signed',
    queryKey: ['store', 'signed'],
    user: account as typeof account | undefined,
    status: { features: { couponRead: true, couponClaim: true } },
    open: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(async () => {}),
    notify: jest.fn(),
    renderImage: jest.fn(() => null),
    gateway: {
      restockStatus: jest.fn<StoreGateway['restockStatus']>(),
      externalLink: jest.fn<StoreGateway['externalLink']>(),
      favorites: jest.fn<StoreGateway['favorites']>(),
      setFavorite: jest.fn<StoreGateway['setFavorite']>(),
      coupons: jest.fn<StoreGateway['coupons']>(),
      coupon: jest.fn<StoreGateway['coupon']>().mockResolvedValue(campaign),
      claimCoupon: jest.fn<StoreGateway['claimCoupon']>(),
      messages: jest.fn<StoreGateway['messages']>(),
      markMessageRead: jest.fn<StoreGateway['markMessageRead']>()
    }
  };
}

let mockStore = store();
beforeEach(() => {
  mockStore = store();
});
const options = { wrapper: QueryTestWrapper };

async function loadNextMessages(readyText: string) {
  const view = await renderStorePage(<StoreMessagesScreen />, '加载更多', options);
  await pressLabels(view, '加载更多');
  await view.findByText(readyText);
  return view;
}

describe('我的士多', () => {
  it('keeps a single restock status retry busy after a failed refresh', async () => {
    const { restockStatus } = mockStore.gateway;
    const retry = Promise.withResolvers<boolean>();
    restockStatus
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new StoreError('读取失败'))
      .mockReturnValue(retry.promise);
    const view = await render(
      <ProductActions product={{ id: '8', name: '绣球花', productType: 'cdk', availableStock: 0 }} />,
      options
    );
    await waitFor(() => expect(view.getByLabelText('到货提醒')).toBeEnabled());
    await act(async () => appQueryClient.invalidateQueries({ queryKey: mockStore.queryKey }));
    await view.findByLabelText('重查提醒状态');
    await pressLabels(view, '重查提醒状态', '重查提醒状态');
    expect(restockStatus).toHaveBeenCalledTimes(3);
    await waitFor(() =>
      expect(view.getByLabelText('重查提醒状态').props.accessibilityState).toMatchObject({ busy: true, disabled: true })
    );
    await act(async () => retry.resolve(true));
    await view.findByLabelText('已订阅补货提醒');
  });

  it('leaves a previous seller link request behind when returning to the product', async () => {
    const { externalLink } = mockStore.gateway;
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    externalLink.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const page = () => (
      <>
        <ProductActions product={{ id: '8', name: '花店', productType: 'store', purchaseTrustLevel: 0 }} />
        <AppDialogHost />
      </>
    );
    const view = await render(page(), options);
    await pressLabels(view, '前往商家网站');
    expect(view.getByLabelText('前往商家网站')).toBeDisabled();
    mockStore.active = false;
    await view.rerender(page());
    mockStore.active = true;
    await view.rerender(page());
    expect(externalLink.mock.calls[0][1]?.aborted).toBe(true);
    expect(view.getByLabelText('前往商家网站')).toBeEnabled();
    await pressLabels(view, '前往商家网站');
    await act(async () => first.resolve('https://old.example/item'));
    expect(view.queryByText('前往商家网站？')).toBeNull();
    expect(view.getByLabelText('前往商家网站')).toBeDisabled();
    await act(async () => second.resolve('https://new.example/item'));
    expect(view.getByText(/new\.example/)).toBeTruthy();
  });

  it('does not show an empty inbox before loading is enabled', async () => {
    mockStore.active = false;
    const view = await render(<StoreMessagesScreen />, options);
    expect(view.queryByText('暂无系统消息')).toBeNull();
    expect(mockStore.gateway.messages).not.toHaveBeenCalled();
  });

  it('keeps rows on refresh failure with retry above them and replaces only page one on success', async () => {
    const { messages } = mockStore.gateway;
    messages
      .mockResolvedValueOnce({ items: [{ id: '2', title: '订单进度', isRead: false }], nextPage: 2 })
      .mockResolvedValueOnce({ items: [{ id: '1', title: '商品上架' }] })
      .mockRejectedValueOnce(new StoreError('刷新失败'))
      .mockResolvedValueOnce({ items: [{ id: '3', title: '最新进度' }], nextPage: 2 })
      .mockResolvedValueOnce({ items: [{ id: '1', title: '过往消息' }] });
    const view = await loadNextMessages('商品上架');
    await fireEvent(view.getByText('订单进度'), 'refresh');
    await view.findByText('刷新失败');
    expect(view.getAllByText(/刷新失败|订单进度|商品上架/).map((node) => node.props.children)).toEqual([
      '刷新失败',
      '订单进度',
      '商品上架'
    ]);
    expect(view.getByLabelText('标记已读')).toBeDisabled();
    await pressLabels(view, '重试');
    await view.findByText('最新进度');
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 1, 1]);
    expect(view.queryByText('商品上架')).toBeNull();
  });

  it('opens only buyer orders from order messages with a role parameter', async () => {
    mockStore.gateway.messages.mockResolvedValue({
      items: [
        { id: '1', link: '/order/ORDER_A?role=buyer' },
        { id: '2', link: '/order/ORDER_B?role=seller' },
        { id: '3', link: '/order/ORDER_C?role=buyer', messageType: 'seller_pending_delivery' },
        { id: '4', link: '/order/ORDER_D?role=buyer&role=seller' }
      ]
    });
    const view = await render(<StoreMessagesScreen />, options);
    await fireEvent.press(await view.findByLabelText('查看订单'));
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'order', orderNo: 'ORDER_A' });
    expect(mockStore.gateway.markMessageRead).not.toHaveBeenCalled();
  });

  it('keeps unchanged coupon rows mounted without redrawing them during a refresh', async () => {
    const ticket = jest.spyOn(tickets, 'CouponTicket');
    try {
      mockStore.gateway.coupons.mockResolvedValue({ items: [{ claimId: '1', claimStatus: 'available', campaign }] });
      const view = await renderStorePage(<CouponsScreen />, '鲜花优惠', options);
      expect(ticket).toHaveBeenCalled();
      ticket.mockClear();
      await act(async () => appQueryClient.invalidateQueries({ queryKey: mockStore.queryKey }));
      expect(view.getByText('鲜花优惠')).toBeTruthy();
      expect(ticket).not.toHaveBeenCalled();
    } finally {
      ticket.mockRestore();
    }
  });

  it('ignores a stale refresh callback on a coupon page', async () => {
    const { coupon } = mockStore.gateway;
    let current = true;
    mockStore.isCurrent = () => current;
    coupon.mockRejectedValue(new StoreError('读取失败'));
    const view = await render(<CouponScreen token="test-link" />, options);
    await view.findByLabelText('重新加载');
    current = false;
    await pressLabels(view, '重新加载');
    expect(coupon).toHaveBeenCalledTimes(1);
  });
  it('opens native destinations and discards disconnect confirmations after changing accounts', async () => {
    const page = () => (
      <>
        <PersonalScreen />
        <AppDialogHost />
      </>
    );
    const view = await render(page(), options);
    expect(view.getByText('已连接 · TL0')).toBeTruthy();
    await pressLabels(view, '我的订单', '我的收藏', '优惠券', '系统消息');
    expect(mockStore.open.mock.calls).toEqual([
      [{ kind: 'orders' }],
      [{ kind: 'favorites' }],
      [{ kind: 'coupons' }],
      [{ kind: 'messages' }]
    ]);
    await pressLabels(view, '断开连接');
    expect(mockStore.disconnect).not.toHaveBeenCalled();
    mockStore.scope = 'other';
    mockStore.user = { ...account, uid: '3', username: 'reader2' };
    await view.rerender(page());
    expect(view.queryByLabelText('断开')).toBeNull();
    await pressLabels(view, '断开连接', '断开');
    expect(mockStore.disconnect).toHaveBeenCalledTimes(1);
  });

  it('searches favorites on submit, confirms removal, and keeps the product after an explicit rejection', async () => {
    const { favorites, setFavorite } = mockStore.gateway;
    const product: StoreProduct = { id: '8', name: '绣球花', productType: 'normal' };
    favorites.mockResolvedValue({ items: [product] });
    setFavorite.mockRejectedValueOnce(new StoreError('暂时无法取消收藏')).mockResolvedValue(undefined);
    const view = await render(
      <>
        <FavoritesScreen />
        <AppDialogHost />
      </>,
      options
    );
    await view.findByText('绣球花');
    await fireEvent.changeText(view.getByLabelText('搜索收藏'), ' 花 ');
    expect(favorites).toHaveBeenCalledTimes(1);
    await pressLabels(view, '提交收藏搜索');
    await view.findByText('绣球花');
    expect(favorites).toHaveBeenLastCalledWith(1, '花', expect.anything());
    await pressLabels(view, '取消收藏 绣球花', '取消');
    expect(setFavorite).not.toHaveBeenCalled();
    await pressLabels(view, '取消收藏 绣球花', '取消收藏');
    expect(mockStore.notify).toHaveBeenCalledWith('暂时无法取消收藏');
    favorites.mockResolvedValue({ items: [] });
    await pressLabels(view, '取消收藏 绣球花', '取消收藏');
    await view.findByText('没有匹配的收藏');
    expect(setFavorite).toHaveBeenCalledTimes(2);
    expect(setFavorite).toHaveBeenLastCalledWith('8', false, expect.anything());
  });

  it('clears the submitted search and the unsubmitted input from empty favorites', async () => {
    mockStore.gateway.favorites.mockResolvedValue({ items: [] });
    const view = await renderStorePage(<FavoritesScreen />, '还没有收藏商品', options);
    await fireEvent.changeText(view.getByLabelText('搜索收藏'), '时钟');
    await pressLabels(view, '提交收藏搜索');
    await view.findByText('没有匹配的收藏');
    await fireEvent.changeText(view.getByLabelText('搜索收藏'), '时钟配件');
    await pressLabels(view, '清空搜索');
    await view.findByText('还没有收藏商品');
    expect(view.getByLabelText('搜索收藏').props.value).toBe('');
    expect(view.queryByLabelText('清空收藏搜索')).toBeNull();
  });

  it('does not redraw the product images for every draft keystroke', async () => {
    const { favorites } = mockStore.gateway;
    favorites.mockResolvedValue({
      items: Array.from({ length: 10 }, (_, i) => ({ id: String(i + 1), productType: 'normal', name: '绣球花 ' + i }))
    });
    const view = await renderStorePage(<FavoritesScreen />, '绣球花 9', options);
    mockStore.renderImage.mockClear();
    for (const term of ['白', '白色', '白色绣', '白色绣球', '白色绣球花']) {
      await fireEvent.changeText(view.getByLabelText('搜索收藏'), term);
    }
    expect(mockStore.renderImage).toHaveBeenCalledTimes(0);
    expect(favorites).toHaveBeenCalledTimes(1);
  });

  it('requires a fresh press after connecting to claim, and keeps a confirmed claim when refresh fails', async () => {
    const { coupon, claimCoupon } = mockStore.gateway;
    const page = () => <CouponScreen token="test-link" />;
    mockStore.scope = 'guest';
    mockStore.queryKey = ['store', 'guest'];
    mockStore.user = undefined;
    const view = await renderStorePage(page(), '8.5 折', options);
    await pressLabels(view, '连接士多后领取');
    expect(mockStore.connect).toHaveBeenCalledTimes(1);
    mockStore.scope = 'signed';
    mockStore.queryKey = ['store', 'signed'];
    mockStore.user = account;
    await view.rerender(page());
    await view.findByText('领取优惠券');
    expect(claimCoupon).not.toHaveBeenCalled();
    const cacheKeys = appQueryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey);
    expect(JSON.stringify(cacheKeys)).not.toContain('test-link');
    claimCoupon.mockResolvedValue({ alreadyClaimed: false });
    coupon.mockRejectedValue(new StoreError('读取失败'));
    await pressLabels(view, '领取优惠券');
    await view.findByText('未能刷新优惠券状态。');
    expect(view.queryByLabelText('领取优惠券')).toBeNull();
    expect(view.getByText('已领取')).toBeTruthy();
    await pressLabels(view, '查看我的优惠券');
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'coupons' });
    expect(claimCoupon).toHaveBeenCalledTimes(1);
  });

  it('checks an uncertain claim through reads and never resends it', async () => {
    const { coupon, claimCoupon } = mockStore.gateway;
    claimCoupon.mockRejectedValue(new StoreError('超时', 'NETWORK', 0, true));
    const view = await renderStorePage(<CouponScreen token="test-link" />, '领取优惠券', options);
    await pressLabels(view, '领取优惠券');
    await view.findByText('领取结果待核对，请查看券包或刷新领取状态。');
    expect(view.queryByText('已领取')).toBeNull();
    expect(view.queryByLabelText('领取优惠券')).toBeNull();
    coupon.mockResolvedValue({ ...campaign, claimed: true, claimable: false, claimStatus: 'available' });
    await pressLabels(view, '刷新领取状态');
    await view.findByText('已领取');
    await pressLabels(view, '去使用');
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'product', productId: '8' });
    expect(claimCoupon).toHaveBeenCalledTimes(1);
  });

  it('refreshes eligibility on a rejected claim without showing success or resending', async () => {
    const { coupon, claimCoupon } = mockStore.gateway;
    claimCoupon.mockRejectedValue(new StoreError('已领完', 'COUPON_SOLD_OUT', 409));
    const view = await renderStorePage(<CouponScreen token="test-link" />, '领取优惠券', options);
    coupon.mockResolvedValue({ ...campaign, state: 'sold_out', claimable: false });
    await pressLabels(view, '领取优惠券');
    await view.findByText('已领完');
    expect(view.queryByText('已领取')).toBeNull();
    await pressLabels(view, '已领完');
    expect(claimCoupon).toHaveBeenCalledTimes(1);
  });

  it('keeps available coupons usable after distribution pauses and links reserved and used ones to their orders', async () => {
    const { coupons } = mockStore.gateway;
    const sellerCoupon = { ...campaign, scopeType: 'seller', sellerUsername: 'florist', state: 'paused' };
    coupons
      .mockResolvedValueOnce({
        items: [
          { claimId: '1', claimStatus: 'available', campaign: sellerCoupon },
          { claimId: '2', claimStatus: 'reserved', campaign, reservedOrderNo: 'ORDER_A' },
          { claimId: '3', claimStatus: 'available', campaign: { ...campaign, state: 'scheduled' } }
        ]
      })
      .mockResolvedValueOnce({
        items: [{ claimId: '4', claimStatus: 'used', campaign, actualDiscountAmount: 2, usedOrderNo: 'ORDER_B' }]
      })
      .mockResolvedValueOnce({
        items: [{ claimId: '5', claimStatus: 'available', campaign, invalidReason: '超出有效期' }]
      });
    const view = await renderStorePage(<CouponsScreen />, '待生效', options);
    await pressLabels(view, '去使用', '查看占用订单', '已使用');
    await view.findByText('已省 2 LDC');
    await pressLabels(view, '查看使用订单', '已失效');
    await view.findByText('超出有效期');
    expect(view.queryByLabelText('去使用')).toBeNull();
    expect(mockStore.open.mock.calls).toEqual([
      [{ kind: 'merchant', merchant: { username: 'florist' } }],
      [{ kind: 'order', orderNo: 'ORDER_A' }],
      [{ kind: 'order', orderNo: 'ORDER_B' }]
    ]);
  });

  it('never marks messages by opening a product and ignores unsafe action links', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    const restock: StoreMessage = {
      id: '7',
      messageType: 'product_restock',
      title: '绣球花已补货',
      isRead: false,
      link: '/product/8'
    };
    messages
      .mockResolvedValueOnce({
        items: [
          restock,
          { id: '8', link: 'https://ldcstore.com.invalid/product/8' },
          { id: '9', link: '/checkout/8' },
          { id: '10', link: '/order/ORDER_A', messageType: 'seller_pending_delivery' }
        ]
      })
      .mockResolvedValue({ items: [{ ...restock, isRead: true }] });
    const view = await renderStorePage(<StoreMessagesScreen />, '补货通知 · 未读', options);
    expect(view.queryByLabelText('查看详情')).toBeNull();
    expect(view.queryByLabelText('查看订单')).toBeNull();
    await pressLabels(view, '查看商品');
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'product', productId: '8' });
    expect(markMessageRead).not.toHaveBeenCalled();
    await pressLabels(view, '标记已读');
    await waitFor(() => expect(view.queryByLabelText('标记已读')).toBeNull());
    expect(markMessageRead).toHaveBeenCalledTimes(1);
  });

  it('aborts a pending claim and suppresses its old receipt when the account changes', async () => {
    const { claimCoupon } = mockStore.gateway;
    let resolve!: (value: { alreadyClaimed: boolean }) => void;
    const receipt = new Promise<{ alreadyClaimed: boolean }>((done) => {
      resolve = done;
    });
    claimCoupon.mockReturnValue(receipt);
    const page = () => <CouponScreen token="test-link" />;
    const view = await renderStorePage(page(), '领取优惠券', options);
    await pressLabels(view, '领取优惠券', '领取优惠券');
    expect(claimCoupon).toHaveBeenCalledTimes(1);
    mockStore.scope = 'other';
    mockStore.queryKey = ['store', 'other'];
    await view.rerender(page());
    expect(claimCoupon.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => resolve({ alreadyClaimed: false }));
    await view.findByText('领取优惠券');
    expect(mockStore.notify).not.toHaveBeenCalled();
  });

  it('keeps the confirmed read marker if the follow-up request fails', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    messages
      .mockResolvedValueOnce({ items: [{ id: '2', title: '订单进度', isRead: false }] })
      .mockRejectedValueOnce(new StoreError('稍后刷新'));
    markMessageRead.mockResolvedValue(undefined);
    const view = await renderStorePage(<StoreMessagesScreen />, '订单进度', options);
    await pressLabels(view, '标记已读');
    await act(async () => appQueryClient.invalidateQueries({ queryKey: mockStore.queryKey }));
    await view.findByText('稍后刷新');
    expect(view.queryByLabelText('标记已读')).toBeNull();
    expect(view.getByText('订单进度')).toBeTruthy();
  });

  it('does not download all loaded pages again when one message is marked read', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    messages.mockImplementation(async (page) =>
      page === 1
        ? { items: [{ id: '2', title: '订单进度', isRead: true }], nextPage: 2 }
        : { items: [{ id: '1', title: '商品上架', isRead: markMessageRead.mock.calls.length > 0 }] }
    );
    markMessageRead.mockResolvedValue(undefined);
    const view = await loadNextMessages('商品上架');
    await pressLabels(view, '标记已读');
    await waitFor(() => expect(view.queryByLabelText('标记已读')).toBeNull());
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2]);
  });

  it('preserves a failed next page when marking a message read (STORE-03)', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    messages
      .mockResolvedValueOnce({ items: [{ id: '2', title: '订单进度', isRead: false }], nextPage: 2 })
      .mockRejectedValueOnce(new StoreError('下一页读取失败'))
      .mockResolvedValueOnce({ items: [{ id: '1', title: '到货提醒' }] });
    markMessageRead.mockResolvedValue(undefined);
    const view = await loadNextMessages('下一页读取失败');
    await pressLabels(view, '标记已读');
    await waitFor(() => expect(view.queryByLabelText('标记已读')).toBeNull());
    expect(view.queryByText('下一页读取失败')).toBeTruthy();
    expect(view.queryByLabelText('加载更多')).toBeNull();
    await pressLabels(view, '重试');
    await view.findByText('到货提醒');
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 2]);
    expect(view.queryByLabelText('标记已读')).toBeNull();
  });

  it('retries a failed page without discarding or duplicating earlier messages', async () => {
    const { messages } = mockStore.gateway;
    const first = { id: '2', title: '订单进度', isRead: true };
    messages
      .mockResolvedValueOnce({ items: [first], nextPage: 2 })
      .mockRejectedValueOnce(new StoreError('稍后刷新'))
      .mockResolvedValueOnce({ items: [first, { id: '1', title: '到货提醒' }] });
    const view = await loadNextMessages('稍后刷新');
    expect(view.getByText('订单进度')).toBeTruthy();
    await pressLabels(view, '重试');
    await view.findByText('到货提醒');
    expect(view.getAllByText('订单进度')).toHaveLength(1);
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 2]);
  });

  it('keeps the loaded messages actionable after a later page fails and still checks uncertain receipts', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    const message = { id: '1', title: '补货通知', isRead: false };
    messages
      .mockResolvedValueOnce({ items: [message], nextPage: 2 })
      .mockRejectedValueOnce(new StoreError('下一页读取失败'))
      .mockResolvedValueOnce({ items: [{ ...message, isRead: true }] });
    markMessageRead.mockRejectedValueOnce(new StoreError('回执超时', 'NETWORK', 0, true));
    const view = await loadNextMessages('下一页读取失败');
    await pressLabels(view, '标记已读');
    expect(markMessageRead).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(view.queryByLabelText('标记已读')).toBeNull());
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 1]);
  });

  it('gives each coupon action its own context and a 48 dp target inside the action row', async () => {
    mockStore.gateway.coupons.mockResolvedValueOnce({
      items: [
        { claimId: '1', claimStatus: 'available', campaign },
        { claimId: '2', claimStatus: 'available', campaign: { ...campaign, name: '节日优惠' } }
      ]
    });
    const view = await renderStorePage(<CouponsScreen />, '节日优惠', options);
    const actions = view.getAllByLabelText('去使用');
    expect(actions.map((action) => action.props.accessibilityHint)).toEqual(['鲜花优惠', '节日优惠']);
    for (const action of actions) expect(action).toHaveStyle({ minHeight: 48 });
  });
});
