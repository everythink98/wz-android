import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actStart, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { renderUserRoute } from './renderUserRoute';
import { type Handoff, userActivityFixture } from './userActivityFixture';
import { useUserController } from '@/features/user/useUserController';
import { useAccountOverview } from '@/features/more/useAccountOverview';
import { appQueryClient } from '@/platform/query/serverState';
import { invalidateTopicLists, removeDeletedYaohuoTopic } from '../../../src/forum/topicViews';
import { parseForumUserLink } from '@/domain/forum/links';
import { normalizeUserReference } from '@/domain/forum/userNavigation';
import { followedUserOwner } from '@/domain/reader/readerData';
import type { UserIdentity, UserReference, UserTopicsPage } from '@/domain/forum/models';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { fireEvent } from '../render';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';

import { createUserActivityResponse, laneFor } from '../../fixtures/userActivityEvidence';
import { testForumUser } from '../../helpers/topicFixtures';

function setup(...args: Parameters<typeof userActivityFixture>) {
  const fixture = userActivityFixture(...args);
  const [source] = args;
  const { notify, gateway, requestReadVerification } = fixture;
  return {
    ...fixture,
    mount: (user: UserReference = { source, id: '7', username: 'alice', url: 'https://example.com/user-fixture' }) =>
      renderHook(
        () =>
          useUserController({
            onRetryIdentityStatus: () => undefined,
            active: true,
            notify,
            readerData: fixture.runtime.reader.data,
            readGateway: gateway,
            openLogin: jest.fn(),
            requestReadVerification,
            showYaohuoLogin: jest.fn(),
            user
          }),
        { wrapper: QueryTestWrapper }
      )
  };
}

function mountAccount(fixture: ReturnType<typeof setup>, currentUser: UserIdentity) {
  const session = projectTestAccountSessions(
    createSiteSessionStates({ linuxdo: createLoggedInSession('linuxdo', { currentUser }) })
  ).linuxdo;
  return renderHook(() => useAccountOverview({ active: true, gateway: fixture.gateway, session, site: 'linuxdo' }), {
    wrapper: QueryTestWrapper
  });
}

it.each([false, true])(
  'separates a linux.do follow from a numeric username in both directions (link first %s, USER-01, USER-02)',
  async (linkFirst) => {
    const follow = testForumUser('linuxdo', '888', 'alice');
    const link = parseForumUserLink('https://linux.do/u/888')!;
    const fixture = setup('linuxdo', false, (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/summary.json')) {
        const user =
          path === '/u/alice/summary.json'
            ? { id: 888, username: 'alice', name: 'Alice' }
            : { id: 999, username: '888', name: 'Bob' };
        return Response.json({ user_summary: { user } });
      }
      if (path === '/topics/created-by/888.json') return Response.json({ topic_list: { topics: [] } });
    });
    fixture.runtime.reader.data.followedUsers = { 'linuxdo:888': 'linuxdo:alice' };
    for (const reference of linkFirst ? [link, follow] : [follow, link]) {
      const page = await fixture.mount(reference);
      try {
        await waitFor(() => expect(page.result.current.activity.replies.items).toHaveLength(1));
        expect(page.result.current.userProfile?.username).toBe(reference.username);
        expect(page.result.current.activity.replies.items![0]?.authorId).toBe(reference.username);
        expect(page.result.current.activity.topics.items).toHaveLength(reference === follow ? 1 : 0);
        expect(page.result.current.currentUserFollowed).toBe(reference === follow);
      } finally {
        await page.unmount();
      }
    }
    const account = await mountAccount(fixture, testForumUser('linuxdo', '888', '888'));
    expect(account.result.current.profile?.username).toBe('888');
    expect(fixture.urls.filter((url) => url.includes('/summary.json'))).toHaveLength(2);
    await account.unmount();
  }
);

it('does not read activity for the new owner of a saved linux.do name (USER-01, USER-02)', async () => {
  const fixture = setup('linuxdo');
  const page = await fixture.mount(testForumUser('linuxdo', '88', 'alice'));
  await waitFor(() => expect(page.result.current.userBusy).toBe(false));
  expect(page.result.current.userProfile).toBeNull();
  expect(page.result.current.userError).not.toBeNull();
  expect(fixture.urls.map(laneFor)).not.toContain('topics');
  expect(fixture.urls.map(laneFor)).not.toContain('replies');
});

