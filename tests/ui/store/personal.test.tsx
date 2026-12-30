import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { StoreCoupon, StoreMessage, StoreProduct } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { CouponScreen } from '@/features/store/CouponScreen';
import { CouponsScreen } from '@/features/store/CouponsScreen';
import { FavoritesScreen } from '@/features/store/FavoritesScreen';
import { PersonalScreen } from '@/features/store/PersonalScreen';
import { ProductActions } from '@/features/store/ProductActions';
import { StoreMessagesScreen } from '@/features/store/StoreMessagesScreen';
import { appQueryClient } from '@/platform/query/serverState';
import { backgroundRoundTrip } from '../account/testAccountNavigation';
import { act, fireEvent, pressLabels, render, waitFor } from '../render';
import { renderStorePage } from './renderStorePage';
import { storePageFixture, storePageWrapper } from './storePageFixture';
import { mockPhoto } from './storePhotoMock';

jest.mock('expo-image', () => require('./storePhotoMock'));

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
let mockStore: ReturnType<typeof storePageFixture>;
beforeEach(() => {
  mockStore = storePageFixture({ uid: '2', username: 'reader', trustLevel: 0 });
  mockStore.gateway.coupon.mockResolvedValue(campaign);
  mockPhoto.mockClear();
});
const options = { wrapper: storePageWrapper(() => mockStore) };

