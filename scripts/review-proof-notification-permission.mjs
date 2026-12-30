import { runProofCleanup } from './proof-cleanup.mjs';
export function proofNotificationPermission(adb, pkg) {
  const permission = 'android.permission.POST_NOTIFICATIONS';
  const permissionBefore = /android.permission.POST_NOTIFICATIONS: granted=(true|false)/u.exec(
    adb('shell', 'dumpsys', 'package', pkg)
  )?.[1];
  if (!permissionBefore) throw new Error('Cannot establish notification permission baseline');

  const change = (action) => adb('shell', 'pm', action, pkg, permission);
  return {
    grant: () => change('grant'),
    revoke: () => change('revoke'),
    restore: () => change(permissionBefore === 'true' ? 'grant' : 'revoke')
  };
}

/**
 * @param {{ adb: (...args: string[]) => string, pkg: string }} device
 * @param {(grantNotifications: () => void) => Promise<void>} run
 */
export async function withProofNotificationPermission({ adb, pkg }, run) {
  const permission = proofNotificationPermission(adb, pkg);
  /** @type {'grantable' | 'closed'} */
  let grantPolicy = 'grantable';
  /** @type {{ error: unknown } | undefined} */
  let businessFailure;
  try {
    permission.revoke();
    await run(() => {
      if (grantPolicy !== 'grantable') return;
      grantPolicy = 'closed';
      permission.grant();
    });
  } catch (error) {
    businessFailure = { error };
    throw error;
  } finally {
    grantPolicy = 'closed';
    runProofCleanup(businessFailure, 'Proof and permission cleanup failed', [
      () => adb('shell', 'am', 'force-stop', pkg),
      permission.restore
    ]);
  }
}
