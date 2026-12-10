import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { NotificationSettingsScreen } from './NotificationSettingsScreen';
import { useNotificationRouteRuntime } from './NotificationRouteRuntime';
import type { NotificationOperationOutcome } from './useNotificationsRuntime';

export function NotificationSettingsRoute() {
  const navigation = useNavigation();
  const runtime = useNotificationRouteRuntime();
  const latestRuntimeRef = useCommittedRef(runtime);
  const mountedRef = useRef(true);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const focusedSettingsVisit = useRef<object | null>(null);
  const pendingOptIn = useRef<object | null>(null);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );
  useFocusEffect(
    useCallback(() => {
      const visit = {};
      focusedSettingsVisit.current = visit;
      return () => {
        if (focusedSettingsVisit.current === visit) focusedSettingsVisit.current = null;
        pendingOptIn.current = null;
      };
    }, [])
  );
  const run = useCallback(
    (operation: (current: () => boolean) => Promise<unknown>) => {
      const visit = focusedSettingsVisit.current;
      if (!visit || running.current || !navigation.isFocused()) return;
      const current = () => focusedSettingsVisit.current === visit && navigation.isFocused();
      running.current = true;
      setBusy(true);
      void operation(current)
        .catch((error) => {
          if (current()) latestRuntimeRef.current.notify(errorMessage(error));
        })
        .finally(() => {
          running.current = false;
          if (mountedRef.current) setBusy(false);
        });
    },
    [latestRuntimeRef, navigation]
  );
  const notifyPermissionOutcome = useCallback(
    (outcome: NotificationOperationOutcome, enabled: boolean) => {
      if (!enabled || !mountedRef.current) return;
      if (outcome.status === 'invalidated') return;
      if (outcome.status === 'permission-read-failed') {
        runtime.notify('系统通知权限读取失败，已保留你的设置，请重试通知初始化');
        return;
      }
      if (!outcome.granted) {
        runtime.notify('系统通知权限未开启，已保留你的设置');
      }
    },
    [runtime]
  );
  const toggleGlobal = useCallback(
    (enabled: boolean) => {
      const apply = () =>
        run(async (current) => {
          const outcome = await runtime.setGlobalEnabled(enabled);
          if (current()) notifyPermissionOutcome(outcome, enabled);
        });
      if (enabled && !runtime.state.hasOptedIn) {
        if (!navigation.isFocused() || pendingOptIn.current) return;
        const confirmation = {};
        pendingOptIn.current = confirmation;
        const retire = () => {
          if (pendingOptIn.current !== confirmation) return false;
          pendingOptIn.current = null;
          return true;
        };
        Alert.alert(
          '开启 Android 消息通知',
          'App 会在本机约每 15 分钟检查一次。Android 可能延迟调度；消息正文、Cookie 和 token 不会写入通知存储。',
          [
            { text: '取消', style: 'cancel', onPress: retire },
            {
              text: '继续',
              onPress: () => {
                if (navigation.isFocused() && retire()) apply();
              }
            }
          ],
          { onDismiss: retire }
        );
        return;
      }
      apply();
    },
    [navigation, notifyPermissionOutcome, run, runtime]
  );
  return (
    <NotificationSettingsScreen
      initializationError={runtime.initializationError}
      onRetryInitialization={() => run(runtime.retryInitialization)}
      backgroundEnabled={runtime.backgroundEnabled}
      backgroundError={runtime.backgroundError}
      busy={busy || !runtime.ready}
      enabledSources={runtime.enabledNotificationSources}
      permission={runtime.permission}
      sessions={runtime.sessions}
      state={runtime.state}
      onOpenSystemSettings={() => {
        if (navigation.isFocused()) void runtime.openSystemSettings();
      }}
      onRequestPermission={() =>
        run(async (current) => {
          const outcome = await runtime.requestPermission();
          if (current()) notifyPermissionOutcome(outcome, true);
        })
      }
      onToggleGlobal={toggleGlobal}
      onToggleSource={(source, enabled) => run(() => runtime.setSourceEnabled(source, enabled))}
    />
  );
}
