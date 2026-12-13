import { runProofCleanup } from './proof-cleanup.mjs';

/**
 * @param {{ adb: (...args: string[]) => string, pkg: string }} device
 * @param {(grantNotifications: () => void) => Promise<void>} run
 */
export async function withProofNotificationPermission({ adb, pkg }, run) {
  const permission = 'android.permission.POST_NOTIFICATIONS';
  const permissionBefore = /android.permission.POST_NOTIFICATIONS: granted=(true|false)/u.exec(
    adb('shell', 'dumpsys', 'package', pkg)
  )?.[1];
  if (!permissionBefore) throw new Error('Cannot establish notification permission baseline');
  /** @type {'grantable' | 'closed'} */
  let grantPolicy = 'grantable';
  /** @type {{ error: unknown } | undefined} */
  let businessFailure;
  try {
    adb('shell', 'pm', 'revoke', pkg, permission);
    await run(() => {
      if (grantPolicy !== 'grantable') return;
      grantPolicy = 'closed';
      adb('shell', 'pm', 'grant', pkg, permission);
    });
  } catch (error) {
    businessFailure = { error };
    throw error;
  } finally {
    grantPolicy = 'closed';
    runProofCleanup(businessFailure, 'Proof and permission cleanup failed', [
      () => adb('shell', 'am', 'force-stop', pkg),
      () => adb('shell', 'pm', permissionBefore === 'true' ? 'grant' : 'revoke', pkg, permission)
    ]);
  }
}
