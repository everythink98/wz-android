import { StyleSheet } from 'react-native';
import { sheetBackdrop, sheetSurface } from '@/ui/sheets/styles';
import {
  actionTarget,
  bodyColumn,
  bottomDivider,
  centered,
  centeredRow,
  fillSpace,
  flexBody,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import {
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';

export const loginFormInsets = { maxWidth: 480, horizontal: 20 };
const inlineCaptchaHeight = 72;

const loginForm = {
  alignSelf: 'center',
  width: '100%',
  maxWidth: loginFormInsets.maxWidth,
  paddingHorizontal: loginFormInsets.horizontal,
  paddingBottom: 28
} as const;
const loginButton = { minHeight: 52, justifyContent: 'center', width: '100%' } as const;

export function createUnifiedLoginModalStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    modalSurface: screenSurface(theme),
    flex: fillSpace,
    scrollContent: { flexGrow: 1 },
    centerContent: { flex: 1, ...centered, paddingHorizontal: loginFormInsets.horizontal, gap: 12 },
    centerNoticeWrap: { width: '100%', maxWidth: loginFormInsets.maxWidth },
    confirmationAction: actionTarget,
    resumeAction: { ...actionTarget, marginHorizontal: 16 },
    verificationHint: { ...ui.text(theme.muted, 12, 18), textAlign: 'center' }
  });
}

export function createCustomLoginFormViewStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const captchaCaption = { flex: 1, ...ui.text(theme.muted, 13, 19) };
  return StyleSheet.create({
    container: { ...loginForm, paddingTop: 4, gap: 22 },
    credentialsSection: { gap: 4 },
    savedCredentialRow: { ...row(8, 'space-between'), minHeight: 48, paddingLeft: 2 },
    savedCredentialCopy: { ...flexBody, ...row(8) },
    savedCredentialText: { flex: 1, ...ui.weightedText('500', theme.ink, 14, 20) },
    savedCredentialFillButton: actionTarget,
    captchaSection: { gap: 10 },
    sectionLabel: ui.weightedText('600', theme.ink, 14, 20),
    inlineCaptchaSlot: { minHeight: inlineCaptchaHeight, width: '100%', justifyContent: 'center', overflow: 'hidden' },
    captchaStatusRow: row(8),
    captchaStatusText: captchaCaption,
    captchaHintRow: row(8, 'space-between'),
    captchaHintText: captchaCaption,
    captchaReadyText: { color: theme.accent, fontWeight: '500' },
    captchaWarningText: { color: theme.warning },
    captchaRetryButton: { ...actionTarget, backgroundColor: 'transparent' },
    primaryButton: loginButton,
    divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line, marginLeft: 42 },
    otherMethodsSection: { gap: 2 },
    otherMethodsHeading: { ...ui.weightedText('500', theme.muted, 13, 18), marginBottom: 4 },
    otpWaitContent: { gap: 10 },
    otpWaitTitle: ui.weightedText('600', theme.ink, 16),
    otpWaitBody: ui.text(theme.muted, 13, 19),
    otpWaitActions: { gap: 10 },
    ambiguousActions: wrappedRow(8),
    ambiguousAction: { minHeight: 48 }
  });
}

export function createTwoFactorStepViewStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    container: { ...loginForm, paddingTop: 16, gap: 20 },
    intro: { gap: 4 },
    heading: ui.weightedText('700', theme.ink, 23, 30),
    description: ui.text(theme.muted, 14, 20),
    methodBlock: { gap: 8 },
    fieldLabel: ui.weightedText('500', theme.ink, 13),
    codeSection: { gap: 8 },
    countdownText: ui.numericText(theme.muted, 13, 19),
    primaryButton: loginButton,
    fallbackSection: { gap: 6 },
    fallbackHeading: ui.weightedText('500', theme.muted, 12)
  });
}

export function createCaptchaOnlyWebViewStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    inlineHost: { height: inlineCaptchaHeight, width: '100%', backgroundColor: 'transparent', overflow: 'hidden' },
    popupHost: { flex: 1, width: '100%', backgroundColor: theme.surface },
    webView: { flex: 1, backgroundColor: 'transparent' }
  });
}

export function createLoginFormLayoutStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    header: {
      alignSelf: 'center',
      width: '100%',
      maxWidth: loginFormInsets.maxWidth,
      ...row(8),
      paddingLeft: loginFormInsets.horizontal,
      paddingRight: 10,
      paddingTop: 12,
      paddingBottom: 18
    },
    compactHeader: { paddingTop: 4, paddingBottom: 6 },
    headerWithBack: { paddingLeft: 8, gap: 2 },
    titleBlock: bodyColumn(4),
    title: ui.weightedText('700', theme.ink, 28, 34),
    compactTitle: { ...textSizeStyle(ui.size(17), ui.size(23)), fontWeight: '600' },
    subtitle: ui.text(theme.muted, 13, 18),
    fields: {
      borderColor: theme.line,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: readerRadii.surface,
      paddingHorizontal: 14
    },
    field: row(4),
    separatedField: topDivider(theme),
    fieldContent: { ...flexBody, paddingTop: 10 },
    fieldCaption: row(6),
    fieldLabel: { flexShrink: 1, ...ui.weightedText('500', theme.muted, 13, 18) },
    input: { minHeight: 48, paddingHorizontal: 0, paddingVertical: 8, ...ui.text(theme.ink, 16, 22) },
    fieldAccessory: { alignSelf: 'flex-end', marginRight: -8 }
  });
}

export function createLoginCaptchaSheetStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFill, justifyContent: 'flex-end' },
    backdrop: sheetBackdrop,
    panel: { height: '70%', ...sheetSurface(theme), ...topDivider(theme), overflow: 'hidden' },
    fullScreen: { height: '100%', borderTopWidth: 0, borderTopLeftRadius: 0, borderTopRightRadius: 0 },
    header: {
      ...centeredRow,
      minHeight: 56,
      paddingLeft: 16,
      paddingRight: 8,
      paddingVertical: 4,
      ...bottomDivider(theme)
    },
    expandAction: { flex: 1, ...row(8), minHeight: 48, paddingRight: 8 },
    headerCopy: { flex: 1, gap: 2 },
    title: ui.weightedText('600', theme.ink, 16, 22),
    status: ui.text(theme.muted, 12, 18),
    blocked: { padding: 16 }
  });
}
