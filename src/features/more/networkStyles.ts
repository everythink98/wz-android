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
    content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 32, gap: 20 },
    group: { gap: 2 },
    dohHeader: centeredRow,
    dohForm: { flexShrink: 1, gap: 10 },
    dohList: { flexGrow: 0, flexShrink: 1 },
    dohDetails: { gap: 4, paddingBottom: 4 },
    sectionHeader: { ...row(12, 'space-between'), marginHorizontal: 4, paddingBottom: 8 },
    heading: sectionHeading,
    status: { ...ui.text(theme.muted, 13, 19), flexShrink: 1, textAlign: 'right' },
    row: { ...row(12), paddingVertical: 10, minHeight: 48 },
    choice: { paddingHorizontal: 12, borderRadius: readerRadii.content },
    selected: { backgroundColor: theme.primarySoft },
    indicator: {
      ...centeredSquare(20),
      borderRadius: readerRadii.pill,
      borderWidth: 1.5,
      borderColor: theme.lineStrong
    },
    checked: { borderColor: accent, backgroundColor: accent },
    rowCopy: bodyColumn(2),
    divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line },
    actionDivider: { marginLeft: 45, marginRight: 12 },
    title: ui.weightedText('500', theme.ink, 15, 21),
    active: { color: accent, fontWeight: '600' },
    pressed: { backgroundColor: theme.surface2 },
    description: ui.text(theme.muted, 13, 19),
    error: ui.text(theme.danger, 13, 19),
    logToolbar: { ...hairlineBottom, ...centeredRow, paddingHorizontal: 12, backgroundColor: theme.surface },
    logFilters: flexBody,
    logList: { paddingHorizontal: 20, paddingBottom: 24 },
    logDay: { ...sectionHeading, paddingTop: 16, paddingBottom: 4 },
    logRow: { ...hairlineBottom, gap: 4, paddingVertical: 10, backgroundColor: theme.surface },
    logLine: { flexDirection: 'row', alignItems: 'baseline', gap: 10 },
    logSite: { ...ui.weightedText('600', theme.ink, 14, 20), flex: 1 },
    logTime: ui.numericText(theme.muted, 12, 17),
    logFeedback: { marginHorizontal: 16, marginTop: 10 },
    logResult: { flexShrink: 1, textAlign: 'right' }
  });
}
