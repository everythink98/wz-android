import type { SessionSource } from '@/domain/forum/sourceCatalog';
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

export type SiteSessionViewModel = {
  site: SessionSite;
  status: SiteSessionStatus;
  statusLabel: string;
  summaryLabel: string;
  cookieSummary: string[];
  isLoggedIn: boolean;
  isVerifying: boolean;
  hasConfirmedAccount: boolean;
  localRestorePending?: true;
  restoredAccountPending?: true;
  handoffPending?: true;
  loggingOut?: true;
  restoreFailed?: true;
  logoutPending?: true;
  identityTrust: IdentityTrust;
  currentUser?: UserIdentity;
  lastVerifiedAt?: string;
  lastError?: string;
};
export type SiteSessionViewModels = Record<SessionSite, SiteSessionViewModel>;

type CookieObservation = { cookieSummary: string[]; hasVerification: boolean; at?: string };

export type SiteSessionEvent =
  | ({ type: 'cookie-loaded' } & CookieObservation)
  | { type: 'verification-required'; message?: string }
  | { type: 'verification-started' }
  | { type: 'login-expired'; message?: string }
  | { type: 'check-failed'; message: string }
  | { type: 'recovery-failed'; message: string }
  | { type: 'cleared' };
export type ScopedSiteSessionEvent = SiteSessionEvent & { site: SessionSite };

function cleanCookieSummary(cookieSummary: string[] = []) {
  return cookieSummary.map((item) => item.trim()).filter(Boolean);
}

