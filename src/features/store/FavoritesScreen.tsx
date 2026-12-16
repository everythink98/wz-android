import { Heart } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import type { StoreProduct } from '@/domain/store/catalog';
import { IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CatalogSearch } from './CatalogToolbar';
import { usePersonalCollection } from './CollectionsList';
import { ProductList } from './ProductList';
import { useStore } from './StoreContext';
import { StoreEmpty } from './StoreEmpty';
import { createCatalogStyles } from './catalogStyles';
import { usePersonalWrite } from './personalWrite';
import { productKey } from './storeList';

export function FavoritesScreen() {
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const { gateway } = useStore();
  const { run, pending } = usePersonalWrite();
  const [search, setSearch] = useState('');
  const list = usePersonalCollection(
    'favorites',
    search,
    (page, signal) => gateway.favorites(page, search, signal),
    productKey
  );
  const { applyReceipt } = list;
  const refreshFailed = list.query.isRefetchError;
  const renderAction = useCallback(
    ({ id, name }: StoreProduct) => (
      <IconButton
        iconOnly
        active
        icon={Heart}
        label={'取消收藏 ' + name}
        loading={pending === id}
        disabled={Boolean(pending) || refreshFailed}
        onPress={() =>
          run({
            id,
            confirm: { title: '取消收藏？', message: name, label: '取消收藏' },
            send: async (signal) => {
              await gateway.setFavorite(id, false, signal);
              return '已取消收藏';
            },
            onResult(outcome) {
              if (outcome === 'confirmed') applyReceipt((rows) => rows.filter((product) => product.id !== id));
            },
            invalidate: [['favorites'], ['product', id]],
            unknown: '未能确认是否已取消收藏，请刷新列表核对'
          })
        }
      />
    ),
    [applyReceipt, gateway, pending, refreshFailed, run]
  );
  return (
    <View style={styles.screen}>
      <View style={styles.search}>
        <CatalogSearch
          target="收藏"
          search={search}
          onSubmit={(term) => {
            if (term !== search) setSearch(term);
            else list.onRefresh();
          }}
        />
      </View>
      <ProductList
        key={search}
        list={list}
        empty={
          <StoreEmpty
            icon={Heart}
            text={search ? '没有匹配的收藏' : '还没有收藏商品'}
            action={search ? { label: '清空搜索', onPress: () => setSearch('') } : undefined}
          />
        }
        renderAction={renderAction}
      />
    </View>
  );
}
