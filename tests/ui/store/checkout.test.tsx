import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { StoreQuote } from '@/domain/store/commerce';
import { StoreError } from '@/domain/store/store';
import { CheckoutScreen } from '@/features/store/CheckoutScreen';
import { ProductActions } from '@/features/store/ProductActions';

import { backgroundRoundTrip } from '../account/testAccountNavigation';
import { expectNoCalls } from '../checks';
import type { MissingStoreOrder, StoreSubmission } from '@/sources/storeGateway';
import { act, fireEvent, pressLabels, render, waitFor, within } from '../render';
import { renderStorePage } from './renderStorePage';
import { orderFixture } from './orderFixture';
import { storePageWrapper } from './storePageFixture';

let mockStore: ReturnType<typeof orderFixture>;
const Page = storePageWrapper(() => mockStore);
function quote(quantity = 1, unit = 20): StoreQuote {
  const productSubtotal = quantity * unit;
  return {
    productId: '1',
    quantity,
    productSubtotal,
    remainingQuantity: 2,
    coupons: [
      { claimId: '3', name: '五元券', eligible: true, payableAmount: productSubtotal - 5 },
      { claimId: '4', name: '两元券', eligible: true, payableAmount: productSubtotal - 2 },
      { claimId: '5', name: '指定商品券', eligible: false, reason: '本商品不可用' }
    ]
  };
}
const intent = { productId: '1', quantity: 2, couponClaimId: '3', expectedAmount: 35 };
function missingFixture() {
  const check = jest.fn<MissingStoreOrder['check']>();
  const missing = {
    state: 'missing' as const,
    intent,
    check,
    retry: jest.fn<MissingStoreOrder['retry']>().mockResolvedValue({ state: 'created', orderNo: 'O1' }),
    remove: jest.fn<MissingStoreOrder['remove']>().mockResolvedValue(undefined)
  };
  check.mockResolvedValue(missing);
  return missing;
}
let original: ReturnType<typeof missingFixture>;
const page = () => (
  <Page>
    <CheckoutScreen productId="1" />
  </Page>
);

beforeEach(() => {
  mockStore = orderFixture();
  original = missingFixture();
  mockStore.gateway.quoteOrder.mockImplementation(async (_, quantity) => quote(quantity));
});

