import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Dimensions, FlatList } from 'react-native';
import type { StoreProduct } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { CatalogScreen as Catalog } from '@/features/store/CatalogScreen';
import { MerchantScreen } from '@/features/store/MerchantScreen';
import { appQueryClient } from '@/platform/query/serverState';
import type { StoreGateway } from '@/sources/storeGateway';
import { fireEvent, pressLabels, render, waitFor, within } from '../render';

jest.mock('@/features/store/StoreContext', () => ({ useStore: () => mockStore }));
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

function product(id: string, name: string, extra: Partial<StoreProduct> = {}): StoreProduct {
  return { id, name, productType: 'normal', ...extra };
}

function store() {
  return {
    queryKey: ['store', 'guest'],
    active: true,
    isCurrent: () => true,
    status: { features: { publicBrowse: true, productListRead: true } },
    user: undefined as { uid: string; username: string } | undefined,
    connect: jest.fn(),
    back: jest.fn(),
    open: jest.fn(),
    gateway: {
      categories: jest.fn<StoreGateway['categories']>().mockResolvedValue([{ id: '3', name: '工具' }]),
      products: jest.fn<StoreGateway['products']>().mockResolvedValue({ items: [product('1', '计时器')] }),
      merchant: jest.fn<StoreGateway['merchant']>()
    }
  };
}
let mockStore = store();

beforeEach(() => {
  mockStore = store();
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 840, scale: 1, fontScale: 1 });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function provider(screen: ReactElement) {
  return <QueryClientProvider client={appQueryClient}>{screen}</QueryClientProvider>;
}

function CatalogScreen({ query, categoryName }: { query?: string; categoryName?: string }) {
  const [search, setSearch] = useState(query ?? null);
  return <Catalog categoryName={categoryName} search={search} onSearchChange={setSearch} />;
}

