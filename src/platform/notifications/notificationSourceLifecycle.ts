import type { NotificationSource } from '@/domain/forum/sourceCatalog';

export type NotificationSourceLifecycle =
  | { phase: 'clean' | 'cleanup-required' }
  | { phase: 'cleanup-failed'; message: string }
  | { phase: 'cleaning'; operation: Promise<void> };

type Sources = Readonly<Record<NotificationSource, NotificationSourceLifecycle>>;

export function notificationSourceCleanupSettled(now: Sources, loaded: Sources, site: NotificationSource) {
  return now[site].phase === 'clean' && now[site] === loaded[site];
}

export function createNotificationSourceLifecycleRegistry() {
  const watchers = new Set<() => void>();
  let sites: Sources = { linuxdo: { phase: 'clean' }, nodeseek: { phase: 'clean' }, yaohuo: { phase: 'clean' } };
  function publish(site: NotificationSource, value: NotificationSourceLifecycle) {
    sites = { ...sites, [site]: value };
    watchers.forEach((listener) => listener());
  }
  return {
    getSnapshot: () => sites,
    subscribe(listener: () => void) {
      watchers.add(listener);
      return () => {
        watchers.delete(listener);
      };
    },
    markCleaning(sources: readonly NotificationSource[]) {
      for (const site of sources) if (sites[site].phase !== 'cleaning') publish(site, { phase: 'cleanup-required' });
    },
    runCleanup(site: NotificationSource, cleanup: () => Promise<void>) {
      const pending = sites[site];
      if (pending.phase === 'cleaning') return { operation: pending.operation, started: false };
      const operation = Promise.resolve()
        .then(cleanup)
        .then(
          () => publish(site, { phase: 'clean' }),
          (error) => {
            publish(site, { phase: 'cleanup-failed', message: '清除系统通知失败，请重试' });
            throw error;
          }
        );
      publish(site, { phase: 'cleaning', operation });
      return { operation, started: true };
    }
  };
}

export const notificationSourceLifecycles = createNotificationSourceLifecycleRegistry();