describe('store checkout', () => {
  it('recovers the order under the canonical product ID before quoting a historical link', async () => {
    const alias = 'aaaaaaaa-1111-4111-8111-111111111111';
    const { recoverOrder, quoteOrder, submitOrder } = mockStore.gateway;
    recoverOrder.mockImplementation(async (id) => (id === '1' ? original : undefined));
    const view = await render(
      <Page>
        <CheckoutScreen productId={alias} />
      </Page>
    );
    await waitFor(() => expect(mockStore.replace).toHaveBeenCalledWith({ kind: 'checkout', productId: '1' }));
    await view.rerender(page());
    await view.findByText('上次订单待核对');
    expectNoCalls({ quoteOrder, submitOrder, retry: original.retry });
  });

  it('does not submit an old confirmation after a batched background round trip', async () => {
    const { quoteOrder, recoverOrder, submitOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    await pressLabels(view, '增加数量');
    const pending = Promise.withResolvers<StoreQuote>();
    quoteOrder.mockReturnValueOnce(pending.promise);
    await pressLabels(view, '确认兑换');
    await backgroundRoundTrip();
    await act(async () => pending.resolve(quote(2)));
    expect(submitOrder).not.toHaveBeenCalled();
    expect(recoverOrder).toHaveBeenCalledTimes(2);
    expect(view.getByText('35 LDC')).toBeTruthy();
  });

  it('keeps quantity and coupon opt-out across a focus change, reprices and checks for an unresolved order first', async () => {
    const { quoteOrder, recoverOrder, submitOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    await pressLabels(view, '选择优惠券', '不使用优惠券', '修改数量，当前 1 件');
    const input = view.getByLabelText('输入数量');
    await fireEvent.changeText(input, '3');
    expect(view.getByLabelText('确定')).toBeDisabled();
    await fireEvent.changeText(input, '2');
    await pressLabels(view, '确定');
    const recovery = Promise.withResolvers<StoreSubmission | undefined>();
    recoverOrder.mockReturnValueOnce(recovery.promise);
    quoteOrder.mockClear().mockImplementation(async (_, quantity) => quote(quantity, 21));
    mockStore.active = false;
    await view.rerender(page());
    expect(view.queryByLabelText('确认兑换')).toBeNull();
    mockStore.active = true;
    await view.rerender(page());
    expect(recoverOrder).toHaveBeenCalledTimes(2);
    expect(quoteOrder).not.toHaveBeenCalled();
    await act(async () => recovery.resolve(undefined));
    expect(quoteOrder).toHaveBeenCalledTimes(1);
    expect(quoteOrder).toHaveBeenCalledWith('1', 2, expect.anything());
    expect(view.getAllByText('42 LDC')).toHaveLength(2);
    expect(view.getByText('未使用')).toBeTruthy();
    expect(submitOrder).not.toHaveBeenCalled();
  });

  it('keeps submit disabled in place during repricing and hides the obsolete total', async () => {
    const { quoteOrder, submitOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    const pending = Promise.withResolvers<StoreQuote>();
    quoteOrder.mockReturnValueOnce(pending.promise);
    await pressLabels(view, '增加数量');
    expect(view.queryByText('15 LDC')).toBeNull();
    expect(view.queryByText('— LDC')).toBeNull();
    expect(view.getByText('正在核价')).toBeTruthy();
    expect(view.getByLabelText('确认兑换')).toBeDisabled();
    await pressLabels(view, '确认兑换');
    expect(submitOrder).not.toHaveBeenCalled();
    await act(async () => pending.resolve(quote(2)));
    expect(view.getByText('35 LDC')).toBeTruthy();
    expect(view.getByLabelText('确认兑换')).toBeEnabled();
  });

  it('steps down to the remaining quota and requires another quote when none is left', async () => {
    const { quoteOrder, submitOrder } = mockStore.gateway;
    quoteOrder
      .mockResolvedValueOnce({ ...quote(), remainingQuantity: 3 })
      .mockResolvedValueOnce({ ...quote(2), remainingQuantity: 3 })
      .mockResolvedValueOnce({ ...quote(3), remainingQuantity: 1 })
      .mockResolvedValueOnce({ ...quote(), remainingQuantity: 0 });
    const view = await renderStorePage(page(), '15 LDC');
    await pressLabels(view, '增加数量');
    await view.findByText('35 LDC');
    await pressLabels(view, '增加数量');
    await view.findByText('55 LDC');
    expect(view.getByLabelText('确认兑换')).toBeDisabled();
    await pressLabels(view, '减少数量');
    await view.findByText('15 LDC');
    expect(quoteOrder).toHaveBeenLastCalledWith('1', 1, expect.anything());
    expect(view.getByLabelText('确认兑换')).toBeDisabled();
    await pressLabels(view, '重新核价');
    await waitFor(() => expect(view.getByLabelText('确认兑换')).toBeEnabled());
    expect(submitOrder).not.toHaveBeenCalled();
  });

  it('uses the selected coupon and the quote limit, and stops on a price change until confirmed again', async () => {
    const { quoteOrder, submitOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    await pressLabels(view, '增加数量');
    await view.findByText('35 LDC');
    expect(view.getByLabelText('增加数量')).toBeDisabled();
    await pressLabels(view, '选择优惠券');
    expect(view.getByText('本商品不可用')).toBeTruthy();
    await fireEvent.press(view.getByText('两元券'));
    await view.findByText('38 LDC');
    quoteOrder.mockResolvedValue(quote(2, 21));
    await pressLabels(view, '确认兑换');
    await view.findByText(/商品或优惠已变化/);
    expect(view.getByText('40 LDC')).toBeTruthy();
    expect(submitOrder).not.toHaveBeenCalled();
    await pressLabels(view, '确认兑换');
    await waitFor(() => expect(mockStore.replace).toHaveBeenCalledWith({ kind: 'order', orderNo: 'O1' }));
    expect(submitOrder).toHaveBeenCalledWith({ ...intent, couponClaimId: '4', expectedAmount: 40 }, expect.anything());
    expect(mockStore.pay).not.toHaveBeenCalled();
  });

  it('应付金额相同，换券或商品小计变化时仍须逐次确认（STORE-04）', async () => {
    const { quoteOrder, submitOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    const otherCoupon = {
      ...quote(),
      coupons: [{ claimId: '6', name: '另一张券', eligible: true, payableAmount: 15 }]
    };
    quoteOrder.mockResolvedValueOnce(otherCoupon).mockResolvedValue({ ...otherCoupon, productSubtotal: 23 });
    await pressLabels(view, '确认兑换');
    await view.findByText('另一张券');
    expect(submitOrder).not.toHaveBeenCalled();
    await pressLabels(view, '确认兑换');
    await view.findByText('23 LDC');
    expect(submitOrder).not.toHaveBeenCalled();
    await pressLabels(view, '确认兑换');
    expect(submitOrder).toHaveBeenCalledTimes(1);
    expect(submitOrder).toHaveBeenCalledWith(
      { ...intent, quantity: 1, couponClaimId: '6', expectedAmount: 15 },
      expect.anything()
    );
  });

  it('only retries the original intent by explicit confirmation after a negative lookup', async () => {
    const { recoverOrder, quoteOrder, product } = mockStore.gateway;
    product.mockResolvedValue({ ...(await product('1')), description: '有效期 30 天' });
    recoverOrder.mockResolvedValueOnce({ state: 'unknown', intent, check: original.check });
    const view = await renderStorePage(page(), '上次订单待核对');
    expect(view.queryByLabelText('重试原订单')).toBeNull();
    expect(view.queryByLabelText('核对并移除记录')).toBeNull();
    await pressLabels(view, '核对订单', '重试原订单');
    expect(original.check).toHaveBeenCalledTimes(1);
    expect(recoverOrder).toHaveBeenCalledTimes(1);
    expect(original.retry).not.toHaveBeenCalled();
    expect(view.getByText(/计时器.*五元券.*35 LDC.*有效期 30 天/s)).toBeTruthy();
    await fireEvent.press(within(view.getByTestId('app-dialog')).getByText('重试原订单'));
    expect(original.retry).toHaveBeenCalledWith(expect.anything());
    expect(quoteOrder).toHaveBeenCalledWith('1', 2, expect.anything());
    expect(mockStore.replace).toHaveBeenCalledWith({ kind: 'order', orderNo: 'O1' });
  });

  it.each(['check', 'remove', 'retry'] as const)(
    'does not adopt a replacement while attempting to %s the original order',
    async (action) => {
      const { recoverOrder, submitOrder } = mockStore.gateway;
      recoverOrder.mockResolvedValueOnce(original).mockResolvedValueOnce(missingFixture());
      original[action].mockRejectedValueOnce(new StoreError('待核对订单已变化，请重新查看。', 'ORDER_CHANGED'));
      const view = await renderStorePage(page(), '上次订单待核对');
      if (action === 'check') await pressLabels(view, '核对订单');
      else if (action === 'remove') await pressLabels(view, '核对并移除记录', '确认移除');
      else {
        await pressLabels(view, '重试原订单');
        await fireEvent.press(within(view.getByTestId('app-dialog')).getByText('重试原订单'));
      }
      await view.findByText('待核对订单已变化，请重新查看。');
      expect(recoverOrder).toHaveBeenCalledTimes(1);
      expect(submitOrder).not.toHaveBeenCalled();
      expect(mockStore.replace).not.toHaveBeenCalled();
      expect(mockStore.back).not.toHaveBeenCalled();
    }
  );

  it('can remove a missing submission after confirmation without a purchasable product or a new order', async () => {
    const { recoverOrder, submitOrder, product, quoteOrder } = mockStore.gateway;
    recoverOrder.mockResolvedValueOnce(original);
    product.mockRejectedValue(new StoreError('商品已下架', '', 404));
    const view = await renderStorePage(page(), '上次订单待核对');
    await pressLabels(view, '重试原订单');
    expect(view.getByText('商品已下架')).toBeTruthy();
    await pressLabels(view, '核对并移除记录', '保留记录');
    expect(original.remove).not.toHaveBeenCalled();
    await pressLabels(view, '核对并移除记录', '确认移除');
    expect(original.remove).toHaveBeenCalledWith(expect.anything());
    expect(product).toHaveBeenCalledTimes(1);
    expect(quoteOrder).not.toHaveBeenCalled();
    expect(original.retry).not.toHaveBeenCalled();
    expect(submitOrder).not.toHaveBeenCalled();
    expect(mockStore.back).toHaveBeenCalledTimes(1);
  });

  it('opens a pending order from the product while quotes are disabled (STORE-04)', async () => {
    const { product, recoverOrder, quoteOrder, submitOrder } = mockStore.gateway;
    const listing = await product('1');
    product.mockClear();
    const actions = () => (
      <Page>
        <ProductActions product={listing} />
      </Page>
    );
    mockStore.status.features.orderCreate = false;
    const view = await renderStorePage(actions(), '暂时无法创建订单');
    expect(view.queryByLabelText('立即兑换')).toBeNull();

    mockStore.status.features.orderCreate = true;
    mockStore.status.features.couponClaim = false;
    recoverOrder.mockResolvedValueOnce(original);
    original.check.mockResolvedValueOnce({ state: 'created', orderNo: 'O7' });
    await view.rerender(actions());
    await pressLabels(view, '立即兑换');
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'checkout', productId: '1' });

    await view.rerender(page());
    await view.findByText('上次订单待核对');
    await pressLabels(view, '核对订单');
    expect(mockStore.replace).toHaveBeenCalledWith({ kind: 'order', orderNo: 'O7' });
    expectNoCalls({ product, quoteOrder, submitOrder, retry: original.retry });
  });

  it.each([
    ['couponClaim', '目前无法核价，请稍后重试。'],
    ['orderCreate', '暂时无法创建订单']
  ] as const)(
    'checks for a prior order but skips new quotes when only %s is disabled (STORE-04)',
    async (feature, reason) => {
      const { recoverOrder, quoteOrder, submitOrder } = mockStore.gateway;
      mockStore.status.features[feature] = false;
      const view = await renderStorePage(page(), reason);
      expect(recoverOrder).toHaveBeenCalledWith('1', expect.anything());
      expect(view.getByLabelText('重新加载')).toBeEnabled();
      expect(view.queryByLabelText('确认兑换')).toBeNull();
      expectNoCalls({ quoteOrder, submitOrder });
    }
  );

  it('retains an uncertain record and opens a late order even with new orders disabled', async () => {
    const { recoverOrder, product } = mockStore.gateway;
    mockStore.status.features.orderCreate = false;
    recoverOrder.mockResolvedValue(original);
    original.remove
      .mockResolvedValueOnce({ state: 'unknown', intent, check: original.check })
      .mockResolvedValueOnce({ state: 'created', orderNo: 'O1' });
    const view = await renderStorePage(page(), '上次订单待核对');
    expect(view.queryByLabelText('重试原订单')).toBeNull();
    await pressLabels(view, '核对并移除记录', '确认移除');
    expect(view.queryByLabelText('核对并移除记录')).toBeNull();
    await pressLabels(view, '核对订单', '核对并移除记录', '确认移除');
    expect(mockStore.replace).toHaveBeenCalledWith({ kind: 'order', orderNo: 'O1' });
    expect(mockStore.back).not.toHaveBeenCalled();
    expect(product).not.toHaveBeenCalled();
  });

  it.each(['coupon', 'limit', 'unavailable'])(
    'does not retry an obsolete order after a change to %s',
    async (change) => {
      const { recoverOrder, submitOrder, quoteOrder } = mockStore.gateway;
      recoverOrder.mockResolvedValue(original);
      if (change === 'coupon')
        quoteOrder.mockResolvedValue({
          ...quote(2),
          coupons: [{ claimId: '6', name: '替代券', eligible: true, payableAmount: 35 }]
        });
      if (change === 'limit') quoteOrder.mockResolvedValue({ ...quote(2), remainingQuantity: 1 });
      if (change === 'unavailable') quoteOrder.mockRejectedValue(new StoreError('暂时无法报价'));
      const view = await renderStorePage(page(), '上次订单待核对');
      await pressLabels(view, '重试原订单');
      expect(quoteOrder).toHaveBeenCalledWith('1', 2, expect.anything());
      if (change === 'unavailable') {
        expect(view.getByText('暂时无法报价')).toBeTruthy();
        expect(view.getByLabelText('重试原订单')).toBeEnabled();
        expect(view.queryByTestId('app-dialog')).toBeNull();
      } else {
        const dialog = within(view.getByTestId('app-dialog'));
        expect(dialog.getByText('原订单条件已变化')).toBeTruthy();
        expect(dialog.getByText('重新选择')).toBeTruthy();
        expect(dialog.queryByText('重试原订单')).toBeNull();
      }
      expect(original.retry).not.toHaveBeenCalled();
      expect(submitOrder).not.toHaveBeenCalled();
    }
  );

  it('catches a changed delivery method even when the confirmed retry amount is unchanged', async () => {
    const { recoverOrder, product } = mockStore.gateway;
    recoverOrder.mockResolvedValue(original);
    const item = await product('1');
    product.mockResolvedValueOnce({ ...item, autoDelivery: true }).mockResolvedValue({ ...item, autoDelivery: false });
    const view = await renderStorePage(page(), '上次订单待核对');
    await pressLabels(view, '重试原订单');
    await fireEvent.press(within(view.getByTestId('app-dialog')).getByText('重试原订单'));
    expect(original.retry).not.toHaveBeenCalled();
    expect(view.getByText(/商品或优惠已变化/)).toBeTruthy();
  });

  it('asks before returning to a fresh quote after the original price changes and never sends an order', async () => {
    const { recoverOrder, submitOrder, quoteOrder } = mockStore.gateway;
    recoverOrder.mockResolvedValueOnce(original);
    quoteOrder.mockResolvedValue(quote(2, 30));
    const view = await renderStorePage(page(), '上次订单待核对');
    await pressLabels(view, '重试原订单');
    const dialog = within(view.getByTestId('app-dialog'));
    expect(dialog.getByText('原订单条件已变化')).toBeTruthy();
    expect(dialog.queryByText('重试原订单')).toBeNull();
    await pressLabels(view, '取消');
    expect(original.remove).not.toHaveBeenCalled();
    await pressLabels(view, '重试原订单', '重新选择');
    expect(original.remove).toHaveBeenCalledWith(expect.anything());
    await view.findByText('55 LDC');
    expect(view.getByLabelText('确认兑换')).toBeEnabled();
    expect(original.retry).not.toHaveBeenCalled();
    expect(submitOrder).not.toHaveBeenCalled();
  });

  it('unlocks fresh choices after a rejected retry is removed from the journal', async () => {
    const { recoverOrder, submitOrder } = mockStore.gateway;
    recoverOrder.mockResolvedValueOnce(original);
    original.retry.mockRejectedValue(new StoreError('价格已变化'));
    const view = await renderStorePage(page(), '上次订单待核对');
    await pressLabels(view, '重试原订单');
    await fireEvent.press(within(view.getByTestId('app-dialog')).getByText('重试原订单'));
    await view.findByText('价格已变化');
    expect(view.getByLabelText('修改数量，当前 2 件')).toBeEnabled();
    expect(view.getByText('35 LDC')).toBeTruthy();
    expect(submitOrder).not.toHaveBeenCalled();
  });

  it('keeps an explicit opt-out after a rejected order and never retries automatically', async () => {
    const { submitOrder, quoteOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    await pressLabels(view, '选择优惠券', '不使用优惠券', '增加数量');
    submitOrder.mockImplementationOnce(async () => {
      quoteOrder.mockResolvedValue(quote(2, 21));
      throw new StoreError('士多已更新价格');
    });
    await pressLabels(view, '确认兑换');
    await view.findByText('士多已更新价格');
    expect(view.getByText('未使用')).toBeTruthy();
    expect(view.getByLabelText('修改数量，当前 2 件')).toBeEnabled();
    expect(submitOrder).toHaveBeenCalledTimes(1);
  });

  it('does not send an order if focus is lost during the final price check', async () => {
    const { quoteOrder, submitOrder } = mockStore.gateway;
    const view = await renderStorePage(page(), '15 LDC');
    const check = Promise.withResolvers<StoreQuote>();
    quoteOrder.mockReturnValueOnce(check.promise);
    await pressLabels(view, '确认兑换');
    mockStore.active = false;
    await view.rerender(page());
    mockStore.active = true;
    await view.rerender(page());
    await act(async () => check.resolve(quote()));
    expect(submitOrder).not.toHaveBeenCalled();
    expect(view.getByLabelText('确认兑换')).toBeEnabled();
  });
});
