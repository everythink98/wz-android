import { useId, useMemo, useEffect, useState } from 'react';
import {
  useQuery,
  useQueryClient,
  hashKey,
  notifyManager,
  isCancelledError,
  CancelledError,
  type Query,
  type QueryKey
} from '@tanstack/react-query';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { createTopicPageProjection, createUniquePageProjection } from '@/domain/forum/feed';
import { normalizeUserReference } from '@/domain/forum/userNavigation';
import { userProfileIdentity } from '@/domain/forum/entityKeys';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import type {
  UserDetails,
  UserActivityPage,
  UserActivityTab,
  UserReference,
  UserReplyActivity
} from '@/domain/forum/models';
import type { ReaderView } from '@/domain/reader/readerRecordState';
import { isUserFollowed } from '@/domain/reader/readerData';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { claimReadError, getQueryEntry } from '@/platform/query/queryEntry';
import type { ReadRecovery, RequestReadVerification } from '@/forum/readRecovery';
import {
  resumeExactQuery,
  resumeInfiniteQueryPage,
  useFirstPageInfiniteQuery
} from '@/platform/query/useFirstPageInfiniteQuery';
import { userProfileQuery, userQueryKeys, type UserRefresh } from '@/forum/userActivity';
import type { UserReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown, sourceReadAction, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useStableQueryValue } from '@/ui/hooks/useStableQueryValue';
import { yaohuoReadBlock } from '@/ui/yaohuoReadAccess';

type Options = {
  active: boolean;
  notify: (message: string) => void;
  onRetryIdentityStatus: (source: SessionSource) => unknown;
  readerData: Pick<ReaderView, 'followedUsers'>;
  openLogin: (site: SessionSource, message?: string) => void;
  requestReadVerification: RequestReadVerification;
  showYaohuoLogin: (message?: string) => void;
  readGateway: UserReadGateway;
  user: UserReference;
};

type Cursor = string | null;
const hiddenActivity = {
  items: undefined,
  nextCursor: null,
  busy: false,
  loadingMore: false,
  error: null,
  retry: () => undefined
};
type Resume = (
  signal?: AbortSignal
) => Promise<{ kind: 'success' } | { kind: 'stale' } | { kind: 'failed'; error: unknown }>;
type Task = {
  queryKey: QueryKey;
  plan: ForumReadPlan;
  ownsProfile?: () => boolean;
  resume: Resume;
};

function useActivity<T>(
  owner: {
    key: QueryKey;
    active: boolean;
    profile: UserDetails | undefined;
    plan: ForumReadPlan;
    current: () => boolean;
    matchingProfile: () => UserDetails | undefined;
  },
  lane: UserActivityTab,
  read: (...args: Parameters<UserReadGateway['getUserTopics']>) => Promise<UserActivityPage<T>>,
  project: (pages: readonly (readonly T[])[]) => T[]
) {
  const { profile, active, plan } = owner;
  const client = useQueryClient();
  const queryKey = userQueryKeys.lane(owner.key, lane, profile?.linuxDoUserId);
  const { matchingProfile } = owner;
  const currentProfile = () => (owner.current() ? matchingProfile() : undefined);
  const readPage = (user: UserDetails, cursor: Cursor, signal: AbortSignal) =>
    read({ source: plan.source, profile: user, cursor, signal }, { plan });
  const options = {
    queryKey,
    enabled: active && !!profile,
    subscribed: active,
    refetchOnMount: true,
    initialPageParam: null as Cursor,
    getNextPageParam: (page: UserActivityPage<T>, _pages: unknown, _cursor: Cursor, consumed: Cursor[]) =>
      consumed.includes(page.nextCursor) ? null : page.nextCursor,
    queryFn: ({ signal, pageParam }: { signal: AbortSignal; pageParam: Cursor }) => {
      const user = currentProfile();
      if (!user) throw new CancelledError();
      return readPage(user, pageParam, signal);
    }
  };
  const [query, refresh] = useFirstPageInfiniteQuery<UserActivityPage<T>, Cursor>(options);
  const { data, error, isFetching, isFetchingNextPage, isFetchNextPageError, hasNextPage, fetchNextPage } = query;
  const cursor = hasNextPage ? data?.pages.at(-1)?.nextCursor : null;
  // A withdrawn lane can be rebuilt under the same name and UID. Old UI
  // actions cannot target it. Verification checks its own failed entry.
  const entry = getQueryEntry(client, queryKey);
  const request = (next: boolean) => {
    if (!currentProfile() || !entry || getQueryEntry(client, queryKey) !== entry) return;
    return next ? fetchNextPage({ cancelRefetch: false }) : refresh();
  };
  const task: Task = {
    queryKey,
    plan,
    ownsProfile: () => !!matchingProfile(),
    resume: (signal) =>
      resumeInfiniteQueryPage(
        client,
        options,
        isFetchNextPageError && cursor ? { kind: 'next', pageParam: cursor } : { kind: 'first' },
        () => !!currentProfile(),
        signal
      )
  };
  return {
    task,
    first: (user: UserDetails, signal: AbortSignal) => readPage(user, null, signal),
    more: () => (cursor ? request(true) : undefined),
    view: {
      items: useMemo(() => (data ? project(data.pages.map((p) => p.items)) : undefined), [data, project]),
      nextCursor: cursor,
      busy: isFetching && !isFetchingNextPage,
      loadingMore: isFetchingNextPage,
      error: error ? sourceErrorFromUnknown(plan.source, error) : null,
      retry: () => request(isFetchNextPageError)
    }
  };
}

