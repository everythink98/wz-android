import { useCallback, useLayoutEffect, useState } from 'react';
import * as Notifications from 'expo-notifications';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  recordDiagnosticError
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { createNotificationOpenIntent, type NotificationOpenRequest } from './notificationOpenIntent';

function clearLastNotificationResponse(key: string) {
  try {
    // Navigation can synchronously deliver another tap. The native slot belongs to that newer response.
    const latest = Notifications.getLastNotificationResponse();
    if (!latest || notificationResponseKey(latest) === key) Notifications.clearLastNotificationResponse();
  } catch (error) {
    recordDiagnosticError('app', 'notification-response', error);
  }
}

function notificationResponseKey(response: Notifications.NotificationResponse) {
  const { request, date } = response.notification;
  const receipt = request.content.data?.openReceiptId;
  return typeof receipt === 'string' && receipt.length === 36
    ? `posted:${receipt}`
    : `legacy:${request.identifier}:${date}`;
}

function latestNotificationResponseKey(fallback: string) {
  try {
    const latest = Notifications.getLastNotificationResponse();
    return latest ? notificationResponseKey(latest) : null;
  } catch (error) {
    recordDiagnosticError('app', 'notification-response', error);
    return fallback;
  }
}

export function useNotificationNavigation({
  enabledSources,
  openSource,
  ownsRuntime,
  ready,
  sourceIsOperational
}: {
  enabledSources: readonly NotificationSource[];
  openSource: (source: NotificationSource) => boolean;
  ownsRuntime: () => boolean;
  ready: boolean;
  sourceIsOperational: (source: NotificationSource) => boolean;
}) {
  const [openIntent] = useState(createNotificationOpenIntent);
  const navigate = useLatestCallback(openSource);
  useLayoutEffect(() => {
    const removed = openIntent.removedSources(notificationSources.filter((source) => !enabledSources.includes(source)));
    if (removed) finishDiagnosticTrace(removed.trace, 'canceled', { reason: 'source_disabled' });
  }, [enabledSources, openIntent]);

  const dispatchNotification = useCallback(
    (request: NotificationOpenRequest) => {
      const { source, trace } = request;
      try {
        if (!navigate(source)) return openIntent.waiting(request);
        if (openIntent.opened(request)) finishDiagnosticTrace(trace, 'success', { source, state: 'open' });
        return false;
      } catch (error) {
        openIntent.cancel(request);
        finishDiagnosticTrace(trace, 'failure', { source, reason: normalizeDiagnosticReason(error) });
        throw error;
      }
    },
    [openIntent, navigate]
  );

  const handleNotificationResponse = useCallback(
    (response: Notifications.NotificationResponse, channel: 'listener' | 'snapshot' = 'listener') => {
      const rawSource = response.notification.request.content.data?.source;
      const source = notificationSources.find((candidate) => candidate === rawSource);
      const trace = beginDiagnosticTrace('app', 'notification-response', { ...(source ? { source } : {}) });
      const key = notificationResponseKey(response);
      if (channel === 'snapshot') openIntent.observedSnapshot(key);
      else if (!openIntent.acceptsEvent(key, latestNotificationResponseKey)) {
        finishDiagnosticTrace(trace, 'noop', { reason: 'superseded' });
        return;
      }
      if (!source || !sourceIsOperational(source)) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        clearLastNotificationResponse(key);
        return;
      }
      const request = { source, trace };
      const received = openIntent.receive(key, request);
      if (received.kind === 'duplicate') {
        finishDiagnosticTrace(trace, 'noop', { reason: 'duplicate' });
        return;
      }
      const previous = received.previous;
      if (previous) {
        finishDiagnosticTrace(previous.trace, 'canceled', { reason: 'superseded' });
      }
      if (dispatchNotification(request)) markDiagnosticStage(trace, 'apply', { source, state: 'queued' });
      clearLastNotificationResponse(key);
    },
    [dispatchNotification, sourceIsOperational, openIntent]
  );

  useLayoutEffect(() => {
    if (!ready || !ownsRuntime()) return;
    let listening = true;
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      if (listening && ownsRuntime()) handleNotificationResponse(response);
    });
    try {
      const response = Notifications.getLastNotificationResponse();
      if (response) handleNotificationResponse(response, 'snapshot');
    } catch (error) {
      recordDiagnosticError('app', 'notification-response', error);
    }
    return () => {
      listening = false;
      subscription.remove();
      const pending = openIntent.cancel();
      if (pending) finishDiagnosticTrace(pending.trace, 'canceled', { reason: 'canceled' });
    };
  }, [handleNotificationResponse, openIntent, ownsRuntime, ready]);

  return useCallback(() => {
    if (!ownsRuntime()) return;
    const pending = openIntent.dispatchPending();
    if (!pending) return;
    const { source, trace } = pending;
    if (!sourceIsOperational(source)) {
      finishDiagnosticTrace(trace, 'canceled', { source, reason: 'not_ready' });
      openIntent.cancel(pending);
      return;
    }
    dispatchNotification(pending);
  }, [dispatchNotification, sourceIsOperational, openIntent, ownsRuntime]);
}