it('keeps an explicit linux.do UID separate from a link with the same digits (USER-01, USER-02)', async () => {
  const saved = normalizeUserReference(
    followedUserOwner({
      storageKey: 'linuxdo:888',
      followedAt: '2026-12-01T00:00:00Z',
      user: { ...testForumUser('linuxdo', '888', '888'), linuxDoUserId: 888, topics: [] }
    })
  )!;
  const link = parseForumUserLink('https://linux.do/u/888')!;
  let owner = 999;
  const fixture = setup('linuxdo', false, (url) => {
    const path = new URL(url).pathname;
    if (path === '/u/888/summary.json')
      return Response.json({ user_summary: { can_see_summary_stats: true, can_see_user_actions: true } });
    if (path === '/u/888.json') return Response.json({ user: { username: '888', id: owner, name: 'Reader' } });
    if (path === '/topics/created-by/888.json') return Response.json({ topic_list: { topics: [] } });
  });
  const ordinary = await fixture.mount(link);
  await waitFor(() => expect(ordinary.result.current.activity.replies.items).toHaveLength(1));
  expect(ordinary.result.current.userProfile?.linuxDoUserId).toBe(999);
  await ordinary.unmount();
  const page = await fixture.mount(saved);
  await waitFor(() => expect(page.result.current.userBusy).toBe(false));
  expect(page.result.current.userProfile).toBeNull();
  expect(page.result.current.userError).not.toBeNull();
  expect(fixture.urls.filter((url) => url.includes('/user_actions.json'))).toHaveLength(1);
  owner = 888;
  await actAndWait(() => page.result.current.retryUserProfile());
  await waitFor(() => expect(page.result.current.activity.replies.items).toHaveLength(1));
  expect(page.result.current.userProfile?.linuxDoUserId).toBe(888);
  expect(fixture.urls.filter((url) => url.includes('/user_actions.json'))).toHaveLength(2);
});

