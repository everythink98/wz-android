import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { NotificationSettingsScreen } from './NotificationSettingsScreen';
import { useNotificationRouteRuntime } from './NotificationRouteRuntime';
import type { NotificationOperationOutcome } from './useNotificationsRuntime';

export function NotificationSettingsRoute() {
  const navigation = useNavigation();
  const runtime = useNotificationRouteRuntime();
  const latestRuntimeRef = useCommittedRef(runtime);
  const [busy, setBusy] = useState(false);
  const operation = useRef<{ phase: 'idle' | 'confirming' | 'running' }>({ phase: 'idle' });
  const focused = useIsFocused();
  const visit = useScopedVisit(focused ? 'settings' : null);
  const current = useCallback(() => visit.isCurrent() && navigation.isFocused(), [navigation, visit]);
  useLayoutEffect(
    () => () => {
      // Only the dialog belongs to this visit. An admitted settings write must finish before the next one.
      if (operation.current.phase === 'confirming') operation.current = { phase: 'idle' };
    },
    [visit]
  );
  const run = useCallback(
    (task: (current: () => boolean) => Promise<unknown>) => {
      if (!current() || operation.current.phase !== 'idle') return;
      operation.current = { phase: 'running' };
      setBusy(true);
      void task(current)
        .catch((error) => {
          if (current()) latestRuntimeRef.current.notify(errorMessage(error));
        })
        .finally(() => {
          operation.current = { phase: 'idle' };
          setBusy(false);
        });
    },
    [current, latestRuntimeRef]
  );
  const notifyPermissionOutcome = useCallback(
    (outcome: NotificationOperationOutcome, enabled: boolean) => {
      if (!enabled) return;
      if (outcome.status === 'invalidated') return;
      if (outcome.status === 'permission-read-failed') {
        latestRuntimeRef.current.notify('系统通知权限读取失败，已保留你的设置，请重试通知初始化');
        return;
      }
      if (!outcome.granted) {
        latestRuntimeRef.current.notify('系统通知权限未开启，已保留你的设置');
      }
    },
    [latestRuntimeRef]
  );
  const toggleGlobal = useCallback(
    (enabled: boolean) => {
      const apply = () =>
        run(async (current) => {
          const outcome = await runtime.setGlobalEnabled(enabled);
          if (current()) notifyPermissionOutcome(outcome, enabled);
        });
      if (enabled && !runtime.state.hasOptedIn) {
        if (!current() || operation.current.phase !== 'idle') return;
        const confirmation = { phase: 'confirming' } as const;
        operation.current = confirmation;
        const retire = () => {
          if (operation.current !== confirmation) return false;
          operation.current = { phase: 'idle' };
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
                if (retire()) apply();
              }
            }
          ],
          { onDismiss: retire }
        );
        return;
      }
      apply();
    },
    [current, notifyPermissionOutcome, run, runtime]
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
        if (current()) void runtime.openSystemSettings();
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
