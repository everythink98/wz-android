import { StyleSheet } from 'react-native';
import { centeredSquare, fillSpace, outlinedSurface, row, screenSurface, wrappedRow } from '@/ui/theme/layout';
import {
  createReaderTypography,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

export function createTopicShareOptionsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    content: { flexShrink: 1 },
    topic: {
      paddingBottom: 14,
      marginBottom: 4,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: theme.line,
      gap: 6
    },
    title: ui.weightedText('500', theme.ink, 15, 22),
    source: ui.text(theme.muted, 12),
    action: { ...row(12), paddingVertical: 10, paddingHorizontal: 2, minHeight: 56, borderRadius: readerRadii.control },
    disabled: { opacity: 0.45 },
    icon: { ...centeredSquare(38), borderRadius: readerRadii.control, backgroundColor: theme.primarySoft },
    labelGroup: { flex: 1, gap: 3 },
    label: ui.weightedText('600', theme.ink, 15),
    description: ui.text(theme.muted, 12, 18),
    feedback: { ...ui.text(theme.success, 13), paddingVertical: 8 },
    error: { ...ui.text(theme.danger, 13), paddingVertical: 8 }
  });
}

export function createTopicShareSheetStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const reading = createReaderTypography(settings);
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    root: screenSurface(theme),
    toolbarLayer: { zIndex: 1 },
    toolbar: { ...row(8, 'space-between'), paddingHorizontal: 12, paddingVertical: 8 },
    headingGroup: { flex: 1, gap: 2, alignItems: 'center' },
    heading: ui.weightedText('600', theme.ink, 17),
    subtitle: ui.text(theme.muted, 12),
    headerSpacer: { width: 48 },
    preview: { flex: 1, backgroundColor: theme.background, paddingVertical: 16 },
    paper: { flex: 1, alignSelf: 'center', borderRadius: readerRadii.surface, backgroundColor: '#ffffff' },
    card: { padding: 24, backgroundColor: '#ffffff' },
    brandRow: row(12, 'space-between'),
    brand: { ...reading.weightedText('700', '#65717b', 12), letterSpacing: 2 },
    source: reading.text('#52606c', 13, 20),
    title: { ...reading.weightedText('700', '#20252b', 22, 31), marginTop: 16, marginBottom: 10 },
    date: { ...reading.text('#65717b', 12, 19), marginBottom: 24 },
    footer: { marginTop: 20, borderTopWidth: 1, borderTopColor: '#e3e7eb', paddingTop: 16, gap: 6 },
    link: reading.text('#285f86', 12, 18),
    actions: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      gap: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: theme.line
    },
    actionRow: { flexDirection: 'row', gap: 12 },
    stackedActions: { flexDirection: 'column' },
    actionSlot: fillSpace,
    stackedButton: { flex: 0 },
    errorRow: wrappedRow(8, 'space-between'),
    statusOverlay: {
      position: 'absolute',
      bottom: 16,
      alignSelf: 'center',
      ...row(8),
      ...outlinedSurface(theme, 'pill'),
      paddingHorizontal: 12,
      paddingVertical: 6
    },
    status: { ...ui.numericText(theme.muted, 12, 18), flexShrink: 1 },
    error: { ...ui.text(theme.danger, 13, 19), flex: 1 }
  });
}
