import { actionTarget, transparentBackground } from '@/ui/theme/layout';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { type ComponentProps, type ReactNode } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { ActivityIndicator } from 'react-native-paper';
import { CircleAlert, X, type LucideIcon } from 'lucide-react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createLoginWebViewStyles, hiddenWebView } from './loginWebViewStyles';

export function LoginWebViewAction({
  label,
  displayLabel = label,
  icon: Icon,
  primary = false,
  danger = false,
  disabled = false,
  loading = false,
  testID,
  onPress
}: {
  label: string;
  displayLabel?: string;
  icon: LucideIcon;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  loading?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  if (!displayLabel) {
    return (
      <IconButton
        testID={testID}
        iconOnly
        label={label}
        disabled={disabled}
        loading={loading}
        icon={Icon}
        onPress={onPress}
      />
    );
  }
  return (
    <AppButton
      testID={testID}
      accessibilityLabel={label}
      label={displayLabel}
      disabled={disabled}
      loading={loading}
      size="lg"
      style={[actionTarget, !primary && transparentBackground]}
      icon={Icon}
      variant={primary ? 'solid' : danger ? 'danger' : 'primary'}
      onPress={onPress}
    />
  );
}

export type InlineLoginWebView = { presented: boolean; bottom?: number };

type LoginWebViewProps = {
  actions?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
  error?: string;
  footer?: ReactNode;
  loading: boolean;
  loadingText: string;
  primaryAction?: ReactNode;
  refreshAction?: ReactNode;
  showContentWhileLoading?: boolean;
  subtitle?: string;
  title: string;
  onClose: () => void;
};

type LoginWebViewSurfaceProps = LoginWebViewProps & {
  backAction?: ReactNode;
  closeTestID?: string;
  containerTestID?: string;
  edges?: ComponentProps<typeof SafeAreaView>['edges'];
  headerTestID?: string;
};

export function LoginWebViewSurface({
  actions,
  backAction,
  children,
  closeTestID,
  containerTestID,
  edges,
  error,
  footer,
  headerAction,
  headerTestID,
  loading,
  loadingText,
  primaryAction,
  refreshAction,
  showContentWhileLoading = false,
  subtitle = '',
  title,
  onClose
}: LoginWebViewSurfaceProps) {
  const { settings, styles, theme } = useReaderThemeStyles(createLoginWebViewStyles);
  const { width, fontScale } = useWindowDimensions();
  const moveAction = headerAction && width < 360 * Math.max(fontScale, settings.uiFontScale);
  const loadingBackground = loading && showContentWhileLoading ? { backgroundColor: 'transparent' } : undefined;

  return (
    <SafeAreaView
      testID={containerTestID}
      edges={edges}
      onTouchStart={recordUserInteraction}
      style={[styles.loginWebViewModal, loadingBackground]}
    >
      <View style={styles.loginWebViewChrome}>
        <View
          testID={headerTestID}
          style={[styles.loginWebViewHeader, backAction ? styles.loginWebViewHeaderWithBack : undefined]}
        >
          {backAction}
          <View style={styles.loginWebViewTitleBlock}>
            <Text style={styles.loginWebViewTitle}>{title}</Text>
            {subtitle ? <Text style={styles.loginWebViewSubtitle}>{subtitle}</Text> : null}
          </View>
          {!moveAction && headerAction}
          <LoginWebViewAction label="关闭" displayLabel="" icon={X} testID={closeTestID} onPress={onClose} />
        </View>
        {actions || moveAction ? (
          <ScrollView
            overScrollMode="never"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.loginWebViewToolbar}
            contentContainerStyle={styles.toolbarContent}
          >
            <View style={styles.actions}>
              {moveAction && headerAction}
              {actions}
            </View>
          </ScrollView>
        ) : null}
        {error ? (
          <View style={styles.errorBox} accessibilityLiveRegion="polite">
            <CircleAlert size={18} strokeWidth={1.8} color={theme.danger} accessible={false} />
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
      </View>
      <View style={[styles.loginWebViewBody, loadingBackground]} testID="login-webview-content">
        {loading ? (
          <View pointerEvents="none" style={styles.loading} accessibilityLiveRegion="polite">
            <ActivityIndicator size="small" color={theme.primary} accessible={false} />
            <Text style={styles.loadingText}>{loadingText}</Text>
          </View>
        ) : null}
        {children}
      </View>
      {footer || primaryAction || refreshAction ? (
        <View style={styles.loginWebViewFooter}>
          {footer}
          {primaryAction || refreshAction ? (
            <View style={styles.footerActions}>
              {primaryAction ? <View style={styles.primaryAction}>{primaryAction}</View> : null}
              {refreshAction}
            </View>
          ) : null}
        </View>
      ) : null}
    </SafeAreaView>
  );
}

type LoginWebViewModalProps = LoginWebViewProps & {
  inline?: InlineLoginWebView;
  visible: boolean;
};

export function LoginWebViewModal({ inline, visible, ...surface }: LoginWebViewModalProps) {
  const { styles, theme } = useReaderThemeStyles(createLoginWebViewStyles);
  const { loading, showContentWhileLoading = false, onClose } = surface;
  const loadingBackground = loading && showContentWhileLoading ? { backgroundColor: 'transparent' } : undefined;
  const page = (
    <LoginWebViewSurface
      {...surface}
      closeTestID={inline ? 'linuxdo-read-recovery-close' : undefined}
      edges={inline?.bottom !== undefined ? ['top'] : undefined}
    />
  );
  if (inline) {
    const presented = visible && inline.presented;
    return (
      <View
        testID="linuxdo-read-recovery"
        pointerEvents={presented ? 'auto' : 'none'}
        importantForAccessibility={presented ? 'auto' : 'no-hide-descendants'}
        style={[StyleSheet.absoluteFill, { bottom: inline.bottom ?? 0 }, !presented && hiddenWebView]}
      >
        {page}
      </View>
    );
  }
  return (
    <Modal
      visible={visible}
      hardwareAccelerated
      transparent={showContentWhileLoading}
      backdropColor={showContentWhileLoading ? undefined : theme.surface}
      animationType="slide"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <SafeAreaProvider style={[styles.loginWebViewModal, loadingBackground]}>{page}</SafeAreaProvider>
    </Modal>
  );
}