describe('linux.do saved profile ownership (USER-01, USER-02)', () => {
  const follow = testForumUser('linuxdo', '7', 'alice');
  const summary = (count: number) =>
    Response.json({
      user_summary: { can_see_summary_stats: true, can_see_user_actions: true, topic_count: count, post_count: count }
    });
  const challenge = () => new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
  const activity = (urls: string[]) => urls.map(laneFor).filter((lane) => lane === 'topics' || lane === 'replies');

  it.each(['cached', 'in-flight', 'reopen'])(
    'changes both activity lanes when a name is reassigned (%s)',
    async (mode) => {
      let uid = 7;
      const empty = createUserActivityResponse('linuxdo', true);
      const fixture = setup('linuxdo', false, (url) => {
        if (laneFor(url) === 'details')
          return Response.json({
            user_summary: {
              user: { id: uid, username: 'alice', name: 'Reader' },
              topic_count: uid === 7 ? 1 : 0,
              post_count: uid === 7 ? 1 : 0
            }
          });
        if (uid === 8) return empty(url);
      });
      const account = await mountAccount(fixture, testForumUser('linuxdo', 'alice', 'alice'));
      await waitFor(() => expect(account.result.current.profile?.linuxDoUserId).toBe(7));
      const user = parseForumUserLink('https://linux.do/u/alice')!;
      const release = Promise.withResolvers<void>();
      const read = fixture.gateway.getUserTopics;
      if (mode === 'in-flight')
        jest.spyOn(fixture.gateway, 'getUserTopics').mockImplementationOnce(async (...args) => {
          const page = await read(...args);
          await release.promise;
          return page;
        });
      let page = await fixture.mount(user);
      await waitFor(() => expect(page.result.current.activity.replies.items).toHaveLength(1));
      if (mode !== 'in-flight') await waitFor(() => expect(page.result.current.activity.topics.items).toHaveLength(1));
      if (mode === 'reopen') await page.unmount();
      uid = 8;
      await actAndWait(() => account.result.current.refresh());
      if (mode === 'reopen') page = await fixture.mount(user);
      await waitFor(() => expect(page.result.current.userProfile?.linuxDoUserId).toBe(8));
      await act(() => release.resolve());
      for (const lane of ['replies', 'topics'] as const)
        await waitFor(() => expect(page.result.current.activity[lane].items).toEqual([]));
    }
  );

  it.each([
    { uid: 7, lane: 'topics' },
    { uid: 7, lane: 'replies' },
    { uid: 8, lane: 'replies' }
  ] as const)(
    'resumes challenged $lane only for the same account after a profile update to UID $uid',
    async ({ uid, lane }) => {
      const fresh = Promise.withResolvers<Response>();
      const details = jest
        .fn(() => fresh.promise)
        .mockResolvedValueOnce(summary(1))
        .mockRejectedValueOnce(new TypeError('Network request failed'));
      let blocked = true;
      const fixture = setup('linuxdo', false, (url) => {
        if (laneFor(url) === 'details') return details();
        if (laneFor(url) === lane && blocked) return challenge();
      });
      const account = await mountAccount(fixture, testForumUser('linuxdo', 'alice', 'alice'));
      await waitFor(() => expect(account.result.current.profile?.replyCount).toBe(1));
      await actAndWait(() => account.result.current.refresh());
      await waitFor(() => expect(account.result.current.error).toBeTruthy());
      await account.unmount();

      const page = await fixture.mount(parseForumUserLink('https://linux.do/u/alice')!);
      try {
        await waitFor(() => expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1));
        const [, , recovery] = fixture.requestReadVerification.mock.calls[0];
        const updated =
          uid === 7
            ? summary(2)
            : Response.json({ user_summary: { user: { id: uid, username: 'alice', name: 'Reader' }, post_count: 2 } });
        await act(() => fresh.resolve(updated));
        await waitFor(() =>
          expect(page.result.current.userProfile).toMatchObject({ linuxDoUserId: uid, replyCount: 2 })
        );
        expect(recovery.isCurrent()).toBe(uid === 7);
        blocked = false;
        if (uid !== 7) {
          await waitFor(() =>
            expect(activity(fixture.urls).sort()).toEqual(['replies', 'replies', 'topics', 'topics'])
          );
          const count = fixture.urls.length;
          await actAndWait(() => expect(recovery.resume()).resolves.toBe('stale'));
          expect(fixture.urls).toHaveLength(count);
          return;
        }
        await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
        await waitFor(() => expect(page.result.current.activity[lane].items).toHaveLength(1));
        if (lane === 'topics') expect(page.result.current.activity.topics.nextCursor).toBe('1');
        expect(activity(fixture.urls).sort()).toEqual(['replies', 'topics', lane].sort());
        expect(recovery.isCurrent()).toBe(false);
      } finally {
        fresh.resolve(summary(2));
      }
    }
  );

  it.each(['verification', 'offline'] as const)('preserves %s during the required UID read', async (failure) => {
    let blocked = true;
    const fixture = setup('linuxdo', false, (url) => {
      if (laneFor(url) === 'details') return summary(1);
      if (blocked && laneFor(url) === 'nickname') {
        if (failure === 'verification') return challenge();
        throw new TypeError('Network request failed');
      }
    });
    const page = await fixture.mount(follow);
    await waitFor(() => expect(page.result.current.userError).not.toBeNull());
    expect(page.result.current.userProfile).toBeNull();
    expect(activity(fixture.urls)).toEqual([]);
    if (failure === 'verification') {
      await waitFor(() => expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1));
      const [site, , recovery] = fixture.requestReadVerification.mock.calls[0];
      expect(site).toBe('linuxdo');
      await actAndWait(() => expect(recovery.resume()).resolves.toBe('verification-required'));
      expect(recovery.isCurrent()).toBe(true);
      blocked = false;
      await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
      expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1);
      await actAndWait(() => expect(recovery.resume()).resolves.toBe('stale'));
    } else {
      expect(page.result.current.userError).toMatchObject({ kind: 'ordinary', reason: 'network_error' });
      expect(fixture.requestReadVerification).not.toHaveBeenCalled();
      blocked = false;
      await actAndWait(() => expect(page.result.current.retryUserProfile()).resolves.toBe('completed'));
    }
    await waitFor(() => expect(page.result.current.activity.topics.items).toHaveLength(1));
    expect(page.result.current.userProfile?.linuxDoUserId).toBe(7);
    expect(fixture.urls.filter((url) => laneFor(url) === 'nickname')).toHaveLength(failure === 'verification' ? 3 : 2);
    expect(activity(fixture.urls).sort()).toEqual(['replies', 'topics']);
  });

  it.each(['conflict', 'verification'] as const)(
    'rebuilds both activity lanes after a refresh blocked by %s',
    async (failure) => {
      let phase: 'first' | 'blocked' | 'restored' = 'first';
      const empty = createUserActivityResponse('linuxdo', true);
      const fixture = setup('linuxdo', false, (url) => {
        const lane = laneFor(url);
        if (lane === 'details') return summary(phase === 'first' ? 0 : 1);
        if (lane === 'nickname' && phase === 'blocked')
          return failure === 'verification' ? challenge() : Response.json({ user: { id: 8, username: 'alice' } });
        if (phase === 'first') return empty(url);
      });
      fixture.runtime.reader.data.followedUsers = { 'linuxdo:7': 'linuxdo:alice' };
      const page = await fixture.mount(follow);
      for (const lane of ['topics', 'replies'] as const)
        await waitFor(() => expect(page.result.current.activity[lane].items).toEqual([]));
      expect(page.result.current.currentUserFollowed).toBe(true);
      phase = 'blocked';
      await actAndWait(() =>
        expect(page.result.current.refreshUser()).resolves.toBe(
          failure === 'verification' ? 'verification-required' : 'failed'
        )
      );
      await waitFor(() => expect(page.result.current.userError).not.toBeNull());
      expect(page.result.current.userProfile).toBeNull();
      expect(page.result.current.currentUserFollowed).toBe(false);
      expect(page.result.current.activity.replies.items).toBeUndefined();
      expect(activity(fixture.urls).sort()).toEqual(['replies', 'topics']);
      phase = 'restored';
      if (failure === 'verification') {
        expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1);
        const [, , recovery] = fixture.requestReadVerification.mock.calls[0];
        await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
      } else {
        expect(fixture.requestReadVerification).not.toHaveBeenCalled();
        await actAndWait(() => expect(page.result.current.retryUserProfile()).resolves.toBe('completed'));
      }
      await waitFor(() => expect(page.result.current.currentUserFollowed).toBe(true));
      expect(page.result.current.userProfile).toMatchObject({ topicCount: 1, replyCount: 1 });
      for (const lane of ['topics', 'replies'] as const)
        await waitFor(() => expect(page.result.current.activity[lane].items).toHaveLength(1));
      expect(activity(fixture.urls).sort()).toEqual(['replies', 'replies', 'topics', 'topics']);
    }
  );

  it('retires pending activity and its verification when a saved name changes hands', async () => {
    let owner = 7;
    let first = true;
    const fixture = setup('linuxdo', false, (url) => {
      if (laneFor(url) === 'details')
        return Response.json({ user_summary: { user: { id: owner, username: 'alice', name: 'Reader' } } });
      if (first && laneFor(url) === 'replies') return challenge();
    });
    const late = Promise.withResolvers<UserTopicsPage>();
    const topics = jest.spyOn(fixture.gateway, 'getUserTopics').mockImplementationOnce(() => late.promise);
    const page = await fixture.mount(follow);
    try {
      await waitFor(() => expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1));
      const [, , oldRecovery] = fixture.requestReadVerification.mock.calls[0];
      const oldRetry = page.result.current.activity.replies.retry;
      const signal = topics.mock.calls[0][0].signal;
      owner = 8;
      await actAndWait(() => expect(page.result.current.refreshUser()).resolves.toBe('failed'));
      await waitFor(() => expect(page.result.current.userProfile).toBeNull());
      expect(signal?.aborted).toBe(true);
      expect(oldRecovery.isCurrent()).toBe(false);
      first = false;
      owner = 7;
      await actAndWait(() => page.result.current.retryUserProfile());
      await waitFor(() => expect(page.result.current.activity.topics.items).toHaveLength(1));
      await waitFor(() => expect(page.result.current.activity.replies.items).toHaveLength(1));
      await actAndWait(() => oldRetry());
      await actAndWait(() => expect(oldRecovery.resume()).resolves.toBe('stale'));
      await actResolveAndWait(late, () => late.promise, { items: [], nextCursor: null });
      expect(page.result.current.activity.topics.items).toHaveLength(1);
      expect(activity(fixture.urls).sort()).toEqual(['replies', 'replies', 'topics']);
    } finally {
      late.resolve({ items: [], nextCursor: null });
    }
  });

  it('does not publish an old refresh after the shared Account profile loses its owner', async () => {
    let owner = 7;
    const fixture = setup('linuxdo', false, (url) => {
      if (laneFor(url) === 'details')
        return Response.json({ user_summary: { user: { id: owner, username: 'alice', name: 'Reader' } } });
    });
    const topics = jest.spyOn(fixture.gateway, 'getUserTopics');
    const page = await fixture.mount(follow);
    await waitFor(() => expect(page.result.current.activity.topics.items).toHaveLength(1));
    const account = await mountAccount(fixture, follow);
    expect(account.result.current.profile?.linuxDoUserId).toBe(7);
    const late = Promise.withResolvers<UserTopicsPage>();
    topics.mockClear().mockImplementationOnce(() => late.promise);
    const { pending } = await actStart(() => page.result.current.refreshUser());
    try {
      await waitFor(() => expect(topics).toHaveBeenCalledTimes(1));
      owner = 8;
      await actAndWait(() => account.result.current.refresh());
      await waitFor(() => expect(account.result.current.profile).toBeUndefined());
      await waitFor(() => expect(page.result.current.userProfile).toBeNull());
      expect(topics.mock.calls[0][0].signal?.aborted).toBe(true);
      owner = 7;
      await actAndWait(() => account.result.current.retryOverview());
      await waitFor(() => expect(page.result.current.activity.topics.items).toHaveLength(1));
      await actResolveAndWait(late, () => expect(pending).resolves.toBe('stale'), { items: [], nextCursor: null });
      expect(page.result.current.activity.topics.items).toHaveLength(1);
    } finally {
      late.resolve({ items: [], nextCursor: null });
    }
  });
});

