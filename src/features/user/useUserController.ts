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
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { claimReadError, getQueryEntry } from '@/platform/query/queryEntry';
import type { ReadRecovery, RequestReadVerification } from '@/forum/readRecovery';
import { forumQueryKeys } from '@/platform/query/serverState';
import {
  resumeExactQuery,
  resumeInfiniteQueryPage,
  useFirstPageInfiniteQuery
} from '@/platform/query/useFirstPageInfiniteQuery';
import type { UserRefresh } from '@/forum/userActivity';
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
  resume: Resume;
};

function useActivity<T>(
  owner: {
    key: QueryKey;
    active: boolean;
    profile: UserDetails | undefined;
    plan: ForumReadPlan;
    current: () => boolean;
  },
  lane: UserActivityTab,
  read: (profile: UserDetails, cursor: Cursor, signal: AbortSignal) => Promise<UserActivityPage<T>>,
  project: (pages: readonly (readonly T[])[]) => T[]
) {
  const { profile, active, plan, current } = owner;
  const client = useQueryClient();
  const queryKey = forumQueryKeys.userLane(owner.key, lane);
  const options = {
    queryKey,
    enabled: active && !!profile,
    subscribed: active,
    refetchOnMount: true,
    initialPageParam: null as Cursor,
    getNextPageParam: (page: UserActivityPage<T>, _pages: unknown, _cursor: Cursor, consumed: Cursor[]) =>
      consumed.includes(page.nextCursor) ? null : page.nextCursor,
    queryFn: ({ signal, pageParam }: { signal: AbortSignal; pageParam: Cursor }) => {
      if (!profile) throw new CancelledError();
      return read(profile, pageParam, signal);
    }
  };
  const [query, refresh] = useFirstPageInfiniteQuery<UserActivityPage<T>, Cursor>(options);
  const { data, error, isFetching, isFetchingNextPage, isFetchNextPageError, hasNextPage, fetchNextPage } = query;
  const cursor = hasNextPage ? data?.pages.at(-1)?.nextCursor : null;
  const more = () => fetchNextPage({ cancelRefetch: false });
  const retry = () => {
    if (!current()) return;
    return isFetchNextPageError ? more() : refresh();
  };
  const task: Task = {
    queryKey,
    plan,
    resume: (signal) =>
      resumeInfiniteQueryPage(
        client,
        options,
        isFetchNextPageError && cursor ? { kind: 'next', pageParam: cursor } : { kind: 'first' },
        current,
        signal
      )
  };
  return {
    task,
    more: () => (cursor && current() ? more() : undefined),
    view: {
      items: useMemo(() => (data ? project(data.pages.map((p) => p.items)) : undefined), [data, project]),
      nextCursor: cursor,
      busy: isFetching && !isFetchingNextPage,
      loadingMore: isFetchingNextPage,
      error: error ? sourceErrorFromUnknown(plan.source, error) : null,
      retry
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
  const identity = hashKey([source, reference?.id || username]);
  const visit = useScopedVisit(active && reference ? hashKey([identity, plan.sessionEpoch]) : null);
  const blocked = yaohuoReadBlock(plan);
  const current = () =>
    visit.isCurrent() &&
    sameReadAccess(plan, readGateway.getReadPlan(source, 'user-profile')) &&
    (!needsId || sameReadAccess(lookupPlan, readGateway.getReadPlan('nodeseek', 'user-resolution')));
  const lookup = {
    queryKey: forumQueryKeys.userResolution(lookupPlan, username),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      readGateway.resolveNodeSeekUser({ username, signal }, { plan: lookupPlan })
  };
  const resolution = useQuery({ ...lookup, enabled: active && needsId, subscribed: active && needsId });
  const selectedUser = needsId ? (resolution.data ?? reference) : reference;
  const id = selectedUser?.id ?? '';
  const key = forumQueryKeys.user(plan, id);
  const details = async (signal: AbortSignal, refresh = false) => {
    if (!id) throw new CancelledError();
    const trace = beginDiagnosticTrace('user', refresh ? 'refresh' : 'load', { source });
    try {
      const profile = await readGateway.getUserDetails(
        { source, id, username: selectedUser?.username, signal },
        { plan, trace }
      );
      if (sourceDiagnosticSummary(profile)?.isParseEmpty) throw new Error('用户资料解析为空');
      finishDiagnosticTrace(trace, 'success');
      return profile;
    } catch (error) {
      finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
        reason: normalizeDiagnosticReason(error)
      });
      throw error;
    }
  };
  const detail = { queryKey: key, queryFn: ({ signal }: { signal: AbortSignal }) => details(signal) };
  const profile = useQuery({
    ...detail,
    enabled: active && !!id && !blocked,
    subscribed: active && !!id,
    refetchOnMount: true
  });
  function checkedActivity<T>(page: UserActivityPage<T>) {
    if (source === 'nodeseek' && sourceDiagnosticSummary(page)?.isParseEmpty) {
      throw new Error('无法解析用户动态，请重试');
    }
    return page;
  }
  const topicsPage = (profile: UserDetails, cursor: Cursor, signal: AbortSignal) =>
    readGateway.getUserTopics({ profile, cursor, source, signal }, { plan }).then(checkedActivity);
  const repliesPage = (profile: UserDetails, cursor: Cursor, signal: AbortSignal) =>
    readGateway.getUserReplies({ profile, cursor, source, signal }, { plan }).then(checkedActivity);
  const error = needsId && !id ? resolution.error : profile.error;
  const profileError = error ? sourceErrorFromUnknown(source, error) : null;
  const denied = blocked ?? yaohuoReadBlock(plan, profileError);
  const access = { key, active, profile: denied ? undefined : profile.data, plan, current };
  const topics = useActivity(
    profile.data?.inlineTopics && profile.isFetching ? { ...access, profile: undefined } : access,
    'topics',
    topicsPage,
    useMemo(() => createTopicPageProjection(), [])
  );
  const replies = useActivity(
    access,
    'replies',
    repliesPage,
    useMemo(() => createUniquePageProjection<UserReplyActivity>((reply) => reply.id), [])
  );
  const restricted = denied ?? yaohuoReadBlock(plan, topics.view.error, replies.view.error);
  const userError = restricted ?? profileError;
  // 首次访问允许两栏各自到达。手动刷新以完整快照为提交单位，失败只公布出错的部分。
  const staging = {
    queryKey: forumQueryKeys.userRefresh(key, owner),
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<UserRefresh> => {
      const fresh = await details(signal, true);
      if (signal.aborted) throw new CancelledError();
      const [topics, replies] = await Promise.allSettled([
        topicsPage(fresh, null, signal),
        repliesPage(fresh, null, signal)
      ]);
      if (topics.status === 'rejected' || replies.status === 'rejected') throw new FailedActivity(topics, replies);
      return { profile: fresh, topics: topics.value, replies: replies.value };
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
        await (needsId && !id
          ? resolution.refetch({ throwOnError: true, cancelRefetch: false })
          : profile.refetch({ throwOnError: true, cancelRefetch: false }));
        return current() ? 'completed' : 'stale';
      }
      const entry = getQueryEntry<UserRefresh>(client, staging.queryKey);
      if (!entry || entry.state.fetchStatus !== 'idle') return 'stale';
      await client.fetchQuery({ ...staging, staleTime: 0 });
      if (!current() || getQueryEntry(client, staging.queryKey) !== entry) return 'stale';
      const revision = entry.state.dataUpdateCount;
      await Promise.all(
        [topics, replies].map(({ task }) => client.cancelQueries({ queryKey: task.queryKey, exact: true }))
      );
      // 已确认的删除会修正暂存页。等旧分页停止后再读取这次刷新仍有效的内容。
      const { data: next, dataUpdateCount, fetchStatus, status } = entry.state;
      if (
        !current() ||
        getQueryEntry(client, staging.queryKey) !== entry ||
        dataUpdateCount !== revision ||
        fetchStatus !== 'idle' ||
        status !== 'success' ||
        !next
      )
        return 'stale';
      notifyManager.batch(() => {
        client.setQueryData(key, next.profile);
        for (const lane of ['topics', 'replies'] as const)
          client.setQueryData(forumQueryKeys.userLane(key, lane), { pages: [next[lane]], pageParams: [null] });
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
    for (const failed of needsId && !id ? [lookupTask] : [task, topics.task, replies.task]) {
      const error = client.getQueryState(failed.queryKey)?.error;
      if (!error || !claimReadError(client, handled, failed.queryKey, error)) continue;
      const info = sourceErrorFromUnknown(source, error);
      const action = sourceReadAction(source, info);
      if (!action) {
        if (info.kind === 'ordinary') ordinary ||= info.message;
        continue;
      }
      if (action.type === 'login') continue;
      const recovery: ReadRecovery = {
        queryKey: failed.queryKey,
        plans: [failed.plan],
        isCurrent: () =>
          visit.isCurrent() && readGateway.getReadPlan(source, 'user-profile').sessionEpoch === plan.sessionEpoch,
        resume: async (signal) => {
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
  async function loadMoreActivity(tab: UserActivityTab): Promise<ReadResumeOutcome> {
    if (!current() || restricted || snapshot.isFetching) return 'stale';
    const result = await (tab === 'topics' ? topics : replies).more();
    if (!result || !current()) return 'stale';
    return result.isError ? sourceReadRecoveryOutcome(source, result.error) : 'completed';
  }
  const userProfile = restricted ? null : (profile.data ?? null);
  return {
    currentUserFollowed: !!userProfile && isUserFollowed(readerData, userProfile),
    loadMoreActivity,
    refreshUser,
    selectedUser,
    userBusy: active && (snapshot.isFetching || profile.isFetching || (needsId && resolution.isFetching)),
    userError,
    activity: restricted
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
