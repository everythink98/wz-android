import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as Clipboard from 'expo-clipboard';
import type { StoreOrder } from '@/domain/store/commerce';
import { StoreError } from '@/domain/store/store';
import { OrdersScreen } from '@/features/store/OrdersScreen';
import { OrderDetailScreen } from '@/features/store/OrderDetailScreen';
import { appQueryClient } from '@/platform/query/serverState';
import { act, fireEvent, pressLabels, render, waitFor } from '../render';
import { renderStorePage } from './renderStorePage';
import { orderFixture, orderPage } from './orderFixture';

jest.mock('@/features/store/StoreContext', () => ({ useStore: () => mockStore }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));

const pending: StoreOrder = {
  orderNo: 'O1',
  status: 'pending',
  displayStatus: 'pending',
  statusLabel: '待支付',
  productId: '1',
  productName: '计时器',
  quantity: 1,
  amount: 15,
  createdAt: '2026-01-01T12:00:00Z',
  canPay: true,
  canCancel: true,
  canRefresh: true,
  paymentConfirming: false
};
const delivered: StoreOrder = {
  ...pending,
  status: 'delivered',
  displayStatus: 'delivered',
  statusLabel: '已发货',
  deliveryContent: '收货样例',
  paidAt: '2026-01-01T12:01:00Z',
  deliveredAt: '2026-01-01T12:02:00Z',
  canPay: false,
  canCancel: false,
  canRefresh: false
};
const detail = () => orderPage(<OrderDetailScreen orderNo="O1" />);
let mockStore = orderFixture();
beforeEach(() => {
  jest.clearAllMocks();
  mockStore = orderFixture();
  mockStore.gateway.order.mockResolvedValue(pending);
});

