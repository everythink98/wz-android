import { describe, expect, it, vi } from 'vitest';
import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import { createTestSiteSessionViewModel } from '../../tests/helpers/accountSessions';
import { readForegroundNotificationAccess } from './notificationForegroundAccess';

function session(source: SiteSessionViewModel['site']): SiteSessionViewModel {
  return createTestSiteSessionViewModel(source, {
    status: 'logged-in',
    identityTrust: 'confirmed',
    currentUser: { source, id: '42', username: 'alice', displayName: 'Alice', url: 'https://example.com/u/alice' }
  });
}

describe('foreground notification access', () => {
  it('binds requests to the confirmed session identity', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      readForegroundNotificationAccess({ source: 'nodeseek', session: session('nodeseek'), fetcher })
    ).resolves.toMatchObject({ identityKey: 'nodeseek:42', userId: '42', username: 'alice', fetcher });
  });

  it('rejects a confirmed identity from a different site', async () => {
    await expect(
      readForegroundNotificationAccess({ source: 'nodeseek', session: session('linuxdo'), fetcher: vi.fn() })
    ).rejects.toMatchObject({ loginRequired: true, source: 'nodeseek' });
  });

  it('rejects an unknown identity before transport', async () => {
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      readForegroundNotificationAccess({
        source: 'linuxdo',
        session: { ...session('linuxdo'), identityTrust: 'unknown' },
        fetcher
      })
    ).rejects.toMatchObject({ message: '账号身份尚未确认', source: 'linuxdo', loginRequired: true });

    expect(fetcher).not.toHaveBeenCalled();
  });
});
