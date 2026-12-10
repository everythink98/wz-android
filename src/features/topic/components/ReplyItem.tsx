import type { TopicStyles } from '../styles';
import { memo, useCallback, useMemo, type ComponentProps } from 'react';
import { Pressable, Text, ToastAndroid, View } from 'react-native';
import { ActivityIndicator } from 'react-native-paper';
import { TopicCopySurface } from './TopicCopySurface';
import { useMappingHelper } from '@shopify/flash-list';
import { Image as ExpoImage } from 'expo-image';
import * as Clipboard from 'expo-clipboard';
import {
  CheckCircle,
  Drumstick,
  Heart,
  MessageCircle,
  Pencil,
  Smile,
  ThumbsDown,
  ThumbsUp,
  Trash2
} from 'lucide-react-native';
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
import { highlightHtml } from '@/ui/text/highlight';
import { stripHtml } from '@/domain/forum/text';
import { forumContentRowPlainText, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { formatDateTime } from '@/domain/forum/presentation';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import {
  discourseReactionStats,
  type DiscourseEmojiUrlMap,
  type DiscourseReactionStat
} from '@/domain/forum/discourseReactions';
import { linuxDoReactionStats } from '@/domain/forum/discourseReactions';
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
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';
import { Avatar } from '@/ui/avatar/Avatar';
import { normalizeUserReference, userFromReply, userReferenceFromUsername } from '@/domain/forum/userNavigation';
import { topicActionStateKey, type InteractionType } from '@/domain/forum/topicActionState';
import { TopicPolls, type TopicPollSelections } from './TopicPolls';
import { DetailActionButton } from './TopicActionBar';
import { LinuxDoBoostButton, LinuxDoBoosts, LinuxDoReactionButton } from './LinuxDoPostInteractions';
import { MemoizedTopicContentBlock } from './TopicContentBlock';
import { DiscoursePolicyPanel } from '@/ui/content/DiscoursePolicyPanel';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import {
  buildVirtualizedReplyItems,
  getReplyKey,
  type ReplyRenderableContent,
  type TopicReplyListItem
} from '../model/replyListModel';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import type { TopicActionDecisionFor } from '../actions/topicActionDecision';
import { TopicSplitDisclosureScope } from '../rendering/TopicSplitDisclosure';

type NodeSeekStat = { label: string; value: number };
type ReplyItemSection = Extract<
  TopicReplyListItem,
  {
    type:
      'replyStart' | 'replyQuoteSummary' | 'replyQuoteContent' | 'replyContent' | 'replySignatureContent' | 'replyEnd';
  }
>;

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
      style={[
        styles.detailActionButton,
        styles.replyDetailActionButton,
        styles.replyCompactActionButton,
        { opacity: 0 }
      ]}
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

export function ReplyItem(props: ComponentProps<typeof ReplyItemPart>) {
  if (
    !props.section &&
    props.source &&
    props.reply.quotedPosts?.length &&
    props.reply.preparedContent &&
    requirePreparedForumContent(props.reply.preparedContent, props.reply.contentHtml).rows.some(
      (row) => row.type === 'quote'
    )
  ) {
    const sections = buildVirtualizedReplyItems({
      ...props,
      replies: [props.reply],
      source: props.source,
      topicId: props.topicId,
      materializeAllQuotes: true
    });
    return (
      <>
        {sections.map((section) =>
          'reply' in section && section.type !== 'reply' ? (
            <ReplyItemPart {...props} key={section.key} section={section} />
          ) : null
        )}
      </>
    );
  }
  return <ReplyItemPart {...props} />;
}

function ReplyItemPart({
  actionBusy,
  bodyContent,
  decisionFor,
  contentWidth,
  expandedQuotes,
  isNew,
  isTerminal,
  loadedQuotedReplies,
  loadingQuotedFloors,
  discourseEmojiUrls,
  onTogglePollSelection,
  pollSelections,
  query,
  reply,
  replyFloor,
  repliesByFloor,
  section,
  signatureContent,
  source,
  styles,
  theme,
  topicAuthor,
  topicBaseUrl,
  topicId,
  topicStateKey,
  copyScope,
  onInteract,
  onDeleteReply,
  onEditReply,
  onLocateReply,
  onLockPoll,
  onOpenTopic,
  onOpenUser,
  onQuoteContentLayout,
  onReplyToFloor,
  onVotePoll,
  onSetPolicyAcceptance,
  policySubmission,
  onToggleReplyQuote
}: {
  actionBusy: boolean;
  bodyContent?: ReplyRenderableContent;
  decisionFor: TopicActionDecisionFor;
  contentWidth: number;
  expandedQuotes: Record<string, boolean>;
  discourseEmojiUrls?: DiscourseEmojiUrlMap;
  isNew?: boolean;
  isTerminal?: boolean;
  loadedQuotedReplies: Record<string, Reply>;
  loadingQuotedFloors: Record<string, boolean>;
  onTogglePollSelection: (key: string, poll: TopicPoll, optionId: string) => void;
  pollSelections: TopicPollSelections;
  query: string;
  reply: Reply;
  replyFloor: number;
  repliesByFloor: Map<number, Reply>;
  section?: ReplyItemSection;
  signatureContent?: ReplyRenderableContent;
  source?: Source;
  styles: TopicStyles;
  theme: ReaderTheme;
  topicAuthor?: string;
  topicBaseUrl?: string;
  topicId?: string;
  topicStateKey: string;
  copyScope?: string;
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
  policySubmission?: TopicActionsController['policySubmissions'][string];
  onToggleReplyQuote: (options: ToggleReplyQuoteOptions) => void;
}) {
  const { getMappingKey } = useMappingHelper();
  const replyInstanceKey = getReplyKey(reply);
  const copyOwner = JSON.stringify([copyScope, topicStateKey, replyInstanceKey]);
  const isDiscourse = isDiscourseSource(source);
  const isDetachedContent =
    section?.type === 'replyQuoteContent' ||
    section?.type === 'replyContent' ||
    section?.type === 'replySignatureContent';
  const bodyVirtualized = section?.type === 'replyEnd' && Boolean(section.bodyVirtualized);
  const signatureVirtualized = section?.type === 'replyEnd' && Boolean(section.signatureVirtualized);
  const replyQuotes = useMemo(
    () =>
      isDetachedContent
        ? []
        : section?.type === 'replyQuoteSummary'
          ? [section.quote]
          : quotedPostsForSource(reply, source),
    [isDetachedContent, reply, section, source]
  );
  const rendersReplyBody = !section || (section.type === 'replyEnd' && !bodyVirtualized);
  const highlightedHtml = useMemo(
    () =>
      rendersReplyBody
        ? highlightHtml(bodyContent && 'html' in bodyContent ? bodyContent.html : reply.contentHtml, query)
        : '',
    [bodyContent, query, rendersReplyBody, reply.contentHtml]
  );
  const highlightedSectionHtml = useMemo(
    () =>
      section?.type === 'replyContent' && section.content.type !== 'poll' && 'html' in section.content
        ? highlightHtml(section.content.html, query)
        : '',
    [query, section]
  );
  const replyContentWidth = Math.max(220, contentWidth - 42);
  const copyReplyTextToClipboard = useCallback(() => {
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
  }, [expandedQuotes, loadedQuotedReplies, repliesByFloor, reply, replyInstanceKey, source, topicId]);
  if (section?.type === 'replyContent') {
    return (
      <View style={[styles.replyCard, styles.replyCardMiddle]} testID={`reply-content-row-${section.key}`}>
        <View style={styles.replyContentArea}>
          {section.content.type === 'poll' ? (
            <View style={styles.replyBody}>
              <TopicPolls
                actionBusy={actionBusy}
                decisionFor={decisionFor}
                keyPrefix={`reply-${reply.floor ?? reply.commentId ?? replyFloor}`}
                onLockPoll={onLockPoll}
                onTogglePollSelection={onTogglePollSelection}
                onVotePoll={onVotePoll}
                pollSelections={pollSelections}
                polls={[section.content.poll]}
                source={source}
                styles={styles}
                theme={theme}
              />
            </View>
          ) : (
            <TopicSplitDisclosureScope scopeKey={`reply:${replyInstanceKey}:body`}>
              <TopicCopySurface ownerKey={copyOwner} style={styles.replyBody} onCopy={copyReplyTextToClipboard}>
                <MemoizedTopicContentBlock
                  contentWidth={replyContentWidth}
                  html={highlightedSectionHtml || undefined}
                  query={query}
                  row={section.content}
                  selectable={false}
                />
              </TopicCopySurface>
            </TopicSplitDisclosureScope>
          )}
        </View>
      </View>
    );
  }
  if (section?.type === 'replySignatureContent') {
    return (
      <View style={[styles.replyCard, styles.replyCardMiddle]} testID={`reply-signature-row-${section.key}`}>
        <View style={styles.replyContentArea}>
          <TopicSplitDisclosureScope scopeKey={`reply:${replyInstanceKey}:signature`}>
            <View style={section.first ? styles.replySignature : undefined}>
              <MemoizedTopicContentBlock
                contentWidth={replyContentWidth}
                html={'html' in section.content ? section.content.html : undefined}
                query={query}
                row={section.content}
                selectable={false}
              />
            </View>
          </TopicSplitDisclosureScope>
        </View>
      </View>
    );
  }
  if (section?.type === 'replyQuoteContent') {
    const bodyStyle = section.first ? [styles.quoteBody, styles.quotePanelBody, styles.replyQuotePanelBody] : undefined;
    return (
      <View
        style={[styles.replyCard, styles.replyCardMiddle]}
        testID={section.measureForMaterialization ? `reply-quote-materialization-${section.key}` : undefined}
        onLayout={
          section.measureForMaterialization && onQuoteContentLayout
            ? () =>
                onQuoteContentLayout({
                  contentToken: section.contentToken,
                  instanceKey: section.instanceKey
                })
            : undefined
        }
      >
        <View style={styles.replyContentArea}>
          <View
            style={[
              styles.quoteBox,
              styles.replyQuoteBox,
              section.last ? styles.quoteRowBottom : styles.quoteRowContinuation
            ]}
            testID={
              section.first
                ? `reply-quote-complete-${replyFloor}-${section.reference.topicId}-${section.reference.postNumber}`
                : undefined
            }
          >
            <View style={bodyStyle}>
              {section.content.type === 'poll' ? (
                <TopicPolls
                  embeddedInArticle
                  actionBusy={actionBusy}
                  keyPrefix={`quote-${replyFloor}-${section.reference.topicId}-${section.reference.postNumber}`}
                  onTogglePollSelection={onTogglePollSelection}
                  onVotePoll={onVotePoll}
                  pollSelections={pollSelections}
                  polls={[section.content.poll]}
                  source={section.reference.source}
                  styles={styles}
                  theme={theme}
                />
              ) : (
                <TopicSplitDisclosureScope scopeKey={`reply-quote:${section.instanceKey}`}>
                  <TopicCopySurface ownerKey={copyOwner} onCopy={copyReplyTextToClipboard}>
                    <MemoizedTopicContentBlock
                      contentWidth={Math.max(220, replyContentWidth - 24)}
                      html={'html' in section.content ? highlightHtml(section.content.html, query) : undefined}
                      query={query}
                      row={section.content}
                      selectable={false}
                    />
                  </TopicCopySurface>
                </TopicSplitDisclosureScope>
              )}
            </View>
          </View>
        </View>
      </View>
    );
  }
  const replyUser = userFromReply(reply, source);
  const isTopicAuthorReply = Boolean(
    reply.isOp || (source === 'v2ex' && topicAuthor && reply.author && reply.author === topicAuthor)
  );
  const nodeSeekReplyReactionStats = source === 'nodeseek' ? nodeSeekReactionStats(reply) : [];
  const canReply =
    reply.postType !== 4 &&
    decisionFor({ action: 'reply', reply }).allowed &&
    (source !== 'yaohuo' || Boolean(reply.floor && reply.authorId));
  const canEdit = decisionFor({ action: 'edit', reply }).allowed;
  const canDelete = decisionFor({ action: 'delete', reply }).allowed;
  const interactionDecision = (interaction: InteractionType) =>
    decisionFor({
      action: 'like',
      ...(reply.commentId && topicStateKey
        ? {
            actionKey: topicActionStateKey({ topicKey: topicStateKey, targetId: reply.commentId, action: interaction })
          }
        : {}),
      interaction,
      reply,
      target: reply
    });
  const upvoteDecision = interactionDecision('upvote');
  const likeDecision = interactionDecision('like');
  const dislikeDecision = interactionDecision('dislike');
  const canLike = likeDecision.allowed || likeDecision.reason === 'pending';
  const canUseNodeSeekInteractions =
    source === 'nodeseek' &&
    [upvoteDecision, likeDecision, dislikeDecision].some(
      (decision) => decision.allowed || decision.reason === 'already-complete' || decision.reason === 'pending'
    );
  const canUseDiscoursePostActions =
    isDiscourse && Boolean(canReply || canEdit || canDelete || canLike || reply.siteExtension?.canBoost);
  const discourseReplyReactionStats = isDiscourse
    ? source === 'linuxdo'
      ? linuxDoReactionStats(reply, discourseEmojiUrls)
      : discourseReactionStats(reply, discourseEmojiUrls)
    : [];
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
  const showStart = !section || section.type === 'replyStart';
  const showQuotes = !section || section.type === 'replyQuoteSummary';
  const showTail = !section || section.type === 'replyEnd';
  const showReplyTarget = showStart && Boolean(replyTargetName || replyTargetFloor);
  const policy = source === 'linuxdo' ? reply.policy : undefined;
  return (
    <View
      testID={isTerminal ? 'terminal-reply' : undefined}
      style={[
        styles.replyCard,
        section?.type === 'replyStart' && styles.replyCardStart,
        section?.type === 'replyQuoteSummary' && styles.replyCardMiddle,
        section?.type === 'replyEnd' && styles.replyCardEnd,
        isTerminal && styles.replyCardTerminal
      ]}
    >
      {showStart ? (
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
                  {reply.hot ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('warning', theme)]}>热门</Text>
                  ) : null}
                  {reply.pinned ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('accent', theme)]}>置顶</Text>
                  ) : null}
                  {reply.wiki ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('info', theme)]}>Wiki</Text>
                  ) : null}
                  {reply.postType === 4 ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('warning', theme)]}>
                      工作人员私语
                    </Text>
                  ) : null}
                  {reply.hidden ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('danger', theme)]}>已隐藏</Text>
                  ) : null}
                  {reply.folded ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('warning', theme)]}>已折叠</Text>
                  ) : null}
                  {reply.siteExtension?.needsApproval ? (
                    <Text style={[styles.replyContextBadge, topicStatusBadgeColorStyle('warning', theme)]}>待审批</Text>
                  ) : null}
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
      ) : null}
      {showReplyTarget || (showQuotes && replyQuotes.length > 0) || showTail ? (
        <View style={styles.replyContentArea} testID="reply-content-area">
          {showReplyTarget ? (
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
                <Pressable
                  accessibilityRole="link"
                  hitSlop={12}
                  onPress={() => onLocateReply({ floor: replyTargetFloor })}
                >
                  <Text style={styles.replyTargetText}>#{replyTargetFloor}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {showQuotes && replyQuotes.length ? (
            <View style={styles.quoteStack}>
              {replyQuotes.map((quote, index) => {
                const { reference } = quote;
                const key = replyQuotedPostInstanceKey(replyInstanceKey, reference, quote.occurrence);
                const quotedReply =
                  section?.type === 'replyQuoteSummary'
                    ? section.quotedReply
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
                const expanded =
                  section?.type === 'replyQuoteSummary' ? section.expanded : Boolean(expandedQuotes[key]);
                const loading =
                  section?.type === 'replyQuoteSummary' ? section.loading : Boolean(loadingQuotedFloors[key]);
                const hasVirtualContent = section?.type === 'replyQuoteSummary' && section.hasContent;
                return (
                  <View
                    key={getMappingKey(key, index)}
                    style={[styles.quoteBox, styles.replyQuoteBox, hasVirtualContent && styles.quoteRowTop]}
                    testID={`reply-quote-${replyFloor}-${reference.topicId}-${reference.postNumber}`}
                  >
                    <View style={styles.quoteHeader}>
                      <View style={styles.quoteAuthorSummary}>
                        <Pressable
                          accessibilityRole="link"
                          disabled={!quotedUser}
                          hitSlop={12}
                          onPress={openQuotedAuthor}
                        >
                          <Avatar
                            contentSource={reference.source}
                            small
                            name={quotedAuthorName}
                            uri={quote.author?.avatar || quotedReply?.authorAvatar}
                          />
                        </Pressable>
                        <View style={styles.quoteAuthorTextBlock}>
                          <Pressable
                            accessibilityRole="link"
                            disabled={!quotedUser}
                            hitSlop={8}
                            onPress={openQuotedAuthor}
                          >
                            <Text style={styles.quoteAuthorText} numberOfLines={1}>
                              {quotedAuthorName}
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="link"
                            hitSlop={8}
                            disabled={!sameTopic && !quotedTopic}
                            onPress={() =>
                              quotedTopic
                                ? onOpenTopic(
                                    quotedTopic,
                                    topicLocationForReply(reference.source, { floor: reference.postNumber })
                                  )
                                : sameTopic && onLocateReply({ floor: reference.postNumber })
                            }
                          >
                            <Text style={[styles.replyMeta, styles.quoteMeta]}>
                              引用 #{reference.postNumber}
                              {quotedReply?.postType === 4 ? ' · 工作人员私语' : ''}
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                      <Pressable
                        accessibilityLabel={loading ? '读取中' : expanded ? '收起' : '展开'}
                        accessibilityRole="button"
                        accessibilityState={{ busy: loading, disabled: loading, expanded }}
                        disabled={loading}
                        style={styles.quotePanelState}
                        onPress={() =>
                          onToggleReplyQuote({
                            replyKey: replyInstanceKey,
                            reference,
                            ...(quote.occurrence && { occurrence: quote.occurrence }),
                            quotedReply
                          })
                        }
                      >
                        <Text style={styles.quotePanelStateText}>
                          {loading ? '读取中' : expanded ? '收起' : '展开'}
                        </Text>
                        <View style={styles.quotePanelStateIcon}>
                          {loading ? (
                            <ActivityIndicator accessible={false} size={14} color={theme.primary} />
                          ) : (
                            <DisclosureChevron expanded={expanded} color={theme.ink} size={16} />
                          )}
                        </View>
                      </Pressable>
                    </View>
                    {quotedTopic ? (
                      <Pressable
                        accessibilityRole="link"
                        style={styles.quoteTopicLink}
                        onPress={() =>
                          onOpenTopic(
                            quotedTopic,
                            topicLocationForReply(reference.source, { floor: reference.postNumber })
                          )
                        }
                      >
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
          ) : null}
          {showTail ? (
            <>
              {!bodyVirtualized && bodyContent ? (
                <TopicSplitDisclosureScope scopeKey={`reply:${replyInstanceKey}:body`}>
                  <TopicCopySurface ownerKey={copyOwner} style={styles.replyBody} onCopy={copyReplyTextToClipboard}>
                    <MemoizedTopicContentBlock
                      contentWidth={replyContentWidth}
                      html={'html' in bodyContent ? highlightedHtml : undefined}
                      query={query}
                      row={bodyContent}
                      selectable={false}
                      trimTrailingBlockSpacing
                    />
                  </TopicCopySurface>
                </TopicSplitDisclosureScope>
              ) : null}
              {!signatureVirtualized && signatureContent ? (
                <TopicSplitDisclosureScope scopeKey={`reply:${replyInstanceKey}:signature`}>
                  <View style={styles.replySignature}>
                    <MemoizedTopicContentBlock
                      contentWidth={replyContentWidth}
                      html={'html' in signatureContent ? signatureContent.html : undefined}
                      query={query}
                      row={signatureContent}
                      selectable={false}
                      trimTrailingBlockSpacing
                    />
                  </View>
                </TopicSplitDisclosureScope>
              ) : null}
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
              {isDiscourse && discourseReplyReactionStats.length ? (
                <View style={styles.replyStatRail}>
                  {discourseReplyReactionStats.map((stat, index) => (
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
              {source === 'nodeseek' && !canUseNodeSeekInteractions && nodeSeekReplyReactionStats.length ? (
                <View style={styles.replyStatRail}>
                  {nodeSeekReplyReactionStats.map((stat, index) => (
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
              {(canReply || canEdit || canUseNodeSeekInteractions) && source === 'nodeseek' ? (
                <View style={styles.replyActionRow}>
                  {canReply ? (
                    <DetailActionButton
                      alignStart
                      compact
                      accessibilityLabel="回复"
                      icon={MessageCircle}
                      label="回复"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onReplyToFloor(reply)}
                    />
                  ) : (
                    <NodeSeekActionPlaceholder styles={styles} />
                  )}
                  {canEdit ? (
                    <DetailActionButton
                      alignStart
                      compact
                      accessibilityLabel="编辑回复"
                      icon={Pencil}
                      label="编辑"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onEditReply(reply)}
                    />
                  ) : canUseNodeSeekInteractions ? (
                    <DetailActionButton
                      alignStart
                      compact
                      active={Boolean(reply.upvoted)}
                      tone="success"
                      accessibilityLabel={
                        upvoteDecision.reason === 'verify' ? '核对点赞状态' : reply.upvoted ? '已点赞' : '点赞'
                      }
                      count={reply.upvoteCount}
                      icon={ThumbsUp}
                      label={upvoteDecision.reason === 'verify' ? '赞待核对' : '赞'}
                      pending={upvoteDecision.reason === 'pending'}
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy || !upvoteDecision.allowed}
                      onPress={() => onInteract('upvote', reply.commentId)}
                    />
                  ) : (
                    <NodeSeekActionPlaceholder styles={styles} />
                  )}
                  {canUseNodeSeekInteractions ? (
                    <DetailActionButton
                      alignStart
                      compact
                      active={Boolean(reply.liked)}
                      tone="warning"
                      accessibilityLabel={
                        likeDecision.reason === 'verify' ? '核对鸡腿状态' : reply.liked ? '已加鸡腿' : '加鸡腿'
                      }
                      count={reply.likeCount}
                      icon={Drumstick}
                      label={likeDecision.reason === 'verify' ? '鸡腿待核对' : '鸡腿'}
                      pending={likeDecision.reason === 'pending'}
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy || !likeDecision.allowed}
                      onPress={() => onInteract('like', reply.commentId)}
                    />
                  ) : (
                    <NodeSeekActionPlaceholder styles={styles} />
                  )}
                  {canUseNodeSeekInteractions ? (
                    <DetailActionButton
                      alignStart
                      compact
                      active={Boolean(reply.disliked)}
                      tone="danger"
                      accessibilityLabel={
                        dislikeDecision.reason === 'verify' ? '核对反对状态' : reply.disliked ? '已反对' : '反对'
                      }
                      count={reply.dislikeCount}
                      icon={ThumbsDown}
                      label={dislikeDecision.reason === 'verify' ? '反对待核对' : '反对'}
                      pending={dislikeDecision.reason === 'pending'}
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy || !dislikeDecision.allowed}
                      onPress={() => onInteract('dislike', reply.commentId)}
                    />
                  ) : (
                    <NodeSeekActionPlaceholder styles={styles} />
                  )}
                </View>
              ) : null}
              {(canReply || canDelete) && source === 'yaohuo' ? (
                <View style={styles.replyActionRow}>
                  {canReply ? (
                    <DetailActionButton
                      alignStart
                      accessibilityLabel="回复"
                      icon={MessageCircle}
                      label="回复"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onReplyToFloor(reply)}
                    />
                  ) : null}
                  {canDelete ? (
                    <DetailActionButton
                      alignStart
                      accessibilityLabel="删除回复"
                      icon={Trash2}
                      label="删除"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onDeleteReply(reply)}
                    />
                  ) : null}
                </View>
              ) : null}
              {canUseDiscoursePostActions ? (
                <View style={styles.replyActionRow}>
                  {canReply ? (
                    <DetailActionButton
                      alignStart
                      accessibilityLabel="回复"
                      icon={MessageCircle}
                      label="回复"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onReplyToFloor(reply)}
                    />
                  ) : null}
                  {canEdit ? (
                    <DetailActionButton
                      alignStart
                      accessibilityLabel="编辑回复"
                      icon={Pencil}
                      label="编辑"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onEditReply(reply)}
                    />
                  ) : null}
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
                  {canDelete ? (
                    <DetailActionButton
                      alignStart
                      accessibilityLabel="删除回复"
                      icon={Trash2}
                      label="删除"
                      styles={styles}
                      theme={theme}
                      disabled={actionBusy}
                      onPress={() => onDeleteReply(reply)}
                    />
                  ) : null}
                </View>
              ) : null}
              {source === 'linuxdo' ? <LinuxDoBoosts post={reply} /> : null}
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function sameReplyItemSection(previous: ReplyItemSection | undefined, next: ReplyItemSection | undefined) {
  if (previous === next) return true;
  if (!previous || !next || previous.type !== next.type || previous.key !== next.key) return false;
  if (previous.type === 'replyQuoteSummary' && next.type === 'replyQuoteSummary') {
    return (
      previous.quote === next.quote &&
      previous.quotedReply === next.quotedReply &&
      previous.expanded === next.expanded &&
      previous.loading === next.loading &&
      previous.hasContent === next.hasContent
    );
  }
  if (previous.type === 'replyQuoteContent' && next.type === 'replyQuoteContent') {
    return (
      previous.first === next.first &&
      previous.last === next.last &&
      previous.contentToken === next.contentToken &&
      previous.measureForMaterialization === next.measureForMaterialization &&
      previous.content === next.content
    );
  }
  if (previous.type === 'replyContent' && next.type === 'replyContent') {
    return previous.first === next.first && previous.last === next.last && previous.content === next.content;
  }
  if (previous.type === 'replySignatureContent' && next.type === 'replySignatureContent') {
    return previous.first === next.first && previous.last === next.last && previous.content === next.content;
  }
  if (previous.type === 'replyEnd' && next.type === 'replyEnd') {
    return (
      previous.bodyVirtualized === next.bodyVirtualized && previous.signatureVirtualized === next.signatureVirtualized
    );
  }
  return true;
}

export const MemoizedReplyItem = memo(ReplyItem, (previous, next) => {
  if (
    previous.actionBusy !== next.actionBusy ||
    previous.bodyContent !== next.bodyContent ||
    previous.decisionFor !== next.decisionFor ||
    previous.contentWidth !== next.contentWidth ||
    previous.isNew !== next.isNew ||
    previous.isTerminal !== next.isTerminal ||
    previous.discourseEmojiUrls !== next.discourseEmojiUrls ||
    previous.onDeleteReply !== next.onDeleteReply ||
    previous.onEditReply !== next.onEditReply ||
    previous.onInteract !== next.onInteract ||
    previous.onLocateReply !== next.onLocateReply ||
    previous.onLockPoll !== next.onLockPoll ||
    previous.onOpenTopic !== next.onOpenTopic ||
    previous.onOpenUser !== next.onOpenUser ||
    previous.onQuoteContentLayout !== next.onQuoteContentLayout ||
    previous.onReplyToFloor !== next.onReplyToFloor ||
    previous.onTogglePollSelection !== next.onTogglePollSelection ||
    previous.onToggleReplyQuote !== next.onToggleReplyQuote ||
    previous.onVotePoll !== next.onVotePoll ||
    previous.onSetPolicyAcceptance !== next.onSetPolicyAcceptance ||
    previous.policySubmission !== next.policySubmission ||
    previous.pollSelections !== next.pollSelections ||
    previous.copyScope !== next.copyScope ||
    previous.topicStateKey !== next.topicStateKey ||
    previous.query !== next.query ||
    previous.reply !== next.reply ||
    previous.reply.replyTarget !== next.reply.replyTarget ||
    previous.replyFloor !== next.replyFloor ||
    !sameReplyItemSection(previous.section, next.section) ||
    previous.source !== next.source ||
    previous.signatureContent !== next.signatureContent ||
    previous.styles !== next.styles ||
    previous.theme !== next.theme ||
    previous.topicAuthor !== next.topicAuthor ||
    previous.topicBaseUrl !== next.topicBaseUrl ||
    previous.topicId !== next.topicId
  ) {
    return false;
  }

  const targetFloor = next.reply.replyTarget?.floor;
  if (
    targetFloor &&
    replyTargetPost(
      targetFloor,
      previous.source,
      previous.topicId,
      previous.repliesByFloor,
      previous.loadedQuotedReplies
    ) !== replyTargetPost(targetFloor, next.source, next.topicId, next.repliesByFloor, next.loadedQuotedReplies)
  )
    return false;

  for (const { reference, occurrence } of quotedPostsForSource(next.reply, next.source)) {
    const previousKey = replyQuotedPostInstanceKey(getReplyKey(previous.reply), reference, occurrence);
    const nextKey = replyQuotedPostInstanceKey(getReplyKey(next.reply), reference, occurrence);
    if (
      Boolean(previous.expandedQuotes[previousKey]) !== Boolean(next.expandedQuotes[nextKey]) ||
      Boolean(previous.loadingQuotedFloors[previousKey]) !== Boolean(next.loadingQuotedFloors[nextKey]) ||
      replyForQuotedPost(
        reference,
        previous.source,
        previous.topicId,
        previous.repliesByFloor,
        previous.loadedQuotedReplies
      ) !== replyForQuotedPost(reference, next.source, next.topicId, next.repliesByFloor, next.loadedQuotedReplies)
    ) {
      return false;
    }
  }

  return true;
});
