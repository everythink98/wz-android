import { memo } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { BusyIndicator } from '@/ui/controls/BusyIndicator';
import { AppWebView } from '@/ui/AppWebView';
import { getStage1AllowedSubframeOrigins } from '../customLoginScripts';
import { LINUXDO_VERIFICATION_ORIGINS } from './linuxDoVerificationDocument';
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
import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { AccountHostStyles } from '../accountHostStyles';
import { recoveryStatus } from '../linuxDoReadRecovery';
import type { LinuxDoRecoveryPanel } from '../linuxDoOperation';
import { useLinuxDoVerificationPage, type LinuxDoVerificationPageProps } from './useLinuxDoVerificationPage';

const verificationFrames = [...LINUXDO_VERIFICATION_ORIGINS, ...getStage1AllowedSubframeOrigins('turnstile')];

type Props = LinuxDoVerificationPageProps & {
  userAgent?: string;
  recoveryPanel?: LinuxDoRecoveryPanel;
  inlineRecovery?: InlineLoginWebView;
  checking: boolean;
  credentialFillPending: boolean;
  credentialSaved: boolean;
  linuxDoSession: SiteSessionViewModel;
  linuxDoWebViewError: string;
  styles: AccountHostStyles;
  onClearLinuxDoCookie: () => void;
  onRequestCredentialFill: () => void;
  onClose: () => void;
};

type RecoveryEntry = LinuxDoRecoveryPanel['results'][number];

function verificationHint(page: ReturnType<typeof useLinuxDoVerificationPage>, pendingReading: boolean) {
  if (page.mainChallenge) {
    if (page.noChallenge)
      return pendingReading
        ? '主站当前没有可完成的验证。检测通过后将尝试同步本次阅读记录。'
        : '主站当前没有可完成的验证。可手动检测或切回 CDK。';
    if (page.denied) return '主站暂未允许访问，请稍后再试。';
    return page.slow ? '主站验证页加载较慢，可继续等待或刷新页面。' : '请在主站完成验证，完成后会自动检测。';
  }
  if (page.stage === 'challenge')
    return page.slow ? '验证页加载较慢，可继续等待或刷新页面。' : '请完成网页中的验证，无需登录。完成后会自动检测。';
  return page.slow ? '主站加载较慢，可继续等待或刷新页面。' : '正在确认主站访问，若未自动继续，可点击下方检测。';
}

function recoveryEntryPresentation(entry: RecoveryEntry, styles: AccountHostStyles) {
  if (entry.outcome === 'completed') {
    return {
      Icon: CircleCheck,
      color: styles.verificationSuccess.color,
      message: entry.kind === 'page' ? '已恢复' : '已同步'
    };
  }
  if (entry.outcome === 'pending') {
    return { Icon: Clock3, color: styles.verificationAccent.color, message: entry.error || '等待检测' };
  }
  const fallback =
    entry.outcome === 'verification-required'
      ? '仍被站点拦截'
      : entry.outcome === 'stale'
        ? '请求已过期，请返回原页面重试。'
        : '恢复失败，请返回原页面重试。';
  return { Icon: CircleAlert, color: styles.verificationWarning.color, message: entry.error || fallback };
}

