import { Drumstick, Ham, ThumbsDown, ThumbsUp } from 'lucide-react-native';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import type { InteractionType } from '@/domain/forum/topicActionState';
import type { ReaderTheme } from '@/ui/theme/tokens';
import type { TopicActionDecision } from '../actions/topicActionDecision';
import type { TopicStyles } from '../styles';
import { DetailActionButton } from './TopicActionBar';

export function canShowNodeSeekReactions(...decisions: TopicActionDecision[]) {
  return decisions.some(({ allowed, reason }) => allowed || reason === 'already-complete' || reason === 'pending');
}

export function NodeSeekReactionButtons({
  post,
  compact = false,
  upvote,
  like,
  dislike,
  actionBusy,
  onInteract,
  styles,
  theme
}: {
  post: Reply | TopicDetail;
  compact?: boolean;
  upvote?: TopicActionDecision;
  like: TopicActionDecision;
  dislike: TopicActionDecision;
  actionBusy: boolean;
  onInteract: (type: InteractionType, commentId?: number) => void;
  styles: TopicStyles;
  theme: ReaderTheme;
}) {
  function buttonProps(type: InteractionType, decision: TopicActionDecision) {
    return {
      alignStart: compact,
      compact,
      pending: decision.reason === 'pending',
      disabled: actionBusy || !decision.allowed,
      onPress: () => onInteract(type, post.commentId),
      styles,
      theme
    };
  }

  return (
    <>
      {upvote ? (
        <DetailActionButton
          {...buttonProps('upvote', upvote)}
          active={Boolean(post.upvoted)}
          tone="success"
          accessibilityLabel={upvote.reason === 'verify' ? '核对点赞状态' : post.upvoted ? '已点赞' : '点赞'}
          count={post.upvoteCount}
          icon={ThumbsUp}
          label={upvote.reason === 'verify' ? '赞待核对' : '赞'}
        />
      ) : null}
      <DetailActionButton
        {...buttonProps('like', like)}
        active={Boolean(post.liked)}
        tone="warning"
        accessibilityLabel={like.reason === 'verify' ? '核对鸡腿状态' : post.liked ? '已加鸡腿' : '加鸡腿'}
        count={post.likeCount}
        icon={compact ? Drumstick : Ham}
        iconSize={compact ? undefined : 20}
        label={like.reason === 'verify' ? '鸡腿待核对' : '鸡腿'}
      />
      <DetailActionButton
        {...buttonProps('dislike', dislike)}
        active={Boolean(post.disliked)}
        tone="danger"
        accessibilityLabel={dislike.reason === 'verify' ? '核对反对状态' : post.disliked ? '已反对' : '反对'}
        count={post.dislikeCount}
        icon={ThumbsDown}
        label={dislike.reason === 'verify' ? '反对待核对' : '反对'}
      />
    </>
  );
}
