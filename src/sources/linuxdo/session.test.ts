import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({}));
vi.mock('react-native', () => ({ NativeModules: {} }));

import { readLinuxDoAccountStatus } from './accountStatus';

describe('linux.do session metadata', () => {
  function readStatus(header: string, currentUser: { username: string } | null) {
    return readLinuxDoAccountStatus({
      fetcher: async () =>
        new Response(JSON.stringify({ current_user: currentUser }), {
          headers: { 'content-type': 'application/json' }
        }),
      readManagedCookieHeader: async () => ({ status: 'ok', header }),
      signal: new AbortController().signal,
      userAgent: 'test'
    });
  }

  it('uses the current user without requiring _t and exposes only cookie names', async () => {
    const { session } = await readStatus('_forum_session=session; unrelated=value; cf_clearance=clearance', {
      username: 'alice'
    });
    expect(session).toMatchObject({
      status: 'logged-in',
      currentUser: { source: 'linuxdo', username: 'alice' },
      cookieSummary: ['_forum_session', 'cf_clearance', 'unrelated']
    });
  });

  it('keeps clearance alone verified but logged out when the current session is anonymous', async () => {
    const { session } = await readStatus('cf_clearance=clearance', null);
    expect(session).toMatchObject({ status: 'verified', cookieSummary: ['cf_clearance'] });
    expect(session.currentUser).toBeUndefined();
  });
});
