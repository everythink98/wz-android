import { AppSwitch as Switch } from '@/ui/controls/InputControls';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import { ScrollView, Text, View } from 'react-native';
import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  accountCheck,
  confirmedAccountIdentityKey,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import { formatDateTime } from '@/domain/forum/presentation';
import type { NotificationPermissionState } from './notificationBootstrap';
import {
  readNotificationDeliveryScope,
  type NotificationBackgroundFailure,
  type NotificationState
} from '@/platform/notifications/notificationStore';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNotificationStyles } from './styles';

const failureLabels = {
  verification: '请先完成原站验证',
  login: '请到账号中心核对登录状态',
  denied: '原站拒绝访问',
  network: '无法连接到原站',
  timeout: '检查超时',
  response: '原站响应异常',
  storage: '本地存储读写失败',
  unknown: '未能完成检查，原因未知'
} satisfies Record<NotificationBackgroundFailure, string>;

function sourceSettingStatus(source: NotificationSource, sessions: SiteSessionViewModels, state: NotificationState) {
  const session = sessions[source];
  if (accountCheck(session).required) return ['账号状态暂不可确认'];
  if (!session.hasConfirmedAccount) return ['未登录'];
  const scope = readNotificationDeliveryScope(state, source);
  if (!scope || scope.identityKey !== confirmedAccountIdentityKey(session)) return [];
  const check = state.sources[source].backgroundCheck;
  if (!check) return ['暂无后台检查记录'];
  const time = formatDateTime(check.at);
  if (check.outcome === 'success') return [`后台检查成功 · ${time}`];
  if (check.outcome === 'chat-incomplete')
    return [
      `后台检查部分完成 · ${time}`,
      '普通通知已检查，聊天消息未能完整检查',
      check.lastSuccessAt ? `上次完整成功 · ${formatDateTime(check.lastSuccessAt)}` : '暂无完整成功记录'
    ];
  return [
    `后台检查失败 · ${time}`,
    failureLabels[check.outcome],
    check.lastSuccessAt ? `上次成功 · ${formatDateTime(check.lastSuccessAt)}` : '暂无成功记录'
  ];
}

export function NotificationSettingsScreen({
  initializationError = '',
  onRetryInitialization,
  backgroundEnabled,
  backgroundError,
  busy,
  enabledSources,
  permission,
  sessions,
  state,
  onOpenSystemSettings,
  onRequestPermission,
  onToggleGlobal,
  onToggleSource
}: {
  initializationError?: string;
  onRetryInitialization?: () => void;
  backgroundEnabled: boolean;
  backgroundError: string;
  busy: boolean;
  enabledSources: readonly NotificationSource[];
  permission: NotificationPermissionState;
  sessions: SiteSessionViewModels;
  state: NotificationState;
  onOpenSystemSettings: () => void;
  onRequestPermission?: () => void;
  onToggleGlobal: (enabled: boolean) => void;
  onToggleSource: (source: NotificationSource, enabled: boolean) => void;
}) {
  const { styles } = useReaderThemeStyles(createNotificationStyles);
  const onPageLayout = useStartupPageLayout();
  const requestPermission =
    state.globalEnabled && !state.androidPermissionRequestStarted && onRequestPermission ? (
      <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
    ) : null;
  const retryInitialization = onRetryInitialization ? (
    <AppButton label="重试通知初始化" onPress={onRetryInitialization} />
  ) : null;
  return (
    <ScrollView
      overScrollMode="never"
      onLayout={onPageLayout}
      style={styles.screen}
      contentContainerStyle={styles.settingsContent}
    >
      {initializationError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{initializationError}</Text>
          {permission === 'unavailable' ? requestPermission : null}
          {retryInitialization}
        </View>
      ) : null}
      <View style={styles.settingsSection}>
        <View style={styles.settingRow}>
          <View style={styles.settingBody}>
            <Text style={styles.settingLabel}>Android 消息通知</Text>
            {!backgroundEnabled && state.globalEnabled ? <Text style={styles.settingMeta}>后台当前暂停</Text> : null}
          </View>
          <Switch
            testID="notification-global-switch"
            accessibilityLabel="Android 消息通知"
            accessibilityState={{ busy, disabled: busy }}
            disabled={busy}
            value={state.globalEnabled}
            onValueChange={onToggleGlobal}
          />
        </View>
        {enabledSources.map((source) => {
          const status = sourceSettingStatus(source, sessions, state);
          return (
            <View key={source} style={styles.settingRow}>
              <View style={styles.settingBody}>
                <Text style={styles.settingLabel}>{sourceCatalog[source].label}</Text>
                {status.map((line) => (
                  <Text key={line} style={styles.settingMeta}>
                    {line}
                  </Text>
                ))}
              </View>
              <Switch
                testID={`notification-source-switch-${source}`}
                accessibilityLabel={`${sourceCatalog[source].label} 消息通知`}
                accessibilityState={{ busy, disabled: busy }}
                disabled={busy}
                value={state.sources[source].intentEnabled}
                onValueChange={(enabled) => onToggleSource(source, enabled)}
              />
            </View>
          );
        })}
        {!enabledSources.length ? <Text style={styles.settingMeta}>尚未启用内容源</Text> : null}
      </View>
      {state.globalEnabled && permission === 'denied' ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.stateTitle}>系统通知权限未开启</Text>
          <Text style={styles.stateText}>
            请在系统设置中开启应用通知和「消息通知」类别，以恢复后台检查。消息中心仍可使用。
          </Text>
          {requestPermission ?? <AppButton label="打开系统设置" onPress={onOpenSystemSettings} />}
        </View>
      ) : null}
      {backgroundError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{backgroundError}</Text>
          {!initializationError ? retryInitialization : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
