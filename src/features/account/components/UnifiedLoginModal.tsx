import { useAndroidModalKeyboard } from '@/ui/controls/useAndroidModalKeyboard';
import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { Keyboard, Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import type { WebView } from 'react-native-webview';
import { AppWebView } from '@/ui/AppWebView';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { CustomLoginSite, CustomLoginState } from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from '../loginFormAdapters';
import { shouldOpenLinuxDoLoginWebViewUrl } from '../loginWebViewNavigation';
import {
  LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT,
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  LINUXDO_DOH_LOGIN_START_SCRIPT,
  SESSION_DOCUMENT_READY,
  LINUXDO_WEBVIEW_PROBE_SCRIPT,
  NODESEEK_LOGIN_PROBE_SCRIPT
} from '@/sources/loginWebViewScripts';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { AppButton } from '@/ui/controls/ButtonControls';
import { AuthNoticeBox, LoadingState } from '@/ui/controls/FeedbackStates';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { useAccountCredentialController } from '../useAccountCredentialController';
import { useWebViewDocumentMount } from './useWebViewDocumentMount';
import type { CustomLoginController, LoginWebViewDocument } from '../useCustomLoginController';
import { AccountVerificationPage, type VerificationBrowser } from './AccountVerificationPage';
import { CleanAuthSubmitWebView } from './CleanAuthSubmitWebView';
import { CustomLoginFormView } from './CustomLoginFormView';
import { LoginCaptchaSheet } from './LoginCaptchaSheet';
import { SiteLoginWebViewSurface } from './SiteLoginWebViewSurface';
import { dismissAnd, LoginFormHeader } from './LoginFormLayout';
import { TwoFactorStepView } from './TwoFactorStepView';
import { hiddenBrowserStyles } from '../accountHostStyles';
import { useLoginFormProbe } from './useLoginFormProbe';
import { createUnifiedLoginModalStyles } from '../loginStyles';

const accessChallengeActions = {
  check: { subtitle: '验证后仅核对登录结果，不会重复提交。', actionLabel: '验证后核对登录' },
  restart: { subtitle: '上次人机验证已提交，需返回登录重新验证。', actionLabel: '返回登录' },
  submit: { subtitle: '上次人机验证尚未提交，过期后需重新验证。', actionLabel: '验证后继续登录' },
  'two-factor': { subtitle: '请在返回后确认二步验证码仍然有效。', actionLabel: '返回二步验证' }
};
const SESSION_ORIGINS = [LINUXDO_URL];
const SITE_TITLES: Record<CustomLoginSite, string> = {
  linuxdo: '登录 linux.do',
  nodeseek: '登录 NodeSeek',
  yaohuo: '登录 妖火'
};

function isLinuxDoDocumentUrl(url: string) {
  return url === LINUXDO_URL || url.startsWith(`${LINUXDO_URL}/`);
}

function headerSubtitleBase(state: CustomLoginState, sessionSummary: string): string {
  if (state.phase === 'two_factor' || (state.phase === 'clean_submit_stage2' && state.submitKind === 'two-factor'))
    return '';
  if (state.phase === 'browser_otp_wait') return '系统浏览器授权（支持 GitHub / Passkey）';
  if (state.phase === 'browser_otp_prepare' || state.phase === 'browser_otp_redeem') return '正在确认浏览器授权';
  if (state.phase === 'session_init' || state.phase === 'verifying') return '正在确认登录状态';
  return sessionSummary.trim();
}

function buildHeaderSubtitle(state: CustomLoginState, sessionSummary: string, proxyEnabled: boolean): string {
  const base = headerSubtitleBase(state, sessionSummary);
  if (!proxyEnabled) return base;
  return base ? `${base} · 已启用代理` : '已启用代理';
}

function WebViewMountTracker({ onMount, generation }: { onMount: () => () => void; generation: string }) {
  useWebViewDocumentMount(onMount, generation);
  return null;
}

type UnifiedLoginModalProps = {
  controller: CustomLoginController;
  verificationBrowser?: VerificationBrowser;
  credentials: Pick<
    ReturnType<typeof useAccountCredentialController>,
    | 'handleCredentialLoginFormMessage'
    | 'pendingCredentialFillSite'
    | 'requestWebViewCredentialFill'
    | 'retireCredentialFillDocument'
  >;
  sessionSummary?: string;
  activeDocumentRef?: RefObject<WebView | null>;
};

export function UnifiedLoginModal({
  controller,
  verificationBrowser,
  credentials,
  activeDocumentRef,
  sessionSummary = ''
}: UnifiedLoginModalProps) {
  const { styles, theme } = useReaderThemeStyles(createUnifiedLoginModalStyles);
  const safeAreaInsets = useContext(SafeAreaInsetsContext);

  const siteLoginWebViewRef = useRef<WebView | null>(null);
  const sessionInitWebViewRef = useRef<WebView | null>(null);
  const [expandedCaptchaAttempt, setExpandedCaptchaAttempt] = useState<string | null>(null);
  const [webViewError, setWebViewError] = useState('');
  const [siteLoginLoadState, setSiteLoginLoadState] = useState<{ key: string; loading: boolean } | null>(null);
  const [loadedLoginForm, setLoadedLoginForm] = useState<{ key: string; url: string; webView: WebView } | null>(null);
  const lastProbedUrlRef = useRef('');
  const probeSequence = useRef(0);
  const siteLoginMainFrameStarted = useRef(false);
  const bindSiteLoginWebView = useCallback(
    (webView: WebView | null) => {
      siteLoginWebViewRef.current = webView;
      if (activeDocumentRef) activeDocumentRef.current = webView;
      siteLoginMainFrameStarted.current = false;
    },
    [activeDocumentRef]
  );
  const bindSessionInitWebView = useCallback((webView: WebView | null) => {
    sessionInitWebViewRef.current = webView;
    if (!webView) ++probeSequence.current;
  }, []);

  const { visible, state } = controller;
  const phase = state?.phase ?? null;
  const captchaPopup = state?.phase === 'captcha_popup_stage1' ? state : null;
  const captchaAttempt = captchaPopup ? `${captchaPopup.sessionId}:${captchaPopup.attemptId}` : null;
  const captchaExpanded = captchaAttempt !== null && expandedCaptchaAttempt === captchaAttempt;
  const attemptId = state?.attemptId ?? null;
  const site = state?.site ?? null;
  const siteLoginWebViewKey = `${site}:${state?.sessionId}:${phase}:${attemptId}:${controller.siteLoginWebViewKey}`;
  const sessionInitKey = `${site}:${state?.sessionId}:session-init:${attemptId}`;
  const currentSessionInitKey = useCommittedRef(
    visible && phase === 'session_init' && !controller.webViewBlockMessage ? sessionInitKey : null
  );
  const currentSiteLoginKey = useCommittedRef(
    visible && (phase === 'site_login_webview' || phase === 'github_oauth') && !controller.webViewBlockMessage
      ? siteLoginWebViewKey
      : null
  );
  const loginFormAdapter = LOGIN_FORM_ADAPTERS[site ?? 'nodeseek'];
  const siteLoginFormEnabled = visible && phase === 'site_login_webview' && !controller.webViewBlockMessage;
  const siteLoginForm = useLoginFormProbe({
    adapter: loginFormAdapter,
    enabled: siteLoginFormEnabled,
    webViewKey: siteLoginWebViewKey,
    webViewRef: siteLoginWebViewRef,
    onRetired: (attempt) => {
      if (site) credentials.retireCredentialFillDocument(site, attempt);
    }
  });
  const currentLoginForm =
    siteLoginFormEnabled && loadedLoginForm?.key === siteLoginWebViewKey ? loadedLoginForm : null;

  const retireSiteLoginForm = () => {
    siteLoginForm.retire();
    setLoadedLoginForm(null);
  };

  const fallbackState = state?.phase === 'site_login_webview' || state?.phase === 'github_oauth' ? state : null;
  const keyboard = useAndroidModalKeyboard(visible && !fallbackState && phase !== 'access_challenge');

  // The verification sheet covers the form while its keyboard is dismissed.
  useEffect(() => {
    if (!visible) return;
    if (
      phase === 'captcha_popup_stage1' ||
      phase === 'site_login_webview' ||
      phase === 'github_oauth' ||
      phase === 'session_init'
    ) {
      Keyboard.dismiss();
    }
  }, [phase, visible]);

  useEffect(() => {
    setWebViewError('');
    setLoadedLoginForm(null);
    setSiteLoginLoadState(null);
    lastProbedUrlRef.current = '';
  }, [controller.webViewBlockMessage, siteLoginWebViewKey, visible]);

  if (!visible || !state) {
    return null;
  }

  const trackDocument = (slot: LoginWebViewDocument['slot']) => () =>
    controller.mountWebViewDocument({ site: state.site, sessionId: state.sessionId, slot });
  const siteLoginDocumentIsCurrent = () =>
    currentSiteLoginKey.current === siteLoginWebViewKey && !!siteLoginWebViewRef.current;
  const sessionInitDocumentIsCurrent = () =>
    currentSessionInitKey.current === sessionInitKey && !!sessionInitWebViewRef.current;

  const dismissView = (action: 'back' | 'close-button' | 'hardware-back') => {
    if (!controller.isCurrentView()) return;
    if (action === 'hardware-back' && captchaPopup) {
      if (captchaExpanded) setExpandedCaptchaAttempt(null);
      else controller.onStage1Close('userDismiss');
      return;
    }
    Keyboard.dismiss();
    if (action === 'back' || (action === 'hardware-back' && controller.canGoBack)) controller.goBack();
    else controller.closeCustomLogin(action);
  };
  const handleBack = () => dismissView('back');
  const handleClose = () => dismissView('close-button');

  const useLoginTransport = verificationBrowser?.encryptedDns;
  const injectLinuxDoProbeOnce = (
    webView: WebView | null,
    url: string,
    scopeKey: string,
    probe = LINUXDO_WEBVIEW_PROBE_SCRIPT
  ) => {
    if (!webView || !isLinuxDoDocumentUrl(url)) return;
    const normalized = `${scopeKey}:${url.split('#', 1)[0]}`;
    if (lastProbedUrlRef.current === normalized) return;
    lastProbedUrlRef.current = normalized;
    const probeId = ++probeSequence.current;
    webView.injectJavaScript(`window.__WZ_LINUXDO_LOGIN_PROBE_ID__ = ${probeId};\n${probe}`);
  };

  const probeSessionDocument = (url: string) =>
    injectLinuxDoProbeOnce(
      sessionInitWebViewRef.current,
      url,
      sessionInitKey,
      useLoginTransport ? LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT : LINUXDO_WEBVIEW_PROBE_SCRIPT
    );
  const userAgent = verificationBrowser?.userAgent || undefined;
  const title = SITE_TITLES[state.site];
  const resumeBrowserOtp = state.phase === 'session_init' && state.resumeOtp === true;
  const interactiveChallenge = state.phase === 'session_init' && (state.challengeVisible === true || resumeBrowserOtp);
  const subtitle = buildHeaderSubtitle(state, sessionSummary, controller.proxyEnabled);
  const shouldMountSiteLoginOrGitHub = fallbackState !== null && !controller.webViewBlockMessage;
  const siteLoginLoading =
    shouldMountSiteLoginOrGitHub &&
    (siteLoginLoadState?.key === siteLoginWebViewKey ? siteLoginLoadState.loading : true);
  const failSiteLoginDocument = (message: string) => {
    if (!siteLoginDocumentIsCurrent()) return;
    setSiteLoginLoadState({ key: siteLoginWebViewKey, loading: false });
    retireSiteLoginForm();
    setWebViewError(message);
  };
  const failSessionInit = (message: string) => {
    if (sessionInitDocumentIsCurrent()) controller.onSessionInitError(message, state.attemptId || '');
  };
  const scrollBody = (() => {
    if (state.phase === 'confirmation_pending')
      return (
        <View style={styles.centerContent} accessibilityLiveRegion="polite" testID="login-confirmation-pending">
          <Text style={styles.verificationHint}>{state.notice?.message || '登录已提交，当前账号待确认。'}</Text>
          <AppButton
            style={styles.confirmationAction}
            label="重新核对当前账号"
            variant="primary"
            onPress={() => controller.onPendingConfirmation('retry-confirmation')}
          />
          <AppButton
            style={styles.confirmationAction}
            label="重新登录"
            onPress={() => controller.onPendingConfirmation('restart-login')}
          />
        </View>
      );
    if (state.phase === 'two_factor' || (state.phase === 'clean_submit_stage2' && state.submitKind === 'two-factor')) {
      const challenge = state.phase === 'two_factor' ? state.challenge : state.twoFactorChallenge;
      if (challenge) {
        return (
          <TwoFactorStepView
            challenge={challenge}
            selectedMethod={state.phase === 'two_factor' ? state.selectedMethod : state.selectedSecondFactorMethod}
            codeValue={controller.twoFactorCode}
            notice={state.notice}
            submitting={state.phase === 'clean_submit_stage2'}
            onCodeChange={controller.onTwoFactorCodeChange}
            onSelectMethod={controller.onSelectTwoFactorMethod}
            onSubmit={dismissAnd(controller.onSubmitTwoFactor)}
            onOpenSiteLogin={dismissAnd(controller.onOpenSiteLoginWebView)}
          />
        );
      }
    }

    return (
      <CustomLoginFormView
        userAgent={userAgent}
        state={state}
        form={controller}
        onInlineCaptchaMount={trackDocument('stage1')}
      />
    );
  })();

  const bottomPadding = Math.max(20, safeAreaInsets?.bottom ?? 0);
  const scrollForm = (
    <ScrollView
      overScrollMode="never"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[styles.scrollContent, { paddingBottom: bottomPadding }]}
    >
      {scrollBody}
    </ScrollView>
  );
  const resetSiteLoginDocument = (action: () => void) => {
    setWebViewError('');
    lastProbedUrlRef.current = '';
    retireSiteLoginForm();
    action();
  };

  return (
    <Modal
      visible={visible}
      hardwareAccelerated
      backdropColor={theme.surface}
      animationType="slide"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={() => dismissView('hardware-back')}
    >
      <SafeAreaProvider style={styles.modalSurface}>
        {state.phase === 'access_challenge' ? (
          <>
            {!controller.webViewBlockMessage && (
              <WebViewMountTracker onMount={trackDocument('site-login')} generation={siteLoginWebViewKey} />
            )}
            <AccountVerificationPage
              target={state.site}
              {...verificationBrowser}
              {...accessChallengeActions[state.continuation.kind]}
              onContinue={controller.onAccessChallengeContinue}
              onClose={handleClose}
              blockMessage={controller.webViewBlockMessage}
            />
          </>
        ) : fallbackState ? (
          <SiteLoginWebViewSurface
            state={fallbackState}
            sessionSummary={sessionSummary}
            loading={siteLoginLoading}
            checking={controller.siteLoginWebViewChecking}
            error={controller.webViewBlockMessage || webViewError}
            canFill={!!currentLoginForm && credentials.pendingCredentialFillSite !== fallbackState.site}
            ambiguousUser={controller.ambiguousAccountUser?.username}
            onBack={controller.canGoBack ? handleBack : undefined}
            onClose={handleClose}
            onFill={
              controller.credentialSaved
                ? () => {
                    if (!currentLoginForm || currentLoginForm.webView !== siteLoginWebViewRef.current) return;
                    const attempt = credentials.requestWebViewCredentialFill(fallbackState.site);
                    if (attempt !== null) siteLoginForm.probe(currentLoginForm.url, attempt);
                  }
                : undefined
            }
            onOpenSitePage={() => resetSiteLoginDocument(controller.onSiteLoginWebViewOpenSitePage)}
            onClear={controller.onSiteLoginWebViewClearLogin}
            onCheck={
              controller.ambiguousAccountUser
                ? controller.onConfirmAmbiguousAccount
                : controller.onSiteLoginWebViewCheckLogin
            }
            onRefresh={() => resetSiteLoginDocument(controller.onSiteLoginWebViewRefresh)}
          >
            {shouldMountSiteLoginOrGitHub ? (
              <View
                collapsable={false}
                style={styles.flex}
                pointerEvents={controller.siteLoginWebViewChecking ? 'none' : 'auto'}
              >
                <WebViewMountTracker onMount={trackDocument('site-login')} generation={siteLoginWebViewKey} />
                <AppWebView
                  intent={{ purpose: 'login', site: fallbackState.site }}
                  userAgent={userAgent}
                  key={siteLoginWebViewKey}
                  ref={bindSiteLoginWebView}
                  testID="login-webview"
                  source={{ uri: controller.siteLoginWebViewUrl }}
                  androidLayerType="hardware"
                  javaScriptEnabled
                  javaScriptCanOpenWindowsAutomatically={false}
                  domStorageEnabled
                  cacheEnabled
                  sharedCookiesEnabled
                  thirdPartyCookiesEnabled
                  setSupportMultipleWindows={false}
                  injectedJavaScript={
                    fallbackState.site === 'nodeseek'
                      ? NODESEEK_LOGIN_PROBE_SCRIPT
                      : fallbackState.site === 'linuxdo' &&
                          controller.siteLoginWebViewUrl.startsWith('https://cdk.linux.do/')
                        ? LINUXDO_WEBVIEW_PROBE_SCRIPT
                        : undefined
                  }
                  injectedJavaScriptBeforeContentLoaded={
                    fallbackState.site === 'linuxdo' ? LINUXDO_SESSION_INIT_OBSERVER_SCRIPT : undefined
                  }
                  onShouldStartLoadWithRequest={controller.siteLoginWebViewNavigation}
                  onMainFrameLoadStart={() => {
                    if (!siteLoginDocumentIsCurrent()) return;
                    const kind = siteLoginMainFrameStarted.current ? 'navigation' : 'initial-load';
                    siteLoginMainFrameStarted.current = true;
                    ++probeSequence.current;
                    controller.onSiteLoginNavigation(fallbackState.attemptId, kind);
                    setSiteLoginLoadState({ key: siteLoginWebViewKey, loading: true });
                    lastProbedUrlRef.current = '';
                    retireSiteLoginForm();
                  }}
                  onLoadEnd={(event) => {
                    if (!siteLoginDocumentIsCurrent()) return;
                    const url = event.nativeEvent.url || '';
                    setSiteLoginLoadState({ key: siteLoginWebViewKey, loading: false });
                    if ('code' in event.nativeEvent) return;
                    setWebViewError('');
                    if (siteLoginFormEnabled) {
                      const webView = siteLoginWebViewRef.current;
                      setLoadedLoginForm(
                        webView && loginFormAdapter.matchesUrl(url) ? { key: siteLoginWebViewKey, url, webView } : null
                      );
                    }
                    if (fallbackState.site === 'linuxdo') {
                      injectLinuxDoProbeOnce(
                        siteLoginWebViewRef.current,
                        url,
                        `${fallbackState.phase}:${controller.siteLoginWebViewKey}`
                      );
                    }
                  }}
                  onMessage={(event) => {
                    if (!siteLoginDocumentIsCurrent()) return;
                    if (
                      siteLoginFormEnabled &&
                      credentials.handleCredentialLoginFormMessage(event, siteLoginForm.currentDocument())
                    )
                      return;
                    controller.onSiteLoginWebViewMessage(event, fallbackState.attemptId, probeSequence.current);
                  }}
                  onError={(event) =>
                    failSiteLoginDocument(`登录页面加载失败：${event.nativeEvent.description || '请检查网络后重试。'}`)
                  }
                  onRenderProcessGone={() => failSiteLoginDocument('登录页面已停止，请点击刷新重试。')}
                  style={styles.modalSurface}
                  renderError={() => <View style={styles.modalSurface} />}
                />
              </View>
            ) : null}
          </SiteLoginWebViewSurface>
        ) : (
          <SafeAreaView
            style={styles.modalSurface}
            onTouchStart={recordUserInteraction}
            accessibilityElementsHidden={interactiveChallenge}
            importantForAccessibility={interactiveChallenge ? 'no-hide-descendants' : 'auto'}
          >
            <View
              onLayout={keyboard.onLayout}
              style={[styles.flex, { paddingBottom: keyboard.paddingBottom }]}
              pointerEvents={captchaPopup ? 'none' : 'auto'}
              accessibilityElementsHidden={captchaPopup !== null}
              importantForAccessibility={captchaPopup ? 'no-hide-descendants' : 'auto'}
            >
              <LoginFormHeader
                title={title}
                subtitle={subtitle}
                compact={
                  (!captchaPopup && controller.canGoBack) ||
                  state.phase === 'session_init' ||
                  state.phase.startsWith('browser_otp_') ||
                  (state.phase === 'clean_submit_stage2' && state.submitKind === 'two-factor')
                }
                onBack={!captchaPopup && controller.canGoBack ? handleBack : undefined}
                onClose={handleClose}
              />

              {state.phase === 'preparing' ? (
                <View style={styles.centerContent} testID="unified-login-preparing">
                  {controller.webViewBlockMessage ? (
                    <View style={styles.centerNoticeWrap} accessibilityLiveRegion="polite">
                      <AuthNoticeBox
                        notice={{
                          kind: 'verification-required',
                          tone: 'danger',
                          message: controller.webViewBlockMessage
                        }}
                      />
                    </View>
                  ) : (
                    <LoadingState text="正在准备登录环境…" />
                  )}
                </View>
              ) : (
                scrollForm
              )}
            </View>
            {captchaPopup && captchaAttempt ? (
              <LoginCaptchaSheet
                userAgent={userAgent}
                key={captchaAttempt}
                site={captchaPopup.site}
                provider={captchaPopup.provider}
                nonce={controller.popupCaptchaNonce}
                expanded={captchaExpanded}
                onExpandedChange={(expanded) => setExpandedCaptchaAttempt(expanded ? captchaAttempt : null)}
                onDismiss={() => controller.onStage1Close('userDismiss')}
                shouldMount={controller.shouldMountPopupStage1}
                blockMessage={controller.webViewBlockMessage}
                onToken={controller.onStage1Token}
                onError={(error) => controller.onStage1Error(error.message)}
                onWebViewMount={trackDocument('stage1')}
              />
            ) : null}
          </SafeAreaView>
        )}

        {controller.stage2Request ? (
          <CleanAuthSubmitWebView
            userAgent={userAgent}
            key={`stage2:${controller.stage2Request.site}:${controller.stage2Request.attemptId}`}
            action="credentials"
            request={controller.stage2Request}
            canSubmit={controller.claimStage2Submission}
            onResult={controller.onStage2Result}
            onWebViewMount={trackDocument('stage2')}
          />
        ) : null}

        {controller.sessionInitActive ? (
          <View
            collapsable={false}
            pointerEvents={interactiveChallenge ? 'auto' : 'none'}
            accessibilityElementsHidden={!interactiveChallenge}
            importantForAccessibility={interactiveChallenge ? 'auto' : 'no-hide-descendants'}
            style={interactiveChallenge ? [StyleSheet.absoluteFill, styles.modalSurface] : hiddenBrowserStyles.host}
          >
            {interactiveChallenge ? (
              <SafeAreaView edges={['top']}>
                <LoginFormHeader
                  title="linux.do 安全验证"
                  subtitle="请在原站页面完成验证"
                  compact
                  onClose={handleClose}
                />
                {resumeBrowserOtp ? (
                  <AppButton
                    style={styles.resumeAction}
                    label="继续浏览器授权"
                    disabled={state.phase !== 'session_init' || state.challengeVisible === true}
                    onPress={controller.onContinueBrowserOtp}
                  />
                ) : null}
              </SafeAreaView>
            ) : null}
            <WebViewMountTracker onMount={trackDocument('sessionInit')} generation={sessionInitKey} />
            <AppWebView
              intent={{ purpose: 'session', origins: SESSION_ORIGINS }}
              userAgent={userAgent}
              key={sessionInitKey}
              ref={bindSessionInitWebView}
              testID="linuxdo-session-init-webview"
              source={{ uri: `${LINUXDO_URL}/latest` }}
              androidLayerType="hardware"
              javaScriptEnabled
              javaScriptCanOpenWindowsAutomatically={false}
              domStorageEnabled
              sharedCookiesEnabled
              thirdPartyCookiesEnabled
              setSupportMultipleWindows={false}
              injectedJavaScriptBeforeContentLoaded={
                useLoginTransport ? LINUXDO_DOH_LOGIN_START_SCRIPT : LINUXDO_SESSION_INIT_OBSERVER_SCRIPT
              }
              onShouldStartLoadWithRequest={(request) => shouldOpenLinuxDoLoginWebViewUrl(request.url, 'default')}
              onHttpError={({ nativeEvent }) => {
                if (!sessionInitDocumentIsCurrent()) return;
                if (
                  nativeEvent.hasCfMitigatedChallenge === true &&
                  isLinuxDoDocumentUrl(nativeEvent.url) &&
                  state.attemptId
                )
                  controller.onSessionInitChallenge(state.attemptId);
              }}
              onMainFrameLoadStart={() => {
                if (!sessionInitDocumentIsCurrent()) return;
                ++probeSequence.current;
                controller.onSessionInitNavigation();
                lastProbedUrlRef.current = '';
              }}
              onLoadEnd={(event) => {
                if (!sessionInitDocumentIsCurrent()) return;
                const url = event.nativeEvent.url || '';
                if ('code' in event.nativeEvent) return;
                probeSessionDocument(url);
              }}
              onMessage={(event) => {
                if (!sessionInitDocumentIsCurrent()) return;
                if (useLoginTransport && event.nativeEvent.data === SESSION_DOCUMENT_READY) {
                  probeSessionDocument(event.nativeEvent.url);
                  return;
                }
                controller.onSessionInitMessage(event, state.attemptId || '', probeSequence.current);
              }}
              onError={(event) =>
                failSessionInit(`主站会话初始化失败：${event.nativeEvent.description || '请检查网络后重试。'}`)
              }
              onRenderProcessGone={() => failSessionInit('主站会话初始化页面已停止，请重试。')}
              style={interactiveChallenge ? styles.modalSurface : hiddenBrowserStyles.webView}
              containerStyle={interactiveChallenge ? styles.modalSurface : hiddenBrowserStyles.webView}
              renderError={() => <View style={styles.modalSurface} />}
            />
          </View>
        ) : null}
      </SafeAreaProvider>
    </Modal>
  );
}
