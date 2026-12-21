import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AppDialog } from '@/ui/controls/appDialog';
import { focusManager, useQueryClient } from '@tanstack/react-query';
import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { errorMessage } from '@/platform/network/errors';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import type { ScopedVisit } from '@/ui/hooks/useScopedVisit';
import { refreshAfterNotificationWrite, useNotificationRouteRuntime } from './NotificationRouteRuntime';

type MarkAllRun = {
  phase: 'confirming' | 'submitting';
  controller: AbortController;
};

export function useNotificationMarkAll(
  source: NotificationSource | null,
  visit: ScopedVisit,
  isRouteFocused: () => boolean
) {
  const runtime = useNotificationRouteRuntime();
  const queryClient = useQueryClient();
  const active = useRef<MarkAllRun | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useCallback(() => {
    const run = active.current;
    if (!run) return;
    active.current = null;
    run.controller.abort();
    setBusy(false);
  }, []);
  useLayoutEffect(() => {
    if (!source || !visit.isCurrent()) return;
    const unsubscribe = focusManager.subscribe((focused) => {
      if (!focused) cancel();
    });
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
    const run: MarkAllRun = { phase: 'confirming', controller: new AbortController() };
    active.current = run;
    const cancelConfirmation = () => {
      if (active.current === run && run.phase === 'confirming') cancel();
    };
    const submit = async () => {
      if (active.current !== run || run.phase !== 'confirming' || !current()) return;
      run.phase = 'submitting';
      setBusy(true);
      try {
        const result = await runtime.gateway.markAllRead(source, {
          expectedIdentityKey: identityKey,
          signal: run.controller.signal,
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
        if (active.current === run) {
          active.current = null;
          setBusy(false);
        }
        // A canceled write may already have reached the site. Reconcile without resubmitting it.
        await refreshAfterNotificationWrite(queryClient, runtime.refreshSnapshots, {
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
      { onDismiss: cancelConfirmation, signal: run.controller.signal }
    );
  }, [cancel, isRouteFocused, queryClient, runtime, source, visit]);

  return { markAll, markAllBusy: busy };
}
