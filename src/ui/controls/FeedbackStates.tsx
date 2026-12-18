import { ActivityIndicator } from 'react-native-paper';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import {
  goBackFromFocusedRoute,
  openContentSourceSettings,
  type FocusedRouteNavigation
} from '@/ui/navigation/appRouteActions';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import type { AuthNotice } from '@/domain/session/siteSessionPrompts';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { AppButton } from './ButtonControls';
import { createFeedbackStatesStyles } from './styles';

export function AuthNoticeBox({ notice, children }: { notice: AuthNotice; children?: ReactNode }) {
  const { styles } = useReaderThemeStyles(createFeedbackStatesStyles);
  const toneStyle =
    notice.tone === 'danger'
      ? styles.authNoticeDanger
      : notice.tone === 'warning'
        ? styles.authNoticeWarning
        : styles.authNoticeNeutral;
  return (
    <View style={styles.authNoticeBox}>
      <Text style={[styles.authNoticeText, toneStyle]}>{notice.message}</Text>
      {children}
    </View>
  );
}

export function EmptyText({ text }: { text: string }) {
  const { styles } = useReaderThemeStyles(createFeedbackStatesStyles);
  return <Text style={styles.empty}>{text}</Text>;
}

export function RecoverableEmptyState({
  message,
  actionLabel,
  onAction
}: {
  message: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const { styles } = useReaderThemeStyles(createFeedbackStatesStyles);
  return (
    <View testID="recoverable-empty-state" style={styles.recoverableEmpty}>
      <Text style={[styles.text, styles.centeredText]}>{message}</Text>
      <AppButton label={actionLabel} variant="primary" onPress={onAction} />
    </View>
  );
}

export function LoadingState({
  text = '加载中',
  animating = true,
  compact = false
}: {
  text?: string;
  animating?: boolean;
  compact?: boolean;
}) {
  const { styles, theme } = useReaderThemeStyles(createFeedbackStatesStyles);
  return (
    <View
      accessible
      accessibilityLabel={text}
      accessibilityLiveRegion="polite"
      accessibilityState={{ busy: true }}
      role="status"
      style={[styles.loadingRow, compact && styles.loadingRowCompact]}
    >
      {animating ? (
        <View style={styles.indicatorSlot}>
          <ActivityIndicator accessible={false} color={theme.primary} size={18} />
        </View>
      ) : (
        <View testID="loading-indicator-space" style={styles.indicatorSpace} />
      )}
      <Text accessible={false} style={styles.loadingText}>
        {text}
      </Text>
    </View>
  );
}

export function NoContentSourcesState({
  onManage,
  actionLabel = '前往更多管理'
}: {
  onManage: () => void;
  actionLabel?: string;
}) {
  return <RecoverableEmptyState message="尚未启用内容源" actionLabel={actionLabel} onAction={onManage} />;
}

export function AccountUnavailableState({ navigation }: { navigation: FocusedRouteNavigation }) {
  return (
    <RecoverableEmptyState
      message="账号已变化或暂不可用，请返回账号中心"
      actionLabel="返回账号中心"
      onAction={() => goBackFromFocusedRoute(navigation)}
    />
  );
}

export function ContentSourceDisabledState({
  source,
  navigation
}: {
  source: Source;
  navigation: FocusedRouteNavigation;
}) {
  const { styles } = useReaderThemeStyles(createFeedbackStatesStyles);
  const title = `${sourceCatalog[source].label}已停用`;
  const text = '该内容源已停用，启用后才能查看此内容。';
  const onPageLayout = useStartupPageLayout();
  return (
    <View style={[styles.disabledCard, styles.routeState]} onLayout={onPageLayout}>
      <Text accessibilityRole="header" style={styles.stateTitle}>
        {title}
      </Text>
      <Text style={[styles.text, styles.centeredText]}>{text}</Text>
      <View style={styles.actions}>
        <AppButton label="管理内容源" variant="primary" onPress={() => openContentSourceSettings(navigation)} />
        <AppButton label="返回" variant="ghost" onPress={() => goBackFromFocusedRoute(navigation)} />
      </View>
    </View>
  );
}
