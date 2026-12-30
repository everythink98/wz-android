import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Text } from 'react-native';
import { ProductComments } from '@/features/store/ProductComments';
import { ProductScreen } from '@/features/store/ProductScreen';
import { appQueryClient } from '@/platform/query/serverState';
import { fireEvent, pressLabels, render } from '../render';
import { renderStorePage } from './renderStorePage';
import { storePageFixture, storePageWrapper } from './storePageFixture';

let mockStore: ReturnType<typeof storePageFixture>;
beforeEach(() => {
  mockStore = storePageFixture();
});

const header = <Text>商品说明</Text>;
function screen(enabled = true, onRefresh = () => {}) {
  return <ProductComments productId="7" enabled={enabled} header={header} refreshing={false} onRefresh={onRefresh} />;
}
const options = { wrapper: storePageWrapper(() => mockStore) };

describe('商品评价', () => {
  it('loads a shared link by its canonical product and isolates replies with matching comment IDs', async () => {
    const { product, comments, replies } = mockStore.gateway;
    const sharedId = 'aaaaaaaa-1111-4111-8111-111111111111';
    product.mockResolvedValue({ id: '7', name: '计时器', productType: 'normal' });
    comments.mockResolvedValue({ commentEnabled: true, items: [{ id: '1', content: '计时准确', replyCount: 1 }] });
    replies
      .mockResolvedValueOnce({ items: [{ id: '2', content: '计时器的回复' }] })
      .mockResolvedValueOnce({ items: [{ id: '2', content: '杯子的回复' }] });
    const view = await renderStorePage(<ProductScreen productId={sharedId} />, '计时准确', options);
    expect(product).toHaveBeenCalledWith(sharedId, expect.anything());
    expect(comments).toHaveBeenCalledWith('7', 1, expect.anything());
    await pressLabels(view, '查看其余回复');
    await view.findByText('计时器的回复');
    comments.mockResolvedValue({ commentEnabled: true, items: [{ id: '1', content: '手感很好', replyCount: 1 }] });
    await view.rerender(
      <ProductComments productId="8" enabled header={header} refreshing={false} onRefresh={() => {}} />
    );
    await view.findByText('手感很好');
    await pressLabels(view, '查看其余回复');
    await view.findByText('杯子的回复');
    expect(view.queryByText('计时器的回复')).toBeNull();
  });

  it('refreshes an external shop in ProductScreen without loading comments', async () => {
    const { product, comments } = mockStore.gateway;
    const shop = { id: '7', name: '花店', productType: 'store' } as const;
    product
      .mockResolvedValueOnce({ ...shop, description: '原店铺说明' })
      .mockResolvedValue({ ...shop, description: '新店铺说明' });
    const view = await renderStorePage(<ProductScreen productId="7" />, '原店铺说明', options);
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await view.findByText('新店铺说明');
    expect(product.mock.calls.map(([id]) => id)).toEqual(['7', '7']);
    expect(comments).not.toHaveBeenCalled();
  });

  it('keeps the header refreshable when comments are disabled', async () => {
    const refresh = jest.fn<() => void>();
    const view = await render(screen(false, refresh), options);
    expect(view.getByText('商品说明')).toBeTruthy();
    expect(view.queryByText('商品评价')).toBeNull();
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mockStore.gateway.comments).not.toHaveBeenCalled();
    expect(appQueryClient.getQueriesData({})).toHaveLength(0);
  });

  it('reuses complete previews and retries only the missing page on demand', async () => {
    const { comments, replies } = mockStore.gateway;
    const preview = { id: '31', content: '第一条回复' };
    comments.mockResolvedValue({
      commentEnabled: true,
      averageRating: 4.5,
      ratedCount: 1,
      total: 3,
      items: [
        { id: '1', content: '没有回复' },
        { id: '2', content: '评价', replyCount: 1, replyPreview: { items: [{ id: '24', content: '完整预览' }] } },
        { id: '3', content: '有更多回复', replyCount: 2, replyPreview: { items: [preview], nextPage: 2 } }
      ]
    });
    replies
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce({ items: [preview, { id: '32', content: '第二条回复' }] });
    const view = await renderStorePage(screen(), '第一条回复', options);
    expect(view.getByText('完整预览')).toBeTruthy();
    expect(view.getByText('4.5 分')).toBeTruthy();
    expect(replies).not.toHaveBeenCalled();
    expect(view.getAllByLabelText('查看其余回复')).toHaveLength(1);
    await pressLabels(view, '查看其余回复');
    await view.findByLabelText('重新加载回复');
    await pressLabels(view, '重新加载回复');
    await view.findByText('第二条回复');
    expect(view.getAllByText('第一条回复')).toHaveLength(1);
    expect(view.queryByLabelText('查看其余回复')).toBeNull();
    expect(replies.mock.calls.map(([id, page]) => [id, page])).toEqual([
      ['3', 2],
      ['3', 2]
    ]);
  });

  it('refreshes only the first comment page and retains the rest until that page succeeds', async () => {
    const { comments } = mockStore.gateway;
    comments
      .mockResolvedValueOnce({ commentEnabled: true, items: [{ id: '1', content: '第一条' }], nextPage: 2 })
      .mockResolvedValueOnce({ commentEnabled: true, items: [{ id: '2', content: '第二条' }] })
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce({ commentEnabled: true, items: [{ id: '3', content: '新评价' }], nextPage: 2 });
    const view = await renderStorePage(screen(), '第一条', options);
    await pressLabels(view, '查看更多评价');
    await view.findByText('第二条');
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await view.findByLabelText('重新加载评价');
    expect(view.getByText('第二条')).toBeTruthy();
    await pressLabels(view, '重新加载评价');
    await view.findByText('新评价');
    expect(view.queryByText('第二条')).toBeNull();
    expect(comments.mock.calls.map((call) => call[1])).toEqual([1, 2, 1, 1]);
  });

  it('refreshes expanded replies without fetching collapsed threads', async () => {
    const { comments, replies } = mockStore.gateway;
    comments.mockResolvedValue({
      commentEnabled: true,
      items: [
        { id: '1', content: '已展开', replyCount: 2 },
        { id: '2', content: '未展开', replyCount: 1 }
      ]
    });
    replies.mockResolvedValueOnce({ items: [{ id: '3', content: '原回复' }] }).mockResolvedValueOnce({
      items: [
        { id: '3', content: '原回复' },
        { id: '4', content: '新回复' }
      ]
    });
    const view = await renderStorePage(screen(), '已展开', options);
    await fireEvent.press(view.getAllByLabelText('查看其余回复')[0]);
    await view.findByText('原回复');
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    await view.findByText('新回复');
    expect(replies.mock.calls.map(([id, page]) => [id, page])).toEqual([
      ['1', 1],
      ['1', 1]
    ]);
  });

  it('loads only requested comment pages and does not repeat overlapping rows on retry', async () => {
    const { comments, replies } = mockStore.gateway;
    const first = { id: '1', content: '首条评价', replyCount: 1 };
    comments
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce({ commentEnabled: true, items: [first], nextPage: 2 })
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce({ commentEnabled: true, items: [first, { id: '2', content: '另一条评价' }] });
    replies.mockResolvedValue({ items: [{ id: '4', content: '商家回复', isSeller: true }] });
    const view = await render(screen(), options);
    await view.findByLabelText('重新加载评价');
    await pressLabels(view, '重新加载评价');
    await view.findByText('首条评价');
    expect(comments).toHaveBeenCalledTimes(2);
    await pressLabels(view, '查看其余回复');
    await view.findByText('商家回复');
    expect(replies).toHaveBeenCalledWith('1', 1, expect.anything());
    await pressLabels(view, '查看更多评价');
    await view.findByLabelText('重新加载评价');
    await pressLabels(view, '重新加载评价');
    await view.findByText('另一条评价');
    expect(view.getAllByText('首条评价')).toHaveLength(1);
    expect(comments.mock.calls.map(([, page]) => page)).toEqual([1, 1, 2, 2]);
    expect(view.queryByLabelText('查看更多评价')).toBeNull();
  });
});
