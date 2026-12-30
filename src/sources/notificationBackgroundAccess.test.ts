import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LINUXDO_USER_AGENT_STORAGE_KEY, NODESEEK_USER_AGENT_STORAGE_KEY } from '@/platform/android/userAgent';

const mocks = vi.hoisted(() => ({
  getCurrentUserIdentity: vi.fn()
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn()
}));
vi.mock('./sourceRead', () => ({
  getCurrentUserIdentity: mocks.getCurrentUserIdentity
}));

import { probeBackgroundNotificationAccess } from './notificationBackgroundAccess';

describe('background notification access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['nodeseek', NODESEEK_USER_AGENT_STORAGE_KEY],
    ['linuxdo', LINUXDO_USER_AGENT_STORAGE_KEY]
  ] as const)('loads the %s user agent for both identity and notifications', async (source, key) => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(' Agent   WebView ');
    mocks.getCurrentUserIdentity.mockResolvedValueOnce({ id: '7', username: 'user' });
    const result = await probeBackgroundNotificationAccess(source, new AbortController().signal, async () => {});
    expect(SecureStore.getItemAsync).toHaveBeenCalledExactlyOnceWith(key);
    expect(result?.userAgent).toBe('Agent WebView');
    const request = mocks.getCurrentUserIdentity.mock.calls[0]![0];
    expect(request.nodeSeekUserAgent).toBe(source === 'nodeseek' ? result?.userAgent : undefined);
    expect(request.discourseAuth?.userAgent).toBe(source === 'linuxdo' ? result?.userAgent : undefined);
  });

  it('rechecks a disabled Yaohuo source without reading a user agent', async () => {
    let enabled = true;
    const probe = probeBackgroundNotificationAccess('yaohuo', new AbortController().signal, async () => {
      if (!enabled) throw new Error('disabled');
    });
    enabled = false;
    await expect(probe).rejects.toThrow('disabled');
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.getCurrentUserIdentity).not.toHaveBeenCalled();
  });

  it('does not start the profile request when the source is disabled during User-Agent loading', async () => {
    const userAgent = Promise.withResolvers<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockReturnValueOnce(userAgent.promise);
    mocks.getCurrentUserIdentity.mockResolvedValue({ id: '7', username: 'user' });
    let allowed = true;
    const probe = probeBackgroundNotificationAccess('nodeseek', new AbortController().signal, async () => {
      if (allowed) return;
      throw Object.assign(new Error('内容源已停用'), { reason: 'source-disabled', source: 'nodeseek' });
    });
    await vi.waitFor(() => expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1));

    allowed = false;
    userAgent.resolve(null);

    await expect(probe).rejects.toMatchObject({ reason: 'source-disabled', source: 'nodeseek' });
    expect(mocks.getCurrentUserIdentity).not.toHaveBeenCalled();
  });
});
