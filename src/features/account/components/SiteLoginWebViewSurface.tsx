import type { ReactNode } from 'react';
import { Text } from 'react-native';
import { ArrowLeft, House, KeyRound, LogOut, RefreshCw, ShieldCheck } from 'lucide-react-native';
import type { CustomLoginState } from '@/domain/session/customLoginMachine';
import { IconButton } from '@/ui/controls/ButtonControls';
import { LoginWebViewAction, LoginWebViewSurface } from '@/ui/navigation/LoginWebViewModal';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createAccountHostStyles } from '../accountHostStyles';

type SiteLoginSurfaceState = Pick<
  Extract<CustomLoginState, { phase: 'site_login_webview' | 'github_oauth' }>,
  'site' | 'phase' | 'notice'
>;

function getSiteLoginWebViewTitle(state: SiteLoginSurfaceState): string {
  if (state.site === 'linuxdo') {
    return state.phase === 'github_oauth' ? '应用内 GitHub 登录' : 'linux.do 登录';
  }
  if (state.site === 'nodeseek') {
    return 'NodeSeek 登录 / 验证';
  }
  return '妖火登录';
}

function getSiteLoginWebViewSubtitle(state: SiteLoginSurfaceState, sessionSummary: string): string {
  if (state.phase === 'github_oauth') {
    return '完成 GitHub 授权后将自动返回主站，支持切后台确认 2FA';
  }
  return sessionSummary;
}

export function SiteLoginWebViewSurface({
  state,
  sessionSummary,
  loading,
  checking,
  checkBlocked,
  error,
  canFill,
  ambiguousUser,
  onBack,
  onClose,
  onFill,
  onOpenSitePage,
  onClear,
  onCheck,
  onRefresh,
  children
}: {
  state: SiteLoginSurfaceState;
  sessionSummary: string;
  loading: boolean;
  checking: boolean;
  checkBlocked?: boolean;
  error: string;
  canFill: boolean;
  ambiguousUser?: string;
  onBack?: () => void;
  onClose: () => void;
  onFill?: () => void;
  onOpenSitePage: () => void;
  onClear: () => void;
  onCheck: () => void;
  onRefresh: () => void;
  children?: ReactNode;
}) {
  const { styles } = useReaderThemeStyles(createAccountHostStyles);
  const notice = state.notice;
  const noticeError = notice?.tone === 'error' || notice?.tone === 'warning' ? notice.message : '';
  return (
    <LoginWebViewSurface
      containerTestID={state.phase === 'github_oauth' ? 'unified-login-github-oauth' : 'unified-login-site-webview'}
      headerTestID="unified-login-header"
      closeTestID="unified-login-close"
      backAction={
        onBack ? (
          <IconButton testID="unified-login-back" icon={ArrowLeft} iconOnly label="返回" onPress={onBack} />
        ) : undefined
      }
      title={getSiteLoginWebViewTitle(state)}
      subtitle={getSiteLoginWebViewSubtitle(state, sessionSummary)}
      loading={loading && !checking}
      loadingText={state.phase === 'github_oauth' ? '正在打开 GitHub 授权页面…' : '正在打开登录页面…'}
      error={error || noticeError}
      onClose={onClose}
      actions={
        state.phase === 'site_login_webview' ? (
          <>
            {onFill ? (
              <LoginWebViewAction
                icon={KeyRound}
                label="填入已保存登录信息"
                displayLabel="填入"
                disabled={!canFill || checking}
                onPress={onFill}
              />
            ) : null}
            {state.site !== 'nodeseek' ? (
              <LoginWebViewAction
                icon={state.site === 'linuxdo' ? ShieldCheck : House}
                label={state.site === 'linuxdo' ? '网站验证' : '妖火首页'}
                disabled={checking}
                onPress={onOpenSitePage}
              />
            ) : null}
            <LoginWebViewAction
              testID="site-login-webview-clear-button"
              icon={LogOut}
              label="清除登录"
              danger
              disabled={checking}
              onPress={onClear}
            />
          </>
        ) : undefined
      }
      footer={
        notice?.tone === 'info' && notice.message ? (
          <Text style={styles.verificationHint}>{notice.message}</Text>
        ) : undefined
      }
      primaryAction={
        <LoginWebViewAction
          testID="site-login-webview-check-button"
          icon={ShieldCheck}
          primary
          label={ambiguousUser ? `确认使用 @${ambiguousUser}` : checking ? '正在检测…' : '检测登录'}
          loading={checking}
          disabled={checkBlocked || checking}
          onPress={onCheck}
        />
      }
      refreshAction={
        <LoginWebViewAction
          testID="site-login-webview-refresh-button"
          icon={RefreshCw}
          label="刷新页面"
          displayLabel=""
          disabled={checking}
          onPress={onRefresh}
        />
      }
    >
      {children}
    </LoginWebViewSurface>
  );
}
