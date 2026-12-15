import { StyleSheet } from 'react-native';
import { bottomDivider, fillSpace, row, topDivider } from '@/ui/theme/layout';
import {
  type ReaderStyleSettings,
  type ReaderTheme,
  alphaColor,
  createUiTypography,
  readerRadii
} from '@/ui/theme/tokens';

export const hiddenWebView = { display: 'none' } as const;

export function createLoginWebViewStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const surface = { backgroundColor: theme.surface };
  const callout = { borderRadius: readerRadii.control, borderWidth: StyleSheet.hairlineWidth };
  return StyleSheet.create({
    loginWebViewModal: { ...surface, flex: 1 },
    loginWebViewChrome: { ...surface, zIndex: 1, ...bottomDivider(theme) },
    loginWebViewHeader: {
      ...surface,
      ...row(8, 'space-between'),
      minHeight: 64,
      paddingLeft: 20,
      paddingRight: 8,
      paddingVertical: 8
    },
    loginWebViewHeaderWithBack: { paddingLeft: 8 },
    loginWebViewTitle: ui.weightedText('600', theme.ink, 17),
    loginWebViewTitleBlock: { flex: 1, gap: 3, paddingVertical: 2 },
    loginWebViewSubtitle: ui.text(theme.muted, 12, 18),
    loginWebViewToolbar: { ...surface, flexGrow: 0, flexShrink: 0 },
    toolbarContent: { paddingHorizontal: 14, paddingBottom: 8 },
    loginWebViewBody: { ...surface, flex: 1 },
    loginWebViewFooter: {
      ...surface,
      flexShrink: 0,
      paddingHorizontal: 20,
      paddingVertical: 12,
      gap: 12,
      ...topDivider(theme)
    },
    footerActions: row(12),
    primaryAction: fillSpace,
    loading: {
      ...surface,
      ...row(8),
      ...callout,
      position: 'absolute',
      zIndex: 1,
      top: 12,
      left: 20,
      right: 20,
      borderColor: alphaColor(theme.primary, 0.18),
      paddingHorizontal: 12,
      paddingVertical: 10
    },
    loadingText: { ...ui.text(theme.accent, 12, 18), flexShrink: 1 },
    errorBox: {
      ...callout,
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      marginHorizontal: 20,
      marginBottom: 12,
      backgroundColor: alphaColor(theme.danger, theme.dark ? 0.08 : 0.035),
      borderColor: alphaColor(theme.danger, 0.12),
      padding: 12
    },
    errorText: { ...ui.text(theme.danger, 13, 19), flex: 1 },
    actions: { ...row(12), flexWrap: 'nowrap' }
  });
}