describe('store orders', () => {
  it('makes repeats distinguishable by quantity and amount for a screen reader and keeps pending rows private when inactive', async () => {
    mockStore.gateway.orders.mockResolvedValue({
      orders: [pending, { ...pending, orderNo: 'O2', quantity: 2, amount: 30 }]
    });
    const list = () => orderPage(<OrdersScreen />);
    const view = await renderStorePage(list(), '30 LDC');
    await fireEvent.press(view.getByLabelText(/计时器.*2 件.*30 LDC/));
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'order', orderNo: 'O2' });
    mockStore.active = false;
    await view.rerender(list());
    expect(view.queryByText('30 LDC')).toBeNull();
    mockStore.active = true;
    await view.rerender(list());
    await view.findByText('30 LDC');
  });
  it('opens a pending submission in checkout and loads buyer orders across pages', async () => {
    const { orders, pendingOrders } = mockStore.gateway;
    pendingOrders.mockResolvedValue([{ productId: '8', quantity: 2, expectedAmount: 12 }]);
    orders
      .mockResolvedValueOnce({ orders: [pending], nextPage: 2 })
      .mockResolvedValue({ orders: [{ ...pending, orderNo: 'O2', productName: '时钟' }] });
    const view = await renderStorePage(orderPage(<OrdersScreen />), '订单待核对');
    await fireEvent.press(view.getByText('去核对'));
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'checkout', productId: '8' });
    await pressLabels(view, '加载更多');
    await fireEvent.press(await view.findByText('时钟'));
    expect(orders).toHaveBeenLastCalledWith(2, expect.anything());
    expect(mockStore.open).toHaveBeenLastCalledWith({ kind: 'order', orderNo: 'O2' });
  });

  it('keeps the original order pending until a server read after the cashier closes', async () => {
    const { order, paymentUrl, refreshOrder } = mockStore.gateway;
    const closed = Promise.withResolvers<void>();
    mockStore.pay.mockReturnValue(closed.promise);
    const view = await renderStorePage(detail(), '待支付');
    expect(paymentUrl).not.toHaveBeenCalled();
    await pressLabels(view, '继续支付', '继续支付');
    expect(paymentUrl).toHaveBeenCalledWith('O1', expect.anything(), 15);
    expect(mockStore.pay).toHaveBeenCalledTimes(1);
    expect(order).toHaveBeenCalledTimes(1);
    await act(async () => closed.resolve());
    await waitFor(() => expect(order).toHaveBeenCalledTimes(2));
    expect(view.getByText('待支付')).toBeTruthy();
    expect(view.getByText(/请先核对支付状态/)).toBeTruthy();
    expect(view.queryByText('请前往 LDC 收银台完成支付。')).toBeNull();
    expect(refreshOrder).not.toHaveBeenCalled();
    order.mockResolvedValue(delivered);
    await pressLabels(view, '核对支付状态');
    expect(refreshOrder).toHaveBeenCalledTimes(1);
    await view.findByText('查看内容');
    expect(view.queryByLabelText('继续支付')).toBeNull();
  });

  it('can recover a read on the same detail screen if the current session was temporarily unavailable', async () => {
    let current = false;
    mockStore.isCurrent = () => current;
    const view = await render(detail());
    expect(mockStore.gateway.order).not.toHaveBeenCalled();
    current = true;
    await pressLabels(view, '刷新订单');
    expect(view.getByText('待支付')).toBeTruthy();
    expect(mockStore.gateway.order).toHaveBeenCalledTimes(1);
  });

  it('does not refresh an order under expired credentials after an action was rejected', async () => {
    const { order, refreshOrder } = mockStore.gateway;
    refreshOrder.mockRejectedValueOnce(new StoreError('士多授权过期', 'AUTH_EXPIRED', 401));
    const view = await renderStorePage(detail(), '待支付');
    await pressLabels(view, '核对支付状态');
    expect(order).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('继续支付')).toBeNull();
  });

  it('reports a failed payment check while confirmation is pending and still warns against paying twice', async () => {
    const { order, refreshOrder } = mockStore.gateway;
    order.mockResolvedValue({
      ...pending,
      statusLabel: '支付中',
      paymentConfirming: true,
      canPay: false,
      canCancel: false
    });
    refreshOrder.mockRejectedValueOnce(new StoreError('暂时无法核对支付状态'));
    const view = await renderStorePage(detail(), '支付中');
    await pressLabels(view, '核对支付状态');
    expect(order).toHaveBeenCalledTimes(2);
    expect(view.getByText('暂时无法核对支付状态')).toBeTruthy();
    expect(view.getByText(/请勿重复支付/)).toBeTruthy();
    expect(view.queryByLabelText('继续支付')).toBeNull();
  });

  it('leaves the payment spinner when account verification is interrupted without replaying payment', async () => {
    let current = true;
    mockStore.isCurrent = () => current;
    mockStore.pay.mockImplementationOnce(async () => {
      current = false;
    });
    const view = await renderStorePage(detail(), '待支付');
    await pressLabels(view, '继续支付');
    expect(view.getByLabelText('刷新订单')).toBeEnabled();
    expect(view.queryByLabelText('继续支付')).toBeNull();
    current = true;
    mockStore.gateway.order.mockResolvedValue(delivered);
    await pressLabels(view, '刷新订单');
    await view.findByText('查看内容');
    expect(mockStore.pay).toHaveBeenCalledTimes(1);
    expect(mockStore.gateway.order).toHaveBeenCalledTimes(2);
  });

  it('checks once on focus and ignores the earlier payment completion after focus returns', async () => {
    const { order } = mockStore.gateway;
    const cashier = Promise.withResolvers<void>();
    mockStore.pay.mockImplementation((_, signal, onMounted) => {
      if (!signal.aborted) onMounted?.();
      return cashier.promise;
    });
    const view = await renderStorePage(detail(), '待支付');
    await pressLabels(view, '继续支付');
    mockStore.owned = false;
    mockStore.active = false;
    await view.rerender(detail());
    expect(mockStore.pay.mock.calls[0][1].aborted).toBe(true);
    order.mockResolvedValue(delivered);
    mockStore.owned = true;
    mockStore.active = true;
    await view.rerender(detail());
    await view.findByText('查看内容');
    await act(async () => cashier.resolve());
    expect(order).toHaveBeenCalledTimes(2);
    expect(mockStore.pay).toHaveBeenCalledTimes(1);
  });

  it('never opens a late cashier link or keeps an old cancellation dialog after backgrounding', async () => {
    const { paymentUrl, cancelOrder } = mockStore.gateway;
    const link = Promise.withResolvers<string>();
    paymentUrl.mockReturnValue(link.promise);
    const view = await renderStorePage(detail(), '待支付');
    await pressLabels(view, '继续支付');
    mockStore.active = false;
    await view.rerender(detail());
    mockStore.active = true;
    await view.rerender(detail());
    await act(async () => link.resolve('https://credit.linux.do/'));
    expect(mockStore.pay).not.toHaveBeenCalled();
    await pressLabels(view, '取消订单');
    expect(view.getByTestId('app-dialog')).toBeTruthy();
    mockStore.active = false;
    await view.rerender(detail());
    expect(view.queryByTestId('app-dialog')).toBeNull();
    mockStore.active = true;
    await view.rerender(detail());
    await view.findByText('待支付');
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  it('cancels only after confirmation and never replays a lost cancellation receipt', async () => {
    const { order, cancelOrder } = mockStore.gateway;
    const view = await renderStorePage(detail(), '待支付');
    await pressLabels(view, '取消订单', '保留订单');
    expect(cancelOrder).not.toHaveBeenCalled();
    cancelOrder.mockRejectedValue(new StoreError('响应中断', '', 0, true));
    order.mockResolvedValue({
      ...pending,
      status: 'cancelled',
      displayStatus: 'cancelled',
      statusLabel: '已取消',
      canPay: false,
      canCancel: false,
      canRefresh: false
    });
    await pressLabels(view, '取消订单', '确认取消');
    await view.findByText('已取消');
    expect(cancelOrder).toHaveBeenCalledTimes(1);
    expect(order).toHaveBeenCalledTimes(2);
    expect(view.queryByLabelText('继续支付')).toBeNull();
  });

  it('keeps fulfillment out of query storage and hidden until requested, then hides it again on refresh and backgrounding', async () => {
    mockStore.gateway.order.mockResolvedValue(delivered);
    const view = await renderStorePage(detail(), '查看内容');
    expect(view.queryByText('收货样例')).toBeNull();
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
    await pressLabels(view, '查看内容', '复制收货内容');
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('收货样例');
    expect(JSON.stringify(appQueryClient.getQueriesData({ queryKey: mockStore.queryKey }))).not.toContain('收货样例');
    await pressLabels(view, '刷新订单');
    await view.findByText('查看内容');
    expect(view.queryByText('收货样例')).toBeNull();
    await pressLabels(view, '查看内容');
    mockStore.active = false;
    await view.rerender(detail());
    expect(view.queryByText('收货样例')).toBeNull();
    expect(view.queryByText('15 LDC')).toBeNull();
    mockStore.active = true;
    await view.rerender(detail());
    await view.findByText('查看内容');
    expect(view.queryByText('收货样例')).toBeNull();
  });

  it('dismisses long delivery text without leaving the order and copies the exact original only on request', async () => {
    const content = '第一行\n  保留空格\n' + '演示内容\n'.repeat(50);
    mockStore.gateway.order.mockResolvedValue({ ...delivered, deliveryContent: content, productSubtotal: 15 });
    const view = await renderStorePage(detail(), '查看内容');
    expect(view.getAllByText('15 LDC')).toHaveLength(1);
    await pressLabels(view, '查看内容');
    expect(view.getByTestId('modal-sheet')).toBeTruthy();
    await pressLabels(view, '隐藏内容');
    expect(view.queryByText(/第一行/)).toBeNull();
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
    await pressLabels(view, '查看内容', '复制收货内容');
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(content);
    expect(view.queryByText(/第一行/)).toBeNull();
    expect(mockStore.gateway.order).toHaveBeenCalledTimes(1);
  });

  it('keeps delivery visible for a copy retry and hides it after success', async () => {
    mockStore.gateway.order.mockResolvedValue(delivered);
    jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('clipboard unavailable'));
    const view = await renderStorePage(detail(), '查看内容');
    await pressLabels(view, '查看内容', '复制收货内容');
    expect(mockStore.notify).toHaveBeenCalledWith('复制失败，请重试');
    expect(view.getByText('收货样例')).toBeTruthy();
    await pressLabels(view, '复制收货内容');
    expect(view.queryByText('收货样例')).toBeNull();
    expect(mockStore.notify).toHaveBeenLastCalledWith('已复制收货内容');
  });

  it('keeps the order open on Android back and ignores a delayed clipboard result after reopening delivery', async () => {
    mockStore.gateway.order.mockResolvedValue(delivered);
    const copied = Promise.withResolvers<boolean>();
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(copied.promise);
    const view = await renderStorePage(detail(), '查看内容');
    await pressLabels(view, '查看内容', '复制收货内容');
    await fireEvent(view.getByTestId('modal-sheet'), 'requestClose');
    expect(view.queryByText('收货样例')).toBeNull();
    await pressLabels(view, '查看内容');
    await act(async () => copied.resolve(true));
    expect(view.getByText('收货样例')).toBeTruthy();
    expect(mockStore.notify).not.toHaveBeenCalled();
    await pressLabels(view, '关闭收货内容');
    expect(view.queryByText('收货样例')).toBeNull();
    expect(mockStore.gateway.order).toHaveBeenCalledTimes(1);
  });

  it('shows refund progress and routes after-sales to the original order page', async () => {
    mockStore.gateway.order.mockResolvedValue({
      ...delivered,
      deliveryContent: undefined,
      displayStatus: 'refund_pending',
      refundStatus: 'requested',
      statusLabel: '退款中'
    });
    const view = await renderStorePage(detail(), '等待卖家处理');
    expect(view.queryByLabelText('查看内容')).toBeNull();
    await pressLabels(view, '前往士多处理售后');
    expect(mockStore.openExternal).toHaveBeenCalledWith('https://ldcstore.com/order/O1?role=buyer');
  });

  it('gates reads and payment actions by the live store features', async () => {
    const features = mockStore.status.features;
    features.orderRead = false;
    const view = await render(detail());
    expect(mockStore.gateway.order).not.toHaveBeenCalled();
    features.orderRead = true;
    features.orderPayment = false;
    features.orderCancel = false;
    await view.rerender(detail());
    await view.findByText('待支付');
    expect(view.queryByLabelText('继续支付')).toBeNull();
    expect(view.queryByLabelText('核对支付状态')).toBeNull();
    expect(view.queryByLabelText('取消订单')).toBeNull();
  });

  it('rechecks a changed store policy at cancellation confirmation and before opening the cashier', async () => {
    const { cancelOrder, order, paymentUrl } = mockStore.gateway;
    const link = Promise.withResolvers<string>();
    paymentUrl.mockReturnValueOnce(link.promise);
    const view = await renderStorePage(detail(), '待支付');
    await pressLabels(view, '取消订单');
    const features = { ...mockStore.status.features, orderCancel: false };
    mockStore = { ...mockStore, status: { features } };
    await view.rerender(detail());
    await pressLabels(view, '确认取消');
    expect(cancelOrder).not.toHaveBeenCalled();
    expect(view.queryByLabelText('取消订单')).toBeNull();

    await pressLabels(view, '继续支付');
    expect(paymentUrl).toHaveBeenCalledTimes(1);
    mockStore = { ...mockStore, status: { features: { ...features, orderPayment: false } } };
    await view.rerender(detail());
    await act(async () => link.resolve('https://credit.linux.do/'));
    await waitFor(() => expect(order).toHaveBeenCalledTimes(2));
    expect(mockStore.pay).not.toHaveBeenCalled();
    expect(view.queryByLabelText('继续支付')).toBeNull();
    expect(view.queryByLabelText('核对支付状态')).toBeNull();
  });
});
