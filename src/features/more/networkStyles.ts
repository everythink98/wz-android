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
  const status = { flexDirection: 'row' as const, alignItems: 'center' as const, paddingVertical: 10, gap: 12 };
  const sectionHeading = ui.weightedText('600', accent, 13, 18);
  return StyleSheet.create({
    page: screenSurface(theme),
    content: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 32, gap: 16 },
    group: hairlineBottom,
    heading: { ...sectionHeading, marginBottom: 2 },
    status,
    row: { ...status, minHeight: 48 },
    rowCopy: bodyColumn(2),
    divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line },
    title: ui.weightedText('500', theme.ink, 15, 21),
    checkSlot: { width: 20 },
    active: { color: accent },
    pressed: { opacity: 0.6 },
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
