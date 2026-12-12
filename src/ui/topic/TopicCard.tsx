import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode
} from 'react';
import { Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useMappingHelper } from '@shopify/flash-list';
import { Eye, MessageCircle, Pin } from 'lucide-react-native';
import type { SearchTopic, Topic } from '@/domain/forum/models';
import { forumAccessRequirementText, sourceLabel, topicListDisplayTimeText } from '@/domain/forum/presentation';
import { highlightTextParts } from '@/ui/text/highlight';
import {
  createReaderFontSizer,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  sourceBadgeColorStyle,
  topicTagColorStyles,
  alphaColor,
  fontFamilyValue,
  topicListSpacing,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import {
  selectTopicListItemState,
  type TopicListItemState,
  type TopicListItemStateSource
} from '@/domain/forum/topicListItemState';
import { Avatar } from '@/ui/avatar/Avatar';
import { ContentLoadingPlaceholder, SkeletonBlock } from '@/ui/controls/ContentLoadingPlaceholder';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { topicKey } from '@/domain/reader/readerData';
import { NativeListIcon } from '@/ui/list/NativeListIcon';

const TOPIC_CARD_TAG_LIMIT = 3;
const TOPIC_OPEN_GUARD_MS = 500;
const TOPIC_CARD_INSET = 16;
const TOPIC_CARD_AVATAR_SIZE = 24;
const UNREAD_DOT_SIZE = 6;

type TopicCardProps = {
  carouselLayout?: ReturnType<typeof useTopicCarouselCardLayout>;
  highlightQuery?: string;
  hideReplyCount?: boolean;
  matchedReplyAuthor?: SearchTopic['matchedReplyAuthor'];
  showPinned?: boolean;
  showSource?: boolean;
  renderTrailingAction?: (topic: Topic) => ReactNode;
  topic: Topic;
  readerState: TopicListItemState;
  scene?: 'list' | 'favorites' | 'history';
  testID?: string;
  onOpenTopic: (topic: Topic) => void;
};

function topicCardPropsAreEqual(previous: TopicCardProps, next: TopicCardProps) {
  if (previous.topic !== next.topic || previous.highlightQuery !== next.highlightQuery) return false;
  const previousState = previous.readerState;
  const nextState = next.readerState;
  return (
    (previousState === nextState ||
      (previousState.favorite === nextState.favorite &&
        previousState.read === nextState.read &&
        previousState.hasNewReplies === nextState.hasNewReplies &&
        previousState.listDensity === nextState.listDensity)) &&
    previous.carouselLayout === next.carouselLayout &&
    previous.hideReplyCount === next.hideReplyCount &&
    previous.matchedReplyAuthor === next.matchedReplyAuthor &&
    previous.showPinned === next.showPinned &&
    (previous.showSource ?? true) === (next.showSource ?? true) &&
    previous.renderTrailingAction === next.renderTrailingAction &&
    previous.scene === next.scene &&
    previous.onOpenTopic === next.onOpenTopic &&
    previous.testID === next.testID
  );
}

type HighlightedTextProps = Pick<
  ComponentProps<typeof Text>,
  'ellipsizeMode' | 'numberOfLines' | 'onTextLayout' | 'style'
> & {
  highlightStyle: ComponentProps<typeof Text>['style'];
  query: string;
  text: string;
};

function HighlightedText({ highlightStyle, query, text, ...props }: HighlightedTextProps) {
  const parts = useMemo(() => (query ? highlightTextParts(text, query) : null), [query, text]);
  return (
    <Text {...props}>
      {parts?.some((part) => part.highlighted)
        ? parts.map((part, index) => (
            <Text key={index} style={part.highlighted ? highlightStyle : undefined}>
              {part.text}
            </Text>
          ))
        : text}
    </Text>
  );
}

function topicCardTags(tags: Topic['tags'], category: string, theme: ReaderTheme) {
  const visible: string[] = [];
  let hidden = 0;
  if (!tags?.length) return { visible, hidden };
  const seen = new Set([category.toLowerCase()]);
  for (const tag of tags) {
    const label = tag.trim().toLowerCase();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    if (visible.length < TOPIC_CARD_TAG_LIMIT) visible.push(tag);
    else hidden += 1;
  }
  // Hidden labels still participate in collision resolution for the visible colors.
  return { visible, hidden, colors: visible.length ? topicTagColorStyles(tags, theme) : undefined };
}

type FirstLineCenter = { typographyKey: string; center: number };
let lastFirstLineCenter: FirstLineCenter | undefined;

function UnreadTopicTitle({
  title,
  typography,
  dotStyle
}: {
  title: HighlightedTextProps;
  typography: ReturnType<typeof createStyles>['cardTitle'];
  dotStyle: ReturnType<typeof createStyles>['unreadDot'];
}) {
  const { fontScale } = useWindowDimensions();
  const [firstLine, setFirstLine] = useState<FirstLineCenter>();
  const { fontFamily, fontSize, lineHeight } = typography;
  const typographyKey = `${fontFamily}:${fontSize}:${lineHeight}:${fontScale}`;
  const center =
    firstLine?.typographyKey === typographyKey
      ? firstLine.center
      : lastFirstLineCenter?.typographyKey === typographyKey
        ? lastFirstLineCenter.center
        : (lineHeight * fontScale) / 2;
  const onTextLayout: HighlightedTextProps['onTextLayout'] = ({
    nativeEvent: {
      lines: [line]
    }
  }) => {
    if (!line) return;
    const measuredCenter = line.y + line.height / 2;
    const measurement = { typographyKey, center: measuredCenter };
    lastFirstLineCenter = measurement;
    if (Math.abs(measuredCenter - center) >= 0.5) setFirstLine(measurement);
  };

  return (
    <View>
      <View
        testID="topic-unread-dot"
        accessible={false}
        pointerEvents="none"
        style={[dotStyle, { top: center - UNREAD_DOT_SIZE / 2 }]}
      />
      <HighlightedText {...title} onTextLayout={onTextLayout} />
    </View>
  );
}

export function TopicCard({
  carouselLayout,
  highlightQuery = '',
  hideReplyCount = false,
  matchedReplyAuthor,
  showPinned = false,
  showSource = true,
  renderTrailingAction,
  topic,
  readerState,
  scene = 'list',
  testID,
  onOpenTopic
}: TopicCardProps) {
  const { settings, styles, theme } = useReaderThemeStyles(createStyles);
  const { getMappingKey } = useMappingHelper();
  const lastOpen = useRef<{ key: string; at: number } | null>(null);
  const openTopicPress = useCallback(() => {
    const now = performance.now();
    const key = topicKey(topic);
    if (lastOpen.current?.key === key && now - lastOpen.current.at < TOPIC_OPEN_GUARD_MS) return;
    lastOpen.current = { key, at: now };
    onOpenTopic(topic);
  }, [onOpenTopic, topic]);
  const displayedAuthor = matchedReplyAuthor ?? topic;
  const authorMeta = [
    displayedAuthor.author || (matchedReplyAuthor ? '' : '未知作者'),
    matchedReplyAuthor ? '回复者' : topic.authorLevelLabel,
    scene !== 'favorites' && readerState.favorite ? '已收藏' : ''
  ]
    .filter(Boolean)
    .join(' · ');
  const duplicateSourceText = topic.duplicateSources?.length ? `同链：${topic.duplicateSources.join('、')}` : '';
  const category = topic.category?.trim() || '';
  const tags = useMemo(() => topicCardTags(topic.tags, category, theme), [category, theme, topic.tags]);
  const accessRequirementText = forumAccessRequirementText(topic.accessRequirement);
  const sourceText = showSource ? sourceLabel(topic.source) : '';
  const time = topicListDisplayTimeText(topic);
  const pinned = showPinned && topic.pinned === true;
  const showMetadata = Boolean(
    carouselLayout ||
    showSource ||
    pinned ||
    topic.isAiGenerated ||
    category ||
    accessRequirementText ||
    tags.visible.length
  );
  const replyLabel = !hideReplyCount && typeof topic.replyCount === 'number' ? `回复 ${topic.replyCount}` : '';
  const viewLabel = typeof topic.viewCount === 'number' ? `浏览 ${topic.viewCount}` : '';
  const showStats = Boolean(readerState.hasNewReplies || replyLabel || viewLabel);
  const trailingAction = renderTrailingAction?.(topic);
  const showExcerpt = !carouselLayout && readerState.listDensity === 'loose';
  const metadataItemStyle = carouselLayout && styles.topicCarouselMetadataItem;
  const metadataLines = carouselLayout ? 1 : undefined;
  const cardLabel = [
    topic.title,
    readerState.read ? '已读' : '未读',
    pinned ? '置顶' : '',
    sourceText,
    topic.isAiGenerated ? 'AI' : '',
    category,
    accessRequirementText,
    ...tags.visible,
    tags.hidden ? '+' + tags.hidden : '',
    showExcerpt ? topic.excerpt : '',
    authorMeta,
    time,
    duplicateSourceText,
    readerState.hasNewReplies ? '有新回复' : '',
    replyLabel,
    viewLabel
  ]
    .filter(Boolean)
    .join('，');
  const readTitle = (scene === 'history' || (scene === 'list' && readerState.read)) && styles.cardTitleRead;
  const titleProps = {
    style: [styles.cardTitle, readTitle, carouselLayout?.title],
    highlightStyle: styles.highlightText,
    numberOfLines: carouselLayout ? 1 : showExcerpt ? 3 : 2,
    ellipsizeMode: carouselLayout ? ('tail' as const) : undefined,
    text: topic.title,
    query: highlightQuery
  };
  const useNativeStatsIcons = Platform.OS === 'android' && scene === 'history';
  function renderStat(icon: 'reply' | 'view', label: string) {
    if (!label) return null;
    const Icon = icon === 'reply' ? MessageCircle : Eye;
    return (
      <View style={styles.topicStatItem}>
        {useNativeStatsIcons ? (
          <NativeListIcon accessible={false} icon={icon} color={theme.muted} style={styles.topicStatIcon} />
        ) : (
          <Icon size={14} color={theme.muted} strokeWidth={1.9} accessible={false} />
        )}
        <Text accessibilityLabel={label} style={styles.topicStatText} numberOfLines={1}>
          {icon === 'reply' ? topic.replyCount : topic.viewCount}
        </Text>
      </View>
    );
  }
  const footer = (
    <View style={[styles.topicFooterRow, carouselLayout?.footer]}>
      <View style={styles.topicAuthorChip}>
        <Avatar contentSource={topic.source} name={displayedAuthor.author} uri={displayedAuthor.authorAvatar} tiny />
        <View style={styles.topicAuthorTextGroup}>
          <View style={styles.topicByline}>
            <Text style={styles.topicAuthorName} numberOfLines={1}>
              {authorMeta}
            </Text>
            {time ? (
              <Text style={styles.timeText} numberOfLines={1}>
                {time}
              </Text>
            ) : null}
          </View>
          {duplicateSourceText && !carouselLayout ? (
            <Text style={styles.topicDuplicateSources} numberOfLines={1}>
              {duplicateSourceText}
            </Text>
          ) : null}
        </View>
      </View>
      {showStats ? (
        <View
          renderToHardwareTextureAndroid
          style={[styles.topicStatGroup, carouselLayout && styles.topicCarouselStats]}
        >
          {readerState.hasNewReplies ? (
            <Text style={styles.topicStatText} numberOfLines={1}>
              有新回复
            </Text>
          ) : null}
          {renderStat('reply', replyLabel)}
          {renderStat('view', viewLabel)}
        </View>
      ) : null}
    </View>
  );
  return (
    <View style={[styles.topicRowShell, styles.topicRowSurface]}>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={cardLabel}
        style={[styles.topicCardPressable, carouselLayout?.card, trailingAction ? styles.topicCardAboveAction : null]}
        onPress={openTopicPress}
      >
        {settings.showUnreadDot && scene === 'list' && !readerState.read ? (
          <UnreadTopicTitle title={titleProps} typography={styles.cardTitle} dotStyle={styles.unreadDot} />
        ) : (
          <HighlightedText {...titleProps} />
        )}
        {showMetadata ? (
          <View style={[styles.topicMetadata, carouselLayout?.metadata]}>
            {pinned ? (
              <View style={styles.topicPinnedBadge}>
                <Pin size={12} color={styles.topicPinnedLabel.color} strokeWidth={1.9} accessible={false} />
                <Text style={[styles.topicSourceBadge, styles.topicPinnedLabel]}>置顶</Text>
              </View>
            ) : null}
            {showSource ? (
              <Text style={[styles.topicSourceBadge, sourceBadgeColorStyle(topic.source, theme)]} numberOfLines={1}>
                {sourceText}
              </Text>
            ) : null}
            {topic.isAiGenerated ? (
              <Text style={styles.topicCategoryBadge} numberOfLines={1}>
                ✦ AI
              </Text>
            ) : null}
            {category ? (
              <Text style={[styles.topicCategoryBadge, metadataItemStyle]} numberOfLines={1}>
                {category}
              </Text>
            ) : null}
            {accessRequirementText ? (
              <Text style={[styles.topicAccessBadge, metadataItemStyle]} numberOfLines={metadataLines}>
                {accessRequirementText}
              </Text>
            ) : null}
            {tags.visible.map((tag, index) => {
              const colors = tags.colors?.(tag);
              return (
                <View key={getMappingKey(tag, index)} style={[styles.topicTagPill, metadataItemStyle, colors]}>
                  <Text style={[styles.topicTagText, { color: colors?.color }]} numberOfLines={1}>
                    {tag.trim()}
                  </Text>
                </View>
              );
            })}
            {tags.hidden ? (
              <Text style={styles.topicTagMoreText} numberOfLines={1}>
                +{tags.hidden}
              </Text>
            ) : null}
          </View>
        ) : null}
        {topic.excerpt && showExcerpt ? (
          <HighlightedText
            style={styles.excerpt}
            highlightStyle={styles.highlightText}
            numberOfLines={2}
            text={topic.excerpt}
            query={highlightQuery}
          />
        ) : null}
        {trailingAction ? null : footer}
      </Pressable>
      {trailingAction ? (
        <View style={styles.topicFooterActionRow}>
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.topicFooterPressable}
            onPress={openTopicPress}
          >
            {footer}
          </Pressable>
          {trailingAction}
        </View>
      ) : null}
    </View>
  );
}

