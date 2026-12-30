import { useCallback } from 'react';
import { Text, View } from 'react-native';
import { Bell } from 'lucide-react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import type { StoreMessage } from '@/domain/store/catalog';
import { isStoreOrderNo } from '@/domain/store/commerce';
import { parseStoreLink, STORE_ORIGIN, type StoreDestination } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CollectionsList, usePersonalCollection } from './CollectionsList';
import { useStore } from './StoreContext';
import { StoreEmpty } from './StoreEmpty';
import { createPersonalStyles } from './personalStyles';
import { usePersonalWrite } from './personalWrite';

function messageKey(item: StoreMessage) {
  return item.id;
}

function mergeMessage(previous: StoreMessage | undefined, next: StoreMessage) {
  // A duplicate on a later page can predate a confirmed read on this list.
  return previous?.isRead === true && next.isRead !== true ? { ...next, isRead: true } : next;
}

function messageDestination({ link, messageType }: StoreMessage): StoreDestination | undefined {
  if (!link) return;
  const url = link.startsWith('/') ? STORE_ORIGIN + link : link;
  const orderPrefix = STORE_ORIGIN + '/order/';
  if (url.startsWith(orderPrefix) && !messageType?.startsWith('seller_')) {
    const orderNo = url.slice(orderPrefix.length).replace(/\?role=buyer$/, '');
    if (isStoreOrderNo(orderNo)) return { kind: 'order', orderNo };
  }
  return parseStoreLink(url);
}

export function StoreMessagesScreen() {
  const { gateway, open } = useStore();
  const { styles } = useReaderThemeStyles(createPersonalStyles);
  const { run, pending } = usePersonalWrite();
  const collection = usePersonalCollection(
    'messages',
    'system',
    (page, signal) => gateway.messages(page, signal),
    messageKey,
    mergeMessage
  );
  const { applyReceipt } = collection;
  const refreshFailed = collection.query.isRefetchError;
  const renderItem = useCallback(
    ({ item }: { item: StoreMessage }) => {
      const destination = messageDestination(item);
      const unread = item.isRead === false;
      const category = item.messageType === 'product_restock' ? '补货通知' : '系统通知';
      return (
        <View style={styles.item}>
          <View style={styles.meta}>
            <Text style={unread ? styles.emphasis : styles.caption}>
              {category}
              {unread ? ' · 未读' : ''}
            </Text>
            {item.createdAt ? <Text style={styles.caption}>{formatDateTime(item.createdAt)}</Text> : null}
          </View>
          {item.title ? <Text style={styles.title}>{item.title}</Text> : null}
          {item.content ? <Text style={styles.body}>{item.content}</Text> : null}
          {unread || destination ? (
            <View style={styles.actions}>
              {unread ? (
                <AppButton
                  label="标记已读"
                  accessibilityHint={item.title}
                  style={styles.action}
                  variant="ghost"
                  disabled={Boolean(pending) || refreshFailed}
                  loading={pending === item.id}
                  onPress={() =>
                    run({
                      id: item.id,
                      send: async (signal) => {
                        await gateway.markMessageRead(item.id, signal);
                        return '已标记为已读';
                      },
                      onResult(outcome) {
                        if (outcome === 'confirmed') {
                          applyReceipt((rows) =>
                            rows.map((row) => (row.id === item.id ? { ...row, isRead: true } : row))
                          );
                        }
                      },
                      invalidate: [['messages']],
                      refreshOnSuccess: false,
                      unknown: '未能确认已读状态，请刷新消息核对'
                    })
                  }
                />
              ) : null}
              {destination ? (
                <AppButton
                  accessibilityHint={item.title}
                  style={styles.action}
                  label={
                    destination.kind === 'product' ? '查看商品' : destination.kind === 'order' ? '查看订单' : '查看详情'
                  }
                  variant="primary"
                  onPress={() => open(destination)}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      );
    },
    [applyReceipt, gateway, open, pending, refreshFailed, run, styles]
  );
  return (
    <CollectionsList
      collection={collection}
      empty={<StoreEmpty icon={Bell} text="暂无系统消息" />}
      renderItem={renderItem}
    />
  );
}
