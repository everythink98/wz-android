import { useCallback, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { Globe, Hash, Mail } from 'lucide-react-native';
import { emailResendRemainingMs, isLoginEmail, type CustomLoginState } from '@/domain/session/customLoginMachine';
import { AppButton } from '@/ui/controls/ButtonControls';
import { MenuButton } from '@/ui/controls/ExpandableControls';
import { AuthNoticeBox } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createCustomLoginFormViewStyles } from '../loginStyles';
import type { CustomLoginController } from '../useCustomLoginController';
import { dismissAnd, LoginField, LoginFields, toAuthNotice } from './LoginFormLayout';

export type EmailForm = Pick<
  CustomLoginController,
  | 'webViewBlockMessage'
  | 'verificationCode'
  | 'onVerificationCodeChange'
  | 'onEmailChange'
  | 'onSubmitEmail'
  | 'onOpenSiteLoginWebView'
>;

export function useResendCountdown(resendAt: number) {
  // Read the clock on the first render back from password login. Even one stale
  // countdown frame would unmount the pending widget shared by both forms.
  const subscribe = useCallback(
    (notify: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      function schedule() {
        const left = emailResendRemainingMs(resendAt, Date.now());
        if (!left) return;
        const untilNextSecond = left % 1000 || 1000;
        timer = setTimeout(() => {
          schedule();
          notify();
        }, untilNextSecond);
      }
      schedule();
      return () => clearTimeout(timer);
    },
    [resendAt]
  );
  return useSyncExternalStore(subscribe, () => Math.ceil(emailResendRemainingMs(resendAt, Date.now()) / 1000));
}

type EmailProps = {
  state: Extract<CustomLoginState, { phase: 'email_form' } | { submitKind: 'email-send' | 'email-login' }>;
  form: EmailForm;
};

export function NodeSeekEmailAddress({ state, form }: EmailProps) {
  const { styles } = useReaderThemeStyles(createCustomLoginFormViewStyles);
  const busy = state.phase === 'clean_submit_stage2';
  const notice = form.webViewBlockMessage
    ? { tone: 'error' as const, message: form.webViewBlockMessage }
    : state.notice;

  return (
    <>
      <Text accessibilityRole="header" style={styles.otpWaitTitle}>
        邮箱验证码登录
      </Text>
      {notice && (
        <View accessibilityLiveRegion="polite">
          <AuthNoticeBox notice={toAuthNotice(notice)} />
        </View>
      )}
      <LoginFields>
        <LoginField
          label="邮箱地址"
          icon={Mail}
          placeholder="输入绑定的邮箱"
          keyboardType="email-address"
          value={state.enteredAccount}
          onChangeText={form.onEmailChange}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          importantForAutofill="no"
          editable={!busy}
          returnKeyType="next"
        />
      </LoginFields>
    </>
  );
}

export function NodeSeekEmailActions({ state, form, remaining }: EmailProps & { remaining: number }) {
  const { styles } = useReaderThemeStyles(createCustomLoginFormViewStyles);
  const busy = state.phase === 'clean_submit_stage2';
  const sending = busy && state.submitKind === 'email-send';
  const validEmail = isLoginEmail(state.enteredAccount);
  const ready = !busy && !form.webViewBlockMessage && validEmail;
  const canLogin = ready && !!form.verificationCode.trim();
  const submit = dismissAnd(() => {
    if (canLogin) form.onSubmitEmail('email-login');
  });

  return (
    <>
      <AppButton
        label={
          sending
            ? state.stageStatusText
            : remaining
              ? `重新发送（${remaining} 秒）`
              : state.resendAt
                ? '重新发送'
                : '发送验证码'
        }
        variant="primary"
        size="lg"
        style={styles.primaryButton}
        loading={sending}
        disabled={!ready || remaining > 0 || !state.inlineCaptcha}
        onPress={dismissAnd(() => form.onSubmitEmail('email-send'))}
      />
      <LoginFields>
        <LoginField
          label="邮箱验证码"
          icon={Hash}
          placeholder="输入邮件中的验证码"
          value={form.verificationCode}
          onChangeText={form.onVerificationCodeChange}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="one-time-code"
          textContentType="oneTimeCode"
          editable={!busy}
          returnKeyType="done"
          onSubmitEditing={submit}
        />
      </LoginFields>
      <AppButton
        label={busy && !sending ? state.stageStatusText : '验证并登录'}
        variant="solid"
        size="lg"
        style={styles.primaryButton}
        loading={busy && !sending}
        disabled={!canLogin}
        onPress={submit}
      />
      <MenuButton label="原站网页登录" icon={Globe} disabled={busy} onPress={dismissAnd(form.onOpenSiteLoginWebView)} />
    </>
  );
}
