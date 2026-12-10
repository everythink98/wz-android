import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Keyboard, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { ArrowLeft, House, KeyRound, LogOut, RefreshCw, ShieldCheck } from 'lucide-react-native';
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
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { AuthNoticeBox, LoadingState } from '@/ui/controls/FeedbackStates';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { LoginWebViewAction, LoginWebViewSurface } from '@/ui/navigation/LoginWebViewModal';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';
import type { useAccountCredentialController } from '../useAccountCredentialController';
import type { CustomLoginController } from '../useCustomLoginController';
import { CleanAuthSubmitWebView } from './CleanAuthSubmitWebView';
import { CustomLoginFormView } from './CustomLoginFormView';
import { LoginCaptchaSheet } from './LoginCaptchaSheet';
import { LoginFormHeader } from './LoginFormLayout';
import { TwoFactorStepView } from './TwoFactorStepView';
import { useLoginFormProbe } from './useLoginFormProbe';

const SITE_TITLES: Record<CustomLoginSite, string> = {
  linuxdo: '登录 linux.do',
  nodeseek: '登录 NodeSeek',
  yaohuo: '登录 妖火'
};

function isLinuxDoDocumentUrl(url: string) {
  return url === LINUXDO_URL || url.startsWith(`${LINUXDO_URL}/`);
}

function getLegacyWebViewTitle(state: Extract<CustomLoginState, { phase: 'legacy_webview' | 'github_oauth' }>): string {
  if (state.site === 'linuxdo') {
    return state.phase === 'github_oauth' ? '应用内 GitHub 登录' : 'linux.do 登录';
  }
  if (state.site === 'nodeseek') {
    return 'NodeSeek 登录 / 验证';
  }
  return '妖火登录';
}

function getLegacyWebViewSubtitle(
  state: Extract<CustomLoginState, { phase: 'legacy_webview' | 'github_oauth' }>,
  sessionSummary: string
): string {
  if (state.phase === 'github_oauth') {
    return '完成 GitHub 授权后将自动返回主站，支持切后台确认 2FA';
  }
  return sessionSummary;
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
    verificationHint: {
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(fontSize(12), fontSize(18))
    },
    webView: {
      flex: 1,
      backgroundColor: theme.surface
    },
    webViewPlaceholder: {
      flex: 1,
      backgroundColor: theme.surface
    },
    hiddenWebViewHost: {
      position: 'absolute',
      top: 0,
      left: 0,
      width: 1,
      height: 1,
      overflow: 'hidden',
      opacity: 0,
      zIndex: -1,
      elevation: -1
    },
    hiddenWebView: {
      flex: 0,
      width: 1,
      height: 1,
      opacity: 0,
      backgroundColor: 'transparent'
    }
  });
}

function WebViewMountTracker({ onMountChange }: { onMountChange: (mounted: boolean) => void }) {
  const callbackRef = useCommittedRef(onMountChange);
  const reportMount = useCallback(
    (mounted: boolean) => {
      callbackRef.current(mounted);
    },
    [callbackRef]
  );
  useLayoutEffect(() => {
    reportMount(true);
    return () => {
      reportMount(false);
    };
  }, [reportMount]);
  return null;
}

export type UnifiedLoginModalProps = {
  controller: CustomLoginController;
  credentials: Pick<
    ReturnType<typeof useAccountCredentialController>,
    | 'handleCredentialLoginFormMessage'
    | 'pendingCredentialFillSite'
    | 'requestWebViewCredentialFill'
    | 'retireCredentialFillDocument'
  >;
  sessionSummary?: string;
};

