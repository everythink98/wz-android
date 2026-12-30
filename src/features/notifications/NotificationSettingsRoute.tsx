import { useCallback } from 'react';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import { errorMessage } from '@/platform/network/errors';
import { accountCheck } from '@/domain/session/siteSessionState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { NotificationSettingsScreen } from './NotificationSettingsScreen';
import { useNotificationSettingsRuntime } from './NotificationRouteRuntime';
import type { NotificationOperationOutcome } from './useNotificationsRuntime';

export function NotificationSettingsRoute() {
  const navigation = useNavigation();
  const runtime = useNotificationSettingsRuntime();
  const latestRuntimeRef = useCommittedRef(runtime);
  const [operation, currentOperation, setOperation] = useImmediateState<{ phase: 'confirming' | 'running' } | null>(
    null
  );
  const focused = useIsFocused();
  const visit = useScopedVisit(focused ? 'settings' : null);
  const current = useCallback(() => visit.isCurrent() && navigation.isFocused(), [navigation, visit]);
  // Only the confirmation belongs to this visit. An admitted settings write must finish before the next one.
  const confirmationSignal = useDialogSignal(focused ? visit : null);
  const run = useCallback(
    (task: (current: () => boolean) => Promise<unknown>) => {
      if (!current() || currentOperation.current) return;
      setOperation({ phase: 'running' });
      void task(current)
        .catch((error) => {
          if (current()) latestRuntimeRef.current.notify(errorMessage(error));
        })
        .finally(() => setOperation(null));
    },
    [current, latestRuntimeRef, currentOperation, setOperation]
  );
  const notifyPermissionOutcome = useCallback(
    (outcome: NotificationOperationOutcome, enabled: boolean) => {
      if (!enabled) return;
      if (outcome === 'unavailable') {
        latestRuntimeRef.current.notify('系统通知权限读取失败，已保留你的设置，请重试通知初始化');
      } else if (outcome === 'denied') {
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
        const signal = confirmationSignal();
        if (!signal || !current() || currentOperation.current) return;
        const confirmation = { phase: 'confirming' } as const;
        setOperation(confirmation);
        const retire = () => {
          if (currentOperation.current !== confirmation) return false;
          setOperation(null);
          return true;
        };
        AppDialog.confirm(
          '开启 Android 消息通知',
          'App 会在本机约每 15 分钟检查一次。Android 可能延迟调度；消息正文、Cookie 和 token 不会写入通知存储。',
          {
            text: '继续',
            onPress: () => {
              if (retire()) apply();
            }
          },
          { signal, onDismiss: retire }
        );
        return;
      }
      apply();
    },
    [confirmationSignal, current, notifyPermissionOutcome, run, runtime, currentOperation, setOperation]
  );
  return (
    <NotificationSettingsScreen
      initializationError={runtime.initializationError}
      onRetryInitialization={() => run(runtime.retryInitialization)}
      backgroundEnabled={runtime.backgroundEnabled}
      backgroundError={runtime.backgroundError}
      busy={operation?.phase === 'running' || !runtime.ready}
      enabledSources={runtime.visibleNotificationSources}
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
      onToggleSource={(source, enabled) =>
        run(async (current) => {
          if (enabled && accountCheck(runtime.sessions[source]).required) {
            const result = await runtime.reconcileAccountStatus(source);
            if (!current() || !latestRuntimeRef.current.visibleNotificationSources.includes(source)) return;
            if (result.status !== 'same') {
              if (result.status === 'unknown') runtime.notify(result.error);
              return;
            }
          }
          await runtime.setSourceEnabled(source, enabled);
        })
      }
    />
  );
}
