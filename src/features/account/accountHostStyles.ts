import { StyleSheet } from 'react-native';
import { centeredSquare, fillSpace, row, screenSurface, topDivider } from '@/ui/theme/layout';
import {
  alphaColor,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

export const hiddenBrowserStyles = StyleSheet.create({
  webView: { flex: 0, width: 1, height: 1, opacity: 0, backgroundColor: 'transparent' },
  host: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: 1,
    height: 1,
    overflow: 'hidden',
    opacity: 0,
    zIndex: -1,
    elevation: -1
  },
  errorPlaceholder: { flex: 1, backgroundColor: 'transparent' }
});

export function createAccountHostStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const success = theme.dark ? '#3DD68C' : '#218358';
  return StyleSheet.create({
    flex: fillSpace,
    webView: screenSurface(theme),
    verificationStatus: { backgroundColor: theme.surface, flexGrow: 1, padding: 24, justifyContent: 'center', gap: 12 },
    verificationContent: { alignSelf: 'center', width: '100%', maxWidth: 440, gap: 12 },
    verificationStatusIcon: {
      ...centeredSquare(52),
      alignSelf: 'flex-start',
      borderRadius: readerRadii.surface,
      backgroundColor: theme.primarySoft,
      marginBottom: 8
    },
    verificationAccent: { color: theme.primary },
    verificationSuccess: { color: success },
    verificationWarning: { color: theme.warning },
    verificationSuccessBackground: { backgroundColor: alphaColor(success, theme.dark ? 0.12 : 0.08) },
    verificationWarningBackground: { backgroundColor: alphaColor(theme.warning, theme.dark ? 0.12 : 0.08) },
    verificationTitle: ui.weightedText('600', theme.ink, 20),
    verificationBody: ui.text(theme.muted, 14, 22),
    verificationHint: ui.text(theme.muted, 12, 18),
    verificationResult: { ...topDivider(theme), paddingTop: 16, marginTop: 4, gap: 6 },
    verificationResultHeader: row(8),
    verificationResultBody: { marginLeft: 26 },
    verificationResultLabel: { flex: 1, ...ui.weightedText('500', theme.ink, 14) }
  });
}

export type AccountHostStyles = ReturnType<typeof createAccountHostStyles>;
