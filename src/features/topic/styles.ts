import { topicAccessBadgeStyle } from '@/ui/topic/topicCardStyles';
import { StatusBar as NativeStatusBar, StyleSheet } from 'react-native';
import { composerSheetContent, sheetLayer, sheetSurface } from '@/ui/sheets/styles';
import {
  actionTarget,
  avatarFrame,
  bodyColumn,
  bottomDivider,
  centered,
  centeredRow,
  centeredSquare,
  centeredTarget,
  fillSpace,
  flexBody,
  floatingMenu,
  outlinedSurface,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import { inlineErrorStyles } from '@/ui/theme/noticeStyles';
import {
  alphaColor,
  createReaderTypography,
  createUiTypography,
  readerLinkColor,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  replyNeutralColors,
  tabularNumbers
} from '@/ui/theme/tokens';

export function createTopicTableStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    htmlTableScroll: { width: '100%' },
    htmlTableScrollContent: { alignItems: 'flex-start' },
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
  const reading = createReaderTypography(settings);
  const ui = createUiTypography(settings);
  const accent = theme.accent;
  const linkColor = readerLinkColor(theme);
  const hairlineTop = topDivider(theme);
  const hairlineBottom = bottomDivider(theme);
  const flexGap2 = bodyColumn(2);
  const flexGap1 = bodyColumn(1);
  const authorRow = row(10);
  const iconSlot22 = centeredSquare(22);
  const replyActionLayout = { justifyContent: 'flex-start', minHeight: 48, paddingHorizontal: 0 } as const;
  const primaryActionText = { fontSize: ui.size(12), lineHeight: ui.size(16) };
  const compactActionText = { fontSize: ui.size(11), lineHeight: ui.size(15) };
  const statLabel = { ...ui.weightedText('500', theme.muted, 12, 17), textAlignVertical: 'center' as const };
  const statValue = { ...ui.numericText(theme.ink, 12, 17, '700'), textAlignVertical: 'center' as const };
  const replyMetaBadge = (color: string, darkAlpha: number, lightAlpha: number) => ({
    overflow: 'hidden' as const,
    borderColor: alphaColor(color, theme.dark ? darkAlpha : lightAlpha),
    borderRadius: readerRadii.badge,
    borderWidth: StyleSheet.hairlineWidth,
    ...ui.weightedText('700', color, 10, 14),
    paddingHorizontal: 6
  });
  const borderedCard = { ...outlinedSurface(theme, 'content', 'surface2'), gap: 8, paddingHorizontal: 12 };

  return StyleSheet.create({
    actions: wrappedRow(8),
    articleTitle: reading.weightedText('600', theme.ink, 21, 30),
    titleOnlyHeaderStack: { paddingBottom: 12 },
    titleOnlyNoticeText: { color: theme.muted, fontWeight: '400', lineHeight: ui.size(18) },
    buttonDisabled: { opacity: 0.45 },
    content: fillSpace,
    ...inlineErrorStyles(theme, ui),
    flex: fillSpace,
    meta: ui.text(theme.muted, 12, 17),
    panelTitle: ui.weightedText('600', theme.ink, 15),
    sectionHeader: row(10, 'space-between'),
    sectionTitle: ui.weightedText('600', theme.ink, 17),
    topicAccessBadge: { ...topicAccessBadgeStyle(theme, ui), alignSelf: 'flex-start' },
    topicAuthorMeta: flexGap2,
    topicAuthorRow: authorRow,
    readingEntryStatus: { alignSelf: 'center', width: '100%' },
    codeCopyButton: centeredTarget,
    placeholderParagraph: { gap: Math.round(10 * fontScale), paddingBottom: 10 },
    placeholderLine: { height: Math.round(12 * fontScale) },
    placeholderMeta: { height: ui.size(8) },
    placeholderReplyAvatar: avatarFrame(32),
    placeholderName: { width: '35%' },
    placeholderTime: { width: '23%' },
    placeholderFloor: { width: 24 },
    placeholderFirstLine: { width: '96%' },
    placeholderAuthor: { gap: 5 },
    topicTagPill: {
      ...centered,
      backgroundColor: 'transparent',
      borderColor: 'transparent',
      borderRadius: readerRadii.badge,
      borderWidth: 0,
      minHeight: 20,
      paddingHorizontal: 7,
      paddingVertical: 3
    },
    topicTagRow: { ...wrappedRow(6), paddingTop: 2 },
    topicTagText: { ...ui.weightedText('500', theme.muted, 11, 14), textAlignVertical: 'center' },
    topicContent: { backgroundColor: theme.surface },
    topicScreenRoot: screenSurface(theme),
    replyActionPosition: {
      position: 'absolute',
      left: 16,
      right: 16,
      bottom: 16,
      ...centeredRow,
      justifyContent: 'space-between'
    },
    replyAction: {
      minHeight: 56,
      ...row(8, 'center'),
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
    replyJumpActionText: { color: theme.ink, ...tabularNumbers },
    replyWriteAction: { marginLeft: 'auto' },
    replyActionText: { flexShrink: 1, ...ui.weightedText('500', accent, 14, 20) },
    topicContentInner: { gap: 0, padding: 16, paddingTop: 18, paddingBottom: 96 },
    topicListItemFrame: { width: '100%', alignItems: 'center' },
    topicHeaderStack: { width: '100%', alignItems: 'center', paddingBottom: 20 },
    countText: ui.weightedText('500', theme.muted, 12),
    replySearchBackground: {
      position: 'absolute',
      top: 2,
      bottom: 2,
      left: 0,
      right: 0,
      ...outlinedSurface(theme, 'control', 'background')
    },
    replySearchShell: {
      minHeight: 48,
      ...centeredRow,
      backgroundColor: 'transparent',
      borderRadius: readerRadii.control,
      paddingHorizontal: 0
    },
    replySearchIcon: { transform: [{ translateX: -6 }] },
    replySearchInput: {
      ...flexBody,
      minHeight: Math.max(46, ui.size(24) + 16),
      marginLeft: -16,
      ...ui.text(theme.ink, 16, 24),
      textAlignVertical: 'center',
      paddingHorizontal: 0,
      paddingVertical: 0
    },
    detailActionButton: {
      ...actionTarget,
      minWidth: 72,
      ...row(5),
      backgroundColor: 'transparent',
      borderRadius: readerRadii.control,
      paddingHorizontal: 4,
      paddingVertical: 4
    },
    topicPrimaryActionButton: { gap: 6 },
    replyDetailActionButton: { ...replyActionLayout, paddingBottom: 0, paddingTop: 0 },
    replyCompactActionButton: { ...replyActionLayout, flexBasis: 0, flexGrow: 1, flexShrink: 1, minWidth: 44, gap: 2 },
    detailActionIconSlot: iconSlot22,
    replyCompactActionIconSlot: { height: 20, width: 18 },
    detailActionTextBlock: { ...row(3), flexShrink: 1, minWidth: 0 },
    detailActionCompactTextBlock: { flexShrink: 1, gap: 1 },
    detailActionLabel: { ...ui.weightedText('600', theme.muted, 12, 16), flexShrink: 1 },
    detailActionCount: { ...ui.numericText(theme.muted, 12, 16, '700'), flexShrink: 1 },
    topicPrimaryActionLabel: { ...primaryActionText, color: theme.ink },
    topicPrimaryActionCount: { ...primaryActionText, color: theme.muted, fontWeight: '500', ...tabularNumbers },
    detailActionCompactLabel: compactActionText,
    detailActionCompactCount: compactActionText,
    detailActionLabelActive: { color: theme.primary, fontWeight: '700' },
    noticeText: ui.weightedText('600', theme.primary, 12),
    topicOverflowMenu: {
      ...floatingMenu(theme, 4),
      top: (NativeStatusBar.currentHeight ?? 0) + 64,
      right: 12,
      minWidth: 154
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
    topicMetaStack: { gap: 10, paddingTop: 2 },
    topicPrimaryActions: { ...wrappedRow(8, 'flex-start'), minHeight: 48, paddingTop: 2 },
    topicPostActionArea: { ...hairlineTop, gap: 8, marginTop: 2, paddingTop: 12, paddingBottom: 4 },
    pollStack: { gap: 14, paddingTop: 6 },
    pollBlock: { ...hairlineTop, gap: 10, paddingTop: 14, paddingBottom: 2 },
    pollBlockFirstInArticle: { borderTopWidth: 0, paddingTop: 0 },
    pollHeader: { alignItems: 'flex-start', gap: 8 },
    editHistory: {
      ...hairlineTop,
      alignItems: 'baseline',
      flexDirection: 'row',
      flexWrap: 'wrap',
      columnGap: 12,
      rowGap: 4,
      marginVertical: 6,
      paddingVertical: 10
    },
    editHistoryEntries: { flexShrink: 1, gap: 3 },
    editHistoryAuthor: { color: theme.ink, fontWeight: '500' },
    editHistoryEntry: ui.numericText(theme.muted, 13, 20),
    pollTitle: { ...reading.weightedText('700', theme.ink, 14, 20), width: '100%' },
    pollMetaWrap: { ...wrappedRow(6, 'flex-start'), flex: 1, minWidth: 160 },
    pollMetaSummary: ui.numericText(theme.muted, 12, 18),
    pollStatePill: {
      backgroundColor: alphaColor(theme.ink, theme.dark ? 0.1 : 0.04),
      borderColor: alphaColor(theme.ink, theme.dark ? 0.16 : 0.08),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      ...ui.weightedText('600', theme.muted, 12, 16),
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
    pollOptionRow: { minHeight: 48, backgroundColor: 'transparent', overflow: 'hidden', position: 'relative' },
    pollOptionDivider: hairlineTop,
    pollOptionRowSelected: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.14 : 0.06) },
    pollOptionProgress: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.08)
    },
    pollResultHeader: { ...centeredRow, flexWrap: 'wrap', justifyContent: 'space-between' },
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
    pollOptionIcon: { ...centeredSquare(24), marginTop: 1 },
    pollOptionTextBlock: flexGap2,
    pollOptionText: reading.text(theme.ink, 14, 20),
    pollOptionCount: { ...ui.numericText(theme.muted, 12, 17, '600'), textAlign: 'left' },
    pollFooter: { ...wrappedRow(8, 'space-between'), paddingTop: 2 },
    pollSubmitRow: { ...wrappedRow(8, 'flex-end'), marginLeft: 'auto', paddingTop: 0 },
    topicStatRail: { ...wrappedRow(6), alignSelf: 'flex-start', minHeight: 34 },
    nodeSeekStatPill: {
      ...centered,
      minHeight: 34,
      ...outlinedSurface(theme, 'badge', 'surface2'),
      paddingHorizontal: 10,
      paddingVertical: 0
    },
    nodeSeekStatCompact: {
      minHeight: 30,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      paddingHorizontal: 9
    },
    nodeSeekStatText: statLabel,
    nodeSeekStatLabel: statLabel,
    nodeSeekStatValue: statValue,
    linuxDoReactionPill: {
      ...row(5),
      minHeight: 30,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.055),
      borderColor: alphaColor(theme.primary, theme.dark ? 0.24 : 0.12),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 8,
      paddingVertical: 0
    },
    linuxDoReactionPillCompact: { minHeight: 28, paddingHorizontal: 7 },
    linuxDoReactionImage: { width: 18, height: 18 },
    linuxDoReactionLabel: { ...ui.weightedText('600', theme.muted, 11, 16), maxWidth: 92, textAlignVertical: 'center' },
    linuxDoReactionCount: statValue,
    topicStatusRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingTop: 2 },
    topicStatusBadge: {
      ...centered,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.07),
      borderColor: alphaColor(theme.primary, theme.dark ? 0.34 : 0.2),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      minHeight: 24,
      paddingHorizontal: 8,
      paddingVertical: 0
    },
    topicStatusBadgeText: { ...ui.weightedText('600', theme.primary, 12, 16), textAlignVertical: 'center' },
    articleBody: { ...hairlineTop, marginTop: 2, paddingTop: 16 },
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
      ...centeredRow,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.14 : 0.065),
      borderBottomColor: alphaColor(theme.primary, theme.dark ? 0.24 : 0.14),
      borderBottomWidth: StyleSheet.hairlineWidth,
      justifyContent: 'space-between',
      paddingHorizontal: 13,
      paddingVertical: 9
    },
    topicAcceptedAnswerHeaderLead: row(7),
    topicAcceptedAnswerTitle: reading.weightedText('700', theme.ink, 14, 19),
    topicAcceptedAnswerToggle: row(4),
    topicAcceptedAnswerToggleText: ui.weightedText('600', theme.primary, 12, 16),
    topicAcceptedAnswerBody: { gap: 9, paddingHorizontal: 13, paddingBottom: 10, paddingTop: 11 },
    topicAcceptedAnswerAuthorRow: authorRow,
    topicAcceptedAnswerAuthorMeta: flexGap1,
    topicAcceptedAnswerAuthor: ui.weightedText('600', theme.ink, 13, 18),
    topicAcceptedAnswerTime: ui.text(theme.muted, 11, 15),
    topicAcceptedAnswerPreview: { maxHeight: 164, overflow: 'hidden' },
    topicAcceptedAnswerReadMore: {
      ...hairlineTop,
      minHeight: 48,
      ...centeredRow,
      justifyContent: 'space-between',
      paddingHorizontal: 1,
      paddingTop: 8
    },
    topicAcceptedAnswerReadMoreText: ui.weightedText('600', theme.primary, 13, 18),
    replyRecovery: { gap: 8, padding: 16, flexShrink: 1 },
    replyComposerBottomSheetBackground: sheetSurface(theme),
    replyComposerBottomSheetContainer: sheetLayer,
    replyComposerBottomSheetContent: composerSheetContent,
    replyHeader: { ...hairlineTop, width: '100%', gap: 10, paddingTop: 12 },
    replySelectionRow: row(8),
    replyFilterRailSlot: flexBody,
    replyOrderButton: {
      ...row(2, 'center'),
      minWidth: 62,
      minHeight: 36,
      flexShrink: 0,
      borderRadius: readerRadii.control,
      paddingHorizontal: 6,
      paddingVertical: 3
    },
    replyOrderButtonText: ui.weightedText('700', theme.primary, 12, 16),
    replyListItem: { alignSelf: 'center' },
    replyLocationHighlight: {
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.14 : 0.065),
      paddingHorizontal: 8
    },
    replyLocationStart: {
      borderTopLeftRadius: readerRadii.content,
      borderTopRightRadius: readerRadii.content
    },
    replyLocationEnd: {
      borderBottomLeftRadius: readerRadii.content,
      borderBottomRightRadius: readerRadii.content
    },
    topicFooter: { alignSelf: 'center', paddingTop: 14 },
    replyEndMarker: {
      alignSelf: 'center',
      ...ui.text(theme.muted, 12, 16),
      paddingBottom: 18,
      paddingHorizontal: 12,
      paddingTop: 26,
      textAlign: 'center'
    },
    replyCard: {
      ...hairlineBottom,
      gap: 8,
      backgroundColor: 'transparent',
      paddingBottom: 8,
      paddingHorizontal: 0,
      paddingTop: 16
    },
    replyCardStart: { borderBottomWidth: 0, paddingBottom: 0 },
    replyCardMiddle: { borderBottomWidth: 0, paddingBottom: 0, paddingTop: 0 },
    replyCardEnd: { paddingTop: 0 },
    replyCardTerminal: { borderBottomWidth: 0 },
    replyAcceptedNotice: {
      ...row(6),
      minHeight: 28,
      alignSelf: 'stretch',
      borderLeftColor: theme.primary,
      borderLeftWidth: 2,
      paddingLeft: 9,
      paddingVertical: 4
    },
    replyAcceptedNoticeText: ui.weightedText('700', theme.primary, 12, 16),
    replySystemEvent: { paddingVertical: 12 },
    replySystemEventText: { ...reading.text(theme.ink, 13, 18), flexShrink: 1 },
    replyHead: { ...authorRow, minHeight: 48 },
    replyAuthorLink: { ...authorRow, ...flexBody },
    replyFloorBadge: { ...centered, paddingHorizontal: 0 },
    replyFloorText: { ...ui.numericText(theme.muted, 12, 16, '600'), letterSpacing: 0 },
    replyAuthorBlock: flexGap2,
    replyAuthorNameRow: { ...row(6), minWidth: 0 },
    replyAuthor: { ...ui.weightedText('600', theme.ink, 14, 19), flexShrink: 1 },
    replyOpBadge: { ...replyMetaBadge(theme.primary, 0.32, 0.22), textAlignVertical: 'center' },
    replyContextBadge: replyMetaBadge(theme.danger, 0.36, 0.26),
    replyTime: ui.text(theme.muted, 11, 15),
    replyContentArea: { gap: 8, paddingLeft: 42, paddingRight: 0 },
    replyTargetPill: {
      ...row(5),
      alignSelf: 'flex-start',
      backgroundColor: alphaColor(linkColor, theme.dark ? 0.14 : 0.06),
      borderColor: alphaColor(linkColor, theme.dark ? 0.3 : 0.16),
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 10,
      paddingVertical: 5
    },
    replyTargetText: ui.weightedText('600', linkColor, 12, 16),
    replyBody: { paddingTop: 0 },
    replySignature: {
      borderTopColor: theme.lineStrong,
      borderTopWidth: StyleSheet.hairlineWidth,
      marginTop: 4,
      paddingBottom: 0,
      paddingTop: 8
    },
    replyStatRail: { ...wrappedRow(6), alignSelf: 'flex-start', marginTop: 4 },
    replyThanksText: { alignSelf: 'flex-start', ...ui.text(theme.muted, 12, 16), marginTop: 4 },
    replyActionRow: { ...row(4, 'flex-start'), marginTop: -4, minHeight: 48, paddingTop: 0 },
    quoteStack: { gap: 12 },
    detailsPanel: { overflow: 'hidden', ...outlinedSurface(theme, 'content'), marginVertical: 5 },
    detailsPanelHeader: {
      ...row(8),
      minHeight: 48,
      backgroundColor: theme.surface2,
      paddingHorizontal: 12,
      paddingVertical: 8
    },
    detailsPanelIcon: iconSlot22,
    detailsPanelSummary: flexBody,
    detailsPanelSummaryText: reading.weightedText('600', theme.ink, 16, 23),
    detailsPanelBody: { paddingHorizontal: 12, paddingTop: 0 },
    quoteBox: { ...borderedCard, paddingVertical: 10 },
    replyQuoteBox: replyNeutralColors(theme),
    quoteRowTop: { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, borderBottomWidth: 0, paddingBottom: 8 },
    quoteRowContinuation: { borderBottomWidth: 0, borderRadius: 0, borderTopWidth: 0, paddingBottom: 0, paddingTop: 0 },
    quoteRowBottom: { borderTopLeftRadius: 0, borderTopRightRadius: 0, borderTopWidth: 0, paddingTop: 0 },
    quoteHeader: row(8, 'space-between'),
    quotePanelHeader: { ...row(8, 'space-between'), minHeight: 48 },
    quoteAuthorSummary: { ...row(8), ...flexBody, minHeight: 48 },
    quotePanelState: { ...row(6, 'flex-end'), flexShrink: 0, minHeight: 48, minWidth: 56 },
    quotePanelStateText: reading.weightedText('500', theme.ink, 13, 18),
    quotePanelStateIcon: centeredSquare(20),
    quoteAuthorTextBlock: flexGap1,
    quoteAuthorText: reading.weightedText('600', theme.ink, 13, 18),
    quoteTopicLink: actionTarget,
    quoteTopicLinkText: reading.weightedText('600', accent, 14, 21),
    quoteMeta: { color: alphaColor(theme.ink, 0.7) },
    quotePreviewText: reading.text(theme.ink, 14, 22),
    quoteBody: { paddingTop: 4 },
    quotePanelBody: {
      borderTopColor: alphaColor(theme.primary, theme.dark ? 0.24 : 0.14),
      borderTopWidth: StyleSheet.hairlineWidth,
      marginTop: 2,
      paddingTop: 8
    },
    replyQuotePanelBody: { marginTop: 0, paddingBottom: 2, paddingTop: 10 },
    replyMeta: ui.text(theme.muted, 12, 18),
    topicAccessNotice: { ...borderedCard, paddingVertical: 12 },
    topicAccessNoticeBadge: { marginBottom: 4 },
    topicAccessNoticeTitle: ui.weightedText('700', theme.danger, 16, 22),
    topicAccessNoticeDetail: ui.text(theme.ink, 13, 20),
    replyNewBadge: {
      alignSelf: 'flex-start',
      overflow: 'hidden',
      ...ui.weightedText('600', theme.primary, 11, 16),
      ...outlinedSurface(theme, 'badge', 'surface2'),
      paddingHorizontal: 8,
      paddingVertical: 3
    }
  });
}

export type TopicStyles = ReturnType<typeof createTopicStyles>;
