export type NotificationPermissionState = 'checking' | 'granted' | 'denied' | 'unavailable';
type Storage = 'unrestored' | 'restored' | 'failed';
type BootstrapSnapshot = Readonly<{ storage: Storage; permission: NotificationPermissionState }>;

export function createNotificationBootstrap() {
  let snapshot: BootstrapSnapshot = { storage: 'unrestored', permission: 'checking' };
  let pending: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const update = (storage: Storage, permission: NotificationPermissionState) => {
    if (storage === snapshot.storage && permission === snapshot.permission) return;
    snapshot = { storage, permission };
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get pending() {
      return pending;
    },
    get restored() {
      return snapshot.storage === 'restored';
    },
    get granted() {
      return snapshot.permission === 'granted';
    },
    restoredStorage() {
      update('restored', snapshot.permission);
    },
    failedStorage() {
      update('failed', snapshot.permission);
    },
    observedPermission(granted: boolean) {
      update(snapshot.storage, granted ? 'granted' : 'denied');
    },
    failedPermission() {
      update(snapshot.storage, 'unavailable');
    },
    run(perform: () => Promise<void>) {
      if (pending) return pending;
      const result = Promise.withResolvers<void>();
      pending = result.promise;
      void perform().then(
        () => {
          pending = undefined;
          result.resolve();
        },
        (error) => {
          pending = undefined;
          result.reject(error);
        }
      );
      return result.promise;
    }
  };
}
