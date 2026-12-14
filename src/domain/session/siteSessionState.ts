import { sessionSources, type SessionSource } from '@/domain/forum/sourceCatalog';
import type { NodeSeekAccountOverview } from '@/domain/forum/accountData';
import type { UserIdentity } from '@/domain/forum/models';

export type SessionSite = SessionSource;
export type IdentityTrust = 'confirmed' | 'unknown' | 'none';
export type SiteSessionStatus =
  'anonymous' | 'verified' | 'logged-in' | 'verification-required' | 'verifying' | 'authorizing' | 'expired';

export type SiteSessionState = {
  site: SessionSite;
  status: SiteSessionStatus;
  cookieSummary: string[];
  isVerifying: boolean;
  currentUser?: UserIdentity;
  lastVerifiedAt?: string;
  lastError?: string;
};

export type AccountStatusObservation = {
  nodeSeekHomepage?: NodeSeekAccountOverview;
  failed?: boolean;
  session: SiteSessionState;
};

export type AccountSessionSnapshot = SiteSessionState & {
  restoreFailed?: true;
  identityTrust: IdentityTrust;
  handoffPending?: true;
  logoutPending?: true;
};

export type SiteSessionStates = Record<SessionSite, SiteSessionState>;
export type SiteSessionViewModel = {
  site: SessionSite;
  status: SiteSessionStatus;
  statusLabel: string;
  summaryLabel: string;
  cookieSummary: string[];
  isVerified: boolean;
  isLoggedIn: boolean;
  isVerifying: boolean;
  canWrite: boolean;
  loggingOut?: true;
  restoreFailed?: true;
  logoutPending?: true;
  identityTrust: IdentityTrust;
  currentUser?: UserIdentity;
  lastVerifiedAt?: string;
  lastError?: string;
};
export type SiteSessionViewModels = Record<SessionSite, SiteSessionViewModel>;

type SessionFacts = {
  cookieSummary?: string[];
  hasVerification?: boolean;
  loggedIn?: boolean;
  currentUser?: UserIdentity | null;
  at?: string;
};

export type SiteSessionEvent =
  | ({ type: 'cookie-loaded' } & SessionFacts)
  | ({ type: 'session-updated' } & SessionFacts)
  | { type: 'verification-required'; message?: string; at?: string }
  | { type: 'verification-started'; at?: string }
  | { type: 'authorization-started'; at?: string }
  | { type: 'login-expired'; message?: string; at?: string }
  | { type: 'check-failed'; message: string; at?: string }
  | { type: 'recovery-failed'; message: string; at?: string }
  | { type: 'cleared'; at?: string };
export type ScopedSiteSessionEvent = SiteSessionEvent & { site: SessionSite };

export function siteSessionIdentityKey(session: Pick<SiteSessionState, 'currentUser' | 'site' | 'status'>) {
  return session.status === 'logged-in' && session.currentUser?.id
    ? `${session.site}:${session.currentUser.id}`
    : `${session.site}:anonymous`;
}

function cleanCookieSummary(cookieSummary: string[] = []) {
  return cookieSummary.map((item) => item.trim()).filter(Boolean);
}

function anonymousSession(site: SessionSite): SiteSessionState {
  return { site, status: 'anonymous', cookieSummary: [], isVerifying: false };
}

export function createSiteSessionStates(states?: Partial<SiteSessionStates>): SiteSessionStates {
  const sessions = {} as SiteSessionStates;
  for (const site of sessionSources) sessions[site] = states?.[site] || anonymousSession(site);
  return sessions;
}

export function createAccountSessionSnapshot(site: SessionSite): AccountSessionSnapshot {
  return { ...anonymousSession(site), identityTrust: 'unknown' };
}

function hasValidAccountUser(session: Pick<SiteSessionState, 'currentUser' | 'site' | 'status'>) {
  return Boolean(
    session.status === 'logged-in' &&
    session.currentUser?.source === session.site &&
    typeof session.currentUser.id === 'string' &&
    session.currentUser.id.trim()
  );
}

export function accountSessionIdentityKey(session: Pick<AccountSessionSnapshot, 'currentUser' | 'site' | 'status'>) {
  return hasValidAccountUser(session)
    ? `${session.site}:${session.currentUser!.id.trim()}`
    : `${session.site}:anonymous`;
}

export function accountSessionAccess(snapshot: AccountSessionSnapshot) {
  const identityKey = accountSessionIdentityKey(snapshot);
  const authenticated = identityKey !== `${snapshot.site}:anonymous`;
  const identityTrust =
    snapshot.restoreFailed ||
    snapshot.handoffPending ||
    snapshot.logoutPending ||
    (snapshot.identityTrust === 'confirmed' && !authenticated) ||
    (snapshot.identityTrust === 'none' && authenticated)
      ? ('unknown' as const)
      : snapshot.identityTrust;
  return {
    authenticated,
    identityKey,
    identityTrust,
    canWrite: authenticated && identityTrust === 'confirmed'
  };
}

