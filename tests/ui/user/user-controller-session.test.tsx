import { queryPlan, testReadAccess } from '../../helpers/readPlans';
import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { actStart, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { QueryObserver } from '@tanstack/react-query';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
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
import type { Source, UserReference } from '@/domain/forum/models';
import type { UserFixture as UserProfile } from './userDisplay';
import { createSessionReadPlan } from '../sessionReadPlan';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { testForumUser, createTestTopic } from '../../helpers/topicFixtures';
import { expectNoCalls } from '../checks';

type UserFixtureRead = (
  request: Parameters<ReadGateway['getUserDetails']>[0] & { cursor?: string | null; cursorType?: 'topics' | 'replies' },
  context?: Parameters<ReadGateway['getUserDetails']>[1]
) => Promise<UserProfile>;

function renderHook<Result>(callback: () => Result) {
  return renderNativeHook(callback, { wrapper: QueryTestWrapper });
}

const user: UserProfile = { ...testForumUser('nodeseek', '1', 'alice'), displayName: 'Alice', topics: [] };

function profileTopic(id: string, title: string, url: string, createdAt = '2026-07-20T00:00:00.000Z') {
  return createTestTopic('nodeseek', id, { title, url, createdAt, replyCount: 0 });
}

function nodeSeekMember(username: string): UserReference {
  return { source: 'nodeseek', username, url: `https://www.nodeseek.com/member?t=${username}` };
}

function nodeSeekProfile(id: string, username: string) {
  return { source: 'nodeseek' as const, id, username, url: `https://www.nodeseek.com/space/${id}` };
}

function yaohuoUser(): UserReference {
  return { source: 'yaohuo', id: '7', username: 'alice', url: 'https://www.yaohuo.me/space-7.html' };
}

function nodeSeekChallenge() {
  return Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), { source: 'nodeseek', reason: 'cloudflare' });
}

function readProfileOnce(profile: UserProfile) {
  return jest.fn<UserFixtureRead>().mockResolvedValueOnce(profile);
}

function pendingProfileRead() {
  const pending = Promise.withResolvers<UserProfile>();
  let signal: AbortSignal | undefined;
  const read: UserFixtureRead = async (request) => {
    signal = request.signal;
    return pending.promise;
  };
  return {
    pending,
    read,
    get signal() {
      return signal;
    }
  };
}

type UserCallbacks = Omit<Parameters<typeof useUserController>[0], 'active' | 'readerData' | 'readGateway' | 'user'>;
type UserControllerOptions = Partial<UserCallbacks> &
  Partial<Parameters<typeof createSessionReadPlan>[0]> & {
    getActive?: () => boolean;
    getUser?: () => UserReference;
    getUserProfile: UserFixtureRead;
    resolveNodeSeekUser?: ReadGateway['resolveNodeSeekUser'];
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
  openLogin = jest.fn(),
  resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(),
  showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>(),
  showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>(),
  requestYaohuoVerification = jest.fn<(message: string, recovery: ReadRecovery) => void>(),
  showYaohuoLogin = jest.fn<(message?: string) => void>()
}: UserControllerOptions) {
  // Session fixtures provide all lanes together. Adapt only this fixture to the split read boundary;
  // independent source failures are exercised through the real gateway in user-activity-reads.test.tsx.
  const firstPages = new Map<string, UserProfile>();
  const firstPageKey = (profile: Pick<UserProfile, 'source' | 'id'>, context: Parameters<UserFixtureRead>[1]) =>
    JSON.stringify([profile.source, profile.id, context?.plan?.cacheScope]);
  const getUserDetails: ReadGateway['getUserDetails'] = async (request, context) => {
    const value = await getUserProfile(request, context);
    if (!request.signal?.aborted) firstPages.set(firstPageKey(value, context), value);
    const { topics, replies, nextTopicsCursor, nextRepliesCursor, ...details } = value;
    return copySourceDiagnosticSummary(details, value);
  };
  function activityPage<Page>(cursorType: 'topics' | 'replies', page: (profile: UserProfile) => Page) {
    return async (...[request, context]: Parameters<ReadGateway['getUserTopics']>) => {
      const value = request.cursor
        ? await getUserProfile(
            { ...request, id: request.profile.id, username: request.profile.username, cursorType },
            context
          )
        : firstPages.get(firstPageKey(request.profile, context));
      if (!value) throw new Error('Missing profile fixture');
      return page(value);
    };
  }
  const getUserTopics: ReadGateway['getUserTopics'] = activityPage('topics', (value) => ({
    items: value.topics,
    nextCursor: value.nextTopicsCursor ?? null
  }));
  const getUserReplies: ReadGateway['getUserReplies'] = activityPage('replies', (value) => ({
    items: value.replies ?? [],
    nextCursor: value.nextRepliesCursor ?? null
  }));

  return renderHook(() =>
    useUserController({
      active: getActive(),
      notify,
      onRetryIdentityStatus,
      openLogin,
      readerData: createEmptyReaderData(),
      showLinuxDoVerification,
      showNodeSeekVerification,
      requestYaohuoVerification,
      showYaohuoLogin,
      readGateway: {
        ...testReadAccess(
          createSessionReadPlan({
            getIdentityBarriers,
            getIdentityTrust,
            getSessionEpochs,
            getSourceEnabled
          })
        ),
        getUserDetails,
        getUserTopics,
        getUserReplies,
        resolveNodeSeekUser
      } as unknown as ReadGateway,
      user: getUser()
    })
  );
}

