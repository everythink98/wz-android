import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { NotificationDeliveryRow } from '@/domain/notifications/models';
import type { NotificationDeliveryScope } from '@/platform/notifications/notificationStore';
import type { NotificationSourceLifecycle } from '@/platform/notifications/notificationSourceLifecycle';

export type ForegroundDelivery = NotificationDeliveryScope & {
  source: NotificationSource;
  epoch: number;
  generation: number;
  lifecycle: NotificationSourceLifecycle;
  snapshotWindow?: { revision: number; rows: readonly NotificationDeliveryRow[] };
};

export function createNotificationForegroundDeliveries() {
  let generation = 0;
  let running = false;
  let pending = new Map<NotificationSource, ForegroundDelivery>();
  const drain = (
    consume: (batch: ReadonlyMap<NotificationSource, ForegroundDelivery>) => Promise<void>,
    failed: (error: unknown) => void
  ): void => {
    if (running) return;
    running = true;
    void (async () => {
      while (pending.size) {
        const batch = pending;
        pending = new Map();
        await consume(batch);
      }
    })()
      .catch(failed)
      .finally(() => {
        running = false;
        if (pending.size) drain(consume, failed);
      });
  };
  return {
    get generation() {
      return generation;
    },
    enqueue(job: ForegroundDelivery) {
      pending.set(job.source, job);
    },
    invalidate() {
      generation += 1;
      pending.clear();
    },
    drain
  };
}
