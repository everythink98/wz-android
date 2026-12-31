import { Fragment, type ReactNode, useMemo } from 'react';
import { Text, View, type ViewStyle } from 'react-native';
import { Bookmark, BookmarkCheck, ThumbsUp } from 'lucide-react-native';
import { linuxDoReactionStats, type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import type { InteractionType } from '@/domain/forum/topicActionState';
import { DiscoursePolicyPanel } from '@/ui/content/DiscoursePolicyPanel';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { ReaderTheme } from '@/ui/theme/tokens';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import type { buildTopicOpeningContent } from '../model/topicOpeningPresentation';
import { createTopicStyles, type TopicStyles } from '../styles';
import type { TopicScreenRead } from '../useTopicController';
import { addBoostAction, LinuxDoBoostButton, LinuxDoBoosts, LinuxDoReactionButton } from './LinuxDoPostInteractions';
import { canShowNodeSeekReactions, NodeSeekReactionButtons } from './NodeSeekPostInteractions';
import { DiscourseReactionPill, NodeSeekStatPill, nodeSeekTopicReactionStats } from './ReplyItem';
import { DetailActionButton } from './TopicActionBar';

function YaohuoFavoriteButton({
  actionBusy,
  bookmarked,
  pending,
  verify,
  onPress,
  styles,
  theme
}: {
  actionBusy: boolean;
  bookmarked?: boolean;
  pending: boolean;
  verify?: boolean;
  onPress: () => void;
  styles: TopicStyles;
  theme: ReaderTheme;
}) {
  const stateKnown = bookmarked !== undefined;
  return (
    <DetailActionButton
      active={bookmarked === true}
      tone={stateKnown ? 'favorite' : 'primary'}
      accessibilityLabel={
        verify ? '核对妖火收藏状态' : stateKnown ? (bookmarked ? '取消收藏' : '收藏') : '收藏状态未加载'
      }
      icon={Bookmark}
      activeIcon={BookmarkCheck}
      label={verify ? '核对收藏状态' : stateKnown ? '收藏' : '状态未知'}
      styles={styles}
      theme={theme}
      pending={pending}
      disabled={actionBusy || pending || (!stateKnown && !verify)}
      onPress={onPress}
    />
  );
}

export function useTopicPostlude({
  actions,
  columnStyle,
  discourseEmojiUrls,
  opening: { standalonePolls, showsAccessNotice },
  openingPage,
  renderFrame,
  renderPolls,
  titleOnlyV2ex,
  topic,
  yaohuoBookmarked
}: {
  actions: Pick<
    TopicActionsController,
    | 'actionBusy'
    | 'decisionFor'
    | 'bookmarkOnDiscourseSite'
    | 'collectOnNodeSeekSite'
    | 'favoriteOnYaohuoSite'
    | 'interactOnNodeSeek'
    | 'policySubmissions'
    | 'setPolicyAcceptance'
  >;
  columnStyle: ViewStyle;
  discourseEmojiUrls: DiscourseEmojiUrlMap;
  opening: ReturnType<typeof buildTopicOpeningContent>;
  openingPage: TopicScreenRead['openingPage'];
  renderFrame: (children: ReactNode, key: string) => ReactNode;
  renderPolls: (polls: TopicPoll[], key: string, source: TopicDetail['source']) => ReactNode;
  titleOnlyV2ex: boolean;
  topic: TopicDetail | null;
  yaohuoBookmarked?: boolean;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const {
    actionBusy,
    decisionFor,
    bookmarkOnDiscourseSite: onDiscourseBookmark,
    collectOnNodeSeekSite: onNodeSeekCollection,
    favoriteOnYaohuoSite: onYaohuoFavorite,
    interactOnNodeSeek: onInteract,
    policySubmissions,
    setPolicyAcceptance: onSetPolicyAcceptance
  } = actions;
  const topicPostActions = useMemo(() => {
    if (!topic || showsAccessNotice) return null;
    if (topic.source === 'v2ex') {
      return !titleOnlyV2ex && typeof topic.upvoteCount === 'number' ? (
        <View style={styles.topicStatRail}>
          <NodeSeekStatPill label="UP 票" value={topic.upvoteCount} styles={styles} />
        </View>
      ) : null;
    }
    if (topic.source === 'yaohuo') {
      const bookmarkDecision = decisionFor({ action: 'bookmark' });
      if (!bookmarkDecision.allowed && bookmarkDecision.reason !== 'pending') return null;
      return (
        <View style={styles.topicPrimaryActions}>
          <YaohuoFavoriteButton
            actionBusy={actionBusy}
            pending={bookmarkDecision.reason === 'pending'}
            bookmarked={yaohuoBookmarked ?? topic.bookmarked}
            verify={bookmarkDecision.reason === 'verify'}
            onPress={onYaohuoFavorite}
            styles={styles}
            theme={theme}
          />
        </View>
      );
    }
    const interactionDecision = (interaction: InteractionType) =>
      decisionFor({ action: 'like', interaction, target: topic });
    const { allowed, reason } = decisionFor({ action: 'bookmark' });
    const nodeSeek = topic.source === 'nodeseek';
    const bookmarked = Boolean(nodeSeek ? topic.collected : topic.bookmarked);
    const bookmark =
      allowed || reason === 'pending' ? (
        <DetailActionButton
          active={bookmarked}
          tone="favorite"
          accessibilityLabel={reason === 'verify' ? '核对收藏状态' : bookmarked ? '取消收藏' : '收藏'}
          count={nodeSeek ? topic.collectionCount : undefined}
          icon={Bookmark}
          activeIcon={BookmarkCheck}
          label={reason === 'verify' ? '收藏待核对' : '收藏'}
          pending={reason === 'pending'}
          styles={styles}
          theme={theme}
          disabled={actionBusy || !allowed}
          onPress={nodeSeek ? onNodeSeekCollection : onDiscourseBookmark}
        />
      ) : null;
    if (topic.source === 'nodeseek') {
      const upvoteDecision = interactionDecision('upvote');
      const likeDecision = interactionDecision('like');
      const dislikeDecision = interactionDecision('dislike');
      const canReact = canShowNodeSeekReactions(upvoteDecision, likeDecision, dislikeDecision);
      const stats = canReact ? [] : nodeSeekTopicReactionStats(topic, !bookmark);
      if (!canReact && !bookmark && !stats.length) return null;
      return (
        <>
          {stats.length ? (
            <View style={styles.topicStatRail}>
              {stats.map((stat) => (
                <NodeSeekStatPill key={stat.label} label={stat.label} value={stat.value} styles={styles} />
              ))}
            </View>
          ) : null}
          {canReact || bookmark ? (
            <View style={styles.topicPrimaryActions}>
              {canReact ? (
                <NodeSeekReactionButtons
                  post={topic}
                  upvote={upvoteDecision}
                  like={likeDecision}
                  dislike={dislikeDecision}
                  actionBusy={actionBusy}
                  onInteract={onInteract}
                  styles={styles}
                  theme={theme}
                />
              ) : null}
              {bookmark}
            </View>
          ) : null}
        </>
      );
    }
    if (!isDiscourseSource(topic.source)) return null;
    const likeDecision = interactionDecision('like');
    const canLike = likeDecision.allowed || likeDecision.reason === 'pending';
    const boost = addBoostAction(topic, decisionFor);
    const stats = linuxDoReactionStats(topic, discourseEmojiUrls);
    const showActions = canLike || bookmark || boost;
    if (!showActions && !stats.length && !topic.siteExtension?.boosts?.length) return null;
    return (
      <>
        {stats.length ? (
          <View style={styles.topicStatRail}>
            {stats.map((stat) => (
              <DiscourseReactionPill compact contentSource={topic.source} key={stat.id} stat={stat} styles={styles} />
            ))}
          </View>
        ) : null}
        {showActions ? (
          <View style={styles.topicPrimaryActions}>
            {canLike ? (
              <LinuxDoReactionButton
                post={topic}
                tone="success"
                accessibilityLabel={topic.liked ? '取消赞' : '点赞'}
                icon={ThumbsUp}
                label="赞"
                pending={likeDecision.reason === 'pending'}
                styles={styles}
                theme={theme}
                disabled={actionBusy || !likeDecision.allowed}
              />
            ) : null}
            <LinuxDoBoostButton action={boost} styles={styles} theme={theme} disabled={actionBusy} />
            {bookmark}
          </View>
        ) : null}
        {topic.source === 'linuxdo' ? <LinuxDoBoosts post={topic} /> : null}
      </>
    );
  }, [
    actionBusy,
    decisionFor,
    discourseEmojiUrls,
    onDiscourseBookmark,
    onInteract,
    onNodeSeekCollection,
    onYaohuoFavorite,
    styles,
    theme,
    titleOnlyV2ex,
    topic,
    showsAccessNotice,
    yaohuoBookmarked
  ]);

  return useMemo(() => {
    if (!topic || (showsAccessNotice && !topic.editHistory?.length)) return null;
    // The list uses this result to decide if the row exists. An empty wrapper would shift every reply.
    const sections: ReactNode[] = [];
    const add = (key: string, style: ViewStyle, content: ReactNode) => {
      sections.push(
        <Fragment key={key}>{renderFrame(<View style={[style, columnStyle]}>{content}</View>, key)}</Fragment>
      );
    };

    const cursor = !showsAccessNotice && topic.yaohuoContinuation;
    if (cursor && openingPage) {
      add(
        'topic-opening-page',
        styles.topicFooter,
        <AppButton
          variant="ghost"
          label={openingPage.error ? '重试加载正文' : `加载更多(${cursor.page}/${cursor.total})`}
          loading={openingPage.loading}
          onPress={() => void openingPage.load()}
        />
      );
    }
    if (topic.editHistory?.length) {
      add(
        'topic-edit-history',
        styles.editHistory,
        <>
          <Text accessibilityRole="header" style={styles.pollMetaSummary}>
            修改记录
          </Text>
          <View style={styles.editHistoryEntries}>
            {topic.editHistory.map((entry, index) => (
              <Text key={index} style={styles.editHistoryEntry}>
                <Text style={styles.editHistoryAuthor}>{entry.author}</Text>
                {entry.action ? ` · ${entry.action}` : ''} · {entry.time}
              </Text>
            ))}
          </View>
        </>
      );
    }
    const policy = topic.source === 'linuxdo' ? topic.policy : undefined;
    if (policy) {
      const policySubmission = policySubmissions[policy.postId];
      add(
        'topic-policy',
        styles.replyListItem,
        <DiscoursePolicyPanel
          policy={policy}
          busy={actionBusy}
          disabled={!decisionFor({ action: 'policy' }).allowed || Boolean(policySubmission)}
          status={policySubmission ? '请刷新公告核对阅读状态' : undefined}
          onSetAcceptance={(accepted) => void onSetPolicyAcceptance(policy, accepted)}
        />
      );
    }
    if (standalonePolls) {
      add(
        'topic-polls',
        styles.replyListItem,
        <View style={styles.articleBody}>{renderPolls(standalonePolls, 'topic', topic.source)}</View>
      );
    }
    if (topicPostActions) add('topic-actions', styles.topicPostActionArea, topicPostActions);
    return sections.length ? <>{sections}</> : null;
  }, [
    actionBusy,
    columnStyle,
    decisionFor,
    onSetPolicyAcceptance,
    openingPage,
    policySubmissions,
    renderFrame,
    renderPolls,
    showsAccessNotice,
    standalonePolls,
    styles,
    topic,
    topicPostActions
  ]);
}
