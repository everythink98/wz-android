import { StyleSheet } from 'react-native';
import {
  alphaColor,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  createUiTypography
} from '@/ui/theme/tokens';

export function createLoginWebViewStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    loginWebViewModal: {
      flex: 1,
      backgroundColor: theme.surface
    },
    loginWebViewChrome: {
      zIndex: 1,
      backgroundColor: theme.surface,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    loginWebViewHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8,
      justifyContent: 'space-between',
      minHeight: 64,
      paddingLeft: 20,
      paddingRight: 8,
      paddingVertical: 8,
      backgroundColor: theme.surface
    },
    loginWebViewHeaderWithBack: {
      paddingLeft: 8
    },
    loginWebViewTitle: ui.weightedText('600', theme.ink, 17),
    loginWebViewTitleBlock: {
      flex: 1,
      gap: 3,
      paddingVertical: 2
    },
    loginWebViewSubtitle: ui.text(theme.muted, 12, 18),
    loginWebViewToolbar: {
      flexGrow: 0,
      flexShrink: 0,
      backgroundColor: theme.surface
    },
    toolbarContent: {
      paddingHorizontal: 14,
      paddingBottom: 8
    },
    loginWebViewBody: {
      flex: 1,
      backgroundColor: theme.surface
    },
    loginWebViewFooter: {
      flexShrink: 0,
      paddingHorizontal: 20,
      paddingVertical: 12,
      gap: 12,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      backgroundColor: theme.surface
    },
    footerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12
    },
    primaryAction: {
      flex: 1
    },
    loading: {
      position: 'absolute',
      zIndex: 1,
      top: 12,
      left: 20,
      right: 20,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: theme.surface,
      borderColor: alphaColor(theme.primary, 0.18),
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 12,
      paddingVertical: 10
    },
    loadingText: {
      ...ui.text(theme.dark ? theme.primary : theme.primaryStrong, 12, 18),
      flexShrink: 1
    },
    errorBox: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      marginHorizontal: 20,
      marginBottom: 12,
      backgroundColor: alphaColor(theme.danger, theme.dark ? 0.08 : 0.035),
      borderColor: alphaColor(theme.danger, 0.12),
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      padding: 12
    },
    errorText: {
      ...ui.text(theme.danger, 13, 19),
      flex: 1
    },
    actions: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'nowrap',
      gap: 12
    }
  });
}
