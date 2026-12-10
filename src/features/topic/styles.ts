import { StyleSheet, StatusBar as NativeStatusBar } from 'react-native';
import {
  createUiFontSizer,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  alphaColor,
  fontFamilyValue,
  LINK_COLOR,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createTopicTableStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    htmlTableScroll: {
      width: '100%'
    },
    htmlTableScrollContent: {
      alignItems: 'flex-start'
    },
    htmlTableFrame: {
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.content,
      borderWidth: 1,
      overflow: 'hidden'
    }
  });
}

export function createTopicStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontScale = settings.fontScale;
  const readingFontFamily = fontFamilyValue(settings.fontFamily);
  const uiFontFamily = fontFamilyValue(settings.uiFontFamily);
  const uiFontSize = createUiFontSizer(settings);
  const linkColor = theme.dark ? theme.primary : LINK_COLOR;
  const neutralBase = theme.dark ? '#ffffff' : '#000000';
  const replyNeutralSurface = alphaColor(neutralBase, theme.dark ? 0.06 : 0.035);
  const replyNeutralBorder = alphaColor(neutralBase, theme.dark ? 0.12 : 0.09);
  return StyleSheet.create({
    actions: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8
    },
    articleTitle: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(21 * fontScale), Math.round(30 * fontScale)),
      fontWeight: '600'
    },
    titleOnlyHeaderStack: {
      paddingBottom: 12
    },
    titleOnlyNoticeText: {
      color: theme.muted,
      fontWeight: '400',
      lineHeight: uiFontSize(18)
    },
    buttonDisabled: {
      opacity: 0.45
    },
    content: {
      flex: 1
    },
    errorBox: {
      gap: 8,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      padding: 12
    },
    errorText: {
      color: theme.danger,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(13), uiFontSize(19))
    },
    flex: {
      flex: 1
    },
    input: {
      minHeight: 42,
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(14)),
      paddingHorizontal: 12,
      paddingVertical: 9
    },
    meta: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(17))
    },
    panelTitle: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(15)),
      fontWeight: '600' as const
    },
    sectionHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 10
    },
    sectionTitle: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(17)),
      fontWeight: '600'
    },
    topicAccessBadge: {
      alignSelf: 'flex-start',
      overflow: 'hidden',
      color: theme.danger,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(11),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: uiFontSize(16),
      backgroundColor: alphaColor(theme.danger, theme.dark ? 0.16 : 0.08),
      borderColor: alphaColor(theme.danger, 0.34),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 8,
      paddingVertical: 3,
      textAlignVertical: 'center'
    },
    topicAuthorMeta: {
      flex: 1,
      minWidth: 0,
      gap: 2
    },
    topicAuthorRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10
    },
    readingEntryStatus: { alignSelf: 'center', width: '100%' },
    placeholderParagraph: { gap: Math.round(10 * fontScale), paddingBottom: 10 },
    placeholderLine: { height: Math.round(12 * fontScale) },
    placeholderMeta: { height: uiFontSize(8) },
    placeholderReplyAvatar: { width: 32, height: 32, borderRadius: 16 },
    placeholderAuthor: { gap: 5 },
    topicTagPill: {
      alignItems: 'center',
      backgroundColor: 'transparent',
      borderColor: 'transparent',
      borderRadius: readerRadii.badge,
      borderWidth: 0,
      justifyContent: 'center',
      minHeight: 20,
      paddingHorizontal: 7,
      paddingVertical: 3
    },
    topicTagRow: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      paddingTop: 2
    },
    topicTagText: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(11),
      fontWeight: '500',
      includeFontPadding: false,
      lineHeight: uiFontSize(14),
      textAlignVertical: 'center'
    },
    topicContent: {
      backgroundColor: theme.surface
    },
    topicScreenRoot: {
      flex: 1,
      backgroundColor: theme.surface
    },
    replyActionPosition: {
      position: 'absolute',
      left: 16,
      right: 16,
      bottom: 16,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between'
    },
    replyAction: {
      minHeight: 56,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingHorizontal: 20,
      paddingVertical: 14,
      borderRadius: readerRadii.pill,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: alphaColor(theme.primary, theme.dark ? 0.3 : 0.18),
      elevation: 3,
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.16,
      shadowRadius: 4
    },
    replyJumpAction: {
      minWidth: 84,
      minHeight: 48,
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderColor: alphaColor(theme.ink, theme.dark ? 0.2 : 0.12),
      borderTopColor: alphaColor('#FFFFFF', theme.dark ? 0.34 : 0.9)
    },
    replyJumpActionText: { color: theme.ink, fontVariant: ['tabular-nums'] },
    replyWriteAction: { marginLeft: 'auto' },
    replyActionText: {
      flexShrink: 1,
      color: theme.dark ? theme.primary : theme.primaryStrong,
      fontFamily: uiFontFamily,
      fontWeight: '500',
      ...textSizeStyle(uiFontSize(14), uiFontSize(20))
    },
    topicContentInner: {
      gap: 0,
      padding: 16,
      paddingTop: 18,
      paddingBottom: 96
    },
    topicListItemFrame: {
      width: '100%',
      alignItems: 'center'
    },
    topicHeaderStack: {
      width: '100%',
      alignItems: 'center',
      paddingBottom: 20
    },
    countText: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12)),
      fontWeight: '500'
    },
    replySearchBackground: {
      position: 'absolute',
      top: 2,
      bottom: 2,
      left: 0,
      right: 0,
      backgroundColor: theme.background,
      borderColor: theme.line,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth
    },
    replySearchShell: {
      minHeight: 48,
      alignItems: 'center',
      flexDirection: 'row',
      backgroundColor: 'transparent',
      borderRadius: readerRadii.control,
      paddingHorizontal: 0
    },
    replySearchIcon: {
      transform: [{ translateX: -6 }]
    },
    replySearchInput: {
      flex: 1,
      minWidth: 0,
      minHeight: Math.max(46, uiFontSize(24) + 16),
      marginLeft: -16,
      color: theme.ink,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(16),
      lineHeight: uiFontSize(24),
      includeFontPadding: false,
      textAlignVertical: 'center',
      paddingHorizontal: 0,
      paddingVertical: 0
    },
    detailActionButton: {
      minHeight: 48,
      minWidth: 72,
      alignItems: 'center',
      justifyContent: 'center',
      flexDirection: 'row',
      gap: 5,
      backgroundColor: 'transparent',
      borderRadius: readerRadii.control,
      paddingHorizontal: 4,
      paddingVertical: 4
    },
    topicPrimaryActionButton: {
      gap: 6
    },
    replyDetailActionButton: {
      justifyContent: 'flex-start',
      minHeight: 48,
      paddingBottom: 0,
      paddingHorizontal: 0,
      paddingTop: 0
    },
    replyCompactActionButton: {
      flexBasis: 0,
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 48,
      minWidth: 44,
      justifyContent: 'flex-start',
      gap: 2,
      paddingHorizontal: 0
    },
    detailActionIconSlot: {
      alignItems: 'center',
      height: 22,
      justifyContent: 'center',
      width: 22
    },
    replyCompactActionIconSlot: {
      height: 20,
      width: 18
    },
    detailActionTextBlock: {
      alignItems: 'center',
      flexShrink: 1,
      flexDirection: 'row',
      gap: 3,
      minWidth: 0
    },
    detailActionCompactTextBlock: {
      flexShrink: 1,
      gap: 1
    },
    detailActionLabel: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      flexShrink: 1,
      fontSize: uiFontSize(12),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: uiFontSize(16)
    },
    detailActionCount: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      flexShrink: 1,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      fontVariant: ['tabular-nums'],
      lineHeight: uiFontSize(16)
    },
    topicPrimaryActionLabel: {
      color: theme.ink,
      fontSize: uiFontSize(12),
      lineHeight: uiFontSize(16)
    },
    topicPrimaryActionCount: {
      color: theme.muted,
      fontSize: uiFontSize(12),
      fontWeight: '500',
      lineHeight: uiFontSize(16),
      fontVariant: ['tabular-nums']
    },
    detailActionCompactLabel: {
      fontSize: uiFontSize(11),
      lineHeight: uiFontSize(15)
    },
    detailActionCompactCount: {
      fontSize: uiFontSize(11),
      lineHeight: uiFontSize(15)
    },
    detailActionLabelActive: {
      color: theme.primary,
      fontWeight: '700'
    },
    noticeText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12)),
      fontWeight: '600'
    },
    topicOverflowMenu: {
      position: 'absolute',
      top: (NativeStatusBar.currentHeight ?? 0) + 64,
      right: 12,
      minWidth: 154,
      overflow: 'hidden',
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      elevation: 4
    },
    article: {
      width: '100%',
      gap: 16,
      backgroundColor: 'transparent',
      borderColor: 'transparent',
      borderRadius: 0,
      borderWidth: 0,
      padding: 0
    },
    topicMetaStack: {
      gap: 10,
      paddingTop: 2
    },
    topicPrimaryActions: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      justifyContent: 'flex-start',
      minHeight: 48,
      paddingTop: 2
    },
    topicPostActionArea: {
      gap: 8,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      marginTop: 2,
      paddingTop: 12,
      paddingBottom: 4
    },
    pollStack: {
      gap: 14,
      paddingTop: 6
    },
    pollBlock: {
      gap: 10,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingTop: 14,
      paddingBottom: 2
    },
    pollBlockFirstInArticle: {
      borderTopWidth: 0,
      paddingTop: 0
    },
    pollHeader: {
      alignItems: 'flex-start',
      gap: 8
    },
    editHistory: {
      alignItems: 'baseline',
      flexDirection: 'row',
      flexWrap: 'wrap',
      columnGap: 12,
      rowGap: 4,
      marginVertical: 6,
      paddingVertical: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.line
    },
    editHistoryEntries: { flexShrink: 1, gap: 3 },
    editHistoryAuthor: { color: theme.ink, fontWeight: '500' },
    editHistoryEntry: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontVariant: ['tabular-nums'],
      ...textSizeStyle(uiFontSize(13), uiFontSize(20))
    },
    pollTitle: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(14 * fontScale), Math.round(20 * fontScale)),
      fontWeight: '700',
      width: '100%'
    },
    pollMetaWrap: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      justifyContent: 'flex-start',
      minWidth: 160
    },
    pollMetaSummary: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(18)),
      fontVariant: ['tabular-nums']
    },
    pollParticipationPill: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 5,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.15 : 0.075),
      borderColor: alphaColor(theme.primary, theme.dark ? 0.28 : 0.18),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      minHeight: 26,
      paddingHorizontal: 9,
      paddingVertical: 3
    },
    pollParticipationText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(16)
    },
    pollMetaPill: {
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.06),
      borderColor: alphaColor(theme.primary, theme.dark ? 0.18 : 0.12),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(16)),
      fontWeight: '600',
      paddingHorizontal: 7,
      paddingVertical: 3
    },
    pollStatePill: {
      backgroundColor: alphaColor(theme.ink, theme.dark ? 0.1 : 0.04),
      borderColor: alphaColor(theme.ink, theme.dark ? 0.16 : 0.08),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(16)),
      fontWeight: '600',
      paddingHorizontal: 7,
      paddingVertical: 3
    },
    pollOptionList: {
      overflow: 'hidden',
      backgroundColor: theme.surface,
      borderColor: alphaColor(theme.ink, theme.dark ? 0.12 : 0.09),
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth
    },
    pollOptionRow: {
      minHeight: 48,
      backgroundColor: 'transparent',
      overflow: 'hidden',
      position: 'relative'
    },
    pollOptionDivider: {
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth
    },
    pollOptionRowSelected: {
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.14 : 0.06)
    },
    pollOptionProgress: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.08)
    },
    pollResultHeader: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' },
    pollResultHeading: { width: 'auto', flexShrink: 1 },
    pollResultContent: { alignItems: 'center' },
    pollResultValues: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      columnGap: 12
    },
    pollResultLabel: { flexShrink: 1 },
    pollResultProgress: { position: 'absolute', bottom: 0, left: 0, height: 3, backgroundColor: theme.primary },
    pollOptionContent: {
      alignItems: 'flex-start',
      flexDirection: 'row',
      gap: 8,
      minHeight: 48,
      paddingHorizontal: 10,
      paddingVertical: 8,
      position: 'relative',
      width: '100%',
      zIndex: 1
    },
    pollOptionIcon: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 24,
      height: 24,
      marginTop: 1
    },
    pollOptionTextBlock: {
      flex: 1,
      minWidth: 0,
      gap: 2
    },
    pollOptionText: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(14 * fontScale), Math.round(20 * fontScale))
    },
    pollOptionCount: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(17)),
      fontWeight: '600',
      textAlign: 'left',
      fontVariant: ['tabular-nums']
    },
    pollFooter: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      justifyContent: 'space-between',
      paddingTop: 2
    },
    pollSubmitRow: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      justifyContent: 'flex-end',
      marginLeft: 'auto',
      paddingTop: 0
    },
    topicStatRail: {
      alignSelf: 'flex-start',
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      minHeight: 34
    },
    nodeSeekStatPill: {
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 34,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 10,
      paddingVertical: 0
    },
    nodeSeekStatCompact: {
      minHeight: 30,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      paddingHorizontal: 9
    },
    nodeSeekStatText: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '500',
      includeFontPadding: false,
      lineHeight: uiFontSize(17),
      textAlignVertical: 'center'
    },
    nodeSeekStatLabel: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '500',
      includeFontPadding: false,
      lineHeight: uiFontSize(17),
      textAlignVertical: 'center'
    },
    nodeSeekStatValue: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(17),
      fontVariant: ['tabular-nums'],
      textAlignVertical: 'center'
    },
    linuxDoReactionPill: {
      minHeight: 30,
      alignItems: 'center',
      flexDirection: 'row',
      gap: 5,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.055),
      borderColor: alphaColor(theme.primary, theme.dark ? 0.24 : 0.12),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 8,
      paddingVertical: 0
    },
    linuxDoReactionPillCompact: {
      minHeight: 28,
      paddingHorizontal: 7
    },
    linuxDoReactionImage: {
      width: 18,
      height: 18
    },
    linuxDoReactionLabel: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(11),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: uiFontSize(16),
      maxWidth: 92,
      textAlignVertical: 'center'
    },
    linuxDoReactionCount: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(17),
      fontVariant: ['tabular-nums'],
      textAlignVertical: 'center'
    },
    topicStatusRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      paddingTop: 2
    },
    topicStatusBadge: {
      alignItems: 'center',
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.07),
      borderColor: alphaColor(theme.primary, theme.dark ? 0.34 : 0.2),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center',
      minHeight: 24,
      paddingHorizontal: 8,
      paddingVertical: 0
    },
    topicStatusBadgeText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: uiFontSize(16),
      textAlignVertical: 'center'
    },
    articleBody: {
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      marginTop: 2,
      paddingTop: 16
    },
    topicAcceptedAnswer: {
      width: '100%',
      overflow: 'hidden',
      backgroundColor: theme.surface,
      borderColor: alphaColor(theme.primary, theme.dark ? 0.34 : 0.2),
      borderLeftWidth: 3,
      borderRadius: readerRadii.content,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderRightWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    topicAcceptedAnswerHeader: {
      minHeight: 48,
      alignItems: 'center',
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.14 : 0.065),
      borderBottomColor: alphaColor(theme.primary, theme.dark ? 0.24 : 0.14),
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: 13,
      paddingVertical: 9
    },
    topicAcceptedAnswerHeaderLead: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 7
    },
    topicAcceptedAnswerTitle: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(14 * fontScale), Math.round(19 * fontScale)),
      fontWeight: '700'
    },
    topicAcceptedAnswerToggle: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 4
    },
    topicAcceptedAnswerToggleText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: uiFontSize(16)
    },
    topicAcceptedAnswerBody: {
      gap: 9,
      paddingHorizontal: 13,
      paddingBottom: 10,
      paddingTop: 11
    },
    topicAcceptedAnswerAuthorRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10
    },
    topicAcceptedAnswerAuthorMeta: {
      flex: 1,
      minWidth: 0,
      gap: 1
    },
    topicAcceptedAnswerAuthor: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(13), uiFontSize(18)),
      fontWeight: '600'
    },
    topicAcceptedAnswerTime: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(11), uiFontSize(15))
    },
    topicAcceptedAnswerPreview: {
      maxHeight: 164,
      overflow: 'hidden'
    },
    topicAcceptedAnswerReadMore: {
      minHeight: 48,
      alignItems: 'center',
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: 1,
      paddingTop: 8
    },
    topicAcceptedAnswerReadMoreText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(13), uiFontSize(18)),
      fontWeight: '600'
    },
    replyComposerBottomSheetBackground: {
      backgroundColor: theme.surface,
      borderTopLeftRadius: readerRadii.sheet,
      borderTopRightRadius: readerRadii.sheet
    },
    replyComposerBottomSheetContainer: {
      zIndex: 30,
      elevation: 30
    },
    replyComposerBottomSheetContent: {
      alignItems: 'stretch',
      paddingHorizontal: 0,
      paddingTop: 0
    },
    replyHeader: {
      width: '100%',
      gap: 10,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingTop: 12
    },
    replySelectionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8
    },
    replyFilterRailSlot: {
      flex: 1,
      minWidth: 0
    },
    replyOrderButton: {
      minWidth: 62,
      minHeight: 36,
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 0,
      justifyContent: 'center',
      gap: 2,
      borderRadius: readerRadii.control,
      paddingHorizontal: 6,
      paddingVertical: 3
    },
    replyOrderButtonText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(16)
    },
    replyListItem: {
      alignSelf: 'center'
    },
    replyLocationHighlight: {
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.09),
      borderRadius: readerRadii.content
    },
    topicFooter: {
      alignSelf: 'center',
      paddingTop: 14
    },
    replyEndMarker: {
      alignSelf: 'center',
      color: theme.muted,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      includeFontPadding: false,
      lineHeight: uiFontSize(16),
      paddingBottom: 18,
      paddingHorizontal: 12,
      paddingTop: 26,
      textAlign: 'center'
    },
    replyCard: {
      gap: 8,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth,
      backgroundColor: 'transparent',
      paddingBottom: 8,
      paddingHorizontal: 0,
      paddingTop: 16
    },
    replyCardStart: {
      borderBottomWidth: 0,
      paddingBottom: 0
    },
    replyCardMiddle: {
      borderBottomWidth: 0,
      paddingBottom: 0,
      paddingTop: 0
    },
    replyCardEnd: {
      paddingTop: 0
    },
    replyCardTerminal: {
      borderBottomWidth: 0
    },
    replyAcceptedNotice: {
      minHeight: 28,
      alignItems: 'center',
      alignSelf: 'stretch',
      borderLeftColor: theme.primary,
      borderLeftWidth: 2,
      flexDirection: 'row',
      gap: 6,
      paddingLeft: 9,
      paddingVertical: 4
    },
    replyAcceptedNoticeText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(16)
    },
    replyAcceptedSolution: {
      alignItems: 'center',
      alignSelf: 'stretch',
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: 5,
      marginTop: 4,
      paddingTop: 8
    },
    replyAcceptedSolutionText: {
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(12),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(16)
    },
    replySystemEvent: {
      paddingVertical: 12
    },
    replySystemEventText: {
      color: theme.ink,
      flexShrink: 1,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(13 * fontScale), Math.round(18 * fontScale))
    },
    replyHead: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10,
      minHeight: 48
    },
    replyAuthorLink: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: 10,
      minWidth: 0
    },
    replyFloorBadge: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 0
    },
    replyFloorText: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(16)),
      fontWeight: '600',
      letterSpacing: 0,
      fontVariant: ['tabular-nums']
    },
    replyAuthorBlock: {
      flex: 1,
      minWidth: 0,
      gap: 2
    },
    replyAuthorNameRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 6,
      minWidth: 0
    },
    replyAuthor: {
      color: theme.ink,
      flexShrink: 1,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(14), uiFontSize(19)),
      fontWeight: '600'
    },
    replyOpBadge: {
      overflow: 'hidden',
      borderColor: alphaColor(theme.primary, theme.dark ? 0.32 : 0.22),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      color: theme.primary,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(10),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(14),
      paddingHorizontal: 6,
      textAlignVertical: 'center'
    },
    replyContextBadge: {
      overflow: 'hidden',
      borderColor: alphaColor(theme.danger, theme.dark ? 0.36 : 0.26),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      color: theme.danger,
      fontFamily: uiFontFamily,
      fontSize: uiFontSize(10),
      fontWeight: '700',
      includeFontPadding: false,
      lineHeight: uiFontSize(14),
      paddingHorizontal: 6
    },
    replyTime: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(11), uiFontSize(15))
    },
    replyContentArea: {
      gap: 8,
      paddingLeft: 42,
      paddingRight: 0
    },
    replyTargetPill: {
      alignSelf: 'flex-start',
      alignItems: 'center',
      backgroundColor: alphaColor(linkColor, theme.dark ? 0.14 : 0.06),
      borderColor: alphaColor(linkColor, theme.dark ? 0.3 : 0.16),
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 5
    },
    replyTargetText: {
      color: linkColor,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(16)),
      fontWeight: '600'
    },
    replyBody: {
      paddingTop: 0
    },
    replySignature: {
      borderTopColor: theme.lineStrong,
      borderTopWidth: StyleSheet.hairlineWidth,
      marginTop: 4,
      paddingBottom: 0,
      paddingTop: 8
    },
    replyStatRail: {
      alignSelf: 'flex-start',
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      marginTop: 4
    },
    replyThanksText: {
      alignSelf: 'flex-start',
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(16)),
      marginTop: 4
    },
    replyActionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 4,
      justifyContent: 'flex-start',
      marginTop: -4,
      minHeight: 48,
      paddingTop: 0
    },
    quoteStack: {
      gap: 12
    },
    detailsPanel: {
      overflow: 'hidden',
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      marginVertical: 5
    },
    detailsPanelHeader: {
      minHeight: 48,
      backgroundColor: theme.surface2,
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 8
    },
    detailsPanelIcon: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 22,
      height: 22
    },
    detailsPanelSummary: {
      flex: 1,
      minWidth: 0
    },
    detailsPanelSummaryText: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(16 * fontScale), Math.round(23 * fontScale)),
      fontWeight: '600'
    },
    detailsPanelBody: {
      paddingHorizontal: 12,
      paddingTop: 0
    },
    quoteBox: {
      gap: 8,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 12,
      paddingVertical: 10
    },
    replyQuoteBox: {
      backgroundColor: replyNeutralSurface,
      borderColor: replyNeutralBorder
    },
    quoteRowTop: {
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      borderBottomWidth: 0,
      paddingBottom: 8
    },
    quoteRowContinuation: {
      borderBottomWidth: 0,
      borderRadius: 0,
      borderTopWidth: 0,
      paddingBottom: 0,
      paddingTop: 0
    },
    quoteRowBottom: {
      borderTopLeftRadius: 0,
      borderTopRightRadius: 0,
      borderTopWidth: 0,
      paddingTop: 0
    },
    quoteHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8,
      justifyContent: 'space-between'
    },
    quotePanelHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8,
      minHeight: 48,
      justifyContent: 'space-between'
    },
    quoteAuthorSummary: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: 8,
      minHeight: 48,
      minWidth: 0
    },
    quotePanelState: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 0,
      gap: 6,
      justifyContent: 'flex-end',
      minHeight: 48,
      minWidth: 56
    },
    quotePanelStateText: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(13 * fontScale), Math.round(18 * fontScale)),
      fontWeight: '500'
    },
    quotePanelStateIcon: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 20,
      height: 20
    },
    quoteAuthorTextBlock: {
      flex: 1,
      gap: 1,
      minWidth: 0
    },
    quoteAuthorText: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(13 * fontScale), Math.round(18 * fontScale)),
      fontWeight: '600'
    },
    quoteTopicLink: {
      justifyContent: 'center',
      minHeight: 48
    },
    quoteTopicLinkText: {
      color: theme.dark ? theme.primary : theme.primaryStrong,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(14 * fontScale), Math.round(21 * fontScale)),
      fontWeight: '600'
    },
    quoteMeta: {
      color: alphaColor(theme.ink, 0.7)
    },
    quotePreviewText: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      ...textSizeStyle(Math.round(14 * fontScale), Math.round(22 * fontScale))
    },
    quoteBody: {
      paddingTop: 4
    },
    quotePanelBody: {
      borderTopColor: alphaColor(theme.primary, theme.dark ? 0.24 : 0.14),
      borderTopWidth: StyleSheet.hairlineWidth,
      marginTop: 2,
      paddingTop: 8
    },
    replyQuotePanelBody: {
      marginTop: 0,
      paddingBottom: 2,
      paddingTop: 10
    },
    replyMeta: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(18))
    },
    topicAccessNotice: {
      gap: 8,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 12,
      paddingVertical: 12
    },
    topicAccessNoticeBadge: {
      marginBottom: 4
    },
    topicAccessNoticeTitle: {
      color: theme.danger,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(16), uiFontSize(22)),
      fontWeight: '700' as const
    },
    topicAccessNoticeDetail: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(13), uiFontSize(20))
    },
    replyNewBadge: {
      alignSelf: 'flex-start' as const,
      overflow: 'hidden' as const,
      color: theme.primary,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(11), uiFontSize(16)),
      fontWeight: '600' as const,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 8,
      paddingVertical: 3
    }
  });
}

export type TopicStyles = ReturnType<typeof createTopicStyles>;
