import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { CheckCircle, ChevronRight } from 'lucide-react-native';
import type { QuotedPostMetadata, ReplyLocationTarget, TopicDetail } from '@/domain/forum/models';
import { formatDateTime } from '@/domain/forum/presentation';
import { quotedPostReferenceKey, referencedPostAuthorName, replyForQuotedPost } from '@/domain/forum/quotedPosts';
import { Avatar } from '@/ui/avatar/Avatar';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { replyBodyCopyText, type ReplyQuoteState } from '../model/replyListModel';
import { ACCEPTED_ANSWER_QUOTE_LIMIT } from '../model/topicListModel';
import { createTopicStyles } from '../styles';
import type { useTopicAcceptedAnswer } from '../useTopicAcceptedAnswer';
import { copyReplyToClipboard, TopicCopySurface } from './TopicCopySurface';

export function AcceptedAnswerPreview({
  answer,
  children,
  fullAnswerVisible,
  onLocateReply,
  quotes,
  topic
}: {
  answer: NonNullable<ReturnType<typeof useTopicAcceptedAnswer>['answer']>;
  children?: ReactNode;
  fullAnswerVisible: boolean;
  onLocateReply: (target: ReplyLocationTarget) => void;
  quotes: Pick<ReplyQuoteState, 'repliesByFloor' | 'loadedQuotedReplies'>;
  topic: Pick<TopicDetail, 'source' | 'id'>;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const { expanded, floor, loadedTarget, loading, reply } = answer;
  const quotedPosts = reply?.quotedPosts || [];
  const quoteAuthorName = (quote: QuotedPostMetadata) =>
    referencedPostAuthorName(
      replyForQuotedPost(quote.reference, topic.source, topic.id, quotes.repliesByFloor, quotes.loadedQuotedReplies),
      quote.author?.label
    );

  return (
    <View style={styles.topicAcceptedAnswer} testID="topic-accepted-answer">
      <Pressable
        accessibilityLabel={expanded ? '收起已采纳答案' : '展开已采纳答案'}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.topicAcceptedAnswerHeader}
        onPress={() => answer.expand(!expanded)}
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
                <Avatar contentSource={topic.source} small name={reply.author} uri={reply.authorAvatar} />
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
                    {quotedPosts.slice(0, ACCEPTED_ANSWER_QUOTE_LIMIT).map((quote, index) => (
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
                    {quotedPosts.length > ACCEPTED_ANSWER_QUOTE_LIMIT ? (
                      <Text style={styles.quotePreviewText}>
                        另有 {quotedPosts.length - ACCEPTED_ANSWER_QUOTE_LIMIT} 条引用
                      </Text>
                    ) : null}
                  </View>
                </View>
              ) : null}
              {children ? (
                <TopicCopySurface
                  ownerKey={answer.viewKey}
                  onCopy={() => copyReplyToClipboard(replyBodyCopyText(reply))}
                >
                  {children}
                </TopicCopySurface>
              ) : null}
            </>
          ) : (
            <View accessibilityLiveRegion="polite" style={styles.topicAcceptedAnswerAuthorMeta}>
              <Text style={styles.topicAcceptedAnswerAuthor}>
                {loading ? '正在读取解决方案' : '解决方案正文暂未载入'}
              </Text>
              <Text style={styles.topicAcceptedAnswerTime}>采纳答案位于第 {floor} 楼</Text>
            </View>
          )}
          {reply && floor && !fullAnswerVisible ? (
            <Pressable
              accessibilityLabel={`查看完整解决方案，第 ${floor} 楼`}
              accessibilityRole="button"
              style={styles.topicAcceptedAnswerReadMore}
              onPress={loadedTarget ? () => onLocateReply(loadedTarget) : answer.revealFull}
            >
              <Text style={styles.topicAcceptedAnswerReadMoreText}>查看完整答案 · #{floor}</Text>
              <ChevronRight color={theme.primary} size={17} strokeWidth={2.2} />
            </Pressable>
          ) : !reply ? (
            <Pressable
              accessibilityLabel={`读取已采纳答案，第 ${floor} 楼`}
              accessibilityRole="button"
              accessibilityState={{ busy: loading, disabled: loading }}
              disabled={loading}
              style={styles.topicAcceptedAnswerReadMore}
              onPress={answer.load}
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
