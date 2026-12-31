import { useCallback, type RefObject } from 'react';
import { LINUXDO_URL, NODESEEK_URL, YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type { CustomLoginState, reduceCustomLoginState } from '@/domain/session/customLoginMachine';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { errorMessage } from '@/platform/network/errors';
import { LOGIN_FORM_ADAPTERS } from './loginFormAdapters';

const LINUXDO_CHALLENGE_LOGIN_URL = 'https://cdk.linux.do/login';

export type SiteLoginPageActions = {
  clearLoginState: (site: SessionSite, isAttemptCurrent: () => boolean) => Promise<boolean>;
  notify: (message: string) => void;
};

type PageHost = SiteLoginPageActions & {
  login: { readonly current: CustomLoginState | null; readonly signal: AbortSignal };
};

export function siteLoginView(state: CustomLoginState | null | undefined) {
  return state?.phase === 'site_login_webview' || state?.phase === 'github_oauth' ? state : null;
}

function pageUrl(view: ReturnType<typeof siteLoginView>) {
  if (!view) return '';
  if (view.phase === 'github_oauth') return `${LINUXDO_URL}/auth/github`;
  if (view.document.alternate) return view.site === 'linuxdo' ? LINUXDO_CHALLENGE_LOGIN_URL : `${YAOHUO_URL}/`;
  if (view.returnToEmail) return `${NODESEEK_URL}/emailSignIn.html`;
  return LOGIN_FORM_ADAPTERS[view.site].loginUrl;
}

export function useSiteLoginPage(
  state: CustomLoginState | null,
  renderedAttempt: () => CustomLoginState | undefined,
  host: RefObject<PageHost>,
  dispatch: (event: Parameters<typeof reduceCustomLoginState>[1]) => CustomLoginState | null,
  forgetObservation: () => void
) {
  const page = siteLoginView(state);
  const clearing = page?.document.status === 'clearing';
  const currentSiteLogin = useCallback(
    () => (clearing ? null : siteLoginView(renderedAttempt())),
    [clearing, renderedAttempt]
  );

  async function onSiteLoginWebViewClearLogin() {
    const view = currentSiteLogin();
    if (view?.phase !== 'site_login_webview') return;
    const { sessionId, attemptId } = view;
    forgetObservation();
    // The clearing step unmounts the document before native clearing. Only this step can reopen it.
    const step = dispatch({ type: 'site-login-webview-clear', sessionId, attemptId });
    if (step?.phase !== 'site_login_webview' || step.document.status !== 'clearing') return;
    const { login, clearLoginState } = host.current;
    const lifetime = login.signal;
    const isCurrent = () => login.current === step && !lifetime.aborted;
    const finish = (result: 'cleared' | 'cancelled' | 'failed') =>
      dispatch({ type: 'site-login-webview-clear-finished', sessionId, attemptId, result });
    try {
      const cleared = await clearLoginState(view.site, isCurrent);
      if (!isCurrent()) return;
      finish(cleared ? 'cleared' : 'cancelled');
      if (cleared) host.current.notify('已清除登录状态。');
    } catch (error) {
      if (!isCurrent()) return;
      finish('failed');
      host.current.notify(`清除登录失败：${errorMessage(error)}`);
    }
  }

  function navigate(kind: 'initial-load' | 'navigation', reload?: 'current' | 'alternate') {
    const view = currentSiteLogin();
    if (!view) return;
    forgetObservation();
    if (kind === 'navigation') {
      dispatch({
        type: 'login-webview-session',
        sessionId: view.sessionId,
        attemptId: view.attemptId,
        status: 'navigated',
        reload
      });
    }
  }

  return {
    currentSiteLogin,
    siteLoginBlockMessage: clearing
      ? '正在清除登录状态…'
      : page?.document.status === 'failed'
        ? '登录清理未完成，请点击刷新重试或重新打开登录页。'
        : '',
    siteLoginWebViewChecking: clearing,
    siteLoginWebViewUrl: pageUrl(page),
    siteLoginWebViewKey: page?.document.revision ?? 0,
    onSiteLoginNavigation: navigate,
    onSiteLoginWebViewClearLogin,
    onSiteLoginWebViewRefresh: () => navigate('navigation', 'current'),
    onSiteLoginWebViewOpenSitePage: () => navigate('navigation', 'alternate')
  };
}