function expectCouponLinkRequests(reads: number) {
  const { coupon, claimCoupon } = mockStore.gateway;
  expect(coupon.mock.calls.map(([link]) => link)).toEqual(Array(reads).fill('test-link'));
  expect(claimCoupon.mock.calls.map(([link]) => link)).toEqual(['test-link']);
}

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
    await act(async () => appQueryClient.invalidateQueries());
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
      <ProductActions product={{ id: '8', name: '花店', productType: 'store', purchaseTrustLevel: 0 }} />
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

  it('opens native destinations and discards disconnect confirmations after backgrounding', async () => {
    const view = await render(<PersonalScreen />, options);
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
    await backgroundRoundTrip();
    expect(view.queryByLabelText('断开')).toBeNull();
  });

  it('searches favorites on submit, confirms removal, and keeps the product after an explicit rejection', async () => {
    const { favorites, setFavorite } = mockStore.gateway;
    const product: StoreProduct = { id: '8', name: '绣球花', productType: 'normal' };
    favorites.mockResolvedValue({ items: [product] });
    setFavorite.mockRejectedValueOnce(new StoreError('暂时无法取消收藏')).mockResolvedValue(undefined);
    const view = await render(<FavoritesScreen />, options);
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

  it('does not redraw the product images for every draft keystroke', async () => {
    const { favorites } = mockStore.gateway;
    favorites.mockResolvedValue({
      items: Array.from({ length: 10 }, (_, i) => ({
        id: String(i + 1),
        productType: 'normal',
        name: '绣球花 ' + i,
        imageUrl: 'https://i.imgur.com/' + i + '.jpg'
      }))
    });
    const view = await renderStorePage(<FavoritesScreen />, '绣球花 9', options);
    expect(mockPhoto).toHaveBeenCalled();
    mockPhoto.mockClear();
    for (const term of ['白', '白色', '白色绣', '白色绣球', '白色绣球花']) {
      await fireEvent.changeText(view.getByLabelText('搜索收藏'), term);
    }
    expect(mockPhoto).toHaveBeenCalledTimes(0);
    expect(favorites).toHaveBeenCalledTimes(1);
  });

  it('同一链接刷新后换成另一活动，原活动回执不影响新活动（STORE-03）', async () => {
    const { coupon, claimCoupon } = mockStore.gateway;
    const view = await renderStorePage(<CouponScreen token="test-link" />, '领取优惠券', options);
    claimCoupon.mockResolvedValue({ alreadyClaimed: false });
    coupon.mockResolvedValue({ ...campaign, id: '6', name: '节日优惠' });
    await pressLabels(view, '领取优惠券');
    await view.findByText('节日优惠');
    expect(view.queryByText('已领取')).toBeNull();
    expect(view.getByLabelText('领取优惠券')).toBeEnabled();
    expect(claimCoupon.mock.calls[0][1]).toBe(campaign.id);
    expectCouponLinkRequests(2);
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
    expectCouponLinkRequests(3);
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
    expectCouponLinkRequests(2);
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
    expect(coupons.mock.calls.map(([status, page]) => [status, page])).toEqual([
      ['unused', 1],
      ['used', 1],
      ['expired', 1]
    ]);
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
    expect(markMessageRead.mock.calls.map(([id]) => id)).toEqual([restock.id]);
  });

  it('keeps the confirmed read marker if the follow-up request fails', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    messages
      .mockResolvedValueOnce({ items: [{ id: '2', title: '订单进度', isRead: false }] })
      .mockRejectedValueOnce(new StoreError('稍后刷新'));
    markMessageRead.mockResolvedValue(undefined);
    const view = await renderStorePage(<StoreMessagesScreen />, '订单进度', options);
    await pressLabels(view, '标记已读');
    await act(async () => appQueryClient.invalidateQueries());
    await view.findByText('稍后刷新');
    expect(view.queryByLabelText('标记已读')).toBeNull();
    expect(view.getByText('订单进度')).toBeTruthy();
  });

  it('does not download all loaded pages again when one message is marked read', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    messages
      .mockResolvedValueOnce({ items: [{ id: '2', title: '订单进度', isRead: false }], nextPage: 2 })
      .mockResolvedValueOnce({ items: [{ id: '1', title: '商品上架', isRead: false }] });
    markMessageRead.mockResolvedValue(undefined);
    const view = await loadNextMessages('商品上架');
    const unread = view.getAllByLabelText('标记已读');
    expect(unread).toHaveLength(2);
    await fireEvent.press(unread.find((button) => button.props.accessibilityHint === '商品上架')!);
    expect(markMessageRead.mock.calls.map(([id]) => id)).toEqual(['1']);
    expect(view.getByLabelText('标记已读').props.accessibilityHint).toBe('订单进度');
    expect(view.getByText('商品上架')).toBeTruthy();
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2]);
  });

  it('supersedes a page requested before the read receipt and ignores its late unread row', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    const first = { id: '2', title: '订单进度', isRead: false };
    const next = Promise.withResolvers<{ items: StoreMessage[] }>();
    messages
      .mockResolvedValueOnce({ items: [first], nextPage: 2 })
      .mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce({ items: [{ ...first, isRead: true }] });
    markMessageRead.mockResolvedValue(undefined);
    const view = await renderStorePage(<StoreMessagesScreen />, '加载更多', options);
    await pressLabels(view, '加载更多');
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2]);
    await pressLabels(view, '标记已读');
    await waitFor(() => expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 1]));
    expect(messages.mock.calls[1][1]?.aborted).toBe(true);
    await act(async () => next.resolve({ items: [first] }));
    expect(view.getByText('订单进度')).toBeTruthy();
    expect(view.queryByLabelText('标记已读')).toBeNull();
  });

  it('keeps read status and deduplicates earlier messages on a failed page retry (STORE-03)', async () => {
    const { messages, markMessageRead } = mockStore.gateway;
    const first = { id: '2', title: '订单进度', isRead: false };
    messages
      .mockResolvedValueOnce({ items: [first], nextPage: 2 })
      .mockRejectedValueOnce(new StoreError('下一页读取失败'))
      .mockResolvedValueOnce({
        items: [
          { ...first, content: '更新后的订单内容' },
          { id: '1', title: '到货提醒' }
        ]
      })
      .mockResolvedValueOnce({ items: [first] });
    markMessageRead.mockResolvedValue(undefined);
    const view = await loadNextMessages('下一页读取失败');
    expect(view.getByText('订单进度')).toBeTruthy();
    await pressLabels(view, '标记已读');
    await waitFor(() => expect(view.queryByLabelText('标记已读')).toBeNull());
    expect(view.queryByText('下一页读取失败')).toBeTruthy();
    expect(view.queryByLabelText('加载更多')).toBeNull();
    await pressLabels(view, '重试');
    await view.findByText('到货提醒');
    expect(view.getAllByText('订单进度')).toHaveLength(1);
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 2]);
    expect(view.getByText('更新后的订单内容')).toBeTruthy();
    expect(view.queryByLabelText('标记已读')).toBeNull();
    await fireEvent(view.getByText('订单进度'), 'refresh');
    await view.findByLabelText('标记已读');
    expect(view.queryByText('到货提醒')).toBeNull();
    expect(messages.mock.calls.map(([page]) => page)).toEqual([1, 2, 2, 1]);
    expect(markMessageRead).toHaveBeenCalledTimes(1);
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
