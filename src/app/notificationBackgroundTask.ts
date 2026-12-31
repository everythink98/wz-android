import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { notificationCandidateCurrent } from '@/domain/session/siteSessionState';
import { restoreBackgroundNetworkProxy } from '@/platform/network/networkProxyAuthority';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import { probeBackgroundNotificationAccess } from '@/sources/notificationBackgroundAccess';
import { notificationSourceLifecycles } from '@/platform/notifications/notificationSourceLifecycle';
import {
  notificationWorkerStore,
  recordBackgroundFailure,
  type NotificationBackgroundFailure
} from '@/platform/notifications/notificationStore';
import { NOTIFICATION_BACKGROUND_TASK, notificationWorkerSystem } from '@/platform/notifications/notificationSystem';
import { runNotificationBackgroundWorker } from '@/platform/notifications/notificationWorker';
import { createNotificationWorkerDeadline } from '@/platform/notifications/notificationWorkerDeadline';
import { withReaderSettings } from '@/platform/storage/readerDataStore';
import { loadAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';

const failureByReason: Partial<Record<DiagnosticReason, NotificationBackgroundFailure>> = {
  verification_required: 'verification',
  login_required: 'login',
  missing_credential: 'login',
  permission_denied: 'denied',
  timeout: 'timeout',
  network_error: 'network',
  dns_error: 'network',
  tls_error: 'network',
  http_error: 'response',
  parse_empty: 'response',
  invalid_response: 'response',
  storage_error: 'storage'
};

function backgroundFailure(source: NotificationSource, error: unknown): NotificationBackgroundFailure {
  const { kind } = sourceErrorFromUnknown(source, error);
  if (kind === 'verification-required') return 'verification';
  if (kind === 'login-required' || kind === 'login-expired') return 'login';
  if (kind === 'permission-denied') return 'denied';
  return failureByReason[normalizeDiagnosticReason(error)] ?? 'unknown';
}

export async function runNotificationBackgroundTask(
  settingsSession = withReaderSettings,
  runWorker = runNotificationBackgroundWorker
) {
  const trace = beginDiagnosticTrace('app', 'notification-background-task', { flow: 'background' });
  const deadline = createNotificationWorkerDeadline();
  const assertActive = () => {
    if (deadline.signal.aborted) throw deadline.error;
  };
  try {
    markDiagnosticStage(trace, 'persist', { state: 'state-load' });
    const work = settingsSession(async (readSettings) => {
      let previous:
        | {
            settings: Awaited<ReturnType<typeof readSettings>>;
            sources: ReturnType<typeof projectContentSourcePreferences>['notificationSources'];
          }
        | undefined;
      const loadEnabledNotificationSources = async () => {
        assertActive();
        const settings = await readSettings();
        assertActive();
        if (settings === previous?.settings) return previous.sources;
        const sources = projectContentSourcePreferences(settings.contentSources).notificationSources;
        if (Object.isFrozen(settings.contentSources)) previous = { settings, sources };
        return sources;
      };
      const sources = await loadEnabledNotificationSources();
      return runWorker({
        sources,
        deadline,
        parentTrace: trace,
        onBackgroundFailure: (source, scope, error) =>
          recordBackgroundFailure(source, scope, backgroundFailure(source, error)),
        sourceAllowed: async (source) => (await loadEnabledNotificationSources()).includes(source),
        candidateCurrent: async (source, identityKey) => {
          const snapshot = await loadAccountSessionSnapshot(source).catch(() => null);
          if (!snapshot || notificationSourceLifecycles.getSnapshot()[source].phase !== 'clean') return false;
          return notificationCandidateCurrent(snapshot, identityKey);
        },
        network: {
          restoreProxy: () => restoreBackgroundNetworkProxy(assertActive),
          probeAccess: probeBackgroundNotificationAccess,
          async readNodeSeekUnreadCount(access) {
            try {
              return (await notificationAdapters.nodeseek.readUnreadSnapshot(access)).total;
            } catch (error) {
              if (access.signal?.aborted || sourceErrorFromUnknown('nodeseek', error).kind !== 'ordinary') throw error;
              // A missing or malformed count is not evidence of an empty inbox.
              return undefined;
            }
          },
          listPage: (source, access, _signal, cursor, limit) =>
            notificationAdapters[source].listPage({ ...access, cursor, limit })
        },
        get chat() {
          return {
            reader: notificationAdapters.linuxdo.chatDelivery,
            remember: notificationWorkerStore.rememberChatDeliveryWork
          };
        },
        store: notificationWorkerStore,
        system: notificationWorkerSystem
      });
    });
    const result = await deadline.before(work);
    finishDiagnosticTrace(
      trace,
      result.status === 'failed' ? 'failure' : result.failedSources ? 'partial' : 'success',
      {
        delivered: result.delivered,
        failedSources: result.failedSources
      }
    );
    return result.status === 'failed'
      ? BackgroundTask.BackgroundTaskResult.Failed
      : BackgroundTask.BackgroundTaskResult.Success;
  } catch (error) {
    if (error === deadline.error) {
      finishDiagnosticTrace(trace, 'failure', { reason: 'timeout' });
      return BackgroundTask.BackgroundTaskResult.Failed;
    }
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    throw error;
  } finally {
    deadline.release();
  }
}

if (!TaskManager.isTaskDefined(NOTIFICATION_BACKGROUND_TASK)) {
  TaskManager.defineTask(NOTIFICATION_BACKGROUND_TASK, () => runNotificationBackgroundTask());
}
