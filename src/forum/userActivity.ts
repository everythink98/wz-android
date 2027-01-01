import { CancelledError, hashKey, notifyManager, type QueryClient, type QueryKey } from '@tanstack/react-query';
import {
  linkedLinuxDoId,
  ProfileOwnerMismatch,
  userProfileIdentity,
  type UserProfileReference
} from '@/domain/forum/entityKeys';
import { removeTopic } from '@/domain/forum/feed';
import type { Topic, UserActivityTab, UserDetails, UserRepliesPage, UserTopicsPage } from '@/domain/forum/models';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { getQueryEntry, mapQueryPages } from '@/platform/query/queryEntry';
import { readIdentity } from '@/platform/query/serverState';
import type { UserReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';

export const userQueryKeys = {
  profile: (plan: ForumReadPlan, reference: UserProfileReference) =>
    ['forum', plan.source, 'user', { ...readIdentity(plan), ...userProfileIdentity(plan.source, reference) }] as const,
  resolution: (plan: ForumReadPlan, username: string) =>
    ['forum', plan.source, 'user-resolution', { ...readIdentity(plan), username: username.trim() }] as const,
  refresh: (key: QueryKey, owner: string, uid?: number | null) => [...key, 'refresh', { owner, uid }] as const,
  lane: (key: QueryKey, lane: UserActivityTab, uid?: number | null) =>
    uid == null ? ([...key, lane] as const) : ([...key, lane, uid] as const)
};

export function userProfileQuery(
  client: QueryClient,
  gateway: Pick<UserReadGateway, 'getUserDetails'>,
  plan: ForumReadPlan,
  reference: UserProfileReference | null | undefined
) {
  const { source } = plan;
  const { id, username, linuxDoUserId } = reference ?? {};
  const queryKey = userQueryKeys.profile(plan, { id, username, linuxDoUserId });
  async function read(signal: AbortSignal, refreshKey?: QueryKey) {
    if (!id) throw new CancelledError();
    const trace = beginDiagnosticTrace('user', refreshKey ? 'refresh' : 'load', { source });
    try {
      const profile = await gateway.getUserDetails({ source, id, username, linuxDoUserId, signal }, { plan, trace });
      if (sourceDiagnosticSummary(profile)?.isParseEmpty) throw new Error('用户资料解析为空');
      finishDiagnosticTrace(trace, 'success');
      return profile;
    } catch (error) {
      finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
        reason: normalizeDiagnosticReason(error)
      });
      const blocked =
        source === 'linuxdo' &&
        linkedLinuxDoId(id, username, linuxDoUserId) &&
        sourceErrorFromUnknown(source, error).verificationRequired;
      const profile = getQueryEntry(client, queryKey);
      if (profile && !signal.aborted && (error instanceof ProfileOwnerMismatch || blocked)) {
        // Withdraw both lanes and any concurrent refresh. Keep the failing read
        // alive so its owner can still publish the original recovery action.
        notifyManager.batch(() => {
          const failing = refreshKey && getQueryEntry(client, refreshKey);
          if (refreshKey) void profile.cancel({ revert: true });
          profile.setState({ data: undefined });
          client.removeQueries({
            queryKey,
            // Partial matching on a name must not discard a separate UID reference.
            predicate: (entry) =>
              entry !== profile &&
              entry !== failing &&
              hashKey(entry.queryKey.slice(0, queryKey.length)) === profile.queryHash
          });
        });
      }
      throw error;
    }
  }
  return {
    detail: { queryKey, queryFn: ({ signal }: { signal: AbortSignal }) => read(signal) },
    refresh: (signal: AbortSignal, key: QueryKey) => read(signal, key)
  };
}

export type UserRefresh = { profile: UserDetails; topics: UserTopicsPage; replies: UserRepliesPage };

export function withoutAuthorTopic(target: Pick<Topic, 'source' | 'id'>) {
  function filter(page: UserTopicsPage) {
    const items = removeTopic(page.items, target);
    return items === page.items ? page : { ...page, items };
  }
  function profile(user: UserDetails) {
    if (!user?.inlineTopics) return user;
    const inlineTopics = filter(user.inlineTopics);
    return inlineTopics === user.inlineTopics ? user : { ...user, inlineTopics };
  }
  function refresh(data: UserRefresh | null) {
    if (!data) return data;
    const details = profile(data.profile);
    const topics = filter(data.topics);
    return details === data.profile && topics === data.topics ? data : { ...data, profile: details, topics };
  }
  return { profile, topics: mapQueryPages(filter), refresh };
}