it('keeps a User activity error out of the shared Account profile status', async () => {
  const fixture = setup('linuxdo');
  const user = testForumUser('linuxdo', 'alice', 'alice');
  const userPage = await fixture.mount(user);
  try {
    await waitFor(() => expect(userPage.result.current.activity.replies.items).toHaveLength(1));
    fixture.fail('replies');
    await actAndWait(() => expect(userPage.result.current.refreshUser()).resolves.toBe('failed'));
    await waitFor(() => expect(userPage.result.current.activity.replies.error).not.toBeNull());
    expect(userPage.result.current.userError).toBeNull();
  } finally {
    await userPage.unmount();
  }
  const account = await mountAccount(fixture, user);
  try {
    await waitFor(() => expect(account.result.current.profile?.id).toBe('alice'));
    expect(account.result.current.error).toBeNull();
  } finally {
    await account.unmount();
  }
});

describe('NodeSeek profile error recovery', () => {
  const lookup = '/api/account/find/alice';
  const profilePath = '/api/account/getInfo/7';

  it.each(['topics', 'replies'] as const)(
    '[USER-01] retries malformed NodeSeek %s without confusing them with an empty page',
    async (lane) => {
      let empty = false;
      const fixture = setup('nodeseek', false, (url) => {
        if (laneFor(url) !== lane) return;
        return Response.json({
          success: true,
          [lane === 'topics' ? 'discussions' : 'comments']: empty ? [] : [{ post_id: 101 }]
        });
      });
      const hook = await fixture.mount();
      const other = lane === 'topics' ? 'replies' : 'topics';
      await waitFor(() => expect(hook.result.current.activity[other].items).toHaveLength(1));
      await waitFor(() => expect(hook.result.current.activity[lane].error?.message).toContain('解析'));
      expect(hook.result.current.userProfile?.username).toBe('alice');
      empty = true;
      await actAndWait(() => hook.result.current.activity[lane].retry());
      await waitFor(() => expect(hook.result.current.activity[lane].items).toEqual([]));
      expect(hook.result.current.activity[lane].error).toBeNull();
      expect(fixture.urls.filter((url) => laneFor(url) === other)).toHaveLength(1);
    }
  );

  it.each(['topics', 'replies'] as const)(
    '[USER-01] retries only the malformed second page of NodeSeek %s',
    async (lane) => {
      let retry = false;
      const fixture = setup('nodeseek', false, (url) => {
        if (laneFor(url) === 'details')
          return Response.json({
            success: true,
            detail: { member_id: 7, member_name: 'alice', nPost: 16, nComment: 16 }
          });
        if (laneFor(url) !== lane || new URL(url).searchParams.get('page') !== '2') return;
        const row = { post_id: 202, floor_id: 2, text: '回复', ...(retry && { title: '下一页' }) };
        return Response.json({ success: true, [lane === 'topics' ? 'discussions' : 'comments']: [row] });
      });
      const hook = await fixture.mount();
      const activity = () => hook.result.current.activity[lane];
      await waitFor(() => expect(activity().nextCursor).toBe('2'));
      const first = activity().items;
      await actAndWait(() => hook.result.current.loadMoreActivity(lane));
      await waitFor(() => expect(activity().error?.message).toContain('解析'));
      expect(activity().items).toEqual(first);
      retry = true;
      await actAndWait(() => activity().retry());
      await waitFor(() => expect(activity().items).toHaveLength(2));
      expect(
        fixture.urls.filter((url) => laneFor(url) === lane).map((url) => new URL(url).searchParams.get('page'))
      ).toEqual(['1', '2', '2']);
    }
  );

  it.each(['profile', 'username', 'topic page'] as const)(
    'restores the original NodeSeek %s across the same account handoff',
    async (target) => {
      const path =
        target === 'username' ? lookup : target === 'profile' ? profilePath : '/api/content/list-discussions';
      const requests: Handoff[] = [];
      const fixture = setup('nodeseek', false, (url, handoff) => {
        const request = new URL(url);
        if (target === 'topic page') {
          if (request.pathname === profilePath) {
            return Response.json({ success: true, detail: { member_id: 7, member_name: 'alice', nPost: 16 } });
          }
          if (request.searchParams.get('page') !== '2') return;
        }
        if (request.pathname !== path) return;
        requests.push(handoff);
        if (handoff === 'settled') {
          throw Object.assign(new Error('需要验证'), { source: 'nodeseek', reason: 'cloudflare' });
        }
        if (target === 'username') {
          return Response.json({ success: true, memberList: [{ member_id: 7, member_name: 'alice' }] });
        }
        if (target === 'topic page') {
          return Response.json({ success: true, discussions: [{ post_id: 202, title: '下一页' }] });
        }
      });
      const hook = await fixture.mount({
        source: 'nodeseek',
        id: target === 'username' ? 'alice' : '7',
        username: 'alice',
        url: 'https://www.nodeseek.com/member?t=alice'
      });
      if (target === 'topic page') {
        await waitFor(() => expect(hook.result.current.activity.topics.nextCursor).toBe('2'));
        await actAndWait(() => hook.result.current.loadMoreActivity('topics'));
      }
      await waitFor(() => expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1));
      const [site, , recovery] = fixture.requestReadVerification.mock.calls[0];
      expect(site).toBe('nodeseek');
      expect(recovery.isCurrent()).toBe(true);
      fixture.setHandoff('open');
      await act(async () => hook.rerender(undefined));
      expect(recovery.isCurrent()).toBe(true);
      fixture.setHandoff('resuming');
      await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
      expect(requests.filter((handoff) => handoff === 'resuming')).toHaveLength(1);
      expect(fixture.requestReadVerification).toHaveBeenCalledTimes(1);
      if (target === 'topic page') {
        await act(async () => hook.rerender(undefined));
        await waitFor(() =>
          expect(hook.result.current.activity.topics.items?.map(({ id }) => id)).toEqual(['101', '202'])
        );
      }
    }
  );

  it('keeps the whole profile and both activity cursors until a refresh succeeds', async () => {
    let refreshing = false;
    const repliesResponse = Promise.withResolvers<Response>();
    const fixture = setup('nodeseek', false, (url) => {
      const lane = laneFor(url);
      if (lane === 'details') {
        return Response.json({
          success: true,
          detail: { member_id: 7, member_name: 'alice', nPost: 31, nComment: 31 }
        });
      }
      if (lane !== 'topics' && lane !== 'replies') return;
      if (refreshing && lane === 'replies') return repliesResponse.promise;
      const page = Number(new URL(url).searchParams.get('page'));
      const row = { post_id: refreshing ? 101 : page, title: '主题样本', floor_id: 2, text: '回复样本' };
      return Response.json({ success: true, [lane === 'topics' ? 'discussions' : 'comments']: [row] });
    });
    const hook = await fixture.mount();
    try {
      await waitFor(() => expect(hook.result.current.activity.replies.items).toHaveLength(1));
      await act(async () => {
        await hook.result.current.loadMoreActivity('topics');
        await hook.result.current.loadMoreActivity('replies');
      });
      await waitFor(() => {
        expect(hook.result.current.activity.topics.items).toHaveLength(2);
        expect(hook.result.current.activity.replies.items).toHaveLength(2);
        expect(hook.result.current.activity.topics.nextCursor).toBe('3');
        expect(hook.result.current.activity.replies.nextCursor).toBe('3');
      });
      const previous = hook.result.current.userProfile;
      const previousActivity = hook.result.current.activity;
      const expectPreviousPages = () => {
        expect(hook.result.current.userProfile).toBe(previous);
        for (const lane of ['topics', 'replies'] as const) {
          expect(hook.result.current.activity[lane].items).toBe(previousActivity[lane].items);
          expect(hook.result.current.activity[lane].nextCursor).toBe('3');
        }
      };
      refreshing = true;
      const { pending: refresh } = await actStart(() => hook.result.current.refreshUser());
      await waitFor(() => {
        expect(fixture.urls.map(laneFor).slice(-2)).toEqual(['topics', 'replies']);
        expect(hook.result.current.userBusy).toBe(true);
      });
      const beforeDuplicate = fixture.urls.length;
      expectPreviousPages();
      await act(async () => {
        void hook.result.current.refreshUser();
        await Promise.resolve();
      });
      const afterDuplicate = fixture.urls.length;
      await actResolveAndWait(
        repliesResponse,
        () => expect(refresh).resolves.toBe('failed'),
        new Response('activity unavailable', { status: 503 })
      );
      expect(afterDuplicate).toBe(beforeDuplicate);
      await waitFor(() => {
        expect(hook.result.current.userBusy).toBe(false);
        expect(hook.result.current.activity.replies.error).not.toBeNull();
      });
      expectPreviousPages();
    } finally {
      repliesResponse.resolve(new Response('activity unavailable', { status: 503 }));
      await hook.unmount();
    }
  });

  it.each([
    { label: 'retries username resolution', failedPath: lookup, leaves: false },
    { label: 'retries the resolved profile', failedPath: profilePath, leaves: false },
    { label: 'ignores a queued press after leaving', failedPath: lookup, leaves: true }
  ])('$label from the profile error button', async ({ failedPath, leaves }) => {
    let fail = true;
    const fixture = setup('nodeseek', false, (url) => {
      const path = new URL(url).pathname;
      if (fail && path === failedPath) {
        fail = false;
        return new Response('temporarily unavailable', { status: 503 });
      }
      if (path === lookup) {
        return new Response(JSON.stringify({ success: true, memberList: [{ member_id: 7, member_name: 'alice' }] }));
      }
    });
    const { view, navigation } = await renderUserRoute(
      { source: 'nodeseek', username: 'alice', url: 'https://www.nodeseek.com/member?t=alice' },
      fixture.runtime
    );
    const requestedPaths = () => fixture.urls.map((url) => new URL(url).pathname);
    const retry = await view.findByRole('button', { name: '重试资料' });
    expect(requestedPaths()).toEqual(failedPath === lookup ? [lookup] : [lookup, profilePath]);
    expect(view.queryByRole('button', { name: '关注' })).toBeNull();

    if (leaves) {
      const queuedPress = retry.props.onClick;
      expect(queuedPress).toEqual(expect.any(Function));
      await act(() => navigation.navigate('MainTabs', { screen: 'feed' }));
      expect(navigation.getCurrentRoute()?.name).toBe('MainTabs');
      await act(() => queuedPress({ target: 1, currentTarget: 1, nativeEvent: {} }));
      expect(requestedPaths()).toEqual([lookup]);
      return;
    }

    await fireEvent.press(retry);
    expect(await view.findByRole('button', { name: '关注' })).toBeTruthy();
    expect(requestedPaths().filter((path) => path === lookup)).toHaveLength(failedPath === lookup ? 2 : 1);
    expect(requestedPaths().filter((path) => path === profilePath)).toHaveLength(failedPath === profilePath ? 2 : 1);
  });
});

