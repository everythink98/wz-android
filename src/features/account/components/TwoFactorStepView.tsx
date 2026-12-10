import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Globe, Hash, Ticket, Timer } from 'lucide-react-native';
import type {
  CustomLoginNotice,
  DiscourseSecondFactorMethod,
  SecondFactorChallenge
} from '@/domain/session/customLoginMachine';
import type { AuthNotice } from '@/domain/session/siteSessionPrompts';
import { AppButton } from '@/ui/controls/ButtonControls';
import { MenuButton } from '@/ui/controls/ExpandableControls';
import { AuthNoticeBox } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';
import { LoginField, LoginFields, loginFormInsets, LoginVerificationOptions } from './LoginFormLayout';

const NODESEEK_TOTP_COUNTDOWN_SECONDS = 30;

function toAuthNotice(notice: CustomLoginNotice): AuthNotice {
  if (notice.tone === 'error') {
    return { kind: 'login-expired', tone: 'danger', message: notice.message };
  }
  if (notice.tone === 'warning') {
    return { kind: 'verification-required', tone: 'warning', message: notice.message };
  }
  return { kind: 'anonymous', tone: 'neutral', message: notice.message };
}

function nodeSeekCountdown(): number {
  return NODESEEK_TOTP_COUNTDOWN_SECONDS - (Math.floor(Date.now() / 1000) % NODESEEK_TOTP_COUNTDOWN_SECONDS);
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const fontSize = createUiFontSizer(settings);
  return StyleSheet.create({
    container: {
      alignSelf: 'center',
      width: '100%',
      maxWidth: loginFormInsets.maxWidth,
      paddingHorizontal: loginFormInsets.horizontal,
      paddingTop: 16,
      paddingBottom: 28,
      gap: 20
    },
    intro: {
      gap: 4
    },
    heading: {
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(fontSize(23), fontSize(30)),
      fontWeight: '700'
    },
    description: {
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(fontSize(14), fontSize(20))
    },
    methodBlock: {
      gap: 8
    },
    fieldLabel: {
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(fontSize(13)),
      fontWeight: '500'
    },
    codeSection: { gap: 8 },
    countdownText: {
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(fontSize(13), fontSize(19)),
      fontVariant: ['tabular-nums']
    },
    primaryButton: {
      minHeight: 52,
      justifyContent: 'center',
      width: '100%'
    },
    fallbackSection: {
      gap: 6
    },
    fallbackHeading: {
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(fontSize(12)),
      fontWeight: '500'
    }
  });
}

export type TwoFactorStepViewProps = {
  challenge: SecondFactorChallenge;
  selectedMethod?: DiscourseSecondFactorMethod;
  codeValue: string;
  notice?: CustomLoginNotice | null;
  submitting?: boolean;
  onCodeChange: (value: string) => void;
  onSelectMethod?: (method: DiscourseSecondFactorMethod) => void;
  onSubmit: () => void;
  onFallbackLegacy: () => void;
};

