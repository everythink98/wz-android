import { useState, type ReactNode } from 'react';
import { Keyboard, Text, View } from 'react-native';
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
  Mail,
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
import {
  NodeSeekEmailAddress,
  NodeSeekEmailActions,
  useResendCountdown,
  type EmailForm
} from './NodeSeekEmailLoginForm';
import { InlineTurnstile, type InlineCaptchaForm } from './InlineTurnstile';
import type { CustomLoginController } from '../useCustomLoginController';
import { dismissAnd, LoginField, LoginFields, LoginVerificationOptions, toAuthNotice } from './LoginFormLayout';
import { createCustomLoginFormViewStyles } from '../loginStyles';

const YAOHUO_ENGINE_ITEMS: { value: YaohuoCaptchaEngine; label: string; icon: LucideIcon }[] = [
  { value: 'cloudflare', label: 'Cloudflare', icon: Cloud },
  { value: 'engagelab', label: 'EngageLab', icon: Puzzle },
  { value: 'aliyun', label: '阿里云', icon: CloudCog }
];

function blockNotice(message: string): AuthNotice {
  return { kind: 'verification-required', tone: 'danger', message };
}

function LiveNotice({ notice, testID, children }: { notice: AuthNotice; testID?: string; children?: ReactNode }) {
  return (
    <View accessibilityLiveRegion="polite" testID={testID}>
      <AuthNoticeBox notice={notice}>{children}</AuthNoticeBox>
    </View>
  );
}

