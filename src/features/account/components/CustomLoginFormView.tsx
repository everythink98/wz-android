import { useEffect, useState } from 'react';
import { Keyboard, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import {
  CheckCircle2,
  Cloud,
  CloudCog,
  ExternalLink,
  Eye,
  EyeOff,
  GitFork,
  Globe,
  KeyRound,
  LockKeyhole,
  Puzzle,
  RefreshCw,
  Shield,
  UserRound,
  type LucideIcon
} from 'lucide-react-native';
import {
  canSubmitCustomLoginForm,
  getCustomLoginInlineProvider,
  getCustomLoginPrimaryButtonLabel,
  type CustomLoginState,
  type YaohuoCaptchaEngine
} from '@/domain/session/customLoginMachine';
import type { AuthNotice } from '@/domain/session/siteSessionPrompts';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { MenuButton } from '@/ui/controls/ExpandableControls';
import { AuthNoticeBox, LoadingState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createUiTypography, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import { CaptchaOnlyWebView, type CaptchaOnlyErrorReason } from './CaptchaOnlyWebView';
import type { CustomLoginController } from '../useCustomLoginController';
import { LoginField, LoginFields, loginFormInsets, LoginVerificationOptions, toAuthNotice } from './LoginFormLayout';

const REMOUNT_ERROR_REASONS = new Set<CaptchaOnlyErrorReason>([
  'sdk-error',
  'load-timeout',
  'webview-error',
  'renderer-gone'
]);

const YAOHUO_ENGINE_ITEMS: { value: YaohuoCaptchaEngine; label: string; icon: LucideIcon }[] = [
  { value: 'cloudflare', label: 'Cloudflare', icon: Cloud },
  { value: 'engagelab', label: 'EngageLab', icon: Puzzle },
  { value: 'aliyun', label: '阿里云', icon: CloudCog }
];

type InlineWidgetStatus =
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'slow' }
  | { kind: 'error'; reason: CaptchaOnlyErrorReason; message: string };

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accentColor = theme.dark ? theme.primary : theme.primaryStrong;
  return StyleSheet.create({
    container: {
      alignSelf: 'center',
      width: '100%',
      maxWidth: loginFormInsets.maxWidth,
      paddingHorizontal: loginFormInsets.horizontal,
      paddingTop: 4,
      paddingBottom: 28,
      gap: 22
    },
    credentialsSection: { gap: 4 },
    savedCredentialRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 48,
      paddingLeft: 2
    },
    savedCredentialCopy: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8
    },
    savedCredentialText: {
      flex: 1,
      ...ui.weightedText('500', theme.ink, 14, 20)
    },
    savedCredentialFillButton: {
      minHeight: 48,
      justifyContent: 'center'
    },
    captchaSection: {
      gap: 10
    },
    sectionLabel: {
      ...ui.weightedText('600', theme.ink, 14, 20)
    },
    inlineCaptchaSlot: {
      minHeight: 72,
      width: '100%',
      justifyContent: 'center',
      overflow: 'hidden'
    },
    captchaStatusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8
    },
    captchaStatusText: {
      flex: 1,
      ...ui.text(theme.muted, 13, 19)
    },
    captchaHintRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8
    },
    captchaHintText: {
      flex: 1,
      ...ui.text(theme.muted, 13, 19)
    },
    captchaReadyText: {
      color: accentColor,
      fontWeight: '500'
    },
    captchaWarningText: {
      color: theme.warning
    },
    captchaRetryButton: {
      minHeight: 48,
      justifyContent: 'center',
      backgroundColor: 'transparent'
    },
    primaryButton: {
      minHeight: 52,
      justifyContent: 'center',
      width: '100%'
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.line,
      marginLeft: 42
    },
    otherMethodsSection: {
      gap: 2
    },
    otherMethodsHeading: {
      ...ui.weightedText('500', theme.muted, 13, 18),
      marginBottom: 4
    },
    otpWaitContent: { gap: 10 },
    otpWaitTitle: {
      ...ui.weightedText('600', theme.ink, 16)
    },
    otpWaitBody: ui.text(theme.muted, 13, 19),
    otpWaitActions: {
      gap: 10
    },
    ambiguousActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8
    },
    ambiguousAction: {
      minHeight: 48
    }
  });
}

