import * as Notifications from 'expo-notifications';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { beginDiagnosticTrace, finishDiagnosticTrace, recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';

type Opening = {
  phase: 'waiting' | 'dispatched';
  source: NotificationSource;
  receipt: string;
  trace: DiagnosticTrace;
};

type Navigation = {
  ready: () => boolean;
  available: (source: NotificationSource) => boolean;
  open: (source: NotificationSource, receipt: string) => boolean;
  notify: (message: string) => void;
};

export function createNotificationNavigation({ ready, available, open, notify }: Navigation) {
  let current: Opening | undefined;
  let coldKey: string | undefined;
  // The native listener can echo an older tap. Retain only recent keys, never payloads.
  const recent: string[] = [];
  function cancel(reason: 'source_disabled' | 'superseded' | 'canceled') {
    if (!current) return;
    const { trace } = current;
    current = undefined;
    finishDiagnosticTrace(trace, 'canceled', { reason });
  }
  function isCurrent(receipt: string, source?: NotificationSource) {
    return (
      current?.phase === 'dispatched' &&
      current.receipt === receipt &&
      (source === undefined || current.source === source)
    );
  }
  function consume(receipt: string, source?: NotificationSource) {
    if (!isCurrent(receipt, source)) return;
    const done = current;
    current = undefined;
    return done;
  }
  function dispatch(request: Opening) {
    if (!ready() || !available(request.source)) return cancel('source_disabled');
    // Navigation may synchronously arrive, be blocked, or hand off to a newer tap.
    request.phase = 'dispatched';
    try {
      if (!open(request.source, request.receipt) && current === request) request.phase = 'waiting';
    } catch (error) {
      if (current === request) {
        current = undefined;
        finishDiagnosticTrace(request.trace, 'failure', { reason: 'unknown' });
      }
      throw error;
    }
  }
  function parse(response: Notifications.NotificationResponse) {
    const {
      date,
      request: {
        identifier,
        content: { data }
      }
    } = response.notification;
    const value = data?.openReceiptId;
    const receipt = typeof value === 'string' && /^[a-zA-Z0-9-]{36}$/.test(value) ? value : undefined;
    return { receipt, source: data?.source, key: receipt ?? JSON.stringify([identifier, date, data?.source]) };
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
    const { key, receipt, source } = parse(response);
    if (cold) coldKey = key;
    else if (coldKey !== undefined) {
      if (key === coldKey) return;
      // An empty slot cannot confirm a new tap. If the native read failed, trust the event.
      const latest = snapshot();
      if (latest === null || (latest && parse(latest).key !== key)) return;
    }
    const trace = beginDiagnosticTrace('app', 'notification-response');
    const site = notificationSources.find((s) => s === source);
    if (site && available(site)) {
      if (recent.includes(key)) return finishDiagnosticTrace(trace, 'noop');
      recent.push(key);
      if (recent.length > 32) recent.shift();
      cancel('superseded');
      current = { phase: 'waiting', source: site, receipt: receipt ?? trace.traceId, trace };
      dispatch(current);
    } else finishDiagnosticTrace(trace, 'canceled', { reason: 'source_disabled' });
    const remaining = snapshot();
    if (ready() && remaining && parse(remaining).key === key) {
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
        cancel('canceled');
      };
    },
    revoke(disabled: readonly NotificationSource[]) {
      if (current && (!available(current.source) || disabled.includes(current.source))) cancel('source_disabled');
    },
    onNavigationReady() {
      if (!ready()) return;
      if (current?.phase === 'waiting') dispatch(current);
    },
    notificationOpen: {
      isCurrent,
      arrived(receipt: string, source: NotificationSource) {
        const request = consume(receipt, source);
        if (request) finishDiagnosticTrace(request.trace, 'success', { state: 'open' });
      },
      blocked(receipt: string) {
        const request = consume(receipt);
        if (!request) return;
        finishDiagnosticTrace(request.trace, 'blocked');
        notify('请稍后到消息页查看');
      }
    }
  };
}
