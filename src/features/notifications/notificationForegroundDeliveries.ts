import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { ChatDirectory, NotificationDeliveryRow } from '@/domain/notifications/models';
import type { NotificationDeliveryScope } from '@/platform/notifications/notificationStore';
import type { NotificationSourceLifecycle } from '@/platform/notifications/notificationSourceLifecycle';

export type ForegroundDelivery = NotificationDeliveryScope & {
  source: NotificationSource;
  epoch: number;
  generation: number;
  lifecycle: NotificationSourceLifecycle;
  snapshotWindow?: { revision: number; rows?: readonly NotificationDeliveryRow[]; chatDirectory?: ChatDirectory };
};

type Deliver = (jobs: ReadonlyMap<NotificationSource, ForegroundDelivery>) => Promise<void>;

export function createNotificationForegroundDeliveries() {
  let generation = 0;
  let next = new Map<NotificationSource, ForegroundDelivery>();
  let running = false;
  // While Android settles the current batch, only retain each site's latest observation.
  async function drain(consume: Deliver, failed: (error: unknown) => void) {
    if (running) return;
    running = true;
    try {
      while (next.size) {
        const batch = next;
        next = new Map();
        try {
          await consume(batch);
        } catch (error) {
          failed(error);
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    get generation() {
      return generation;
    },
    enqueue(job: ForegroundDelivery) {
      if (job.generation === generation) next.set(job.source, job);
    },
    invalidate() {
      generation++;
      next.clear();
    },
    drain
  };
}
