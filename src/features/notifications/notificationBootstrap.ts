import { createListenerSet } from '@/domain/shared/listenerSet';

export type NotificationPermissionState = 'checking' | 'granted' | 'denied' | 'unavailable';
type Snapshot = Readonly<{
  storage: 'unrestored' | 'restored' | 'failed' | 'reload-failed';
  permission: NotificationPermissionState;
}>;

export function createNotificationBootstrap() {
  let snapshot: Snapshot = { storage: 'unrestored', permission: 'checking' };
  const restored = () => snapshot.storage === 'restored' || snapshot.storage === 'reload-failed';
  const listeners = createListenerSet();
  function update({ storage = snapshot.storage, permission = snapshot.permission }: Partial<Snapshot>) {
    if (storage === snapshot.storage && permission === snapshot.permission) return;
    snapshot = { storage, permission };
    listeners.notify();
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: listeners.subscribe,
    get restored() {
      return restored();
    },
    get granted() {
      return snapshot.permission === 'granted';
    },
    restoredStorage: () => update({ storage: 'restored' }),
    failedStorage: () => update({ storage: restored() ? 'reload-failed' : 'failed' }),
    observedPermission: (granted: boolean) => update({ permission: granted ? 'granted' : 'denied' }),
    failedPermission: () => update({ permission: 'unavailable' })
  };
}
