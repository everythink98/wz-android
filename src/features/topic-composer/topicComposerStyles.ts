import { StyleSheet } from 'react-native';
import {
  actionTarget,
  bodyColumn,
  bottomDivider,
  centered,
  centeredSquare,
  fillSpace,
  flexBody,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import {
  type ReaderStyleSettings,
  type ReaderTheme,
  createUiTypography,
  fontFamilyValue,
  readerRadii,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createTopicComposerStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const font = fontFamilyValue(settings.fontFamily);
  const ui = createUiTypography(settings);
  const hairlineBottom = bottomDivider(theme);
  const borderedControl = {
    borderRadius: readerRadii.control,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.line
  };
  const thumbnail = { width: 56, height: 56, borderRadius: readerRadii.content, backgroundColor: theme.surface2 };
  return StyleSheet.create({
    root: screenSurface(theme),
    header: { ...row(8), ...hairlineBottom, zIndex: 1, minHeight: 56, paddingHorizontal: 8 },
    siteButton: { ...row(6), ...flexBody, ...actionTarget },
    yaohuoSite: { justifyContent: 'flex-start' },
    yaohuoIdentity: { ...flexBody, alignItems: 'flex-start' },
    yaohuoSiteName: { maxWidth: '100%' },
    yaohuoHeading: { flexShrink: 0 },
    siteIdentity: {
      flexDirection: 'column',
      alignItems: 'center',
      minWidth: 0,
      flexShrink: 1,
      paddingVertical: 4,
      gap: 0
    },
    siteName: { ...row(5), flexShrink: 0 },
    heading: { ...ui.weightedText('600', theme.ink, 16, 22), flexShrink: 1 },
    text: { ...ui.text(theme.ink, 14, 20), flexShrink: 1 },
    muted: { ...ui.text(theme.muted, 12, 18), flexShrink: 1 },
    error: ui.text(theme.danger, 13),
    meta: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4, gap: 4 },
    yaohuoMeta: { paddingTop: 0, paddingBottom: 0, gap: 6 },
    metaCollapsed: { maxHeight: 0 },
    metaViewport: { maxHeight: '42%', flexGrow: 0, flexShrink: 1 },
    metadataRow: row(4),
    metadataBar: { ...row(8), ...hairlineBottom, paddingHorizontal: 12, paddingVertical: 6 },
    yaohuoBar: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 6, borderBottomWidth: 0 },
    yaohuoControl: { minHeight: 48, paddingHorizontal: 8, gap: 4 },
    settingsControl: {
      ...row(6),
      ...borderedControl,
      ...flexBody,
      minHeight: 44,
      paddingHorizontal: 10,
      paddingVertical: 4,
      backgroundColor: theme.surface2
    },
    settingsControlCompact: { flex: 0, flexShrink: 1 },
    settingsLabel: { flexShrink: 1, fontWeight: '500', fontSize: ui.size(13) },
    attachmentLabelRow: { ...row(6), flexShrink: 1 },
    attachmentCount: ui.weightedText('600', theme.primary, 12),
    row: wrappedRow(8),
    spread: wrappedRow(8, 'space-between'),
    title: {
      color: theme.ink,
      fontFamily: font,
      ...textSizeStyle(Math.round(22 * settings.fontScale)),
      fontWeight: '600',
      paddingVertical: 6,
      paddingHorizontal: 0,
      minHeight: 48,
      maxHeight: 104,
      textAlignVertical: 'top'
    },
    yaohuoTitleRow: { ...row(8), ...hairlineBottom },
    titleCount: ui.text(theme.muted, 12, 18),
    yaohuoTitle: {
      ...flexBody,
      fontSize: Math.round(20 * settings.fontScale),
      lineHeight: Math.round(28 * settings.fontScale),
      paddingVertical: 12
    },
    input: { minHeight: 48 },
    label: ui.weightedText('500', theme.ink, 13),
    field: { gap: 6 },
    editor: { flex: 1, minHeight: 120 },
    metadataSummary: {
      ...row(4, 'flex-start'),
      flex: 1,
      minWidth: 80,
      minHeight: 44,
      paddingHorizontal: 8,
      borderRadius: readerRadii.control
    },
    banner: { ...hairlineBottom, paddingHorizontal: 16, paddingVertical: 8, gap: 6 },
    center: { flex: 1, padding: 24, ...centered, gap: 16 },
    metadataControl: {
      ...row(4),
      ...borderedControl,
      minHeight: 38,
      paddingHorizontal: 10,
      maxWidth: 240,
      backgroundColor: theme.surface2
    },
    tools: row(4),
    saveLine: { ...wrappedRow(6), minHeight: 24 },
    thumbnail,
    fileIcon: { ...thumbnail, ...centered },
    attachmentIdentity: row(12),
    attachmentInfo: bodyColumn(4),
    attachmentActions: row(0),
    attachmentAction: { width: 48, minHeight: 48, ...centered },
    mediaPickers: { ...wrappedRow(8), paddingBottom: 8 },
    mediaPicker: { ...actionTarget, flexGrow: 1, flexBasis: 120 },
    attachmentDescription: { paddingLeft: 68, gap: 4 },
    emptyMedia: { paddingVertical: 20, alignItems: 'center', gap: 6 },
    option: { ...actionTarget, padding: 12, borderRadius: readerRadii.control, marginVertical: 2, gap: 4 },
    optionRow: row(12, 'flex-start'),
    optionText: { flex: 1, gap: 4 },
    selected: { backgroundColor: theme.primarySoft },
    selectedText: { color: theme.primary, fontWeight: '600' },
    sectionLabel: { marginTop: 8, marginBottom: 6 },
    choiceIndicator: { width: 24, ...centered },
    switchRow: { ...row(12), minHeight: 56 },
    section: { ...hairlineBottom, gap: 8, paddingVertical: 12 },
    sheetBody: { gap: 4 },
    chip: {
      ...row(6, 'center'),
      ...borderedControl,
      minWidth: 96,
      flexGrow: 1,
      flexBasis: '30%',
      minHeight: 48,
      paddingHorizontal: 6,
      paddingVertical: 8
    },
    selectedChip: { borderColor: theme.primary, backgroundColor: theme.primarySoft },
    disabled: { opacity: 0.5 },
    flex: fillSpace
  });
}