export function TwoFactorStepView({
  challenge,
  selectedMethod = 1,
  codeValue,
  notice,
  submitting = false,
  onCodeChange,
  onSelectMethod,
  onSubmit,
  onFallbackLegacy
}: TwoFactorStepViewProps) {
  const { styles } = useReaderThemeStyles(createStyles);
  const [countdownSeconds, setCountdownSeconds] = useState(nodeSeekCountdown);

  useEffect(() => {
    if (challenge.site !== 'nodeseek') return;
    const update = () => setCountdownSeconds(nodeSeekCountdown());
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [challenge.site]);

  const isLinuxDo = challenge.site === 'linuxdo';
  const isNodeSeek = challenge.site === 'nodeseek';
  const activeMethod: DiscourseSecondFactorMethod = isLinuxDo ? selectedMethod : 1;
  const trimmedCode = codeValue.trim();
  const canSubmit = !submitting && (isNodeSeek ? /^\d{6}$/.test(trimmedCode) : trimmedCode.length > 0);

  const methodItems = isLinuxDo
    ? (challenge.availableMethods ?? ([1, 2] as const)).map((method) => ({
        value: String(method),
        label: method === 1 ? '验证器代码' : '备用恢复码',
        icon: method === 1 ? Timer : Ticket
      }))
    : [];
  const supportsCode = isNodeSeek || methodItems.length > 0;

  return (
    <View style={styles.container} testID="custom-login-two-factor-view">
      {notice ? (
        <View accessibilityLiveRegion="polite">
          <AuthNoticeBox notice={toAuthNotice(notice)} />
        </View>
      ) : null}

      <View style={styles.intro}>
        <Text accessibilityRole="header" style={styles.heading}>
          二步验证
        </Text>
        <Text style={styles.description}>
          {!supportsCode
            ? '请在原站网页使用账号已启用的验证方式。'
            : isLinuxDo
              ? activeMethod === 1
                ? '请输入验证器应用生成的 6 位动态代码。'
                : '请输入你的 linux.do 备用恢复码。'
              : '请输入 6 位数字二步验证码以完成 NodeSeek 登录。'}
        </Text>
      </View>

      {isLinuxDo && methodItems.length > 0 ? (
        <View style={styles.methodBlock}>
          <Text style={styles.fieldLabel}>验证方式</Text>
          <LoginVerificationOptions
            items={methodItems}
            value={String(activeMethod)}
            disabled={submitting}
            testIDPrefix="two-factor-method"
            onChange={(value) => {
              const nextMethod: DiscourseSecondFactorMethod = value === '2' ? 2 : 1;
              onSelectMethod?.(nextMethod);
            }}
          />
        </View>
      ) : null}

      {supportsCode && (
        <>
          <View style={styles.codeSection}>
            <LoginFields>
              <LoginField
                testID="two-factor-code-input"
                label={isLinuxDo ? (activeMethod === 1 ? '验证器代码' : '备用恢复码') : '6 位二步验证码'}
                icon={isLinuxDo && activeMethod === 2 ? Ticket : Hash}
                placeholder={isLinuxDo && activeMethod === 2 ? '输入备用恢复码' : '输入 6 位数字验证码'}
                value={codeValue}
                onChangeText={(text) => {
                  if (isNodeSeek) {
                    onCodeChange(text.replace(/[^0-9]/g, '').slice(0, 6));
                    return;
                  }
                  onCodeChange(text);
                }}
                keyboardType={isNodeSeek || activeMethod === 1 ? 'number-pad' : 'default'}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="one-time-code"
                textContentType="oneTimeCode"
                maxLength={isNodeSeek ? 6 : activeMethod === 1 ? 8 : 64}
                returnKeyType="done"
                editable={!submitting}
                onSubmitEditing={() => {
                  if (canSubmit) onSubmit();
                }}
              />
            </LoginFields>
            {isNodeSeek ? (
              <Text style={styles.countdownText} testID="nodeseek-2fa-countdown">
                {`验证码将在 ${countdownSeconds} 秒后刷新`}
              </Text>
            ) : null}
          </View>

          <AppButton
            testID="two-factor-submit-button"
            label={submitting ? '正在提交二步验证…' : '验证并登录'}
            variant="solid"
            size="lg"
            style={styles.primaryButton}
            loading={submitting}
            disabled={!canSubmit}
            onPress={onSubmit}
          />
        </>
      )}

      <View style={styles.fallbackSection}>
        <Text accessibilityRole="header" style={styles.fallbackHeading}>
          其他验证方式
        </Text>
        <MenuButton
          testID="two-factor-fallback-legacy"
          icon={Globe}
          label="改用原站网页登录"
          valueBelow
          value="支持安全密钥或其他二步验证方式"
          disabled={submitting}
          onPress={onFallbackLegacy}
        />
      </View>
    </View>
  );
}