export function accountSessionSnapshotFromObservation(
  previous: AccountSessionSnapshot,
  observation: AccountStatusObservation
): AccountSessionSnapshot {
  const session = observation.session;
  if (session.site !== previous.site || (session.status === 'logged-in' && !hasValidAccountUser(session))) {
    return accountSessionSnapshotFromEvent(previous, {
      type: 'check-failed',
      message: session.lastError || '账号状态缺少有效的当前用户'
    });
  }
  let snapshot: AccountSessionSnapshot;
  if (session.status === 'logged-in') {
    const user = session.currentUser;
    const previousUser = previous.currentUser;
    const knownName =
      user &&
      previousUser &&
      session.site === 'yaohuo' &&
      previous.identityTrust === 'confirmed' &&
      user.id === previousUser.id &&
      user.username === user.id &&
      previousUser.username !== user.id;
    snapshot = { ...session, identityTrust: 'confirmed' };
    if (knownName) {
      snapshot.currentUser = {
        ...user,
        username: previousUser.username,
        displayName: previousUser.displayName || previousUser.username
      };
    }
  } else if (session.status === 'anonymous' || session.status === 'verified' || session.status === 'expired') {
    snapshot = { ...session, currentUser: undefined, identityTrust: 'none' };
  } else {
    snapshot = { ...session, identityTrust: 'unknown' };
  }
  if (previous.handoffPending) snapshot.handoffPending = true;
  return snapshot;
}

export function accountSessionSnapshotFromEvent(
  previous: AccountSessionSnapshot,
  event: SiteSessionEvent
): AccountSessionSnapshot {
  if (event.type === 'authorization-started' || event.type === 'verification-started') {
    const stage = previous.status === 'logged-in' ? previous : reduceSiteSessionState(previous, event);
    return { ...stage, identityTrust: previous.identityTrust, isVerifying: true, lastError: undefined };
  }
  if (event.type === 'verification-required' || event.type === 'check-failed' || event.type === 'recovery-failed') {
    return {
      ...reduceSiteSessionState(previous, event),
      identityTrust: event.type === 'check-failed' ? 'unknown' : previous.identityTrust
    };
  }
  if ((event.type === 'cookie-loaded' || event.type === 'session-updated') && event.loggedIn === undefined) {
    return {
      ...stateWithObservedCredentials(previous, event),
      identityTrust: previous.identityTrust
    };
  }
  const { logoutPending: _logoutPending, ...siteState } = previous;
  const session = reduceSiteSessionState(siteState, event);
  return accountSessionSnapshotFromObservation(previous, { session });
}

export function siteSessionStateFromEvents(site: SessionSite, events: SiteSessionEvent[]) {
  return events.reduce<SiteSessionState>(reduceSiteSessionState, anonymousSession(site));
}

function currentUserForSite(site: SessionSite, currentUser: UserIdentity | null | undefined, loggedIn?: boolean) {
  if (!loggedIn || !currentUser || currentUser.source !== site || !currentUser.id || !currentUser.username) {
    return undefined;
  }
  return {
    source: currentUser.source,
    id: currentUser.id,
    username: currentUser.username,
    displayName: currentUser.displayName,
    avatar: currentUser.avatar,
    url: currentUser.url,
    levelLabel: currentUser.levelLabel
  };
}

function stateWithCookieFacts(state: SiteSessionState, event: SessionFacts) {
  const { cookieSummary, hasVerification, loggedIn = false, currentUser, at } = event;
  const nextCookieSummary = cleanCookieSummary(cookieSummary || state.cookieSummary);
  const status: SiteSessionStatus = loggedIn
    ? 'logged-in'
    : state.status === 'expired'
      ? 'expired'
      : (hasVerification ?? nextCookieSummary.length > 0)
        ? 'verified'
        : 'anonymous';
  const currentUserProvided = Object.prototype.hasOwnProperty.call(event, 'currentUser');
  const nextCurrentUser = currentUserProvided
    ? currentUserForSite(state.site, currentUser, loggedIn)
    : loggedIn
      ? state.currentUser
      : undefined;
  return {
    ...state,
    status,
    cookieSummary: nextCookieSummary,
    isVerifying: false,
    currentUser: nextCurrentUser,
    lastVerifiedAt: status === 'anonymous' || status === 'expired' ? state.lastVerifiedAt : at || state.lastVerifiedAt,
    lastError: status === 'expired' ? state.lastError : undefined
  };
}

