import type { SessionSite } from '@/domain/session/siteSessionState';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { useAccountCredentialController } from './useAccountCredentialController';
import type { useAccountVerification } from './useAccountVerification';
import { isVerificationRequiredResult } from './useAccountReconciliation';

type Credentials = ReturnType<typeof useAccountCredentialController>;

export function useAccountCenterCommands({
  notify,
  credentials,
  openLogin,
  openUser,
  logout,
  refresh,
  getActiveLogin,
  activeVerification,
  authSurfaceBlockReason,
  openVerificationPage,
  checkSiteAccount,
  offerAccountVerification,
  notifyIfLoggingOut,
  isSiteRestoreFailed,
  retrySiteRestore,
  getCheckOrigin
}: {
  notify: (message: string) => void;
  credentials: Pick<Credentials, 'writeCredential' | 'openLoginWithFill' | 'openAccountLogin'>;
  openLogin: (site: SessionSite, message?: string) => void;
  openUser: (
    user: Extract<AccountCenterCommand, { type: 'open-user' }>['user'],
    initialTab?: Extract<AccountCenterCommand, { type: 'open-user' }>['initialTab']
  ) => Promise<unknown>;
  logout: (site: SessionSite) => Promise<void>;
  refresh: (onSiteChecked?: (site: SessionSite) => void | Promise<unknown>) => Promise<void>;
  getActiveLogin: () => SessionSite | null;
  activeVerification: () => SessionSite | null;
  authSurfaceBlockReason: (site: SessionSite) => string | null;
  openVerificationPage: ReturnType<typeof useAccountVerification>['open'];
  checkSiteAccount: (site: SessionSite) => Promise<AccountReconcileResult>;
  offerAccountVerification: (site: SessionSite, purpose: 'account', origin?: () => boolean) => boolean;
  notifyIfLoggingOut: (site: SessionSite) => boolean;
  isSiteRestoreFailed: (site: SessionSite) => boolean;
  retrySiteRestore: (site: SessionSite) => Promise<void>;
  getCheckOrigin: () => (() => boolean) | undefined;
}) {
  return useLatestCallback(async (command: AccountCenterCommand) => {
    switch (command.type) {
      case 'verify-site': {
        const { site, websiteOnly } = command;
        if (websiteOnly && !websiteOnly.isCurrent()) return;
        const opened = websiteOnly
          ? openVerificationPage({
              purpose: 'website',
              target: site,
              subtitle: '完成网站验证后，请返回原页面重试。',
              actionLabel: '返回原页面',
              isCurrent: websiteOnly.isCurrent
            })
          : offerAccountVerification(site, 'account');
        if (!opened) notify('暂时无法打开网站验证，请稍后重试。');
        return;
      }
      case 'check-site': {
        if (isSiteRestoreFailed(command.site)) return retrySiteRestore(command.site);
        if (notifyIfLoggingOut(command.site)) return;
        // A composer check may finish after navigation. Bind its challenge to the page that started the check.
        const originIsCurrent = getCheckOrigin();
        const result = await checkSiteAccount(command.site);
        if (originIsCurrent?.() === false) return;
        if (isVerificationRequiredResult(result) && offerAccountVerification(command.site, 'account', originIsCurrent))
          return;
        if (result.status !== 'stale')
          notify(
            result.status === 'unknown'
              ? '暂时无法核对当前账号，请稍后重试。'
              : result.status === 'anonymous'
                ? '已确认当前站点未登录。'
                : `当前账号为 ${result.session.currentUser?.displayName || result.session.currentUser?.username}。`
          );
        return;
      }
      case 'logout-site':
        return logout(command.site);
      case 'open-login':
      case 'open-login-with-fill':
      case 'open-linuxdo-verification': {
        const site = command.type === 'open-linuxdo-verification' ? 'linuxdo' : command.site;
        const active = getActiveLogin();
        // Only the account center may switch away from an active login or website check.
        if (
          command.type === 'open-login' &&
          command.origin === 'route' &&
          ((active && active !== site) || activeVerification())
        )
          return;
        if (command.type === 'open-login-with-fill' && active === site) return;
        const blocked = authSurfaceBlockReason(site);
        if (blocked) {
          if (active !== site) notify(blocked);
          return;
        }
        if (command.type === 'open-login') openLogin(site, command.message);
        else if (command.type === 'open-login-with-fill') credentials.openLoginWithFill(site);
        else credentials.openAccountLogin('linuxdo', false, true);
        return;
      }
      case 'open-user':
        await openUser(command.user, command.initialTab);
        return;
      case 'refresh':
        return refresh(command.onSiteChecked);
      case 'save-credential':
      case 'delete-credential':
        return credentials.writeCredential(command);
      default:
        command satisfies never;
    }
  });
}