type UserHook = Awaited<ReturnType<typeof renderUserController>>;
function activityIds(hook: UserHook, lane: 'topics' | 'replies') {
  return hook.result.current.activity[lane].items?.map(({ id }) => id);
}

function expectUserPage(hook: UserHook, expected: Partial<UserProfile>, exact = false) {
  const { topics, replies, nextTopicsCursor, nextRepliesCursor, ...details } = expected;
  const { userProfile, activity } = hook.result.current;
  if (exact) expect(userProfile).toEqual(details);
  else expect(userProfile).toMatchObject(details);
  if (topics !== undefined || exact) expect(activity.topics.items).toEqual(topics);
  if (replies !== undefined || exact) expect(activity.replies.items).toEqual(replies);
  if (nextTopicsCursor !== undefined || exact) expect(activity.topics.nextCursor).toBe(nextTopicsCursor);
  if (nextRepliesCursor !== undefined || exact) expect(activity.replies.nextCursor).toBe(nextRepliesCursor);
}
function waitForProfile(hook: UserHook, expected: Partial<UserProfile>) {
  return waitFor(() => expectUserPage(hook, expected));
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
      let selected: UserReference = nodeSeekMember('alice');
      const notify = jest.fn<(message: string) => void>();
      const showNodeSeekVerification = jest.fn();
      const showLinuxDoVerification = jest.fn<UserCallbacks['showLinuxDoVerification']>();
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
        expectNoCalls({ notify, showNodeSeekVerification, showLinuxDoVerification });
        expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1);
      } finally {
        await hook.unmount();
      }
    }
  );

  it('reads a public LinuxDo User while account identity remains pending', async () => {
    const requested: UserReference = testForumUser('linuxdo', '7', 'alice');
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
    const requested: UserReference = nodeSeekMember('alice');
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
    const requested: UserReference = yaohuoUser();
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

    await actAndWait(() => expect(hook.result.current.refreshUser()).resolves.toBe('stale'));

    expect(onRetryIdentityStatus).toHaveBeenCalledTimes(1);
    expect(onRetryIdentityStatus).toHaveBeenCalledWith('yaohuo');
    expect(getUserProfile).toHaveBeenCalledTimes(1);
    await actAndWait(() => hook.result.current.retryUserProfile());
    expect(onRetryIdentityStatus).toHaveBeenCalledTimes(2);
    expect(getUserProfile).toHaveBeenCalledTimes(1);
  });

  it('recovers the original Yaohuo User query after verification', async () => {
    const requested = yaohuoUser();
    const requestYaohuoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockRejectedValueOnce(Object.assign(new Error('验证'), { reason: 'cloudflare' }))
      .mockResolvedValue({ ...user, ...requested, id: '7', replies: [] });
    await renderUserController({ getUser: () => requested, requestYaohuoVerification, getUserProfile });
    await waitFor(() => expect(requestYaohuoVerification).toHaveBeenCalledTimes(1));
    const recovery = requestYaohuoVerification.mock.calls[0][1]!;
    expect(recovery).toBeDefined();
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    expect(getUserProfile).toHaveBeenCalledTimes(2);
  });

  it('opens Yaohuo login for a typed anonymous User block', async () => {
    const requested: UserReference = yaohuoUser();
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
    let requested: UserReference = yaohuoUser();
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

    await actAndWait(() => expect(hook.result.current.refreshUser()).resolves.toBe('stale'));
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
      await actAndWait(() => hook.result.current.retryUserProfile());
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
        const queryKey = forumQueryKeys.user(
          queryPlan('yaohuo', 'user-profile', 'blocked:login-required', sessionEpochs.yaohuo),
          id
        );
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
      const retryKey = forumQueryKeys.user(
        queryPlan('yaohuo', 'user-profile', 'blocked:login-required', sessionEpochs.yaohuo),
        '7'
      );
      const previousRetryErrors = appQueryClient.getQueryState(retryKey)?.errorUpdateCount || 0;
      await actAndWait(() => hook.result.current.retryUserProfile());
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
    const getUserProfile = readProfileOnce(profile)
      .mockRejectedValueOnce(Object.assign(new Error('妖火需要登录'), { kind: 'login-required', source: 'yaohuo' }))
      .mockImplementationOnce(() => retry.promise);
    const showYaohuoLogin = jest.fn();
    let requestedUser = profile;
    const hook = await renderUserController({ getUser: () => requestedUser, getUserProfile, showYaohuoLogin });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('7'));
    await actAndWait(() => hook.result.current.refreshUser());
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
    const { pending } = await actStart(() => hook.result.current.retryUserProfile());
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
    try {
      requestedUser = { ...profile, displayName: '更新后的昵称' };
      await hook.rerender(undefined);
      await waitFor(() => expect(hook.result.current.userBusy).toBe(true));
      expect(hook.result.current.userProfile?.displayName).toBe(profile.displayName);
      expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    } finally {
      await actResolveAndWait(retry, () => pending, updated);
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
      nextTopicsCursor: 'topics-2',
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
    await waitFor(() => expect(hook.result.current.activity.replies.nextCursor).toBe('replies-2'));
    let reads: Promise<unknown>[] = [];
    try {
      await act(async () => {
        reads = [hook.result.current.loadMoreActivity('topics'), hook.result.current.loadMoreActivity('replies')];
      });
      await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
      await actResolveAndWait(pending, () => Promise.all(reads));
      await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
      for (const [retry, cursor, count] of [
        ['topics', 'topics-2', 2],
        ['replies', 'replies-2', 3]
      ] as const) {
        const before = getUserProfile.mock.calls.length;
        await act(async () => expect((await hook.result.current.activity[retry].retry())?.isError).toBe(true));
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
    const request = pendingProfileRead();
    const getUserProfile = jest.fn(request.read);
    const hook = await renderUserController({ getActive: () => active, getUserProfile });

    await actAndWait(() => Promise.resolve());
    expect(getUserProfile).not.toHaveBeenCalled();
    await expect(hook.result.current.refreshUser()).resolves.toBe('stale');

    active = true;
    await hook.rerender(undefined);
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    active = false;
    await hook.rerender(undefined);
    await waitFor(() => expect(request.signal?.aborted).toBe(true));
    await expect(hook.result.current.loadMoreActivity('topics')).resolves.toBe('stale');

    request.pending.resolve(user);
  });

  it.each(['inactive', 'user', 'epoch', 'unmount'] as const)(
    'ignores a previously queued user retry after %s',
    async (change) => {
      let active = true;
      let selected = user;
      let epochs = initialForumSessionEpochs;
      const replacement = Promise.withResolvers<UserProfile>();
      const getUserProfile = readProfileOnce(user).mockReturnValue(replacement.promise);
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

      await actAndWait(() => queuedRetry());
      expect(getUserProfile).toHaveBeenCalledTimes(expectedCalls);
      if (hasReplacement) {
        await act(async () => replacement.resolve({ ...selected, displayName: '新会话资料' }));
        await waitForProfile(hook, { id: selected.id, displayName: '新会话资料' });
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
        nextTopicsCursor: 'topics-2',
        nextRepliesCursor: 'replies-2'
      });
      const hook = await renderUserController({ getActive: () => active, getUserProfile });
      await waitFor(() => {
        expect(hook.result.current.activity.topics.nextCursor).toBe('topics-2');
        expect(hook.result.current.activity.replies.nextCursor).toBe('replies-2');
      });
      const queuedPage = hook.result.current.loadMoreActivity;
      active = false;
      await hook.rerender(undefined);

      await actAndWait(() => expect(queuedPage(tab)).resolves.toBe('stale'));
      expect(getUserProfile).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps another visible user page paging when an earlier page delivers a queued refresh', async () => {
    let active = true;
    let pageSignal: AbortSignal | undefined;
    const pendingPage = Promise.withResolvers<UserProfile>();
    const firstPage = { ...user, nextTopicsCursor: 'topics-2' };
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursor, signal }) => {
      if (!cursor) return firstPage;
      pageSignal = signal;
      return pendingPage.promise;
    });
    const previous = await renderUserController({ getActive: () => active, getUserProfile });
    await waitFor(() => expect(previous.result.current.activity.topics.nextCursor).toBe('topics-2'));
    const queuedRefresh = previous.result.current.refreshUser;
    const visible = await renderUserController({ getUserProfile });
    active = false;
    await previous.rerender(undefined);
    const { pending: paging } = await actStart(() => visible.result.current.loadMoreActivity('topics'));
    try {
      await waitFor(() => expect(pageSignal).toBeDefined());
      await waitFor(() => expect(visible.result.current.activity.topics.loadingMore).toBe(true));
      await actAndWait(() => expect(queuedRefresh()).resolves.toBe('stale'));
      expect(pageSignal?.aborted).toBe(false);
    } finally {
      await actResolveAndWait(pendingPage, () => paging, { ...firstPage, nextTopicsCursor: null });
    }
    await waitFor(() => expect(visible.result.current.activity.topics.nextCursor).toBeNull());
    expect(visible.result.current.activity.topics.loadingMore).toBe(false);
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
      const request = pendingProfileRead();
      const getUserProfile = jest.fn(request.read);
      const hook = await renderUserController({ getActive: () => active, getUserProfile });
      await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
      const queryKey = forumQueryKeys.user(queryPlan('nodeseek', 'user-profile', 'authenticated:0'), user.id);
      const observer = new QueryObserver(appQueryClient, { queryKey, queryFn: () => request.pending.promise });
      const unsubscribe = shared ? observer.subscribe(() => undefined) : undefined;

      try {
        if (cleanup === 'unmount') await hook.unmount();
        else {
          active = false;
          await hook.rerender(undefined);
        }
        expect(request.signal).toBeDefined();
        expect(request.signal?.aborted).toBe(!shared);

        await actResolveAndWait(request.pending, () => request.pending.promise, user);
        if (shared) await waitFor(() => expect(observer.getCurrentResult().data?.id).toBe(user.id));
        expect(getUserProfile).toHaveBeenCalledTimes(1);
      } finally {
        request.pending.resolve(user);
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
      const reference: UserReference = nodeSeekMember('alice');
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
    const reference: UserReference = nodeSeekMember('xy');
    const resolution = Promise.withResolvers<UserReference>();
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => resolution.promise);
    const profile = {
      ...user,
      id: '8052',
      username: 'xy',
      url: 'https://www.nodeseek.com/space/8052',
      nextTopicsCursor: 'topics-2'
    };
    const getUserProfile = readProfileOnce(profile)
      .mockResolvedValueOnce({ ...profile, nextTopicsCursor: null })
      .mockResolvedValueOnce({ ...profile, bio: '刷新返回的用户简介' });
    const hook = await renderUserController({ getUser: () => reference, getUserProfile, resolveNodeSeekUser });
    await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    expect(getUserProfile).not.toHaveBeenCalled();
    expect(hook.result.current.userBusy).toBe(true);
    expect(hook.result.current.currentUserFollowed).toBe(false);

    await actResolveAndWait(resolution, () => resolution.promise, nodeSeekProfile('8052', 'xy'));

    await waitFor(() =>
      expect(getUserProfile).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'nodeseek', id: '8052', username: 'xy' }),
        expect.anything()
      )
    );
    await waitForProfile(hook, {
      id: '8052',
      username: 'xy',
      nextTopicsCursor: 'topics-2'
    });

    await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
    await waitFor(() => expect(hook.result.current.activity.topics.nextCursor).toBeNull());
    expect(getUserProfile.mock.calls.map(([request]) => request.id)).toEqual(['8052', '8052']);

    await actAndWait(() => hook.result.current.refreshUser());
    await waitForProfile(hook, { bio: '刷新返回的用户简介', nextTopicsCursor: 'topics-2' });
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1);
    expect(getUserProfile).toHaveBeenCalledTimes(3);
  });

  it('retries a failed resolution only after explicit refresh', async () => {
    const reference: UserReference = nodeSeekMember('xy');
    const resolveNodeSeekUser = jest
      .fn<ReadGateway['resolveNodeSeekUser']>()
      .mockRejectedValueOnce(new Error('429 Too Many Requests'))
      .mockResolvedValueOnce(nodeSeekProfile('8052', 'xy'));
    const getUserProfile = jest.fn<UserFixtureRead>(async () => ({
      ...user,
      id: '8052',
      username: 'xy'
    }));
    const hook = await renderUserController({ getUser: () => reference, getUserProfile, resolveNodeSeekUser });
    await waitFor(() => expect(hook.result.current.userError).not.toBeNull());
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1);
    expect(getUserProfile).not.toHaveBeenCalled();

    await actAndWait(() => hook.result.current.refreshUser());
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('8052'));
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(2);
    expect(getUserProfile).toHaveBeenCalledTimes(1);
  });

  it.each(['canonical', 'source', 'username', 'epoch', 'unmount'] as const)(
    'rejects an old username recovery after changing %s',
    async (change) => {
      let selected: UserReference = nodeSeekMember('alice');
      let epochs = initialForumSessionEpochs;
      const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
      const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>().mockRejectedValue(nodeSeekChallenge());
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
        if (change === 'source') selected = testForumUser('v2ex', 'alice', 'alice');
        if (change === 'username') selected = nodeSeekMember('bob');
        if (change === 'epoch') epochs = { ...epochs, nodeseek: epochs.nodeseek + 1 };
        if (change === 'unmount') await hook.unmount();
        else await hook.rerender(undefined);
        await waitFor(() =>
          expect(resolveNodeSeekUser).toHaveBeenCalledTimes(change === 'username' || change === 'epoch' ? 2 : 1)
        );
        const calls = resolveNodeSeekUser.mock.calls.length;
        await actAndWait(() => expect(recovery.resume()).resolves.toBe('stale'));
        expect(recovery.isCurrent?.()).toBe(false);
        expect(resolveNodeSeekUser).toHaveBeenCalledTimes(calls);
      } finally {
        await hook.unmount();
      }
    }
  );

  it('ignores a username recovery that settles after the target changes', async () => {
    let selected: UserReference = nodeSeekMember('alice');
    const pending = Promise.withResolvers<UserReference>();
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const resolveNodeSeekUser = jest
      .fn<ReadGateway['resolveNodeSeekUser']>()
      .mockRejectedValueOnce(nodeSeekChallenge())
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
      selected = nodeSeekMember('bob');
      await hook.rerender(undefined);
      await actResolveAndWait(pending, () => expect(outcome).resolves.toBe('stale'), { ...user });
      await waitFor(() => expect(hook.result.current.userError?.message).toBe('new username failed'));
      expect(notify).toHaveBeenCalledWith('new username failed');
    } finally {
      pending.resolve({ ...user });
      await Promise.allSettled([pending.promise, outcome]);
      await hook.unmount();
    }
  });

  it('preserves the exact resolution query for NodeSeek verification recovery', async () => {
    const reference: UserReference = nodeSeekMember('xy');
    const resolveNodeSeekUser = jest
      .fn<ReadGateway['resolveNodeSeekUser']>()
      .mockRejectedValueOnce(nodeSeekChallenge())
      .mockResolvedValueOnce(nodeSeekProfile('8052', 'xy'));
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

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('completed'));
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('8052'));
    expect(resolveNodeSeekUser).toHaveBeenCalledTimes(2);
  });

  it('preserves the exact canonical profile query for NodeSeek verification recovery', async () => {
    const getUserProfile = jest
      .fn<UserFixtureRead>()
      .mockRejectedValueOnce(nodeSeekChallenge())
      .mockResolvedValueOnce({ ...user, id: '1414', username: '男朋友', bio: '验证后返回的用户简介' });
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>();
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => nodeSeekProfile('1414', '男朋友'),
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

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('completed'));
    await waitForProfile(hook, {
      id: '1414',
      username: '男朋友',
      bio: '验证后返回的用户简介',
      topics: [],
      replies: []
    });
    expect(hook.result.current.userError).toBeNull();
    expect(resolveNodeSeekUser).not.toHaveBeenCalled();
    expect(getUserProfile).toHaveBeenCalledTimes(2);
  });

  it('recovers only the failed NodeSeek activity lane after verification', async () => {
    const getUserProfile = readProfileOnce({
      ...user,
      id: '1414',
      username: '男朋友',
      nextTopicsCursor: '2'
    }).mockRejectedValueOnce(nodeSeekChallenge());
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => nodeSeekProfile('1414', '男朋友'),
      getUserProfile,
      showNodeSeekVerification
    });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('1414'));
    await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
    await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
    const recovery = showNodeSeekVerification.mock.calls[0]?.[1];
    expect(recovery?.queryKey.at(-1)).toBe('topics');
    getUserProfile.mockResolvedValueOnce({ ...user, id: '1414', username: '男朋友', nextTopicsCursor: null });
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('completed'));
    await waitFor(() => expect(hook.result.current.activity.topics.nextCursor).toBeNull());
    expect(hook.result.current.activity.topics.error).toBeNull();
    expect(hook.result.current.activity.topics.busy).toBe(false);
    expect(getUserProfile).toHaveBeenCalledTimes(3);
  });

  it('keeps a known logged-out resolution error out of Cloudflare recovery', async () => {
    const openLogin = jest.fn();
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>(async () => {
      throw Object.assign(new Error('请先登录 NodeSeek 后再打开用户主页'), {
        source: 'nodeseek',
        loginRequired: true
      });
    });
    const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => nodeSeekMember('xy'),
      getUserProfile: jest.fn<UserFixtureRead>(),
      getIdentityTrust: () => 'none',
      resolveNodeSeekUser,
      openLogin,
      showNodeSeekVerification
    });
    await waitFor(() => expect(hook.result.current.userError?.kind).toBe('login-required'));
    expect(showNodeSeekVerification).not.toHaveBeenCalled();
    await actAndWait(() => hook.result.current.retryUserProfile());
    expect(openLogin).toHaveBeenCalledWith('nodeseek', expect.stringContaining('登录'));
    expect(showNodeSeekVerification).not.toHaveBeenCalled();
  });

  it('settles blocked resolution, then re-resolves after trust and epoch changes', async () => {
    const reference: UserReference = nodeSeekMember('xy');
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
      return nodeSeekProfile('8052', 'xy');
    });
    const profile = { ...user, id: '8052', username: 'xy' };
    const getUserProfile = readProfileOnce({ ...profile, bio: '恢复身份后的资料' }).mockResolvedValueOnce({
      ...profile,
      bio: '新会话资料'
    });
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
      return nodeSeekProfile('22', 'new-user');
    });
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ id, username }) => ({
      ...user,
      id,
      username: username || id,
      url: `https://www.nodeseek.com/space/${id}`
    }));
    let routeUser: UserReference = nodeSeekMember('old-user');
    const hook = await renderUserController({
      getUser: () => routeUser,
      getUserProfile,
      resolveNodeSeekUser
    });

    await waitFor(() => expect(resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    await act(async () => {
      routeUser = nodeSeekMember('new-user');
      await hook.rerender(undefined);
    });
    await waitFor(() => expect(hook.result.current.userProfile?.id).toBe('22'));
    expect(oldSignal?.aborted).toBe(true);

    await actResolveAndWait(oldResolution, () => oldResolution.promise, nodeSeekProfile('11', 'old-user'));
    expect(hook.result.current.selectedUser?.username).toBe('new-user');
    expect(hook.result.current.userProfile?.id).toBe('22');
    expect(getUserProfile.mock.calls.map(([request]) => request.id)).toEqual(['22']);
  });

  it('loads the profile once and seeds both pagination lanes without repeating first-page transport', async () => {
    const resolveNodeSeekUser = jest.fn<ReadGateway['resolveNodeSeekUser']>();
    const getUserProfile = jest.fn<UserFixtureRead>(async () => ({
      ...user,
      topics: [profileTopic('topic-1', '首屏主题', 'https://www.nodeseek.com/post-1-1')],
      replies: []
    }));
    const hook = await renderUserController({ getUserProfile, resolveNodeSeekUser });
    await waitFor(() => expect(hook.result.current.activity.topics.items).toHaveLength(1));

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
    const getUserProfile = readProfileOnce(authenticated)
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
    await waitForProfile(hook, {
      source: user.source,
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      bio: refreshed.bio
    });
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
            nextTopicsCursor: 'topics-2',
            nextRepliesCursor: 'replies-2'
          };
        }
        await (cursorType === 'topics' ? topicsReady.promise : repliesReady.promise);
        return cursorType === 'topics'
          ? {
              ...user,
              topics: [profileTopic('topic-2', '第二页主题', 'https://www.nodeseek.com/post-2-1')],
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
              nextRepliesCursor: null
            };
      });
      const hook = await renderUserController({ getUserProfile });
      await waitFor(() => expect(hook.result.current.activity.topics.nextCursor).toBe('topics-2'));
      const initialTopics = hook.result.current.activity.topics.items;
      const initialReplies = hook.result.current.activity.replies.items;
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
      await waitFor(() => expect(hook.result.current.activity[firstLane].items).toHaveLength(1));
      expect(hook.result.current.activity[secondLane].items).toBe(repliesFirst ? initialTopics : initialReplies);
      const loadedFirstLane = hook.result.current.activity[firstLane].items;
      await act(async () => {
        (repliesFirst ? topicsReady : repliesReady).resolve();
        await Promise.all(requests);
      });
      await waitFor(() => expect(hook.result.current.activity[secondLane].items).toHaveLength(1));
      expect(hook.result.current.activity[firstLane].items).toBe(loadedFirstLane);

      await waitFor(() => {
        expect(activityIds(hook, 'topics')).toEqual(['topic-2']);
        expect(activityIds(hook, 'replies')).toEqual(['reply-2']);
      });
      expect(getUserProfile.mock.calls.map(([request]) => request.cursorType)).toEqual([
        undefined,
        'topics',
        'replies'
      ]);
    }
  );

  it('stops a repeated topic cursor without consuming the same reply cursor (USER-01)', async () => {
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursorType, cursor }) => ({
      ...user,
      topics: [profileTopic('1', '第一页主题', 'https://www.nodeseek.com/post-1-1')],
      nextTopicsCursor: '2',
      nextRepliesCursor: cursorType !== 'replies' ? '2' : cursor === '2' ? '3' : null
    }));
    const hook = await renderUserController({ getUserProfile });
    await waitForProfile(hook, { nextTopicsCursor: '2', nextRepliesCursor: '2' });
    await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
    await waitForProfile(hook, { nextTopicsCursor: null, nextRepliesCursor: '2' });
    await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
    await actAndWait(() => hook.result.current.loadMoreActivity('replies'));
    await waitForProfile(hook, { nextRepliesCursor: '3' });
    await actAndWait(() => hook.result.current.loadMoreActivity('replies'));
    await waitForProfile(hook, { nextRepliesCursor: null });
    expect(getUserProfile.mock.calls.slice(1).map(([request]) => [request.cursorType, request.cursor])).toEqual([
      ['topics', '2'],
      ['replies', '2'],
      ['replies', '3']
    ]);
  });

  describe('profile refresh', () => {
    const firstTopic = profileTopic(
      'topic-1',
      '已加载的主题',
      'https://www.nodeseek.com/post-1-1',
      '2026-09-05T00:00:00Z'
    );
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
      nextTopicsCursor: 'topics-2',
      nextRepliesCursor: 'replies-2'
    };

    function twoTopicPages() {
      return readProfileOnce(firstPage).mockResolvedValueOnce({
        ...firstPage,
        topics: [{ ...firstTopic, id: 'topic-2' }]
      });
    }

    async function loadSecondTopicPage(hook: UserHook) {
      await waitFor(() => expect(hook.result.current.activity.topics.items).toHaveLength(1));
      await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
      await waitFor(() => expect(hook.result.current.activity.topics.items).toHaveLength(2));
    }

    function profileQuery() {
      return appQueryClient
        .getQueryCache()
        .getAll()
        .find(({ queryKey }) => queryKey[2] === 'user' && queryKey.length === 4)!;
    }

    function loadBothLanes(hook: UserHook) {
      return act(async () => {
        await hook.result.current.loadMoreActivity('topics');
        await hook.result.current.loadMoreActivity('replies');
      });
    }

    it.each(['page-first', 'refresh-first'] as const)(
      'keeps the refreshed first screen when pagination settles %s',
      async (order) => {
        const page = Promise.withResolvers<UserProfile>();
        const refresh = Promise.withResolvers<UserProfile>();
        const fresh = { ...firstPage, topics: [{ ...firstTopic, id: 'fresh-topic' }] };
        const getUserProfile = readProfileOnce(firstPage)
          .mockImplementationOnce(() => page.promise)
          .mockImplementationOnce(() => refresh.promise);
        const hook = await renderUserController({ getUserProfile });
        await waitFor(() => expect(hook.result.current.activity.topics.items).toHaveLength(1));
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
        await waitFor(() => expect(activityIds(hook, 'topics')).toEqual(['fresh-topic']));
      }
    );

    function nextTopics(id: string, nextTopicsCursor: string | null) {
      return { ...firstPage, topics: [{ ...firstTopic, id }], nextTopicsCursor };
    }
    function nextReplies(id: string, nextRepliesCursor: string | null) {
      return { ...firstPage, replies: [{ ...firstReply, id }], nextRepliesCursor };
    }

    it.each([false, true])('preserves both loaded lanes after refresh failure with more pages: %s', async (hasMore) => {
      const getUserProfile = readProfileOnce(firstPage)
        .mockResolvedValueOnce(nextTopics('topic-2', hasMore ? 'topics-3' : null))
        .mockResolvedValueOnce(nextReplies('reply-2', hasMore ? 'replies-3' : null))
        .mockRejectedValueOnce(new Error('刷新网络失败'));
      const hook = await renderUserController({ getUserProfile });
      await waitFor(() => expect(hook.result.current.activity.topics.items).toHaveLength(1));
      await loadBothLanes(hook);
      await waitFor(() => {
        expect(hook.result.current.activity.topics.items).toHaveLength(2);
        expect(hook.result.current.activity.replies.items).toHaveLength(2);
      });
      const loaded = hook.result.current.userProfile;
      const loadedActivity = hook.result.current.activity;
      const lanes = appQueryClient
        .getQueryCache()
        .getAll()
        .filter(({ queryKey }) => queryKey[2] === 'user' && queryKey.length === 5)
        .map(({ queryKey, state }) => ({ queryKey, data: state.data }));
      expect(lanes).toHaveLength(2);
      await actAndWait(() => expect(hook.result.current.refreshUser()).resolves.toBe('failed'));
      await waitFor(() => expect(hook.result.current.userError?.message).toBe('刷新网络失败'));
      expect(hook.result.current.userProfile).toBe(loaded);
      for (const lane of ['topics', 'replies'] as const)
        expect(hook.result.current.activity[lane].items).toBe(loadedActivity[lane].items);
      for (const lane of lanes) expect(appQueryClient.getQueryData(lane.queryKey)).toBe(lane.data);
      expect(hook.result.current.userBusy).toBe(false);

      if (hasMore)
        getUserProfile
          .mockResolvedValueOnce(nextTopics('topic-3', null))
          .mockResolvedValueOnce(nextReplies('reply-3', null));
      await loadBothLanes(hook);
      if (hasMore) {
        expect(getUserProfile.mock.calls.slice(4).map(([request]) => [request.cursorType, request.cursor])).toEqual([
          ['topics', 'topics-3'],
          ['replies', 'replies-3']
        ]);
        await waitFor(() => {
          expect(activityIds(hook, 'topics')).toEqual(['topic-1', 'topic-2', 'topic-3']);
          expect(activityIds(hook, 'replies')).toEqual(['reply-1', 'reply-2', 'reply-3']);
        });
      } else {
        expect(getUserProfile).toHaveBeenCalledTimes(4);
      }
      getUserProfile.mockResolvedValueOnce(firstPage);
      await actAndWait(() => expect(hook.result.current.refreshUser()).resolves.toBe('completed'));
      await waitFor(() => {
        expectUserPage(hook, firstPage, true);
        expect(hook.result.current.userError).toBeNull();
      });
    });

    it.each(['cancel', 'cancel-after-error', 'inactive', 'user', 'epoch'] as const)(
      'ignores a pending refresh after %s without rebuilding cached pages',
      async (change) => {
        const request = pendingProfileRead();
        let active = true;
        let selectedUser = user;
        let epochs = initialForumSessionEpochs;
        const getUserProfile = twoTopicPages();
        if (change === 'cancel-after-error') getUserProfile.mockRejectedValueOnce(new Error('上次刷新失败'));
        getUserProfile.mockImplementationOnce(request.read).mockImplementation(async ({ id, username }) => ({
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
        await loadSecondTopicPage(hook);
        if (change === 'cancel-after-error') {
          await actAndWait(() => expect(hook.result.current.refreshUser()).resolves.toBe('failed'));
          await waitFor(() => expect(hook.result.current.userError?.message).toBe('上次刷新失败'));
        }
        const profileKey = profileQuery().queryKey;
        const laneKey = [...profileKey, 'topics'];
        const loaded = appQueryClient.getQueryData(laneKey);
        const { pending: refreshing } = await actStart(() => hook.result.current.refreshUser());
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
        await waitFor(() => expect(request.signal?.aborted).toBe(true));
        await actResolveAndWait(request.pending, () => expect(refreshing).resolves.toBe('stale'), {
          ...firstPage,
          displayName: '过期的刷新结果',
          topics: []
        });
        if (change === 'epoch') expect(appQueryClient.getQueryData(laneKey)).toBeUndefined();
        else expect(appQueryClient.getQueryData(laneKey)).toBe(loaded);
        if (change === 'user' || change === 'epoch') {
          await waitForProfile(hook, {
            id: selectedUser.id,
            displayName: '新的页面身份',
            topics: [firstTopic],
            replies: [firstReply]
          });
        } else {
          expect(hook.result.current.activity.topics.items).toHaveLength(2);
        }
        expect(hook.result.current.userBusy).toBe(false);
      }
    );

    it('completes a pending profile refresh when an unrelated source epoch changes', async () => {
      const request = pendingProfileRead();
      let epochs = initialForumSessionEpochs;
      const getUserProfile = twoTopicPages().mockImplementationOnce(request.read);
      const hook = await renderUserController({ getUserProfile, getSessionEpochs: () => epochs });
      try {
        await loadSecondTopicPage(hook);
        const { pending: refreshing } = await actStart(() => hook.result.current.refreshUser());
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
        epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
        await hook.rerender(undefined);
        expect(request.signal).toBeDefined();
        expect(request.signal?.aborted).toBe(false);
        expect(hook.result.current.activity.topics.items).toHaveLength(2);

        await actResolveAndWait(request.pending, () => expect(refreshing).resolves.toBe('completed'), {
          ...firstPage,
          displayName: '刷新后的资料',
          topics: [{ ...firstTopic, id: 'fresh-topic' }]
        });
        await waitFor(() => expect(hook.result.current.userProfile?.displayName).toBe('刷新后的资料'));
        expect(activityIds(hook, 'topics')).toEqual(['fresh-topic']);
        expect(getUserProfile).toHaveBeenCalledTimes(3);
      } finally {
        request.pending.resolve(firstPage);
        await hook.unmount();
      }
    });

    it.each(['unchanged', 'empty'] as const)(
      'applies a successful %s refresh even within the previous update millisecond',
      async (scenario) => {
        const pending = Promise.withResolvers<UserProfile>();
        const getUserProfile = twoTopicPages().mockImplementationOnce(async () => pending.promise);
        const hook = await renderUserController({ getUserProfile });
        await loadSecondTopicPage(hook);
        const before = profileQuery().state;
        const { pending: refreshing } = await actStart(() => hook.result.current.refreshUser());
        await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
        const fresh =
          scenario === 'empty'
            ? {
                ...firstPage,
                topics: [],
                replies: [],
                nextTopicsCursor: null,
                nextRepliesCursor: null
              }
            : firstPage;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(before.dataUpdatedAt);
        try {
          await actResolveAndWait(pending, () => expect(refreshing).resolves.toBe('completed'), fresh);
        } finally {
          clock.mockRestore();
        }
        await waitFor(() => {
          expectUserPage(hook, fresh, true);
          expect(hook.result.current.userError).toBeNull();
          expect(hook.result.current.userBusy).toBe(false);
        });
      }
    );
  });

  it('refreshes the profile as a fresh pagination snapshot and exposes its busy state', async () => {
    const pageTopic = (page: number, title: string) =>
      profileTopic(`topic-${page}`, title, `https://www.nodeseek.com/post-${page}-1`);
    const firstTopic = pageTopic(1, '旧首屏主题');
    const staleSecondTopic = pageTopic(2, '旧第二页主题');
    const refreshedTopic = pageTopic(3, '刷新后的首屏主题');
    const refresh = Promise.withResolvers<UserProfile>();
    const getUserProfile = readProfileOnce({
      ...user,
      topics: [firstTopic],
      nextTopicsCursor: 'topics-2'
    })
      .mockResolvedValueOnce({
        ...user,
        topics: [staleSecondTopic],
        nextTopicsCursor: null
      })
      .mockImplementationOnce(async () => refresh.promise);
    const hook = await renderUserController({ getUserProfile });
    await waitFor(() => expect(hook.result.current.activity.topics.nextCursor).toBe('topics-2'));
    await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
    await waitFor(() => expect(activityIds(hook, 'topics')).toEqual(['topic-1', 'topic-2']));

    let refreshOpen!: Promise<unknown>;
    await act(async () => {
      refreshOpen = hook.result.current.refreshUser();
      await Promise.resolve();
    });
    await waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(hook.result.current.userBusy).toBe(true));

    await actResolveAndWait(refresh, () => refreshOpen, {
      ...user,
      topics: [refreshedTopic],
      nextTopicsCursor: 'fresh-topics-2'
    });

    await waitFor(() => {
      expect(hook.result.current.userBusy).toBe(false);
      expect(activityIds(hook, 'topics')).toEqual(['topic-3']);
      expect(hook.result.current.activity.topics.nextCursor).toBe('fresh-topics-2');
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
      topics: [profileTopic('old-topic', '账号 A 的旧主题', 'https://www.nodeseek.com/post-old-1')]
    };
    const getUserProfile = readProfileOnce(oldRouteProfile).mockImplementationOnce(async () => replacement.promise);
    let sessionEpochs = initialForumSessionEpochs;
    const hook = await renderUserController({
      getSessionEpochs: () => sessionEpochs,
      getUser: () => oldRouteProfile,
      getUserProfile
    });
    await waitForProfile(hook, {
      source: 'nodeseek',
      id: '1',
      username: 'alice',
      displayName: '账号 A 看到的 Alice'
    });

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

    await actResolveAndWait(replacement, () => replacement.promise, { ...user, displayName: 'New session' });
    await waitForProfile(hook, { displayName: 'New session', topics: [], replies: [] });
  });

  it('seeds the visible cursor before verification retries the exact failed page', async () => {
    const linuxUser: UserProfile = {
      ...user,
      source: 'linuxdo',
      id: 'alice',
      url: 'https://linux.do/u/alice',
      nextTopicsCursor: 'topics-2'
    };
    const secondTopic = createTestTopic('linuxdo', 'topic-2', {
      title: '第二页主题',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    });
    let attempts = 0;
    const getUserProfile = jest.fn<UserFixtureRead>(async ({ cursorType }) => {
      if (!cursorType) return linuxUser;
      attempts += 1;
      if (attempts === 1) throw new LinuxDoCloudflareError();
      return { ...linuxUser, topics: [secondTopic], nextTopicsCursor: null };
    });
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const hook = await renderUserController({
      getUser: () => linuxUser,
      getUserProfile,
      showLinuxDoVerification
    });
    await waitFor(() => expect(hook.result.current.activity.topics.nextCursor).toBe('topics-2'));
    await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    await waitFor(() => expect(hook.result.current.activity.topics.items).toEqual([secondTopic]));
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

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('verification-required'));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('failed'));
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
