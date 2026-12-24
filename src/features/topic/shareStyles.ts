import { StyleSheet } from 'react-native';
import { INLINE_ATTACHMENT_HORIZONTAL_INSET } from '@/platform/media/inlineMedia';
import {
  avatarFrame,
  bodyColumn,
  centered,
  centeredSquare,
  fillSpace,
  outlinedSurface,
  readerContentInset,
  row,
  screenSurface,
  wrappedRow
} from '@/ui/theme/layout';
import {
  alphaColor,
  createReaderTypography,
  createTheme,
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

export const sharePaper = createTheme({ theme: 'light' });
const frameInset = 8;
const postInset = readerContentInset - frameInset;

export const shareImageStyles = StyleSheet.create({
  block: { maxWidth: '100%', alignSelf: 'stretch' },
  sticker: { maxWidth: '100%', alignSelf: 'flex-start', marginHorizontal: INLINE_ATTACHMENT_HORIZONTAL_INSET },
  inline: { paddingHorizontal: INLINE_ATTACHMENT_HORIZONTAL_INSET }
});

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
    preview: { flex: 1, backgroundColor: theme.surface2, justifyContent: 'center', paddingVertical: 16 },
    paper: { flexGrow: 0, alignSelf: 'center', borderRadius: readerRadii.surface, backgroundColor: sharePaper.surface },
    canvas: { backgroundColor: sharePaper.surface },
    frame: { padding: frameInset, backgroundColor: alphaColor(sharePaper.primary, 0.095) },
    card: {
      paddingHorizontal: postInset,
      paddingTop: 20,
      paddingBottom: 16,
      borderRadius: readerRadii.sheet,
      backgroundColor: sharePaper.surface
    },
    header: { gap: 17, marginBottom: 10 },
    byline: row(11),
    identity: bodyColumn(1),
    origin: { ...wrappedRow(9), rowGap: 2 },
    compactSource: reading.weightedText('700', sharePaper.ink, 12, 18),
    avatar: {
      ...centered,
      ...avatarFrame(42),
      overflow: 'hidden',
      backgroundColor: sharePaper.primarySoft
    },
    photo: { width: '100%', height: '100%' },
    initial: reading.weightedText('700', sharePaper.accent, 17, 24),
    author: reading.weightedText('700', sharePaper.ink, 16, 22),
    hash: reading.weightedText('600', sharePaper.accent, 13, 18),
    category: reading.text(sharePaper.muted, 12, 18),
    source: { ...reading.weightedText('800', sharePaper.ink, 17, 23), letterSpacing: -0.5, maxWidth: '42%' },
    title: reading.weightedText('700', sharePaper.ink, 21, 30),
    meta: { ...wrappedRow(16), rowGap: 6, marginTop: 6 },
    stat: row(5),
    count: reading.numericText(sharePaper.muted, 12, 18, '500'),
    date: { ...reading.numericText(sharePaper.muted, 12, 18), marginLeft: 'auto' },
    footer: { ...row(12), paddingHorizontal: 10, paddingTop: 15, paddingBottom: 3 },
    credit: bodyColumn(3),
    brand: row(5),
    wordmark: { ...reading.weightedText('700', sharePaper.ink, 14, 20), letterSpacing: 0.5 },
    link: reading.text(sharePaper.muted, 11, 16),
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
