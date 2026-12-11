import type { SourceErrorInfo } from '@/domain/forum/models';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';

type ReadBlock = { epoch: number; error: SourceErrorInfo; verifiedAt?: string };

export function notificationReadAction(error?: SourceErrorInfo) {
  if (error?.kind === 'verification-required') return 'verify';
  if (error?.kind === 'login-required' || error?.kind === 'login-expired') return 'login';
  return 'retry';
}

export function createNotificationReadBlocks() {
  let blocks: ReadonlyMap<NotificationSource, ReadBlock> = new Map();
  const listeners = new Set<() => void>();
  const publish = (next: Map<NotificationSource, ReadBlock>) => {
    blocks = next;
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => blocks,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    block(source: NotificationSource, next: ReadBlock) {
      const previous = blocks.get(source);
      if (
        previous?.epoch === next.epoch &&
        previous.error.kind === next.error.kind &&
        previous.error.message === next.error.message
      )
        return false;
      publish(new Map(blocks).set(source, next));
      return true;
    },
    clear(source: NotificationSource, epoch: number) {
      if (blocks.get(source)?.epoch !== epoch) return false;
      const next = new Map(blocks);
      next.delete(source);
      publish(next);
      return true;
    }
  };
}
