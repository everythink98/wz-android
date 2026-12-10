import { StyleSheet } from 'react-native';
import {
  readerRadii,
  type ReaderStyleSettings,
  fontFamilyValue,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createTopicComposerStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const font = fontFamilyValue(settings.fontFamily);
  const uiFontFamily = fontFamilyValue(settings.uiFontFamily);
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: theme.surface },
    header: {
      zIndex: 1,
      minHeight: 56,
      paddingHorizontal: 8,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.line
    },
    siteButton: {
      flex: 1,
      minWidth: 0,
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6
    },
    siteIdentity: {
      flexDirection: 'column',
      alignItems: 'center',
      minWidth: 0,
      flexShrink: 1,
      paddingVertical: 4,
      gap: 0
    },
    siteName: { flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 },
    heading: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      fontSize: Math.round(16 * settings.uiFontScale),
      lineHeight: Math.round(22 * settings.uiFontScale),
      includeFontPadding: false,
      fontWeight: '600',
      flexShrink: 1
    },
    text: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      fontSize: Math.round(14 * settings.uiFontScale),
      lineHeight: Math.round(20 * settings.uiFontScale),
      includeFontPadding: false,
      flexShrink: 1
    },
    muted: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontSize: Math.round(12 * settings.uiFontScale),
      lineHeight: Math.round(18 * settings.uiFontScale),
      includeFontPadding: false,
      flexShrink: 1
    },
    error: { color: theme.danger, fontFamily: uiFontFamily, ...textSizeStyle(Math.round(13 * settings.uiFontScale)) },
    meta: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4, gap: 4 },
    yaohuoMeta: { paddingTop: 12, paddingBottom: 8, gap: 8 },
    metaViewport: { maxHeight: '42%', flexGrow: 0, flexShrink: 1 },
    metadataRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    metadataBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 12,
      paddingVertical: 6,
      gap: 8,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.line
    },
    settingsControl: {
      flex: 1,
      minWidth: 0,
      minHeight: 44,
      paddingHorizontal: 10,
      paddingVertical: 4,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      borderRadius: readerRadii.control,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderWidth: StyleSheet.hairlineWidth
    },
    settingsControlCompact: {
      flex: 0,
      flexShrink: 1
    },
    settingsLabel: { flexShrink: 1, fontWeight: '500', fontSize: Math.round(13 * settings.uiFontScale) },
    attachmentLabelRow: { flexDirection: 'row', flexShrink: 1, alignItems: 'center', gap: 6 },
    attachmentCount: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      ...textSizeStyle(Math.round(12 * settings.uiFontScale)),
      fontWeight: '600'
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    spread: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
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
    yaohuoTitle: {
      fontSize: Math.round(20 * settings.fontScale),
      lineHeight: Math.round(28 * settings.fontScale),
      paddingVertical: 10,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.line
    },
    input: {
      minHeight: 48
    },
    label: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(Math.round(13 * settings.uiFontScale)),
      fontWeight: '500'
    },
    field: { gap: 6, marginBottom: 12 },
    editor: { flex: 1, minHeight: 120 },
    metadataSummary: {
      flex: 1,
      minWidth: 80,
      minHeight: 44,
      paddingHorizontal: 8,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-start',
      borderRadius: readerRadii.control,
      gap: 4
    },
    banner: {
      paddingHorizontal: 16,
      paddingVertical: 8,
      gap: 6,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.line
    },
    center: { flex: 1, padding: 24, justifyContent: 'center', alignItems: 'center', gap: 16 },
    metadataControl: {
      minHeight: 38,
      paddingHorizontal: 10,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      maxWidth: 240,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth
    },
    tools: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    saveLine: { minHeight: 24, flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
    thumbnail: { width: 56, height: 56, borderRadius: readerRadii.content, backgroundColor: theme.surface2 },
    fileIcon: {
      width: 56,
      height: 56,
      borderRadius: readerRadii.content,
      backgroundColor: theme.surface2,
      alignItems: 'center',
      justifyContent: 'center'
    },
    attachmentIdentity: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    attachmentInfo: { flex: 1, minWidth: 0, gap: 4 },
    attachmentActions: { flexDirection: 'row', alignItems: 'center', gap: 0 },
    attachmentAction: { width: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
    mediaPickers: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingBottom: 8 },
    mediaPicker: {
      minHeight: 48,
      flexGrow: 1,
      flexBasis: 120,
      justifyContent: 'center'
    },
    attachmentDescription: { paddingLeft: 68, gap: 4 },
    emptyMedia: { paddingVertical: 20, alignItems: 'center', gap: 6 },
    option: {
      minHeight: 48,
      paddingVertical: 12,
      paddingHorizontal: 12,
      borderRadius: readerRadii.control,
      marginVertical: 2,
      justifyContent: 'center',
      gap: 4
    },
    optionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 12 },
    optionText: { flex: 1, gap: 4 },
    selected: { backgroundColor: theme.primarySoft },
    selectedText: { color: theme.primary, fontWeight: '600' },
    sectionLabel: { marginTop: 8, marginBottom: 6 },
    choiceIndicator: { width: 24, alignItems: 'center', justifyContent: 'center' },
    switchRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12 },
    section: {
      gap: 8,
      paddingVertical: 12,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    sheetBody: { gap: 4 },
    chip: {
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.line
    },
    selectedChip: { borderColor: theme.primary, backgroundColor: theme.primarySoft },
    disabled: { opacity: 0.5 },
    flex: { flex: 1 }
  });
}
