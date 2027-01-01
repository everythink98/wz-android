import { useAndroidModalKeyboard } from '@/ui/controls/useAndroidModalKeyboard';
import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { Keyboard, Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import type { WebView } from 'react-native-webview';
import { AppWebView } from '@/ui/AppWebView';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import {
  accountAwaitingChoice,
  type CustomLoginSite,
  type CustomLoginState
} from '@/domain/session/customLoginMachine';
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
import { siteLoginView, pageUrl, useSiteLoginPage, type LoginWebPage } from '../useSiteLoginPage';

const accessChallengeActions = {
  email: { subtitle: '验证后返回邮箱登录，不会自动重发验证码。', actionLabel: '返回邮箱登录' },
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

function ChallengeMount({ onMount, generation }: { onMount: () => () => void; generation: string }) {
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

type SiteLoginLoad = {
  loading: boolean;
  error?: string;
  formUrl?: string;
};

// Key this component by the actual browser lifetime, including a network interruption.
// Load state, page observations and in-flight checks all end with this mount.
function LoginBrowser({
  controller,
  credentials,
  verificationBrowser,
  activeDocumentRef,
  sessionSummary = '',
  state,
  onBack,
  onClose,
  blockMessage
}: UnifiedLoginModalProps & {
  state: LoginWebPage;
  onBack: () => void;
  onClose: () => void;
  blockMessage: string;
}) {
  const { styles } = useReaderThemeStyles(createUnifiedLoginModalStyles);
  const { site, sessionId, attemptId } = state;
  const init = state.phase === 'session_init';
  const { loginNavigation, dispatch, failSession } = controller.loginPage;
  const { isCurrent } = useWebViewDocumentMount(
    blockMessage
      ? undefined
      : () => controller.mountWebViewDocument({ site, sessionId, slot: init ? 'sessionInit' : 'site-login' }),
    attemptId
  );
  const { currentPage, navigate, checkLogin, onMessage } = useSiteLoginPage(state, controller.loginPage, isCurrent);
  const ref = useRef<WebView | null>(null);
  const bind = useCallback(
    (webView: WebView | null) => {
      ref.current = webView;
      if (!init && activeDocumentRef) activeDocumentRef.current = webView;
    },
    [activeDocumentRef, init]
  );
  const [load, setLoad] = useState<SiteLoginLoad>({ loading: true });
  const frame = useRef({ started: false, probeId: 0, url: '' });
  const adapter = LOGIN_FORM_ADAPTERS[site];
  const fillEnabled = state.phase === 'site_login_webview' && !blockMessage;
  const form = useLoginFormProbe({
    adapter,
    enabled: fillEnabled,
    webViewKey: attemptId,
    webViewRef: ref,
    onRetired: (attempt) => credentials.retireCredentialFillDocument(site, attempt)
  });
  const interactive = init && (state.challengeVisible || state.resumeOtp);
  const useLoginTransport = init && verificationBrowser?.encryptedDns;
  const sourceUrl = pageUrl(state);
  const active = () => !!ref.current && currentPage();
  const probe = (url: string) => {
    if (site !== 'linuxdo' || !isLinuxDoDocumentUrl(url) || !ref.current) return;
    const normalized = url.split('#', 1)[0];
    if (frame.current.url === normalized) return;
    frame.current.url = normalized;
    const script = useLoginTransport ? LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT : LINUXDO_WEBVIEW_PROBE_SCRIPT;
    ref.current.injectJavaScript(`window.__WZ_LINUXDO_LOGIN_PROBE_ID__ = ${++frame.current.probeId};\n${script}`);
  };
  const fail = (message: string) => {
    const current = active();
    if (!current) return;
    if (current.phase === 'session_init') failSession(current, message);
    else {
      setLoad({ loading: false, error: message });
      form.retire();
    }
  };
  const browser = blockMessage ? null : (
    <AppWebView
      ref={bind}
      intent={init ? { purpose: 'session', origins: SESSION_ORIGINS } : { purpose: 'login', site }}
      testID={init ? 'linuxdo-session-init-webview' : 'login-webview'}
      userAgent={verificationBrowser?.userAgent || undefined}
      source={{ uri: sourceUrl }}
      androidLayerType="hardware"
      javaScriptEnabled
      javaScriptCanOpenWindowsAutomatically={false}
      domStorageEnabled
      cacheEnabled
      sharedCookiesEnabled
      thirdPartyCookiesEnabled
      setSupportMultipleWindows={false}
      injectedJavaScript={
        site === 'nodeseek'
          ? NODESEEK_LOGIN_PROBE_SCRIPT
          : site === 'linuxdo' && sourceUrl.startsWith('https://cdk.linux.do/')
            ? LINUXDO_WEBVIEW_PROBE_SCRIPT
            : undefined
      }
      injectedJavaScriptBeforeContentLoaded={
        site !== 'linuxdo'
          ? undefined
          : useLoginTransport
            ? LINUXDO_DOH_LOGIN_START_SCRIPT
            : LINUXDO_SESSION_INIT_OBSERVER_SCRIPT
      }
      onShouldStartLoadWithRequest={(request) => {
        if (!currentPage()) return false;
        if (init) return shouldOpenLinuxDoLoginWebViewUrl(request.url, 'default');
        if (site === 'linuxdo')
          return loginNavigation.linuxdoOAuth
            ? loginNavigation.linuxdoOAuth(request)
            : shouldOpenLinuxDoLoginWebViewUrl(request.url, 'github-oauth');
        return loginNavigation[site](request);
      }}
      onHttpError={({ nativeEvent }) => {
        if (init && active() && nativeEvent.hasCfMitigatedChallenge === true && isLinuxDoDocumentUrl(nativeEvent.url))
          dispatch({ type: 'session-init-challenge', sessionId, attemptId });
      }}
      onMainFrameLoadStart={() => {
        if (!active()) return;
        navigate(frame.current.started ? 'navigation' : 'initial-load');
        frame.current = { started: true, probeId: frame.current.probeId + 1, url: '' };
        if (!init) {
          setLoad((previous) => ({ loading: true, error: previous.error }));
          form.retire();
        }
      }}
      onLoadEnd={({ nativeEvent }) => {
        if (!active()) return;
        if ('code' in nativeEvent) {
          if (!init) setLoad((previous) => ({ ...previous, loading: false }));
          return;
        }
        const url = nativeEvent.url || '';
        if (!init) setLoad({ loading: false, formUrl: fillEnabled && adapter.matchesUrl(url) ? url : undefined });
        probe(url);
      }}
      onMessage={(event) => {
        if (!active()) return;
        if (useLoginTransport && event.nativeEvent.data === SESSION_DOCUMENT_READY) return probe(event.nativeEvent.url);
        if (fillEnabled && credentials.handleCredentialLoginFormMessage(event, form.currentDocument())) return;
        onMessage(event, frame.current.probeId);
      }}
      onError={(event) =>
        fail(
          `${init ? '主站会话初始化失败' : '登录页面加载失败'}：${event.nativeEvent.description || '请检查网络后重试。'}`
        )
      }
      onRenderProcessGone={() => fail(init ? '主站会话初始化页面已停止，请重试。' : '登录页面已停止，请点击刷新重试。')}
      style={init && !interactive ? hiddenBrowserStyles.webView : styles.modalSurface}
      containerStyle={init ? (interactive ? styles.modalSurface : hiddenBrowserStyles.webView) : undefined}
      renderError={() => <View style={styles.modalSurface} />}
    />
  );
  if (init)
    return (
      <View
        collapsable={false}
        pointerEvents={interactive ? 'auto' : 'none'}
        accessibilityElementsHidden={!interactive}
        importantForAccessibility={interactive ? 'auto' : 'no-hide-descendants'}
        style={interactive ? [StyleSheet.absoluteFill, styles.modalSurface] : hiddenBrowserStyles.host}
      >
        {interactive ? (
          <SafeAreaView edges={['top']}>
            <LoginFormHeader title="linux.do 安全验证" subtitle="请在原站页面完成验证" compact onClose={onClose} />
            {state.resumeOtp ? (
              <AppButton
                style={styles.resumeAction}
                label="继续浏览器授权"
                disabled={state.challengeVisible === true}
                onPress={() => {
                  if (isCurrent()) controller.onContinueBrowserOtp();
                }}
              />
            ) : null}
          </SafeAreaView>
        ) : null}
        {browser}
      </View>
    );
  const account = accountAwaitingChoice(state);
  return (
    <SiteLoginWebViewSurface
      state={state}
      sessionSummary={sessionSummary}
      loading={!blockMessage && load.loading}
      checking={state.document.status === 'clearing'}
      checkBlocked={!!blockMessage}
      error={blockMessage || load.error || ''}
      canFill={!!load.formUrl && credentials.pendingCredentialFillSite !== site}
      ambiguousUser={account?.username}
      onBack={controller.canGoBack ? onBack : undefined}
      onClose={onClose}
      onFill={
        controller.credentialSaved
          ? () => {
              if (!load.formUrl || !active()) return;
              const attempt = credentials.requestWebViewCredentialFill(site);
              if (attempt !== null) form.probe(load.formUrl, attempt);
            }
          : undefined
      }
      onOpenSitePage={() => navigate('alternate')}
      onClear={() => {
        if (isCurrent()) return controller.onSiteLoginWebViewClearLogin();
      }}
      onCheck={() => {
        if (!active()) return;
        return account ? controller.onConfirmAmbiguousAccount() : checkLogin();
      }}
      onRefresh={() => navigate('current')}
    >
      {browser ? (
        <View collapsable={false} style={styles.flex}>
          {browser}
        </View>
      ) : null}
    </SiteLoginWebViewSurface>
  );
}

export function UnifiedLoginModal(props: UnifiedLoginModalProps) {
  const { controller, verificationBrowser, sessionSummary = '' } = props;
  const { styles, theme } = useReaderThemeStyles(createUnifiedLoginModalStyles);
  const safeAreaInsets = useContext(SafeAreaInsetsContext);

  const [expandedCaptchaAttempt, setExpandedCaptchaAttempt] = useState<string | null>(null);

  const { visible, state } = controller;
  const phase = state?.phase ?? null;
  const captchaPopup = state?.phase === 'captcha_popup_stage1' ? state : null;
  const captchaAttempt = captchaPopup ? `${captchaPopup.sessionId}:${captchaPopup.attemptId}` : null;
  const captchaExpanded = captchaAttempt !== null && expandedCaptchaAttempt === captchaAttempt;
  const fallbackState = siteLoginView(state);
  const keyboard = useAndroidModalKeyboard(visible && !fallbackState && phase !== 'access_challenge');

  // The verification sheet covers the form while its keyboard is dismissed.
  const browserPhase = visible && (captchaPopup || fallbackState || phase === 'session_init') ? phase : null;
  useEffect(() => {
    if (browserPhase) Keyboard.dismiss();
  }, [browserPhase]);

  if (!visible || !state) {
    return null;
  }

  const trackDocument = (slot: LoginWebViewDocument['slot']) => () =>
    controller.mountWebViewDocument({ site: state.site, sessionId: state.sessionId, slot });

  const dismissView = (action: 'back' | 'close-button' | 'hardware-back') => {
    const back = action === 'back' || (action === 'hardware-back' && controller.canGoBack);
    if (!controller.canDismiss(back ? 'step' : 'opening')) return;
    if (action === 'hardware-back' && captchaPopup) {
      if (captchaExpanded) setExpandedCaptchaAttempt(null);
      else controller.onStage1Close('userDismiss');
      return;
    }
    Keyboard.dismiss();
    if (back) controller.goBack();
    else controller.closeCustomLogin(action);
  };
  const handleBack = () => dismissView('back');
  const handleClose = () => dismissView('close-button');

  const page = fallbackState ?? (state.phase === 'session_init' && !controller.webViewBlockMessage ? state : null);
  const blockMessage =
    fallbackState?.document.status === 'clearing'
      ? '正在清除登录状态…'
      : fallbackState?.document.status === 'failed'
        ? '登录清理未完成，请点击刷新重试或重新打开登录页。'
        : controller.webViewBlockMessage;
  const browser = page ? (
    <LoginBrowser
      {...props}
      key={`${page.sessionId}:${page.phase}:${page.attemptId}:${fallbackState?.document.revision}:${!!blockMessage}`}
      state={page}
      onBack={handleBack}
      onClose={handleClose}
      blockMessage={blockMessage}
    />
  ) : null;

  const userAgent = verificationBrowser?.userAgent || undefined;
  const title = SITE_TITLES[state.site];
  const interactiveChallenge = page?.phase === 'session_init' && !!(page.challengeVisible || page.resumeOtp);
  const subtitle = buildHeaderSubtitle(state, sessionSummary, controller.proxyEnabled);
  const scrollBody = (() => {
    if (state.phase === 'verifying' && state.returnOnUnconfirmed.kind === 'email') {
      return (
        <View style={styles.centerContent}>
          <LoadingState text="正在确认登录状态…" />
        </View>
      );
    }
    if (state.phase === 'confirmation_pending') {
      const account = accountAwaitingChoice(state);
      return (
        <View style={styles.centerContent} accessibilityLiveRegion="polite" testID="login-confirmation-pending">
          <Text style={styles.verificationHint}>{state.notice?.message || '登录已提交，当前账号待确认。'}</Text>
          <AppButton
            style={styles.confirmationAction}
            label={account ? `确认使用 @${account.username}` : '重新核对当前账号'}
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
    }
    if (state.phase === 'two_factor' || (state.phase === 'clean_submit_stage2' && state.submitKind === 'two-factor')) {
      const challenge = state.phase === 'two_factor' ? state.challenge : state.twoFactorChallenge;
      if (challenge) {
        return (
          <TwoFactorStepView
            challenge={challenge}
            selectedMethod={state.phase === 'two_factor' ? state.selectedMethod : state.selectedSecondFactorMethod}
            codeValue={controller.verificationCode}
            notice={state.notice}
            submitting={state.phase === 'clean_submit_stage2'}
            onCodeChange={controller.onVerificationCodeChange}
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
              <ChallengeMount
                onMount={trackDocument('site-login')}
                generation={`${state.sessionId}:${state.attemptId}`}
              />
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
          browser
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

        {state.phase === 'session_init' ? browser : null}
      </SafeAreaProvider>
    </Modal>
  );
}
