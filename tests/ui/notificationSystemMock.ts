import type {
  presentSourceNotification as presentNotification,
  syncNotificationBackgroundRegistration as syncRegistration
} from '@/platform/notifications/notificationSystem';

export function mockNotificationSystem(granted = false) {
  const notificationPermissionGranted = jest.fn(async () => granted);
  const dismissSourceNotificationExact = jest.fn(async () => undefined);
  const reconcileSourceNotificationSlots = jest.fn(async () => undefined);
  const presentSourceNotification = jest.fn<
    ReturnType<typeof presentNotification>,
    Parameters<typeof presentNotification>
  >(async (_source, _digest, identifier) => identifier);
  return {
    dismissSourceNotification: jest.fn(async () => undefined),
    dismissSourceNotificationExact,
    ensureMessageNotificationChannel: jest.fn(async () => undefined),
    notificationPermissionGranted,
    openNotificationSystemSettings: jest.fn(async () => undefined),
    presentSourceNotification,
    reconcileSourceNotificationSlots,
    requestNotificationPermission: jest.fn(async () => granted),
    syncNotificationBackgroundRegistration: jest.fn<
      ReturnType<typeof syncRegistration>,
      Parameters<typeof syncRegistration>
    >(async ({ shouldRun }) => shouldRun),
    notificationWorkerSystem: {
      permissionGranted: notificationPermissionGranted,
      reconcileDigests: reconcileSourceNotificationSlots,
      presentDigest: presentSourceNotification,
      dismissDigest: dismissSourceNotificationExact
    }
  };
}
