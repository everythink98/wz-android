import type { CredentialSummaries } from '@/platform/storage/credentialVault';
import { sessionSources } from '@/domain/forum/sourceCatalog';
import {
  accountSessionSnapshotFromObservation,
  checkedSiteSession,
  createAccountSessionSnapshot,
  createAccountSessionViewModel,
  type AccountSessionSnapshot,
  type SiteSessionState,
  type SiteSessionViewModel,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import type { UserIdentity, UserProfile } from '@/domain/forum/models';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { ReadGateway } from '@/sources/readGateway';

export type SiteSessionStates = Record<SiteSessionState['site'], SiteSessionState>;

export function yaohuoIdentityUnavailable() {
  return Object.assign(new Error('登录状态核对失败，请重试'), {
    kind: 'ordinary' as const,
    reason: 'identity-unavailable',
    retryable: true,
    source: 'yaohuo' as const
  });
}

export function yaohuoLoginRequired() {
  return Object.assign(new Error('请先登录该内容源'), {
    kind: 'login-required' as const,
    loginRequired: true,
    reason: 'login-required',
    source: 'yaohuo' as const
  });
}

export function yaohuoIdentityError(pending: boolean, identityTrust: SessionRuntimeSnapshot['identityTrust']) {
  const reason = pending ? 'identity-pending' : identityTrust === 'unknown' ? 'identity-unavailable' : 'login-required';
  return Object.assign(new Error(reason), {
    kind: reason === 'login-required' ? 'login-required' : 'ordinary',
    reason,
    source: 'yaohuo'
  });
}
export function createSessionRuntimeSnapshot(
  source: SessionRuntimeSnapshot['source'],
  overrides: Partial<SessionRuntimeSnapshot> = {}
): SessionRuntimeSnapshot {
  return {
    source,
    authenticated: false,
    sessionTransitionPending: false,
    identityKey: `${source}:anonymous`,
    identityTrust: 'unknown',
    sessionEpoch: 1,
    sourceEnabled: true,
    ...overrides
  };
}

export function confirmedSessionSnapshot(
  source: SessionRuntimeSnapshot['source'],
  identityKey: string,
  sessionEpoch: number
) {
  return createSessionRuntimeSnapshot(source, {
    authenticated: true,
    identityTrust: 'confirmed',
    identityKey,
    sessionEpoch
  });
}

export function authenticatedReadPlan(cacheScope = 'authenticated:0'): ReadGateway['getReadPlan'] {
  return (source, operation) => ({
    source,
    operation,
    state: 'ready',
    lane: 'authenticated',
    sessionEpoch: 0,
    transport: 'managed-session',
    cacheScope
  });
}

export function testAccountUser(source: keyof SiteSessionStates): UserProfile {
  return { source, id: '123', username: 'fixture-user', url: `https://account.invalid/${source}/123`, topics: [] };
}

export function createTestSiteSession(
  site: keyof SiteSessionStates,
  overrides: Partial<SiteSessionState> = {}
): SiteSessionState {
  return {
    site,
    status: 'anonymous',
    cookieSummary: [],
    isVerifying: false,
    ...overrides
  };
}

export function testAccountSnapshot(
  site: SiteSessionState['site'],
  identityTrust: AccountSessionSnapshot['identityTrust'],
  fields: Partial<SiteSessionState> = {}
): AccountSessionSnapshot {
  return { ...createTestSiteSession(site, fields), identityTrust };
}

export function checkedAccountSnapshot(
  site: SiteSessionState['site'],
  currentUser: UserIdentity,
  cookieSummary: string[] = []
) {
  const session = checkedSiteSession(site, { cookieSummary, hasVerification: false, currentUser });
  return accountSessionSnapshotFromObservation(createAccountSessionSnapshot(site), { session });
}

export function createLoggedInSession<S extends keyof SiteSessionStates>(
  site: S,
  {
    currentUser = testAccountUser(site),
    cookieSummary = [],
    isVerifying = false
  }: Partial<Pick<SiteSessionState, 'currentUser' | 'cookieSummary' | 'isVerifying'>> = {}
) {
  return { site, status: 'logged-in' as const, currentUser, cookieSummary, isVerifying };
}

export function createSiteSessionStates(states?: Partial<SiteSessionStates>): SiteSessionStates {
  const sessions = {} as SiteSessionStates;
  for (const site of sessionSources) sessions[site] = states?.[site] || createTestSiteSession(site);
  return sessions;
}

export function createTestSiteSessionViewModel(
  site: keyof SiteSessionStates,
  overrides: Partial<SiteSessionViewModel> = {}
): SiteSessionViewModel {
  const base = createAccountSessionViewModel(
    accountSessionSnapshotFromObservation(createAccountSessionSnapshot(site), {
      session: createTestSiteSession(site, {
        status: overrides.status ?? 'anonymous',
        cookieSummary: overrides.cookieSummary ?? [],
        isVerifying: overrides.isVerifying ?? false,
        currentUser: overrides.currentUser,
        lastVerifiedAt: overrides.lastVerifiedAt,
        lastError: overrides.lastError
      })
    })
  );
  return { ...base, ...overrides };
}

export function projectTestAccountSessions(states: SiteSessionStates): SiteSessionViewModels {
  const project = (site: keyof SiteSessionStates) =>
    createAccountSessionViewModel(
      accountSessionSnapshotFromObservation(createAccountSessionSnapshot(site), { session: states[site] })
    );
  return { nodeseek: project('nodeseek'), linuxdo: project('linuxdo'), yaohuo: project('yaohuo') };
}

export function emptyCredentialSummaries(): CredentialSummaries {
  return {
    nodeseek: { site: 'nodeseek', state: 'missing', hasCredential: false, protection: null },
    linuxdo: { site: 'linuxdo', state: 'missing', hasCredential: false, protection: null },
    yaohuo: { site: 'yaohuo', state: 'missing', hasCredential: false, protection: null }
  };
}
