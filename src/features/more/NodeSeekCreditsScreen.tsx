import { useMemo } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import type { NodeSeekCreditEntry } from '@/domain/forum/accountData';
import { formatDateTime } from '@/domain/forum/presentation';
import { errorMessage } from '@/platform/network/errors';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createUiTypography, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import type { CreditDay } from './nodeSeekCredits';
import type { useNodeSeekCredits } from './useNodeSeekCredits';

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    list: { flex: 1, backgroundColor: theme.surface },
    content: { paddingHorizontal: 20, paddingBottom: 16 },
    header: {
      gap: 12,
      paddingVertical: 20,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    title: { ...ui.text(theme.ink, 14), fontWeight: '600' },
    summarySlot: { minHeight: ui.size(40), justifyContent: 'center' },
    total: {
      ...ui.text(theme.ink, 32, 40),
      fontWeight: '700',
      fontVariant: ['tabular-nums']
    },
    value: {
      ...ui.text(theme.ink, 16),
      fontWeight: '600',
      fontVariant: ['tabular-nums']
    },
    text: { ...ui.text(theme.ink, 14, 21), flexShrink: 1 },
    meta: { ...ui.text(theme.muted, 12, 18), fontVariant: ['tabular-nums'] },
    error: ui.text(theme.danger, 13, 19),
    day: { gap: 4, paddingTop: 24, paddingBottom: 8 },
    entry: { gap: 6, paddingVertical: 14, borderBottomColor: theme.line, borderBottomWidth: StyleSheet.hairlineWidth },
    row: { flexDirection: 'row', alignItems: 'center', gap: 12, flexWrap: 'wrap', justifyContent: 'space-between' },
    breakdown: { flexDirection: 'row', gap: 24, flexWrap: 'wrap' },
    income: { color: theme.primary },
    expense: { color: theme.danger },
    footer: { alignItems: 'center', paddingVertical: 20 }
  });
}

type CreditRow =
  { kind: 'day'; key: string; day: CreditDay } | { kind: 'entry'; key: string; entry: NodeSeekCreditEntry };

function signedChange(value: number) {
  return value > 0 ? `+${value}` : String(value);
}

function totals(day: CreditDay) {
  return `收入 ${day.income} · 支出 ${day.expense} · 净变化 ${signedChange(day.net)}`;
}

export function NodeSeekCreditsScreen({
  currency,
  summary,
  error,
  busy,
  refreshing,
  loaded,
  hasMore,
  loadMore,
  refresh
}: ReturnType<typeof useNodeSeekCredits>) {
  const { styles } = useReaderThemeStyles(createStyles);
  const currencyLabel = currency === 'coin' ? '鸡腿' : '星辰';
  const { days, today } = summary;
  const rows = useMemo(() => {
    const rows: CreditRow[] = [];
    for (const day of days) {
      rows.push({ kind: 'day', key: `day:${day.day}`, day });
      day.entries.forEach((entry, index) => rows.push({ kind: 'entry', key: `${day.day}:${index}`, entry }));
    }
    return rows;
  }, [days]);
  return (
    <FlatList
      overScrollMode="never"
      testID="nodeseek-credits-list"
      style={styles.list}
      contentContainerStyle={styles.content}
      data={rows}
      keyExtractor={(row) => row.key}
      refreshing={refreshing}
      onRefresh={() => void refresh()}
      ListHeaderComponent={
        <View style={styles.header}>
          <View style={styles.row}>
            <Text style={styles.title}>今日净变化</Text>
            {currency === 'coin' ? (
              <Text style={styles.meta}>
                {today.complete
                  ? `签到 ${signedChange(today.attendanceIncome)}`
                  : busy
                    ? '签到收益统计中'
                    : '签到收益待补齐'}
              </Text>
            ) : null}
          </View>
          <View style={styles.summarySlot}>
            <Text testID="credits-today-summary" style={today.complete ? styles.total : styles.text}>
              {today.complete ? signedChange(today.net) : busy ? '统计中' : '待补齐'}
            </Text>
          </View>
          <View style={styles.breakdown}>
            <Text style={styles.meta}>收入 {today.complete ? today.income : '—'}</Text>
            <Text style={styles.meta}>支出 {today.complete ? today.expense : '—'}</Text>
          </View>
          {!summary.consistent ? <Text style={styles.meta}>流水有更新，请刷新后统计</Text> : null}
          {summary.consistent && !summary.ordered && hasMore ? <Text style={styles.meta}>记录待补齐</Text> : null}
          {error ? (
            <View style={styles.row}>
              <Text style={styles.error}>{errorMessage(error)}</Text>
              {!loaded && !busy ? (
                <AppButton compact variant="ghost" label="重试读取" onPress={() => void refresh()} />
              ) : null}
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        busy ? (
          <LoadingState text="加载中" />
        ) : (
          <EmptyText text={loaded ? `暂无${currencyLabel}流水` : '流水未读取，请刷新重试'} />
        )
      }
      renderItem={({ item }) => {
        if (item.kind === 'day')
          return (
            <View style={styles.day}>
              <View style={styles.row}>
                <Text style={styles.title}>{item.day.day}</Text>
                {currency === 'coin' && item.day.complete && item.day.attendanceIncome > 0 ? (
                  <Text style={styles.meta}>签到 +{item.day.attendanceIncome}</Text>
                ) : null}
              </View>
              <Text style={styles.meta}>{item.day.complete ? totals(item.day) : '当日记录待补齐'}</Text>
            </View>
          );
        const { entry } = item;
        const date = formatDateTime(entry.createdAt);
        return (
          <View style={styles.entry}>
            <View style={styles.row}>
              <Text style={styles.text}>{entry.reason}</Text>
              <Text style={[styles.value, entry.change >= 0 ? styles.income : styles.expense]}>
                {signedChange(entry.change)}
              </Text>
            </View>
            <View style={styles.row}>
              <Text accessibilityLabel={date} style={styles.meta}>
                {date.slice(11)}
              </Text>
              <Text style={styles.meta}>余额 {entry.balance}</Text>
            </View>
          </View>
        );
      }}
      ListFooterComponent={
        <View style={styles.footer}>
          {hasMore ? (
            <AppButton
              compact
              variant="ghost"
              label={busy || refreshing ? '读取中' : error ? '重试加载更多' : '加载更多流水'}
              loading={busy || refreshing}
              disabled={busy || refreshing}
              onPress={loadMore}
            />
          ) : loaded ? (
            <Text style={styles.meta}>没有更多了</Text>
          ) : null}
        </View>
      }
    />
  );
}
