import { StyleSheet } from 'react-native';
import { sheetHandle, sheetLayer, sheetSurface } from '@/ui/sheets/styles';
import {
  bodyColumn,
  centered,
  centeredRow,
  centeredSquare,
  clipped,
  flexBody,
  outlinedSurface,
  row,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import {
  type ReaderStyleSettings,
  type ReaderTheme,
  alphaColor,
  createUiTypography,
  readerRadii
} from '@/ui/theme/tokens';

export const packetFailure = { flex: 1, justifyContent: 'center' } as const;

export function createLinuxDoPostInteractionsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    bubbles: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 6, flexShrink: 0 },
    boostViewport: clipped,
    boostFooter: { ...row(8), marginTop: 6 },
    expandBoosts: centeredSquare(40),
    bubble: {
      ...row(6),
      minHeight: 32,
      paddingLeft: 4,
      paddingRight: 8,
      paddingVertical: 3,
      ...outlinedSurface(theme, 'surface', 'surface2'),
      maxWidth: '100%'
    },
    content: { ...ui.text(theme.ink, 12, 18), flexShrink: 1 },
    bubbleAvatar: centeredSquare(24),
    bubbleContent: { flexShrink: 1, justifyContent: 'center', minHeight: 24 },
    rocket: {
      ...centeredSquare(32),
      borderRadius: readerRadii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.line
    },
    picker: { padding: 10, gap: 8 },
    title: ui.weightedText('600', theme.ink, 16, 22),
    muted: ui.text(theme.muted, 12, 18),
    choices: { flexDirection: 'row', flexWrap: 'wrap' },
    choice: { ...centered, width: 44, minHeight: 44, borderRadius: readerRadii.control },
    selected: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.25 : 0.12) },
    choiceLabel: { ...ui.text(theme.ink, 11), textAlign: 'center' },
    row: row(8),
    heading: bodyColumn(4),
    sheet: sheetSurface(theme),
    sheetLayer: sheetLayer,
    sheetContent: { gap: 12, paddingHorizontal: 16, paddingTop: 9 },
    handle: sheetHandle(theme),
    composer: { flexShrink: 1, gap: 14, paddingTop: 4 },
    emojiPicker: { flexShrink: 1, gap: 8 },
    catalog: { maxHeight: 208 },
    catalogChoice: { width: '16.666666%', minHeight: 48, borderRadius: readerRadii.control, padding: 4 },
    error: ui.text(theme.danger, 14, 20),
    footer: { ...wrappedRow(8, 'space-between'), ...topDivider(theme), paddingTop: 12 }
  });
}

export function createNodeSeekStardustCardStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    card: {
      alignSelf: 'stretch',
      backgroundColor: alphaColor(theme.favorite, theme.dark ? 0.08 : 0.035),
      borderColor: alphaColor(theme.favorite, theme.dark ? 0.32 : 0.38),
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      gap: 10,
      marginVertical: 8,
      padding: 14
    },
    header: row(10, 'space-between'),
    title: { ...ui.weightedText('700', theme.ink, 16, 22), flex: 1 },
    amount: ui.numericText(theme.warning, 16, 22, '700'),
    text: ui.text(theme.ink, 14, 20),
    meta: ui.numericText(theme.muted, 12, 17),
    error: { color: theme.danger },
    actions: wrappedRow(8, 'flex-end')
  });
}

export function createNodeSeekStardustPaymentsSheetStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    list: { flexShrink: 1 },
    row: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingVertical: 12, ...topDivider(theme) },
    payer: bodyColumn(4),
    text: ui.text(theme.ink, 14, 20),
    meta: ui.text(theme.muted, 12, 17),
    total: { ...ui.text(theme.ink, 13, 19), paddingBottom: 10 },
    amount: { ...ui.numericText(theme.ink, 14, 20), flexShrink: 1, maxWidth: '50%', textAlign: 'right' },
    footer: { paddingVertical: 10, alignItems: 'center', gap: 8 }
  });
}

export function createReplyFloorMenuStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    rim: { borderTopColor: alphaColor('#FFFFFF', theme.dark ? 0.34 : 0.9) },
    form: { ...centeredRow, paddingStart: 12 },
    formDivider: topDivider(theme),
    input: { ...flexBody, alignSelf: 'stretch', padding: 0 },
    invalidInput: { color: theme.danger },
    list: { flexGrow: 0, flexShrink: 1 },
    item: { justifyContent: 'center', paddingHorizontal: 12 },
    selected: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.18 : 0.08) },
    label: ui.numericText(theme.ink, 14, 20),
    selectedLabel: { color: theme.accent, fontWeight: '600' }
  });
}

export const replyNotificationStyles = StyleSheet.create({
  control: { alignSelf: 'flex-start', ...row(8), minHeight: 48, paddingHorizontal: 16 },
  label: { fontSize: 13, flexShrink: 1 },
  optionHint: { fontSize: 11, paddingHorizontal: 16, paddingBottom: 4 },
  fileTray: { maxHeight: 56 },
  fileList: { paddingHorizontal: 16, paddingBottom: 8, gap: 8 },
  file: { ...centeredRow, borderWidth: StyleSheet.hairlineWidth, borderRadius: readerRadii.control, paddingLeft: 12 },
  fileName: { maxWidth: 156, fontSize: 13 }
});

export function createTopicImageGalleryStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const surfaceBox = {
    backgroundColor: theme.surface2,
    borderColor: theme.line,
    borderWidth: StyleSheet.hairlineWidth
  };
  return StyleSheet.create({
    gallery: { gap: 8, marginBottom: 10, marginTop: 6 },
    viewport: { ...surfaceBox, borderRadius: readerRadii.content, overflow: 'hidden' },
    slide: centered,
    controlsRow: centered,
    stepper: { ...surfaceBox, ...row(2), borderRadius: readerRadii.pill, paddingHorizontal: 2 },
    indicatorGroup: { ...row(8), paddingHorizontal: 6 },
    dots: row(4),
    dot: { backgroundColor: theme.lineStrong, borderRadius: readerRadii.pill, height: 5, width: 5 },
    dotActive: { backgroundColor: theme.primary, width: 14 },
    counter: ui.numericText(theme.muted, 12, undefined, '600')
  });
}
