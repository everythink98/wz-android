import { linuxDoCreditPresentation } from './linuxDoCreditPresentation';
import { FlatList, Text, View } from 'react-native';
import {
  formatLinuxDoCreditAmount,
  linuxDoCreditStatusLabel,
  type LinuxDoCreditAccount,
  type LinuxDoCreditEntry
} from '@/domain/forum/linuxDoCredit';
import { formatDateTime } from '@/domain/forum/presentation';
import { errorMessage } from '@/platform/network/errors';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createLinuxDoCreditScreenStyles } from './creditStyles';

const typeLabels = new Map([
  ['receive', '商户收入'],
  ['payment', '消费'],
  ['transfer', '转移'],
  ['community', '社区划转'],
  ['online', '在线流转'],
  ['distribute', '商户分发'],
  ['test', '测试交易'],
  ['red_envelope_send', '发送红包'],
  ['red_envelope_receive', '领取红包'],
  ['red_envelope_refund', '红包退款']
]);

export function LinuxDoCreditScreen({
  account,
  entries,
  busy,
  refreshing,
  loaded,
  hasMore,
  nextPageFailed,
  error,
  forumVerificationRequired = false,
  onLoadMore,
  onRefresh,
  onConnect
}: {
  account?: LinuxDoCreditAccount;
  entries: LinuxDoCreditEntry[];
  busy: boolean;
  refreshing: boolean;
  loaded: boolean;
  hasMore: boolean;
  nextPageFailed: boolean;
  error: unknown;
  forumVerificationRequired?: boolean;
  onLoadMore: () => void;
  onRefresh: () => void;
  onConnect: () => void;
}) {
  const { styles } = useReaderThemeStyles(createLinuxDoCreditScreenStyles);
  const { needsConnection, visibleAccount, webAction, connectLabel } = linuxDoCreditPresentation(
    account,
    error,
    forumVerificationRequired
  );
  const visibleEntries = needsConnection ? [] : entries;

  return (
    <FlatList
      overScrollMode="never"
      testID="linuxdo-credit-list"
      style={styles.list}
      contentContainerStyle={styles.content}
      data={visibleEntries}
      keyExtractor={(entry) => entry.id}
      refreshing={refreshing}
      onRefresh={onRefresh}
      ListHeaderComponent={
        <View style={styles.header}>
          <Text style={styles.meta}>可用余额 · LDC</Text>
          <Text style={styles.balance}>
            {visibleAccount ? formatLinuxDoCreditAmount(visibleAccount.availableBalance) : '—'}
          </Text>
          <Text style={styles.meta}>
            {visibleAccount
              ? `待到账 ${formatLinuxDoCreditAmount(visibleAccount.pendingBalance)} LDC`
              : busy
                ? '读取余额中'
                : '待到账 —'}
          </Text>
          {error ? (
            <Text accessibilityLiveRegion="polite" style={styles.error}>
              {errorMessage(error)}
            </Text>
          ) : null}
          {error && visibleAccount ? <Text style={styles.meta}>保留上次读取结果</Text> : null}
          {webAction || (error && !nextPageFailed) || (!busy && !loaded && !visibleAccount) ? (
            <View style={styles.actions}>
              <AppButton
                label={webAction || !error ? connectLabel : '重试读取'}
                variant="primary"
                disabled={busy || refreshing}
                onPress={webAction || !error ? onConnect : onRefresh}
              />
            </View>
          ) : null}
          <View style={[styles.row, styles.recordsTitle]}>
            <Text accessibilityRole="header" style={styles.title}>
              收支记录
            </Text>
            <Text style={styles.meta}>单位：LDC</Text>
          </View>
        </View>
      }
      ListEmptyComponent={
        busy ? (
          <LoadingState text="读取 LDC 记录中" />
        ) : !error && loaded ? (
          <EmptyText text="暂无收支记录" />
        ) : undefined
      }
      renderItem={({ item }) => {
        const direction = item.direction === 'income' ? '收入' : item.direction === 'expense' ? '支出' : '金额';
        const sign = item.direction === 'income' ? '+' : item.direction === 'expense' ? '-' : '';
        const amount = formatLinuxDoCreditAmount(
          item.direction === 'neutral' ? item.amount : item.amount.replace(/^-/, '')
        );
        return (
          <View style={styles.entry}>
            <View style={styles.row}>
              <Text style={styles.text}>{item.title}</Text>
              <Text
                accessibilityLabel={`${direction} ${sign}${amount} LDC`}
                style={[styles.amount, item.direction === 'income' && styles.income]}
              >
                {sign}
                {amount}
              </Text>
            </View>
            <View style={styles.row}>
              <Text style={[styles.meta, styles.description]}>
                {typeLabels.get(item.type) || '其他交易'}
                {item.counterparty ? ` · 对方 ${item.counterparty}` : ''}
              </Text>
              <Text style={[styles.meta, styles.status]}>
                {linuxDoCreditStatusLabel(item.status)}
                {item.settlementPending ? ' · 待到账' : ''}
              </Text>
            </View>
            <Text style={styles.meta}>{formatDateTime(item.createdAt)}</Text>
          </View>
        );
      }}
      ListFooterComponent={
        !needsConnection && (!error || nextPageFailed) && (hasMore || (loaded && visibleEntries.length > 0)) ? (
          <View style={styles.footer}>
            {hasMore ? (
              <AppButton
                compact
                loading={busy || refreshing}
                label={busy || refreshing ? '读取中' : nextPageFailed ? '重试加载更多' : '加载更多记录'}
                variant="ghost"
                disabled={busy || refreshing || webAction}
                onPress={onLoadMore}
              />
            ) : (
              <Text style={styles.meta}>没有更多了</Text>
            )}
          </View>
        ) : undefined
      }
    />
  );
}
