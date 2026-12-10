import { AppSwitch as Switch } from '@/ui/controls/InputControls';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import { ScrollView, Text, View } from 'react-native';
import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { NotificationPermissionState } from './notificationBootstrap';
import type { NotificationState } from '@/platform/notifications/notificationStore';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNotificationStyles } from './styles';

function sourceSettingStatus(source: NotificationSource, sessions: SiteSessionViewModels) {
  if (sessions[source].identityTrust === 'unknown') {
    return '账号状态暂不可确认';
  }
  if (!sessions[source].isLoggedIn || sessions[source].identityTrust !== 'confirmed') return '未登录';
  return '';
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
  const canContinuePermissionRequest =
    state.globalEnabled && !state.androidPermissionRequestStarted && Boolean(onRequestPermission);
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
          {canContinuePermissionRequest && onRequestPermission && permission === 'unavailable' ? (
            <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
          ) : null}
          {onRetryInitialization ? <AppButton label="重试通知初始化" onPress={onRetryInitialization} /> : null}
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
          const status = sourceSettingStatus(source, sessions);
          return (
            <View key={source} style={styles.settingRow}>
              <View style={styles.settingBody}>
                <Text style={styles.settingLabel}>{sourceCatalog[source].label}</Text>
                {status ? <Text style={styles.settingMeta}>{status}</Text> : null}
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
          {canContinuePermissionRequest && onRequestPermission ? (
            <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
          ) : (
            <AppButton label="打开系统设置" onPress={onOpenSystemSettings} />
          )}
        </View>
      ) : null}
      {state.globalEnabled && permission === 'unavailable' && !initializationError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.stateTitle}>系统通知权限读取失败</Text>
          <Text style={styles.stateText}>站内消息仍可使用；权限确认前不会注册后台检查，也不会显示 Android 通知。</Text>
          {canContinuePermissionRequest && onRequestPermission ? (
            <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
          ) : null}
          {onRetryInitialization ? <AppButton label="重试通知初始化" onPress={onRetryInitialization} /> : null}
        </View>
      ) : null}
      {backgroundError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>后台任务设置失败：{backgroundError}</Text>
        </View>
      ) : null}
    </ScrollView>
  );
}
