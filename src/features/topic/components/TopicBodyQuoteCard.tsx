import { Avatar } from '@/ui/avatar/Avatar';
import type {
  QuotedPostMetadata,
  ReplyLocationTarget,
  Source,
  Topic,
  TopicLocationTarget
} from '@/domain/forum/models';
import {
  referencedPostAuthorName,
  topicForQuotedPost,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { quoteSummary, type ReplyQuoteState } from '../model/replyListModel';
import type { TopicStyles } from '../styles';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { BusyIndicator } from '@/ui/controls/BusyIndicator';
import { type ReaderTheme } from '@/ui/theme/tokens';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';

type QuoteToggleProps = {
  expanded: boolean;
  loading: boolean;
  onToggle?: () => void;
  styles: TopicStyles;
  theme: ReaderTheme;
};

export function renderQuoteToggle({ expanded, loading, onToggle, styles, theme }: QuoteToggleProps) {
  if (!onToggle) return null;
  const label = expanded ? '收起' : '展开';
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ busy: loading, expanded }}
      style={styles.quotePanelState}
      onPress={onToggle}
    >
      <Text style={styles.quotePanelStateText}>{loading ? '读取中' : label}</Text>
      <View style={styles.quotePanelStateIcon}>
        {loading ? (
          <BusyIndicator accessible={false} size={14} color={theme.primary} />
        ) : (
          <DisclosureChevron expanded={expanded} color={theme.ink} size={16} />
        )}
      </View>
    </Pressable>
  );
}

export function TopicBodyQuoteCard({
  completeContentMountedExternally,
  expanded,
  header,
  loading,
  onToggle,
  preview,
  previewTestID,
  styles,
  testID,
  theme,
  title
}: QuoteToggleProps & {
  completeContentMountedExternally?: boolean;
  header: ReactNode;
  preview?: ReactNode;
  previewTestID?: string;
  testID?: string;
  title?: ReactNode;
}) {
  return (
    <View style={[styles.quoteBox, completeContentMountedExternally && styles.quoteRowTop]} testID={testID}>
      <View style={styles.quotePanelHeader}>
        <View style={styles.quoteAuthorSummary}>{header}</View>
        {renderQuoteToggle({ expanded, loading, onToggle, styles, theme })}
      </View>
      {title}
      {preview && !completeContentMountedExternally ? (
        <View style={[styles.quoteBody, styles.quotePanelBody]} testID={previewTestID}>
          {preview}
        </View>
      ) : null}
    </View>
  );
}

type QuoteContext = { source?: Source; topicId?: string; topicBaseUrl?: string };
type QuoteActions = {
  onLocateReply: (target: ReplyLocationTarget) => void;
  onOpenTopic: (topic: Topic, location?: TopicLocationTarget) => void;
};

export function quoteNavigation(
  quote: QuotedPostMetadata,
  { source, topicId, topicBaseUrl }: QuoteContext,
  { onLocateReply, onOpenTopic }: QuoteActions
) {
  const { reference } = quote;
  const sameTopic = reference.source === source && reference.topicId === topicId;
  const quotedTopic = sameTopic ? null : topicForQuotedPost(quote, topicBaseUrl);
  const target = { floor: reference.postNumber };
  const openReference = sameTopic
    ? () => onLocateReply(target)
    : quotedTopic
      ? () => onOpenTopic(quotedTopic, topicLocationForReply(reference.source, target))
      : undefined;
  return { sameTopic, quotedTopic, openReference };
}

export function OpeningQuote({
  instanceKey,
  quote,
  quotes,
  display,
  actions,
  onToggle
}: {
  instanceKey: string;
  quote: QuotedPostMetadata;
  quotes: ReplyQuoteState;
  display: QuoteContext & { styles: TopicStyles; theme: ReaderTheme };
  actions: QuoteActions;
  onToggle: (options: ToggleTopicBodyQuoteOptions) => void;
}) {
  const { styles, theme } = display;
  const { reference } = quote;
  const {
    expanded,
    quotedReply: quotedPost,
    loading
  } = quoteSummary(instanceKey, reference, quotes, display.source, display.topicId);
  const authorName = referencedPostAuthorName(quotedPost, quote.author?.label) || '引用内容';
  const { sameTopic, openReference } = quoteNavigation(quote, display, actions);
  return (
    <TopicBodyQuoteCard
      completeContentMountedExternally={expanded && Boolean(quotedPost)}
      expanded={expanded}
      header={
        <>
          <Avatar
            contentSource={reference.source}
            small
            name={authorName}
            uri={quote.author?.avatar || quotedPost?.authorAvatar}
          />
          <Pressable
            accessibilityLabel={`${authorName}，${
              sameTopic ? `定位引用回复，第 ${reference.postNumber} 楼` : `打开引用楼层，第 ${reference.postNumber} 楼`
            }`}
            accessibilityRole={openReference ? 'button' : undefined}
            disabled={!openReference}
            style={[styles.quoteAuthorTextBlock, styles.quoteTopicLink]}
            onPress={openReference}
          >
            <Text style={styles.quoteAuthorText} numberOfLines={1}>
              {authorName}
            </Text>
            <Text style={[styles.replyMeta, styles.quoteMeta]} numberOfLines={1}>
              引用 #{reference.postNumber}
              {quotedPost?.postType === 4 ? ' · 工作人员私语' : ''}
            </Text>
          </Pressable>
        </>
      }
      loading={loading}
      preview={quote.preview ? <Text style={styles.quotePreviewText}>{quote.preview}</Text> : undefined}
      previewTestID={`topic-quote-preview-${reference.topicId}-${reference.postNumber}`}
      styles={styles}
      testID={`topic-quote-${reference.topicId}-${reference.postNumber}`}
      theme={theme}
      title={
        quote.topicTitle ? (
          <Pressable
            accessibilityLabel={
              sameTopic
                ? `定位引用主题，${quote.topicTitle}，第 ${reference.postNumber} 楼`
                : `打开引用主题，${quote.topicTitle}`
            }
            accessibilityRole={openReference ? 'button' : undefined}
            disabled={!openReference}
            style={styles.quoteTopicLink}
            onPress={openReference}
          >
            <Text style={styles.quoteTopicLinkText} numberOfLines={2}>
              {quote.topicTitle}
            </Text>
          </Pressable>
        ) : undefined
      }
      onToggle={() => onToggle({ instanceKey, reference, quotedPost })}
    />
  );
}
