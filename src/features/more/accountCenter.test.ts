import {
  emptyCredentialSummaries,
  projectTestAccountSessions,
  testAccountUser
} from '../../../tests/helpers/accountSessions';
import { describe, expect, it } from 'vitest';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import { accountCenterSummary, createSiteAccountViews } from './accountCenter';

describe('account center view', () => {
  it('orders all sites and maps the primary action from session and credential state', () => {
    const credentials = emptyCredentialSummaries();
    credentials.nodeseek = { site: 'nodeseek', state: 'saved', hasCredential: true, protection: 'biometric' };
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: { site: 'nodeseek', status: 'expired', cookieSummary: [], isVerifying: false },
        linuxdo: {
          currentUser: testAccountUser('linuxdo'),
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: ['_t'],
          isVerifying: false
        },
        yaohuo: { site: 'yaohuo', status: 'verification-required', cookieSummary: [], isVerifying: false }
      })
    );

    const views = createSiteAccountViews(sessions, credentials);

    expect(views.map((view) => view.site)).toEqual(['nodeseek', 'linuxdo', 'yaohuo']);
    expect(views[0]).toMatchObject({
      primaryCommand: { type: 'open-login', site: 'nodeseek' },
      primaryLabel: '重新登录'
    });
    expect(views[1]).toMatchObject({
      isLoggedIn: true,
      primaryCommand: { type: 'open-user', user: sessions.linuxdo.currentUser },
      primaryLabel: '查看我的主页'
    });
    expect(views[2]).toMatchObject({ primaryCommand: { type: 'open-login', site: 'yaohuo' }, primaryLabel: '去验证' });
    expect(accountCenterSummary(views)).toBe('待处理 2 · 已登录 1/3');
  });

  it('opens an empty login form from each site even with protected credentials saved', () => {
    const credentials = emptyCredentialSummaries();
    for (const site of ['nodeseek', 'linuxdo', 'yaohuo'] as const) {
      credentials[site] = { site, state: 'saved', hasCredential: true, protection: 'biometric' };
    }
    const sessions = projectTestAccountSessions(createSiteSessionStates());
    for (const view of createSiteAccountViews(sessions, credentials)) {
      expect(view.primaryCommand).toEqual({ type: 'open-login', site: view.site });
      expect(view.primaryLabel).toBe('登录');
    }
  });

  it('shows only the login count when no accounts require attention', () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          currentUser: testAccountUser('nodeseek'),
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          isVerifying: false
        },
        linuxdo: {
          currentUser: testAccountUser('linuxdo'),
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: ['_t'],
          isVerifying: false
        },
        yaohuo: {
          currentUser: testAccountUser('yaohuo'),
          site: 'yaohuo',
          status: 'logged-in',
          cookieSummary: ['ASP.NET_SessionId'],
          isVerifying: false
        }
      })
    );

    expect(accountCenterSummary(createSiteAccountViews(sessions, emptyCredentialSummaries()))).toBe('已登录 3/3');
  });

  it('opens the identified linux.do account profile after login', () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: {
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: false,
          currentUser: {
            source: 'linuxdo',
            id: 'alice',
            username: 'alice',
            displayName: 'Alice',
            url: ''
          }
        }
      })
    );

    expect(
      createSiteAccountViews(sessions, emptyCredentialSummaries()).find((view) => view.site === 'linuxdo')
    ).toMatchObject({
      primaryCommand: { type: 'open-user', user: sessions.linuxdo.currentUser },
      primaryLabel: '查看我的主页'
    });
  });

  it('keeps invalidated login information visible and actionable', () => {
    const credentials = emptyCredentialSummaries();
    credentials.nodeseek = {
      site: 'nodeseek',
      state: 'invalidated',
      hasCredential: false,
      protection: null
    };
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          currentUser: testAccountUser('nodeseek'),
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          isVerifying: false
        },
        linuxdo: {
          currentUser: testAccountUser('linuxdo'),
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: ['_t'],
          isVerifying: false
        },
        yaohuo: {
          currentUser: testAccountUser('yaohuo'),
          site: 'yaohuo',
          status: 'logged-in',
          cookieSummary: ['ASP.NET_SessionId'],
          isVerifying: false
        }
      })
    );
    const views = createSiteAccountViews(sessions, credentials);

    expect(views[0].credential.state).toBe('invalidated');
    expect(accountCenterSummary(views)).toBe('待处理 1 · 已登录 3/3');
  });

  it('opens an identified logged-in account profile', () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          isVerifying: false,
          currentUser: {
            source: 'nodeseek',
            id: '7',
            username: 'alice',
            url: 'https://www.nodeseek.com/space/7'
          }
        }
      })
    );

    expect(createSiteAccountViews(sessions, emptyCredentialSummaries())[0]).toMatchObject({
      identityLabel: 'alice',
      primaryCommand: { type: 'open-user', user: sessions.nodeseek.currentUser },
      primaryLabel: '查看我的主页'
    });
  });

  it('keeps a last-known profile while counting terminal unknown as awaiting reconciliation', () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          isVerifying: false,
          currentUser: {
            source: 'nodeseek',
            id: '7',
            username: 'alice',
            url: 'https://www.nodeseek.com/space/7'
          }
        }
      })
    );
    sessions.nodeseek = {
      ...sessions.nodeseek,
      canWrite: false,
      identityTrust: 'unknown',
      summaryLabel: '本次核对失败，可重试'
    };

    const views = createSiteAccountViews(sessions, emptyCredentialSummaries());

    expect(views[0]).toMatchObject({
      identityTrust: 'unknown',
      identityLabel: 'alice',
      needsAttention: true,
      primaryCommand: { type: 'open-user', user: sessions.nodeseek.currentUser },
      user: { id: '7' }
    });
    expect(accountCenterSummary(views)).toBe('待处理 1 · 已登录 0/3');
  });

  it('derives account summary denominators from the enabled account capability subset', () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: {
          currentUser: testAccountUser('linuxdo'),
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: ['_t'],
          isVerifying: false
        }
      })
    );
    const enabledViews = createSiteAccountViews(sessions, emptyCredentialSummaries()).filter((view) =>
      ['linuxdo', 'yaohuo'].includes(view.site)
    );

    expect(accountCenterSummary(enabledViews)).toBe('已登录 1/2');
  });

  it('uses the NodeSeek web user id only while the canonical session is logged in', () => {
    const loggedIn = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          currentUser: { ...testAccountUser('nodeseek'), id: '48872', username: '' },
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          isVerifying: false
        }
      })
    );
    const expired = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: { site: 'nodeseek', status: 'expired', cookieSummary: ['session'], isVerifying: false }
      })
    );

    expect(createSiteAccountViews(loggedIn, emptyCredentialSummaries(), 48872)[0].identityLabel).toBe('用户 48872');
    expect(createSiteAccountViews(expired, emptyCredentialSummaries(), 48872)[0].identityLabel).toBe('已失效');
  });
});
