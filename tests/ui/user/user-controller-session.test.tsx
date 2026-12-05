import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { QueryObserver } from '@tanstack/react-query';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { useUserController } from '@/features/user/useUserController';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import {
  annotateSourceDiagnosticSummary,
  copySourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { ReadGateway } from '@/sources/readGateway';
import type { Source, UserProfile, UserReference } from '@/domain/forum/models';
import { createSessionReadPlan } from '../sessionReadPlan';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { QueryTestWrapper } from '../QueryTestWrapper';

type UserFixtureRead = (
  request: Parameters<ReadGateway['getUserDetails']>[0] & { cursor?: string | null; cursorType?: 'topics' | 'replies' },
  context?: Parameters<ReadGateway['getUserDetails']>[1]
) => Promise<UserProfile>;

function renderHook<Result>(callback: () => Result) {
  return renderNativeHook(callback, { wrapper: QueryTestWrapper });
}

const user: UserProfile = {
  source: 'nodeseek',
  id: '1',
  username: 'alice',
  displayName: 'Alice',
  url: 'https://www.nodeseek.com/space/1',
  topics: []
};

function renderUserController({
  getActive = () => true,
  getIdentityBarriers = () => [],
  getIdentityTrust,
  getSessionEpochs = () => initialForumSessionEpochs,
  getSourceEnabled = () => true,
  getUser = () => user,
  getUserProfile,
  notify = jest.fn<(message: string) => void>(),
  onRetryIdentityStatus = jest.fn(),
  resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(),
  showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>(),
  showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>(),
  showYaohuoLogin = jest.fn<(message?: string) => void>()
}: {
  getActive?: () => boolean;
  getIdentityBarriers?: () => SessionSource[];
  getIdentityTrust?: (source: SessionRuntimeSnapshot['source']) => SessionRuntimeSnapshot['identityTrust'];
  getSessionEpochs?: () => ForumSessionEpochs;
  getSourceEnabled?: (source: Source) => boolean;
  getUser?: () => UserReference;
  getUserProfile: UserFixtureRead;
  notify?: (message: string) => void;
  onRetryIdentityStatus?: (source: Source) => Promise<unknown> | unknown;
  resolveNodeSeekUser?: ReadGateway['resolveNodeSeekUser'];
  showLinuxDoVerification?: (message?: string, recovery?: ReadRecovery) => void;
  showNodeSeekVerification?: (message?: string, recovery?: ReadRecovery) => void;
  showYaohuoLogin?: (message?: string) => void;
}) {
  // Session fixtures provide all lanes together. Adapt only this fixture to the split read boundary;
  // independent source failures are exercised through the real gateway in user-activity-reads.test.tsx.
  const firstPages = new Map<string, UserProfile>();
  const firstPageKey = (profile: Pick<UserProfile, 'source' | 'id'>, context: Parameters<UserFixtureRead>[1]) =>
    JSON.stringify([profile.source, profile.id, context?.plan?.cacheScope]);
  const getUserDetails: ReadGateway['getUserDetails'] = async (request, context) => {
    const value = await getUserProfile(request, context);
    if (!request.signal?.aborted) firstPages.set(firstPageKey(value, context), value);
    const { topics, replies, hasMoreTopics, hasMoreReplies, nextTopicsCursor, nextRepliesCursor, ...details } = value;
    return copySourceDiagnosticSummary(details, value);
  };
  const getUserTopics: ReadGateway['getUserTopics'] = async (request, context) => {
    const value = request.cursor
      ? await getUserProfile(
          { ...request, id: request.profile.id, username: request.profile.username, cursorType: 'topics' },
          context
        )
      : firstPages.get(firstPageKey(request.profile, context));
    if (!value) throw new Error('Missing profile fixture');
    return { topics: value.topics, hasMoreTopics: value.hasMoreTopics, nextTopicsCursor: value.nextTopicsCursor };
  };
  const getUserReplies: ReadGateway['getUserReplies'] = async (request, context) => {
    const value = request.cursor
      ? await getUserProfile(
          { ...request, id: request.profile.id, username: request.profile.username, cursorType: 'replies' },
          context
        )
      : firstPages.get(firstPageKey(request.profile, context));
    if (!value) throw new Error('Missing profile fixture');
    return { replies: value.replies, hasMoreReplies: value.hasMoreReplies, nextRepliesCursor: value.nextRepliesCursor };
  };
  return renderHook(() =>
    useUserController({
      active: getActive(),
      sessionEpochs: getSessionEpochs(),
      notify,
      onRetryIdentityStatus,
      readerData: createEmptyReaderData(),
      showLinuxDoVerification,
      showNodeSeekVerification,
      showYaohuoLogin,
      readGateway: {
        getReadPlan: createSessionReadPlan({
          getIdentityBarriers,
          getIdentityTrust,
          getSessionEpochs,
          getSourceEnabled
        }),
        getUserDetails,
        getUserTopics,
        getUserReplies,
        resolveNodeSeekUser
      } as unknown as ReadGateway,
      user: getUser()
    })
  );
}

describe('user query controller', () => {
  it.each([
    { source: 'v2ex', id: 'alice', remount: false },
    { source: 'nodeseek', id: '123', remount: false },
    { source: 'v2ex', id: 'alice', remount: true },
    { source: 'nodeseek', id: '123', remount: true }
  ] as const)(
    'ignores cached username resolution errors for $source with an ID, remount=$remount',
    async ({ source, id, remount }) => {
      let selected: UserReference = {
        source: 'nodeseek',
        username: 'alice',
        url: 'https://www.nodeseek.com/member?t=alice'
      };
      const notify = jest.fn<(message: string) => void>();
      const showNodeSeekVerification = jest.fn();
      const showLinuxDoVerification = jest.fn();
      const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => {
        throw new Error('username resolver failed');
      });
      const options = {
        getUser: () => selected,
        getUserProfile: async () => ({ ...user, ...selected, id: selected.id!, topics: [] }),
        notify,
        resolveNodeSeekUser,
        showNodeSeekVerification,
        showLinuxDoVerification
      };
      let hook = await renderUserController(options);
      try {
        await waitFor(() => expect(hook.result.current.userError?.message).toBe('username resolver failed'));
        expect(notify).toHaveBeenCalledTimes(1);
        notify.mockClear();
        selected = {
          source,
          id,
          username: 'alice',
          url: source === 'v2ex' ? 'https://www.v2ex.com/member/alice' : 'https://www.nodeseek.com/space/123'
        };
        if (remount) {
          await hook.unmount();
          hook = await renderUserController(options);
        } else {
          await hook.rerender(undefined);
        }
        await waitFor(() => expect(hook.result.current.userProfile?.source).toBe(source));
        expect(hook.result.current.userError).toBeNull();
        expect(notify).not.toHaveBeenCalled();
        expect(showNodeSeekVerification).not.toHaveBeenCalled();
        expect(showLinuxDoVerification).not.toHaveBeenCalled();
        expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1);
      } finally {
        await hook.unmount();
      }
    }
  );

  it('reads a public LinuxDo User while account identity remains pending', async () => {
    const requested: UserReference = {
      source: 'linuxdo',
      id: '7',
      username: 'alice',
      url: 'https://linux.do/u/alice'
    };
    const profile: UserProfile = { ...user, ...requested, displayName: 'Alice', topics: [] };
    const getUserProfile = jest.fn<UserFixtureRead>(async () => profile);
    const hook = await renderUserController({
      getIdentityBarriers: () => ['linuxdo'],
      getUser: () => requested,
      getUserProfile
    });

    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(hook.result.current.userProfile).toEqual(
        expect.objectContaining({ source: profile.source, id: profile.id, username: profile.username })
      )
    );
    expect(getUserProfile).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'linuxdo' }),
      expect.objectContaining({ plan: expect.objectContaining({ cacheScope: 'public:omit' }) })
    );
  });

  it('settles pending NodeSeek username resolution as a terminal blocked result', async () => {
    const requested: UserReference = {
      source: 'nodeseek',
      username: 'alice',
      url: 'https://www.nodeseek.com/member?t=alice'
    };
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => {
      throw Object.assign(new Error('登录状态暂时无法确认'), {
        kind: 'login-required' as const,
        reason: 'identity-pending',
        retryable: true,
        source: 'nodeseek' as const
      });
    });
    const hook = await renderUserController({
      getIdentityBarriers: () => ['nodeseek'],
      getUser: () => requested,
      getUserProfile: jest.fn<UserFixtureRead>(),
      resolveNodeSeekUser
    });

    await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.userError).not.toBeNull());
    expect(hook.result.current.userBusy).toBe(false);
  });

  it('retries an unknown strict User by reconciling identity without replaying transport', async () => {
    const requested: UserReference = {
      source: 'yaohuo',
      id: '7',
      username: 'alice',
      url: 'https://www.yaohuo.me/space-7.html'
    };
    const onRetryIdentityStatus = jest.fn(async (_source: Source) => undefined);
    const getUserProfile = jest.fn<UserFixtureRead>(async () => {
      throw Object.assign(new Error('登录状态核对失败，请重试'), {
        kind: 'ordinary' as const,
        reason: 'identity-unavailable',
        retryable: true,
        source: 'yaohuo' as const
      });
    });
    const hook = await renderUserController({
      getIdentityTrust: () => 'unknown',
      getUser: () => requested,
      getUserProfile,
      onRetryIdentityStatus
    });
    await waitFor(() => expect(hook.result.current.userError?.message).toBe('登录状态核对失败，请重试'));
    expect(hook.result.current.userBusy).toBe(false);

    await act(async () => {
      await expect(hook.result.current.refreshUser()).resolves.toBe('stale');
    });

    expect(onRetryIdentityStatus).toHaveBeenCalledTimes(1);
    expect(onRetryIdentityStatus).toHaveBeenCalledWith('yaohuo');
    expect(getUserProfile).toHaveBeenCalledTimes(1);
    await act(async () => {
      await hook.result.current.retryUserProfile();
    });
    expect(onRetryIdentityStatus).toHaveBeenCalledTimes(2);
    expect(getUserProfile).toHaveBeenCalledTimes(1);
  });

  it('opens Yaohuo login for a typed anonymous User block', async () => {
    const requested: UserReference = {
      source: 'yaohuo',
      id: '7',
      username: 'alice',
      url: 'https://www.yaohuo.me/space-7.html'
    };
    const showYaohuoLogin = jest.fn();
    const getUserProfile = jest.fn<UserFixtureRead>(async () => {
      throw Object.assign(new Error('请先登录该内容源'), {
        kind: 'login-required' as const,
        loginRequired: true,
        reason: 'login-required',
        source: 'yaohuo' as const
      });
    });
    await renderUserController({
      getIdentityTrust: () => 'none',
      getUser: () => requested,
      getUserProfile,
      showYaohuoLogin
    });

    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
    expect(showYaohuoLogin).toHaveBeenCalledWith('请先登录该内容源');
  });

  it('keeps dismissed Yaohuo User login closed through identity reconciliation until explicit retry', async () => {
    let requested: UserReference = {
      source: 'yaohuo',
      id: '7',
      username: 'alice',
      url: 'https://www.yaohuo.me/space-7.html'
    };
    let identityBarriers: SessionSource[] = [];
    let identityTrust: SessionRuntimeSnapshot['identityTrust'] = 'none';
    let active = true;
    let sessionEpochs = initialForumSessionEpochs;
    const showYaohuoLogin = jest.fn<(message?: string) => void>();
    const getUserProfile = jest.fn<UserFixtureRead>(async () => {
      const reason = identityBarriers.length
        ? 'identity-pending'
        : identityTrust === 'unknown'
          ? 'identity-unavailable'
          : 'login-required';
      throw Object.assign(new Error(reason), {
        kind: reason === 'login-required' ? 'login-required' : 'ordinary',
        reason,
        source: 'yaohuo'
      });
    });
    const hook = await renderUserController({
      getActive: () => active,
      getIdentityBarriers: () => identityBarriers,
      getIdentityTrust: () => identityTrust,
      getSessionEpochs: () => sessionEpochs,
      getUser: () => requested,
      getUserProfile,
      showYaohuoLogin
    });
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));

    for (const phase of ['open', 'unknown', 'anonymous', 'open', 'anonymous'] as const) {
      const before = getUserProfile.mock.calls.length;
      identityBarriers = phase === 'open' ? ['yaohuo'] : [];
      identityTrust = phase === 'unknown' ? 'unknown' : 'none';
      if (phase === 'anonymous') sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
      await act(async () => hook.rerender(undefined));
      await waitFor(() => expect(getUserProfile.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(hook.result.current.userBusy).toBe(false));
      expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    }

    await act(async () => hook.rerender(undefined));
    active = false;
    await act(async () => hook.rerender(undefined));
    active = true;
    await act(async () => hook.rerender(undefined));
    await waitFor(() => expect(hook.result.current.userBusy).toBe(false));
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);

    await act(async () => {
      await expect(hook.result.current.refreshUser()).resolves.toBe('stale');
    });
    expect(showYaohuoLogin).toHaveBeenCalledTimes(2);
    for (const open of [true, false]) {
      const before = getUserProfile.mock.calls.length;
      identityBarriers = open ? ['yaohuo'] : [];
      await act(async () => hook.rerender(undefined));
      await waitFor(() => expect(getUserProfile.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() =>
        expect(hook.result.current.userError?.reason).toBe(open ? 'identity-pending' : 'login-required')
      );
      expect(showYaohuoLogin).toHaveBeenCalledTimes(2);
    }
    const previousErrorAt = appQueryClient
      .getQueryCache()
      .findAll({ queryKey: ['forum', 'yaohuo', 'user'] })
      .find((query) => query.isActive())?.state.errorUpdatedAt;
    if (!previousErrorAt) throw new Error('Expected the settled current User error');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(previousErrorAt);
    try {
      await act(async () => {
        await hook.result.current.retryUserProfile();
      });
    } finally {
      clock.mockRestore();
    }
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(3));
    const loginFailure = Object.assign(new Error('login-required'), {
      kind: 'login-required',
      reason: 'login-required',
      source: 'yaohuo'
    });
    getUserProfile.mockImplementation(async () => {
      throw loginFailure;
    });
    const sharedErrorAt = Date.now();
    const sharedClock = jest.spyOn(Date, 'now').mockReturnValue(sharedErrorAt);
    try {
      for (const [id, count] of [
        ['8', 4],
        ['7', 5]
      ] as const) {
        const queryKey = forumQueryKeys.user({
          source: 'yaohuo',
          userId: id,
          scope: sessionEpochs,
          readPlanScope: 'blocked:login-required'
        });
        const previousErrors = appQueryClient.getQueryState(queryKey)?.errorUpdateCount || 0;
        requested = { ...requested, id };
        await act(async () => hook.rerender(undefined));
        await waitFor(() => {
          const state = appQueryClient.getQueryState(queryKey);
          expect(state?.status).toBe('error');
          expect(state?.fetchStatus).toBe('idle');
          expect(state?.error).toBe(loginFailure);
          expect(state?.errorUpdateCount).toBeGreaterThan(previousErrors);
          expect(state?.errorUpdatedAt).toBe(sharedErrorAt);
        });
        await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(count));
      }
      await act(async () => hook.rerender(undefined));
      expect(showYaohuoLogin).toHaveBeenCalledTimes(5);
      const retryKey = forumQueryKeys.user({
        source: 'yaohuo',
        userId: '7',
        scope: sessionEpochs,
        readPlanScope: 'blocked:login-required'
      });
      const previousRetryErrors = appQueryClient.getQueryState(retryKey)?.errorUpdateCount || 0;
      await act(async () => {
        await hook.result.current.retryUserProfile();
      });
      await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(6));
      const retried = appQueryClient.getQueryState(retryKey);
      expect(retried?.error).toBe(loginFailure);
      expect(retried?.errorUpdatedAt).toBe(sharedErrorAt);
      expect(retried?.errorUpdateCount).toBeGreaterThan(previousRetryErrors);
    } finally {
      sharedClock.mockRestore();
    }
  });

  it('waits for a cached Yaohuo profile retry before reporting its result', async () => {
    const profile: UserProfile = { ...user, source: 'yaohuo', id: '7', url: 'https://www.yaohuo.me/space-7.html' };
    const retry = Promise.withResolvers<UserProfile>();
    const updated = { ...profile, displayName: '重试返回的昵称' };
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce(profile)
      .mockRejectedValueOnce(Object.assign(new Error('妖火需要登录'), { kind: 'login-required', source: 'yaohuo' }))
      .mockImplementationOnce(() => retry.promise);
    const showYaohuoLogin = jest.fn();
    let requestedUser = profile;
    const hook = await renderUserController({ getUser: () => requestedUser, getUserProfile, showYaohuoLogin });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('7'));
    await act(async () => {
      await hook.result.current.refreshUser();
    });
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
    let pending: Promise<unknown> | undefined;
    await act(async () => {
      pending = hook.result.current.retryUserProfile();
    });
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
    try {
      requestedUser = { ...profile, displayName: '更新后的昵称' };
      await hook.rerender(undefined);
      await waitFor(() => expect(hook.result.current.userBusy).toBe(true));
      expect(hook.result.current.userProfile?.displayName).toBe(profile.displayName);
      expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        retry.resolve(updated);
        await pending;
      });
    }
    await waitFor(() => expect(hook.result.current.userProfile?.displayName).toBe(updated.displayName));
    expect(hook.result.current.userBusy).toBe(false);
    expect(hook.result.current.userError).toBeNull();
  });

  it('deduplicates concurrent Yaohuo activity failures and rearms each explicit lane retry', async () => {
    const profile: UserProfile = {
      ...user,
      source: 'yaohuo',
      id: '7',
      url: 'https://www.yaohuo.me/space-7.html',
      replies: [],
      hasMoreTopics: true,
      nextTopicsCursor: 'topics-2',
      hasMoreReplies: true,
      nextRepliesCursor: 'replies-2'
    };
    const pending = Promise.withResolvers<void>();
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursorType }) => {
      if (!cursorType) return profile;
      await pending.promise;
      throw Object.assign(new Error('妖火需要登录'), { kind: 'login-required', source: 'yaohuo' });
    });
    const showYaohuoLogin = jest.fn<(message?: string) => void>();
    const hook = await renderUserController({ getUser: () => profile, getUserProfile, showYaohuoLogin });
    await waitFor(() => expect(hook.result.current.userProfile?.hasMoreReplies).toBe(true));
    let reads: Promise<unknown>[] = [];
    try {
      await act(async () => {
        reads = [hook.result.current.loadMoreActivity('topics'), hook.result.current.loadMoreActivity('replies')];
      });
      await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
      await act(async () => {
        pending.resolve();
        await Promise.all(reads);
      });
      await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
      for (const [retry, cursor, count] of [
        ['retryUserTopics', 'topics-2', 2],
        ['retryUserReplies', 'replies-2', 3]
      ] as const) {
        const before = getUserProfile.mock.calls.length;
        await act(async () => {
          expect((await hook.result.current[retry]())?.isError).toBe(true);
        });
        expect(getUserProfile.mock.calls.slice(before).map(([request]) => request.cursor)).toEqual([cursor]);
        await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(count));
        await act(async () => hook.rerender(undefined));
        expect(showYaohuoLogin).toHaveBeenCalledTimes(count);
      }
    } finally {
      pending.resolve();
      await Promise.allSettled(reads);
    }
  });

  it('gates route queries and commands while inactive', async () => {
    let active = false;
    let signal: AbortSignal | undefined;
    const pending = Promise.withResolvers<UserProfile>();
    const getUserProfile = jest.fn<UserFixtureRead>(async (request) => {
      signal = request.signal;
      return pending.promise;
    });
    const hook = await renderUserController({ getActive: () => active, getUserProfile });

    await act(async () => {
      await Promise.resolve();
    });
    expect(getUserProfile).not.toHaveBeenCalled();
    await expect(hook.result.current.refreshUser()).resolves.toBe('stale');

    active = true;
    await hook.rerender(undefined);
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    active = false;
    await hook.rerender(undefined);
    await waitFor(() => expect(signal?.aborted).toBe(true));
    await expect(hook.result.current.loadMoreActivity('topics')).resolves.toBe('stale');

    pending.resolve(user);
  });

  it.each(['inactive', 'user', 'epoch', 'unmount'] as const)(
    'ignores a previously queued user retry after %s',
    async (change) => {
      let active = true;
      let selected = user;
      let epochs = initialForumSessionEpochs;
      const replacement = Promise.withResolvers<UserProfile>();
      const getUserProfile = jest
        .fn<UserFixtureRead>()
        .mockResolvedValueOnce(user)
        .mockReturnValue(replacement.promise);
      const hook = await renderUserController({
        getActive: () => active,
        getSessionEpochs: () => epochs,
        getUser: () => selected,
        getUserProfile
      });
      await waitFor(() => expect(hook.result.current.userProfile?.id).toBe(user.id));
      const queuedRetry = hook.result.current.retryUserProfile;

      if (change === 'unmount') await hook.unmount();
      else {
        if (change === 'inactive') active = false;
        if (change === 'user') selected = { ...user, id: '2', username: 'bob' };
        if (change === 'epoch') epochs = { ...initialForumSessionEpochs, nodeseek: 1 };
        await hook.rerender(undefined);
      }
      const hasReplacement = change === 'user' || change === 'epoch';
      const expectedCalls = hasReplacement ? 2 : 1;
      await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(expectedCalls));

      await act(async () => {
        await queuedRetry();
      });
      expect(getUserProfile).toHaveBeenCalledTimes(expectedCalls);
      if (hasReplacement) {
        await act(async () => replacement.resolve({ ...selected, displayName: '新会话资料' }));
        await waitFor(() =>
          expect(hook.result.current.userProfile).toMatchObject({ id: selected.id, displayName: '新会话资料' })
        );
        expect(hook.result.current.userBusy).toBe(false);
      }
    }
  );

  it.each(['topics', 'replies'] as const)(
    'does not paginate when a queued %s request reaches an inactive route',
    async (tab) => {
      let active = true;
      const getUserProfile = jest.fn<UserFixtureRead>().mockResolvedValue({
        ...user,
        replies: [],
        hasMoreTopics: true,
        nextTopicsCursor: 'topics-2',
        hasMoreReplies: true,
        nextRepliesCursor: 'replies-2'
      });
      const hook = await renderUserController({ getActive: () => active, getUserProfile });
      await waitFor(() => {
        expect(hook.result.current.userProfile?.nextTopicsCursor).toBe('topics-2');
        expect(hook.result.current.userProfile?.nextRepliesCursor).toBe('replies-2');
      });
      const queuedPage = hook.result.current.loadMoreActivity;
      active = false;
      await hook.rerender(undefined);

      await act(async () => {
        await expect(queuedPage(tab)).resolves.toBe('stale');
      });
      expect(getUserProfile).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps another visible user page paging when an earlier page delivers a queued refresh', async () => {
    let active = true;
    let pageSignal: AbortSignal | undefined;
    const pendingPage = Promise.withResolvers<UserProfile>();
    const firstPage = { ...user, hasMoreTopics: true, nextTopicsCursor: 'topics-2' };
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursor, signal }) => {
      if (!cursor) return firstPage;
      pageSignal = signal;
      return pendingPage.promise;
    });
    const previous = await renderUserController({ getActive: () => active, getUserProfile });
    await waitFor(() => expect(previous.result.current.userProfile?.nextTopicsCursor).toBe('topics-2'));
    const queuedRefresh = previous.result.current.refreshUser;
    const visible = await renderUserController({ getUserProfile });
    active = false;
    await previous.rerender(undefined);
    let paging!: Promise<unknown>;
    await act(async () => {
      paging = visible.result.current.loadMoreActivity('topics');
    });
    try {
      await waitFor(() => expect(pageSignal).toBeDefined());
      await waitFor(() => expect(visible.result.current.userLoadingMoreTopics).toBe(true));
      await act(async () => {
        await expect(queuedRefresh()).resolves.toBe('stale');
      });
      expect(pageSignal?.aborted).toBe(false);
    } finally {
      await act(async () => {
        pendingPage.resolve({ ...firstPage, hasMoreTopics: false });
        await paging;
      });
    }
    await waitFor(() => expect(visible.result.current.userProfile?.hasMoreTopics).toBe(false));
    expect(visible.result.current.userLoadingMoreTopics).toBe(false);
  });

  it.each([
    { cleanup: 'inactive', shared: false },
    { cleanup: 'unmount', shared: false },
    { cleanup: 'inactive', shared: true },
    { cleanup: 'unmount', shared: true }
  ] as const)(
    'preserves a profile read only for another active observer after $cleanup, shared=$shared',
    async ({ cleanup, shared }) => {
      let active = true;
      let signal: AbortSignal | undefined;
      const pending = Promise.withResolvers<UserProfile>();
      const getUserProfile = jest.fn<UserFixtureRead>(async (request) => {
        signal = request.signal;
        return pending.promise;
      });
      const hook = await renderUserController({ getActive: () => active, getUserProfile });
      await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
      const queryKey = forumQueryKeys.user({
        source: 'nodeseek',
        userId: user.id,
        scope: initialForumSessionEpochs,
        readPlanScope: 'authenticated:0'
      });
      const observer = new QueryObserver(appQueryClient, { queryKey, queryFn: () => pending.promise });
      const unsubscribe = shared ? observer.subscribe(() => undefined) : undefined;

      try {
        if (cleanup === 'unmount') await hook.unmount();
        else {
          active = false;
          await hook.rerender(undefined);
        }
        expect(signal).toBeDefined();
        expect(signal?.aborted).toBe(!shared);

        await act(async () => {
          pending.resolve(user);
          await pending.promise;
        });
        if (shared) await waitFor(() => expect(observer.getCurrentResult().data?.id).toBe(user.id));
        expect(getUserProfile).toHaveBeenCalledTimes(1);
      } finally {
        pending.resolve(user);
        unsubscribe?.();
        if (cleanup !== 'unmount') await hook.unmount();
      }
    }
  );

  it.each(['inactive', 'unmount'] as const)(
    'preserves a shared username resolution when the first page becomes %s',
    async (cleanup) => {
      let active = true;
      const pending = Promise.withResolvers<UserReference>();
      const reference: UserReference = {
        source: 'nodeseek',
        username: 'alice',
        url: 'https://www.nodeseek.com/member?t=alice'
      };
      const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(() => pending.promise);
      const options = { getUser: () => reference, getUserProfile: async () => user, resolveNodeSeekUser };
      const first = await renderUserController({ ...options, getActive: () => active });
      const second = await renderUserController(options);
      try {
        await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
        const signal = resolveNodeSeekUser.mock.calls[0][0].signal;
        if (cleanup === 'unmount') await first.unmount();
        else {
          active = false;
          await first.rerender(undefined);
        }
        expect(signal?.aborted).toBe(false);
        await act(() => pending.resolve(user));
        await waitFor(() => expect(second.result.current.userProfile?.id).toBe(user.id));
      } finally {
        await act(() => pending.resolve(user));
        await second.unmount();
        if (cleanup !== 'unmount') await first.unmount();
      }
    }
  );

  it('resolves a username before loading the canonical NodeSeek profile', async () => {
    const reference: UserReference = {
      source: 'nodeseek',
      username: 'xy',
      url: 'https://www.nodeseek.com/member?t=xy'
    };
    const resolution = Promise.withResolvers<UserReference>();
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => resolution.promise);
    const profile = {
      ...user,
      id: '8052',
      username: 'xy',
      url: 'https://www.nodeseek.com/space/8052',
      hasMoreTopics: true,
      nextTopicsCursor: 'topics-2'
    };
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce(profile)
      .mockResolvedValueOnce({ ...profile, hasMoreTopics: false, nextTopicsCursor: null })
      .mockResolvedValueOnce({ ...profile, bio: '刷新返回的用户简介' });
    const hook = await renderUserController({ getUser: () => reference, getUserProfile, resolveNodeSeekUser });
    await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    expect(getUserProfile).not.toHaveBeenCalled();
    expect(hook.result.current.userBusy).toBe(true);
    expect(hook.result.current.currentUserFollowed).toBe(false);

    await act(async () => {
      resolution.resolve({
        source: 'nodeseek',
        id: '8052',
        username: 'xy',
        url: 'https://www.nodeseek.com/space/8052'
      });
      await resolution.promise;
    });

    await waitFor(() =>
      expect(getUserProfile).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'nodeseek', id: '8052', username: 'xy' }),
        expect.anything()
      )
    );
    await waitFor(() =>
      expect(hook.result.current.userProfile).toMatchObject({
        id: '8052',
        username: 'xy',
        nextTopicsCursor: 'topics-2'
      })
    );

    await act(async () => {
      await hook.result.current.loadMoreActivity('topics');
    });
    await waitFor(() => expect(hook.result.current.userProfile?.nextTopicsCursor).toBeNull());
    expect(getUserProfile.mock.calls.map(([request]) => request.id)).toEqual(['8052', '8052']);

    await act(async () => {
      await hook.result.current.refreshUser();
    });
    await waitFor(() =>
      expect(hook.result.current.userProfile).toMatchObject({ bio: '刷新返回的用户简介', nextTopicsCursor: 'topics-2' })
    );
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1);
    expect(getUserProfile).toHaveBeenCalledTimes(3);
  });

  it('retries a failed resolution only after explicit refresh', async () => {
    const reference: UserReference = {
      source: 'nodeseek',
      username: 'xy',
      url: 'https://www.nodeseek.com/member?t=xy'
    };
    const resolveNodeSeekUser = jest
      .fn<ReadGateway['resolveNodeSeekUser']>()
      .mockRejectedValueOnce(new Error('429 Too Many Requests'))
      .mockResolvedValueOnce({
        source: 'nodeseek',
        id: '8052',
        username: 'xy',
        url: 'https://www.nodeseek.com/space/8052'
      });
    const getUserProfile = jest.fn<UserFixtureRead>(async () => ({
      ...user,
      id: '8052',
      username: 'xy'
    }));
    const hook = await renderUserController({ getUser: () => reference, getUserProfile, resolveNodeSeekUser });
    await waitFor(() => expect(hook.result.current.userError).not.toBeNull());
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1);
    expect(getUserProfile).not.toHaveBeenCalled();

    await act(async () => {
      await hook.result.current.refreshUser();
    });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('8052'));
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(2);
    expect(getUserProfile).toHaveBeenCalledTimes(1);
  });

  it.each(['canonical', 'source', 'username', 'epoch', 'unmount'] as const)(
    'rejects an old username recovery after changing %s',
    async (change) => {
      let selected: UserReference = {
        source: 'nodeseek',
        username: 'alice',
        url: 'https://www.nodeseek.com/member?t=alice'
      };
      let epochs = initialForumSessionEpochs;
      const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
      const resolveNodeSeekUser = jest
        .fn<ReadGateway['resolveNodeSeekUser']>()
        .mockRejectedValue(
          Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), { source: 'nodeseek', reason: 'cloudflare' })
        );
      const hook = await renderUserController({
        getUser: () => selected,
        getSessionEpochs: () => epochs,
        getUserProfile: async () => ({ ...user, ...selected, id: selected.id || '123' }),
        resolveNodeSeekUser,
        showNodeSeekVerification
      });
      try {
        await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
        const recovery = showNodeSeekVerification.mock.calls[0][1]!;
        if (change === 'canonical') selected = { ...selected, id: '123' };
        if (change === 'source')
          selected = { source: 'v2ex', id: 'alice', username: 'alice', url: 'https://www.v2ex.com/member/alice' };
        if (change === 'username')
          selected = { source: 'nodeseek', username: 'bob', url: 'https://www.nodeseek.com/member?t=bob' };
        if (change === 'epoch') epochs = { ...epochs, nodeseek: epochs.nodeseek + 1 };
        if (change === 'unmount') await hook.unmount();
        else await hook.rerender(undefined);
        await waitFor(() =>
          expect(resolveNodeSeekUser).toHaveBeenCalledTimes(change === 'username' || change === 'epoch' ? 2 : 1)
        );
        const calls = resolveNodeSeekUser.mock.calls.length;
        await act(async () => {
          await expect(recovery.resume()).resolves.toBe('stale');
        });
        expect(recovery.isCurrent?.()).toBe(false);
        expect(resolveNodeSeekUser).toHaveBeenCalledTimes(calls);
      } finally {
        await hook.unmount();
      }
    }
  );

  it('ignores a username recovery that settles after the target changes', async () => {
    let selected: UserReference = {
      source: 'nodeseek',
      username: 'alice',
      url: 'https://www.nodeseek.com/member?t=alice'
    };
    const pending = Promise.withResolvers<UserReference>();
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const resolveNodeSeekUser = jest
      .fn<ReadGateway['resolveNodeSeekUser']>()
      .mockRejectedValueOnce(
        Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), { source: 'nodeseek', reason: 'cloudflare' })
      )
      .mockImplementationOnce(({ signal }) => {
        signal?.addEventListener('abort', () => pending.reject(new Error('canceled')), { once: true });
        return pending.promise;
      })
      .mockRejectedValue(new Error('new username failed'));
    const notify = jest.fn<(message: string) => void>();
    const hook = await renderUserController({
      getUser: () => selected,
      getUserProfile: async () => user,
      resolveNodeSeekUser,
      showNodeSeekVerification,
      notify
    });
    let outcome: ReturnType<ReadRecovery['resume']> | undefined;
    try {
      await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
      await act(async () => {
        outcome = showNodeSeekVerification.mock.calls[0][1]!.resume();
      });
      await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(2));
      selected = { source: 'nodeseek', username: 'bob', url: 'https://www.nodeseek.com/member?t=bob' };
      await hook.rerender(undefined);
      await act(async () => {
        pending.resolve({ ...user });
        await expect(outcome).resolves.toBe('stale');
      });
      await waitFor(() => expect(hook.result.current.userError?.message).toBe('new username failed'));
      expect(notify).toHaveBeenCalledWith('new username failed');
    } finally {
      pending.resolve({ ...user });
      await Promise.allSettled([pending.promise, outcome]);
      await hook.unmount();
    }
  });

  it('preserves the exact resolution query for NodeSeek verification recovery', async () => {
    const reference: UserReference = {
      source: 'nodeseek',
      username: 'xy',
      url: 'https://www.nodeseek.com/member?t=xy'
    };
    const resolveNodeSeekUser = jest
      .fn<ReadGateway['resolveNodeSeekUser']>()
      .mockRejectedValueOnce(
        Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
          source: 'nodeseek',
          reason: 'cloudflare'
        })
      )
      .mockResolvedValueOnce({
        source: 'nodeseek',
        id: '8052',
        username: 'xy',
        url: 'https://www.nodeseek.com/space/8052'
      });
    const getUserProfile = jest.fn<UserFixtureRead>(async () => ({
      ...user,
      id: '8052',
      username: 'xy'
    }));
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => reference,
      getUserProfile,
      resolveNodeSeekUser,
      showNodeSeekVerification
    });
    await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
    const recovery = showNodeSeekVerification.mock.calls[0]?.[1];
    expect(recovery?.queryKey).toEqual(expect.arrayContaining(['forum', 'nodeseek', 'user-resolution']));

    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('completed');
    });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('8052'));
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(2);
  });

  it('preserves the exact canonical profile query for NodeSeek verification recovery', async () => {
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockRejectedValueOnce(
        Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
          source: 'nodeseek',
          reason: 'cloudflare'
        })
      )
      .mockResolvedValueOnce({ ...user, id: '1414', username: '男朋友', bio: '验证后返回的用户简介' });
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>();
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => ({
        source: 'nodeseek',
        id: '1414',
        username: '男朋友',
        url: 'https://www.nodeseek.com/space/1414'
      }),
      getUserProfile,
      resolveNodeSeekUser,
      showNodeSeekVerification
    });
    await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
    const recovery = showNodeSeekVerification.mock.calls[0]?.[1];
    expect(recovery?.queryKey).toEqual([
      'forum',
      'nodeseek',
      'user',
      { readPlanScope: 'authenticated:0', sessionEpoch: 0, userId: '1414' }
    ]);

    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('completed');
    });
    await waitFor(() =>
      expect(hook.result.current.userProfile).toMatchObject({
        id: '1414',
        username: '男朋友',
        bio: '验证后返回的用户简介',
        topics: [],
        replies: []
      })
    );
    expect(hook.result.current.userError).toBeNull();
    expect(resolveNodeSeekUser).not.toHaveBeenCalled();
    expect(getUserProfile).toHaveBeenCalledTimes(2);
  });

  it('recovers only the failed NodeSeek activity lane after verification', async () => {
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce({
        ...user,
        id: '1414',
        username: '男朋友',
        hasMoreTopics: true,
        nextTopicsCursor: '2'
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
          source: 'nodeseek',
          reason: 'cloudflare'
        })
      );
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => ({
        source: 'nodeseek',
        id: '1414',
        username: '男朋友',
        url: 'https://www.nodeseek.com/space/1414'
      }),
      getUserProfile,
      showNodeSeekVerification
    });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('1414'));
    await act(async () => {
      await hook.result.current.loadMoreActivity('topics');
    });
    await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
    const recovery = showNodeSeekVerification.mock.calls[0]?.[1];
    expect(recovery?.queryKey.at(-1)).toBe('topics');
    getUserProfile.mockResolvedValueOnce({ ...user, id: '1414', username: '男朋友', hasMoreTopics: false });
    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('completed');
    });
    await waitFor(() => expect(hook.result.current.userProfile?.hasMoreTopics).toBe(false));
    expect(hook.result.current.userTopicsError).toBeNull();
    expect(hook.result.current.userTopicsBusy).toBe(false);
    expect(getUserProfile).toHaveBeenCalledTimes(3);
  });

  it('keeps a known logged-out resolution error out of Cloudflare recovery', async () => {
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => {
      throw Object.assign(new Error('请先登录 NodeSeek 后再打开用户主页'), {
        source: 'nodeseek',
        loginRequired: true
      });
    });
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => ({
        source: 'nodeseek',
        username: 'xy',
        url: 'https://www.nodeseek.com/member?t=xy'
      }),
      getUserProfile: jest.fn<UserFixtureRead>(),
      getIdentityTrust: () => 'none',
      resolveNodeSeekUser,
      showNodeSeekVerification
    });
    await waitFor(() => expect(hook.result.current.userError?.kind).toBe('login-required'));
    expect(showNodeSeekVerification).not.toHaveBeenCalled();
    await act(async () => {
      await hook.result.current.retryUserProfile();
    });
    expect(showNodeSeekVerification).toHaveBeenCalledWith(expect.stringContaining('登录'));
  });

  it('settles blocked resolution, then re-resolves after trust and epoch changes', async () => {
    const reference: UserReference = {
      source: 'nodeseek',
      username: 'xy',
      url: 'https://www.nodeseek.com/member?t=xy'
    };
    let identityBarriers: SessionSource[] = ['nodeseek'];
    let sessionEpochs = initialForumSessionEpochs;
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => {
      if (identityBarriers.includes('nodeseek')) {
        throw Object.assign(new Error('登录状态暂时无法确认'), {
          kind: 'login-required' as const,
          reason: 'identity-pending',
          source: 'nodeseek' as const
        });
      }
      return {
        source: 'nodeseek',
        id: '8052',
        username: 'xy',
        url: 'https://www.nodeseek.com/space/8052'
      };
    });
    const profile = { ...user, id: '8052', username: 'xy' };
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce({ ...profile, bio: '恢复身份后的资料' })
      .mockResolvedValueOnce({ ...profile, bio: '新会话资料' });
    const hook = await renderUserController({
      getIdentityBarriers: () => identityBarriers,
      getSessionEpochs: () => sessionEpochs,
      getUser: () => reference,
      getUserProfile,
      resolveNodeSeekUser
    });
    await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.userError).not.toBeNull());
    expect(getUserProfile).not.toHaveBeenCalled();

    identityBarriers = [];
    await hook.rerender(undefined);
    await waitFor(() => expect(hook.result.current.userProfile?.bio).toBe('恢复身份后的资料'));
    expect(getUserProfile).toHaveBeenCalledTimes(1);
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(2);

    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    await hook.rerender(undefined);
    await waitFor(() => expect(hook.result.current.userProfile?.bio).toBe('新会话资料'));
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(3);
    expect(getUserProfile).toHaveBeenCalledTimes(2);
  });

  it('cancels an old username resolution when the selected user changes', async () => {
    const oldResolution = Promise.withResolvers<UserReference>();
    let oldSignal: AbortSignal | undefined;
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async ({ signal, username }) => {
      if (username === 'old-user') {
        oldSignal = signal;
        return oldResolution.promise;
      }
      return {
        source: 'nodeseek',
        id: '22',
        username: 'new-user',
        url: 'https://www.nodeseek.com/space/22'
      };
    });
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ id, username }) => ({
      ...user,
      id,
      username: username || id,
      url: `https://www.nodeseek.com/space/${id}`
    }));
    let routeUser: UserReference = {
      source: 'nodeseek',
      username: 'old-user',
      url: 'https://www.nodeseek.com/member?t=old-user'
    };
    const hook = await renderUserController({
      getUser: () => routeUser,
      getUserProfile,
      resolveNodeSeekUser
    });

    await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    await act(async () => {
      routeUser = {
        source: 'nodeseek',
        username: 'new-user',
        url: 'https://www.nodeseek.com/member?t=new-user'
      };
      await hook.rerender(undefined);
    });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('22'));
    expect(oldSignal?.aborted).toBe(true);

    await act(async () => {
      oldResolution.resolve({
        source: 'nodeseek',
        id: '11',
        username: 'old-user',
        url: 'https://www.nodeseek.com/space/11'
      });
      await oldResolution.promise;
    });
    expect(hook.result.current.selectedUser?.username).toBe('new-user');
    expect(hook.result.current.userProfile?.id).toBe('22');
    expect(getUserProfile.mock.calls.map(([request]) => request.id)).toEqual(['22']);
  });

  it('loads the profile once and seeds both pagination lanes without repeating first-page transport', async () => {
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>();
    const getUserProfile = jest.fn<UserFixtureRead>(async () => ({
      ...user,
      topics: [
        {
          source: 'nodeseek',
          id: 'topic-1',
          title: '首屏主题',
          author: 'alice',
          url: 'https://www.nodeseek.com/post-1-1',
          createdAt: '2026-07-20T00:00:00.000Z',
          replyCount: 0
        }
      ],
      replies: []
    }));
    const hook = await renderUserController({ getUserProfile, resolveNodeSeekUser });
    await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(1));

    expect(getUserProfile).toHaveBeenCalledTimes(1);
    expect(resolveNodeSeekUser).not.toHaveBeenCalled();
    expect(getUserProfile.mock.calls[0]?.[0]).not.toHaveProperty('cursorType');
  });

  it('isolates cached authenticated profile from a pending public read', async () => {
    let identityBarriers: SessionSource[] = [];
    const authenticated = { ...user, bio: '仅登录可见的简介' };
    const publicProfile = { ...user, bio: '公开简介' };
    const refreshed = { ...user, bio: '刷新后的公开简介' };
    const publicRead = Promise.withResolvers<UserProfile>();
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce(authenticated)
      .mockReturnValueOnce(publicRead.promise)
      .mockResolvedValueOnce(refreshed);
    const hook = await renderUserController({
      getIdentityBarriers: () => identityBarriers,
      getUserProfile
    });
    await waitFor(() => expect(hook.result.current.userProfile?.bio).toBe(authenticated.bio));

    identityBarriers = ['nodeseek'];
    await hook.rerender(undefined);
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(2));
    try {
      expect(hook.result.current.userBusy).toBe(true);
      expect(hook.result.current.userProfile).toBeNull();
    } finally {
      await act(async () => publicRead.resolve(publicProfile));
    }
    await waitFor(() => expect(hook.result.current.userProfile?.bio).toBe(publicProfile.bio));
    await act(async () => {
      await hook.result.current.refreshUser();
      await hook.result.current.loadMoreActivity('topics');
    });

    expect(getUserProfile).toHaveBeenCalledTimes(3);
    expect(getUserProfile.mock.calls.map(([, context]) => context?.plan?.cacheScope)).toEqual([
      'authenticated:0',
      'public:omit',
      'public:omit'
    ]);
    await waitFor(() =>
      expect(hook.result.current.userProfile).toMatchObject({
        source: user.source,
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        bio: refreshed.bio
      })
    );
  });

  it.each([false, true])(
    'keeps concurrent topic and reply cursors independent when replies finish first: %s',
    async (repliesFirst) => {
      const topicsReady = Promise.withResolvers<void>();
      const repliesReady = Promise.withResolvers<void>();
      const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursorType }) => {
        if (!cursorType) {
          return {
            ...user,
            hasMoreTopics: true,
            nextTopicsCursor: 'topics-2',
            hasMoreReplies: true,
            nextRepliesCursor: 'replies-2'
          };
        }
        await (cursorType === 'topics' ? topicsReady.promise : repliesReady.promise);
        return cursorType === 'topics'
          ? {
              ...user,
              topics: [
                {
                  source: 'nodeseek',
                  id: 'topic-2',
                  title: '第二页主题',
                  author: 'alice',
                  url: 'https://www.nodeseek.com/post-2-1',
                  createdAt: '2026-07-20T00:00:00.000Z',
                  replyCount: 0
                }
              ],
              hasMoreTopics: false,
              nextTopicsCursor: null
            }
          : {
              ...user,
              replies: [
                {
                  source: 'nodeseek',
                  id: 'reply-2',
                  topicId: 'topic-2',
                  topicTitle: '第二页主题',
                  topicUrl: 'https://www.nodeseek.com/post-2-1',
                  url: 'https://www.nodeseek.com/post-2-2'
                }
              ],
              hasMoreReplies: false,
              nextRepliesCursor: null
            };
      });
      const hook = await renderUserController({ getUserProfile });
      await waitFor(() => expect(hook.result.current.userProfile?.nextTopicsCursor).toBe('topics-2'));
      const initialTopics = hook.result.current.userProfile?.topics;
      const initialReplies = hook.result.current.userProfile?.replies;
      let requests: Promise<unknown>[] = [];
      await act(async () => {
        requests = [hook.result.current.loadMoreActivity('topics'), hook.result.current.loadMoreActivity('replies')];
      });
      await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
      await act(async () => {
        (repliesFirst ? repliesReady : topicsReady).resolve();
        await requests[repliesFirst ? 1 : 0];
      });
      const firstLane = repliesFirst ? 'replies' : 'topics';
      const secondLane = repliesFirst ? 'topics' : 'replies';
      await waitFor(() => expect(hook.result.current.userProfile?.[firstLane]).toHaveLength(1));
      expect(hook.result.current.userProfile?.[secondLane]).toBe(repliesFirst ? initialTopics : initialReplies);
      const loadedFirstLane = hook.result.current.userProfile?.[firstLane];
      await act(async () => {
        (repliesFirst ? topicsReady : repliesReady).resolve();
        await Promise.all(requests);
      });
      await waitFor(() => expect(hook.result.current.userProfile?.[secondLane]).toHaveLength(1));
      expect(hook.result.current.userProfile?.[firstLane]).toBe(loadedFirstLane);

      await waitFor(() => {
        expect(hook.result.current.userProfile?.topics?.map(({ id }) => id)).toEqual(['topic-2']);
        expect(hook.result.current.userProfile?.replies?.map(({ id }) => id)).toEqual(['reply-2']);
      });
      expect(getUserProfile.mock.calls.map(([request]) => request.cursorType)).toEqual([
        undefined,
        'topics',
        'replies'
      ]);
    }
  );

  describe('profile refresh', () => {
    const firstTopic = {
      source: 'nodeseek' as const,
      id: 'topic-1',
      title: '已加载的主题',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-1-1',
      createdAt: '2026-09-05T00:00:00Z',
      replyCount: 0
    };
    const firstReply = {
      source: 'nodeseek' as const,
      id: 'reply-1',
      topicId: firstTopic.id,
      topicTitle: firstTopic.title,
      topicUrl: firstTopic.url,
      url: `${firstTopic.url}#1`
    };
    const firstPage: UserProfile = {
      ...user,
      topics: [firstTopic],
      replies: [firstReply],
      hasMoreTopics: true,
      nextTopicsCursor: 'topics-2',
      hasMoreReplies: true,
      nextRepliesCursor: 'replies-2'
    };

    it.each(['page-first', 'refresh-first'] as const)(
      'keeps the refreshed first screen when pagination settles %s',
      async (order) => {
        const page = Promise.withResolvers<UserProfile>();
        const refresh = Promise.withResolvers<UserProfile>();
        const fresh = { ...firstPage, topics: [{ ...firstTopic, id: 'fresh-topic' }] };
        const getUserProfile = jest
          .fn<UserFixtureRead>()
          .mockResolvedValueOnce(firstPage)
          .mockImplementationOnce(() => page.promise)
          .mockImplementationOnce(() => refresh.promise);
        const hook = await renderUserController({ getUserProfile });
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(1));
        let paging: Promise<unknown> | undefined;
        let refreshing: Promise<unknown> | undefined;
        await act(async () => {
          paging = hook.result.current.loadMoreActivity('topics');
        });
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(2));
        await act(async () => {
          refreshing = hook.result.current.refreshUser();
        });
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
        const finishPage = async () => {
          page.resolve({ ...firstPage, topics: [{ ...firstTopic, id: 'old-page-topic' }] });
          await paging;
        };
        const finishRefresh = async () => {
          refresh.resolve(fresh);
          await refreshing;
        };
        await act(async () => {
          if (order === 'page-first') {
            await finishPage();
            await finishRefresh();
          } else {
            await finishRefresh();
            await finishPage();
          }
        });
        await waitFor(() =>
          expect(hook.result.current.userProfile?.topics?.map(({ id }) => id)).toEqual(['fresh-topic'])
        );
        await hook.unmount();
      }
    );

    it.each([false, true])('preserves both loaded lanes after refresh failure with more pages: %s', async (hasMore) => {
      const getUserProfile = jest
        .fn<UserFixtureRead>()
        .mockResolvedValueOnce(firstPage)
        .mockResolvedValueOnce({
          ...firstPage,
          topics: [{ ...firstTopic, id: 'topic-2' }],
          hasMoreTopics: hasMore,
          nextTopicsCursor: hasMore ? 'topics-3' : null
        })
        .mockResolvedValueOnce({
          ...firstPage,
          replies: [{ ...firstReply, id: 'reply-2' }],
          hasMoreReplies: hasMore,
          nextRepliesCursor: hasMore ? 'replies-3' : null
        })
        .mockRejectedValueOnce(new Error('刷新网络失败'));
      const hook = await renderUserController({ getUserProfile });
      await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(1));
      await act(async () => {
        await hook.result.current.loadMoreActivity('topics');
        await hook.result.current.loadMoreActivity('replies');
      });
      await waitFor(() => {
        expect(hook.result.current.userProfile?.topics).toHaveLength(2);
        expect(hook.result.current.userProfile?.replies).toHaveLength(2);
      });
      const loaded = hook.result.current.userProfile;
      const lanes = appQueryClient
        .getQueryCache()
        .getAll()
        .filter(({ queryKey }) => queryKey[2] === 'user' && queryKey.length === 5)
        .map(({ queryKey, state }) => ({ queryKey, data: state.data }));
      expect(lanes).toHaveLength(2);
      await act(async () => {
        await expect(hook.result.current.refreshUser()).resolves.toBe('failed');
      });
      await waitFor(() => expect(hook.result.current.userError?.message).toBe('刷新网络失败'));
      expect(hook.result.current.userProfile).toBe(loaded);
      for (const lane of lanes) expect(appQueryClient.getQueryData(lane.queryKey)).toBe(lane.data);
      expect(hook.result.current.userBusy).toBe(false);

      if (hasMore)
        getUserProfile
          .mockResolvedValueOnce({
            ...firstPage,
            topics: [{ ...firstTopic, id: 'topic-3' }],
            hasMoreTopics: false,
            nextTopicsCursor: null
          })
          .mockResolvedValueOnce({
            ...firstPage,
            replies: [{ ...firstReply, id: 'reply-3' }],
            hasMoreReplies: false,
            nextRepliesCursor: null
          });
      await act(async () => {
        await hook.result.current.loadMoreActivity('topics');
        await hook.result.current.loadMoreActivity('replies');
      });
      if (hasMore) {
        expect(getUserProfile.mock.calls.slice(4).map(([request]) => [request.cursorType, request.cursor])).toEqual([
          ['topics', 'topics-3'],
          ['replies', 'replies-3']
        ]);
        await waitFor(() => {
          expect(hook.result.current.userProfile?.topics?.map(({ id }) => id)).toEqual([
            'topic-1',
            'topic-2',
            'topic-3'
          ]);
          expect(hook.result.current.userProfile?.replies?.map(({ id }) => id)).toEqual([
            'reply-1',
            'reply-2',
            'reply-3'
          ]);
        });
      } else {
        expect(getUserProfile).toHaveBeenCalledTimes(4);
      }
      getUserProfile.mockResolvedValueOnce(firstPage);
      await act(async () => {
        await expect(hook.result.current.refreshUser()).resolves.toBe('completed');
      });
      await waitFor(() => {
        expect(hook.result.current.userProfile).toEqual(firstPage);
        expect(hook.result.current.userError).toBeNull();
      });
    });

    it.each(['cancel', 'cancel-after-error', 'inactive', 'user', 'epoch'] as const)(
      'ignores a pending refresh after %s without rebuilding cached pages',
      async (change) => {
        const pending = Promise.withResolvers<UserProfile>();
        let active = true;
        let selectedUser = user;
        let epochs = initialForumSessionEpochs;
        let signal: AbortSignal | undefined;
        const getUserProfile = jest
          .fn<UserFixtureRead>()
          .mockResolvedValueOnce(firstPage)
          .mockResolvedValueOnce({ ...firstPage, topics: [{ ...firstTopic, id: 'topic-2' }] });
        if (change === 'cancel-after-error') getUserProfile.mockRejectedValueOnce(new Error('上次刷新失败'));
        getUserProfile
          .mockImplementationOnce(async (request) => {
            signal = request.signal;
            return pending.promise;
          })
          .mockImplementation(async ({ id, username }) => ({
            ...firstPage,
            id: id ?? firstPage.id,
            username: username ?? firstPage.username,
            displayName: '新的页面身份'
          }));
        const hook = await renderUserController({
          getUserProfile,
          getActive: () => active,
          getUser: () => selectedUser,
          getSessionEpochs: () => epochs
        });
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(1));
        await act(async () => {
          await hook.result.current.loadMoreActivity('topics');
        });
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(2));
        if (change === 'cancel-after-error') {
          await act(async () => {
            await expect(hook.result.current.refreshUser()).resolves.toBe('failed');
          });
          await waitFor(() => expect(hook.result.current.userError?.message).toBe('上次刷新失败'));
        }
        const profileKey = appQueryClient
          .getQueryCache()
          .getAll()
          .find(({ queryKey }) => queryKey[2] === 'user' && queryKey.length === 4)!.queryKey;
        const laneKey = [...profileKey, 'topics'];
        const loaded = appQueryClient.getQueryData(laneKey);
        let refreshing!: Promise<unknown>;
        await act(async () => {
          refreshing = hook.result.current.refreshUser();
        });
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(change === 'cancel-after-error' ? 4 : 3));
        await act(async () => {
          if (change === 'cancel' || change === 'cancel-after-error') {
            const refresh = appQueryClient
              .getQueryCache()
              .findAll({ queryKey: profileKey })
              .find(({ queryKey, state }) => queryKey.at(-2) === 'refresh' && state.fetchStatus === 'fetching');
            expect(refresh).toBeDefined();
            await appQueryClient.cancelQueries({ queryKey: refresh?.queryKey, exact: true });
          }
          if (change === 'inactive') active = false;
          if (change === 'user') selectedUser = { ...user, id: '2', username: 'bob' };
          if (change === 'epoch') {
            resetForumSourceQueries('nodeseek', appQueryClient);
            epochs = { ...epochs, nodeseek: epochs.nodeseek + 1 };
          }
          await hook.rerender(undefined);
        });
        await waitFor(() => expect(signal?.aborted).toBe(true));
        await act(async () => {
          pending.resolve({ ...firstPage, displayName: '过期的刷新结果', topics: [] });
          await expect(refreshing).resolves.toBe('stale');
        });
        if (change === 'epoch') expect(appQueryClient.getQueryData(laneKey)).toBeUndefined();
        else expect(appQueryClient.getQueryData(laneKey)).toBe(loaded);
        if (change === 'user' || change === 'epoch') {
          await waitFor(() =>
            expect(hook.result.current.userProfile).toMatchObject({
              id: selectedUser.id,
              displayName: '新的页面身份',
              topics: [firstTopic],
              replies: [firstReply]
            })
          );
        } else {
          expect(hook.result.current.userProfile?.topics).toHaveLength(2);
        }
        expect(hook.result.current.userBusy).toBe(false);
      }
    );

    it('completes a pending profile refresh when an unrelated source epoch changes', async () => {
      const pending = Promise.withResolvers<UserProfile>();
      let epochs = initialForumSessionEpochs;
      let signal: AbortSignal | undefined;
      const getUserProfile = jest
        .fn<UserFixtureRead>()
        .mockResolvedValueOnce(firstPage)
        .mockResolvedValueOnce({ ...firstPage, topics: [{ ...firstTopic, id: 'topic-2' }] })
        .mockImplementationOnce(async (request) => {
          signal = request.signal;
          return pending.promise;
        });
      const hook = await renderUserController({ getUserProfile, getSessionEpochs: () => epochs });
      try {
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(1));
        await act(async () => {
          await hook.result.current.loadMoreActivity('topics');
        });
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(2));
        let refreshing!: Promise<unknown>;
        await act(async () => {
          refreshing = hook.result.current.refreshUser();
        });
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
        epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
        await hook.rerender(undefined);
        expect(signal).toBeDefined();
        expect(signal?.aborted).toBe(false);
        expect(hook.result.current.userProfile?.topics).toHaveLength(2);

        await act(async () => {
          pending.resolve({
            ...firstPage,
            displayName: '刷新后的资料',
            topics: [{ ...firstTopic, id: 'fresh-topic' }]
          });
          await expect(refreshing).resolves.toBe('completed');
        });
        await waitFor(() => expect(hook.result.current.userProfile?.displayName).toBe('刷新后的资料'));
        expect(hook.result.current.userProfile?.topics?.map(({ id }) => id)).toEqual(['fresh-topic']);
        expect(getUserProfile).toHaveBeenCalledTimes(3);
      } finally {
        pending.resolve(firstPage);
        await hook.unmount();
      }
    });

    it.each(['unchanged', 'empty'] as const)(
      'applies a successful %s refresh even within the previous update millisecond',
      async (scenario) => {
        const pending = Promise.withResolvers<UserProfile>();
        const getUserProfile = jest
          .fn<UserFixtureRead>()
          .mockResolvedValueOnce(firstPage)
          .mockResolvedValueOnce({ ...firstPage, topics: [{ ...firstTopic, id: 'topic-2' }] })
          .mockImplementationOnce(async () => pending.promise);
        const hook = await renderUserController({ getUserProfile });
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(1));
        await act(async () => {
          await hook.result.current.loadMoreActivity('topics');
        });
        await waitFor(() => expect(hook.result.current.userProfile?.topics).toHaveLength(2));
        const before = appQueryClient
          .getQueryCache()
          .getAll()
          .find(({ queryKey }) => queryKey[2] === 'user' && queryKey.length === 4)!.state;
        let refreshing!: Promise<unknown>;
        await act(async () => {
          refreshing = hook.result.current.refreshUser();
        });
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
        const fresh =
          scenario === 'empty'
            ? {
                ...firstPage,
                topics: [],
                replies: [],
                hasMoreTopics: false,
                nextTopicsCursor: null,
                hasMoreReplies: false,
                nextRepliesCursor: null
              }
            : firstPage;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(before.dataUpdatedAt);
        try {
          await act(async () => {
            pending.resolve(fresh);
            await expect(refreshing).resolves.toBe('completed');
          });
        } finally {
          clock.mockRestore();
        }
        await waitFor(() => {
          expect(hook.result.current.userProfile).toEqual(fresh);
          expect(hook.result.current.userError).toBeNull();
          expect(hook.result.current.userBusy).toBe(false);
        });
      }
    );
  });

  it('refreshes the profile as a fresh pagination snapshot and exposes its busy state', async () => {
    const firstTopic = {
      source: 'nodeseek' as const,
      id: 'topic-1',
      title: '旧首屏主题',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-1-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const staleSecondTopic = {
      ...firstTopic,
      id: 'topic-2',
      title: '旧第二页主题',
      url: 'https://www.nodeseek.com/post-2-1'
    };
    const refreshedTopic = {
      ...firstTopic,
      id: 'topic-3',
      title: '刷新后的首屏主题',
      url: 'https://www.nodeseek.com/post-3-1'
    };
    const refresh = Promise.withResolvers<UserProfile>();
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce({
        ...user,
        topics: [firstTopic],
        hasMoreTopics: true,
        nextTopicsCursor: 'topics-2'
      })
      .mockResolvedValueOnce({
        ...user,
        topics: [staleSecondTopic],
        hasMoreTopics: false,
        nextTopicsCursor: null
      })
      .mockImplementationOnce(async () => refresh.promise);
    const hook = await renderUserController({ getUserProfile });
    await waitFor(() => expect(hook.result.current.userProfile?.nextTopicsCursor).toBe('topics-2'));
    await act(async () => {
      await hook.result.current.loadMoreActivity('topics');
    });
    await waitFor(() =>
      expect(hook.result.current.userProfile?.topics?.map(({ id }) => id)).toEqual(['topic-1', 'topic-2'])
    );

    let refreshOpen!: Promise<unknown>;
    await act(async () => {
      refreshOpen = hook.result.current.refreshUser();
      await Promise.resolve();
    });
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(hook.result.current.userBusy).toBe(true));

    await act(async () => {
      refresh.resolve({
        ...user,
        topics: [refreshedTopic],
        hasMoreTopics: true,
        nextTopicsCursor: 'fresh-topics-2'
      });
      await refreshOpen;
    });

    await waitFor(() => {
      expect(hook.result.current.userBusy).toBe(false);
      expect(hook.result.current.userProfile?.topics?.map(({ id }) => id)).toEqual(['topic-3']);
      expect(hook.result.current.userProfile?.nextTopicsCursor).toBe('fresh-topics-2');
    });
  });

  it('isolates a replacement credential scope from the previous cached profile', async () => {
    const replacement = Promise.withResolvers<UserProfile>();
    const oldRouteProfile: UserProfile = {
      ...user,
      avatar: 'https://www.nodeseek.com/avatar/alice-old.png',
      bio: '账号 A 的个人简介',
      displayName: '账号 A 看到的 Alice',
      levelLabel: 'LV99',
      topics: [
        {
          source: 'nodeseek',
          id: 'old-topic',
          title: '账号 A 的旧主题',
          author: 'alice',
          url: 'https://www.nodeseek.com/post-old-1',
          createdAt: '2026-07-20T00:00:00.000Z',
          replyCount: 0
        }
      ]
    };
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockResolvedValueOnce(oldRouteProfile)
      .mockImplementationOnce(async () => replacement.promise);
    let sessionEpochs = initialForumSessionEpochs;
    const hook = await renderUserController({
      getSessionEpochs: () => sessionEpochs,
      getUser: () => oldRouteProfile,
      getUserProfile
    });
    await waitFor(() =>
      expect(hook.result.current.userProfile).toMatchObject({
        source: 'nodeseek',
        id: '1',
        username: 'alice',
        displayName: '账号 A 看到的 Alice'
      })
    );

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
      await hook.rerender(undefined);
    });
    expect(hook.result.current.userProfile).toBeNull();
    expect(hook.result.current.selectedUser).toEqual({
      source: 'nodeseek',
      id: '1',
      username: 'alice',
      displayName: '账号 A 看到的 Alice',
      avatar: 'https://www.nodeseek.com/avatar/alice-old.png',
      url: 'https://www.nodeseek.com/space/1'
    });
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(2));

    await act(async () => {
      replacement.resolve({ ...user, displayName: 'New session' });
      await replacement.promise;
    });
    await waitFor(() =>
      expect(hook.result.current.userProfile).toMatchObject({ displayName: 'New session', topics: [], replies: [] })
    );
  });

  it('seeds the visible cursor before verification retries the exact failed page', async () => {
    const linuxUser: UserProfile = {
      ...user,
      source: 'linuxdo',
      id: 'alice',
      url: 'https://linux.do/u/alice',
      hasMoreTopics: true,
      nextTopicsCursor: 'topics-2'
    };
    const secondTopic = {
      source: 'linuxdo' as const,
      id: 'topic-2',
      title: '第二页主题',
      author: 'alice',
      url: 'https://linux.do/t/topic-2',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    let attempts = 0;
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursorType }) => {
      if (!cursorType) return linuxUser;
      attempts += 1;
      if (attempts === 1) throw new LinuxDoCloudflareError();
      return { ...linuxUser, topics: [secondTopic], hasMoreTopics: false, nextTopicsCursor: null };
    });
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => linuxUser,
      getUserProfile,
      showLinuxDoVerification
    });
    await waitFor(() => expect(hook.result.current.userProfile?.nextTopicsCursor).toBe('topics-2'));
    await act(async () => {
      await hook.result.current.loadMoreActivity('topics');
    });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;

    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('completed');
    });

    await waitFor(() => expect(hook.result.current.userProfile?.topics).toEqual([secondTopic]));
    expect(attempts).toBe(2);
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
  });

  it('reports an ordinary user recovery failure instead of another verification result', async () => {
    const linuxUser: UserProfile = {
      ...user,
      source: 'linuxdo',
      id: 'alice',
      url: 'https://linux.do/u/alice'
    };
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockRejectedValueOnce(new Error('恢复后网络失败'));
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => linuxUser,
      getUserProfile,
      showLinuxDoVerification
    });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1];

    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('verification-required');
    });
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('failed');
    });
    await waitFor(() => expect(hook.result.current.userError?.message).toBe('恢复后网络失败'));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    expect(getUserProfile).toHaveBeenCalledTimes(3);
  });

  it('does not cache a parse-empty profile', async () => {
    const parsedEmpty = annotateSourceDiagnosticSummary(
      { ...user, displayName: '', topics: [] },
      {
        parserVariant: 'html-user',
        candidateCount: 1,
        validCount: 0,
        droppedCount: 1,
        isExpectedEmpty: false
      }
    );
    const hook = await renderUserController({
      getUserProfile: jest.fn<UserFixtureRead>(async () => parsedEmpty)
    });
    await waitFor(() => expect(hook.result.current.userError?.message).toContain('解析为空'));
    expect(hook.result.current.userProfile).toBeNull();
  });
});
