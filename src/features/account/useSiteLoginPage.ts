import { useCallback, type RefObject } from 'react';
import { LINUXDO_URL, NODESEEK_URL, YAOHUO_URL } from '@/domain/forum/sourceUrls';
import {
  isCustomLoginAttemptCurrent,
  type CustomLoginState,
  type reduceCustomLoginState
} from '@/domain/session/customLoginMachine';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { errorMessage } from '@/platform/network/errors';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { LOGIN_FORM_ADAPTERS } from './loginFormAdapters';

const LINUXDO_CHALLENGE_LOGIN_URL = 'https://cdk.linux.do/login';

export type SiteLoginPageActions = {
  clearLoginState: (site: SessionSite, isAttemptCurrent: () => boolean) => Promise<boolean>;
  notify: (message: string) => void;
};

type PageHost = SiteLoginPageActions & {
  login: { readonly current: CustomLoginState | null; readonly signal: AbortSignal };
};

type Page = {
  sessionId: string;
  attemptId: string;
  revision: number;
  alternate?: boolean;
  status?: 'clearing' | 'failed';
};

export function siteLoginView(state: CustomLoginState | null) {
  return state?.phase === 'site_login_webview' || state?.phase === 'github_oauth' ? state : null;
}

// A new attempt starts at its own default URL. Only reloading the same attempt needs a revision.
function currentPage(view: ReturnType<typeof siteLoginView>, saved: Page | null): Page | null {
  if (!view) return null;
  if (saved && isCustomLoginAttemptCurrent(view, saved.sessionId, saved.attemptId)) return saved;
  return { sessionId: view.sessionId, attemptId: view.attemptId, revision: 0 };
}

function pageUrl(state: CustomLoginState | null, page: Page | null) {
  if (!state) return '';
  if (state.phase === 'github_oauth') return `${LINUXDO_URL}/auth/github`;
  if (state.phase === 'site_login_webview') {
    if (page?.alternate) return state.site === 'linuxdo' ? LINUXDO_CHALLENGE_LOGIN_URL : `${YAOHUO_URL}/`;
    if (state.returnToEmail) return `${NODESEEK_URL}/emailSignIn.html`;
  }
  return LOGIN_FORM_ADAPTERS[state.site].loginUrl;
}

export function useSiteLoginPage(
  state: CustomLoginState | null,
  host: RefObject<PageHost>,
  dispatch: (event: Parameters<typeof reduceCustomLoginState>[1]) => void,
  forgetObservation: () => void
) {
  const [saved, latest, publish] = useImmediateState<Page | null>(null);
  const page = currentPage(siteLoginView(state), saved);
  const clearing = page?.status === 'clearing';

  const isSiteLoginClearing = useCallback(
    () => currentPage(siteLoginView(host.current.login.current), latest.current)?.status === 'clearing',
    [host, latest]
  );

  function onSiteLoginWebViewClearLogin() {
    const { login, clearLoginState } = host.current;
    const owner = login.signal;
    const view = siteLoginView(login.current);
    const previous = currentPage(view, latest.current);
    if (owner.aborted || view?.phase !== 'site_login_webview' || !previous || previous.status === 'clearing') return;
    const request: Page = { ...previous, status: 'clearing' };
    const isCurrent = () =>
      !owner.aborted &&
      login.current?.phase === 'site_login_webview' &&
      currentPage(login.current, latest.current) === request;
    forgetObservation();
    // The actual WebView unmount releases the LinuxDo cookie barrier before native clearing.
    publish(request);
    void clearLoginState(view.site, isCurrent)
      .then((cleared) => {
        if (!isCurrent()) return;
        if (!cleared) return publish({ ...previous, status: undefined });
        const { sessionId, attemptId } = previous;
        dispatch({ type: 'site-login-webview-login-cleared', sessionId, attemptId });
        publish({ sessionId, attemptId, revision: previous.revision + 1 });
        host.current.notify('已清除登录状态。');
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        publish({ ...previous, status: view.site === 'linuxdo' ? 'failed' : undefined });
        host.current.notify(`清除登录失败：${errorMessage(error)}`);
      });
  }

  function onSiteLoginNavigation(attemptId: string, kind: 'initial-load' | 'navigation') {
    const view = siteLoginView(host.current.login.current);
    if (view?.attemptId !== attemptId) return;
    forgetObservation();
    if (kind === 'navigation') {
      dispatch({ type: 'login-webview-session', sessionId: view.sessionId, attemptId, status: 'navigated' });
    }
  }

  function reload(openSitePage: boolean) {
    const view = siteLoginView(host.current.login.current);
    const previous = currentPage(view, latest.current);
    if (!view || !previous || previous.status === 'clearing') return;
    if (openSitePage && (view.phase !== 'site_login_webview' || view.site === 'nodeseek')) return;
    onSiteLoginNavigation(view.attemptId, 'navigation');
    publish({
      ...previous,
      revision: previous.revision + 1,
      status: undefined,
      alternate: openSitePage || previous.alternate
    });
  }

  return {
    isSiteLoginClearing,
    siteLoginBlockMessage: clearing
      ? '正在清除登录状态…'
      : page?.status === 'failed'
        ? '登录清理未完成，请点击刷新重试或重新打开登录页。'
        : '',
    siteLoginWebViewChecking: clearing,
    siteLoginWebViewUrl: pageUrl(state, page),
    siteLoginWebViewKey: page?.revision ?? 0,
    onSiteLoginNavigation,
    onSiteLoginWebViewClearLogin,
    onSiteLoginWebViewRefresh: () => reload(false),
    onSiteLoginWebViewOpenSitePage: () => reload(true)
  };
}