describe.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)('%s independent user activity reads', (source) => {
  it.each(['topics', 'replies'] as const)(
    'retries only the failed %s lane and keeps the recovered rows on a failed refresh',
    async (lane) => {
      const fixture = setup(source);
      fixture.fail(lane);
      const hook = await fixture.mount();
      await waitFor(() => expect(hook.result.current.userProfile?.username).toBe('alice'));
      await waitFor(() => expect(hook.result.current.activity[lane].error).not.toBeNull());
      expect(hook.result.current.activity[lane].items).toBeUndefined();
      const other = lane === 'topics' ? 'replies' : 'topics';
      await waitFor(() => expect(hook.result.current.activity[other].items).toHaveLength(1));
      const good = structuredClone(hook.result.current.activity[other].items);
      const before = fixture.urls.length;
      fixture.fail(undefined);
      await actAndWait(() => hook.result.current.activity[lane].retry());
      await waitFor(() => {
        expect(hook.result.current.activity[lane].items).toHaveLength(1);
        expect(hook.result.current.activity[lane].error).toBeNull();
      });
      expect(hook.result.current.activity[other].items).toEqual(good);
      expect(fixture.urls.slice(before).map(laneFor)).toEqual([lane]);

      const recovered = structuredClone(hook.result.current.activity[lane].items);
      fixture.fail(lane);
      await actAndWait(() => expect(hook.result.current.refreshUser()).resolves.toBe('failed'));
      await waitFor(() => expect(hook.result.current.activity[lane].error).not.toBeNull());
      expect(hook.result.current.activity[lane].items).toEqual(recovered);
    }
  );

  it('waits for the profile, then starts both first pages independently without extra reads', async () => {
    const profile = Promise.withResolvers<void>();
    const activity = Promise.withResolvers<void>();
    const response = createUserActivityResponse(source, false);
    const fixture = setup(source, false, async (url) => {
      const lane = laneFor(url);
      if (lane === 'details') await profile.promise;
      if (lane === 'topics' || lane === 'replies') await activity.promise;
      return response(url);
    });
    const requests = () => fixture.urls.map(laneFor);
    const expected =
      source === 'linuxdo' ? ['details', 'nickname', 'replies', 'topics'] : ['details', 'replies', 'topics'];
    const hook = await fixture.mount();
    try {
      await waitFor(() => expect(requests()).toContain('details'));
      expect(requests()).not.toContain('topics');
      expect(requests()).not.toContain('replies');
      await act(async () => profile.resolve());
      await waitFor(() => expect(requests().sort()).toEqual(expected));
      if (source === 'linuxdo') expect(hook.result.current.userProfile?.displayName).toBe('Alice 昵称');
      await act(async () => activity.resolve());
      await waitFor(() => expect(hook.result.current.activity.topics.items).toHaveLength(1));
      await waitFor(() => expect(hook.result.current.activity.replies.items).toHaveLength(1));
      expect(requests().sort()).toEqual(expected);
    } finally {
      profile.resolve();
      activity.resolve();
    }
  });
});

