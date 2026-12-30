import { describe, expect, it, vi } from 'vitest';
import { withProofNotificationPermission } from '../../scripts/review-proof-notification-permission.mjs';
import { thrownBy } from './proofErrors';

const pkg = 'com.wz.reader';
const permission = 'android.permission.POST_NOTIFICATIONS';

function fixture(granted = true, failures: { stop?: unknown; grant?: unknown; revoke?: unknown } = {}) {
  const adb = vi.fn((...args: string[]) => {
    if (args[1] === 'dumpsys') return `${permission}: granted=${granted}`;
    if (args[1] === 'am' && 'stop' in failures) throw failures.stop;
    if (args[2] === 'grant' && 'grant' in failures) throw failures.grant;
    if (args[2] === 'revoke' && 'revoke' in failures) throw failures.revoke;
    return '';
  });
  return { adb, pkg };
}

function grantSequence(granted: boolean) {
  return [
    ['shell', 'dumpsys', 'package', pkg],
    ['shell', 'pm', 'revoke', pkg, permission],
    ['shell', 'pm', 'grant', pkg, permission],
    ['shell', 'am', 'force-stop', pkg],
    ['shell', 'pm', granted ? 'grant' : 'revoke', pkg, permission]
  ];
}

describe('review proof notification permission', () => {
  it.each([true, false])('restores the %s baseline after consuming one grant request', async (granted) => {
    const device = fixture(granted);
    await withProofNotificationPermission(device, async (grant) => {
      grant();
      grant();
    });

    expect(device.adb.mock.calls).toEqual(grantSequence(granted));
  });

  it('requires a known permission baseline before any mutation or business work', async () => {
    const device = fixture();
    device.adb.mockReturnValue('');
    const run = vi.fn().mockResolvedValue(undefined);

    await expect(withProofNotificationPermission(device, run)).rejects.toThrow('permission baseline');
    expect(run).not.toHaveBeenCalled();
    expect(device.adb.mock.calls).toEqual([['shell', 'dumpsys', 'package', pkg]]);
  });

  it('retires an unconsumed grant request before restoring the baseline', async () => {
    const device = fixture(false);
    const run = vi.fn(async (_grant: () => void) => {});
    const adb = (...args: string[]) => {
      const output = device.adb(...args);
      if (args[2] === 'force-stop') run.mock.calls[0][0]();
      return output;
    };
    await withProofNotificationPermission({ adb, pkg }, run);
    expect(run).toHaveBeenCalledOnce();
    run.mock.calls[0][0]();

    expect(device.adb.mock.calls).toEqual([
      ['shell', 'dumpsys', 'package', pkg],
      ['shell', 'pm', 'revoke', pkg, permission],
      ['shell', 'am', 'force-stop', pkg],
      ['shell', 'pm', 'revoke', pkg, permission]
    ]);
  });

  it('consumes a grant request before invoking a failing command and rejects later reuse', async () => {
    const failure = new Error('Permission grant failed');
    const device = fixture(false, { grant: failure });
    let lateGrant = () => {};
    await withProofNotificationPermission(device, async (grant) => {
      lateGrant = grant;
      expect(thrownBy(grant)).toBe(failure);
      grant();
    });
    lateGrant();
    expect(device.adb.mock.calls).toEqual(grantSequence(false));
  });

  it('attempts both cleanup actions and retains all three original failures', async () => {
    const business = undefined;
    const stop = new Error('stop failed');
    const restore = false;
    const device = fixture(true, { stop, grant: restore });
    await expect(withProofNotificationPermission(device, () => Promise.reject(business))).rejects.toMatchObject({
      errors: [business, stop, restore]
    });
  });

  it('restores permission after the initial revoke fails', async () => {
    const failure = new Error('revoke failed');
    const device = fixture(true, { revoke: failure });
    const run = vi.fn().mockResolvedValue(undefined);

    await expect(withProofNotificationPermission(device, run)).rejects.toBe(failure);
    expect(run).not.toHaveBeenCalled();
    expect(device.adb.mock.calls.at(-1)).toEqual(['shell', 'pm', 'grant', pkg, permission]);
  });
});