export function UnifiedLoginModal({ controller, credentials, sessionSummary = '' }: UnifiedLoginModalProps) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const safeAreaInsets = useContext(SafeAreaInsetsContext);

  const legacyWebViewRef = useRef<WebView | null>(null);
  const sessionInitWebViewRef = useRef<WebView | null>(null);
  const [stage1Mounted, setStage1Mounted] = useState(false);
  const [expandedCaptchaAttempt, setExpandedCaptchaAttempt] = useState<string | null>(null);
  const [webViewError, setWebViewError] = useState('');
  const [legacyLoadState, setLegacyLoadState] = useState<{ key: string; loading: boolean } | null>(null);
  const [loadedLoginForm, setLoadedLoginForm] = useState<{ key: string; url: string; webView: WebView } | null>(null);
  const lastProbedUrlRef = useRef('');
  const probeSequence = useRef(0);
  const legacyMainFrameStarted = useRef(false);
  const bindLegacyWebView = useCallback((webView: WebView | null) => {
    legacyWebViewRef.current = webView;
    legacyMainFrameStarted.current = false;
  }, []);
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
  const legacyWebViewKey = `${site}-${phase}-${attemptId}-${controller.legacyWebViewKey}`;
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

  const isScrollFormPhase =
    phase === 'custom_form' ||
    phase === 'session_init' ||
    phase === 'confirmation_pending' ||
    phase === 'captcha_popup_stage1' ||
    phase === 'clean_submit_stage2' ||
    phase === 'two_factor' ||
    phase === 'browser_otp_wait' ||
    phase === 'browser_otp_prepare' ||
    phase === 'browser_otp_redeem' ||
    (phase === 'verifying' && state?.phase === 'verifying' && state.returnPhaseOnUnconfirmed !== 'legacy_webview');

  // Refer to ModalSheetFrame.tsx:140-167, 199-218 for Android KeyboardAvoidingView handling.
  const [androidKeyboardResetKey, setAndroidKeyboardResetKey] = useState(0);
  const [androidKeyboardVisible, setAndroidKeyboardVisible] = useState(false);
  const [initialKeyboardTop, setInitialKeyboardTop] = useState<number>();
  const [windowBottom, setWindowBottom] = useState(0);

  useLayoutEffect(() => {
    if (Platform.OS !== 'android' || !visible || !isScrollFormPhase) {
      setAndroidKeyboardVisible(false);
      setInitialKeyboardTop(undefined);
      setWindowBottom(0);
      return;
    }
    setAndroidKeyboardVisible(Keyboard.isVisible());
    setInitialKeyboardTop(Keyboard.metrics()?.screenY);
    const showSubscription = Keyboard.addListener('keyboardDidShow', () => {
      setInitialKeyboardTop(undefined);
      setAndroidKeyboardVisible(true);
    });
    const hideSubscription = Keyboard.addListener('keyboardDidHide', () => {
      setAndroidKeyboardVisible(false);
      setInitialKeyboardTop(undefined);
      setAndroidKeyboardResetKey((current) => current + 1);
    });
    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, [isScrollFormPhase, visible]);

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

  const stage1MountCallbackRef = useCommittedRef(controller.onStage1MountChange);
  const handleStage1MountChange = useCallback(
    (mounted: boolean) => {
      setStage1Mounted(mounted);
      stage1MountCallbackRef.current(mounted);
    },
    [stage1MountCallbackRef]
  );

  if (!visible || !state) {
    return null;
  }

  const handleBack = () => {
    Keyboard.dismiss();
    controller.goBack();
  };

  const handleClose = () => {
    Keyboard.dismiss();
    controller.closeCustomLogin();
  };

  const handleModalRequestClose = () => {
    if (captchaPopup) {
      if (captchaExpanded) setExpandedCaptchaAttempt(null);
      else controller.onStage1Close('userDismiss');
      return;
    }
    if (controller.canGoBack) {
      handleBack();
      return;
    }
    handleClose();
  };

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
  const fallbackState = state.phase === 'legacy_webview' || state.phase === 'github_oauth' ? state : null;
  const shouldMountLegacyOrGitHub = fallbackState !== null && !controller.webViewBlockMessage;
  const legacyLoading =
    shouldMountLegacyOrGitHub && (legacyLoadState?.key === legacyWebViewKey ? legacyLoadState.loading : true);
  // Double-guard Stage 1 unmount -> Stage 2 mount barrier (controller also gates stage2Request on !stage1Mounted).
  const shouldMountStage2 =
    !stage1Mounted &&
    !controller.webViewBlockMessage &&
    controller.stage2Request !== null &&
    (state.phase === 'clean_submit_stage2' || state.phase === 'browser_otp_redeem');

  const scrollBody = (() => {
    if (state.phase === 'confirmation_pending')
      return (
        <View style={styles.centerContent} accessibilityLiveRegion="polite" testID="login-confirmation-pending">
          <Text style={styles.verificationHint}>{state.notice?.message || '登录已提交，当前账号待确认。'}</Text>
          <AppButton
            label="重新核对当前账号"
            variant="primary"
            onPress={() => controller.onPendingConfirmation('retry-confirmation')}
          />
          <AppButton label="重新登录" onPress={() => controller.onPendingConfirmation('restart-login')} />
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
        state={state}
        accountValue={controller.accountValue}
        secretValue={controller.secretValue}
        credentialSaved={controller.credentialSaved}
        credentialFillPending={controller.credentialFillBusy}
        proxyEnabled={controller.proxyEnabled}
        webViewBlockMessage={controller.webViewBlockMessage}
        browserOtpBlockMessage={controller.browserOtpBlockMessage}
        inlineCaptchaNonce={controller.inlineCaptchaNonce}
        mountInlineCaptcha={controller.shouldMountInlineStage1}
        onAccountChange={controller.onAccountChange}
        onSecretChange={controller.onSecretChange}
        onFillSavedCredential={controller.onFillSavedCredential}
        onSelectYaohuoEngine={controller.onSelectYaohuoEngine}
        onInlineCaptchaToken={(payload) => controller.onStage1Token(payload)}
        onInlineCaptchaExpired={controller.onStage1Expired}
        onInlineCaptchaError={(error) => controller.onStage1Error(error.message)}
        onInlineCaptchaReset={controller.onInlineCaptchaReset}
        onInlineCaptchaMountChange={handleStage1MountChange}
        onSubmit={() => {
          Keyboard.dismiss();
          controller.onSubmitForm();
        }}
        onStartBrowserOtp={controller.onStartBrowserOtp}
        onReopenBrowserOtp={controller.onReopenBrowserOtp}
        onSwitchBrowserOtpToGitHub={() => {
          Keyboard.dismiss();
          controller.onSwitchBrowserOtpToGitHub();
        }}
        onCancelBrowserOtpWait={controller.onCancelBrowserOtpWait}
        onStartGitHubOAuth={() => {
          Keyboard.dismiss();
          controller.onOpenGitHubPathA();
        }}
        onOpenLegacyWebView={() => {
          Keyboard.dismiss();
          controller.onOpenLegacyWebView();
        }}
        onConfirmAmbiguousAccount={controller.onConfirmAmbiguousAccount}
        onRetryAmbiguousAccount={controller.onRetryAmbiguousAccount}
      />
    );
  })();

  const bottomPadding = Math.max(20, safeAreaInsets?.bottom ?? 0);
  const legacyNoticeError =
    fallbackState?.notice && (fallbackState.notice.tone === 'error' || fallbackState.notice.tone === 'warning')
      ? fallbackState.notice.message
      : '';
  const legacyError = controller.webViewBlockMessage || webViewError || legacyNoticeError;
  const legacyPrompt = fallbackState?.notice?.tone === 'info' ? fallbackState.notice.message : '';

  return (
    <Modal
      visible={visible}
      hardwareAccelerated
      backdropColor={theme.surface}
      animationType="slide"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleModalRequestClose}
    >
      <SafeAreaProvider style={styles.modalSurface}>
        {fallbackState ? (
          <LoginWebViewSurface
            containerTestID={
              fallbackState.phase === 'github_oauth' ? 'unified-login-github-oauth' : 'unified-login-legacy-webview'
            }
            headerTestID="unified-login-header"
            closeTestID="unified-login-close"
            backAction={
              controller.canGoBack ? (
                <IconButton testID="unified-login-back" icon={ArrowLeft} iconOnly label="返回" onPress={handleBack} />
              ) : undefined
            }
            title={getLegacyWebViewTitle(fallbackState)}
            subtitle={getLegacyWebViewSubtitle(fallbackState, sessionSummary)}
            loading={!controller.webViewBlockMessage && legacyLoading && !controller.legacyWebViewChecking}
            loadingText={fallbackState.phase === 'github_oauth' ? '正在打开 GitHub 授权页面…' : '正在打开登录页面…'}
            error={legacyError}
            onClose={handleClose}
            actions={
              fallbackState.phase === 'legacy_webview' ? (
                <>
                  {controller.credentialSaved ? (
                    <LoginWebViewAction
                      icon={KeyRound}
                      label="填入已保存登录信息"
                      displayLabel="填入"
                      disabled={
                        !currentLoginForm ||
                        controller.legacyWebViewChecking ||
                        credentials.pendingCredentialFillSite === fallbackState.site
                      }
                      onPress={() => {
                        if (!currentLoginForm || currentLoginForm.webView !== legacyWebViewRef.current) return;
                        const attempt = credentials.requestWebViewCredentialFill(fallbackState.site);
                        if (attempt !== null) legacyLoginForm.probe(currentLoginForm.url, attempt);
                      }}
                    />
                  ) : null}
                  {fallbackState.site !== 'nodeseek' ? (
                    <LoginWebViewAction
                      icon={fallbackState.site === 'linuxdo' ? ShieldCheck : House}
                      label={fallbackState.site === 'linuxdo' ? '网站验证' : '妖火首页'}
                      disabled={controller.legacyWebViewChecking}
                      onPress={() => {
                        setWebViewError('');
                        lastProbedUrlRef.current = '';
                        retireLegacyLoginForm();
                        controller.onLegacyWebViewOpenSitePage();
                      }}
                    />
                  ) : null}
                  <LoginWebViewAction
                    testID="legacy-webview-clear-button"
                    icon={LogOut}
                    label="清除登录"
                    danger
                    disabled={controller.legacyWebViewChecking}
                    onPress={controller.onLegacyWebViewClearLogin}
                  />
                </>
              ) : undefined
            }
            footer={legacyPrompt ? <Text style={styles.verificationHint}>{legacyPrompt}</Text> : undefined}
            primaryAction={
              <LoginWebViewAction
                testID="legacy-webview-check-button"
                icon={ShieldCheck}
                primary
                label={
                  controller.ambiguousAccountUser
                    ? `确认使用 @${controller.ambiguousAccountUser.username}`
                    : controller.legacyWebViewChecking
                      ? '正在检测…'
                      : '检测登录'
                }
                loading={controller.legacyWebViewChecking}
                onPress={
                  controller.ambiguousAccountUser
                    ? controller.onConfirmAmbiguousAccount
                    : controller.onLegacyWebViewCheckLogin
                }
              />
            }
            refreshAction={
              <LoginWebViewAction
                testID="legacy-webview-refresh-button"
                icon={RefreshCw}
                label="刷新页面"
                displayLabel=""
                disabled={controller.legacyWebViewChecking}
                onPress={() => {
                  setWebViewError('');
                  lastProbedUrlRef.current = '';
                  retireLegacyLoginForm();
                  controller.onLegacyWebViewRefresh();
                }}
              />
            }
          >
            {shouldMountLegacyOrGitHub ? (
              <View
                collapsable={false}
                style={styles.flex}
                pointerEvents={controller.legacyWebViewChecking ? 'none' : 'auto'}
              >
                <WebViewMountTracker onMountChange={controller.onLegacyWebViewMountChange} />
                <WebView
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
                    const kind = legacyMainFrameStarted.current ? 'navigation' : 'initial-load';
                    legacyMainFrameStarted.current = true;
                    ++probeSequence.current;
                    controller.onLegacyNavigation(fallbackState.attemptId, kind);
                    setLegacyLoadState({ key: legacyWebViewKey, loading: true });
                    lastProbedUrlRef.current = '';
                    retireLegacyLoginForm();
                  }}
                  onLoadEnd={(event) => {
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
                    if (
                      legacyLoginFormEnabled &&
                      credentials.handleCredentialLoginFormMessage(event, legacyLoginForm.currentDocument())
                    )
                      return;
                    controller.onLegacyWebViewMessage(event, fallbackState.attemptId, probeSequence.current);
                  }}
                  onError={(event) => {
                    setLegacyLoadState({ key: legacyWebViewKey, loading: false });
                    retireLegacyLoginForm();
                    setWebViewError(`登录页面加载失败：${event.nativeEvent.description || '请检查网络后重试。'}`);
                  }}
                  onRenderProcessGone={() => {
                    setLegacyLoadState({ key: legacyWebViewKey, loading: false });
                    retireLegacyLoginForm();
                    setWebViewError('登录页面已停止，请点击刷新重试。');
                  }}
                  style={styles.webView}
                  renderError={() => <View style={styles.webViewPlaceholder} />}
                />
              </View>
            ) : null}
          </LoginWebViewSurface>
        ) : (
          <SafeAreaView
            style={styles.modalSurface}
            onTouchStart={recordUserInteraction}
            accessibilityElementsHidden={interactiveChallenge}
            importantForAccessibility={interactiveChallenge ? 'no-hide-descendants' : 'auto'}
          >
            <View
              style={styles.flex}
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
                <KeyboardAvoidingView
                  key={Platform.OS === 'android' ? `${visible}-${androidKeyboardResetKey}` : undefined}
                  behavior="height"
                  enabled={visible && (Platform.OS !== 'android' || androidKeyboardVisible)}
                  onLayout={
                    initialKeyboardTop === undefined
                      ? undefined
                      : ({ nativeEvent: { layout } }) => setWindowBottom(layout.y + layout.height)
                  }
                  style={[
                    styles.flex,
                    initialKeyboardTop !== undefined && {
                      paddingBottom: Math.max(0, windowBottom - initialKeyboardTop)
                    }
                  ]}
                >
                  <ScrollView
                    overScrollMode="never"
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={[styles.scrollContent, { paddingBottom: bottomPadding }]}
                  >
                    {scrollBody}
                  </ScrollView>
                </KeyboardAvoidingView>
              )}
            </View>
            {captchaPopup && captchaAttempt ? (
              <LoginCaptchaSheet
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
                onWebViewMountChange={handleStage1MountChange}
              />
            ) : null}
          </SafeAreaView>
        )}

        {shouldMountStage2 && controller.stage2Request ? (
          <CleanAuthSubmitWebView
            key={`stage2:${controller.stage2Request.site}:${controller.stage2Request.attemptId}`}
            request={controller.stage2Request}
            canSubmit={controller.claimStage2Submission}
            onResult={controller.onStage2Result}
            onWebViewMountChange={controller.onStage2MountChange}
          />
        ) : null}

        {controller.sessionInitActive ? (
          <View
            collapsable={false}
            pointerEvents={interactiveChallenge ? 'auto' : 'none'}
            accessibilityElementsHidden={!interactiveChallenge}
            importantForAccessibility={interactiveChallenge ? 'auto' : 'no-hide-descendants'}
            style={interactiveChallenge ? [StyleSheet.absoluteFill, styles.modalSurface] : styles.hiddenWebViewHost}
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
                    label="继续浏览器授权"
                    disabled={state.phase !== 'session_init' || state.challengeVisible === true}
                    onPress={controller.onContinueBrowserOtp}
                  />
                ) : null}
              </SafeAreaView>
            ) : null}
            <WebViewMountTracker onMountChange={controller.onSessionInitMountChange} />
            <WebView
              key={`session-init:${state.attemptId}`}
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
                if (
                  nativeEvent.hasCfMitigatedChallenge === true &&
                  isLinuxDoDocumentUrl(nativeEvent.url) &&
                  state.attemptId
                )
                  controller.onSessionInitChallenge(state.attemptId);
              }}
              onMainFrameLoadStart={() => {
                ++probeSequence.current;
                controller.onSessionInitNavigation();
                lastProbedUrlRef.current = '';
              }}
              onLoadEnd={(event) => {
                const url = event.nativeEvent.url || '';
                if ('code' in event.nativeEvent) return;
                injectLinuxDoProbeOnce(sessionInitWebViewRef.current, url, `session-init:${state.attemptId ?? ''}`);
              }}
              onMessage={(event) =>
                controller.onSessionInitMessage(event, state.attemptId || '', probeSequence.current)
              }
              onError={(event) => {
                controller.onSessionInitError(
                  `主站会话初始化失败：${event.nativeEvent.description || '请检查网络后重试。'}`,
                  state.attemptId || ''
                );
              }}
              onRenderProcessGone={() => {
                controller.onSessionInitError('主站会话初始化页面已停止，请重试。', state.attemptId || '');
              }}
              style={interactiveChallenge ? styles.webView : styles.hiddenWebView}
              containerStyle={interactiveChallenge ? styles.webView : styles.hiddenWebView}
              renderError={() => <View style={styles.webViewPlaceholder} />}
            />
          </View>
        ) : null}
      </SafeAreaProvider>
    </Modal>
  );
}
