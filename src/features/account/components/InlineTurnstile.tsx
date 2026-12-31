import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { CheckCircle2, RefreshCw } from 'lucide-react-native';
import { getCustomLoginPrimaryButtonLabel, type CustomLoginState } from '@/domain/session/customLoginMachine';
import { AppButton } from '@/ui/controls/ButtonControls';
import { LoadingState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { CustomLoginController } from '../useCustomLoginController';
import type { Stage1Status } from '../customLoginScripts';
import { createCustomLoginFormViewStyles } from '../loginStyles';
import { CaptchaOnlyWebView, type CaptchaOnlyErrorReason } from './CaptchaOnlyWebView';

const REMOUNT_ERROR_REASONS = new Set<CaptchaOnlyErrorReason>([
  'sdk-error',
  'load-timeout',
  'webview-error',
  'renderer-gone'
]);

type InlineWidgetStatus = { kind: Stage1Status } | { kind: 'error'; reason: CaptchaOnlyErrorReason; message: string };

function getInlineFeedback(
  status: InlineWidgetStatus,
  site: CustomLoginState['site'],
  viaVpn: boolean
): { message: string; retry?: 'reset' | 'remount' } | null {
  switch (status.kind) {
    case 'loading':
      return { message: '正在加载人机验证…' };
    case 'ready':
      return null;
    case 'slow':
    case 'checking-slow':
      return {
        message: viaVpn
          ? '验证用时较长，可稍候或检查 VPN 线路。'
          : site === 'yaohuo'
            ? '验证加载较慢。可以稍候或切换验证方式。'
            : '验证用时较长，可稍候或重试。',
        retry: status.kind === 'checking-slow' ? 'reset' : 'remount'
      };
    case 'error':
      if (viaVpn && status.reason === 'load-timeout') {
        return { message: '验证超时，请检查 VPN 线路后重新加载。', retry: 'remount' };
      }
      return {
        message: site === 'yaohuo' ? '验证遇到问题。可以重试或切换验证方式。' : status.message,
        retry: REMOUNT_ERROR_REASONS.has(status.reason) ? 'remount' : 'reset'
      };
  }
}

export type InlineCaptchaForm = Pick<
  CustomLoginController,
  | 'webViewBlockMessage'
  | 'viaVpn'
  | 'inlineCaptchaNonce'
  | 'shouldMountInlineStage1'
  | 'onStage1Token'
  | 'onStage1Expired'
  | 'onStage1Error'
  | 'onInlineCaptchaReset'
>;

export function InlineTurnstile({
  state,
  form,
  userAgent,
  onInlineCaptchaMount
}: {
  state: CustomLoginState;
  form: InlineCaptchaForm;
  userAgent?: string;
  onInlineCaptchaMount?: () => () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createCustomLoginFormViewStyles);
  const { inlineCaptchaNonce, webViewBlockMessage } = form;
  const isBusy = state.phase === 'clean_submit_stage2' || state.phase === 'session_init' || state.phase === 'verifying';
  const primaryLabel = getCustomLoginPrimaryButtonLabel(state);
  const [inlineStatus, setInlineStatus] = useState<InlineWidgetStatus>({ kind: 'loading' });
  const [localResetTrigger, setLocalResetTrigger] = useState(0);

  useEffect(() => {
    setInlineStatus({ kind: 'loading' });
  }, [state.site, state.yaohuoEngine, state.inlineCaptchaGeneration]);

  const isInlineSolved =
    (state.phase === 'custom_form' || state.phase === 'email_form') && state.inlineCaptcha !== null;
  const mounted = form.shouldMountInlineStage1 && !webViewBlockMessage;
  const feedback = isInlineSolved
    ? { message: '验证已通过' }
    : mounted
      ? getInlineFeedback(inlineStatus, state.site, form.viaVpn)
      : null;

  return (
    <>
      <View style={styles.inlineCaptchaSlot} testID="inline-turnstile-slot">
        {mounted ? (
          <CaptchaOnlyWebView
            userAgent={userAgent}
            key={`${state.site}:turnstile:${state.inlineCaptchaGeneration}:${inlineCaptchaNonce}`}
            site={state.site}
            provider="turnstile"
            nonce={inlineCaptchaNonce}
            theme={theme.dark ? 'dark' : 'light'}
            resetTrigger={localResetTrigger}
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
      {feedback ? (
        <View style={styles.captchaHintRow} accessibilityLiveRegion="polite">
          {isInlineSolved ? <CheckCircle2 size={17} strokeWidth={1.8} color={theme.accent} accessible={false} /> : null}
          <Text
            style={[
              styles.captchaHintText,
              isInlineSolved && styles.captchaReadyText,
              feedback.retry && styles.captchaWarningText
            ]}
          >
            {feedback.message}
          </Text>
          {feedback.retry ? (
            <AppButton
              testID="inline-turnstile-retry-button"
              label={feedback.retry === 'remount' ? '重新加载' : '重试'}
              icon={RefreshCw}
              variant="primary"
              style={styles.captchaRetryButton}
              disabled={isBusy}
              onPress={() => {
                setInlineStatus({ kind: 'loading' });
                if (feedback.retry === 'remount') form.onInlineCaptchaReset();
                else setLocalResetTrigger((value) => value + 1);
              }}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}
