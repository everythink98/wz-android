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
  createAccountSessionSnapshot,
  createAccountSessionViewModel,
  confirmedNodeSeekUserId,
  reduceSiteSessionState,
  isSiteLoggedIn,
  isSiteVerificationReady,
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

  it.each(['verification-started', 'authorization-started'] as const)('ends %s when the attempt fails', (type) => {
    const pending = accountSessionSnapshotFromEvent(
      { ...createAccountSessionSnapshot('linuxdo'), handoffPending: true },
      { type }
    );
    for (const failure of ['check-failed', 'recovery-failed'] as const) {
      const ended = accountSessionSnapshotFromEvent(pending, { type: failure, message: '请重试' });
      expect(ended).toMatchObject({ isVerifying: false, handoffPending: true, lastError: '请重试' });
      expect(['verifying', 'authorizing']).not.toContain(ended.status);
      expect(accountSessionAccess(ended).hasConfirmedAccount).toBe(false);
    }
  });
  it.each([
    ['verification-required', 'verification-required'],
    ['verification-started', 'verifying'],
    ['authorization-started', 'authorizing']
  ] as const)('projects %s for an anonymous account while retaining its handoff', (type, status) => {
    const previous = { ...createAccountSessionSnapshot('linuxdo'), handoffPending: true as const };
    const next = accountSessionSnapshotFromEvent(previous, { type });
    expect(next).toMatchObject({ status, handoffPending: true, identityTrust: 'unknown' });
    expect(createAccountSessionViewModel(next)).toMatchObject({ isLoggedIn: false, hasConfirmedAccount: false });
  });

  it('retains an open handoff after a nonterminal account observation', () => {
    const previous = { ...createAccountSessionSnapshot('linuxdo'), handoffPending: true as const };
    expect(
      accountSessionSnapshotFromObservation(previous, {
        session: { ...createSiteSessionStates().linuxdo, status: 'verification-required' }
      })
    ).toMatchObject({ handoffPending: true, identityTrust: 'unknown' });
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
  });

  it('keeps workflow and recovery events on the same account snapshot without revoking confirmed identity', () => {
    const confirmed = accountSessionSnapshotFromObservation(createAccountSessionSnapshot('linuxdo'), {
      session: createLoggedInSession('linuxdo', {
        currentUser: {
          source: 'linuxdo',
          id: '7',
          username: 'bob',
          url: 'https://www.linux.do/user/7'
        }
      })
    });

    const checking = accountSessionSnapshotFromEvent(confirmed, { type: 'authorization-started' });
    expect(checking).toMatchObject({
      status: 'logged-in',
      identityTrust: 'confirmed',
      isVerifying: true,
      currentUser: { id: '7' }
    });

    const recoveryFailed = accountSessionSnapshotFromEvent(confirmed, {
      type: 'recovery-failed',
      message: '原页面恢复失败'
    });
    expect(recoveryFailed).toMatchObject({
      status: 'logged-in',
      identityTrust: 'confirmed',
      currentUser: { id: '7' },
      lastError: '原页面恢复失败'
    });

    const revoked = accountSessionSnapshotFromEvent(confirmed, { type: 'cleared' });
    expect(revoked).toMatchObject({ status: 'anonymous', identityTrust: 'none' });
    expect(revoked.currentUser).toBeUndefined();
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

  it('keeps verification and login transitions explicit', () => {
    const initial: SiteSessionState = createTestSiteSession('linuxdo', {
      status: 'verified',
      cookieSummary: ['cf_clearance'],
      lastVerifiedAt: '2026-06-06T01:00:00.000Z'
    });

    const required = reduceSiteSessionState(initial, {
      type: 'verification-required',
      message: '需要验证',
      at: '2026-06-06T01:05:00.000Z'
    });
    expect(required).toMatchObject({
      status: 'verification-required',
      isVerifying: false,
      lastError: '需要验证'
    });

    const verifying = reduceSiteSessionState(required, {
      type: 'verification-started',
      at: '2026-06-06T01:06:00.000Z'
    });
    expect(verifying).toMatchObject({
      status: 'verifying',
      isVerifying: true
    });

    const verified = checkedSiteSession('linuxdo', {
      hasVerification: true,
      cookieSummary: ['cf_clearance', '_t'],
      currentUser: testAccountUser('linuxdo'),
      at: '2026-06-06T01:07:00.000Z'
    });
    expect(verified).toMatchObject({
      status: 'logged-in',
      isVerifying: false,
      cookieSummary: ['cf_clearance', '_t'],
      lastVerifiedAt: '2026-06-06T01:07:00.000Z',
      lastError: undefined
    });
  });

  it('distinguishes verified browser access from confirmed account login', () => {
    const states = createSiteSessionStates({
      nodeseek: createTestSiteSession('nodeseek', { status: 'verified', cookieSummary: ['cf_clearance'] }),
      linuxdo: createTestSiteSession('linuxdo', { status: 'logged-in', cookieSummary: ['cf_clearance', '_t'] }),
      yaohuo: createTestSiteSession('yaohuo', { status: 'logged-in', cookieSummary: ['sidyaohuo'] })
    });

    expect(isSiteVerificationReady(states.nodeseek)).toBe(true);
    expect(isSiteLoggedIn(states.nodeseek)).toBe(false);
    expect(isSiteLoggedIn(states.linuxdo)).toBe(true);
    expect(isSiteLoggedIn(states.yaohuo)).toBe(true);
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
    expect(isSiteLoggedIn(state)).toBe(false);
    if (site === 'nodeseek') {
      expect(state.lastVerifiedAt).toBe(at);
      expect(isSiteVerificationReady(state)).toBe(true);
    } else {
      const view = projectTestAccountSessions(createSiteSessionStates({ yaohuo: state })).yaohuo;
      expect(view).toMatchObject({
        statusLabel: '未登录',
        summaryLabel: '未登录',
        isLoggedIn: false,
        hasConfirmedAccount: false
      });
    }
  });

  it('builds verified, logged-in, and expired UI labels from session status', () => {
    const viewModels = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: createTestSiteSession('nodeseek', { status: 'verified', cookieSummary: ['cf_clearance'] }),
        linuxdo: createLoggedInSession('linuxdo', { cookieSummary: ['cf_clearance', '_t'] }),
        yaohuo: createTestSiteSession('yaohuo', {
          status: 'expired',
          cookieSummary: ['sidyaohuo'],
          lastError: '妖火登录已失效'
        })
      })
    );

    for (const [site, label, isVerified, isLoggedIn, details] of [
      ['nodeseek', '已验证', true, false, { cookieSummary: ['cf_clearance'] }],
      ['linuxdo', '已登录', true, true, { cookieSummary: ['cf_clearance', '_t'] }],
      ['yaohuo', '已失效', false, false, { lastError: '妖火登录已失效' }]
    ] as const) {
      expect(viewModels[site]).toMatchObject({
        statusLabel: label,
        summaryLabel: label,
        isVerified,
        isLoggedIn,
        hasConfirmedAccount: isLoggedIn,
        ...details
      });
    }
  });

  it('uses readable account summaries instead of cookie names', () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: createLoggedInSession('nodeseek', { cookieSummary: ['session'] }),
        linuxdo: createTestSiteSession('linuxdo'),
        yaohuo: createTestSiteSession('yaohuo', { status: 'expired', cookieSummary: ['sidyaohuo'] })
      })
    );

    expect(sessions.linuxdo.summaryLabel).toBe('匿名可用');
    expect(sessions.yaohuo.summaryLabel).toBe('已失效');
    expect(
      Object.values(sessions)
        .map((item) => item.summaryLabel)
        .join(' ')
    ).not.toContain('sidyaohuo');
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
        message: '妖火登录已失效',
        at: '2026-06-06T02:03:00.000Z'
      })
    };
    const cleared = {
      ...expired,
      linuxdo: reduceSiteSessionState(expired.linuxdo, {
        type: 'cleared',
        at: '2026-06-06T02:04:00.000Z'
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
    expect(cleared.nodeseek).toBe(initial.nodeseek);
  });

  it('keeps the previous session when an account check fails', () => {
    const saved = {
      status: 'logged-in',
      cookieSummary: ['cf_clearance', '_t'],
      lastVerifiedAt: '2026-06-06T02:01:00.000Z'
    } as const;
    const initial = createTestSiteSession('linuxdo', { ...saved, cookieSummary: [...saved.cookieSummary] });
    const checked = reduceSiteSessionState(initial, { type: 'check-failed', message: '网络错误' });
    expect(checked).toMatchObject({ ...saved, lastError: '网络错误' });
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
