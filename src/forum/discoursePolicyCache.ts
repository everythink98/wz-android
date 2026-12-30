import { authenticatedReadScope } from '@/domain/forum/readPlan';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { mapChanged } from '@/domain/forum/mapChanged';
import type { RepliesResponse, Reply, TopicDetail } from '@/domain/forum/models';
import type { NotificationDetail } from '@/domain/notifications/models';
import type { RequestDispatchState } from '@/platform/network/request';
import { isWriteRejected } from '@/platform/network/writeOutcome';
import { mapQueryPages, projectQueryViews } from '@/platform/query/queryEntry';
import { forumQueryKeys } from '@/platform/query/serverState';
import { forumWrites, type ForumWrites, type PolicyRecord, type PolicyState, type WriteOwner } from './forumWrites';

type PolicyAccount = Omit<WriteOwner, 'source'>;
const emptyPolicyState: PolicyState = {};
const noSubscription = () => () => {};

export function useDiscoursePolicyState(account?: PolicyAccount) {
  const client = useQueryClient();
  const session = account && forumWrites(client, { ...account, source: 'linuxdo' });
  return useSyncExternalStore(session?.subscribe ?? noSubscription, () => session?.policies ?? emptyPolicyState);
}

function publish(session: ForumWrites, postId: string, record?: PolicyRecord) {
  if (!session.active) return;
  const next = { ...session.policies };
  if (record) next[postId] = record;
  else delete next[postId];
  session.policies = next;
  session.notify();
}

export function selectDiscoursePolicyWriteBlock(state: PolicyState | undefined, policy: DiscoursePostPolicy) {
  const current = state?.[policy.postId];
  if (!current) return undefined;
  if (current.phase !== 'observed') return current.receipt;
  const observed = current.policy;
  return observed.version !== policy.version ||
    observed.accepted !== policy.accepted ||
    observed.canAccept !== policy.canAccept ||
    observed.canRevoke !== policy.canRevoke
    ? observed
    : undefined;
}

export function readDiscoursePolicyWriteBlock(
  client: QueryClient,
  account: PolicyAccount,
  policy: DiscoursePostPolicy
) {
  return selectDiscoursePolicyWriteBlock(forumWrites(client, { ...account, source: 'linuxdo' }).policies, policy);
}

type PolicySubmission =
  | { outcome: 'confirmed' }
  | { outcome: 'uncertain'; message?: string }
  | { outcome: 'not-sent' | 'rejected' | 'uncertain'; error: unknown };

/** Topic and notification writes share one reservation, including the CSRF preflight. */
export async function submitDiscoursePolicy(
  client: QueryClient,
  account: PolicyAccount,
  policy: DiscoursePostPolicy,
  accepted: boolean,
  send: (assertOwner: () => void, dispatch: RequestDispatchState) => Promise<{ confirmed: boolean; message?: string }>
): Promise<PolicySubmission> {
  const session = forumWrites(client, { ...account, source: 'linuxdo' });
  const { postId, version } = policy;
  const previous = session.policies;
  if (selectDiscoursePolicyWriteBlock(previous, policy))
    return { outcome: 'not-sent', error: new Error('公告状态已变化，请刷新后重试') };
  const receipt = { postId, version, accepted };
  const operation = Symbol('policy');
  const owns = () => {
    const current = session.policies[postId];
    return current?.phase === 'sending' && current.operation === operation;
  };
  const assertOwner = () => {
    if (!owns()) throw new Error('公告状态已变化，请刷新后重试');
  };
  publish(session, postId, { phase: 'sending', receipt, operation });
  const dispatch = { mayHaveSent: false };
  let result: PolicySubmission;
  try {
    const response = await send(assertOwner, dispatch);
    result = response.confirmed ? { outcome: 'confirmed' } : { outcome: 'uncertain', message: response.message };
  } catch (error) {
    result = { outcome: !dispatch.mayHaveSent ? 'not-sent' : isWriteRejected(error) ? 'rejected' : 'uncertain', error };
  }
  if (owns()) {
    if (result.outcome === 'not-sent' || result.outcome === 'rejected') publish(session, postId, previous[postId]);
    else
      publish(session, postId, {
        phase: result.outcome === 'confirmed' ? 'awaiting-readback' : 'unconfirmed',
        receipt,
        operation: Symbol('receipt')
      });
  }
  return result;
}

export function captureDiscoursePolicyRead(
  client: QueryClient,
  account: PolicyAccount,
  topicId: string,
  projectFreshPolicy = false
) {
  const session = forumWrites(client, { ...account, source: 'linuxdo' });
  const atStart = session.policies;
  return <T extends { policy?: DiscoursePostPolicy }>(item: T): T => {
    const policy = item.policy;
    if (!session.active || !policy) return item;
    const current = session.policies[policy.postId];
    // A read started during a write cannot reconcile a result that has not yet arrived.
    if (current?.phase === 'sending') return item;
    if (current?.operation !== atStart[policy.postId]?.operation) {
      if (current?.phase !== 'observed') return item;
      // Both the visible query and other entry caches must respect the newer readback.
      return { ...item, policy: current.policy.version === policy.version ? current.policy : undefined };
    }
    if (
      current?.phase === 'awaiting-readback' &&
      current.receipt.version === policy.version &&
      current.receipt.accepted !== policy.accepted
    ) {
      return item;
    }
    if (current) publish(session, policy.postId, { phase: 'observed', policy, operation: Symbol('readback') });
    if (current || projectFreshPolicy) syncDiscoursePolicyCaches(client, { ...account, topicId, policy });
    return item;
  };
}

/** Project an authoritative private read into existing caches for the same account and policy version. */
export function syncDiscoursePolicyCaches(
  queryClient: QueryClient,
  { topicId, identityKey, sessionEpoch, policy }: PolicyAccount & { topicId: string; policy: DiscoursePostPolicy }
) {
  const readPlanScope = authenticatedReadScope(sessionEpoch);
  const prefix = forumQueryKeys.source('linuxdo');
  const scope = { topicId, sessionEpoch, readPlanScope };
  const detailKey = [...prefix, 'topic', scope];
  const updatePolicy = <T extends { policy?: DiscoursePostPolicy }>(item: T): T =>
    item.policy?.postId === policy.postId && item.policy.version === policy.version ? { ...item, policy } : item;
  projectQueryViews<TopicDetail>(queryClient, detailKey, (current) => {
    const detail = updatePolicy(current);
    const replies = mapChanged(detail.replies, updatePolicy);
    return replies === detail.replies ? detail : { ...detail, replies };
  });
  projectQueryViews<Reply>(queryClient, [...prefix, 'topic-reply', scope], updatePolicy);
  projectQueryViews(
    queryClient,
    [...detailKey, 'replies', { readPlanScope }],
    mapQueryPages((page: RepliesResponse) => {
      const items = mapChanged(page.items, updatePolicy);
      return items === page.items ? page : { ...page, items };
    })
  );
  projectQueryViews<NotificationDetail>(
    queryClient,
    [...forumQueryKeys.notifications('linuxdo'), 'detail', { identityKey, sessionEpoch }],
    (detail) => {
      const target = detail.notification.target;
      return (target?.type === 'topic' || target?.type === 'topic-post') && target.topicId === topicId
        ? updatePolicy(detail)
        : detail;
    }
  );
}