describe.each(['nodeseek', 'linuxdo', 'yaohuo', 'yaohuo-inline'] as const)('%s author activity', (site) => {
  it.each(['posted', 'saved'] as const)(
    'reads only the changed topics on return after %s (USER-01)',
    async (receipt) => {
      const inline = site === 'yaohuo-inline';
      const source = inline ? 'yaohuo' : site;
      const user = { source, id: source === 'linuxdo' ? 'alice' : '7', username: 'alice', url: '' };
      const original = createUserActivityResponse(source, receipt === 'posted');
      const updated = createUserActivityResponse(source, false);
      let changed = false;
      const fixture = setup(source, false, async (url) => {
        if (inline && laneFor(url) === 'details') {
          const title = changed ? '新标题' : receipt === 'saved' ? '主题样本' : '';
          return new Response(
            '<div class="content">昵称:alice<br/>发帖:' +
              (title ? '1' : '0') +
              '<br/><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(1)</a></div>' +
              (title
                ? `<div class="uinfo-topics"><div class="listdata"><a href="/bbs-101.html?classid=177">${title}</a>/alice/阅1/2026-05-20 10:30</div></div>`
                : '')
          );
        }
        if (laneFor(url) !== 'topics') return updated(url);
        return changed ? new Response((await updated(url).text()).replace('主题样本', '新标题')) : original(url);
      });
      async function visit(titles: string[]) {
        const hook = await fixture.mount(user);
        try {
          await waitFor(() => expect(hook.result.current.activity.replies.items).toHaveLength(1));
          await waitFor(() =>
            expect(hook.result.current.activity.topics.items?.map((item) => item.title)).toEqual(titles)
          );
        } finally {
          await hook.unmount();
        }
      }
      await visit(receipt === 'posted' ? [] : ['主题样本']);
      const offset = fixture.urls.length;
      changed = true;
      invalidateTopicLists(appQueryClient, { source, sessionEpoch: 0, identityKey: source + ':' + user.id }, receipt);
      await visit(['新标题']);
      await visit(['新标题']);
      expect(fixture.urls.slice(offset).map(laneFor)).toEqual([inline ? 'details' : 'topics']);
    }
  );
});

