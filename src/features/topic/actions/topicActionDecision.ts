import type { Reply, Topic, TopicDetail, TopicPoll } from '@/domain/forum/models';
import type { InteractionType } from '@/domain/forum/topicActionState';
import {
  isSessionSource,
  sourceSupportsTopicAction,
  supportsTopicEditing,
  type TopicActionCapability
} from '@/domain/forum/sourceCatalog';
import type { SiteSessionViewModel, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { isTopicAccessNotice } from '../model/topicOpeningPresentation';

const reasons = {
  allowed: '',
  unsupported: '当前来源不支持此操作',
  'login-required': '请先登录后再操作',
  'identity-unavailable': '账号状态暂不可确认，请重试账号核对',
  'object-forbidden': '当前内容不允许此操作',
  'topic-ended': '本帖已结束，无法回复',
  'topic-closed': '本帖已关闭，无法回复',
  'missing-target': '当前操作目标不完整，请刷新后重试',
  'already-complete': '当前操作已经完成',
  pending: '操作正在提交，请勿重复操作',
  verify: '结果待核对'
} as const;

export type TopicActionDecision = { allowed: boolean; reason: keyof typeof reasons; voteAccepted?: true };
export type TopicActionDecisionRequest = {
  action: Exclude<TopicActionCapability, 'create-topic'> | 'policy';
  actionKey?: string;
  alreadyComplete?: boolean;
  interaction?: InteractionType;
  objectAllowed?: boolean;
  pending?: boolean;
  poll?: TopicPoll;
  reply?: Reply;
  target?: Reply | TopicDetail;
  targetPresent?: boolean;
};
export type TopicActionDecisionFor = (request: TopicActionDecisionRequest) => TopicActionDecision;
export const topicActionDecisionMessage = ({ reason }: TopicActionDecision) => reasons[reason];

type Requirements = TopicActionDecisionRequest & { account?: SiteSessionViewModel; topic: Topic | null };
function check({
  topic,
  account,
  action,
  reply,
  objectAllowed,
  targetPresent,
  pending,
  alreadyComplete
}: Requirements): keyof typeof reasons {
  if (action === 'policy' ? topic?.source !== 'linuxdo' : !sourceSupportsTopicAction(topic?.source, action))
    return 'unsupported';
  if (!account?.hasConfirmedAccount)
    return account?.identityTrust === 'unknown' || account?.isVerifying ? 'identity-unavailable' : 'login-required';
  if (!topic || targetPresent === false) return 'missing-target';
  if (action === 'reply' || action === 'edit-reply' || action === 'upload') {
    const editing = action !== 'reply' && reply?.canEdit;
    if (!editing && (topic.closed || topic.archived)) return topic.source === 'yaohuo' ? 'topic-ended' : 'topic-closed';
    if (!editing && action !== 'edit-reply' && topic.canCreatePost === false) return 'object-forbidden';
  }
  if (isTopicAccessNotice(topic)) return 'object-forbidden';
  if (pending) return 'pending';
  if (alreadyComplete) return 'already-complete';
  return objectAllowed === false ? 'object-forbidden' : 'allowed';
}
export function decideTopicAction(input: Requirements): TopicActionDecision {
  const reason = check(input);
  return { allowed: reason === 'allowed', reason };
}
export function topicOwnerActions(topic: TopicDetail | null, sessions: SiteSessionViewModels) {
  if (!topic || !isSessionSource(topic.source) || !topic.authorId) return {};
  const { source, id: topicId } = topic;
  const account = sessions[source];
  if (!account.hasConfirmedAccount || account.currentUser?.id !== topic.authorId) return {};
  const edit =
    supportsTopicEditing(source, topic.isPrivateMessage) && topic.canEdit !== false
      ? { kind: 'edit' as const, source, topicId }
      : undefined;
  const management =
    source === 'yaohuo' && topic.yaohuoManagement?.topicId === topicId ? topic.yaohuoManagement : undefined;
  return { edit, management };
}