export function LinuxDoVerifyModal(props: Props) {
  const {
    recoveryPanel,
    checking: busy,
    credentialFillPending,
    credentialSaved,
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
    onClearLinuxDoCookie,
    onRequestCredentialFill,
    onClose
  } = props;
  const recovery = recoveryPanel && recoveryPanel.phase !== 'idle' ? recoveryPanel : undefined;
  const web = !recovery || recovery.phase === 'web';
  const page = useLinuxDoVerificationPage({
    ...props,
    dedicated: recoveryPanel?.dedicated ?? false,
    verificationEntry: recoveryPanel?.verificationEntry,
    web
  });
  const view = page.webViewProps;
  const verifying = !!recovery || page.stage !== 'account';
  const result = recovery?.phase === 'result';
  const { canRetry, blocked, pendingReading, completed, hasPage } = recoveryStatus(recovery?.results ?? []);
  const ResultIcon = blocked ? CircleAlert : completed ? CircleCheck : ShieldCheck;
  const resultColor = blocked
    ? styles.verificationWarning.color
    : completed
      ? styles.verificationSuccess.color
      : styles.verificationAccent.color;
  const needsReopen = page.needsRemount || (!mountLinuxDoWebView && !!linuxDoWebViewError);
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
    ? canRetry && props.onRetryRecovery
      ? page.retryRecovery
      : onClose
    : needsReopen
      ? page.refresh
      : page.check;

  return (
    <LoginWebViewModal
      visible={showLinuxDoPanel}
      inline={props.inlineRecovery}
      title={verifying ? 'linux.do 安全验证' : 'linux.do 登录'}
      subtitle={
        recovery ? (hasPage ? '恢复页面访问' : '恢复阅读记录同步') : verifying ? '' : linuxDoSession.summaryLabel
      }
      loading={web && !busy && !webViewBlockMessage && loadingLinuxDoPage && !page.slow}
      loadingText={page.stage === 'returning' ? '正在返回主站…' : verifying ? '正在打开验证页面…' : '正在打开登录页面…'}
      error={web && !busy ? webViewBlockMessage || linuxDoWebViewError : ''}
      onClose={onClose}
      headerAction={
        !busy &&
        !loginFormMode &&
        !webViewBlockMessage &&
        ((web && page.stage === 'challenge') || (result && canRetry)) ? (
          <LoginWebViewAction
            icon={ShieldCheck}
            label={page.mainSite ? 'CDK 验证' : '主站验证'}
            onPress={page.switchEntry}
          />
        ) : undefined
      }
      actions={
        !recovery && page.stage === 'account' ? (
          <>
            {credentialSaved ? (
              <LoginWebViewAction
                icon={KeyRound}
                label="填入已保存登录信息"
                displayLabel="填入"
                disabled={busy || credentialFillPending || !mountLinuxDoWebView}
                onPress={page.action(onRequestCredentialFill)}
              />
            ) : null}
            {!loginFormMode ? (
              <LoginWebViewAction icon={ShieldCheck} label="网站验证" disabled={busy} onPress={page.openWebsite} />
            ) : null}
            <LoginWebViewAction
              icon={LogOut}
              label="清除登录"
              danger
              disabled={busy}
              onPress={page.action(onClearLinuxDoCookie)}
            />
          </>
        ) : undefined
      }
      footer={
        web && verifying && !busy && !needsReopen && !webViewBlockMessage ? (
          <Text style={styles.verificationHint} accessibilityLiveRegion="polite">
            {verificationHint(page, !!pendingReading)}
          </Text>
        ) : undefined
      }
      primaryAction={
        <LoginWebViewAction
          icon={result && !canRetry ? ArrowLeft : ShieldCheck}
          primary
          label={primaryLabel}
          disabled={web && page.mainChallenge && !page.noChallenge && !needsReopen}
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
              <BusyIndicator size={28} color={styles.verificationAccent.color} accessible={false} />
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
            {blocked ? (
              <Text style={styles.verificationBody}>
                {pendingReading
                  ? '阅读记录仍未同步。可切换验证入口，或关闭后继续阅读。'
                  : '站点仍在拦截请求，可以重新验证后再试。'}
              </Text>
            ) : null}
            {recovery.results.map((entry, index) => {
              const { Icon: EntryIcon, color, message } = recoveryEntryPresentation(entry, styles);
              return (
                <View key={index} style={styles.verificationResult}>
                  <View style={styles.verificationResultHeader}>
                    <EntryIcon size={18} strokeWidth={1.8} color={color} accessible={false} />
                    <Text style={styles.verificationResultLabel}>
                      {entry.kind === 'page' ? '页面访问' : '阅读记录'}
                    </Text>
                  </View>
                  <Text style={[styles.verificationBody, styles.verificationResultBody]}>{message}</Text>
                </View>
              );
            })}
          </View>
        </ScrollView>
      ) : page.active ? (
        <AppWebView
          intent={
            page.stage === 'account' ? undefined : { purpose: 'verification', origins: LINUXDO_VERIFICATION_ORIGINS }
          }
          androidNavigationAllowedSubframeOrigins={page.stage === 'account' ? undefined : verificationFrames}
          userAgent={props.userAgent || undefined}
          key={linuxDoWebViewKey}
          ref={linuxDoWebViewRef}
          source={view.source}
          androidLayerType="hardware"
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled
          cacheEnabled
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          setSupportMultipleWindows={false}
          injectedJavaScript={view.injectedJavaScript}
          injectedJavaScriptBeforeContentLoaded={view.injectedJavaScriptBeforeContentLoaded}
          onShouldStartLoadWithRequest={view.onShouldStartLoadWithRequest}
          onMainFrameLoadStart={view.onMainFrameLoadStart}
          onLoadProgress={view.onLoadProgress}
          onLoadStart={view.onLoadStart}
          onLoadEnd={view.onLoadEnd}
          onMessage={view.onMessage}
          onError={view.onError}
          onHttpError={view.onHttpError}
          onRenderProcessGone={view.onRenderProcessGone}
          style={styles.webView}
          renderError={() => <View style={styles.webView} />}
        />
      ) : null}
    </LoginWebViewModal>
  );
}

export const MemoizedLinuxDoVerifyModal = memo(LinuxDoVerifyModal);
