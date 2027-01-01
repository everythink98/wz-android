import { useEffect, useRef } from 'react';
import type { WebViewMessageEvent } from 'react-native-webview';
import { LINUXDO_URL, NODESEEK_URL, YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type { CustomLoginState } from '@/domain/session/customLoginMachine';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { errorMessage } from '@/platform/network/errors';
import { parseLinuxDoWebViewMessage } from '@/sources/loginWebViewScripts';
import {
  hasLinuxDoInitializationCookies,
  linuxDoSessionCheck,
  waitForLinuxDoLoginInitialization,
  type LinuxDoLoginPage
} from './linuxDoLoginInitialization';
import { shouldOpenLoginWebViewUrl } from './loginWebViewNavigation';
import type { CustomLoginController } from './useCustomLoginController';
import { LOGIN_FORM_ADAPTERS } from './loginFormAdapters';

const LINUXDO_CHALLENGE_LOGIN_URL = 'https://cdk.linux.do/login';

export function siteLoginView(state: CustomLoginState | null | undefined) {
  return state?.phase === 'site_login_webview' || state?.phase === 'github_oauth' ? state : null;
}

export function pageUrl(view: LoginWebPage) {
  if (view.phase === 'session_init') return `${LINUXDO_URL}/latest`;
  if (view.phase === 'github_oauth') return `${LINUXDO_URL}/auth/github`;
  if (view.document.alternate) return view.site === 'linuxdo' ? LINUXDO_CHALLENGE_LOGIN_URL : `${YAOHUO_URL}/`;
  if (view.returnToEmail) return `${NODESEEK_URL}/emailSignIn.html`;
  return LOGIN_FORM_ADAPTERS[view.site].loginUrl;
}

type LoginPageObservation = LinuxDoLoginPage & { probeId: number; pendingCookieRead?: Promise<boolean> };

function sameLoginPageReport(previous: LoginPageObservation | null, next: LoginPageObservation) {
  return (
    previous?.probeId === next.probeId &&
    previous.documentKey === next.documentKey &&
    previous.pageStatus === next.pageStatus &&
    previous.hasSessionInitialization === next.hasSessionInitialization &&
    previous.hasChallengeMarker === next.hasChallengeMarker &&
    previous.hasInterstitial === next.hasInterstitial
  );
}

// The automatic check and a tap can overlap. Only share the read for this observation, never its settled result.
function checkLoginPageCookies(page: LoginPageObservation) {
  return (page.pendingCookieRead ??= hasLinuxDoInitializationCookies().finally(() => {
    page.pendingCookieRead = undefined;
  }));
}

function parseSessionInitProbeMessage({ nativeEvent }: WebViewMessageEvent, expectedProbe: number) {
  try {
    const message = parseLinuxDoWebViewMessage(JSON.parse(nativeEvent.data), nativeEvent.url);
    if (!expectedProbe || message?.probeId !== expectedProbe || !message.document) return null;
    return {
      page: { ...message.document, ...message.state, probeId: expectedProbe },
      userAgent: message.userAgent
    };
  } catch {
    return null;
  }
}

function isGitHubOAuthLandedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.origin !== LINUXDO_URL) return false;
    const pathname = parsed.pathname.toLowerCase();
    return !pathname.startsWith('/auth/github') && !pathname.startsWith('/login') && !pathname.startsWith('/session');
  } catch {
    return false;
  }
}

export type LoginWebPage = Extract<CustomLoginState, { phase: 'site_login_webview' | 'github_oauth' | 'session_init' }>;

