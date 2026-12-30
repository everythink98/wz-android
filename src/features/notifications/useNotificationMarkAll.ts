import { useCallback, useLayoutEffect } from 'react';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { AppDialog } from '@/ui/controls/appDialog';
import { focusManager, useQueryClient } from '@tanstack/react-query';
import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { errorMessage } from '@/platform/network/errors';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { subscribeBackground, type ScopedVisit } from '@/ui/hooks/useScopedVisit';
import { refreshAfterNotificationWrite, useNotificationRouteRuntime } from './NotificationRouteRuntime';

type MarkAllRun = {
  phase: 'confirming' | 'submitting';
  controller: AbortController;
};

export function useNotificationMarkAll(
  source: Exclude<NotificationSource, 'yaohuo'> | null,
  visit: ScopedVisit,
  isRouteFocused: () => boolean
) {
  const runtime = useNotificationRouteRuntime();
  const queryClient = useQueryClient();
  const [operation, active, setOperation] = useImmediateState<MarkAllRun | null>(null);
  const cancel = useCallback(() => {
    const run = active.current;
    if (!run) return;
    setOperation(null);
    run.controller.abort();
  }, [active, setOperation]);
  useLayoutEffect(() => {
    if (!source || !visit.isCurrent()) return;
    const unsubscribe = subscribeBackground(cancel);
    return () => {
      unsubscribe();
      cancel();
    };
  }, [cancel, source, visit]);

  const markAll = useCallback(() => {
    const current = () => visit.isCurrent() && isRouteFocused() && focusManager.isFocused();
    if (!source || active.current || !current()) return;
    const identityKey = runtime.identityKeys[source];
    if (!identityKey) return;
    const sessionEpoch = runtime.sessionEpochs[source];
    const controller = new AbortController();
    const confirmation: MarkAllRun = { phase: 'confirming', controller };
    setOperation(confirmation);
    const cancelConfirmation = () => {
      if (active.current === confirmation) cancel();
    };
    const submit = async () => {
      if (active.current !== confirmation || !current()) return;
      const run: MarkAllRun = { phase: 'submitting', controller };
      setOperation(run);
      try {
        const result = await runtime.gateway.markAllRead(source, {
          expectedIdentityKey: identityKey,
          signal: controller.signal,
          expectedSessionEpoch: sessionEpoch,
          dispatchState: { mayHaveSent: false }
        });
        if (active.current !== run || !current()) return;
        runtime.notify(result.confirmed ? '已按原站状态标记全部已读' : result.message || '原站未确认已读');
      } catch (error) {
        if (active.current !== run || !current()) return;
        const message = errorMessage(error);
        if (source === 'linuxdo' && isLinuxDoCloudflareError(error)) {
          void runtime.openAccountSurface(source, message, { kind: 'website', isCurrent: current });
        } else runtime.notify(message);
      } finally {
        if (active.current === run) setOperation(null);
        // A canceled write may already have reached the site. Reconcile without resubmitting it.
        await refreshAfterNotificationWrite(queryClient, runtime, {
          source,
          identityKey,
          sessionEpoch
        });
      }
    };
    AppDialog.confirm(
      '全部标记为已读',
      `将 ${sourceCatalog[source].label} ${source === 'linuxdo' ? '现有通知' : '现有消息'}全部标记为已读？`,
      { text: '确认', onPress: () => void submit() },
      { onDismiss: cancelConfirmation, signal: controller.signal }
    );
  }, [active, cancel, isRouteFocused, queryClient, runtime, source, visit, setOperation]);

  return source ? { source, busy: operation?.phase === 'submitting', onPress: markAll } : undefined;
}
