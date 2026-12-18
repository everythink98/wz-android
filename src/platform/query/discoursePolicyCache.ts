import { skipToken, useQuery, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { isRecord } from '@/domain/forum/html';
import type { RepliesResponse, Reply, TopicDetail } from '@/domain/forum/models';
import type { NotificationDetail } from '@/domain/notifications/models';
import type { RequestDispatchState } from '@/platform/network/request';
import { isWriteRejected } from '@/platform/network/writeOutcome';
import { forumWriteReceiptKeys } from './serverState';

type PolicyAccount = { identityKey: string; sessionEpoch: number };
type PolicyReceipt = Pick<DiscoursePostPolicy, 'postId' | 'version' | 'accepted'>;
type PolicyRecord =
  | { phase: 'sending'; receipt: PolicyReceipt; operation: symbol }
  | { phase: 'awaiting-readback' | 'unconfirmed'; receipt: PolicyReceipt }
  | { phase: 'observed'; policy: DiscoursePostPolicy };
type PolicyState = Readonly<Record<string, PolicyRecord>>;
const emptyPolicyState: PolicyState = {};

export function useDiscoursePolicyState(account?: PolicyAccount) {
  return (
    useQuery<PolicyState>({
      queryKey: forumWriteReceiptKeys.discoursePolicy(account),
      queryFn: skipToken,
      subscribed: Boolean(account)
    }).data ?? emptyPolicyState
  );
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
  return selectDiscoursePolicyWriteBlock(
    client.getQueryData<PolicyState>(forumWriteReceiptKeys.discoursePolicy(account)),
    policy
  );
}

export function recordDiscoursePolicyReceipt(client: QueryClient, account: PolicyAccount, receipt: PolicyReceipt) {
  client.setQueryData<PolicyState>(forumWriteReceiptKeys.discoursePolicy(account), (previous) => ({
    ...previous,
    [receipt.postId]: { phase: 'awaiting-readback', receipt }
  }));
}

/** Topic and notification writes share one reservation, including the CSRF preflight. */
export async function submitDiscoursePolicy(
  client: QueryClient,
  account: PolicyAccount,
  policy: DiscoursePostPolicy,
  accepted: boolean,
  send: (assertOwner: () => void, dispatch: RequestDispatchState) => Promise<{ confirmed: boolean; message?: string }>
) {
  const key = forumWriteReceiptKeys.discoursePolicy(account);
  const { postId, version } = policy;
  const previous = client.getQueryData<PolicyState>(key);
  if (selectDiscoursePolicyWriteBlock(previous, policy)) throw new Error('公告状态已变化，请刷新后重试');
  const receipt = { postId, version, accepted };
  const operation = Symbol('policy');
  const owns = () => {
    const current = client.getQueryData<PolicyState>(key)?.[postId];
    return current?.phase === 'sending' && current.operation === operation;
  };
  const assertOwner = () => {
    if (!owns()) throw new Error('公告状态已变化，请刷新后重试');
  };
  client.setQueryData<PolicyState>(key, { ...previous, [postId]: { phase: 'sending', receipt, operation } });
  const dispatch = { mayHaveSent: false };
  let outcome: 'confirmed' | 'unconfirmed' | 'rejected' = 'rejected';
  try {
    const result = await send(assertOwner, dispatch);
    outcome = result.confirmed ? 'confirmed' : 'unconfirmed';
    return result;
  } catch (error) {
    if (dispatch.mayHaveSent && !isWriteRejected(error)) outcome = 'unconfirmed';
    throw error;
  } finally {
    if (owns()) {
      if (outcome === 'confirmed') recordDiscoursePolicyReceipt(client, account, receipt);
      else
        client.setQueryData<PolicyState>(key, (state) => {
          const next = { ...state };
          if (outcome === 'unconfirmed') next[postId] = { phase: 'unconfirmed', receipt };
          else if (previous?.[postId]) next[postId] = previous[postId];
          else delete next[postId];
          return next;
        });
    }
  }
}

export function captureDiscoursePolicyRead(
  client: QueryClient,
  account: PolicyAccount,
  topicId: string,
  projectFreshPolicy = false
) {
  const queryKey = forumWriteReceiptKeys.discoursePolicy(account);
  const atStart = client.getQueryData<PolicyState>(queryKey);
  return <T extends { policy?: DiscoursePostPolicy }>(item: T): T => {
    const policy = item.policy;
    if (!policy) return item;
    const current = client.getQueryData<PolicyState>(queryKey)?.[policy.postId];
    // A read started during a write cannot reconcile a result that has not yet arrived.
    if (current?.phase === 'sending') return item;
    if (current !== atStart?.[policy.postId]) {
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
    if (current) {
      client.setQueryData<PolicyState>(queryKey, (previous) => ({
        ...previous,
        [policy.postId]: { phase: 'observed', policy }
      }));
    }
    if (current || projectFreshPolicy) syncDiscoursePolicyCaches(client, { ...account, topicId, policy });
    return item;
  };
}

/** Project an authoritative private read into existing caches for the same account and policy version. */
export function syncDiscoursePolicyCaches(
  queryClient: QueryClient,
  { topicId, identityKey, sessionEpoch, policy }: PolicyAccount & { topicId: string; policy: DiscoursePostPolicy }
) {
  const readPlanScope = `authenticated:${sessionEpoch}`;
  const matchesScope = (key: QueryKey) =>
    key[0] === 'forum' &&
    key[1] === 'linuxdo' &&
    isRecord(key[3]) &&
    key[3].topicId === topicId &&
    key[3].sessionEpoch === sessionEpoch &&
    key[3].readPlanScope === readPlanScope;
  const updatePolicy = <T extends { policy?: DiscoursePostPolicy }>(item: T): T =>
    item.policy?.postId === policy.postId && item.policy.version === policy.version ? { ...item, policy } : item;
  queryClient.setQueriesData<TopicDetail>(
    { predicate: ({ queryKey }) => queryKey.length === 4 && queryKey[2] === 'topic' && matchesScope(queryKey) },
    (detail) => detail && { ...updatePolicy(detail), replies: detail.replies.map(updatePolicy) }
  );
  queryClient.setQueriesData<Reply>(
    { predicate: ({ queryKey }) => queryKey.length === 4 && queryKey[2] === 'topic-reply' && matchesScope(queryKey) },
    (reply) => reply && updatePolicy(reply)
  );
  queryClient.setQueriesData<InfiniteData<RepliesResponse>>(
    {
      predicate: ({ queryKey }) =>
        queryKey.length === 6 &&
        queryKey[2] === 'topic' &&
        queryKey[4] === 'replies' &&
        matchesScope(queryKey) &&
        isRecord(queryKey[5]) &&
        queryKey[5].readPlanScope === readPlanScope
    },
    (data) => data && { ...data, pages: data.pages.map((page) => ({ ...page, items: page.items.map(updatePolicy) })) }
  );
  queryClient.setQueriesData<NotificationDetail>(
    {
      queryKey: ['forum', 'linuxdo', 'notifications', 'detail'],
      predicate: ({ queryKey }) =>
        isRecord(queryKey[4]) && queryKey[4].identityKey === identityKey && queryKey[4].sessionEpoch === sessionEpoch
    },
    (detail) => {
      const target = detail?.notification.target;
      return detail && (target?.type === 'topic' || target?.type === 'topic-post') && target.topicId === topicId
        ? updatePolicy(detail)
        : detail;
    }
  );
}
