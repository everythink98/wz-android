import { memo } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { ActivityIndicator } from 'react-native-paper';
import { WebView } from 'react-native-webview';
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  Clock3,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck
} from 'lucide-react-native';
import { type InlineLoginWebView, LoginWebViewAction, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import {
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  LINUXDO_WEBVIEW_PROBE_SCRIPT
} from '@/platform/network/loginWebViewScripts';
import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { AccountHostStyles } from '../accountHostStyles';
import type { LinuxDoRecoveryPanel } from '../useVerificationController';
import { useLinuxDoVerificationPage, type LinuxDoVerificationPageProps } from './useLinuxDoVerificationPage';

type Props = LinuxDoVerificationPageProps & {
  userAgent?: string;
  recoveryPanel?: LinuxDoRecoveryPanel;
  inlineRecovery?: InlineLoginWebView;
  checking: boolean;
  credentialFillPending: boolean;
  credentialSaved: boolean;
  linuxDoSession: SiteSessionViewModel;
  linuxDoWebViewError: string;
  mountLinuxDoWebView: boolean;
  styles: AccountHostStyles;
  webViewBlockMessage: string;
  onCheckLinuxDoCookie: () => void;
  onClearLinuxDoCookie: () => void;
  onRequestCredentialFill: () => void;
  onShowLinuxDoPanelChange: (value: boolean) => void;
};

export function LinuxDoVerifyModal(props: Props) {
  const {
    recoveryPanel,
    checking,
    credentialFillPending,
    credentialSaved,
    githubAuthMode = false,
    loginFormMode,
    linuxDoSession,
    linuxDoWebViewError,
    linuxDoWebViewKey,
    linuxDoWebViewRef,
    mountLinuxDoWebView,
    loadingLinuxDoPage,
    showLinuxDoPanel,
    styles,
    webViewBlockMessage,
    onCheckLinuxDoCookie,
    onClearLinuxDoCookie,
    onRequestCredentialFill,
    onShowLinuxDoPanelChange
  } = props;
  const recovery = recoveryPanel && recoveryPanel.phase !== 'idle' ? recoveryPanel : undefined;
  const web = !recovery || recovery.phase === 'web';
  const page = useLinuxDoVerificationPage({
    ...props,
    dedicated: recoveryPanel?.dedicated ?? false,
    web,
    mounted: mountLinuxDoWebView && !webViewBlockMessage
  });
  const verifying = !!recovery || page.stage !== 'account';
  const busy = checking || recovery?.phase === 'checking';
  const result = recovery?.phase === 'result';
  const canRetry = recovery?.results.some(
    ({ outcome }) => outcome === 'pending' || outcome === 'verification-required'
  );
  const blocked = recovery?.results.some(({ outcome }) => outcome === 'verification-required');
  const completed =
    result && recovery.results.length > 0 && recovery.results.every(({ outcome }) => outcome === 'completed');
  const ResultIcon = blocked ? CircleAlert : completed ? CircleCheck : ShieldCheck;
  const resultColor = blocked
    ? styles.verificationWarning.color
    : completed
      ? styles.verificationSuccess.color
      : styles.verificationAccent.color;
  const needsReopen = page.needsRemount || (!mountLinuxDoWebView && !!linuxDoWebViewError);
  const close = () => onShowLinuxDoPanelChange(false);
  const primaryLabel = busy
    ? '正在检测…'
    : result
      ? canRetry
        ? '重新验证'
        : '返回原页面'
      : needsReopen
        ? verifying
          ? '重新打开验证'
          : '重新打开登录页'
        : verifying
          ? '检测并继续'
          : '检测登录';
  const primaryAction = result
    ? canRetry
      ? page.openChallenge
      : close
    : needsReopen
      ? page.refresh
      : onCheckLinuxDoCookie;

  return (
    <LoginWebViewModal
      visible={showLinuxDoPanel}
      inline={props.inlineRecovery}
      title={verifying ? 'linux.do 安全验证' : githubAuthMode ? '应用内 GitHub 登录' : 'linux.do 登录'}
      subtitle={
        recovery
          ? recovery.results.some(({ kind }) => kind === 'page')
            ? '恢复页面访问'
            : '恢复阅读记录同步'
          : verifying
            ? ''
            : githubAuthMode
              ? '完成 GitHub 授权后将自动返回主站，支持切后台确认 2FA'
              : linuxDoSession.summaryLabel
      }
      loading={web && !busy && !webViewBlockMessage && loadingLinuxDoPage}
      loadingText={
        page.stage === 'returning'
          ? '正在返回主站…'
          : verifying
            ? '正在打开验证页面…'
            : githubAuthMode
              ? '正在打开 GitHub 授权页面…'
              : '正在打开登录页面…'
      }
      error={web && !busy ? webViewBlockMessage || linuxDoWebViewError : ''}
      onClose={close}
      actions={
        !recovery && !githubAuthMode && page.stage === 'account' ? (
          <>
            {credentialSaved ? (
              <LoginWebViewAction
                icon={KeyRound}
                label="填入已保存登录信息"
                displayLabel="填入"
                disabled={busy || credentialFillPending || !mountLinuxDoWebView}
                onPress={onRequestCredentialFill}
              />
            ) : null}
            {!loginFormMode ? (
              <LoginWebViewAction icon={ShieldCheck} label="网站验证" disabled={busy} onPress={page.openChallenge} />
            ) : null}
            <LoginWebViewAction icon={LogOut} label="清除登录" danger disabled={busy} onPress={onClearLinuxDoCookie} />
          </>
        ) : undefined
      }
      footer={
        web && verifying && !busy && !needsReopen && !webViewBlockMessage ? (
          <Text style={styles.verificationHint} accessibilityLiveRegion="polite">
            {page.stage === 'challenge'
              ? '请完成网页中的验证，无需登录。完成后会自动检测。'
              : page.stage === 'returning'
                ? '正在确认主站访问；若未自动继续，可点击下方检测。'
                : '完成网页验证后，点击下方检测并继续。'}
          </Text>
        ) : undefined
      }
      primaryAction={
        <LoginWebViewAction
          icon={result && !canRetry ? ArrowLeft : ShieldCheck}
          primary
          label={primaryLabel}
          loading={busy}
          onPress={primaryAction}
        />
      }
      refreshAction={
        web ? (
          <LoginWebViewAction
            icon={RefreshCw}
            label="刷新页面"
            displayLabel=""
            disabled={busy}
            onPress={page.refresh}
          />
        ) : undefined
      }
    >
      {busy && !mountLinuxDoWebView ? (
        <ScrollView
          overScrollMode="never"
          contentContainerStyle={styles.verificationStatus}
          accessibilityLiveRegion="polite"
        >
          <View style={styles.verificationContent}>
            <View style={styles.verificationStatusIcon}>
              <ActivityIndicator size={28} color={styles.verificationAccent.color} accessible={false} />
            </View>
            <Text style={styles.verificationTitle}>正在确认{recovery ? '访问是否恢复' : '登录状态'}</Text>
            <Text style={styles.verificationBody}>
              {recovery ? '验证结果正在交回原请求，请稍候。' : '正在检查主站会话，请稍候。'}
            </Text>
          </View>
        </ScrollView>
      ) : result ? (
        <ScrollView
          overScrollMode="never"
          contentContainerStyle={styles.verificationStatus}
          accessibilityLiveRegion="polite"
        >
          <View style={styles.verificationContent}>
            <View
              style={[
                styles.verificationStatusIcon,
                blocked && styles.verificationWarningBackground,
                completed && styles.verificationSuccessBackground
              ]}
            >
              <ResultIcon size={28} strokeWidth={1.6} color={resultColor} accessible={false} />
            </View>
            <Text style={styles.verificationTitle}>
              {blocked ? '还需要一次验证' : canRetry ? '等待继续检测' : completed ? '验证已完成' : '检测结果'}
            </Text>
            {blocked ? <Text style={styles.verificationBody}>站点仍在拦截请求，可以重新验证后再试。</Text> : null}
            {recovery.results.map((entry, index) => {
              const EntryIcon =
                entry.outcome === 'completed' ? CircleCheck : entry.outcome === 'pending' ? Clock3 : CircleAlert;
              return (
                <View key={index} style={styles.verificationResult}>
                  <View style={styles.verificationResultHeader}>
                    <EntryIcon
                      size={18}
                      strokeWidth={1.8}
                      color={
                        entry.outcome === 'completed'
                          ? styles.verificationSuccess.color
                          : entry.outcome === 'pending'
                            ? styles.verificationAccent.color
                            : styles.verificationWarning.color
                      }
                      accessible={false}
                    />
                    <Text style={styles.verificationResultLabel}>
                      {entry.kind === 'page' ? '页面访问' : '阅读记录'}
                    </Text>
                  </View>
                  <Text style={[styles.verificationBody, styles.verificationResultBody]}>
                    {entry.outcome === 'completed'
                      ? entry.kind === 'page'
                        ? '已恢复'
                        : '已同步'
                      : entry.error ||
                        (entry.outcome === 'verification-required'
                          ? '仍被站点拦截'
                          : entry.outcome === 'stale'
                            ? '请求已过期，请返回原页面重试。'
                            : entry.outcome === 'pending'
                              ? '等待检测'
                              : '恢复失败，请返回原页面重试。')}
                  </Text>
                </View>
              );
            })}
          </View>
        </ScrollView>
      ) : web && showLinuxDoPanel && mountLinuxDoWebView && !webViewBlockMessage && !page.needsRemount ? (
        <WebView
          userAgent={props.userAgent || undefined}
          key={linuxDoWebViewKey}
          ref={linuxDoWebViewRef}
          source={page.webViewProps.source}
          androidLayerType="hardware"
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled
          cacheEnabled
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          setSupportMultipleWindows={false}
          injectedJavaScript={page.stage === 'challenge' ? LINUXDO_WEBVIEW_PROBE_SCRIPT : undefined}
          injectedJavaScriptBeforeContentLoaded={LINUXDO_SESSION_INIT_OBSERVER_SCRIPT}
          onLoadProgress={page.webViewProps.onLoadProgress}
          onMainFrameLoadStart={page.webViewProps.onMainFrameLoadStart}
          onLoadStart={page.webViewProps.onLoadStart}
          onLoadEnd={page.webViewProps.onLoadEnd}
          onMessage={page.webViewProps.onMessage}
          onError={page.webViewProps.onError}
          onHttpError={page.webViewProps.onHttpError}
          onRenderProcessGone={page.webViewProps.onRenderProcessGone}
          onShouldStartLoadWithRequest={page.webViewProps.onShouldStartLoadWithRequest}
          style={styles.webView}
          renderError={() => <View style={styles.webView} />}
        />
      ) : null}
    </LoginWebViewModal>
  );
}

export const MemoizedLinuxDoVerifyModal = memo(LinuxDoVerifyModal);