// A mounted WebView owns its observations. Credentials can be checked after a navigation
// only if the document that requested that check still supplies the same evidence.
export function useSiteLoginPage(
  state: LoginWebPage,
  {
    renderedAttempt,
    dispatch,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent
  }: CustomLoginController['loginPage'],
  isMounted: () => boolean
) {
  const observation = useRef<LoginPageObservation | null>(null);
  const { sessionId, attemptId } = state;
  const ids = { sessionId, attemptId };
  const currentPage = () => (isMounted() ? renderedAttempt() : undefined);
  useEffect(() => {
    if (state.phase !== 'session_init' || state.challengeVisible || state.resumeOtp) return;
    const current = () => isMounted() && renderedAttempt() === state;
    if (!current()) return;
    void waitForLinuxDoLoginInitialization(() => observation.current, current).then(
      (initialized) => {
        if (!current()) return;
        dispatch(
          initialized
            ? { type: 'session-init-completed', sessionId, attemptId }
            : { type: 'session-init-failed', sessionId, attemptId, message: '网站登录初始化尚未完成，请稍后重试。' }
        );
      },
      (error: unknown) => {
        if (current())
          dispatch({
            type: 'session-init-failed',
            sessionId,
            attemptId,
            message: errorMessage(error) || '网站登录初始化超时，请稍后重试。'
          });
      }
    );
  }, [state, sessionId, attemptId, dispatch, isMounted, renderedAttempt]);

  function navigate(kind: 'initial-load' | 'navigation' | 'current' | 'alternate') {
    const current = currentPage();
    if (!current) return;
    observation.current = null;
    if (current.phase === 'session_init') {
      if (current.resumeOtp) dispatch({ type: 'session-init-challenge', ...ids });
    } else if (kind !== 'initial-load') {
      dispatch({
        type: 'login-webview-session',
        ...ids,
        status: 'navigated',
        reload: kind === 'navigation' ? undefined : kind
      });
    }
  }

  async function checkLogin(action: 'check' | 'observe' = 'check') {
    const current = siteLoginView(currentPage());
    if (!current) return;
    const page = observation.current;
    let initialized = false;
    if (page && linuxDoSessionCheck(page) === 'initialized') {
      initialized = await checkLoginPageCookies(page);
      if (!currentPage() || observation.current !== page) return;
    }
    if (action === 'observe') {
      if (initialized) dispatch({ type: 'login-webview-session', ...ids, status: 'initialization-completed' });
    } else if (current.phase === 'github_oauth') dispatch({ type: 'github-oauth-landed', ...ids, initialized });
    else
      dispatch({
        type: 'site-login-webview-login-detected',
        ...ids,
        needsSessionInit: current.site === 'linuxdo' && !initialized
      });
  }

  function onMessage(event: WebViewMessageEvent, probeId: number) {
    const current = currentPage();
    if (!current) return;
    if (current.site === 'nodeseek' && shouldOpenLoginWebViewUrl(event.nativeEvent.url, ['nodeseek.com'])) {
      try {
        const parsed = JSON.parse(event.nativeEvent.data) as { type?: unknown; userAgent?: unknown };
        if (parsed?.type === 'nodeseek-login' && typeof parsed.userAgent === 'string') {
          const agent = sanitizeWebViewUserAgent(parsed.userAgent);
          if (agent) commitNodeSeekWebViewUserAgent(agent);
        }
      } catch {
        /* ignore non-JSON WebView messages */
      }
    }
    if (current.site !== 'linuxdo') return;
    const parsed = parseSessionInitProbeMessage(event, probeId);
    if (!parsed) return;
    if (parsed.userAgent) commitLinuxDoWebViewUserAgent(parsed.userAgent);
    const { page } = parsed;
    if (current.phase === 'session_init') {
      observation.current = page;
      if (
        page.hasInterstitial ||
        (current.challengeVisible && page.hasChallengeMarker === false && page.pageStatus !== 'unknown')
      ) {
        dispatch({ type: page.hasInterstitial ? 'session-init-challenge' : 'session-init-challenge-cleared', ...ids });
      }
      return;
    }
    if (sameLoginPageReport(observation.current, page)) return;
    observation.current = page;
    if (page.hasChallengeMarker !== false) return;
    const evidence = { type: 'login-webview-session', ...ids } as const;
    if (page.pageStatus === 'logged-out') {
      dispatch({ ...evidence, status: 'logged-out' });
      return;
    }
    if (page.pageStatus !== 'logged-in') return;
    const githubLanded = current.phase === 'github_oauth' && isGitHubOAuthLandedUrl(page.documentUrl);
    const needsCheck =
      current.phase === 'site_login_webview' &&
      (current.baseline.status !== 'logged-in' ||
        current.baseline.identityTrust !== 'confirmed' ||
        Boolean(current.linuxDoInitialization));
    if (!githubLanded && !needsCheck) return;
    dispatch({ ...evidence, status: 'initialization-pending' });
    void checkLogin(githubLanded ? 'check' : 'observe');
  }

  return { currentPage, checkLogin, navigate, onMessage };
}