function anonymousSession(site: SessionSite): SiteSessionState {
  return { site, status: 'anonymous', cookieSummary: [], isVerifying: false };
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

export function accountUserIdentityKey(site: SessionSite, userId: string) {
  return `${site}:${userId.trim()}`;
}

// A stable owner for drafts and caches. Access still requires a confirmed session.
export function accountSessionIdentityKey(session: Pick<SiteSessionState, 'currentUser' | 'site' | 'status'>) {
  return hasValidAccountUser(session)
    ? accountUserIdentityKey(session.site, session.currentUser!.id)
    : `${session.site}:anonymous`;
}

export function confirmedAccountIdentityKey(view: SiteSessionViewModel) {
  if (!view.hasConfirmedAccount || view.identityTrust !== 'confirmed' || !hasValidAccountUser(view)) return undefined;
  return accountSessionIdentityKey(view);
}

export type AccountSessionAccessInput = Pick<
  AccountSessionSnapshot,
  'site' | 'status' | 'identityTrust' | 'currentUser' | 'handoffPending' | 'logoutPending' | 'restoreFailed'
>;

function hasAccountCandidate(snapshot: AccountSessionAccessInput) {
  return (
    !snapshot.restoreFailed &&
    !snapshot.handoffPending &&
    !snapshot.logoutPending &&
    snapshot.identityTrust !== 'none' &&
    hasValidAccountUser(snapshot)
  );
}

export type AccountCheckAction = 'initial' | 'retry';

// Unknown identity also blocks notification opt-in when there is no saved user to probe.
export function accountCheck(session?: AccountSessionSnapshot & { loggingOut?: true }) {
  const required = session?.identityTrust === 'unknown';
  const candidate = required && !session.loggingOut && hasAccountCandidate(session);
  const action: AccountCheckAction | undefined = candidate ? (session.lastError ? 'retry' : 'initial') : undefined;
  return { required, checking: required && session.isVerifying, action } as const;
}

// Only authorizes an identity probe. Reading or delivering notifications requires its matching result.
export function notificationCandidateCurrent(snapshot: AccountSessionAccessInput, identityKey: string) {
  return hasAccountCandidate(snapshot) && accountSessionIdentityKey(snapshot) === identityKey;
}

export function accountSessionAccess(snapshot: AccountSessionAccessInput) {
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
    hasConfirmedAccount: authenticated && identityTrust === 'confirmed'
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
    const knownName = previousUser?.displayName || previousUser?.username;
    snapshot = { ...session, identityTrust: 'confirmed' };
    if (
      user &&
      previousUser &&
      session.site === 'yaohuo' &&
      hasAccountCandidate(previous) &&
      user.id === previousUser.id &&
      user.username === user.id &&
      (!user.displayName || user.displayName === user.id) &&
      knownName &&
      knownName !== user.id
    ) {
      snapshot.currentUser = {
        ...user,
        username: previous.identityTrust === 'confirmed' ? previousUser.username : user.username,
        displayName: knownName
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
  if (event.type === 'verification-started') {
    const stage = previous.status === 'logged-in' ? previous : reduceSiteSessionState(previous, event);
    return { ...stage, identityTrust: previous.identityTrust, isVerifying: true, lastError: undefined };
  }
  if (event.type === 'verification-required' || event.type === 'check-failed' || event.type === 'recovery-failed') {
    return {
      ...reduceSiteSessionState(previous, event),
      identityTrust: event.type === 'check-failed' ? 'unknown' : previous.identityTrust
    };
  }
  if (event.type === 'cookie-loaded') {
    return {
      ...stateWithObservedCredentials(previous, event),
      identityTrust: previous.identityTrust
    };
  }
  const { logoutPending: _logoutPending, ...siteState } = previous;
  const session = reduceSiteSessionState(siteState, event);
  return accountSessionSnapshotFromObservation(previous, { session });
}

export function checkedSiteSession(
  site: SessionSite,
  { cookieSummary, hasVerification, currentUser, at }: CookieObservation & { currentUser: UserIdentity | null }
): SiteSessionState {
  const status = currentUser !== null ? 'logged-in' : hasVerification ? 'verified' : 'anonymous';
  return {
    ...anonymousSession(site),
    status,
    cookieSummary: cleanCookieSummary(cookieSummary),
    currentUser: currentUserForSite(site, currentUser),
    lastVerifiedAt: status === 'anonymous' ? undefined : (at ?? new Date().toISOString()),
    lastError: undefined
  };
}

export function expiredSiteSession(site: SessionSite) {
  return reduceSiteSessionState(anonymousSession(site), { type: 'login-expired', message: '登录状态已失效' });
}

function currentUserForSite(site: SessionSite, currentUser: UserIdentity | null) {
  if (!currentUser || currentUser.source !== site || !currentUser.id || !currentUser.username) {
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

function stateWithObservedCredentials(state: SiteSessionState, observation: CookieObservation) {
  const cookieSummary = cleanCookieSummary(observation.cookieSummary);
  if (state.status !== 'anonymous' && state.status !== 'verified') return { ...state, cookieSummary };
  const verified = observation.hasVerification;
  return {
    ...state,
    cookieSummary,
    status: verified ? ('verified' as const) : ('anonymous' as const),
    lastVerifiedAt: verified ? (observation.at ?? state.lastVerifiedAt) : state.lastVerifiedAt
  };
}

export function reduceSiteSessionState(state: SiteSessionState, event: SiteSessionEvent): SiteSessionState {
  if (event.type === 'cookie-loaded') return stateWithObservedCredentials(state, event);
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

const statusLabels: Record<SiteSessionStatus, string> = {
  anonymous: '未登录',
  verified: '已验证',
  'logged-in': '已登录',
  'verification-required': '需要验证',
  verifying: '验证中',
  authorizing: '授权中',
  expired: '登录已失效'
};

export function createAccountSessionViewModel(snapshot: AccountSessionSnapshot): SiteSessionViewModel {
  const access = accountSessionAccess(snapshot);
  const { status, logoutPending } = snapshot;
  const statusLabel = Object.hasOwn(statusLabels, status) ? statusLabels[status] : statusLabels.anonymous;
  let summaryLabel = statusLabel;
  if (logoutPending) summaryLabel = '退出待确认';
  else if (access.identityTrust === 'unknown') summaryLabel = snapshot.lastError ? '暂时无法确认' : '账号状态尚未核对';
  else if (status === 'anonymous' && snapshot.site === 'linuxdo') summaryLabel = '匿名可用';
  else if (status === 'verification-required' && snapshot.lastError) summaryLabel = snapshot.lastError;

  const view: SiteSessionViewModel = {
    site: snapshot.site,
    status,
    statusLabel,
    summaryLabel,
    cookieSummary: snapshot.cookieSummary,
    isLoggedIn: status === 'logged-in',
    isVerifying: snapshot.isVerifying,
    hasConfirmedAccount: access.hasConfirmedAccount,
    identityTrust: access.identityTrust
  };
  if (snapshot.currentUser) view.currentUser = snapshot.currentUser;
  if (snapshot.lastVerifiedAt) view.lastVerifiedAt = snapshot.lastVerifiedAt;
  if (snapshot.lastError) view.lastError = snapshot.lastError;
  if (snapshot.handoffPending) view.handoffPending = true;
  if (logoutPending) view.logoutPending = true;
  return snapshot.restoreFailed
    ? { ...view, restoreFailed: true, summaryLabel: snapshot.isVerifying ? '正在读取本地账号' : '本地账号读取失败' }
    : view;
}

export function confirmedNodeSeekUserId(state: SiteSessionViewModel) {
  if (state.site !== 'nodeseek' || !confirmedAccountIdentityKey(state)) return null;
  const id = Number(state.currentUser?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
