import { invisible } from '@/ui/theme/layout';
import type { TopicStyles } from '../styles';
import { memo } from 'react';
import { Pressable, Text, ToastAndroid, View } from 'react-native';
import { TopicCopySurface } from './TopicCopySurface';
import { useMappingHelper } from '@shopify/flash-list';
import { Image as ExpoImage } from 'expo-image';
import * as Clipboard from 'expo-clipboard';
import { CheckCircle, Heart, MessageCircle, Pencil, Smile, ThumbsUp, Trash2 } from 'lucide-react-native';
import type {
  Reply,
  ReplyLocationTarget,
  TopicLocationTarget,
  ReplyTargetAuthor,
  Source,
  Topic,
  TopicDetail,
  TopicPoll,
  UserReference
} from '@/domain/forum/models';
import { stripHtml } from '@/domain/forum/text';
import { forumContentRowPlainText, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { formatDateTime } from '@/domain/forum/presentation';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import {
  discourseReactionStats,
  linuxDoReactionStats,
  type DiscourseEmojiUrlMap,
  type DiscourseReactionStat
} from '@/domain/forum/discourseReactions';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import {
  quotedPostsForSource,
  referencedPostAuthorName,
  replyForQuotedPost,
  replyTargetPost,
  topicForQuotedPost,
  replyQuotedPostInstanceKey,
  type ToggleReplyQuoteOptions
} from '@/domain/forum/quotedPosts';
import { topicStatusBadgeColorStyle, type ReaderTheme } from '@/ui/theme/tokens';
import { Avatar } from '@/ui/avatar/Avatar';
import { normalizeUserReference, userFromReply, userReferenceFromUsername } from '@/domain/forum/userNavigation';
import { topicActionStateKey, type InteractionType } from '@/domain/forum/topicActionState';
import { TopicPolls, type TopicPollSelections } from './TopicPolls';
import { renderQuoteToggle } from './TopicBodyQuoteCard';
import { DetailActionButton } from './TopicActionBar';
import { canShowNodeSeekReactions, NodeSeekReactionButtons } from './NodeSeekPostInteractions';
import { LinuxDoBoostButton, LinuxDoBoosts, LinuxDoReactionButton } from './LinuxDoPostInteractions';
import { MemoizedTopicContentBlock } from './TopicContentBlock';
import { DiscoursePolicyPanel } from '@/ui/content/DiscoursePolicyPanel';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import {
  buildVirtualizedReplyItems,
  getReplyKey,
  replyQuoteSlots,
  type ReplyRenderableContent,
  type ReplyQuoteState,
  type ReplyRow
} from '../model/replyListModel';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import type { TopicActionDecisionFor } from '../actions/topicActionDecision';
import { TopicSplitDisclosureScope } from '../rendering/TopicSplitDisclosure';

type NodeSeekStat = { label: string; value: number };

function userFromReplyTarget(source: Source | undefined, author: ReplyTargetAuthor | undefined, displayName: string) {
  if (!source || !author) return null;
  if (author.id) {
    return normalizeUserReference({
      source,
      id: author.id,
      ...(author.username ? { username: author.username } : {}),
      displayName,
      url: author.url || ''
    });
  }
  return author.username ? userReferenceFromUsername(source, author.username, displayName) : null;
}

function visibleNodeSeekStat(label: string, value: number | undefined): NodeSeekStat | null {
  return typeof value === 'number' ? { label, value } : null;
}

function nodeSeekReactionStats(item: Pick<Reply | TopicDetail, 'upvoteCount' | 'likeCount' | 'dislikeCount'>) {
  return [
    visibleNodeSeekStat('点赞', item.upvoteCount),
    visibleNodeSeekStat('鸡腿', item.likeCount),
    visibleNodeSeekStat('反对', item.dislikeCount)
  ].filter((stat): stat is NodeSeekStat => Boolean(stat));
}

export function nodeSeekTopicReactionStats(
  item: Pick<TopicDetail, 'upvoteCount' | 'likeCount' | 'dislikeCount' | 'collectionCount'>
) {
  return [...nodeSeekReactionStats(item), visibleNodeSeekStat('收藏', item.collectionCount)].filter(
    (stat): stat is NodeSeekStat => Boolean(stat)
  );
}

export function NodeSeekStatPill({
  compact = false,
  label,
  styles,
  value
}: {
  compact?: boolean;
  label: string;
  styles: TopicStyles;
  value: number;
}) {
  return (
    <View style={[styles.nodeSeekStatPill, compact && styles.nodeSeekStatCompact]}>
      <Text style={styles.nodeSeekStatText}>
        <Text style={styles.nodeSeekStatLabel}>{label}</Text>
        <Text style={styles.nodeSeekStatValue}> {value}</Text>
      </Text>
    </View>
  );
}

export function DiscourseReactionPill({
  compact = false,
  contentSource,
  stat,
  styles
}: {
  compact?: boolean;
  contentSource: Source | null;
  stat: DiscourseReactionStat;
  styles: TopicStyles;
}) {
  const mediaContext = useForumMediaRequestContext(contentSource);
  const mediaSessionIdentity = mediaContext.sessionIdentity;
  const FallbackIcon = stat.id === 'heart' ? Heart : Smile;
  return (
    <View
      accessible
      accessibilityLabel={`${stat.label} ${stat.value}`}
      style={[styles.linuxDoReactionPill, compact && styles.linuxDoReactionPillCompact]}
    >
      {stat.imageUrl ? (
        <ExpoImage
          source={imageSourceFromUrl(stat.imageUrl, { mediaContext })}
          recyclingKey={`${mediaSessionIdentity}:${stat.imageUrl}`}
          style={styles.linuxDoReactionImage}
          contentFit="contain"
        />
      ) : stat.id === 'boost' && stat.label === '加电' ? (
        <Text style={styles.linuxDoReactionLabel} numberOfLines={1}>
          {stat.label}
        </Text>
      ) : (
        <FallbackIcon
          color={styles.linuxDoReactionLabel.color}
          size={styles.linuxDoReactionImage.width}
          accessible={false}
        />
      )}
      <Text style={styles.linuxDoReactionCount}>{stat.value}</Text>
    </View>
  );
}

function NodeSeekActionPlaceholder({ styles }: { styles: TopicStyles }) {
  return (
    <View
      pointerEvents="none"
      style={[styles.detailActionButton, styles.replyDetailActionButton, styles.replyCompactActionButton, invisible]}
    />
  );
}

function systemActionText(reply: Pick<Reply, 'actionCode' | 'contentHtml'>) {
  if (reply.actionCode === 'closed.enabled') {
    return '关闭了主题';
  }
  if (reply.actionCode === 'closed.disabled') {
    return '重新打开了主题';
  }
  const contentText = stripHtml(reply.contentHtml).trim();
  return contentText && (!reply.actionCode || !contentText.includes(reply.actionCode)) ? contentText : '更新了主题';
}

type ReplyDisplay = {
  contentWidth: number;
  copyScope?: string;
  discourseEmojiUrls?: DiscourseEmojiUrlMap;
  query: string;
  source?: Source;
  styles: TopicStyles;
  theme: ReaderTheme;
  topicAuthor?: string;
  topicBaseUrl?: string;
  topicId?: string;
  topicStateKey: string;
};

type ReplyActions = {
  actionBusy: boolean;
  decisionFor: TopicActionDecisionFor;
  onTogglePollSelection: (key: string, poll: TopicPoll, optionId: string) => void;
  onInteract: (type: InteractionType, commentId?: number) => void;
  onDeleteReply: (reply: Reply) => void;
  onEditReply: (reply: Reply) => void;
  onLocateReply: (target: ReplyLocationTarget) => void;
  onLockPoll?: (poll: TopicPoll) => void;
  onOpenTopic: (topic: Topic, location?: TopicLocationTarget) => void;
  onOpenUser: (user: UserReference) => void;
  onQuoteContentLayout?: (options: { contentToken: string; instanceKey: string }) => void;
  onReplyToFloor: (reply: Reply) => void;
  onVotePoll: (poll: TopicPoll, optionIds: string[]) => void;
  onSetPolicyAcceptance?: (policy: DiscoursePostPolicy, accepted: boolean) => void;
  onToggleReplyQuote: (options: ToggleReplyQuoteOptions) => void;
};

type ReplyItemProps = {
  row: ReplyRow;
  display: ReplyDisplay;
  actions: ReplyActions;
  quotes: ReplyQuoteState;
  isNew?: boolean;
  isTerminal?: boolean;
  pollSelections: TopicPollSelections;
  policySubmission?: TopicActionsController['policySubmissions'][string];
};

function copyReplyText({ row: { reply }, display: { source, topicId }, quotes: state }: ReplyItemProps) {
  const { expandedQuotes, loadedQuotedReplies, repliesByFloor } = state;
  const replyInstanceKey = getReplyKey(reply);
  const quotes = quotedPostsForSource(reply, source);
  const visibleQuoteText = (quote: (typeof quotes)[number]) => {
    const { reference, occurrence } = quote;
    if (!expandedQuotes[replyQuotedPostInstanceKey(replyInstanceKey, reference, occurrence)]) return '';
    const quotedReply = replyForQuotedPost(reference, source, topicId, repliesByFloor, loadedQuotedReplies);
    return quotedReply?.preparedContent ? stripHtml(quotedReply.contentHtml) : '';
  };
  const rows = reply.preparedContent
    ? requirePreparedForumContent(reply.preparedContent, reply.contentHtml).rows
    : undefined;
  let quoteIndex = 0;
  const text = rows?.some((row) => row.type === 'quote')
    ? rows.map((row) => {
        if (row.type === 'quote') {
          const quote = quotes[quoteIndex++] ?? row.quote;
          return visibleQuoteText(quote) || quote.preview || '';
        }
        return 'html' in row ? stripHtml(row.html) : forumContentRowPlainText(row);
      })
    : [...quotes.map(visibleQuoteText), stripHtml(reply.contentHtml)];
  const replyCopyText = text.filter(Boolean).join('\n');
  if (!replyCopyText) {
    return;
  }
  void Clipboard.setStringAsync(replyCopyText)
    .then(() => ToastAndroid.show('评论已复制', ToastAndroid.SHORT))
    .catch(() => ToastAndroid.show('复制失败', ToastAndroid.SHORT));
}

function renderReplyContent(props: ReplyItemProps, content: ReplyRenderableContent, part: 'body' | 'signature') {
  const {
    row,
    display: { contentWidth, copyScope, query, styles, topicStateKey }
  } = props;
  const quote = row.type === 'replyQuoteContent' ? row : undefined;
  const replyKey = getReplyKey(row.reply);
  const scopeKey = quote ? `reply-quote:${quote.instanceKey}` : `reply:${replyKey}:${part}`;
  const block = (
    <MemoizedTopicContentBlock
      contentWidth={Math.max(220, contentWidth - 42 - (quote ? 24 : 0))}
      query={part === 'signature' && content.type !== 'codeBlock' ? undefined : query}
      row={content}
      selectable={false}
      trimTrailingBlockSpacing={row.type === 'reply' || ('last' in row && row.last)}
    />
  );
  return (
    <TopicSplitDisclosureScope scopeKey={scopeKey}>
      {part === 'signature' ? (
        <View style={row.type === 'replySignatureContent' && !row.first ? undefined : styles.replySignature}>
          {block}
        </View>
      ) : (
        <TopicCopySurface
          ownerKey={JSON.stringify([copyScope, topicStateKey, replyKey])}
          style={quote ? undefined : styles.replyBody}
          onCopy={() => copyReplyText(props)}
        >
          {block}
        </TopicCopySurface>
      )}
    </TopicSplitDisclosureScope>
  );
}

function renderReplyTarget({
  row: { reply },
  actions: { onLocateReply, onOpenUser },
  display: { source, styles, topicId },
  quotes: { loadedQuotedReplies, repliesByFloor }
}: ReplyItemProps) {
  const replyTargetFloor = reply.replyTarget?.floor;
  const loadedReplyTarget = replyTargetPost(replyTargetFloor, source, topicId, repliesByFloor, loadedQuotedReplies);
  const targetAuthor = reply.replyTarget?.author;
  const sameAccount =
    !targetAuthor?.username || targetAuthor.username.toLowerCase() === loadedReplyTarget?.authorId?.toLowerCase();
  const replyTargetName =
    source === 'linuxdo' && sameAccount
      ? referencedPostAuthorName(loadedReplyTarget, targetAuthor?.name)
      : targetAuthor?.name || loadedReplyTarget?.author || '';
  const replyTargetUser =
    userFromReplyTarget(source, targetAuthor, replyTargetName) ||
    (loadedReplyTarget ? userFromReply(loadedReplyTarget, source) : null);
  if (!replyTargetName && !replyTargetFloor) return null;
  return (
    <View style={styles.replyTargetPill}>
      <Text style={styles.replyTargetText}>回复</Text>
      {replyTargetName ? (
        <Pressable
          accessibilityRole="link"
          disabled={!replyTargetUser}
          hitSlop={12}
          onPress={() => replyTargetUser && onOpenUser(replyTargetUser)}
        >
          <Text style={styles.replyTargetText}>@{replyTargetName.replace(/^@+/, '')}</Text>
        </Pressable>
      ) : null}
      {replyTargetName && replyTargetFloor ? <Text style={styles.replyTargetText}>·</Text> : null}
      {replyTargetFloor ? (
        <Pressable accessibilityRole="link" hitSlop={12} onPress={() => onLocateReply({ floor: replyTargetFloor })}>
          <Text style={styles.replyTargetText}>#{replyTargetFloor}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

type MappingKey = ReturnType<typeof useMappingHelper>['getMappingKey'];

function renderContentRow(props: ReplyItemProps, section: Extract<ReplyRow, { content: unknown }>) {
  const { reply, replyFloor } = section;
  const { actionBusy, decisionFor, onLockPoll, onQuoteContentLayout, onTogglePollSelection, onVotePoll } =
    props.actions;
  const { source, styles, theme } = props.display;
  const { pollSelections } = props;
  const quote = section.type === 'replyQuoteContent' ? section : undefined;
  const signature = section.type === 'replySignatureContent';
  const content =
    section.content.type === 'poll' ? (
      <TopicPolls
        actionBusy={actionBusy}
        decisionFor={quote ? undefined : decisionFor}
        embeddedInArticle={Boolean(quote)}
        keyPrefix={
          quote
            ? `quote-${replyFloor}-${quote.reference.topicId}-${quote.reference.postNumber}`
            : `reply-${reply.floor ?? reply.commentId ?? replyFloor}`
        }
        onLockPoll={quote ? undefined : onLockPoll}
        onTogglePollSelection={onTogglePollSelection}
        onVotePoll={onVotePoll}
        pollSelections={pollSelections}
        polls={[section.content.poll]}
        source={quote ? quote.reference.source : source}
        styles={styles}
        theme={theme}
      />
    ) : (
      renderReplyContent(props, section.content, signature ? 'signature' : 'body')
    );
  if (!quote) {
    return (
      <View
        style={[styles.replyCard, styles.replyCardMiddle]}
        testID={`reply-${signature ? 'signature' : 'content'}-row-${section.key}`}
      >
        <View style={styles.replyContentArea}>
          {section.content.type === 'poll' ? <View style={styles.replyBody}>{content}</View> : content}
        </View>
      </View>
    );
  }
  const bodyStyle = quote.first ? [styles.quoteBody, styles.quotePanelBody, styles.replyQuotePanelBody] : undefined;
  return (
    <View
      style={[styles.replyCard, styles.replyCardMiddle]}
      testID={quote.measureForMaterialization ? `reply-quote-materialization-${quote.key}` : undefined}
      onLayout={
        quote.measureForMaterialization && onQuoteContentLayout
          ? () =>
              onQuoteContentLayout({
                contentToken: quote.contentToken,
                instanceKey: quote.instanceKey
              })
          : undefined
      }
    >
      <View style={styles.replyContentArea}>
        <View
          style={[
            styles.quoteBox,
            styles.replyQuoteBox,
            quote.last ? styles.quoteRowBottom : styles.quoteRowContinuation
          ]}
          testID={
            quote.first
              ? `reply-quote-complete-${replyFloor}-${quote.reference.topicId}-${quote.reference.postNumber}`
              : undefined
          }
        >
          <View style={bodyStyle}>{content}</View>
        </View>
      </View>
    </View>
  );
}

function renderReplyHeader({
  row: { reply },
  actions: { onOpenUser, onLocateReply },
  display: { source, styles, theme, topicAuthor },
  isNew
}: ReplyItemProps) {
  const replyUser = userFromReply(reply, source);
  const isTopicAuthorReply = Boolean(
    reply.isOp || (source === 'v2ex' && topicAuthor && reply.author && reply.author === topicAuthor)
  );
  const badge = (label: string, tone: Parameters<typeof topicStatusBadgeColorStyle>[0]) => (
    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle(tone, theme)]}>{label}</Text>
  );
  return (
    <>
      {reply.acceptedAnswer ? (
        <View accessible accessibilityLabel="已采纳的解决方案" style={styles.replyAcceptedNotice}>
          <CheckCircle color={theme.primary} size={16} strokeWidth={2.2} />
          <Text style={styles.replyAcceptedNoticeText}>已解决</Text>
        </View>
      ) : null}
      <View style={styles.replyHead}>
        <Pressable
          accessibilityRole="link"
          disabled={!replyUser}
          style={styles.replyAuthorLink}
          onPress={() => replyUser && onOpenUser(replyUser)}
        >
          <Avatar contentSource={source || null} small name={reply.author} uri={reply.authorAvatar} />
          <View style={styles.replyAuthorBlock}>
            <View style={styles.replyAuthorNameRow}>
              <Text style={styles.replyAuthor} numberOfLines={1}>
                {reply.author || '未知作者'}
              </Text>
              {reply.authorLevelLabel ? (
                <Text
                  style={[styles.replyContextBadge, topicStatusBadgeColorStyle('neutral', theme)]}
                  numberOfLines={1}
                >
                  {reply.authorLevelLabel}
                </Text>
              ) : null}
              {isTopicAuthorReply ? <Text style={styles.replyOpBadge}>OP</Text> : null}
              {reply.hot ? badge('热门', 'warning') : null}
              {reply.pinned ? badge('置顶', 'accent') : null}
              {reply.wiki ? badge('Wiki', 'info') : null}
              {reply.postType === 4 ? badge('工作人员私语', 'warning') : null}
              {reply.hidden ? badge('已隐藏', 'danger') : null}
              {reply.folded ? badge('已折叠', 'warning') : null}
              {reply.siteExtension?.needsApproval ? badge('待审批', 'warning') : null}
            </View>
            <Text style={styles.replyTime}>{formatDateTime(reply.createdAt)}</Text>
          </View>
        </Pressable>
        <Pressable
          accessibilityRole="link"
          disabled={!reply.floor}
          hitSlop={12}
          style={styles.replyFloorBadge}
          onPress={() => reply.floor && onLocateReply({ floor: reply.floor })}
        >
          <Text style={styles.replyFloorText}>#{reply.floor ?? '-'}</Text>
        </Pressable>
        {isNew ? <Text style={styles.replyNewBadge}>新增</Text> : null}
      </View>
    </>
  );
}

function renderReplyQuotes(props: ReplyItemProps, getMappingKey: MappingKey) {
  const { row: section } = props;
  const { reply, replyFloor } = section;
  const { source, styles, theme, topicBaseUrl, topicId } = props.display;
  const { onOpenTopic, onOpenUser, onLocateReply, onToggleReplyQuote } = props.actions;
  const { expandedQuotes, loadedQuotedReplies, loadingQuotedFloors, repliesByFloor } = props.quotes;
  const summary = section.type === 'replyQuoteSummary' ? section : undefined;
  const replyQuotes = summary ? [summary] : replyQuoteSlots(reply, source);
  if (!replyQuotes.length) return null;
  const replyInstanceKey = getReplyKey(reply);
  return (
    <View style={styles.quoteStack}>
      {replyQuotes.map(({ quote, key }, index) => {
        const { reference } = quote;
        const quotedReply = summary
          ? summary.quotedReply
          : replyForQuotedPost(reference, source, topicId, repliesByFloor, loadedQuotedReplies);
        const quotedAuthorName = referencedPostAuthorName(quotedReply, quote.author?.label) || '未知作者';
        const quotedUser =
          (quotedReply && userFromReply(quotedReply, reference.source)) ||
          (quote.author?.username
            ? userReferenceFromUsername(reference.source, quote.author.username, quotedAuthorName)
            : null);
        const openQuotedAuthor = () => {
          if (quotedUser) onOpenUser({ ...quotedUser, displayName: quotedAuthorName });
        };
        const sameTopic = reference.source === source && reference.topicId === topicId;
        const quotedTopic = !sameTopic ? topicForQuotedPost(quote, topicBaseUrl) : null;
        const openReference = () => {
          if (quotedTopic)
            onOpenTopic(quotedTopic, topicLocationForReply(reference.source, { floor: reference.postNumber }));
          else if (sameTopic) onLocateReply({ floor: reference.postNumber });
        };
        const expanded = summary?.expanded ?? Boolean(expandedQuotes[key]);
        const loading = summary?.loading ?? Boolean(loadingQuotedFloors[key]);
        const hasVirtualContent = summary?.hasContent ?? false;
        return (
          <View
            key={getMappingKey(key, index)}
            style={[styles.quoteBox, styles.replyQuoteBox, hasVirtualContent && styles.quoteRowTop]}
            testID={`reply-quote-${replyFloor}-${reference.topicId}-${reference.postNumber}`}
          >
            <View style={styles.quoteHeader}>
              <View style={styles.quoteAuthorSummary}>
                <Pressable accessibilityRole="link" disabled={!quotedUser} hitSlop={12} onPress={openQuotedAuthor}>
                  <Avatar
                    contentSource={reference.source}
                    small
                    name={quotedAuthorName}
                    uri={quote.author?.avatar || quotedReply?.authorAvatar}
                  />
                </Pressable>
                <View style={styles.quoteAuthorTextBlock}>
                  <Pressable accessibilityRole="link" disabled={!quotedUser} hitSlop={8} onPress={openQuotedAuthor}>
                    <Text style={styles.quoteAuthorText} numberOfLines={1}>
                      {quotedAuthorName}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="link"
                    hitSlop={8}
                    disabled={!sameTopic && !quotedTopic}
                    onPress={openReference}
                  >
                    <Text style={[styles.replyMeta, styles.quoteMeta]}>
                      引用 #{reference.postNumber}
                      {quotedReply?.postType === 4 ? ' · 工作人员私语' : ''}
                    </Text>
                  </Pressable>
                </View>
              </View>
              {renderQuoteToggle({
                expanded,
                loading,
                styles,
                theme,
                onToggle: () =>
                  onToggleReplyQuote({
                    replyKey: replyInstanceKey,
                    reference,
                    ...(quote.occurrence && { occurrence: quote.occurrence }),
                    quotedReply
                  })
              })}
            </View>
            {quotedTopic ? (
              <Pressable accessibilityRole="link" style={styles.quoteTopicLink} onPress={openReference}>
                <Text style={styles.quoteTopicLinkText} numberOfLines={2}>
                  {quotedTopic.title}
                </Text>
              </Pressable>
            ) : null}
            {quote.preview && !hasVirtualContent ? (
              <Text
                style={styles.quotePreviewText}
                testID={`reply-quote-preview-${replyFloor}-${reference.topicId}-${reference.postNumber}`}
              >
                {quote.preview}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function renderReplyInteractions(props: ReplyItemProps, getMappingKey: MappingKey) {
  const { reply } = props.row;
  const { source, styles, theme, topicStateKey, discourseEmojiUrls } = props.display;
  const { actionBusy, decisionFor, onDeleteReply, onEditReply, onInteract, onReplyToFloor } = props.actions;
  if (source !== 'nodeseek' && source !== 'yaohuo' && !isDiscourseSource(source)) return null;
  const canReply =
    reply.postType !== 4 &&
    decisionFor({ action: 'reply', reply }).allowed &&
    (source !== 'yaohuo' || Boolean(reply.floor && reply.authorId));
  const canEdit = source !== 'yaohuo' && decisionFor({ action: 'edit', reply }).allowed;
  const interactionDecision = (interaction: InteractionType) =>
    decisionFor({
      action: 'like',
      ...(reply.commentId && topicStateKey
        ? {
            actionKey: topicActionStateKey({
              topicKey: topicStateKey,
              targetId: reply.commentId,
              action: interaction
            })
          }
        : {}),
      interaction,
      reply,
      target: reply
    });

  const common = { alignStart: true, compact: source === 'nodeseek', disabled: actionBusy, styles, theme };
  const replyButton = canReply ? (
    <DetailActionButton
      {...common}
      accessibilityLabel="回复"
      icon={MessageCircle}
      label="回复"
      onPress={() => onReplyToFloor(reply)}
    />
  ) : null;
  const editButton = canEdit ? (
    <DetailActionButton
      {...common}
      accessibilityLabel="编辑回复"
      icon={Pencil}
      label="编辑"
      onPress={() => onEditReply(reply)}
    />
  ) : null;

  if (source === 'nodeseek') {
    const upvote = interactionDecision('upvote');
    const like = interactionDecision('like');
    const dislike = interactionDecision('dislike');
    const interactive = canShowNodeSeekReactions(upvote, like, dislike);
    const stats = interactive ? [] : nodeSeekReactionStats(reply);
    // The second of the four fixed slots is either edit or upvote.
    const placeholder = <NodeSeekActionPlaceholder styles={styles} />;
    return (
      <>
        {stats.length ? (
          <View style={styles.replyStatRail}>
            {stats.map((stat, index) => (
              <NodeSeekStatPill
                compact
                key={getMappingKey(stat.label, index)}
                label={stat.label}
                value={stat.value}
                styles={styles}
              />
            ))}
          </View>
        ) : null}
        {canReply || canEdit || interactive ? (
          <View style={styles.replyActionRow}>
            {replyButton ?? placeholder}
            {editButton ?? (interactive ? null : placeholder)}
            {interactive ? (
              <NodeSeekReactionButtons
                compact
                post={reply}
                upvote={canEdit ? undefined : upvote}
                like={like}
                dislike={dislike}
                actionBusy={actionBusy}
                onInteract={onInteract}
                styles={styles}
                theme={theme}
              />
            ) : (
              <>
                {placeholder}
                {placeholder}
              </>
            )}
          </View>
        ) : null}
      </>
    );
  }

  const deleteButton = decisionFor({ action: 'delete', reply }).allowed ? (
    <DetailActionButton
      {...common}
      accessibilityLabel="删除回复"
      icon={Trash2}
      label="删除"
      onPress={() => onDeleteReply(reply)}
    />
  ) : null;
  if (source === 'yaohuo') {
    return replyButton || deleteButton ? (
      <View style={styles.replyActionRow}>
        {replyButton}
        {deleteButton}
      </View>
    ) : null;
  }

  const likeDecision = interactionDecision('like');
  const canLike = likeDecision.allowed || likeDecision.reason === 'pending';
  const stats =
    source === 'linuxdo'
      ? linuxDoReactionStats(reply, discourseEmojiUrls)
      : discourseReactionStats(reply, discourseEmojiUrls);
  return (
    <>
      {stats.length ? (
        <View style={styles.replyStatRail}>
          {stats.map((stat, index) => (
            <DiscourseReactionPill
              compact
              contentSource={source}
              key={getMappingKey(stat.id, index)}
              stat={stat}
              styles={styles}
            />
          ))}
        </View>
      ) : null}

      {replyButton || editButton || deleteButton || canLike || reply.siteExtension?.canBoost ? (
        <View style={styles.replyActionRow}>
          {replyButton}
          {editButton}
          {canLike ? (
            <LinuxDoReactionButton
              post={reply}
              alignStart
              active={Boolean(reply.liked)}
              tone="success"
              accessibilityLabel={reply.liked ? '取消赞' : '点赞'}
              icon={ThumbsUp}
              label="赞"
              pending={likeDecision.reason === 'pending'}
              styles={styles}
              theme={theme}
              disabled={actionBusy || !likeDecision.allowed}
              onPress={() => onInteract('like', reply.commentId)}
            />
          ) : null}
          <LinuxDoBoostButton post={reply} alignStart styles={styles} theme={theme} disabled={actionBusy} />
          {deleteButton}
        </View>
      ) : null}
      {source === 'linuxdo' ? <LinuxDoBoosts post={reply} /> : null}
    </>
  );
}

export function ReplyItem(props: ReplyItemProps) {
  const { row: section, quotes, isNew, isTerminal, policySubmission } = props;
  const { reply } = section;
  const { source, styles, topicId } = props.display;
  const { getMappingKey } = useMappingHelper();
  if ('content' in section) return renderContentRow(props, section);
  if (
    section.type === 'reply' &&
    source &&
    reply.quotedPosts?.length &&
    reply.preparedContent &&
    requirePreparedForumContent(reply.preparedContent, reply.contentHtml).rows.some((row) => row.type === 'quote')
  ) {
    const sections = buildVirtualizedReplyItems({
      ...quotes,
      replies: [reply],
      source,
      topicId,
      materializeAllQuotes: true
    });
    return (
      <>{sections.map((row) => (row.type !== 'reply' ? <ReplyItem {...props} key={row.key} row={row} /> : null))}</>
    );
  }
  if (reply.systemAction) {
    const actionText = systemActionText(reply);
    const author = reply.author || '系统';
    const createdAt = formatDateTime(reply.createdAt);
    return (
      <View
        accessible
        accessibilityLabel={`系统事件，${author} 于 ${createdAt} ${actionText}`}
        style={[styles.replyCard, styles.replyHead, styles.replySystemEvent, isTerminal && styles.replyCardTerminal]}
      >
        <Avatar contentSource={source || null} small name={author} uri={reply.authorAvatar} />
        <View style={styles.replyAuthorBlock}>
          <View style={styles.replyAuthorNameRow}>
            <Text style={styles.replyAuthor} numberOfLines={1}>
              {author}
            </Text>
            <Text style={styles.replySystemEventText}>{actionText}</Text>
          </View>
          <Text style={styles.replyTime}>{createdAt}</Text>
        </View>
        {isNew ? <Text style={styles.replyNewBadge}>新增</Text> : null}
      </View>
    );
  }

  const { actionBusy, decisionFor, onSetPolicyAcceptance } = props.actions;
  const showStart = section.type === 'reply' || section.type === 'replyStart';
  const showTail = section.type === 'reply' || section.type === 'replyEnd';
  const target = showStart && reply.replyTarget ? renderReplyTarget(props) : null;
  const quoteStack =
    section.type === 'replyQuoteSummary' || (section.type === 'reply' && reply.quotedPosts?.length)
      ? renderReplyQuotes(props, getMappingKey)
      : null;
  const policy = showTail && source === 'linuxdo' ? reply.policy : undefined;
  return (
    <View
      testID={isTerminal ? 'terminal-reply' : undefined}
      style={[
        styles.replyCard,
        section.type === 'replyStart' && styles.replyCardStart,
        section.type === 'replyQuoteSummary' && styles.replyCardMiddle,
        section.type === 'replyEnd' && styles.replyCardEnd,
        isTerminal && styles.replyCardTerminal
      ]}
    >
      {showStart ? renderReplyHeader(props) : null}
      {target || quoteStack || showTail ? (
        <View style={styles.replyContentArea} testID="reply-content-area">
          {target}
          {quoteStack}
          {showTail ? (
            <>
              {section.type === 'reply' && section.bodyContent
                ? renderReplyContent(props, section.bodyContent, 'body')
                : null}
              {section.type === 'reply' && section.signatureContent
                ? renderReplyContent(props, section.signatureContent, 'signature')
                : null}
              {source === 'v2ex' && typeof reply.thanksCount === 'number' && reply.thanksCount > 0 ? (
                <Text style={styles.replyThanksText}>{reply.thanksCount} 感谢</Text>
              ) : null}
              {policy && onSetPolicyAcceptance ? (
                <DiscoursePolicyPanel
                  policy={policy}
                  busy={actionBusy}
                  disabled={!decisionFor({ action: 'policy' }).allowed || Boolean(policySubmission)}
                  status={policySubmission ? '请刷新公告核对阅读状态' : undefined}
                  onSetAcceptance={(accepted) => onSetPolicyAcceptance(policy, accepted)}
                />
              ) : null}
              {renderReplyInteractions(props, getMappingKey)}
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function sameReplyRow(previous: ReplyRow, next: ReplyRow) {
  if (previous === next) return true;
  if (
    previous.type !== next.type ||
    previous.key !== next.key ||
    previous.reply !== next.reply ||
    previous.replyFloor !== next.replyFloor
  )
    return false;
  if (previous.type === 'reply' && next.type === 'reply') {
    return previous.bodyContent === next.bodyContent && previous.signatureContent === next.signatureContent;
  }
  if (previous.type === 'replyQuoteSummary' && next.type === 'replyQuoteSummary') {
    return (
      previous.quote === next.quote &&
      previous.quotedReply === next.quotedReply &&
      previous.expanded === next.expanded &&
      previous.loading === next.loading &&
      previous.hasContent === next.hasContent
    );
  }
  if ('content' in previous && 'content' in next) {
    if (previous.first !== next.first || previous.last !== next.last || previous.content !== next.content) return false;
    if (previous.type === 'replyQuoteContent' && next.type === 'replyQuoteContent') {
      return (
        previous.instanceKey === next.instanceKey &&
        previous.reference === next.reference &&
        previous.contentToken === next.contentToken &&
        previous.measureForMaterialization === next.measureForMaterialization
      );
    }
  }
  return true;
}

export const MemoizedReplyItem = memo(ReplyItem, (previous, next) => {
  if (
    previous.actions !== next.actions ||
    previous.display !== next.display ||
    previous.isNew !== next.isNew ||
    previous.isTerminal !== next.isTerminal ||
    previous.policySubmission !== next.policySubmission ||
    !sameReplyRow(previous.row, next.row)
  )
    return false;

  const {
    row,
    display: { source, topicId },
    quotes
  } = next;
  // The tail and signature have no quote dependencies. The summary already contains its resolved post and state.
  if (row.type === 'replyEnd' || row.type === 'replySignatureContent' || row.type === 'replyQuoteSummary') return true;
  if (row.type !== 'replyStart' && row.type !== 'reply' && row.content.type === 'poll') {
    return previous.pollSelections === next.pollSelections;
  }
  const { reply } = row;
  if (row.type === 'reply' && reply.quotedPosts?.length && previous.pollSelections !== next.pollSelections)
    return false;
  const before = previous.quotes;
  if (before === quotes) return true;
  const samePosts =
    before.repliesByFloor === quotes.repliesByFloor && before.loadedQuotedReplies === quotes.loadedQuotedReplies;
  const floor = reply.replyTarget?.floor;
  if (
    (row.type === 'replyStart' || row.type === 'reply') &&
    !samePosts &&
    floor &&
    replyTargetPost(floor, source, topicId, before.repliesByFloor, before.loadedQuotedReplies) !==
      replyTargetPost(floor, source, topicId, quotes.repliesByFloor, quotes.loadedQuotedReplies)
  )
    return false;

  // A long press on any body row copies the whole reply with its currently expanded excerpts.
  if (row.type === 'replyStart' || !reply.quotedPosts?.length) return true;
  const sameQuoteState =
    before.expandedQuotes === quotes.expandedQuotes &&
    (row.type !== 'reply' || before.loadingQuotedFloors === quotes.loadingQuotedFloors);
  if (samePosts && sameQuoteState) return true;
  for (const { key, quote } of replyQuoteSlots(reply, source)) {
    if (
      Boolean(before.expandedQuotes[key]) !== Boolean(quotes.expandedQuotes[key]) ||
      (row.type === 'reply' && Boolean(before.loadingQuotedFloors[key]) !== Boolean(quotes.loadingQuotedFloors[key]))
    )
      return false;
    if (
      !samePosts &&
      replyForQuotedPost(quote.reference, source, topicId, before.repliesByFloor, before.loadedQuotedReplies) !==
        replyForQuotedPost(quote.reference, source, topicId, quotes.repliesByFloor, quotes.loadedQuotedReplies)
    )
      return false;
  }

  return true;
});
