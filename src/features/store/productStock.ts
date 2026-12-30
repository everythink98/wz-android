import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { mapChanged } from '@/domain/forum/mapChanged';
import { storeProductPrice, type StoreProduct, type StoreProductsPage } from '@/domain/store/catalog';
import { mapQueryPages, projectQueryData } from '@/platform/query/queryEntry';

export const productListMeta = { storeProducts: true };

// 价格和折扣必须取自同一次读取，不能用列表的旧折后价覆盖新标价。
export function confirmProductSummary(client: QueryClient, scope: QueryKey, product: StoreProduct) {
  const latestPrice = storeProductPrice(product);
  function update(row: StoreProduct) {
    if (row.id !== product.id) return row;
    const { price, finalPrice, discount } = latestPrice === undefined ? row : product;
    const availableStock =
      product.productType === 'store' ? row.availableStock : (product.availableStock ?? row.availableStock);
    if (
      row.price === price &&
      row.finalPrice === finalPrice &&
      row.discount === discount &&
      row.availableStock === availableStock
    )
      return row;
    return { ...row, price, finalPrice, discount, availableStock };
  }
  const apply = mapQueryPages<StoreProductsPage>((page) => {
    const items = mapChanged(page.items, update);
    return items === page.items ? page : { ...page, items };
  });
  const listings = client.getQueryCache().findAll({
    queryKey: scope,
    predicate: ({ meta }) => meta?.storeProducts === true
  });
  const byPrice = listings.filter((query) => query.meta?.byPrice);
  const changedPrice =
    byPrice.length > 0 &&
    latestPrice !== undefined &&
    listings.some(({ queryKey }) => {
      const data = client.getQueryData<InfiniteData<StoreProductsPage>>(queryKey);
      return data?.pages.some((page) =>
        page.items.some((row) => row.id === product.id && storeProductPrice(row) !== latestPrice)
      );
    });
  for (const { queryKey } of listings) projectQueryData(client, queryKey, apply, product.id);
  // 变价后商品也可能新进入某个价格区间。由目录恢复可见时重新读取排名和分页。
  if (changedPrice) {
    for (const query of byPrice) query.invalidate();
  }
}
