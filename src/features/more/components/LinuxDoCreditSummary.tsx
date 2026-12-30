import { linuxDoCreditPresentation } from '../linuxDoCreditPresentation';
import { Pressable, Text, View } from 'react-native';
import { ChevronRight } from 'lucide-react-native';
import { formatLinuxDoCreditAmount, type LinuxDoCreditAccount } from '@/domain/forum/linuxDoCredit';
import { errorMessage } from '@/platform/network/errors';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { SettingsAction } from './SettingsControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createLinuxDoCreditSummaryStyles } from '../accountStyles';

export function LinuxDoCreditSummary({
  account,
  busy,
  error,
  forumVerificationRequired = false,
  onOpen,
  onConnect,
  onRefresh
}: {
  account?: LinuxDoCreditAccount;
  busy: boolean;
  error: unknown;
  forumVerificationRequired?: boolean;
  onOpen: () => void;
  onConnect: () => void;
  onRefresh: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createLinuxDoCreditSummaryStyles);
  const { visibleAccount, webAction, connectLabel } = linuxDoCreditPresentation(
    account,
    error,
    forumVerificationRequired
  );

  return (
    <View style={styles.section}>
      <Pressable
        accessibilityRole={visibleAccount ? 'button' : undefined}
        accessibilityLabel={
          visibleAccount ? `LDC 可用余额 ${formatLinuxDoCreditAmount(visibleAccount.availableBalance)}` : undefined
        }
        accessibilityHint={visibleAccount ? '查看收支记录' : undefined}
        accessibilityState={{ busy }}
        disabled={!visibleAccount}
        style={styles.balance}
        onPress={() => {
          recordUserInteraction();
          onOpen();
        }}
      >
        <View style={styles.row}>
          <Text style={styles.title}>LDC 可用余额</Text>
          <Text style={styles.value}>
            {visibleAccount ? formatLinuxDoCreditAmount(visibleAccount.availableBalance) : '—'}
          </Text>
        </View>
        <View style={styles.row}>
          {visibleAccount ? (
            <Text style={styles.meta}>待到账 {formatLinuxDoCreditAmount(visibleAccount.pendingBalance)} LDC</Text>
          ) : busy ? (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              读取余额中
            </Text>
          ) : !error ? (
            <Text style={styles.meta}>连接后查看余额和收支记录</Text>
          ) : null}
          {visibleAccount ? (
            <View style={styles.link}>
              <Text style={styles.linkText}>收支明细</Text>
              <ChevronRight color={theme.primary} size={14} accessible={false} />
            </View>
          ) : null}
        </View>
      </Pressable>
      {error ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {errorMessage(error)}
        </Text>
      ) : null}
      {visibleAccount && error ? <Text style={styles.meta}>显示上次读取的余额</Text> : null}
      {!busy && (webAction || (!visibleAccount && !error)) ? (
        <View style={styles.actions}>
          <SettingsAction label={connectLabel} tone="primary" onPress={onConnect} />
        </View>
      ) : !busy && error ? (
        <View style={styles.actions}>
          <SettingsAction label="重试读取余额" onPress={onRefresh} />
        </View>
      ) : null}
    </View>
  );
}
