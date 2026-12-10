import { recordUserInteraction } from '@/platform/network/userPresence';
import { type ComponentProps, type ReactNode } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ActivityIndicator } from 'react-native-paper';
import { CircleAlert, X, type LucideIcon } from 'lucide-react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createLoginWebViewStyles } from './loginWebViewStyles';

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
      style={[{ minHeight: 48, justifyContent: 'center' }, !primary && { backgroundColor: 'transparent' }]}
      icon={Icon}
      variant={primary ? 'solid' : danger ? 'danger' : 'primary'}
      onPress={onPress}
    />
  );
}

export type InlineLoginWebView = { presented: boolean; bottom?: number };

export type LoginWebViewSurfaceProps = {
  actions?: ReactNode;
  backAction?: ReactNode;
  children: ReactNode;
  closeTestID?: string;
  containerTestID?: string;
  edges?: ComponentProps<typeof SafeAreaView>['edges'];
  error?: string;
  footer?: ReactNode;
  headerTestID?: string;
  loading: boolean;
  loadingText: string;
  primaryAction?: ReactNode;
  refreshAction?: ReactNode;
  showContentWhileLoading?: boolean;
  subtitle?: string;
  title: string;
  onClose: () => void;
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
  const { styles, theme } = useReaderThemeStyles(createLoginWebViewStyles);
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
          <LoginWebViewAction label="关闭" displayLabel="" icon={X} testID={closeTestID} onPress={onClose} />
        </View>
        {actions ? (
          <ScrollView
            overScrollMode="never"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.loginWebViewToolbar}
            contentContainerStyle={styles.toolbarContent}
          >
            <View style={styles.actions}>{actions}</View>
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

export function LoginWebViewModal({
  actions,
  children,
  error,
  footer,
  inline,
  loading,
  loadingText,
  showContentWhileLoading = false,
  primaryAction,
  refreshAction,
  title,
  subtitle = '',
  visible,
  onClose
}: {
  actions?: ReactNode;
  children: ReactNode;
  error?: string;
  footer?: ReactNode;
  inline?: InlineLoginWebView;
  loading: boolean;
  loadingText: string;
  showContentWhileLoading?: boolean;
  primaryAction?: ReactNode;
  refreshAction?: ReactNode;
  title: string;
  subtitle?: string;
  visible: boolean;
  onClose: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createLoginWebViewStyles);

  const loadingBackground = loading && showContentWhileLoading ? { backgroundColor: 'transparent' } : undefined;
  const page = (
    <LoginWebViewSurface
      actions={actions}
      closeTestID={inline ? 'linuxdo-read-recovery-close' : undefined}
      edges={inline?.bottom !== undefined ? ['top'] : undefined}
      error={error}
      footer={footer}
      loading={loading}
      loadingText={loadingText}
      primaryAction={primaryAction}
      refreshAction={refreshAction}
      showContentWhileLoading={showContentWhileLoading}
      subtitle={subtitle}
      title={title}
      onClose={onClose}
    >
      {children}
    </LoginWebViewSurface>
  );
  if (inline) {
    const presented = visible && inline.presented;
    return (
      <View
        testID="linuxdo-read-recovery"
        pointerEvents={presented ? 'auto' : 'none'}
        importantForAccessibility={presented ? 'auto' : 'no-hide-descendants'}
        style={[StyleSheet.absoluteFill, { bottom: inline.bottom ?? 0 }, !presented && { display: 'none' }]}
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
