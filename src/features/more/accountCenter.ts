import { sourceLabel } from '@/domain/forum/presentation';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { CredentialSummaries, CredentialProtection } from '@/platform/storage/credentialVault';
import { sessionSources } from '@/domain/forum/sourceCatalog';
import type { IdentityTrust, SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { UserIdentity } from '@/domain/forum/models';

type SiteAccountCredentialView = {
  state: 'missing' | 'invalidated' | 'saved';
  hasCredential: boolean;
  protection: CredentialProtection | null;
};

export type SiteAccountView = {
  site: SessionSite;
  label: string;
  identityLabel: string;
  statusLabel: string;
  credential: SiteAccountCredentialView;
  isLoggedIn: boolean;
  identityTrust: IdentityTrust;
  primaryCommand: Extract<
    AccountCenterCommand,
    { type: 'open-user' | 'open-login' | 'check-site' | 'verify-site' | 'open-linuxdo-verification' }
  > | null;
  primaryLabel: string;
  needsAttention: boolean;
  user?: UserIdentity;
};

export function primaryActionFor(
  site: SessionSite,
  view: SiteSessionViewModels[SessionSite]
): Pick<SiteAccountView, 'primaryCommand' | 'primaryLabel'> {
  if (view.loggingOut) return { primaryCommand: null, primaryLabel: '退出中' };
  if (view.status === 'authorizing') return { primaryCommand: null, primaryLabel: '授权中' };
  if (view.status === 'verifying' || view.isVerifying) return { primaryCommand: null, primaryLabel: '核对中' };
  if (view.restoreFailed) return { primaryCommand: { type: 'check-site', site }, primaryLabel: '重试读取' };
  if (view.logoutPending) return { primaryCommand: { type: 'check-site', site }, primaryLabel: '核对退出结果' };
  if (view.status === 'verification-required') {
    return {
      primaryCommand: site === 'linuxdo' ? { type: 'open-linuxdo-verification' } : { type: 'verify-site', site },
      primaryLabel: '去验证'
    };
  }
  if (view.identityTrust === 'unknown' && (view.currentUser || view.lastError)) {
    return { primaryCommand: { type: 'check-site', site }, primaryLabel: '核对账号' };
  }
  if (view.isLoggedIn) {
    return view.currentUser
      ? { primaryCommand: { type: 'open-user', user: view.currentUser }, primaryLabel: '查看我的主页' }
      : { primaryCommand: null, primaryLabel: '已登录' };
  }
  const loginLabel = view.status === 'expired' ? '重新登录' : view.status === 'verified' ? '继续登录' : '登录';
  return { primaryCommand: { type: 'open-login', site }, primaryLabel: loginLabel };
}

export function createSiteAccountViews(
  sessions: SiteSessionViewModels,
  credentials: CredentialSummaries,
  nodeSeekUserId: number | null = null
): SiteAccountView[] {
  return sessionSources.map((site) => {
    const session = sessions[site];
    const credential: SiteAccountCredentialView = credentials[site];
    const user = session.currentUser;
    const identityLabel =
      user?.displayName ||
      user?.username ||
      (site === 'nodeseek' && session.isLoggedIn && nodeSeekUserId ? `用户 ${nodeSeekUserId}` : '') ||
      (session.isLoggedIn ? '身份未识别' : session.summaryLabel);
    const needsReconcile = session.identityTrust === 'unknown';
    return {
      site,
      label: sourceLabel(site),
      identityLabel,
      statusLabel: session.summaryLabel,
      credential,
      isLoggedIn: session.isLoggedIn,
      identityTrust: session.identityTrust,
      ...primaryActionFor(site, session),
      needsAttention:
        needsReconcile ||
        credential.state === 'invalidated' ||
        session.status === 'expired' ||
        session.status === 'verification-required',
      ...(user ? { user } : {})
    };
  });
}

export function accountCenterSummary(views: SiteAccountView[]) {
  const needsAttention = views.filter((view) => view.needsAttention).length;
  const loggedIn = views.filter((view) => view.isLoggedIn && view.identityTrust === 'confirmed').length;
  return `${needsAttention ? `待处理 ${needsAttention} · ` : ''}已登录 ${loggedIn}/${views.length}`;
}