type LoginForm = Pick<
  CustomLoginController,
  | 'accountValue'
  | 'secretValue'
  | 'credentialSaved'
  | 'credentialFillBusy'
  | 'proxyEnabled'
  | 'browserOtpBlockMessage'
  | 'webViewBlockMessage'
  | 'inlineCaptchaNonce'
  | 'shouldMountInlineStage1'
  | 'onAccountChange'
  | 'onSecretChange'
  | 'onFillSavedCredential'
  | 'onSelectYaohuoEngine'
  | 'onStage1Token'
  | 'onStage1Expired'
  | 'onStage1Error'
  | 'onInlineCaptchaReset'
  | 'onSubmitForm'
  | 'onStartBrowserOtp'
  | 'onReopenBrowserOtp'
  | 'onSwitchBrowserOtpToGitHub'
  | 'onCancelBrowserOtpWait'
  | 'onOpenGitHubPathA'
  | 'onOpenLegacyWebView'
  | 'onConfirmAmbiguousAccount'
  | 'onRetryAmbiguousAccount'
>;

export function CustomLoginFormView({
  state,
  form,
  userAgent,
  onInlineCaptchaMount
}: {
  state: CustomLoginState;
  form: LoginForm;
  userAgent?: string;
  onInlineCaptchaMount?: () => () => void;
}) {
  const { webViewBlockMessage, browserOtpBlockMessage, inlineCaptchaNonce, accountValue, secretValue } = form;
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const [secretVisible, setSecretVisible] = useState(false);
  const [inlineContainerWidth, setInlineContainerWidth] = useState<number>();
  const [inlineStatus, setInlineStatus] = useState<InlineWidgetStatus>({ kind: 'loading' });
  const [localResetTrigger, setLocalResetTrigger] = useState(0);

  useEffect(() => {
    setInlineStatus({ kind: 'loading' });
  }, [state.site, state.yaohuoEngine, state.inlineCaptchaGeneration, localResetTrigger]);

  const handleInlineSlotLayout = (event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== inlineContainerWidth) {
      setInlineContainerWidth(nextWidth);
    }
  };

  if (state.phase === 'browser_otp_wait') {
    const browserBlockMessage = browserOtpBlockMessage || webViewBlockMessage;
    return (
      <View style={styles.container} testID="browser-otp-wait-view">
        {browserBlockMessage ? (
          <View accessibilityLiveRegion="polite">
            <AuthNoticeBox notice={{ kind: 'verification-required', tone: 'danger', message: browserBlockMessage }} />
          </View>
        ) : state.notice ? (
          <View accessibilityLiveRegion="polite">
            <AuthNoticeBox notice={toAuthNotice(state.notice)} />
          </View>
        ) : null}

        <View style={styles.otpWaitContent}>
          <Text accessibilityRole="header" style={styles.otpWaitTitle}>
            等待浏览器授权登录
          </Text>
          <LoadingState compact text="正在等待系统浏览器返回授权结果…" />
          <Text style={styles.otpWaitBody}>在系统浏览器中登录 linux.do 并确认授权。授权完成后会自动返回应用。</Text>
        </View>

        {state.fallbackVisible ? (
          <View accessibilityLiveRegion="polite" testID="browser-otp-fallback-notice">
            <AuthNoticeBox
              notice={{
                kind: 'verification-required',
                tone: 'warning',
                message:
                  '返回应用后暂未收到回调。若设备安装了其他 Discourse 客户端，系统可能将授权回调交由其他默认应用处理，或浏览器尚未完成授权。'
              }}
            />
          </View>
        ) : null}

        <View style={styles.otpWaitActions}>
          <AppButton
            testID="browser-otp-switch-github"
            label="改用应用内 GitHub 登录"
            icon={GitFork}
            variant="solid"
            size="lg"
            style={styles.primaryButton}
            onPress={() => {
              Keyboard.dismiss();
              form.onSwitchBrowserOtpToGitHub();
            }}
          />
          <AppButton
            testID="browser-otp-reopen"
            label="重新打开浏览器"
            disabled={form.proxyEnabled || Boolean(browserBlockMessage)}
            icon={ExternalLink}
            variant="primary"
            size="lg"
            style={styles.primaryButton}
            onPress={form.onReopenBrowserOtp}
          />
          <AppButton
            testID="browser-otp-cancel"
            label="取消等待"
            variant="default"
            size="lg"
            style={styles.primaryButton}
            onPress={form.onCancelBrowserOtpWait}
          />
        </View>
      </View>
    );
  }

  if (state.phase === 'browser_otp_prepare' || state.phase === 'browser_otp_redeem') {
    return (
      <View style={styles.container} testID="browser-otp-progress-view">
        {webViewBlockMessage ? (
          <View accessibilityLiveRegion="polite">
            <AuthNoticeBox notice={{ kind: 'verification-required', tone: 'danger', message: webViewBlockMessage }} />
          </View>
        ) : null}
        <View style={styles.otpWaitContent}>
          <LoadingState text={state.phase === 'browser_otp_prepare' ? '正在准备安全环境…' : '正在确认浏览器授权…'} />
          <Text style={styles.otpWaitBody}>
            {state.phase === 'browser_otp_prepare'
              ? '正在等待代理状态与 Cookie 安全屏障就绪，请稍候。'
              : '正在兑换一次性授权凭证并核对实际登录账号，请稍候。'}
          </Text>
        </View>
      </View>
    );
  }

  const isBusy = state.phase === 'clean_submit_stage2' || state.phase === 'session_init' || state.phase === 'verifying';
  const inlineProvider = getCustomLoginInlineProvider(state.site, state.yaohuoEngine);
  const isInlineSolved =
    state.phase === 'custom_form' && state.formSubstate === 'inline_ready' && state.inlineCaptcha !== null;
  const primaryLabel = getCustomLoginPrimaryButtonLabel(state);
  const canPressSubmit =
    !isBusy &&
    !webViewBlockMessage &&
    canSubmitCustomLoginForm(state) &&
    accountValue.trim().length > 0 &&
    secretValue.length > 0;

  const ambiguousUser =
    state.phase === 'custom_form' && state.lastOutcome?.kind === 'ambiguous-baseline-account'
      ? state.lastOutcome.actualUser
      : undefined;

  const activeBlockNotice: AuthNotice | null = webViewBlockMessage
    ? { kind: 'verification-required', tone: 'danger', message: webViewBlockMessage }
    : null;

  const accountLabel =
    state.site === 'linuxdo' ? '用户名或邮箱' : state.site === 'nodeseek' ? '邮箱或用户名' : '账号 / 手机号 / ID';
  const inlineHintMessage = isInlineSolved
    ? '验证已通过'
    : inlineStatus.kind === 'error'
      ? state.site === 'yaohuo'
        ? '验证加载失败。可以重试或切换验证方式。'
        : inlineStatus.message || '验证加载失败。可以重试或改用原站网页登录。'
      : inlineStatus.kind === 'slow'
        ? state.site === 'yaohuo'
          ? '验证加载较慢。可以稍候或切换验证方式。'
          : '验证加载较慢。可以稍候或重试。'
        : inlineStatus.kind === 'loading' && form.shouldMountInlineStage1 && !webViewBlockMessage
          ? '正在加载人机验证…'
          : '';

  const handlePrimarySubmit = () => {
    if (!canPressSubmit) return;
    Keyboard.dismiss();
    form.onSubmitForm();
  };

  return (
    <View style={styles.container} testID="custom-login-form-view">
      {activeBlockNotice ? (
        <View accessibilityLiveRegion="polite">
          <AuthNoticeBox notice={activeBlockNotice} />
        </View>
      ) : null}

      {ambiguousUser ? (
        <View accessibilityLiveRegion="polite" testID="ambiguous-baseline-banner">
          <AuthNoticeBox
            notice={{
              kind: 'identity-unavailable',
              tone: 'warning',
              message: `当前读取到的账号为 @${ambiguousUser.username}。由于登录前账号基线未能核实，请确认这是你要使用的账号，或重新登录。`
            }}
          >
            <View style={styles.ambiguousActions}>
              <AppButton
                testID="confirm-ambiguous-account-button"
                label={`确认使用 @${ambiguousUser.username}`}
                icon={CheckCircle2}
                variant="primary"
                style={styles.ambiguousAction}
                disabled={isBusy}
                onPress={form.onConfirmAmbiguousAccount}
              />
              <AppButton
                testID="retry-ambiguous-account-button"
                label="重新登录"
                variant="default"
                style={styles.ambiguousAction}
                disabled={isBusy}
                onPress={form.onRetryAmbiguousAccount}
              />
            </View>
          </AuthNoticeBox>
        </View>
      ) : state.notice ? (
        <View accessibilityLiveRegion="polite" testID="custom-login-notice">
          <AuthNoticeBox notice={toAuthNotice(state.notice)} />
        </View>
      ) : null}

      <View style={styles.credentialsSection}>
        {form.credentialSaved ? (
          <View style={styles.savedCredentialRow} testID="saved-credential-row">
            <View style={styles.savedCredentialCopy}>
              <KeyRound size={17} strokeWidth={1.8} color={theme.primary} accessible={false} />
              <Text style={styles.savedCredentialText}>已保存登录信息</Text>
            </View>
            <AppButton
              testID="fill-saved-credential-button"
              label="填入"
              accessibilityLabel="填入已保存登录信息"
              accessibilityHint="将本站已保存的账号和密码填入表单"
              variant="primary"
              style={styles.savedCredentialFillButton}
              loading={form.credentialFillBusy}
              disabled={isBusy || form.credentialFillBusy}
              onPress={form.onFillSavedCredential}
            />
          </View>
        ) : null}
        <LoginFields>
          <LoginField
            testID="custom-login-account-input"
            label={accountLabel}
            icon={UserRound}
            placeholder="输入账号"
            value={accountValue}
            onChangeText={form.onAccountChange}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            importantForAutofill="no"
            returnKeyType="next"
            editable={!isBusy}
          />
          <LoginField
            testID="custom-login-secret-input"
            separated
            label="密码"
            icon={LockKeyhole}
            placeholder="输入密码"
            value={secretValue}
            onChangeText={form.onSecretChange}
            secureTextEntry={state.phase === 'captcha_popup_stage1' || !secretVisible}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            importantForAutofill="no"
            returnKeyType="done"
            editable={!isBusy}
            onSubmitEditing={handlePrimarySubmit}
            accessory={
              <IconButton
                testID="custom-login-secret-toggle"
                iconOnly
                icon={secretVisible ? EyeOff : Eye}
                label={secretVisible ? '隐藏密码' : '显示密码'}
                disabled={isBusy}
                onPress={() => setSecretVisible((visible) => !visible)}
              />
            }
          />
        </LoginFields>
      </View>

      <View style={styles.captchaSection}>
        <Text accessibilityRole="header" style={styles.sectionLabel}>
          人机验证
        </Text>
        {state.site === 'yaohuo' ? (
          <LoginVerificationOptions
            items={YAOHUO_ENGINE_ITEMS}
            value={state.yaohuoEngine}
            disabled={isBusy}
            testIDPrefix="yaohuo-captcha-engine"
            onChange={(value) => {
              if (value === 'cloudflare' || value === 'engagelab' || value === 'aliyun') {
                form.onSelectYaohuoEngine(value);
              }
            }}
          />
        ) : null}

        {inlineProvider === 'turnstile' ? (
          <>
            <View style={styles.inlineCaptchaSlot} onLayout={handleInlineSlotLayout} testID="inline-turnstile-slot">
              {form.shouldMountInlineStage1 && !webViewBlockMessage ? (
                <CaptchaOnlyWebView
                  userAgent={userAgent}
                  key={`${state.site}:turnstile:${state.inlineCaptchaGeneration}:${inlineCaptchaNonce}`}
                  site={state.site}
                  provider="turnstile"
                  nonce={inlineCaptchaNonce}
                  theme={theme.dark ? 'dark' : 'light'}
                  locale="zh-cn"
                  containerWidth={inlineContainerWidth}
                  action={state.site === 'yaohuo' ? 'login' : undefined}
                  resetTrigger={localResetTrigger}
                  height={72}
                  testID="inline-turnstile-webview"
                  onStatus={(status) => {
                    setInlineStatus({ kind: status });
                  }}
                  onToken={(payload) => {
                    if (payload.provider === 'turnstile') {
                      setInlineStatus({ kind: 'ready' });
                      form.onStage1Token(payload);
                    }
                  }}
                  onExpired={() => {
                    setInlineStatus({ kind: 'ready' });
                    form.onStage1Expired();
                  }}
                  onError={(error) => {
                    setInlineStatus({ kind: 'error', reason: error.reason, message: error.message });
                    form.onStage1Error(error.message);
                  }}
                  onWebViewMount={onInlineCaptchaMount}
                />
              ) : (
                <LoadingState compact text={isBusy ? primaryLabel : '等待加载人机验证…'} />
              )}
            </View>
            {inlineHintMessage ? (
              <View style={styles.captchaHintRow} accessibilityLiveRegion="polite">
                {isInlineSolved ? (
                  <CheckCircle2
                    size={17}
                    strokeWidth={1.8}
                    color={theme.dark ? theme.primary : theme.primaryStrong}
                    accessible={false}
                  />
                ) : null}
                <Text
                  style={[
                    styles.captchaHintText,
                    isInlineSolved && styles.captchaReadyText,
                    (inlineStatus.kind === 'slow' || inlineStatus.kind === 'error') && styles.captchaWarningText
                  ]}
                >
                  {inlineHintMessage}
                </Text>
                {inlineStatus.kind === 'error' || inlineStatus.kind === 'slow' ? (
                  <AppButton
                    testID="inline-turnstile-retry-button"
                    label="重试"
                    icon={RefreshCw}
                    variant="primary"
                    style={styles.captchaRetryButton}
                    disabled={isBusy}
                    onPress={() => {
                      const needsRemount =
                        inlineStatus.kind === 'error' && REMOUNT_ERROR_REASONS.has(inlineStatus.reason);
                      setInlineStatus({ kind: 'loading' });
                      if (needsRemount) {
                        form.onInlineCaptchaReset();
                      } else {
                        setLocalResetTrigger((value) => value + 1);
                      }
                    }}
                  />
                ) : null}
              </View>
            ) : null}
          </>
        ) : state.site === 'yaohuo' ? (
          <View style={styles.captchaStatusRow} testID={`yaohuo-captcha-status-${state.yaohuoEngine}`}>
            <Shield size={17} strokeWidth={1.8} color={theme.muted} accessible={false} />
            <Text style={styles.captchaStatusText}>点击「登录」后完成验证。</Text>
          </View>
        ) : (
          <Text style={styles.captchaHintText} testID="linuxdo-hcaptcha-hint">
            点击「登录」后完成 hCaptcha 验证。
          </Text>
        )}
      </View>

      <AppButton
        testID="custom-login-submit-button"
        label={primaryLabel}
        variant="solid"
        size="lg"
        style={styles.primaryButton}
        loading={isBusy}
        disabled={!canPressSubmit}
        onPress={handlePrimarySubmit}
      />

      <View style={styles.otherMethodsSection}>
        <Text accessibilityRole="header" style={styles.otherMethodsHeading}>
          其他登录方式
        </Text>
        {state.site === 'linuxdo' ? (
          <>
            <MenuButton
              testID="login-method-browser-otp"
              icon={ExternalLink}
              label="浏览器授权登录"
              valueBelow
              value={
                browserOtpBlockMessage ||
                (form.proxyEnabled ? '系统浏览器无法使用应用内代理，暂不可用' : '支持 GitHub 和通行密钥')
              }
              disabled={form.proxyEnabled || Boolean(browserOtpBlockMessage || webViewBlockMessage) || isBusy}
              onPress={() => {
                Keyboard.dismiss();
                form.onStartBrowserOtp();
              }}
            />
            <View style={styles.divider} />
            <MenuButton
              testID="login-method-github-oauth"
              icon={GitFork}
              label="应用内 GitHub 登录"
              valueBelow
              value="可切到后台完成 GitHub 二步验证"
              disabled={isBusy}
              onPress={() => {
                Keyboard.dismiss();
                form.onOpenGitHubPathA();
              }}
            />
            <View style={styles.divider} />
          </>
        ) : null}
        <MenuButton
          testID="login-method-legacy-webview"
          icon={Globe}
          label="原站网页登录"
          disabled={isBusy}
          onPress={() => {
            Keyboard.dismiss();
            form.onOpenLegacyWebView();
          }}
        />
      </View>
    </View>
  );
}
