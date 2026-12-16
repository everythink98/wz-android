import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Text } from 'react-native';
import { ProductComments } from '@/features/store/ProductComments';
import { ProductScreen } from '@/features/store/ProductScreen';
import { appQueryClient } from '@/platform/query/serverState';
import type { StoreGateway } from '@/sources/storeGateway';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { fireEvent, pressLabels, render } from '../render';

jest.mock('@/features/store/StoreContext', () => ({ useStore: () => mockStore }));

function store() {
  return {
    active: true,
    scope: 'reader',
    status: { features: { publicBrowse: true } },
    isCurrent: () => true,
    queryKey: ['store', 'reader'],
    gateway: {
      product: jest.fn<StoreGateway['product']>(),
      comments: jest.fn<StoreGateway['comments']>(),
      replies: jest.fn<StoreGateway['replies']>()
    }
  };
}
let mockStore = store();
beforeEach(() => {
  mockStore = store();
});

const header = <Text>商品说明</Text>;
function screen(enabled = true, onRefresh = () => {}) {
  return <ProductComments productId="7" enabled={enabled} header={header} refreshing={false} onRefresh={onRefresh} />;
}
const options = { wrapper: QueryTestWrapper };

describe('商品评价', () => {
  it('loads comments and keys replies by the product ID returned for a shared link', async () => {
    const { product, comments } = mockStore.gateway;
    const sharedId = 'aaaaaaaa-1111-4111-8111-111111111111';
    product.mockResolvedValue({ id: '7', name: '计时器', productType: 'normal' });
    comments.mockResolvedValue({ commentEnabled: true, items: [{ id: '1', content: '计时准确', replyCount: 1 }] });
    const view = await render(<ProductScreen productId={sharedId} />, options);
    await view.findByText('计时准确');
    expect(product).toHaveBeenCalledWith(sharedId, expect.anything());
    expect(comments).toHaveBeenCalledWith('7', 1, expect.anything());
    expect(appQueryClient.getQueryData([...mockStore.queryKey, 'comments', '7'])).toBeDefined();
    expect(appQueryClient.getQueryCache().findAll({ queryKey: [...mockStore.queryKey, 'replies', '7'] })).toHaveLength(
      1
    );
  });

  it('keeps the external shop description refreshable without requesting comments', async () => {
    const refresh = jest.fn<() => void>();
    const view = await render(screen(false, refresh), options);
    expect(view.getByText('商品说明')).toBeTruthy();
    expect(view.queryByText('商品评价')).toBeNull();
    await fireEvent(view.getByTestId('store-product-details'), 'refresh');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mockStore.gateway.comments).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryCache().findAll({ queryKey: [...mockStore.queryKey, 'comments'] })).toHaveLength(0);
  });

  it('reuses complete previews without creating reply queries and retries the missing page on demand', async () => {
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
    const view = await render(screen(), options);
    await view.findByText('第一条回复');
    expect(view.getByText('完整预览')).toBeTruthy();
    expect(view.getByText('4.5 分')).toBeTruthy();
    expect(replies).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryCache().findAll({ queryKey: [...mockStore.queryKey, 'replies'] })).toHaveLength(1);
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
    const view = await render(screen(), options);
    await view.findByText('第一条');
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
    const view = await render(screen(), options);
    await view.findByText('已展开');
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
