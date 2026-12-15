import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { createListenerSet } from '@/domain/shared/listenerSet';

export type NotificationSourceLifecycle =
  | { phase: 'clean' | 'cleanup-required' }
  | { phase: 'cleanup-failed'; message: string }
  | { phase: 'cleaning'; operation: Promise<void> };

type SourceLifecycles = Readonly<Record<NotificationSource, NotificationSourceLifecycle>>;

export function createNotificationSourceLifecycleRegistry() {
  let snapshot = Object.fromEntries(
    notificationSources.map((source) => [source, { phase: 'clean' }])
  ) as SourceLifecycles;
  const listeners = createListenerSet();
  const publish = (next: SourceLifecycles) => {
    snapshot = next;
    listeners.notify();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: listeners.subscribe,
    markCleaning(sources: readonly NotificationSource[]) {
      let next = snapshot;
      for (const source of sources) {
        const { phase } = next[source];
        if (phase === 'clean' || phase === 'cleanup-failed')
          next = { ...next, [source]: { phase: 'cleanup-required' } };
      }
      if (next !== snapshot) publish(next);
    },
    runCleanup(source: NotificationSource, cleanup: () => Promise<void>) {
      const current = snapshot[source];
      if (current.phase === 'cleaning') return { operation: current.operation, started: false };

      const operation = Promise.resolve()
        .then(cleanup)
        .then(
          () => publish({ ...snapshot, [source]: { phase: 'clean' } }),
          (error) => {
            publish({
              ...snapshot,
              [source]: {
                phase: 'cleanup-failed',
                message: error instanceof Error ? error.message : '清理消息通知失败，请重试。'
              }
            });
            throw error;
          }
        );
      publish({ ...snapshot, [source]: { phase: 'cleaning', operation } });
      return { operation, started: true };
    }
  };
}

export const notificationSourceLifecycles = createNotificationSourceLifecycleRegistry();

export function notificationSourceCleanupSettled(
  current: SourceLifecycles,
  loaded: SourceLifecycles,
  source: NotificationSource
) {
  return current[source].phase === 'clean' && current[source] === loaded[source];
}
