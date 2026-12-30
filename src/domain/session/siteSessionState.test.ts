import {
  createTestSiteSession,
  createLoggedInSession,
  projectTestAccountSessions,
  testAccountUser,
  createSiteSessionStates
} from '../../../tests/helpers/accountSessions';
import { describe, expect, it } from 'vitest';
import {
  checkedSiteSession,
  accountSessionAccess,
  accountSessionIdentityKey,
  accountSessionSnapshotFromEvent,
  accountSessionSnapshotFromObservation,
  notificationCandidateCurrent,
  createAccountSessionSnapshot,
  createAccountSessionViewModel,
  confirmedNodeSeekUserId,
  reduceSiteSessionState,
  type SiteSessionState
} from './siteSessionState';
import type { UserIdentity } from '@/domain/forum/models';
import { testForumUser } from '../../../tests/helpers/topicFixtures';

function loadLoggedInSession(currentUser: UserIdentity, cookieSummary: string[], at: string) {
  if (currentUser.source === 'v2ex') throw new Error('V2EX has no local session');
  return checkedSiteSession(currentUser.source, {
    hasVerification: true,
    cookieSummary,
    currentUser,
    at
  });
}

describe('site session state', () => {
  it('keeps only the display name after the same restored Yaohuo ID is checked again', () => {
    const user = { ...testForumUser('yaohuo', '31', '火友'), displayName: '火友' };
    const restored = {
      ...createLoggedInSession('yaohuo', { currentUser: user }),
      identityTrust: 'unknown' as const
    };
    const check = (id: string) => ({
      session: createLoggedInSession('yaohuo', {
        currentUser: { ...testForumUser('yaohuo', id, id), displayName: id }
      })
    });
    expect(accountSessionAccess(restored).hasConfirmedAccount).toBe(false);
    const same = accountSessionSnapshotFromObservation(restored, check('31'));
    expect(same.currentUser).toMatchObject({ username: '31', displayName: '火友' });
    expect(accountSessionSnapshotFromObservation(same, check('31')).currentUser).toEqual(same.currentUser);
    expect(accountSessionSnapshotFromObservation(restored, check('32')).currentUser?.displayName).toBe('32');
    for (const flag of ['handoffPending', 'logoutPending', 'restoreFailed'] as const) {
      const blocked = { ...restored, [flag]: true };
      expect(accountSessionSnapshotFromObservation(blocked, check('31')).currentUser?.displayName).toBe('31');
    }
  });

  it('limits notification identity probes to the matching account without a pending transition', () => {
    const restored = {
      ...createLoggedInSession('linuxdo', { currentUser: testForumUser('linuxdo', '42', 'alice') }),
      identityTrust: 'unknown' as const
    };
    expect(notificationCandidateCurrent(restored, 'linuxdo:42')).toBe(true);
    expect(accountSessionAccess(restored).hasConfirmedAccount).toBe(false);
    expect(notificationCandidateCurrent(restored, 'linuxdo:7')).toBe(false);
    expect(notificationCandidateCurrent(restored, 'nodeseek:42')).toBe(false);
    for (const reason of ['handoffPending', 'logoutPending', 'restoreFailed'] as const) {
      expect(notificationCandidateCurrent({ ...restored, [reason]: true }, 'linuxdo:42')).toBe(false);
    }
  });

  it('keeps an uncertain logout across cookie events and releases it on confirmed identity events', () => {
    const proof = { session: createLoggedInSession('linuxdo') };
    const previous = {
      ...accountSessionSnapshotFromObservation(createAccountSessionSnapshot('linuxdo'), proof),
      logoutPending: true as const
    };
    const pending = accountSessionSnapshotFromEvent(previous, {
      type: 'cookie-loaded',
      cookieSummary: ['_t'],
      hasVerification: false
    });
    expect(createAccountSessionViewModel(pending)).toMatchObject({
      summaryLabel: '退出待确认',
      hasConfirmedAccount: false
    });
    const retained = accountSessionSnapshotFromObservation(pending, proof);
    expect(retained.logoutPending).toBeUndefined();
    expect(accountSessionAccess(retained).hasConfirmedAccount).toBe(true);
    const expired = accountSessionSnapshotFromEvent(pending, { type: 'login-expired' });
    expect(expired.logoutPending).toBeUndefined();
    expect(accountSessionAccess(expired).identityTrust).toBe('none');
  });

  it('terminates anonymous verification after an invalid account observation', () => {
    const pending = accountSessionSnapshotFromEvent(createAccountSessionSnapshot('linuxdo'), {
      type: 'verification-started'
    });
    const ended = accountSessionSnapshotFromObservation(pending, {
      session: { ...createSiteSessionStates().linuxdo, status: 'logged-in' }
    });
    expect(ended).toMatchObject({
      isVerifying: false,
      status: 'verification-required',
      identityTrust: 'unknown',
      lastError: expect.any(String)
    });
  });

  it('keeps identity facts and trust in one normalized account snapshot', () => {
    const initial = createAccountSessionSnapshot('linuxdo');
    const confirmed = accountSessionSnapshotFromObservation(initial, {
      session: createLoggedInSession('linuxdo', {
        cookieSummary: ['_t'],
        currentUser: testForumUser('linuxdo', '42', 'alice')
      })
    });

    expect(createAccountSessionViewModel(confirmed)).toMatchObject({
      status: 'logged-in',
      identityTrust: 'confirmed',
      isLoggedIn: true,
      hasConfirmedAccount: true,
      currentUser: { id: '42' }
    });
    expect(accountSessionAccess(confirmed)).toEqual({
      authenticated: true,
      identityKey: 'linuxdo:42',
      identityTrust: 'confirmed',
      hasConfirmedAccount: true
    });

    const malformed = accountSessionSnapshotFromObservation(confirmed, {
      session: createTestSiteSession('linuxdo', { status: 'logged-in' })
    });
    expect(createAccountSessionViewModel(malformed)).toMatchObject({
      status: 'logged-in',
      identityTrust: 'unknown',
      isLoggedIn: true,
      hasConfirmedAccount: false,
      currentUser: { id: '42' }
    });

    const anonymous = accountSessionSnapshotFromObservation(confirmed, {
      session: createTestSiteSession('linuxdo')
    });
    expect(createAccountSessionViewModel(anonymous)).toMatchObject({
      status: 'anonymous',
      identityTrust: 'none',
      isLoggedIn: false,
      hasConfirmedAccount: false
    });
    expect(anonymous.currentUser).toBeUndefined();
    for (const inconsistent of [
      { ...anonymous, identityTrust: 'confirmed' },
      { ...confirmed, identityTrust: 'none' }
    ] as const) {
      expect(createAccountSessionViewModel(inconsistent)).toMatchObject({
        status: inconsistent.status,
        identityTrust: 'unknown',
        hasConfirmedAccount: false
      });
    }
  });

  it('uses the same normalized identity for the account snapshot, UI and draft owner', () => {
    for (const [user, expected] of [
      [{ ...testAccountUser('nodeseek'), id: ' 42 ' }, 'nodeseek:42'],
      [{ ...testAccountUser('nodeseek'), id: '  ' }, 'nodeseek:anonymous'],
      [testAccountUser('linuxdo'), 'nodeseek:anonymous']
    ] as const) {
      const snapshot = {
        ...createAccountSessionSnapshot('nodeseek'),
        status: 'logged-in' as const,
        identityTrust: 'confirmed' as const,
        currentUser: user
      };
      const view = createAccountSessionViewModel(snapshot);
      expect(accountSessionAccess(snapshot).identityKey).toBe(expected);
      expect(accountSessionIdentityKey(view)).toBe(expected);
      expect(view.hasConfirmedAccount).toBe(expected === 'nodeseek:42');
    }
    expect(accountSessionIdentityKey({ site: 'nodeseek', status: 'anonymous' })).toBe('nodeseek:anonymous');
  });

  it.each([
    ['nodeseek', ['cf_clearance'], true, 'verified'],
    ['yaohuo', ['ASP.NET_SessionId', 'GUID'], false, 'anonymous']
  ] as const)('keeps %s logged out with saved cookies alone', (site, cookieSummary, hasVerification, status) => {
    const at = '2026-06-06T02:00:00.000Z';
    const state = reduceSiteSessionState(createSiteSessionStates()[site], {
      type: 'cookie-loaded',
      cookieSummary: [...cookieSummary],
      hasVerification,
      at
    });
    expect(state).toMatchObject({ site, status, cookieSummary, isVerifying: false });
    const view = projectTestAccountSessions(createSiteSessionStates({ [site]: state }))[site];
    expect(view).toMatchObject({ isLoggedIn: false, hasConfirmedAccount: false });
    if (site === 'nodeseek') {
      expect(state.lastVerifiedAt).toBe(at);
    } else {
      expect(view).toMatchObject({ statusLabel: '未登录', summaryLabel: '未登录' });
    }
  });

  it.each<[string, Omit<SiteSessionState, 'site' | 'isVerifying'> | undefined, number | null]>([
    ['expired', { status: 'expired', cookieSummary: ['session'], lastError: 'NodeSeek 登录已失效' }, null],
    ['verification required', { status: 'verification-required', cookieSummary: [], lastError: '需要验证' }, null],
    ['initial', undefined, null],
    [
      'confirmed login',
      {
        status: 'logged-in',
        cookieSummary: ['session'],
        currentUser: testForumUser('nodeseek', '48872', '当前账号')
      },
      48872
    ],
    ['login without a profile', { status: 'logged-in', cookieSummary: ['session'] }, null]
  ])('uses only a confirmed NodeSeek profile ID for the session identity (%s)', (_, observation, expectedId) => {
    const states = observation
      ? createSiteSessionStates({ nodeseek: { site: 'nodeseek', isVerifying: false, ...observation } })
      : createSiteSessionStates();
    const view = projectTestAccountSessions(states).nodeseek;
    expect(confirmedNodeSeekUserId(view)).toBe(expectedId);
  });

  it('distinguishes account observations from expiry and clearing events', () => {
    const initial = createSiteSessionStates();
    const loggedIn = {
      ...initial,
      linuxdo: checkedSiteSession('linuxdo', {
        hasVerification: true,
        cookieSummary: ['cf_clearance', '_t', '_forum_session'],
        currentUser: testAccountUser('linuxdo'),
        at: '2026-06-06T02:01:00.000Z'
      })
    };
    const verificationOnly = {
      ...loggedIn,
      linuxdo: checkedSiteSession('linuxdo', {
        hasVerification: true,
        cookieSummary: ['cf_clearance'],
        currentUser: null,
        at: '2026-06-06T02:02:00.000Z'
      })
    };
    const expired = {
      ...verificationOnly,
      yaohuo: reduceSiteSessionState(verificationOnly.yaohuo, {
        type: 'login-expired',
        message: '妖火登录已失效'
      })
    };
    const cleared = {
      ...expired,
      linuxdo: reduceSiteSessionState(expired.linuxdo, {
        type: 'cleared'
      })
    };

    expect(loggedIn.linuxdo).toMatchObject({
      status: 'logged-in',
      cookieSummary: ['cf_clearance', '_t', '_forum_session'],
      lastVerifiedAt: '2026-06-06T02:01:00.000Z'
    });
    expect(verificationOnly.linuxdo).toMatchObject({
      status: 'verified',
      cookieSummary: ['cf_clearance'],
      lastVerifiedAt: '2026-06-06T02:02:00.000Z'
    });
    expect(expired.yaohuo).toMatchObject({
      status: 'expired',
      lastError: '妖火登录已失效'
    });
    expect(cleared.linuxdo).toMatchObject({
      status: 'anonymous',
      cookieSummary: []
    });
  });

  it('keeps a confirmed identity while a challenged read recovery is retried', () => {
    const currentUser: UserIdentity = testForumUser('linuxdo', '42', 'alice');
    const loggedIn = loadLoggedInSession(currentUser, ['cf_clearance', '_t'], '2026-07-26T01:00:00.000Z');

    const required = reduceSiteSessionState(loggedIn, {
      type: 'verification-required',
      message: '原页面仍需验证'
    });
    const verifying = reduceSiteSessionState(required, { type: 'verification-started' });

    expect(required).toMatchObject({
      status: 'logged-in',
      currentUser,
      isVerifying: false,
      lastError: '原页面仍需验证'
    });
    expect(verifying).toMatchObject({
      status: 'logged-in',
      currentUser,
      isVerifying: true
    });
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'keeps the confirmed %s identity when a read path only observes credentials',
    (site) => {
      const currentUser: UserIdentity = {
        source: site,
        id: `${site}-user-id`,
        username: `${site}-user`,
        displayName: `${site} user`,
        url: `https://example.com/${site}`
      };
      const loggedIn = loadLoggedInSession(currentUser, ['confirmed-credential'], '2026-07-23T01:00:00.000Z');

      const observed = reduceSiteSessionState(loggedIn, {
        type: 'cookie-loaded',
        cookieSummary: ['refreshed-credential'],
        hasVerification: site === 'nodeseek' || site === 'linuxdo',
        at: '2026-07-23T01:05:00.000Z'
      });

      expect(observed).toMatchObject({
        status: 'logged-in',
        cookieSummary: ['refreshed-credential'],
        currentUser,
        lastVerifiedAt: '2026-07-23T01:00:00.000Z'
      });
    }
  );

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'keeps %s explicitly expired when only unverified credentials are reloaded',
    (site) => {
      const expired = reduceSiteSessionState(createSiteSessionStates()[site], {
        type: 'login-expired',
        message: `${site} expired`
      });

      const reloaded = reduceSiteSessionState(expired, {
        type: 'cookie-loaded',
        cookieSummary: ['stale-credential'],
        hasVerification: site === 'nodeseek' || site === 'linuxdo',
        at: '2026-07-23T00:00:00.000Z'
      });

      expect(reloaded).toMatchObject({
        status: 'expired',
        lastError: `${site} expired`
      });
      expect(reloaded.currentUser).toBeUndefined();
    }
  );

  it('removes write capability and current user after confirmed expiry', () => {
    const currentUser: UserIdentity = {
      source: 'yaohuo',
      id: '7',
      username: '火友',
      displayName: '火友',
      url: 'https://yaohuo.me/bbs/userinfo.aspx?touserid=7'
    };

    const loggedIn = loadLoggedInSession(currentUser, ['sidyaohuo'], '2026-06-06T02:00:00.000Z');
    const expired = reduceSiteSessionState(loggedIn, {
      type: 'login-expired',
      message: '妖火登录已失效'
    });
    const refreshed = reduceSiteSessionState(loggedIn, {
      type: 'cookie-loaded',
      hasVerification: false,
      cookieSummary: ['sidyaohuo']
    });
    const cleared = checkedSiteSession('yaohuo', {
      cookieSummary: ['sidyaohuo'],
      hasVerification: false,
      currentUser: null
    });

    const identity = { source: 'yaohuo', id: '7', username: '火友' };
    const view = projectTestAccountSessions(createSiteSessionStates({ yaohuo: loggedIn })).yaohuo;
    expect(view.currentUser).toMatchObject(identity);
    expect(refreshed.currentUser).toMatchObject(identity);
    expect(cleared.currentUser).toBeUndefined();
    expect(expired.currentUser).toBeUndefined();
    expect(projectTestAccountSessions(createSiteSessionStates({ yaohuo: expired })).yaohuo).toMatchObject({
      status: 'expired',
      hasConfirmedAccount: false
    });
  });
});