export const MemoizedTopicCard = memo(TopicCard, topicCardPropsAreEqual);

export const TopicListCard = memo(function TopicListCard({
  topicStateIndex,
  topic,
  ...props
}: Omit<TopicCardProps, 'readerState'> & { topicStateIndex: TopicListItemStateSource }) {
  const selection = useMemo(() => selectTopicListItemState(topicStateIndex, topic), [topicStateIndex, topic]);
  const readerState = useSyncExternalStore(selection.subscribe, selection.getSnapshot, selection.getSnapshot);
  return <MemoizedTopicCard {...props} readerState={readerState} topic={topic} />;
});

export function TopicListSeparator() {
  const { styles } = useReaderThemeStyles(createStyles);
  return <View testID="topic-list-separator" style={styles.topicListSeparator} />;
}

export function useTopicCarouselCardLayout() {
  const { styles } = useReaderThemeStyles(createStyles);
  const { fontScale } = useWindowDimensions();
  return useMemo(() => {
    const { paddingTop, paddingBottom } = styles.topicCardCarouselInsets;
    const { gap } = styles.topicCardPressable;
    const badge = styles.topicAccessBadge;
    const titleHeight = Math.ceil(styles.cardTitle.lineHeight * fontScale);
    const metadataHeight = Math.ceil(badge.lineHeight * fontScale + 2 * (badge.paddingVertical + badge.borderWidth));
    const footerHeight = Math.max(TOPIC_CARD_AVATAR_SIZE, Math.ceil(styles.topicAuthorName.lineHeight * fontScale));
    return {
      card: {
        height: paddingTop + titleHeight + gap + metadataHeight + gap + footerHeight + paddingBottom,
        paddingTop,
        paddingBottom
      },
      title: { height: titleHeight },
      metadata: { height: metadataHeight, flexWrap: 'nowrap', overflow: 'hidden' },
      footer: { height: footerHeight, flexWrap: 'nowrap' }
    } as const;
  }, [fontScale, styles]);
}

