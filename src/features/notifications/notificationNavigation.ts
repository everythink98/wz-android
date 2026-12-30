import * as Notifications from 'expo-notifications';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { beginDiagnosticTrace, finishDiagnosticTrace, recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import { createNotificationOpenIntent, type NotificationOpenRequest } from './notificationOpenIntent';

type Navigation = {
  ready: () => boolean;
  available: (source: NotificationSource) => boolean;
  open: (source: NotificationSource, receipt: string) => boolean;
  notify: (message: string) => void;
};

export function createNotificationNavigation({ ready, available, open, notify }: Navigation) {
  const intent = createNotificationOpenIntent();
  function cancel(request: NotificationOpenRequest | undefined, reason: 'source_disabled' | 'superseded' | 'canceled') {
    if (request) finishDiagnosticTrace(request.trace, 'canceled', { reason });
  }
  function dispatch(request: NotificationOpenRequest) {
    if (!ready() || !available(request.source)) {
      cancel(intent.cancel(request), 'source_disabled');
      return;
    }
    try {
      if (!open(request.source, request.receipt)) intent.waiting(request);
    } catch (error) {
      if (intent.cancel(request)) finishDiagnosticTrace(request.trace, 'failure', { reason: 'unknown' });
      throw error;
    }
  }
  function receiptOf(response: Notifications.NotificationResponse) {
    const receipt = response.notification.request.content.data?.openReceiptId;
    return typeof receipt === 'string' && /^[a-zA-Z0-9-]{36}$/.test(receipt) ? receipt : undefined;
  }
  function key(response: Notifications.NotificationResponse) {
    const {
      date,
      request: {
        identifier,
        content: { data }
      }
    } = response.notification;
    const receipt = receiptOf(response);
    return receipt ?? JSON.stringify([identifier, date, data?.source]);
  }
  function snapshot() {
    try {
      return Notifications.getLastNotificationResponse();
    } catch (error) {
      recordDiagnosticError('app', 'notification-response', error);
    }
  }
  function receive(response: Notifications.NotificationResponse, cold = false) {
    if (!ready()) return;
    const id = key(response);
    if (cold) intent.observedSnapshot(id);
    else if (
      !intent.acceptsEvent(id, (fallback) => {
        const latest = snapshot();
        return latest ? key(latest) : latest === null ? null : fallback;
      })
    )
      return;
    const { source } = response.notification.request.content.data ?? {};
    const trace = beginDiagnosticTrace('app', 'notification-response');
    const site = notificationSources.find((s) => s === source);
    if (site && available(site)) {
      const receipt = receiptOf(response) ?? trace.traceId;
      const request = { source: site, receipt, trace };
      const accepted = intent.receive(id, request);
      if (accepted.kind === 'duplicate') {
        finishDiagnosticTrace(trace, 'noop');
        return;
      }
      cancel(accepted.previous, 'superseded');
      dispatch(request);
    } else finishDiagnosticTrace(trace, 'canceled', { reason: 'source_disabled' });
    const remaining = snapshot();
    if (ready() && remaining && key(remaining) === id) {
      try {
        Notifications.clearLastNotificationResponse();
      } catch (error) {
        recordDiagnosticError('app', 'notification-response', error);
      }
    }
  }
  return {
    listen() {
      let listening = true;
      const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
        if (listening) receive(response);
      });
      const cold = snapshot();
      if (cold) receive(cold, true);
      return () => {
        listening = false;
        subscription.remove();
        cancel(intent.cancel(), 'canceled');
      };
    },
    revoke(disabled: readonly NotificationSource[]) {
      cancel(
        intent.cancelUnavailable((site) => available(site) && !disabled.includes(site)),
        'source_disabled'
      );
    },
    onNavigationReady() {
      if (!ready()) return;
      const request = intent.dispatchPending();
      if (request) dispatch(request);
    },
    notificationOpen: {
      isCurrent: intent.isCurrent,
      arrived(receipt: string, source: NotificationSource) {
        const request = intent.consume(receipt, source);
        if (request) finishDiagnosticTrace(request.trace, 'success', { state: 'open' });
      },
      blocked(receipt: string) {
        const request = intent.consume(receipt);
        if (!request) return;
        finishDiagnosticTrace(request.trace, 'blocked');
        notify('请稍后到消息页查看');
      }
    }
  };
}
