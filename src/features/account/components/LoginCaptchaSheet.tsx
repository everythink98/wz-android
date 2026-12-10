import { useContext, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { Maximize2, Minimize2, X } from 'lucide-react-native';
import { IconButton } from '@/ui/controls/ButtonControls';
import { AuthNoticeBox } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  readerRadii,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';
import { CaptchaOnlyWebView, type CaptchaOnlyWebViewProps } from './CaptchaOnlyWebView';

type PopupProvider = Exclude<CaptchaOnlyWebViewProps['provider'], 'turnstile'>;

const providerLabels: Record<PopupProvider, string> = {
  hcaptcha: 'hCaptcha',
  engagelab: 'EngageLab',
  aliyun: '阿里云'
};

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const size = createUiFontSizer(settings);
  return StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFill, justifyContent: 'flex-end' },
    backdrop: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0, 0, 0, 0.32)' },
    panel: {
      height: '70%',
      backgroundColor: theme.surface,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopLeftRadius: readerRadii.sheet,
      borderTopRightRadius: readerRadii.sheet,
      overflow: 'hidden'
    },
    fullScreen: { height: '100%', borderTopWidth: 0, borderTopLeftRadius: 0, borderTopRightRadius: 0 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 56,
      paddingLeft: 16,
      paddingRight: 8,
      paddingVertical: 4,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    expandAction: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 48, paddingRight: 8 },
    headerCopy: { flex: 1, gap: 2 },
    title: { color: theme.ink, fontFamily, ...textSizeStyle(size(16), size(22)), fontWeight: '600' },
    status: { color: theme.muted, fontFamily, ...textSizeStyle(size(12), size(18)) },
    blocked: { padding: 16 }
  });
}

export function LoginCaptchaSheet({
  expanded,
  onExpandedChange,
  onDismiss,
  shouldMount,
  blockMessage,
  provider,
  ...captcha
}: Pick<CaptchaOnlyWebViewProps, 'site' | 'nonce' | 'onToken' | 'onError' | 'onWebViewMountChange'> & {
  provider: PopupProvider;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onDismiss: () => void;
  shouldMount: boolean;
  blockMessage?: string;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const { width } = useWindowDimensions();
  const insets = useContext(SafeAreaInsetsContext);
  const [status, setStatus] = useState<'loading' | 'ready' | 'slow'>('loading');
  const contentWidth = Math.max(1, width - (insets?.left ?? 0) - (insets?.right ?? 0));
  const ExpansionIcon = expanded ? Minimize2 : Maximize2;

  return (
    <View style={styles.overlay} accessibilityViewIsModal testID="unified-login-captcha-popup">
      <Pressable style={styles.backdrop} accessible={false} onPress={onDismiss} />
      <View style={[styles.panel, expanded && styles.fullScreen]}>
        <View style={styles.header}>
          <Pressable
            style={styles.expandAction}
            accessibilityRole="button"
            accessibilityLabel={expanded ? '收起验证码' : '全屏显示验证码'}
            accessibilityState={{ expanded }}
            onPress={() => onExpandedChange(!expanded)}
          >
            <View style={styles.headerCopy}>
              <Text style={styles.title}>{providerLabels[provider]} 人机验证</Text>
              {shouldMount ? (
                <Text style={styles.status} accessibilityLiveRegion="polite">
                  {status === 'ready'
                    ? '验证通过后自动继续登录'
                    : status === 'slow'
                      ? '验证码加载较慢，请稍候'
                      : '正在加载验证码…'}
                </Text>
              ) : null}
            </View>
            <ExpansionIcon
              size={18}
              color={theme.dark ? theme.primary : theme.primaryStrong}
              strokeWidth={1.8}
              accessible={false}
            />
          </Pressable>
          <IconButton icon={X} iconOnly label="取消验证" testID="captcha-popup-cancel-button" onPress={onDismiss} />
        </View>
        {shouldMount ? (
          <CaptchaOnlyWebView
            {...captcha}
            provider={provider}
            theme={theme.dark ? 'dark' : 'light'}
            locale="zh-CN"
            containerWidth={contentWidth}
            fillContainer
            testID={`popup-stage1-webview-${provider}`}
            onStatus={setStatus}
            onChallengeChange={onExpandedChange}
            onClose={onDismiss}
          />
        ) : (
          <View style={styles.blocked} accessibilityLiveRegion="polite">
            <AuthNoticeBox
              notice={{
                kind: 'verification-required',
                tone: 'danger',
                message: blockMessage || '暂时无法打开人机验证，请稍后重试。'
              }}
            />
          </View>
        )}
      </View>
    </View>
  );
}