describe('store catalog', () => {
  it('分类、排序、价格、筛选和视图切换常驻，已选条件随商品滚动', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('计时器');
    const products = () => within(view.getByTestId('store-products'));
    for (const label of ['商品分类，全部分类', '商品排序，综合', '价格从低到高', '筛选商品', '切换为单列']) {
      expect(view.getByLabelText(label)).toBeEnabled();
      expect(products().queryByLabelText(label)).toBeNull();
    }
    expect(view.queryByText('销量')).toBeNull();
    await pressLabels(view, '商品排序，综合');
    expect(view.getByRole('menuitem', { name: '综合' })).toBeSelected();
    await pressLabels(view, '销量', '筛选商品');
    await fireEvent(view.getByLabelText('仅看有货'), 'valueChange', true);
    await pressLabels(view, '应用筛选');
    expect(products().getByLabelText('移除仅看有货')).toBeTruthy();
    expect(products().queryByText('LD 士多')).toBeNull();
    await fireEvent.press(view.getByText('LD 士多'));
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ offset: 0 }));
    expect(view.getByLabelText('商品排序，销量')).toBeTruthy();
    expect(mockStore.gateway.products.mock.calls.at(-1)?.[0]).toMatchObject({ sort: 'sales', inStock: true });
  });

  it('更换分类后保留排序，关闭菜单不会更改结果，重新切换排序从第一页开始', async () => {
    const { products } = mockStore.gateway;
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('计时器');
    await pressLabels(view, '商品排序，综合', '最新', '商品分类，全部分类', '工具');
    await view.findByText('计时器');
    expect(products).toHaveBeenLastCalledWith(
      expect.objectContaining({ categoryId: '3', sort: 'newest' }),
      1,
      expect.anything()
    );
    await pressLabels(view, '商品分类，工具');
    expect(view.getByRole('menuitem', { name: '工具' })).toBeSelected();
    await pressLabels(view, '关闭分类菜单', '商品排序，最新', '关闭排序菜单');
    expect(products).toHaveBeenCalledTimes(3);
    await pressLabels(view, '商品排序，最新', '综合');
    expect(products).toHaveBeenLastCalledWith(
      expect.objectContaining({ categoryId: '3', sort: 'default' }),
      1,
      expect.anything()
    );
  });

  it('浏览时收起搜索框，关闭搜索恢复原分类，顶栏保留订单和个人入口', async () => {
    const view = await render(provider(<CatalogScreen categoryName="工具" />));
    await view.findByText('计时器');
    expect(view.queryByLabelText('搜索商品')).toBeNull();
    await pressLabels(view, '展开商品搜索');
    await fireEvent.changeText(view.getByLabelText('搜索商品'), '时钟');
    await pressLabels(view, '提交商品搜索');
    expect(view.getByText('连接士多后即可搜索商品')).toBeTruthy();
    await pressLabels(view, '关闭商品搜索');
    expect(view.queryByLabelText('搜索商品')).toBeNull();
    expect(view.getByLabelText('商品分类，工具')).toBeTruthy();
    await view.findByText('计时器');
    await pressLabels(view, '我的订单', '我的士多', '返回');
    expect(mockStore.open.mock.calls).toEqual([[{ kind: 'orders' }], [{ kind: 'personal' }]]);
    expect(mockStore.back).toHaveBeenCalledTimes(1);
  });

  it('closes the filter sheet when the catalog becomes inactive', async () => {
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('计时器');
    await pressLabels(view, '筛选商品');
    expect(view.getByLabelText('应用筛选')).toBeTruthy();
    mockStore.active = false;
    await view.rerender(provider(<CatalogScreen />));
    expect(view.queryByLabelText('应用筛选')).toBeNull();
  });
  it('relaxes the active filters before clearing a search, keeping the chosen category', async () => {
    mockStore.user = { uid: '9', username: 'reader' };
    const { products } = mockStore.gateway;
    products.mockImplementation(async (filters) => ({ items: filters?.search ? [] : [product('3', '时钟')] }));
    const view = await render(provider(<CatalogScreen categoryName="工具" query="计时器" />));
    await view.findByText('没有符合条件的商品');
    await pressLabels(view, '筛选商品');
    await fireEvent(view.getByLabelText('仅看有货'), 'valueChange', true);
    await pressLabels(view, '应用筛选');
    await view.findByLabelText('清除筛选');
    await pressLabels(view, '清除筛选');
    expect(view.queryByLabelText('移除仅看有货')).toBeNull();
    expect(view.getByDisplayValue('计时器')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('搜索商品'), '计时器配件');
    await pressLabels(view, '清空搜索');
    await view.findByText('时钟');
    expect(view.getByLabelText('搜索商品').props.value).toBe('');
    expect(products.mock.calls.at(-1)?.[0]).toMatchObject({ categoryId: '3', search: undefined });
    expect(products.mock.calls.at(-1)?.[0]?.inStock).toBeUndefined();
  });

  it('keeps the current products and their images untouched while editing a search', async () => {
    mockStore.user = { uid: '9', username: 'reader' };
    mockStore.gateway.products.mockResolvedValue({
      items: [product('1', '计时器', { imageUrl: 'https://example.com/timer.png' })]
    });
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('计时器');
    await view.findByLabelText('商品分类，全部分类');
    expect(mockPhoto).toHaveBeenCalledWith('https://example.com/timer.png');
    await pressLabels(view, '展开商品搜索');
    mockPhoto.mockClear();
    const search = view.getByLabelText('搜索商品');
    for (const term of ['时', '时钟', '时钟 ', '']) await fireEvent.changeText(search, term);
    expect(view.getByText('计时器')).toBeTruthy();
    expect(mockStore.gateway.products).toHaveBeenCalledTimes(1);
    expect(mockPhoto).not.toHaveBeenCalled();
  });

  it('reloads categories when retrying the initial product request', async () => {
    mockStore.gateway.categories.mockRejectedValueOnce(new StoreError('暂时离线'));
    mockStore.gateway.products.mockRejectedValueOnce(new StoreError('商品加载失败'));
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('商品加载失败');
    await pressLabels(view, '重试');
    await view.findByText('计时器');
    await pressLabels(view, '商品分类，全部分类');
    await view.findByText('工具');
  });

  it('retries failed covers and categories when retrying a failed pull to refresh', async () => {
    const { products, categories } = mockStore.gateway;
    const page = { items: [product('1', '计时器', { imageUrl: 'https://example.com/timer.png' })] };
    products.mockResolvedValueOnce(page).mockRejectedValueOnce(new StoreError('刷新失败')).mockResolvedValueOnce(page);
    categories
      .mockResolvedValueOnce([{ id: '3', name: '工具' }])
      .mockRejectedValueOnce(new StoreError('暂时离线'))
      .mockResolvedValueOnce([{ id: '4', name: '新分类' }]);
    const view = await render(provider(<CatalogScreen />));
    await fireEvent(await view.findByTestId('store-photo'), 'error');
    expect(view.queryByTestId('store-photo')).toBeNull();
    await fireEvent(view.getByTestId('store-products'), 'refresh');
    await view.findByText('刷新失败');
    await fireEvent(view.getByTestId('store-photo'), 'error');
    expect(view.queryByTestId('store-photo')).toBeNull();
    await pressLabels(view, '重试');
    await view.findByTestId('store-photo');
    await pressLabels(view, '商品分类，全部分类');
    await view.findByText('新分类');
    expect(products.mock.calls.map(([, page]) => page)).toEqual([1, 1, 1]);
  });

  it('keeps later pages on refresh failure, then replaces them on a successful first page', async () => {
    const { products } = mockStore.gateway;
    products
      .mockResolvedValueOnce({ items: [product('1', '第一页')], nextPage: 'later' })
      .mockResolvedValueOnce({ items: [product('2', '第二页')] })
      .mockRejectedValueOnce(new StoreError('刷新失败'))
      .mockResolvedValueOnce({ items: [product('3', '最新商品')], nextPage: 'new' });
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('第一页');
    await pressLabels(view, '加载更多商品');
    await view.findByText('第二页');
    await fireEvent(view.getByTestId('store-products'), 'refresh');
    await view.findByText('刷新失败');
    expect(view.getByText('第二页')).toBeTruthy();
    await pressLabels(view, '重试');
    await view.findByText('最新商品');
    expect(view.queryByText('第二页')).toBeNull();
    expect(products.mock.calls.map((call) => call[1])).toEqual([1, 'later', 1, 1]);
  });

  it('keeps a guest search local until connected, then retains the query and list mode on return', async () => {
    const { products } = mockStore.gateway;
    products.mockResolvedValueOnce({ items: [product('1', '计时器')] }).mockResolvedValue({
      items: [
        product('2', '专注时钟', {
          sellerName: '时钟商店',
          finalPrice: 3.5,
          price: 5,
          soldCount: 0,
          availableStock: -1
        })
      ]
    });
    const screen = () => provider(<CatalogScreen />);
    const view = await render(screen());
    await view.findByText('计时器');
    await pressLabels(view, '切换为单列', '切换为双列');
    await pressLabels(view, '展开商品搜索');
    await fireEvent.changeText(view.getByLabelText('搜索商品'), ' 专注 ');
    await pressLabels(view, '提交商品搜索', '连接士多');
    expect(mockStore.connect).toHaveBeenCalledTimes(1);
    expect(products).toHaveBeenCalledTimes(1);
    expect(view.queryByText('计时器')).toBeNull();

    mockStore.queryKey = ['store', 'reader'];
    mockStore.user = { uid: '9', username: 'reader' };
    await view.rerender(screen());
    await view.findByText('专注时钟');
    expect(products).toHaveBeenLastCalledWith(expect.objectContaining({ search: '专注' }), 1, expect.anything());
    expect(view.getByText('时钟商店')).toBeTruthy();
    expect(view.getByText('库存不限')).toBeTruthy();
    expect(view.getByText('已售 0')).toBeTruthy();
    expect(view.getByText('3.50 LDC')).toBeTruthy();
    expect(view.getByLabelText('切换为双列')).toBeTruthy();
    await fireEvent.press(view.getByText('专注时钟'));
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'product', productId: '2' });
    mockStore.active = false;
    await view.rerender(screen());
    mockStore.active = true;
    await view.rerender(screen());
    expect(view.getByDisplayValue('专注')).toBeTruthy();
    expect(view.getByText('专注时钟')).toBeTruthy();
    expect(products).toHaveBeenCalledTimes(2);
    await pressLabels(view, '清空商品搜索');
    expect(view.getByLabelText('切换为单列')).toBeTruthy();
    expect(products.mock.calls.at(-1)?.[0]?.search).toBeUndefined();
  });

  it('announces current price order and clears it when switching to another sort', async () => {
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('计时器');
    await pressLabels(view, '价格从低到高', '价格升序，切换为降序');
    expect(view.getByLabelText('价格降序，切换为升序')).toBeTruthy();
    await pressLabels(view, '商品排序');
    expect(view.getAllByRole('menuitem').filter((item) => item.props.accessibilityState?.selected)).toHaveLength(0);
    await pressLabels(view, '最新');
    expect(view.getByLabelText('商品排序，最新')).toBeTruthy();
    expect(view.getByLabelText('价格从低到高')).toBeTruthy();
    expect(view.queryByLabelText('价格降序，切换为升序')).toBeNull();
  });

  it('resolves a category deep link before fetching and stages stock and price together', async () => {
    const { products } = mockStore.gateway;
    const view = await render(provider(<CatalogScreen categoryName="工具" />));
    await view.findByText('计时器');
    expect(products).toHaveBeenCalledTimes(1);
    expect(products.mock.calls[0][0]).toMatchObject({ categoryId: '3' });
    await pressLabels(view, '价格从低到高', '价格升序，切换为降序', '筛选商品');
    await fireEvent.changeText(view.getByLabelText('最低价'), '30');
    await fireEvent.changeText(view.getByLabelText('最高价'), '10');
    expect(view.getByText('最低价不能高于最高价')).toBeTruthy();
    expect(view.getByLabelText('应用筛选')).toBeDisabled();
    await fireEvent.changeText(view.getByLabelText('最低价'), '0.123');
    expect(view.getByLabelText('应用筛选')).toBeDisabled();
    await fireEvent.changeText(view.getByLabelText('最低价'), '0');
    await fireEvent(view.getByLabelText('仅看有货'), 'valueChange', true);
    expect(products).toHaveBeenCalledTimes(3);
    await pressLabels(view, '应用筛选');
    await waitFor(() =>
      expect(products.mock.calls.at(-1)?.[0]).toMatchObject({
        categoryId: '3',
        sort: 'price_desc',
        priceMin: 0,
        priceMax: 10,
        inStock: true
      })
    );
    await pressLabels(view, '移除仅看有货');
    expect(products.mock.calls.at(-1)?.[0]).toMatchObject({ priceMin: 0, priceMax: 10 });
    expect(products.mock.calls.at(-1)?.[0]?.inStock).toBeUndefined();
  });

  it('does not silently broaden a missing category or query products while unavailable', async () => {
    mockStore.status.features.productListRead = false;
    const screen = () => provider(<CatalogScreen categoryName="已移除" />);
    const view = await render(screen());
    expect(mockStore.gateway.categories).not.toHaveBeenCalled();
    mockStore.status.features.productListRead = true;
    await view.rerender(screen());
    await view.findByText('这个分类不存在或暂不可见');
    expect(mockStore.gateway.products).not.toHaveBeenCalled();
    await pressLabels(view, '查看全部商品');
    await view.findByText('计时器');
  });

  it('distinguishes a third-party shop from native zero-stock listings', async () => {
    mockStore.gateway.products.mockResolvedValue({
      items: [product('1', '独立店铺', { productType: 'store', availableStock: 0, autoDelivery: true })]
    });
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('外部店铺');
    expect(view.queryByText('已售罄')).toBeNull();
    await pressLabels(view, '切换为单列');
    expect(view.getByText('外部店铺')).toBeTruthy();
    await fireEvent.press(view.getByText('独立店铺'));
    expect(mockStore.open).toHaveBeenCalledWith({ kind: 'product', productId: '1' });
  });

  it('drops an expired ranking, deduplicates the next page, and retries the failed page in place', async () => {
    const { products } = mockStore.gateway;
    const current = product('2', '新排序', { imageUrl: 'https://example.com/timer.png' });
    products
      .mockResolvedValueOnce({ items: [product('1', '旧排序')], nextPage: 'old' })
      .mockResolvedValueOnce({ items: [current, product('4', '相邻商品')], nextPage: 'new', restarted: true })
      .mockRejectedValueOnce(new StoreError('翻页失败'))
      .mockResolvedValueOnce({ items: [current, product('3', '最后一件', { availableStock: 0 })] });
    const view = await render(provider(<CatalogScreen />));
    await view.findByText('旧排序');
    await pressLabels(view, '加载更多商品');
    await view.findByText('新排序');
    expect(view.queryByText('旧排序')).toBeNull();
    await view.findByLabelText('加载更多商品');
    await pressLabels(view, '加载更多商品');
    await view.findByText('翻页失败');
    expect(view.getByText('新排序')).toBeTruthy();
    await fireEvent(view.getByTestId('store-photo'), 'error');
    await pressLabels(view, '重试');
    await view.findByText('最后一件');
    expect(view.queryByTestId('store-photo')).toBeNull();
    expect(mockStore.gateway.categories).toHaveBeenCalledTimes(1);
    expect(view.getByText('已售罄')).toBeTruthy();
    expect(view.getAllByText('新排序')).toHaveLength(1);
    expect(view.queryByLabelText('加载更多商品')).toBeNull();
    expect(products.mock.calls.map((call) => call[1])).toEqual([1, 'old', 'new', 'new']);
  });

  it('uses a full row for a single product shop without overriding a manual grid choice', async () => {
    const merchant = { username: 'reader', site: 'linux.do', userId: '42' };
    mockStore.gateway.merchant.mockResolvedValue({
      merchant,
      stats: { onlineCount: 1 },
      items: [product('1', '计时器', { sellerName: '时钟商店' })]
    });
    const view = await render(provider(<MerchantScreen merchant={merchant} />));
    await view.findByText('计时器');
    expect(view.getByText('时钟商店')).toBeTruthy();
    await pressLabels(view, '切换为双列');
    expect(view.getByLabelText('切换为单列')).toBeTruthy();
    expect(mockStore.gateway.merchant).toHaveBeenCalledTimes(1);
  });

  it.each([
    { width: 340, fontScale: 1 },
    { width: 420, fontScale: 1.6 }
  ])('keeps large type and narrow merchant pages in one column ($width, $fontScale)', async ({ width, fontScale }) => {
    jest.mocked(Dimensions.get).mockReturnValue({ width, height: 800, scale: 1, fontScale });
    const merchant = { username: 'reader', site: 'linux.do', userId: '42' };
    mockStore.gateway.merchant.mockResolvedValue({
      merchant: { ...merchant, name: '小店', trustLevel: 2 },
      stats: { onlineCount: 1, totalSoldCount: 0 },
      items: [product('1', '计时器', { sellerName: '时钟商店' })]
    });
    const view = await render(provider(<MerchantScreen merchant={merchant} />));
    await view.findByText('小店');
    expect(mockStore.gateway.merchant).toHaveBeenCalledWith(merchant, 1, expect.anything());
    expect(view.getByText('累计售出 0')).toBeTruthy();
    expect(view.getByText('时钟商店')).toBeTruthy();
    expect(view.queryByLabelText('切换为双列')).toBeNull();
  });
});
