import { StyleSheet } from 'react-native';
import { avatarFrame, bodyColumn, centered, centeredRow, flexBody, row } from '@/ui/theme/layout';
import {
  alphaColor,
  createReaderTypography,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  tabularNumbers,
  topicListSpacing
} from '@/ui/theme/tokens';

export const TOPIC_CARD_AVATAR_SIZE = 24;
const TOPIC_CARD_INSET = 16;
export const UNREAD_DOT_SIZE = 6;

export function topicAccessBadgeStyle(theme: ReaderTheme, ui: ReturnType<typeof createUiTypography>) {
  return {
    ...ui.weightedText('600', theme.danger, 11, 16),
    backgroundColor: alphaColor(theme.danger, theme.dark ? 0.16 : 0.08),
    borderColor: alphaColor(theme.danger, 0.34),
    borderRadius: readerRadii.badge,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 3,
    textAlignVertical: 'center',
    overflow: 'hidden'
  } as const;
}

export function createTopicCardStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const { size: fontSize, text } = ui;
  const badgeText = text(theme.muted, 11, 16);
  const clippedBadge = { ...badgeText, maxWidth: '100%' as const, overflow: 'hidden' as const };
  const statText = text(theme.muted, 12, 17);
  const accent = theme.accent;
  const reading = createReaderTypography(settings);
  const { padding: densityPadding, gap: densityGap } = topicListSpacing[settings.listDensity];
  return StyleSheet.create({
    topicListSeparator: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line },
    placeholderTitleSlot: { height: reading.size(23), justifyContent: 'center' },
    placeholderTitle: { height: reading.size(14) },
    placeholderTag: { height: fontSize(16) },
    placeholderTagFirst: { width: 42 },
    placeholderTagSecond: { width: 58 },
    placeholderTagThird: { width: 36 },
    placeholderAuthor: { width: '40%' },
    placeholderTime: { width: '20%' },
    placeholderStat: { width: 30 },
    placeholderAvatar: avatarFrame(TOPIC_CARD_AVATAR_SIZE),
    placeholderByline: { height: fontSize(9), flexShrink: 1 },
    topicRowShell: { position: 'relative', overflow: 'hidden', width: '100%' },
    topicRowSurface: { backgroundColor: theme.surface },
    topicCardPressable: {
      gap: densityGap,
      paddingHorizontal: TOPIC_CARD_INSET,
      paddingTop: densityPadding + 2,
      paddingBottom: densityPadding
    },
    topicCardCarouselInsets: { paddingTop: densityPadding - 4, paddingBottom: densityPadding - 8 },
    topicCardAboveAction: { paddingBottom: 0 },
    topicMetadata: { ...centeredRow, flexWrap: 'wrap', columnGap: 8, rowGap: 4 },
    topicCarouselMetadataItem: { flexShrink: 1 },
    topicSourceBadge: { ...clippedBadge, color: theme.ink, fontWeight: '600' },
    topicPinnedBadge: {
      ...row(4),
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: readerRadii.badge,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.08)
    },
    topicPinnedLabel: { color: accent },
    topicCategoryBadge: { ...clippedBadge, fontWeight: '500' },
    timeText: { ...statText, flexShrink: 0, maxWidth: '65%', ...tabularNumbers },
    cardTitle: reading.weightedText('600', theme.ink, 16, 23),
    cardTitleRead: { color: theme.muted },
    unreadDot: {
      position: 'absolute',
      start: -(TOPIC_CARD_INSET + UNREAD_DOT_SIZE) / 2,
      width: UNREAD_DOT_SIZE,
      height: UNREAD_DOT_SIZE,
      borderRadius: UNREAD_DOT_SIZE / 2,
      backgroundColor: theme.primary
    },
    excerpt: reading.text(theme.muted, 13, 19),
    highlightText: { color: accent, fontWeight: '700' },
    topicAccessBadge: { ...topicAccessBadgeStyle(theme, ui), maxWidth: '100%' },
    topicFooterRow: { ...centeredRow, flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 10, rowGap: 5 },
    topicFooterActionRow: {
      ...row(8),
      marginTop: densityGap,
      paddingHorizontal: TOPIC_CARD_INSET,
      paddingBottom: densityPadding
    },
    topicFooterPressable: { ...flexBody, alignSelf: 'stretch', justifyContent: 'center' },
    topicAuthorChip: {
      // Keep space for the avatar and a short byline before moving the entire stats row below it.
      ...row(7),
      flexBasis: 76,
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 0
    },
    topicAuthorTextGroup: bodyColumn(2),
    topicByline: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
    topicAuthorName: { ...text(theme.muted, 13, 18), flexShrink: 1, minWidth: 0, fontWeight: '500' },
    topicDuplicateSources: statText,
    topicStatGroup: { ...row(10), flexShrink: 0, maxWidth: '100%', marginLeft: 'auto' },
    topicCarouselStats: { maxWidth: '65%' },
    topicStatItem: { ...row(4), flexShrink: 1, minWidth: 0 },
    topicStatIcon: { width: 14, height: 14 },
    topicStatText: { ...statText, flexShrink: 1, fontWeight: '400', ...tabularNumbers },
    topicTagPill: {
      maxWidth: '100%',
      ...centered,
      borderRadius: readerRadii.badge,
      paddingHorizontal: 7,
      paddingVertical: 2
    },
    topicTagText: { ...badgeText, fontWeight: '500', textAlignVertical: 'center' },
    topicTagMoreText: { ...badgeText, fontWeight: '600', textAlignVertical: 'center' }
  });
}