class FailedActivity extends Error {
  constructor(
    readonly topics: PromiseSettledResult<UserRefresh['topics']>,
    readonly replies: PromiseSettledResult<UserRefresh['replies']>
  ) {
    super('用户动态刷新失败');
  }
}

export function useUserController(options: Options) {
  const { active, user, readGateway, readerData } = options;
  const { source } = user;
  const client = useQueryClient();
  const owner = useId();
  const reference = normalizeUserReference(user);
  const username = reference?.username ?? '';
  const needsId = source === 'nodeseek' && !!reference && !reference.id;
  const plan = useStableQueryValue(readGateway.getReadPlan(source, 'user-profile'));
  const lookupPlan = useStableQueryValue(readGateway.getReadPlan('nodeseek', 'user-resolution'));
  const visit = useScopedVisit(
    active && reference ? hashKey([source, userProfileIdentity(source, reference), plan.sessionEpoch]) : null
  );
  const blocked = yaohuoReadBlock(plan);
  const current = () =>
    visit.isCurrent() &&
    sameReadAccess(plan, readGateway.getReadPlan(source, 'user-profile')) &&
    (!needsId || sameReadAccess(lookupPlan, readGateway.getReadPlan('nodeseek', 'user-resolution')));
  const lookup = {
    queryKey: userQueryKeys.resolution(lookupPlan, username),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      readGateway.resolveNodeSeekUser({ username, signal }, { plan: lookupPlan })
  };
  const resolution = useQuery({ ...lookup, enabled: active && needsId, subscribed: active && needsId });
  const selectedUser = needsId ? (resolution.data ?? reference) : reference;
  const id = selectedUser?.id ?? '';
  const { detail, refresh } = userProfileQuery(client, readGateway, plan, selectedUser);
  const key = detail.queryKey;
  const profile = useQuery({
    ...detail,
    enabled: active && !!id && !blocked,
    subscribed: active && !!id,
    refetchOnMount: true
  });
  const resolving = needsId && !id;
  const primary = resolving ? resolution : profile;
  const profileError = primary.error ? sourceErrorFromUnknown(source, primary.error) : null;
  const denied = blocked ?? yaohuoReadBlock(plan, profileError);
  const uid = profile.data?.linuxDoUserId;
  // Both lanes, their cursors and verification follow the published identity.
  // Counts may change without retiring an outstanding read.
  const matchingProfile = () => {
    const latest = client.getQueryData<UserDetails>(key);
    if (latest && latest.id === profile.data?.id && latest.linuxDoUserId === uid) return latest;
  };
  const access = {
    matchingProfile,
    key,
    active,
    profile: denied ? undefined : profile.data,
    plan,
    current
  };
  const topics = useActivity(
    profile.data?.inlineTopics && profile.isFetching ? { ...access, profile: undefined } : access,
    'topics',
    readGateway.getUserTopics,
    useMemo(() => createTopicPageProjection(), [])
  );
  const replies = useActivity(
    access,
    'replies',
    readGateway.getUserReplies,
    useMemo(() => createUniquePageProjection<UserReplyActivity>((reply) => reply.id), [])
  );
  const restricted = denied ?? yaohuoReadBlock(plan, topics.view.error, replies.view.error);
  const userError = restricted ?? profileError;
  // 首次访问允许两栏各自到达。手动刷新以完整快照为提交单位，失败只公布出错的部分。
  const refreshKey = userQueryKeys.refresh(key, owner, uid);
  const staging = {
    queryKey: refreshKey,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<UserRefresh> => {
      const fresh = await refresh(signal, refreshKey);
      if (signal.aborted) throw new CancelledError();
      const [posts, comments] = await Promise.allSettled([topics.first(fresh, signal), replies.first(fresh, signal)]);
      if (posts.status === 'rejected' || comments.status === 'rejected') throw new FailedActivity(posts, comments);
      return { profile: fresh, topics: posts.value, replies: comments.value };
    }
  };
  const snapshot = useQuery({ ...staging, enabled: false, subscribed: active, gcTime: 0 });
  function reject(queryKey: QueryKey, reason: unknown) {
    const entry = getQueryEntry(client, queryKey);
    if (!entry) return;
    entry.setState({
      status: 'error',
      error: reason instanceof Error ? reason : new Error(String(reason)),
      errorUpdatedAt: Date.now(),
      errorUpdateCount: entry.state.errorUpdateCount + 1,
      fetchMeta: null
    });
  }
  async function refreshUser(): Promise<ReadResumeOutcome> {
    if (!current()) return 'stale';
    if (userError?.reason === 'identity-unavailable' && isSessionSource(source)) {
      await options.onRetryIdentityStatus(source);
      return 'stale';
    }
    if (restricted) return 'stale';
    if (userError?.kind === 'login-required' && source !== 'yaohuo' && isSessionSource(source)) {
      options.openLogin(source, userError.message);
      return 'stale';
    }
    try {
      if (!profile.data) {
        await primary.refetch({ throwOnError: true, cancelRefetch: false });
        return current() ? 'completed' : 'stale';
      }
      const entry = getQueryEntry<UserRefresh>(client, staging.queryKey);
      if (!entry || entry.state.fetchStatus !== 'idle') return 'stale';
      const fresh = await client.fetchQuery({ ...staging, staleTime: 0 });
      if (!current() || getQueryEntry(client, staging.queryKey) !== entry) return 'stale';
      const revision = entry.state.dataUpdateCount;
      const lanes = (['topics', 'replies'] as const).map((lane) => ({
        lane,
        queryKey: userQueryKeys.lane(key, lane, fresh.profile.linuxDoUserId)
      }));
      await Promise.all(lanes.map(({ queryKey }) => client.cancelQueries({ queryKey, exact: true })));
      // 已确认的删除会修正暂存页。等旧分页停止后再读取这次刷新仍有效的内容。
      const { data: next, dataUpdateCount, fetchStatus, status } = entry.state;
      if (
        !current() ||
        getQueryEntry(client, staging.queryKey) !== entry ||
        !matchingProfile() ||
        dataUpdateCount !== revision ||
        fetchStatus !== 'idle' ||
        status !== 'success' ||
        !next
      )
        return 'stale';
      notifyManager.batch(() => {
        client.setQueryData(key, next.profile);
        for (const { lane, queryKey } of lanes)
          client.setQueryData(queryKey, { pages: [next[lane]], pageParams: [null] });
      });
      return 'completed';
    } catch (error) {
      if (isCancelledError(error) || !current()) return 'stale';
      if (profile.data)
        notifyManager.batch(() => {
          if (error instanceof FailedActivity) {
            if (error.topics.status === 'rejected') reject(topics.task.queryKey, error.topics.reason);
            if (error.replies.status === 'rejected') reject(replies.task.queryKey, error.replies.reason);
          } else reject(key, error);
        });
      handleErrors();
      return sourceReadAction(source, sourceErrorFromUnknown(source, error))?.type === 'login'
        ? 'stale'
        : sourceReadRecoveryOutcome(source, error);
    }
  }
  const [handled] = useState(() => new WeakMap<Query, number>());
  const handleErrors = useLatestCallback(() => {
    if (!current()) return;
    const lookupTask: Task = {
      queryKey: lookup.queryKey,
      plan: lookupPlan,
      resume: (signal) => resumeExactQuery(client, lookup, current, signal)
    };
    const task: Task = {
      queryKey: key,
      plan,
      resume: (signal) => resumeExactQuery(client, detail, current, signal)
    };
    let ordinary = '';
    for (const failed of resolving ? [lookupTask] : [task, topics.task, replies.task]) {
      const entry = getQueryEntry(client, failed.queryKey);
      if (!entry) continue;
      const error = entry.state.error;
      if (!error || !claimReadError(client, handled, failed.queryKey, error)) continue;
      const info = sourceErrorFromUnknown(source, error);
      const action = sourceReadAction(source, info);
      if (!action) {
        if (info.kind === 'ordinary') ordinary ||= info.message;
        continue;
      }
      if (action.type === 'login') continue;
      // Another challenge can replace the error. A new page of data or a new
      // query under the same key ends the original recovery.
      const revision = entry.state.dataUpdateCount;
      const outstanding = () =>
        getQueryEntry(client, failed.queryKey) === entry &&
        entry.state.dataUpdateCount === revision &&
        sourceErrorFromUnknown(source, entry.state.error).verificationRequired === true;
      const recovery: ReadRecovery = {
        queryKey: failed.queryKey,
        plans: [failed.plan],
        isCurrent: () =>
          outstanding() &&
          visit.isCurrent() &&
          // During verification the read plan may temporarily become public.
          failed.ownsProfile?.() !== false &&
          readGateway.getReadPlan(source, 'user-profile').sessionEpoch === plan.sessionEpoch,
        cancel: () => {
          if (entry.state.dataUpdateCount === revision) void entry.cancel({ revert: true });
        },
        resume: async (signal) => {
          if (!outstanding() || entry.state.fetchStatus !== 'idle') return 'stale';
          const result = await failed.resume(signal);
          if (result.kind === 'stale' || !current()) return 'stale';
          if (result.kind === 'success') return 'completed';
          claimReadError(client, handled, failed.queryKey, result.error);
          return sourceReadRecoveryOutcome(source, result.error);
        }
      };
      void options.requestReadVerification(action.source, action.message, recovery);
    }
    if (ordinary) options.notify(ordinary);
  });
  useEffect(() => {
    handleErrors();
  });
  const userProfile = restricted ? null : (access.profile ?? null);
  async function loadMoreActivity(tab: UserActivityTab): Promise<ReadResumeOutcome> {
    if (!current() || !userProfile || snapshot.isFetching) return 'stale';
    const result = await (tab === 'topics' ? topics : replies).more();
    if (!result || !current()) return 'stale';
    return result.isError ? sourceReadRecoveryOutcome(source, result.error) : 'completed';
  }
  return {
    currentUserFollowed: !!userProfile && isUserFollowed(readerData, userProfile),
    loadMoreActivity,
    refreshUser,
    selectedUser,
    userBusy: active && (snapshot.isFetching || profile.isFetching || (needsId && resolution.isFetching)),
    userError,
    activity: !userProfile
      ? { topics: hiddenActivity, replies: hiddenActivity }
      : { topics: topics.view, replies: replies.view },
    retryUserProfile: async (): Promise<ReadResumeOutcome> => {
      if (!restricted?.loginRequired) return refreshUser();
      if (current()) options.showYaohuoLogin(restricted.message);
      return 'stale';
    },
    userProfile
  };
}
