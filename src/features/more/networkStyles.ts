import { StyleSheet } from 'react-native';
import {
  bodyColumn,
  bottomDivider,
  centeredRow,
  centeredSquare,
  flexBody,
  row,
  screenSurface
} from '@/ui/theme/layout';
import { type ReaderStyleSettings, type ReaderTheme, createUiTypography, readerRadii } from '@/ui/theme/tokens';

export const proxyStyles = StyleSheet.create({
  content: { paddingHorizontal: 20, paddingVertical: 8 },
  errorBanner: { ...row(12), marginHorizontal: 16, marginTop: 4 },
  header: { borderBottomWidth: 0, minHeight: 52 },
  headerIcon: centeredSquare(48),
  headerTitle: { flex: 1, marginHorizontal: 8 },
  card: { paddingVertical: 4 },
  proxyRow: {
    ...row(8),
    borderRadius: readerRadii.control,
    marginHorizontal: -10,
    minHeight: 58,
    paddingLeft: 10,
    paddingRight: 2,
    paddingVertical: 6
  },
  checkCircle: { ...centeredSquare(28), borderRadius: readerRadii.pill, borderWidth: 1.5 },
  proxyAddress: { flexShrink: 1, fontWeight: '600' },
  proxyDetails: { flexWrap: 'wrap', rowGap: 0 },
  proxyHost: { maxWidth: '100%' },
  proxyStatus: { flexShrink: 1 },
  addressLine: { ...row(8), minWidth: 0 },
  currentBadge: {
    borderRadius: readerRadii.badge,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 2
  },
  rowActions: centeredRow,
  addRowMuted: { opacity: 0.6 },
  addRowFirst: { borderTopWidth: 0 },
  addRow: {
    ...row(8),
    borderTopWidth: StyleSheet.hairlineWidth,
    minHeight: 48,
    paddingHorizontal: 0,
    paddingVertical: 10
  },
  sheetBody: { gap: 12 },
  fieldRow: { flexDirection: 'row', gap: 10 },
  fieldMain: flexBody,
  portField: { width: 112 }
});

export function createNetworkSettingsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accent = theme.accent;
  const hairlineBottom = bottomDivider(theme);
  const sectionHeading = ui.weightedText('600', accent, 13, 18);
  return StyleSheet.create({
    page: screenSurface(theme),
    content: { paddingTop: 12, paddingBottom: 32 },
    sections: { gap: 18 },
    testBar: { backgroundColor: theme.surface },
    sectionGap: { height: 8, marginBottom: 16, backgroundColor: theme.surface2 },
    field: { flexGrow: 1, borderBottomWidth: 1, borderBottomColor: theme.line },
    fieldFocused: { borderBottomColor: accent },
    fieldLabel: ui.weightedText('500', theme.muted, 13, 19),
    fieldInput: { ...ui.text(theme.ink, 16), minHeight: 48, paddingHorizontal: 0, paddingVertical: 7 },
    dohHeader: centeredRow,
    dohForm: { flexShrink: 1, gap: 10 },
    dohList: { flexGrow: 0, flexShrink: 1 },
    dohDetails: { gap: 10, paddingHorizontal: 4, paddingVertical: 4 },
    dohSummary: { ...ui.weightedText('500', theme.muted, 13, 19), marginHorizontal: 4 },
    dohActions: { ...row(8, 'space-between'), marginTop: 4, flexWrap: 'wrap', rowGap: 0 },
    dohTest: { gap: 8, paddingHorizontal: 4, paddingBottom: 6 },
    dohResult: { ...row(8, 'space-between'), flexWrap: 'wrap', rowGap: 2 },
    dohMetric: ui.numericText(theme.ink, 13, 19, '500'),
    dohDecision: ui.weightedText('600', accent, 16, 22),
    dohTableRow: { ...row(6), paddingVertical: 7 },
    dohTableValue: { flex: 1.1, alignItems: 'flex-end', minWidth: 0, textAlign: 'right' },
    dohStatus: ui.numericText(theme.muted, 11, 15),
    dohRestricted: { color: theme.warning },
    dohGroup: { ...sectionHeading, marginHorizontal: 4, marginTop: 16, marginBottom: 5 },
    dohManagement: { ...row(8), marginHorizontal: 4, minHeight: 56, ...hairlineBottom },
    siteResult: {
      ...row(16),
      marginHorizontal: 20,
      paddingVertical: 10,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth
    },
    siteMark: centeredSquare(24),
    siteTime: { ...ui.numericText(theme.ink, 15, 21, '600'), flexShrink: 1, textAlign: 'right' },
    sectionHeader: { ...row(12, 'space-between'), paddingHorizontal: 20, paddingBottom: 5 },
    heading: ui.weightedText('600', accent, 14, 20),
    status: { ...ui.text(theme.muted, 13, 19), flexShrink: 1, textAlign: 'right' },
    row: { ...row(16), paddingVertical: 11, minHeight: 52 },
    choice: { paddingHorizontal: 4 },
    modeRow: { paddingHorizontal: 20 },
    modeIcon: centeredSquare(24),
    rowCopy: bodyColumn(2),
    divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line },
    actionDivider: { marginLeft: 60 },
    title: ui.text(theme.ink, 16, 22),
    active: { color: accent, fontWeight: '600' },
    pressed: { backgroundColor: theme.surface2 },
    description: ui.text(theme.muted, 13, 19),
    error: ui.text(theme.danger, 13, 19),
    pageError: { paddingHorizontal: 20 },
    logToolbar: { ...hairlineBottom, ...centeredRow, paddingHorizontal: 12, backgroundColor: theme.surface },
    logFilters: flexBody,
    logList: { paddingHorizontal: 20, paddingBottom: 24 },
    logDay: { ...sectionHeading, paddingTop: 16, paddingBottom: 4 },
    logRow: { ...hairlineBottom, gap: 4, paddingVertical: 10, backgroundColor: theme.surface },
    logLine: { flexDirection: 'row', alignItems: 'baseline', gap: 10 },
    logSite: { ...ui.weightedText('600', theme.ink, 14, 20), flex: 1 },
    logTime: ui.numericText(theme.muted, 12, 17),
    logFeedback: { marginHorizontal: 16, marginTop: 10 }
  });
}
