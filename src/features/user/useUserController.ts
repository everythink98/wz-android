import { sameReadAccess } from '@/domain/forum/readPlan';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { claimReadError, getQueryEntry } from '@/platform/query/queryEntry';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CancelledError,
  hashKey,
  isCancelledError,
  notifyManager,
  skipToken,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryKey,
  type QueryState
} from '@tanstack/react-query';
import { createTopicPageProjection, createUniquePageProjection } from '@/domain/forum/feed';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import type { ReaderView } from '@/domain/reader/readerRecordState';
import { isUserFollowed } from '@/domain/reader/readerData';
import { nodeSeekUserIdFromValue, normalizeUserReference } from '@/domain/forum/userNavigation';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { sourceErrorFromUnknown, sourceReadAction, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import type {
  UserActivityPage,
  UserActivityTab,
  UserDetails,
  UserTopicsPage,
  UserRepliesPage,
  UserReference,
  UserReplyActivity
} from '@/domain/forum/models';
import type { UserReadGateway } from '@/sources/readGateway';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { isCanceledRequest } from '@/platform/network/errors';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { UserRefresh } from '@/platform/query/userActivity';
import {
  resumeExactQuery,
  resumeInfiniteQueryPage,
  useFirstPageInfiniteQuery,
  type FirstPageInfiniteQueryOptions
} from '@/platform/query/useFirstPageInfiniteQuery';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';

type UserRefreshLane = 'profile' | UserActivityTab;
type UserErrorLane = 'resolution' | UserRefreshLane;
type UserActivityData<Page> = InfiniteData<Page, string | null>;
type UserActivityOptions<Page> = FirstPageInfiniteQueryOptions<Page, string | null>;
type ResumeUserRead = (ownsRead: () => boolean, signal?: AbortSignal) => ReturnType<typeof resumeExactQuery>;

class UserRefreshError extends Error {
  constructor(
    readonly lanes: Partial<Record<UserRefreshLane, { cause: unknown; queryState: QueryState | undefined }>>
  ) {
    super('用户页刷新失败');
  }

  currentFailure(lane: UserRefreshLane, current: QueryState | undefined) {
    const failure = this.lanes[lane];
    return failure && failure.queryState === current ? failure : undefined;
  }
}

function activityCursor(data: UserActivityData<UserActivityPage<unknown>> | undefined) {
  if (!data) return undefined;
  const cursor = data.pages.at(-1)?.nextCursor;
  return cursor && !data.pageParams.includes(cursor) ? cursor : null;
}

type RetryUserRead = () => Promise<{ error: unknown; isError: boolean }>;

function useActivityList<Item>(
  tab: UserActivityTab,
  options: UserActivityOptions<UserActivityPage<Item>>,
  project: (pages: Item[][]) => Item[],
  {
    source,
    refreshFailure,
    retryUserRead
  }: {
    source: UserDetails['source'];
    refreshFailure: UserRefreshError | null;
    retryUserRead: (read: RetryUserRead) => ReturnType<RetryUserRead> | undefined;
  }
) {
  const client = useQueryClient();
  const [query, refresh] = useFirstPageInfiniteQuery(options);
  const { queryKey } = options;
  const failure = refreshFailure?.currentFailure(tab, client.getQueryState(queryKey));
  const cause = failure?.cause ?? query.error;
  const retryNext = query.isFetchNextPageError && !failure;
  const retry = retryNext ? query.fetchNextPage : refresh;
  const pages = query.data?.pages;
  const items = useMemo(() => {
    const result = project(pages?.map((page) => page.items) ?? []);
    return pages && result;
  }, [pages, project]);
  const nextCursor = activityCursor(query.data);
  const resume: ResumeUserRead = (ownsRead, signal) => {
    if (retryNext && !nextCursor) return Promise.resolve({ kind: 'stale' });
    return resumeInfiniteQueryPage(
      client,
      options,
      retryNext && nextCursor ? { kind: 'next', pageParam: nextCursor } : { kind: 'first' },
      ownsRead,
      signal
    );
  };
  return {
    tab,
    queryKey,
    cause,
    resume,
    transactionError: failure ? refreshFailure : null,
    fetchNextPage: query.fetchNextPage,
    view: {
      items,
      nextCursor,
      busy: query.isFetching,
      loadingMore: query.isFetchingNextPage,
      error: cause ? sourceErrorFromUnknown(source, cause) : null,
      retry: () => retryUserRead(() => retry({ cancelRefetch: false }))
    }
  };
}

export function useUserController({
  active,
  notify,
  onRetryIdentityStatus,
  openLogin,
  readerData,
  showLinuxDoVerification,
  showNodeSeekVerification,
  requestYaohuoVerification,
  showYaohuoLogin,
  readGateway,
  user
}: {
  active: boolean;
  notify: (message: string) => void;
  onRetryIdentityStatus: (source: SessionSource) => Promise<unknown> | unknown;
  readerData: ReaderView;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  openLogin: (site: SessionSource, message?: string) => void;
  showNodeSeekVerification: (message: string, recovery: ReadRecovery) => void;
  showYaohuoLogin: (message?: string) => void;
  requestYaohuoVerification: (message: string, recovery: ReadRecovery) => boolean | void;
  readGateway: UserReadGateway;
  user: UserReference;
}) {
  const queryClient = useQueryClient();
  const refreshOwner = useId();
  const [handledUserErrors] = useState(() => ({
    profile: new WeakMap<Query, number>(),
    resolution: new WeakMap<Query, number>(),
    replies: new WeakMap<Query, number>(),
    topics: new WeakMap<Query, number>(),
    notifiedRefreshes: new WeakSet<UserRefreshError>()
  }));
  const selectedUser = useMemo(
    () => normalizeUserReference(user),
    [user.avatar, user.displayName, user.id, user.source, user.url, user.username]
  );
  const selectedSource = selectedUser?.source || 'v2ex';
  const selectedUsername = selectedUser?.username || '';
  const selectedNeedsResolution = Boolean(
    selectedUser?.source === 'nodeseek' && !nodeSeekUserIdFromValue(selectedUser.id) && selectedUsername
  );
  const { 'user-resolution': resolutionReadPlan, 'user-profile': profileReadPlan } = readGateway.getReadPlans(
    selectedSource,
    'user-resolution',
    'user-profile'
  );
  const resolutionKey = useMemo(
    () => forumQueryKeys.userResolution(resolutionReadPlan, selectedUsername),
    [resolutionReadPlan.cacheScope, resolutionReadPlan.sessionEpoch, selectedSource, selectedUsername]
  );
  const resolutionEnabled = Boolean(selectedNeedsResolution && active);
  const resolutionOptions = {
    queryKey: resolutionKey,
    enabled: resolutionEnabled,
    subscribed: active,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const trace = beginDiagnosticTrace('user', 'resolveUser', {
        source: 'nodeseek',
        userRef: diagnosticRef('user', `nodeseek:${selectedUsername}`)
      });
      try {
        markDiagnosticStage(trace, 'guard', { source: 'nodeseek', state: 'resolve' });
        const resolved = await readGateway.resolveNodeSeekUser(
          {
            username: selectedUsername,
            signal
          },
          { plan: resolutionReadPlan, trace }
        );
        if (!/^\d+$/.test(resolved.id || '')) {
          throw new Error('NodeSeek 用户名解析结果缺少数字用户 ID');
        }
        finishDiagnosticTrace(trace, 'success', { source: 'nodeseek' });
        return resolved;
      } catch (error) {
        finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
          source: 'nodeseek',
          reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      }
    }
  };
  const resolutionQuery = useQuery(resolutionOptions);
  const canonicalUser = selectedNeedsResolution ? resolutionQuery.data || null : selectedUser;
  const identity = canonicalUser?.id || '';
  const loginReadKey = `${selectedSource}:${identity}`;
  const handledYaohuoLoginReadKeyRef = useRef<string | null>(null);
  const profileSessionEpoch = profileReadPlan.sessionEpoch;
  const profileKey = useMemo(
    () => forumQueryKeys.user(profileReadPlan, identity),
    [profileSessionEpoch, identity, profileReadPlan.cacheScope, selectedSource]
  );
  const topicKey = useMemo(() => forumQueryKeys.userLane(profileKey, 'topics'), [profileKey]);
  const replyKey = useMemo(() => forumQueryKeys.userLane(profileKey, 'replies'), [profileKey]);
  const refreshKey = useMemo(() => forumQueryKeys.userRefresh(profileKey, refreshOwner), [profileKey, refreshOwner]);
  const readScope = hashKey([profileKey, selectedNeedsResolution ? resolutionKey : null]);
  const recoveryScope = hashKey([selectedSource, selectedUser?.id, selectedUsername, profileSessionEpoch]);
  const activeRecovery = useScopedVisit(active ? recoveryScope : null);
  const activeRead = useScopedVisit(active ? readScope : null);
  const refreshingRead = useRef<typeof activeRead | null>(null);
  const enabled = Boolean(canonicalUser && identity && active);
  const refreshQuery = useQuery<UserRefresh | null>({
    queryKey: refreshKey,
    queryFn: skipToken,
    enabled: false,
    subscribed: active
  });

  const profileOptions = {
    queryKey: profileKey,
    enabled,
    subscribed: active,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const user = canonicalUser;
      if (!user?.id) throw new Error('用户信息不完整');
      const trace = beginDiagnosticTrace('user', 'open', {
        source: user.source,
        userRef: diagnosticRef('user', `${user.source}:${identity}`)
      });
      try {
        markDiagnosticStage(trace, 'guard', { source: user.source, state: 'open' });
        const profile = await readGateway.getUserDetails(
          {
            source: user.source,
            id: user.id,
            username: user.username,
            signal
          },
          { plan: profileReadPlan, trace }
        );
        if (sourceDiagnosticSummary(profile)?.isParseEmpty) {
          throw new Error('用户主页解析为空，无法显示，请重试。');
        }
        markDiagnosticStage(trace, 'apply', {
          source: user.source,
          state: 'success'
        });
        finishDiagnosticTrace(trace, 'success', { source: user.source });
        return profile;
      } catch (error) {
        finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
          source: user.source,
          reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      }
    }
  };
  const profileQuery = useQuery(profileOptions);

  const profile = profileQuery.data;
  function activityQuery<Page extends UserActivityPage<unknown>>(
    queryKey: QueryKey,
    label: '主题' | '回复',
    load: (...args: Parameters<UserReadGateway['getUserTopics']>) => Promise<Page>
  ) {
    async function read(details: UserDetails, cursor: string | null, signal: AbortSignal) {
      const page = await load({ source: details.source, profile: details, cursor, signal }, { plan: profileReadPlan });
      if (sourceDiagnosticSummary(page)?.isParseEmpty) throw new Error(`用户${label}响应无法解析`);
      return page;
    }
    const options: UserActivityOptions<Page> = {
      queryKey,
      enabled: enabled && Boolean(profile),
      subscribed: active,
      initialPageParam: null,
      queryFn: async ({ pageParam, signal }) => {
        if (!profile) throw new Error('用户资料尚未读取');
        return read(profile, pageParam, signal);
      },
      getNextPageParam: (_page, pages, _cursor, pageParams) => activityCursor({ pages, pageParams }) ?? undefined
    };
    return { read, options };
  }
  const { read: readTopics, options: topicOptions } = activityQuery(topicKey, '主题', readGateway.getUserTopics);
  const { read: readReplies, options: replyOptions } = activityQuery(replyKey, '回复', readGateway.getUserReplies);
  const refreshFailure = refreshQuery.error instanceof UserRefreshError ? refreshQuery.error : null;
  const profileRefreshFailure = refreshFailure?.currentFailure('profile', queryClient.getQueryState(profileKey));
  const [projectTopics] = useState(() => createTopicPageProjection());
  const [projectReplies] = useState(() =>
    createUniquePageProjection<UserReplyActivity>((reply) => `${reply.source}:${reply.id}`)
  );
  const owner = { source: selectedSource, refreshFailure, retryUserRead };
  const topics = useActivityList('topics', topicOptions, projectTopics, owner);
  const replies = useActivityList('replies', replyOptions, projectReplies, owner);
  const resolutionError = selectedNeedsResolution ? resolutionQuery.error : null;
  const profileError = profileRefreshFailure?.cause ?? profileQuery.error;
  const queryError = resolutionError || profileError;
  const userError = queryError && selectedUser ? sourceErrorFromUnknown(selectedUser.source, queryError) : null;
  const currentUserFollowed = Boolean(profile && isUserFollowed(readerData, profile));

  const showYaohuoLoginForRead = useCallback(
    (message: string) => {
      if (!activeRead.isCurrent() || handledYaohuoLoginReadKeyRef.current === loginReadKey) return;
      handledYaohuoLoginReadKeyRef.current = loginReadKey;
      showYaohuoLogin(message);
    },
    [activeRead, loginReadKey, showYaohuoLogin]
  );

  // Retries can reuse the same error and timestamp. claimReadError deduplicates by query and revision.
  useEffect(() => {
    if (!selectedUser || !(resolutionError || profileError || topics.cause || replies.cause)) return;
    const { source } = selectedUser;

    function handleError(
      lane: UserErrorLane,
      queryKey: QueryKey,
      error: unknown,
      resume: ResumeUserRead,
      transactionError?: UserRefreshError | null
    ) {
      if (!error || !activeRead.isCurrent() || !activeRecovery.isCurrent()) return;
      const handled = handledUserErrors[lane];
      if (!claimReadError(queryClient, handled, transactionError ? refreshKey : queryKey, transactionError ?? error))
        return;
      const sourceError = sourceErrorFromUnknown(source, error);
      const action = sourceReadAction(source, sourceError);
      if (action?.type === 'verify') {
        const canonicalMatches = () =>
          !selectedNeedsResolution ||
          queryClient.getQueryData<UserReference>(resolutionKey)?.id === (identity || undefined);
        const ownsRoute = activeRecovery.isCurrent;
        const isCurrent = () => ownsRoute() && canonicalMatches();
        const plan = lane === 'resolution' ? resolutionReadPlan : profileReadPlan;
        const recovery: ReadRecovery = {
          queryKey,
          plans: [plan],
          isCurrent,
          resume: async (signal) => {
            if (!isCurrent()) return 'stale';
            const ownsRead = () =>
              ownsRoute() &&
              (lane === 'resolution' || canonicalMatches()) &&
              sameReadAccess(plan, readGateway.getReadPlan(source, plan.operation));
            const result = await resume(ownsRead, signal);
            if (result.kind === 'failed') {
              claimReadError(queryClient, handled, queryKey, result.error);
              return sourceReadRecoveryOutcome(source, result.error);
            }
            return result.kind === 'success' ? 'completed' : 'stale';
          }
        };
        if (action.source === 'linuxdo') void showLinuxDoVerification(action.message, recovery);
        else if (action.source === 'yaohuo') requestYaohuoVerification(action.message, recovery);
        else showNodeSeekVerification(action.message, recovery);
      } else if (action?.type === 'login') {
        showYaohuoLoginForRead(sourceError.kind === 'login-expired' ? '妖火登录已失效，请重新登录。' : action.message);
      } else if (!transactionError || !handledUserErrors.notifiedRefreshes.has(transactionError)) {
        if (transactionError) handledUserErrors.notifiedRefreshes.add(transactionError);
        notify(sourceError.message);
      }
    }

    handleError('resolution', resolutionKey, resolutionError, (ownsRead, signal) =>
      resumeExactQuery(queryClient, resolutionOptions, ownsRead, signal)
    );
    handleError(
      'profile',
      profileKey,
      profileError,
      (ownsRead, signal) => resumeExactQuery(queryClient, profileOptions, ownsRead, signal),
      profileRefreshFailure ? refreshFailure : null
    );
    for (const list of [topics, replies]) {
      handleError(list.tab, list.queryKey, list.cause, list.resume, list.transactionError);
    }
  });

  async function refreshUser(): Promise<ReadResumeOutcome> {
    if (!activeRead.isCurrent() || !selectedUser || refreshingRead.current === activeRead) return 'stale';
    refreshingRead.current = activeRead;
    try {
      if (selectedUser.source === 'yaohuo') handledYaohuoLoginReadKeyRef.current = null;
      const blockedPlan = selectedNeedsResolution ? resolutionReadPlan : profileReadPlan;
      if (blockedPlan.state === 'blocked') {
        if (
          (blockedPlan.reason === 'identity-pending' || blockedPlan.reason === 'identity-unavailable') &&
          isSessionSource(selectedUser.source)
        ) {
          await onRetryIdentityStatus(selectedUser.source);
        } else if (blockedPlan.reason === 'login-required' && selectedUser.source === 'yaohuo') {
          showYaohuoLoginForRead('请先登录妖火后再读取。');
        } else if (blockedPlan.reason === 'login-required' && selectedUser.source === 'nodeseek') {
          openLogin('nodeseek', '请先登录 NodeSeek 后再打开用户主页');
        }
        return 'stale';
      }
      if (selectedNeedsResolution && !resolutionQuery.data) {
        const result = await resolutionQuery.refetch({ cancelRefetch: true });
        return result.isError ? 'failed' : 'completed';
      }
      if (!identity) return 'completed';
      await Promise.all(
        [profileKey, topicKey, replyKey].map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true }))
      );
      if (!activeRead.isCurrent()) return 'stale';
      const previous = queryClient.getQueryState(refreshKey);
      const refreshEntry = getQueryEntry(queryClient, refreshKey);
      await queryClient.fetchQuery({
        queryKey: refreshKey,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          const cancel = (): never => {
            if (!signal.aborted) void refreshEntry?.cancel({ revert: true });
            throw new CancelledError({ revert: true });
          };
          const profile = await profileOptions.queryFn({ signal }).catch((error: unknown) => {
            if (signal.aborted || !activeRead.isCurrent() || isCanceledRequest(error)) return cancel();
            throw new UserRefreshError({
              profile: { cause: error, queryState: queryClient.getQueryState(profileKey) }
            });
          });
          if (signal.aborted || !activeRead.isCurrent()) return cancel();
          const [topics, replies] = await Promise.allSettled([
            readTopics(profile, null, signal),
            readReplies(profile, null, signal)
          ]);
          if (signal.aborted || !activeRead.isCurrent()) return cancel();
          if (topics.status === 'rejected' || replies.status === 'rejected') {
            if (
              (topics.status === 'rejected' && isCanceledRequest(topics.reason)) ||
              (replies.status === 'rejected' && isCanceledRequest(replies.reason))
            )
              return cancel();
            throw new UserRefreshError({
              ...(topics.status === 'rejected'
                ? { topics: { cause: topics.reason, queryState: queryClient.getQueryState(topicKey) } }
                : {}),
              ...(replies.status === 'rejected'
                ? { replies: { cause: replies.reason, queryState: queryClient.getQueryState(replyKey) } }
                : {})
            });
          }
          return { profile, topics: topics.value, replies: replies.value };
        }
      });
      const committed = queryClient.getQueryState<UserRefresh | null>(refreshKey);
      if (!activeRead.isCurrent() || !committed?.data || committed.dataUpdateCount <= (previous?.dataUpdateCount ?? 0))
        return 'stale';
      const { profile, topics, replies } = committed.data;
      notifyManager.batch(() => {
        queryClient.setQueryData(refreshKey, null);
        queryClient.setQueryData<UserDetails>(profileKey, profile);
        queryClient.setQueryData<UserActivityData<UserTopicsPage>>(topicKey, {
          pages: [topics],
          pageParams: [null]
        });
        queryClient.setQueryData<UserActivityData<UserRepliesPage>>(replyKey, {
          pages: [replies],
          pageParams: [null]
        });
      });
      return 'completed';
    } catch (error) {
      return !activeRead.isCurrent() || isCancelledError(error) || isCanceledRequest(error) ? 'stale' : 'failed';
    } finally {
      if (refreshingRead.current === activeRead) refreshingRead.current = null;
    }
  }

  const fetchMoreTopics = topics.fetchNextPage;
  const fetchMoreReplies = replies.fetchNextPage;
  const loadMoreActivity = useCallback(
    async (tab: UserActivityTab): Promise<ReadResumeOutcome> => {
      if (!activeRead.isCurrent() || refreshingRead.current === activeRead) return 'stale';
      if (!profileQuery.data || queryClient.getQueryState(profileKey)?.fetchStatus === 'fetching') return 'completed';
      const key = tab === 'topics' ? topicKey : replyKey;
      const state = queryClient.getQueryState<UserActivityData<UserActivityPage<unknown>>>(key);
      if (state?.fetchStatus !== 'idle' || !activityCursor(state.data)) return 'completed';
      const fetchPage = tab === 'topics' ? fetchMoreTopics : fetchMoreReplies;
      const result = await fetchPage({ cancelRefetch: false });
      if (!activeRead.isCurrent()) return 'stale';
      return result.isError ? 'failed' : 'completed';
    },
    [activeRead, fetchMoreReplies, fetchMoreTopics, profileKey, profileQuery.data, queryClient, replyKey, topicKey]
  );

  function retryUserRead(read: RetryUserRead) {
    if (!activeRead.isCurrent() || refreshingRead.current === activeRead) return;
    if (selectedSource === 'yaohuo') handledYaohuoLoginReadKeyRef.current = null;
    return read();
  }

  return {
    currentUserFollowed,
    loadMoreActivity,
    refreshUser,
    selectedUser,
    userBusy:
      (resolutionQuery.isFetching && resolutionEnabled) ||
      (enabled && (profileQuery.isFetching || refreshQuery.isFetching)),
    userError,
    activity: { topics: topics.view, replies: replies.view },
    retryUserProfile: () =>
      (selectedNeedsResolution && !identity) ||
      (profileReadPlan.state === 'blocked' &&
        (profileReadPlan.reason === 'identity-pending' || profileReadPlan.reason === 'identity-unavailable'))
        ? refreshUser()
        : retryUserRead(() => profileQuery.refetch({ cancelRefetch: false })),
    userProfile: profile ?? null
  };
}