const placeholderTitleWidths = ['88%', '69%', '93%'] as const;

export function TopicListPlaceholder({
  animating,
  label,
  fillHeight
}: {
  animating: boolean;
  label: string;
  fillHeight?: number;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  const rowHeight =
    styles.topicCardPressable.paddingTop +
    styles.topicCardPressable.paddingBottom +
    styles.topicCardPressable.gap * 2 +
    styles.placeholderTitleSlot.height +
    styles.placeholderTag.height +
    styles.placeholderAvatar.height +
    styles.topicListSeparator.height;
  const rowCount =
    fillHeight === undefined ? placeholderTitleWidths.length : Math.max(1, Math.ceil(fillHeight / rowHeight));
  return (
    <ContentLoadingPlaceholder animating={animating} label={label} style={styles.topicRowSurface}>
      {Array.from({ length: rowCount }, (_, index) => (
        <View key={index} style={styles.topicRowShell}>
          {index > 0 ? <View style={styles.topicListSeparator} /> : null}
          <View style={styles.topicCardPressable}>
            <View style={styles.placeholderTitleSlot}>
              <SkeletonBlock
                style={[
                  styles.placeholderTitle,
                  { width: placeholderTitleWidths[index % placeholderTitleWidths.length] }
                ]}
              />
            </View>
            <View style={styles.topicMetadata}>
              <SkeletonBlock style={[styles.placeholderTag, { width: 42 }]} />
              <SkeletonBlock style={[styles.placeholderTag, { width: 58 }]} />
              <SkeletonBlock style={[styles.placeholderTag, { width: 36 }]} />
            </View>
            <View style={styles.topicFooterRow}>
              <View style={styles.topicAuthorChip}>
                <SkeletonBlock style={styles.placeholderAvatar} />
                <SkeletonBlock style={[styles.placeholderByline, { width: '40%' }]} />
                <SkeletonBlock style={[styles.placeholderByline, { width: '20%' }]} />
              </View>
              <View style={styles.topicStatGroup}>
                <SkeletonBlock style={[styles.placeholderByline, { width: 30 }]} />
                <SkeletonBlock style={[styles.placeholderByline, { width: 30 }]} />
              </View>
            </View>
          </View>
        </View>
      ))}
    </ContentLoadingPlaceholder>
  );
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const { size: fontSize, text } = createUiTypography(settings);
  const badgeText = text(theme.muted, 11, 16);
  const statText = text(theme.muted, 12, 17);
  const readingFontFamily = fontFamilyValue(settings.fontFamily);
  const readingFontSize = createReaderFontSizer(settings);
  const { padding: densityPadding, gap: densityGap } = topicListSpacing[settings.listDensity];
  return StyleSheet.create({
    topicListSeparator: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line },
    placeholderTitleSlot: { height: readingFontSize(23), justifyContent: 'center' },
    placeholderTitle: { height: readingFontSize(14) },
    placeholderTag: { height: fontSize(16) },
    placeholderAvatar: {
      width: TOPIC_CARD_AVATAR_SIZE,
      height: TOPIC_CARD_AVATAR_SIZE,
      borderRadius: TOPIC_CARD_AVATAR_SIZE / 2
    },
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
    topicMetadata: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      columnGap: 8,
      rowGap: 4
    },
    topicCarouselMetadataItem: { flexShrink: 1 },
    topicSourceBadge: {
      ...badgeText,
      maxWidth: '100%',
      overflow: 'hidden',
      color: theme.ink,
      fontWeight: '600'
    },
    topicPinnedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: readerRadii.badge,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.08)
    },
    topicPinnedLabel: { color: theme.dark ? theme.primary : theme.primaryStrong },
    topicCategoryBadge: {
      ...badgeText,
      maxWidth: '100%',
      overflow: 'hidden',
      fontWeight: '500'
    },
    timeText: {
      ...statText,
      flexShrink: 0,
      maxWidth: '65%',
      fontVariant: ['tabular-nums']
    },
    cardTitle: {
      color: theme.ink,
      fontFamily: readingFontFamily,
      fontSize: readingFontSize(16),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: readingFontSize(23)
    },
    cardTitleRead: { color: theme.muted },
    unreadDot: {
      position: 'absolute',
      start: -(TOPIC_CARD_INSET + UNREAD_DOT_SIZE) / 2,
      width: UNREAD_DOT_SIZE,
      height: UNREAD_DOT_SIZE,
      borderRadius: UNREAD_DOT_SIZE / 2,
      backgroundColor: theme.primary
    },
    excerpt: {
      color: theme.muted,
      fontFamily: readingFontFamily,
      ...textSizeStyle(readingFontSize(13), readingFontSize(19))
    },
    highlightText: { color: theme.dark ? theme.primary : theme.primaryStrong, fontWeight: '700' },
    topicAccessBadge: {
      ...badgeText,
      maxWidth: '100%',
      overflow: 'hidden',
      color: theme.danger,
      fontWeight: '600',
      backgroundColor: alphaColor(theme.danger, theme.dark ? 0.16 : 0.08),
      borderColor: alphaColor(theme.danger, 0.34),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 8,
      paddingVertical: 3,
      textAlignVertical: 'center'
    },
    topicFooterRow: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      columnGap: 10,
      rowGap: 5
    },
    topicFooterActionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8,
      marginTop: densityGap,
      paddingHorizontal: TOPIC_CARD_INSET,
      paddingBottom: densityPadding
    },
    topicFooterPressable: { flex: 1, minWidth: 0, alignSelf: 'stretch', justifyContent: 'center' },
    topicAuthorChip: {
      // Keep space for the avatar and a short byline before moving the entire stats row below it.
      flexBasis: 76,
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 0,
      alignItems: 'center',
      flexDirection: 'row',
      gap: 7
    },
    topicAuthorTextGroup: { flex: 1, minWidth: 0, gap: 2 },
    topicByline: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
    topicAuthorName: {
      ...text(theme.muted, 13, 18),
      flexShrink: 1,
      minWidth: 0,
      fontWeight: '500'
    },
    topicDuplicateSources: statText,
    topicStatGroup: {
      flexShrink: 0,
      maxWidth: '100%',
      marginLeft: 'auto',
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10
    },
    topicCarouselStats: { maxWidth: '65%' },
    topicStatItem: { flexShrink: 1, minWidth: 0, alignItems: 'center', flexDirection: 'row', gap: 4 },
    topicStatIcon: { width: 14, height: 14 },
    topicStatText: {
      ...statText,
      flexShrink: 1,
      fontWeight: '400',
      fontVariant: ['tabular-nums']
    },
    topicTagPill: {
      maxWidth: '100%',
      alignItems: 'center',
      borderRadius: readerRadii.badge,
      justifyContent: 'center',
      paddingHorizontal: 7,
      paddingVertical: 2
    },
    topicTagText: { ...badgeText, fontWeight: '500', textAlignVertical: 'center' },
    topicTagMoreText: { ...badgeText, fontWeight: '600', textAlignVertical: 'center' }
  });
}
