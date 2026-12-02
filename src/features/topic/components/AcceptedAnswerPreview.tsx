import type { TopicStyles } from '../styles';
import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { CheckCircle, ChevronRight } from 'lucide-react-native';
import type { QuotedPostMetadata, Reply, Source } from '@/domain/forum/models';
import { formatDateTime } from '@/domain/forum/presentation';
import { quotedPostReferenceKey } from '@/domain/forum/quotedPosts';
import { type ReaderTheme } from '@/ui/theme/tokens';
import { Avatar } from '@/ui/avatar/Avatar';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';

export function AcceptedAnswerPreview({
  children,
  contentSource,
  expanded,
  floor,
  fullAnswerVisible,
  loading,
  onExpandedChange,
  onLoad,
  onReadMore,
  onRevealFull,
  quoteAuthorName,
  reply,
  styles,
  theme
}: {
  children?: ReactNode;
  contentSource: Source;
  expanded: boolean;
  floor: number;
  fullAnswerVisible: boolean;
  loading: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onLoad?: () => void;
  onReadMore?: () => void;
  onRevealFull?: () => void;
  quoteAuthorName: (quote: QuotedPostMetadata) => string;
  reply?: Reply;
  styles: TopicStyles;
  theme: ReaderTheme;
}) {
  const quotedPosts = reply?.quotedPosts || [];

  return (
    <View style={styles.topicAcceptedAnswer} testID="topic-accepted-answer">
      <Pressable
        accessibilityLabel={expanded ? '收起已采纳答案' : '展开已采纳答案'}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.topicAcceptedAnswerHeader}
        onPress={() => {
          onExpandedChange(!expanded);
        }}
      >
        <View style={styles.topicAcceptedAnswerHeaderLead}>
          <CheckCircle color={theme.primary} size={18} strokeWidth={2.2} />
          <Text style={styles.topicAcceptedAnswerTitle}>已采纳答案</Text>
        </View>
        <View style={styles.topicAcceptedAnswerToggle}>
          <Text style={styles.topicAcceptedAnswerToggleText}>{expanded ? '收起' : '展开'}</Text>
          <DisclosureChevron expanded={expanded} color={theme.primary} size={16} />
        </View>
      </Pressable>
      {expanded ? (
        <View style={styles.topicAcceptedAnswerBody}>
          {reply ? (
            <>
              <View style={styles.topicAcceptedAnswerAuthorRow}>
                <Avatar contentSource={contentSource} small name={reply.author} uri={reply.authorAvatar} />
                <View style={styles.topicAcceptedAnswerAuthorMeta}>
                  <Text style={styles.topicAcceptedAnswerAuthor} numberOfLines={1}>
                    {reply.author || '未知作者'}
                  </Text>
                  <Text style={styles.topicAcceptedAnswerTime}>
                    {formatDateTime(reply.createdAt)}
                    {floor ? ` · #${floor}` : ''}
                  </Text>
                </View>
              </View>
              {quotedPosts.length ? (
                <View style={styles.topicAcceptedAnswerPreview}>
                  <View style={styles.quoteStack}>
                    {quotedPosts.slice(0, 3).map((quote, index) => (
                      <View
                        key={`accepted-quote-${quotedPostReferenceKey(quote.reference)}-${index}`}
                        style={[styles.quoteBox, styles.replyQuoteBox]}
                      >
                        <View style={styles.quoteHeader}>
                          <View style={styles.quoteAuthorSummary}>
                            <View style={styles.quoteAuthorTextBlock}>
                              <Text style={styles.quoteAuthorText} numberOfLines={1}>
                                {quoteAuthorName(quote) || '引用内容'}
                              </Text>
                              <Text style={styles.replyMeta}>引用 #{quote.reference.postNumber}</Text>
                            </View>
                          </View>
                        </View>
                        {quote.preview ? <Text style={styles.quotePreviewText}>{quote.preview}</Text> : null}
                      </View>
                    ))}
                    {quotedPosts.length > 3 ? (
                      <Text style={styles.quotePreviewText}>另有 {quotedPosts.length - 3} 条引用</Text>
                    ) : null}
                  </View>
                </View>
              ) : null}
              {children}
            </>
          ) : (
            <View accessibilityLiveRegion="polite" style={styles.topicAcceptedAnswerAuthorMeta}>
              <Text style={styles.topicAcceptedAnswerAuthor}>
                {loading ? '正在读取解决方案' : '解决方案正文暂未载入'}
              </Text>
              <Text style={styles.topicAcceptedAnswerTime}>采纳答案位于第 {floor} 楼</Text>
            </View>
          )}
          {reply && floor && (onReadMore || onRevealFull) && !fullAnswerVisible ? (
            <Pressable
              accessibilityLabel={`查看完整解决方案，第 ${floor} 楼`}
              accessibilityRole="button"
              style={styles.topicAcceptedAnswerReadMore}
              onPress={() => {
                if (onReadMore) {
                  onReadMore();
                } else {
                  onRevealFull?.();
                }
              }}
            >
              <Text style={styles.topicAcceptedAnswerReadMoreText}>查看完整答案 · #{floor}</Text>
              <ChevronRight color={theme.primary} size={17} strokeWidth={2.2} />
            </Pressable>
          ) : !reply && onLoad ? (
            <Pressable
              accessibilityLabel={`读取已采纳答案，第 ${floor} 楼`}
              accessibilityRole="button"
              accessibilityState={{ busy: loading, disabled: loading }}
              disabled={loading}
              style={styles.topicAcceptedAnswerReadMore}
              onPress={onLoad}
            >
              <Text style={styles.topicAcceptedAnswerReadMoreText}>读取答案 · #{floor}</Text>
              {loading ? (
                <ActivityIndicator accessible={false} color={theme.primary} size={17} />
              ) : (
                <ChevronRight color={theme.primary} size={17} strokeWidth={2.2} />
              )}
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