function stateWithObservedCredentials(state: SiteSessionState, event: SessionFacts) {
  if (state.status !== 'anonymous' && state.status !== 'verified') {
    return {
      ...state,
      cookieSummary: cleanCookieSummary(event.cookieSummary || state.cookieSummary)
    };
  }
  return stateWithCookieFacts(state, event);
}

export function reduceSiteSessionState(state: SiteSessionState, event: SiteSessionEvent): SiteSessionState {
  if (event.type === 'cookie-loaded' && event.loggedIn === undefined) {
    return stateWithObservedCredentials(state, event);
  }
  if (event.type === 'cookie-loaded' || event.type === 'session-updated') {
    return stateWithCookieFacts(state, event);
  }
  if (event.type === 'verification-required' || event.type === 'verification-started') {
    const isVerifying = event.type === 'verification-started';
    const next = { ...state, isVerifying };
    if (state.status !== 'logged-in') {
      next.status = isVerifying ? 'verifying' : 'verification-required';
      next.currentUser = undefined;
    }
    if (!isVerifying && event.message) next.lastError = event.message;
    return next;
  }
  if (event.type === 'authorization-started') {
    return {
      ...state,
      status: 'authorizing',
      isVerifying: true,
      currentUser: undefined,
      lastError: undefined
    };
  }
  if (event.type === 'login-expired') {
    const expired: SiteSessionState = { ...state, status: 'expired', isVerifying: false, currentUser: undefined };
    if (event.message) expired.lastError = event.message;
    return expired;
  }
  if (event.type === 'check-failed' || event.type === 'recovery-failed') {
    return {
      ...state,
      status:
        state.status === 'verifying'
          ? 'verification-required'
          : state.status === 'authorizing'
            ? 'anonymous'
            : state.status,
      isVerifying: false,
      lastError: event.message
    };
  }
  return anonymousSession(state.site);
}

export function isSiteVerificationReady(state: SiteSessionState) {
  return state.status === 'verified' || state.status === 'logged-in';
}

export function isSiteLoggedIn(state: SiteSessionState) {
  return state.status === 'logged-in';
}

const statusLabels: Record<SiteSessionStatus, string> = {
  anonymous: '未登录',
  verified: '已验证',
  'logged-in': '已登录',
  'verification-required': '需要验证',
  verifying: '验证中',
  authorizing: '授权中',
  expired: '已失效'
};

function sessionViewModel(
  state: SiteSessionState,
  access?: ReturnType<typeof accountSessionAccess>,
  logoutPending?: true
): SiteSessionViewModel {
  const { status } = state;
  const isLoggedIn = isSiteLoggedIn(state);
  const statusLabel = Object.hasOwn(statusLabels, status) ? statusLabels[status] : statusLabels.anonymous;
  let summaryLabel = statusLabel;
  if (logoutPending) summaryLabel = '退出待确认';
  else if (access?.identityTrust === 'unknown')
    summaryLabel = state.lastError ? '本次核对失败，可重试' : '账号状态尚未核对';
  else if (status === 'anonymous' && state.site === 'linuxdo') summaryLabel = '匿名可用';
  else if (status === 'verification-required' && state.lastError) summaryLabel = state.lastError;

  const view: SiteSessionViewModel = {
    site: state.site,
    status,
    statusLabel,
    summaryLabel,
    cookieSummary: state.cookieSummary,
    isVerified: isSiteVerificationReady(state),
    isLoggedIn,
    isVerifying: state.isVerifying,
    canWrite: access ? access.canWrite : isLoggedIn,
    identityTrust: access ? access.identityTrust : isLoggedIn ? 'confirmed' : 'none'
  };
  if (state.currentUser) view.currentUser = state.currentUser;
  if (state.lastVerifiedAt) view.lastVerifiedAt = state.lastVerifiedAt;
  if (state.lastError) view.lastError = state.lastError;
  if (logoutPending) view.logoutPending = true;
  return view;
}

export function createSiteSessionViewModel(state: SiteSessionState): SiteSessionViewModel {
  return sessionViewModel(state);
}

export function createAccountSessionViewModel(snapshot: AccountSessionSnapshot): SiteSessionViewModel {
  const view = sessionViewModel(snapshot, accountSessionAccess(snapshot), snapshot.logoutPending);
  return snapshot.restoreFailed
    ? { ...view, restoreFailed: true, summaryLabel: snapshot.isVerifying ? '正在读取本地账号' : '本地账号读取失败' }
    : view;
}

export function nodeSeekUserIdForSession(state: SiteSessionViewModel) {
  if (!state.isLoggedIn) {
    return null;
  }
  const currentUserId = Number(state.currentUser?.id);
  return Number.isInteger(currentUserId) && currentUserId > 0 ? currentUserId : null;
}
