import { useAndroidModalKeyboard } from '@/ui/controls/useAndroidModalKeyboard';
import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { Keyboard, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { CustomLoginSite, CustomLoginState } from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import { shouldOpenLinuxDoLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import {
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  LINUXDO_WEBVIEW_PROBE_SCRIPT,
  NODESEEK_LOGIN_PROBE_SCRIPT
} from '@/platform/network/loginWebViewScripts';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { AppButton } from '@/ui/controls/ButtonControls';
import { AuthNoticeBox, LoadingState } from '@/ui/controls/FeedbackStates';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';
import type { useAccountCredentialController } from '../useAccountCredentialController';
import { useWebViewDocumentMount } from './useWebViewDocumentMount';
import type { CustomLoginController, LoginWebViewDocument } from '../useCustomLoginController';
import { AccountVerificationPage, type VerificationBrowser } from './AccountVerificationPage';
import { CleanAuthSubmitWebView } from './CleanAuthSubmitWebView';
import { CustomLoginFormView } from './CustomLoginFormView';
import { LoginCaptchaSheet } from './LoginCaptchaSheet';
import { LegacyLoginWebViewSurface } from './LegacyLoginWebViewSurface';
import { LoginFormHeader } from './LoginFormLayout';
import { TwoFactorStepView } from './TwoFactorStepView';
import { hiddenBrowserStyles } from '../accountHostStyles';
import { useLoginFormProbe } from './useLoginFormProbe';

const accessChallengeActions = {
  check: { subtitle: '验证后仅核对登录结果，不会重复提交。', actionLabel: '验证后核对登录' },
  restart: { subtitle: '上次人机验证已提交，需返回登录重新验证。', actionLabel: '返回登录' },
  submit: { subtitle: '上次人机验证尚未提交，过期后需重新验证。', actionLabel: '验证后继续登录' },
  'two-factor': { subtitle: '请在返回后确认二步验证码仍然有效。', actionLabel: '返回二步验证' }
};
const SITE_TITLES: Record<CustomLoginSite, string> = {
  linuxdo: '登录 linux.do',
  nodeseek: '登录 NodeSeek',
  yaohuo: '登录 妖火'
};

function isLinuxDoDocumentUrl(url: string) {
  return url === LINUXDO_URL || url.startsWith(`${LINUXDO_URL}/`);
}

function buildHeaderSubtitle(state: CustomLoginState, sessionSummary: string, proxyEnabled: boolean): string {
  let base = sessionSummary.trim();
  if (state.phase === 'two_factor' || (state.phase === 'clean_submit_stage2' && state.submitKind === 'two-factor')) {
    base = '';
  } else if (state.phase === 'github_oauth') {
    base = '应用内 GitHub 授权 · 支持切后台确认 2FA';
  } else if (state.phase === 'browser_otp_wait') {
    base = '系统浏览器授权（支持 GitHub / Passkey）';
  } else if (state.phase === 'browser_otp_prepare' || state.phase === 'browser_otp_redeem') {
    base = '正在确认浏览器授权';
  } else if (state.phase === 'legacy_webview') {
    base = state.legacyReason === 'nodeseek-email-signin' ? '完成邮箱登录验证' : '原站网页登录';
  } else if (state.phase === 'session_init' || state.phase === 'verifying') {
    base = '正在确认登录状态';
  }
  if (!proxyEnabled) return base;
  return base ? `${base} · 已启用代理` : '已启用代理';
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const fontSize = createUiFontSizer(settings);
  return StyleSheet.create({
    modalSurface: {
      flex: 1,
      backgroundColor: theme.surface
    },
    flex: {
      flex: 1
    },
    scrollContent: {
      flexGrow: 1
    },
    centerContent: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      paddingHorizontal: 20,
      gap: 12
    },
    centerNoticeWrap: {
      width: '100%',
      maxWidth: 480
    },
    confirmationAction: { minHeight: 48, justifyContent: 'center' },
    resumeAction: { minHeight: 48, justifyContent: 'center', marginHorizontal: 16 },
    verificationHint: {
      textAlign: 'center',
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(fontSize(12), fontSize(18))
    }
  });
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
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const safeAreaInsets = useContext(SafeAreaInsetsContext);

  const legacyWebViewRef = useRef<WebView | null>(null);
  const sessionInitWebViewRef = useRef<WebView | null>(null);
  const [expandedCaptchaAttempt, setExpandedCaptchaAttempt] = useState<string | null>(null);
  const [webViewError, setWebViewError] = useState('');
  const [legacyLoadState, setLegacyLoadState] = useState<{ key: string; loading: boolean } | null>(null);
  const [loadedLoginForm, setLoadedLoginForm] = useState<{ key: string; url: string; webView: WebView } | null>(null);
  const lastProbedUrlRef = useRef('');
  const probeSequence = useRef(0);
  const legacyMainFrameStarted = useRef(false);
  const bindLegacyWebView = useCallback(
    (webView: WebView | null) => {
      legacyWebViewRef.current = webView;
      if (activeDocumentRef) activeDocumentRef.current = webView;
      legacyMainFrameStarted.current = false;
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
  const legacyWebViewKey = `${site}:${state?.sessionId}:${phase}:${attemptId}:${controller.legacyWebViewKey}`;
  const sessionInitKey = `${site}:${state?.sessionId}:session-init:${attemptId}`;
  const currentSessionInitKey = useCommittedRef(
    visible && phase === 'session_init' && !controller.webViewBlockMessage ? sessionInitKey : null
  );
  const currentLegacyKey = useCommittedRef(
    visible && (phase === 'legacy_webview' || phase === 'github_oauth') && !controller.webViewBlockMessage
      ? legacyWebViewKey
      : null
  );
  const loginFormAdapter = LOGIN_FORM_ADAPTERS[site ?? 'nodeseek'];
  const legacyLoginFormEnabled = visible && phase === 'legacy_webview' && !controller.webViewBlockMessage;
  const legacyLoginForm = useLoginFormProbe({
    adapter: loginFormAdapter,
    enabled: legacyLoginFormEnabled,
    webViewKey: legacyWebViewKey,
    webViewRef: legacyWebViewRef,
    onRetired: (attempt) => {
      if (site) credentials.retireCredentialFillDocument(site, attempt);
    }
  });
  const currentLoginForm = legacyLoginFormEnabled && loadedLoginForm?.key === legacyWebViewKey ? loadedLoginForm : null;

  const retireLegacyLoginForm = () => {
    legacyLoginForm.retire();
    setLoadedLoginForm(null);
  };

  const fallbackState = state?.phase === 'legacy_webview' || state?.phase === 'github_oauth' ? state : null;
  const keyboard = useAndroidModalKeyboard(visible && !fallbackState && phase !== 'access_challenge');

  // The verification sheet covers the form while its keyboard is dismissed.
  useEffect(() => {
    if (!visible) return;
    if (
      phase === 'captcha_popup_stage1' ||
      phase === 'legacy_webview' ||
      phase === 'github_oauth' ||
      phase === 'session_init'
    ) {
      Keyboard.dismiss();
    }
  }, [phase, visible]);

  useEffect(() => {
    setWebViewError('');
    setLoadedLoginForm(null);
    setLegacyLoadState(null);
    lastProbedUrlRef.current = '';
  }, [controller.webViewBlockMessage, legacyWebViewKey, visible]);

  if (!visible || !state) {
    return null;
  }

  const trackDocument = (slot: LoginWebViewDocument['slot'], generation: string) => () =>
    controller.mountWebViewDocument({ site: state.site, sessionId: state.sessionId, slot, generation });
  const legacyDocumentIsCurrent = () => currentLegacyKey.current === legacyWebViewKey && !!legacyWebViewRef.current;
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

  const injectLinuxDoProbeOnce = (webView: WebView | null, url: string, scopeKey: string) => {
    if (!webView || !isLinuxDoDocumentUrl(url)) return;
    const normalized = `${scopeKey}:${url.split('#', 1)[0]}`;
    if (lastProbedUrlRef.current === normalized) return;
    lastProbedUrlRef.current = normalized;
    const probeId = ++probeSequence.current;
    webView.injectJavaScript(`window.__WZ_LINUXDO_LOGIN_PROBE_ID__ = ${probeId};\n${LINUXDO_WEBVIEW_PROBE_SCRIPT}`);
  };

  const title = SITE_TITLES[state.site];
  const resumeBrowserOtp = state.phase === 'session_init' && state.resumeOtp === true;
  const interactiveChallenge = state.phase === 'session_init' && (state.challengeVisible === true || resumeBrowserOtp);
  const subtitle = buildHeaderSubtitle(state, sessionSummary, controller.proxyEnabled);
  const shouldMountLegacyOrGitHub = fallbackState !== null && !controller.webViewBlockMessage;
  const legacyLoading =
    shouldMountLegacyOrGitHub && (legacyLoadState?.key === legacyWebViewKey ? legacyLoadState.loading : true);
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
            onSubmit={() => {
              Keyboard.dismiss();
              controller.onSubmitTwoFactor();
            }}
            onFallbackLegacy={() => {
              Keyboard.dismiss();
              controller.onOpenLegacyWebView();
            }}
          />
        );
      }
    }

    return (
      <CustomLoginFormView
        userAgent={verificationBrowser?.userAgent || undefined}
        state={state}
        form={controller}
        onInlineCaptchaMount={trackDocument('stage1', controller.inlineCaptchaNonce)}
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
  const resetLegacyDocument = (action: () => void) => {
    setWebViewError('');
    lastProbedUrlRef.current = '';
    retireLegacyLoginForm();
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
              <WebViewMountTracker onMount={trackDocument('legacy', legacyWebViewKey)} generation={legacyWebViewKey} />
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
          <LegacyLoginWebViewSurface
            state={fallbackState}
            sessionSummary={sessionSummary}
            loading={legacyLoading}
            checking={controller.legacyWebViewChecking}
            error={controller.webViewBlockMessage || webViewError}
            canFill={!!currentLoginForm && credentials.pendingCredentialFillSite !== fallbackState.site}
            ambiguousUser={controller.ambiguousAccountUser?.username}
            onBack={controller.canGoBack ? handleBack : undefined}
            onClose={handleClose}
            onFill={
              controller.credentialSaved
                ? () => {
                    if (!currentLoginForm || currentLoginForm.webView !== legacyWebViewRef.current) return;
                    const attempt = credentials.requestWebViewCredentialFill(fallbackState.site);
                    if (attempt !== null) legacyLoginForm.probe(currentLoginForm.url, attempt);
                  }
                : undefined
            }
            onOpenSitePage={() => resetLegacyDocument(controller.onLegacyWebViewOpenSitePage)}
            onClear={controller.onLegacyWebViewClearLogin}
            onCheck={
              controller.ambiguousAccountUser
                ? controller.onConfirmAmbiguousAccount
                : controller.onLegacyWebViewCheckLogin
            }
            onRefresh={() => resetLegacyDocument(controller.onLegacyWebViewRefresh)}
          >
            {shouldMountLegacyOrGitHub ? (
              <View
                collapsable={false}
                style={styles.flex}
                pointerEvents={controller.legacyWebViewChecking ? 'none' : 'auto'}
              >
                <WebViewMountTracker
                  onMount={trackDocument('legacy', legacyWebViewKey)}
                  generation={legacyWebViewKey}
                />
                <WebView
                  userAgent={verificationBrowser?.userAgent || undefined}
                  key={legacyWebViewKey}
                  ref={bindLegacyWebView}
                  testID="login-webview"
                  source={{ uri: controller.legacyWebViewUrl }}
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
                          controller.legacyWebViewUrl.startsWith('https://cdk.linux.do/')
                        ? LINUXDO_WEBVIEW_PROBE_SCRIPT
                        : undefined
                  }
                  injectedJavaScriptBeforeContentLoaded={
                    fallbackState.site === 'linuxdo' ? LINUXDO_SESSION_INIT_OBSERVER_SCRIPT : undefined
                  }
                  onShouldStartLoadWithRequest={controller.legacyWebViewNavigation}
                  onMainFrameLoadStart={() => {
                    if (!legacyDocumentIsCurrent()) return;
                    const kind = legacyMainFrameStarted.current ? 'navigation' : 'initial-load';
                    legacyMainFrameStarted.current = true;
                    ++probeSequence.current;
                    controller.onLegacyNavigation(fallbackState.attemptId, kind);
                    setLegacyLoadState({ key: legacyWebViewKey, loading: true });
                    lastProbedUrlRef.current = '';
                    retireLegacyLoginForm();
                  }}
                  onLoadEnd={(event) => {
                    if (!legacyDocumentIsCurrent()) return;
                    const url = event.nativeEvent.url || '';
                    setLegacyLoadState({ key: legacyWebViewKey, loading: false });
                    if ('code' in event.nativeEvent) return;
                    setWebViewError('');
                    if (legacyLoginFormEnabled) {
                      const webView = legacyWebViewRef.current;
                      setLoadedLoginForm(
                        webView && loginFormAdapter.matchesUrl(url) ? { key: legacyWebViewKey, url, webView } : null
                      );
                    }
                    if (fallbackState.site === 'linuxdo') {
                      injectLinuxDoProbeOnce(
                        legacyWebViewRef.current,
                        url,
                        `${fallbackState.phase}:${controller.legacyWebViewKey}`
                      );
                    }
                  }}
                  onMessage={(event) => {
                    if (!legacyDocumentIsCurrent()) return;
                    if (
                      legacyLoginFormEnabled &&
                      credentials.handleCredentialLoginFormMessage(event, legacyLoginForm.currentDocument())
                    )
                      return;
                    controller.onLegacyWebViewMessage(event, fallbackState.attemptId, probeSequence.current);
                  }}
                  onError={(event) => {
                    if (!legacyDocumentIsCurrent()) return;
                    setLegacyLoadState({ key: legacyWebViewKey, loading: false });
                    retireLegacyLoginForm();
                    setWebViewError(`登录页面加载失败：${event.nativeEvent.description || '请检查网络后重试。'}`);
                  }}
                  onRenderProcessGone={() => {
                    if (!legacyDocumentIsCurrent()) return;
                    setLegacyLoadState({ key: legacyWebViewKey, loading: false });
                    retireLegacyLoginForm();
                    setWebViewError('登录页面已停止，请点击刷新重试。');
                  }}
                  style={styles.modalSurface}
                  renderError={() => <View style={styles.modalSurface} />}
                />
              </View>
            ) : null}
          </LegacyLoginWebViewSurface>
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
              ) : Platform.OS === 'android' ? (
                scrollForm
              ) : (
                <KeyboardAvoidingView behavior="height" style={styles.flex}>
                  {scrollForm}
                </KeyboardAvoidingView>
              )}
            </View>
            {captchaPopup && captchaAttempt ? (
              <LoginCaptchaSheet
                userAgent={verificationBrowser?.userAgent || undefined}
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
                onWebViewMount={trackDocument('stage1', controller.popupCaptchaNonce)}
              />
            ) : null}
          </SafeAreaView>
        )}

        {controller.stage2Request ? (
          <CleanAuthSubmitWebView
            userAgent={verificationBrowser?.userAgent || undefined}
            key={`stage2:${controller.stage2Request.site}:${controller.stage2Request.attemptId}`}
            request={controller.stage2Request}
            canSubmit={controller.claimStage2Submission}
            onResult={controller.onStage2Result}
            onWebViewMount={trackDocument('stage2', controller.stage2Request.attemptId)}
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
            <WebViewMountTracker onMount={trackDocument('sessionInit', sessionInitKey)} generation={sessionInitKey} />
            <WebView
              userAgent={verificationBrowser?.userAgent || undefined}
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
              injectedJavaScriptBeforeContentLoaded={LINUXDO_SESSION_INIT_OBSERVER_SCRIPT}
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
                injectLinuxDoProbeOnce(sessionInitWebViewRef.current, url, `session-init:${state.attemptId ?? ''}`);
              }}
              onMessage={(event) => {
                if (sessionInitDocumentIsCurrent())
                  controller.onSessionInitMessage(event, state.attemptId || '', probeSequence.current);
              }}
              onError={(event) => {
                if (!sessionInitDocumentIsCurrent()) return;
                controller.onSessionInitError(
                  `主站会话初始化失败：${event.nativeEvent.description || '请检查网络后重试。'}`,
                  state.attemptId || ''
                );
              }}
              onRenderProcessGone={() => {
                if (!sessionInitDocumentIsCurrent()) return;
                controller.onSessionInitError('主站会话初始化页面已停止，请重试。', state.attemptId || '');
              }}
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