export function createTopicSelectionPanelStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    root: { flexShrink: 1, gap: 8 },
    search: { ...row(0), backgroundColor: theme.surface2, borderRadius: readerRadii.control },
    searchBusy: centeredSquare(48),
    input: {
      flex: 1,
      color: theme.ink,
      minHeight: 48,
      ...textSizeStyle(14 * settings.uiFontScale),
      fontFamily: ui.fontFamily,
      textAlignVertical: 'center'
    },
    text: ui.text(theme.ink, 14, 20),
    muted: ui.text(theme.muted, 12, 18),
    error: { color: theme.danger, ...textSizeStyle(13 * settings.uiFontScale), fontFamily: ui.fontFamily },
    list: fillSpace,
    row: {
      ...row(0),
      ...actionTarget,
      paddingVertical: 8,
      paddingHorizontal: 16,
      marginBottom: 4,
      borderRadius: readerRadii.control
    },
    optionCopy: fillSpace,
    selected: { backgroundColor: theme.primarySoft },
    selectedText: { color: theme.primary, fontWeight: '600' },
    disabledText: { color: theme.muted },
    chips: { flexGrow: 0, flexShrink: 0 },
    chipRow: row(6),
    chip: {
      ...actionTarget,
      ...row(12),
      paddingHorizontal: 14,
      backgroundColor: theme.primarySoft,
      borderRadius: readerRadii.control
    },
    empty: { paddingVertical: 24, textAlign: 'center' },
    footer: { ...topDivider(theme), paddingTop: 12 }
  });
}