type LoginForm = InlineCaptchaForm &
  EmailForm &
  Pick<
    CustomLoginController,
    | 'accountValue'
    | 'secretValue'
    | 'credentialSaved'
    | 'credentialFillBusy'
    | 'proxyEnabled'
    | 'browserOtpBlockMessage'
    | 'onAccountChange'
    | 'onSecretChange'
    | 'onFillSavedCredential'
    | 'onSelectYaohuoEngine'
    | 'onOpenEmailLogin'
    | 'onSubmitForm'
    | 'onStartBrowserOtp'
    | 'onReopenBrowserOtp'
    | 'onSwitchBrowserOtpToGitHub'
    | 'onCancelBrowserOtpWait'
    | 'onOpenGitHubPathA'
    | 'onOpenSiteLoginWebView'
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
  const { webViewBlockMessage, browserOtpBlockMessage, accountValue, secretValue } = form;
  const { styles, theme } = useReaderThemeStyles(createCustomLoginFormViewStyles);
  const email =
    state.phase === 'email_form' ||
    (state.phase === 'clean_submit_stage2' && (state.submitKind === 'email-send' || state.submitKind === 'email-login'))
      ? state
      : null;
  const remaining = useResendCountdown(email?.resendAt ?? 0);
  if (state.phase === 'browser_otp_wait') {
    const browserBlockMessage = browserOtpBlockMessage || webViewBlockMessage;
    return (
      <View style={styles.container} testID="browser-otp-wait-view">
        {browserBlockMessage ? (
          <LiveNotice notice={blockNotice(browserBlockMessage)} />
        ) : state.notice ? (
          <LiveNotice notice={toAuthNotice(state.notice)} />
        ) : null}

        <View style={styles.otpWaitContent}>
          <Text accessibilityRole="header" style={styles.otpWaitTitle}>
            等待浏览器授权登录
          </Text>
          <LoadingState compact text="正在等待系统浏览器返回授权结果…" />
          <Text style={styles.otpWaitBody}>在系统浏览器中登录 linux.do 并确认授权。授权完成后会自动返回应用。</Text>
        </View>

        {state.fallbackVisible ? (
          <LiveNotice
            testID="browser-otp-fallback-notice"
            notice={{
              kind: 'verification-required',
              tone: 'warning',
              message:
                '返回应用后暂未收到回调。若设备安装了其他 Discourse 客户端，系统可能将授权回调交由其他默认应用处理，或浏览器尚未完成授权。'
            }}
          />
        ) : null}

        <View style={styles.otpWaitActions}>
          <AppButton
            testID="browser-otp-switch-github"
            label="改用应用内 GitHub 登录"
            icon={GitFork}
            variant="solid"
            size="lg"
            style={styles.primaryButton}
            onPress={dismissAnd(form.onSwitchBrowserOtpToGitHub)}
          />
          <AppButton
            testID="browser-otp-reopen"
            label="重新打开浏览器"
            loading={state.substage === 'reopening'}
            disabled={state.substage === 'reopening' || form.proxyEnabled || Boolean(browserBlockMessage)}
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
    const preparing = state.phase === 'browser_otp_prepare';
    return (
      <View style={styles.container} testID="browser-otp-progress-view">
        {webViewBlockMessage ? <LiveNotice notice={blockNotice(webViewBlockMessage)} /> : null}
        <View style={styles.otpWaitContent}>
          <LoadingState text={preparing ? '正在准备安全环境…' : '正在确认浏览器授权…'} />
          <Text style={styles.otpWaitBody}>
            {preparing
              ? '正在等待代理状态与 Cookie 安全屏障就绪，请稍候。'
              : '正在兑换一次性授权凭证并核对实际登录账号，请稍候。'}
          </Text>
        </View>
      </View>
    );
  }

  const isBusy = state.phase === 'clean_submit_stage2' || state.phase === 'session_init' || state.phase === 'verifying';
  const inlineProvider = getCustomLoginInlineProvider(state.site, state.yaohuoEngine);
  const primaryLabel = getCustomLoginPrimaryButtonLabel(state);
  const canPressSubmit =
    !form.credentialFillBusy &&
    !webViewBlockMessage &&
    canSubmitCustomLoginForm(state) &&
    accountValue.trim().length > 0 &&
    secretValue.length > 0;

  const ambiguousUser =
    state.phase === 'custom_form' && state.lastOutcome?.kind === 'ambiguous-baseline-account'
      ? state.lastOutcome.actualUser
      : undefined;

  const handlePrimarySubmit = () => {
    if (!canPressSubmit) return;
    Keyboard.dismiss();
    form.onSubmitForm();
  };

  return (
    <View style={styles.container} testID={email ? 'email-login-form-view' : 'custom-login-form-view'}>
      {email ? (
        <NodeSeekEmailAddress state={email} form={form} />
      ) : (
        <>
          {webViewBlockMessage ? <LiveNotice notice={blockNotice(webViewBlockMessage)} /> : null}

          {ambiguousUser ? (
            <LiveNotice
              testID="ambiguous-baseline-banner"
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
                  onPress={form.onConfirmAmbiguousAccount}
                />
                <AppButton
                  testID="retry-ambiguous-account-button"
                  label="重新登录"
                  variant="default"
                  style={styles.ambiguousAction}
                  onPress={form.onRetryAmbiguousAccount}
                />
              </View>
            </LiveNotice>
          ) : state.notice ? (
            <LiveNotice testID="custom-login-notice" notice={toAuthNotice(state.notice)} />
          ) : null}

          <PasswordFields state={state} form={form} isBusy={isBusy} onSubmit={handlePrimarySubmit} />
        </>
      )}
      {/* Keep one Turnstile document in the same slot while switching between unsubmitted forms. */}
      {(!email || (!remaining && !isBusy)) && (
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
            <InlineTurnstile
              state={state}
              form={form}
              userAgent={userAgent}
              onInlineCaptchaMount={onInlineCaptchaMount}
            />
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
      )}
      {email ? (
        <NodeSeekEmailActions state={email} form={form} remaining={remaining} />
      ) : (
        <>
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
            {state.site === 'nodeseek' ? (
              <>
                <MenuButton
                  testID="login-method-email"
                  icon={Mail}
                  label="邮箱验证码登录"
                  disabled={isBusy}
                  onPress={dismissAnd(form.onOpenEmailLogin)}
                />
                <View style={styles.divider} />
              </>
            ) : null}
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
                  onPress={dismissAnd(form.onStartBrowserOtp)}
                />
                <View style={styles.divider} />
                <MenuButton
                  testID="login-method-github-oauth"
                  icon={GitFork}
                  label="应用内 GitHub 登录"
                  valueBelow
                  value="可切到后台完成 GitHub 二步验证"
                  disabled={isBusy}
                  onPress={dismissAnd(form.onOpenGitHubPathA)}
                />
                <View style={styles.divider} />
              </>
            ) : null}
            <MenuButton
              testID="login-method-site-webview"
              icon={Globe}
              label="原站网页登录"
              disabled={isBusy}
              onPress={dismissAnd(form.onOpenSiteLoginWebView)}
            />
          </View>
        </>
      )}
    </View>
  );
}

function PasswordFields({
  state,
  form,
  isBusy,
  onSubmit
}: {
  state: CustomLoginState;
  form: LoginForm;
  isBusy: boolean;
  onSubmit: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createCustomLoginFormViewStyles);
  const { accountValue, secretValue } = form;
  const [secretVisible, setSecretVisible] = useState(false);
  const accountLabel =
    state.site === 'linuxdo' ? '用户名或邮箱' : state.site === 'nodeseek' ? '邮箱或用户名' : '账号 / 手机号 / ID';
  return (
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
          onSubmitEditing={onSubmit}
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
  );
}