describe('Yaohuo user activity pagination', () => {
  const pageNumber = (url: string) => Number(new URL(url).searchParams.get('page') || '1');

  function activityRows(lane: 'topics' | 'replies', page: number) {
    const count = page === 1 && lane === 'topics' ? 30 : 1;
    return Array.from({ length: count }, (_, index) => {
      const id = page * 100 + index;
      return lane === 'topics'
        ? `<div class="listdata"><a href="/bbs-${id}.html?classid=177">主题 ${id}</a>/alice/阅1/2026-05-20 10:30</div>`
        : `<div>alice (7) #2 回复样本 ${id}。 2026-05-20 10:30 <a href="/bbs-${id}.html">查看</a></div>`;
    }).join('');
  }

  it.each([0, 1])(
    'publishes both new pages without undoing a deletion confirmed during refresh (deletion epoch %i)',
    async (sessionEpoch) => {
      const replies = Promise.withResolvers<Response>();
      let refreshing = false;
      const fixture = setup('yaohuo', false, (url) => {
        if (!refreshing) return;
        if (laneFor(url) === 'topics') return new Response(activityRows('topics', 1));
        if (laneFor(url) === 'replies') return replies.promise;
      });
      const hook = await fixture.mount();
      const topicIds = () => hook.result.current.activity.topics.items?.map(({ id }) => id);
      const replyTopic = () => hook.result.current.activity.replies.items?.[0]?.topicId;
      await waitFor(() => {
        expect(topicIds()).toEqual(['101']);
        expect(replyTopic()).toBe('101');
      });
      refreshing = true;
      const { pending } = await actStart(() => hook.result.current.refreshUser());
      await waitFor(() => expect(fixture.urls.map(laneFor).slice(-3)).toEqual(['details', 'topics', 'replies']));
      await act(() => removeDeletedYaohuoTopic(appQueryClient, { sessionEpoch, topicId: '101', authorId: '7' }));
      await waitFor(() => expect(topicIds()).toEqual(sessionEpoch === 0 ? [] : ['101']));
      expect(replyTopic()).toBe('101');
      await actResolveAndWait(
        replies,
        () => expect(pending).resolves.toBe('completed'),
        new Response(activityRows('replies', 2))
      );
      await waitFor(() => expect(replyTopic()).toBe('200'));
      const page = Array.from({ length: 30 }, (_, index) => String(100 + index));
      expect(topicIds()).toEqual(page.filter((id) => sessionEpoch !== 0 || id !== '101'));
    }
  );

  it.each(['topics', 'replies'] as const)(
    'retains prior %s and stops when an older activity page redirects back to the first',
    async (lane) => {
      const fixture = setup('yaohuo', false, (url) => {
        if (laneFor(url) !== lane) return;
        const requestPage = pageNumber(url);
        const page = requestPage === 3 ? 1 : requestPage;
        const current = new URL(url);
        current.searchParams.set('page', String(page));
        const next = new URL(current);
        next.searchParams.set('page', String(page + 1));
        const response = new Response(`${activityRows(lane, page)}<a href="${next}">下一页</a>`);
        Object.defineProperty(response, 'url', { value: current.toString() });
        return response;
      });
      const hook = await fixture.mount();
      const initialCount = lane === 'topics' ? 30 : 1;
      const activity = () => hook.result.current.activity[lane].items;
      const continuation = () => hook.result.current.activity[lane].nextCursor;
      const loadMore = () => hook.result.current.loadMoreActivity(lane);
      await waitFor(() => expect(activity()).toHaveLength(initialCount));
      await actAndWait(() => loadMore());
      await waitFor(() => expect(activity()).toHaveLength(initialCount + 1));
      await actAndWait(() => loadMore());
      await waitFor(() => expect(continuation()).toBeNull());
      await actAndWait(() => loadMore());

      expect({
        items: activity()?.length,
        pagesRequested: fixture.urls.filter((url) => laneFor(url) === lane).map(pageNumber)
      }).toEqual({
        items: initialCount + 1,
        pagesRequested: [1, 2, 3]
      });
    }
  );

  it.each<{ lane: 'topics' | 'replies'; forward: boolean }>([
    { lane: 'topics', forward: false },
    { lane: 'topics', forward: true },
    { lane: 'replies', forward: false },
    { lane: 'replies', forward: true }
  ])('keeps $lane and uses only forward continuations (valid candidate: $forward)', async ({ lane, forward }) => {
    const fixture = setup('yaohuo', false, (url) => {
      if (laneFor(url) !== lane) return;
      const page = pageNumber(url);
      const link = (targetPage: number) => {
        const target = new URL(url);
        target.searchParams.set('page', String(targetPage));
        return `<a href="${target}">下一页</a>`;
      };
      const next = page === 1 ? link(2) : page === 2 ? link(1) + (forward ? link(3) : '') : '';
      return new Response(activityRows(lane, page) + next);
    });
    const hook = await fixture.mount();
    const initialCount = lane === 'topics' ? 30 : 1;
    const activity = () => hook.result.current.activity[lane].items;
    const hasMore = () => Boolean(hook.result.current.activity[lane].nextCursor);
    const loadMore = () => hook.result.current.loadMoreActivity(lane);
    await waitFor(() => expect(activity()).toHaveLength(initialCount));
    expect(hasMore()).toBe(true);

    await actAndWait(() => loadMore());
    await waitFor(() => expect(activity()).toHaveLength(initialCount + 1));
    expect(hasMore()).toBe(forward);
    await actAndWait(() => loadMore());

    expect(fixture.urls.filter((url) => laneFor(url) === lane).map(pageNumber)).toEqual(forward ? [1, 2, 3] : [1, 2]);
    await waitFor(() => {
      expect(activity()).toHaveLength(initialCount + (forward ? 2 : 1));
      expect(hasMore()).toBe(false);
    });
  });
});
