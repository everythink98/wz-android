import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Fetcher } from '@/platform/network/request';
import { buildDiscourseLevelProfileFromSummary } from '@/sources/discourse/level';
import { linuxDoConnectHtml } from '../../../tests/fixtures/linuxDoConnectEvidence';
import { createLinuxDoWebViewFallbackFetcher } from './browserFallback';
import { getLinuxDoLevelProfile } from './level';

vi.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => store.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      __store: store
    }
  };
});

const connectSession = vi.hoisted(() => ({
  fingerprint: vi.fn<() => Promise<string | null>>(),
  snapshots: new Map<string, string>()
}));

vi.mock('@/platform/network/managedCookies', () => ({
  readConnectLevelSessionFingerprint: connectSession.fingerprint
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => connectSession.snapshots.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    connectSession.snapshots.set(key, value);
  }
}));

const asyncStorage = AsyncStorage as typeof AsyncStorage & { __store: Map<string, string> };
const CONNECT_HOME = 'https://connect.linux.do/';

function connectResponse(
  html = linuxDoConnectHtml,
  { url = CONNECT_HOME, status = 200, contentType = 'text/html' } = {}
) {
  const response = new Response(html, { status, headers: { 'content-type': contentType } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function forumSummary(trustLevel = 3) {
  return Response.json({ user_summary: { user: { username: 'alice', trust_level: trustLevel }, days_visited: 119 } });
}

describe('linux.do level profile', () => {
  it('reads the twelve official requirements from the current Connect session alongside verified forum statistics', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => (url === CONNECT_HOME ? connectResponse() : forumSummary()));
    const key = 'linuxdo-level-snapshot:alice';
    const stored = JSON.stringify({ username: 'alice', values: { 'connect:访问天数': 30 } });
    asyncStorage.__store.set(key, stored);

    const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 3,
      targetLevel: null,
      source: 'connect',
      estimate: false,
      connectAccountVerified: false,
      achievedCount: 12,
      totalCount: 12,
      activity: { daysVisited: 119 }
    });
    expect(profile.requirements.map(({ label, current, required, met }) => [label, current, required, met])).toEqual([
      ['访问天数', 88, 50, true],
      ['浏览话题', 3984, 500, true],
      ['浏览帖子', 29935, 20000, true],
      ['回复话题', 26, 10, true],
      ['点赞', 44, 30, true],
      ['获赞', 24, 20, true],
      ['获赞天数', 10, 7, true],
      ['获赞用户', 23, 5, true],
      ['被举报帖子', 0, 5, true],
      ['举报用户', 0, 5, true],
      ['被禁言', 0, 0, true],
      ['被封禁', 0, 0, true]
    ]);
    expect(profile.requirements.every(({ displayChange }) => displayChange === undefined)).toBe(true);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://linux.do/my/summary.json', CONNECT_HOME]);
    expect(fetcher).toHaveBeenLastCalledWith(
      CONNECT_HOME,
      expect.objectContaining({ method: 'GET', credentials: 'include', redirect: 'manual' })
    );
    expect(AsyncStorage.getItem).not.toHaveBeenCalled();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(asyncStorage.__store.get(key)).toBe(stored);
  });

  it('compares a Connect card with only a nickname across refreshes of the same login session', async () => {
    connectSession.fingerprint.mockResolvedValue('a'.repeat(64));
    let visits = 88;
    const fetcher: Fetcher = async (url) =>
      url === CONNECT_HOME
        ? connectResponse(linuxDoConnectHtml.replace('>88</span>', `>${visits}</span>`))
        : forumSummary();
    const read = () => getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

    expect((await read()).requirements[0]).not.toHaveProperty('change');
    visits = 91;
    expect((await read()).requirements[0]).toMatchObject({ current: 91, change: 3, displayChange: '较上次 +3' });
    expect((await read()).requirements[0]).toMatchObject({ current: 91, change: 0 });

    connectSession.fingerprint.mockResolvedValue('b'.repeat(64));
    visits = 102;
    expect((await read()).requirements[0]).not.toHaveProperty('change');
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('uses the LV2 site status, visible counts and extra conditions of the identified card', async () => {
    const html = linuxDoConnectHtml
      .replace('<div>信任级别 3</div>', '<div>信任级别 2</div>')
      .replace('<div class="card">', '<div class="card">无关资料</div><div class="card">')
      .replace('badge-success">已达到', 'badge-warning">未达到')
      .replace(
        'tl3-ring-circle met" style="--val: 88; --max: 50"',
        'tl3-ring-circle unmet" style="--val: 9; --max: 10"'
      )
      .replace('>88</span>', '>91</span>')
      .replace('/ 50</span>', '/ 70</span>')
      .replace(
        '<div class="tl3-quota-card met">',
        '<div class="tl3-quota-card unmet"><span class="tl3-quota-label">额外上限</span><span class="tl3-quota-nums">7 / 7</span></div><div class="tl3-quota-card met">'
      )
      .replace('tl3-veto-item met', 'tl3-veto-item unmet')
      .replace(/tl3-veto-back[^\n]+tl3-veto-value">0/, (match) => match.slice(0, -1) + '1');
    const fetcher: Fetcher = async (url) => (url === CONNECT_HOME ? connectResponse(html) : forumSummary(2));

    const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

    expect(profile).toMatchObject({
      currentLevel: 2,
      targetLevel: 3,
      source: 'connect',
      achievedCount: 10,
      totalCount: 13
    });
    expect(profile.requirements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '访问天数', current: 91, required: 70, met: false }),
        expect.objectContaining({ label: '额外上限', current: 7, required: 7, met: false, direction: 'maximum' }),
        expect.objectContaining({ label: '被禁言', current: 1, required: 0, met: false, direction: 'maximum' })
      ])
    );
  });

  it.each([
    ['another origin', () => connectResponse(linuxDoConnectHtml, { url: 'https://connect.linux.do.invalid/' })],
    ['a non-home path', () => connectResponse(linuxDoConnectHtml, { url: CONNECT_HOME + 'login' })],
    ['no final URL', () => connectResponse(linuxDoConnectHtml, { url: '' })],
    ['a non-HTML response', () => connectResponse(linuxDoConnectHtml, { contentType: 'application/json' })],
    ['an expired session redirect', () => connectResponse('', { status: 302 })],
    ['an expired session HTTP error', () => connectResponse('', { status: 401 })],
    ['a login page with HTTP 200', () => connectResponse('<main><a href="/login">登录</a></main>')],
    ['rate limiting', () => connectResponse('', { status: 429 })],
    ['a Cloudflare challenge', () => connectResponse('<form class="challenge-form"></form>', { status: 403 })],
    [
      'a differently leveled Connect account',
      () => connectResponse(linuxDoConnectHtml.replace('<div>信任级别 3</div>', '<div>信任级别 4</div>'))
    ],
    ['a missing current value', () => connectResponse(linuxDoConnectHtml.replace('>88</span>', '></span>'))],
    ['a missing quota threshold', () => connectResponse(linuxDoConnectHtml.replace('>0 / 5</span>', '>0</span>'))],
    ['a missing bar section', () => connectResponse(linuxDoConnectHtml.replaceAll('tl3-bar-item', 'unknown-bar-item'))],
    [
      'a missing veto value',
      () => connectResponse(linuxDoConnectHtml.replace('tl3-veto-value">0', 'tl3-veto-value">'))
    ],
    [
      'conflicting site statuses',
      () => connectResponse(linuxDoConnectHtml.replace('tl3-ring-circle met', 'tl3-ring-circle unmet'))
    ],
    [
      'two indistinguishable cards',
      () =>
        connectResponse(
          linuxDoConnectHtml.replace(
            '</body>',
            linuxDoConnectHtml.slice(
              linuxDoConnectHtml.indexOf('<div class="card">'),
              linuxDoConnectHtml.indexOf('</body>')
            ) + '</body>'
          )
        )
    ]
  ])('keeps verified activity and leaves Connect history untouched after %s', async (_, reply) => {
    const key = 'linuxdo-level-snapshot:alice';
    const stored = JSON.stringify({ username: 'alice', values: { 'connect:访问天数': 30 } });
    asyncStorage.__store.set(key, stored);
    const fetcher = vi.fn<Fetcher>(async (url) => (url === CONNECT_HOME ? reply() : forumSummary()));

    const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

    expect(profile).toMatchObject({
      currentLevel: 3,
      source: 'summary',
      requirements: [],
      activity: { daysVisited: 119 },
      connectError: expect.stringContaining('请重试等级')
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(AsyncStorage.getItem).not.toHaveBeenCalled();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(asyncStorage.__store.get(key)).toBe(stored);
  });

  it.each(['alice', 'bob'])(
    'uses an explicit sameAs proof only if the Connect card names the current forum account (%s)',
    async (owner) => {
      const html = linuxDoConnectHtml.replace(
        '<div class="card">',
        `<div class="card" itemscope itemtype="https://schema.org/Person"><a itemprop="sameAs" href="https://linux.do/u/${owner}">论坛资料</a>`
      );
      const key = 'linuxdo-level-snapshot:alice';
      const stored = JSON.stringify({ username: 'alice', values: { days_visited: 110, 'connect:访问天数': 80 } });
      asyncStorage.__store.set(key, stored);
      const fetcher: Fetcher = async (url) => (url === CONNECT_HOME ? connectResponse(html) : forumSummary());

      const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

      if (owner === 'alice') {
        expect(profile.requirements[0]).toMatchObject({ current: 88, change: 8, displayChange: '较上次 +8' });
        expect(JSON.parse(asyncStorage.__store.get(key)!)).toMatchObject({
          username: 'alice',
          values: { days_visited: 110, 'connect:访问天数': 88 }
        });
      } else {
        expect(profile).toMatchObject({
          source: 'summary',
          connectError: expect.stringContaining('账号资料不一致'),
          activity: { daysVisited: 119 },
          requirements: []
        });
        expect(AsyncStorage.getItem).not.toHaveBeenCalled();
        expect(asyncStorage.__store.get(key)).toBe(stored);
      }
    }
  );

  it('uses the existing managed WebView fallback if a Connect GET receives a direct challenge', async () => {
    const defaultFetcher = vi.fn<Fetcher>(async (url) =>
      url === CONNECT_HOME
        ? new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
        : forumSummary()
    );
    const webViewFetcher = vi.fn<Fetcher>(async () => connectResponse());
    const fetcher = createLinuxDoWebViewFallbackFetcher({ defaultFetcher, webViewFetcher });

    const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

    expect(profile).toMatchObject({ source: 'connect', totalCount: 12 });
    expect(defaultFetcher).toHaveBeenCalledTimes(2);
    expect(webViewFetcher).toHaveBeenCalledExactlyOnceWith(CONNECT_HOME, expect.objectContaining({ method: 'GET' }));
  });

  it.each(['abort', 'account change'])('drops a Connect response while its body is pending after %s', async (event) => {
    const controller = new AbortController();
    const reply = connectResponse();
    const body = Promise.withResolvers<string>();
    const text = vi.spyOn(reply, 'text').mockReturnValue(body.promise);
    let current = true;
    const fetcher: Fetcher = async (url) => (url === CONNECT_HOME ? reply : forumSummary());
    const reading = getLinuxDoLevelProfile({ fetcher, signal: controller.signal, isCurrent: () => current });
    const result = expect(reading).rejects.toThrow('请求已取消');
    await vi.waitFor(() => expect(text).toHaveBeenCalledTimes(1));

    if (event === 'abort') controller.abort();
    else current = false;
    body.resolve(linuxDoConnectHtml);

    await result;
    expect(AsyncStorage.getItem).not.toHaveBeenCalled();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it.each(['Alice', 'bob'])(
    'verifies Connect account ownership from #userMenuDropdown .user-menu-info child[1] @username (%s) (#8)',
    async (menuUser) => {
      const html = linuxDoConnectHtml.replace('<div>信任级别 3</div>', `<div>@${menuUser} · 信任级别 3</div>`);
      const key = 'linuxdo-level-snapshot:alice';
      const stored = JSON.stringify({ username: 'alice', values: { days_visited: 110, 'connect:访问天数': 80 } });
      asyncStorage.__store.set(key, stored);
      const fetcher: Fetcher = async (url) => (url === CONNECT_HOME ? connectResponse(html) : forumSummary());

      const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

      if (menuUser.toLowerCase() === 'alice') {
        expect(profile).toMatchObject({
          source: 'connect',
          connectAccountVerified: true,
          achievedCount: 12,
          totalCount: 12
        });
        expect(profile.requirements[0]).toMatchObject({ current: 88, change: 8, displayChange: '较上次 +8' });
        expect(JSON.parse(asyncStorage.__store.get(key)!)).toMatchObject({
          username: 'alice',
          values: { days_visited: 110, 'connect:访问天数': 88 }
        });
      } else {
        expect(profile).toMatchObject({
          source: 'summary',
          connectError: expect.stringContaining('账号资料不一致'),
          activity: { daysVisited: 119 },
          requirements: []
        });
        expect(AsyncStorage.getItem).not.toHaveBeenCalled();
        expect(asyncStorage.__store.get(key)).toBe(stored);
      }
    }
  );

  it('survives auth.session-token rotation on verified Connect and isolates unverified rotation by exact cookie digest (#20)', async () => {
    const tokenDigest = (token: string) => createHash('sha256').update(`connect-level\0${token}`).digest('hex');

    // 1) Verified @username Connect page rotating cookie mid-flight (even without Set-Cookie header exposed)
    const verifiedKey = 'linuxdo-level-snapshot:alice';
    asyncStorage.__store.set(verifiedKey, JSON.stringify({ username: 'alice', values: { 'connect:访问天数': 80 } }));
    const verifiedHtml = linuxDoConnectHtml.replace('<div>信任级别 3</div>', '<div>@alice · 信任级别 3</div>');
    connectSession.fingerprint.mockResolvedValueOnce('a'.repeat(64)).mockResolvedValueOnce('b'.repeat(64));
    const verifiedProfile = await getLinuxDoLevelProfile({
      fetcher: async (url) => (url === CONNECT_HOME ? connectResponse(verifiedHtml) : forumSummary()),
      expectedUsername: 'alice'
    });
    expect(verifiedProfile).toMatchObject({ source: 'connect', connectAccountVerified: true });
    expect(verifiedProfile.requirements[0]).toMatchObject({ current: 88, change: 8, displayChange: '较上次 +8' });

    // 2) Unlinked nickname-only Connect page with Set-Cookie matching post-request digest:
    //    succeeds without aborting, does NOT leak cross-session delta from fpBefore, and tracks future refreshes under rotatedFp.
    const rotatedToken = 'rotated-token-v2';
    const rotatedFp = tokenDigest(rotatedToken);
    connectSession.fingerprint
      .mockReset()
      .mockResolvedValueOnce('a'.repeat(64))
      .mockResolvedValueOnce(rotatedFp)
      .mockResolvedValueOnce(rotatedFp)
      .mockResolvedValueOnce(rotatedFp);
    connectSession.snapshots.set(
      'linuxdo-level-connect-session',
      JSON.stringify({ username: 'alice', fingerprint: 'a'.repeat(64), values: { 'connect:访问天数': 85 } })
    );
    const rotatedResponse = new Response(linuxDoConnectHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html',
        'set-cookie': `other=1; Expires=Mon, 07 Dec 2026 12:00:00 GMT; Path=/, auth.session-token=${rotatedToken}; Path=/; HttpOnly; Secure`
      }
    });
    Object.defineProperty(rotatedResponse, 'url', { value: CONNECT_HOME });
    const rotatedProfile = await getLinuxDoLevelProfile({
      fetcher: async (url) => (url === CONNECT_HOME ? rotatedResponse : forumSummary()),
      expectedUsername: 'alice'
    });
    expect(rotatedProfile).toMatchObject({ source: 'connect', connectAccountVerified: false });
    expect(rotatedProfile.requirements[0]).not.toHaveProperty('change');
    expect(JSON.parse(connectSession.snapshots.get('linuxdo-level-connect-session')!)).toMatchObject({
      username: 'alice',
      fingerprint: rotatedFp,
      values: expect.objectContaining({ 'connect:访问天数': 88 })
    });

    const nextProfile = await getLinuxDoLevelProfile({
      fetcher: async (url) =>
        url === CONNECT_HOME ? connectResponse(linuxDoConnectHtml.replace('>88</span>', '>90</span>')) : forumSummary(),
      expectedUsername: 'alice'
    });
    expect(nextProfile.requirements[0]).toMatchObject({ current: 90, change: 2, displayChange: '较上次 +2' });
  });

  it('rejects an unlinked Connect response whose Set-Cookie token digest does not match the current switched session (#20)', async () => {
    const previous = JSON.stringify({
      username: 'alice',
      fingerprint: 'a'.repeat(64),
      values: { 'connect:访问天数': 85 }
    });
    connectSession.snapshots.set('linuxdo-level-connect-session', previous);
    // Request started on 'a'..., response tried to rotate to 'old-session-rotated',
    // while a concurrent switch changed CookieManager to 'c'...
    connectSession.fingerprint.mockResolvedValueOnce('a'.repeat(64)).mockResolvedValueOnce('c'.repeat(64));
    const mismatchedResponse = new Response(linuxDoConnectHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html',
        'set-cookie': 'auth.session-token=old-session-rotated; Path=/; HttpOnly; Secure'
      }
    });
    Object.defineProperty(mismatchedResponse, 'url', { value: CONNECT_HOME });

    await expect(
      getLinuxDoLevelProfile({
        fetcher: async (url) => (url === CONNECT_HOME ? mismatchedResponse : forumSummary()),
        expectedUsername: 'alice'
      })
    ).rejects.toThrow('请求已取消');
    expect(connectSession.snapshots.get('linuxdo-level-connect-session')).toBe(previous);
  });

  it('aborts a verified @username Connect refresh when the forum account switches mid-flight (#20)', async () => {
    const verifiedHtml = linuxDoConnectHtml.replace('<div>信任级别 3</div>', '<div>@alice · 信任级别 3</div>');
    const key = 'linuxdo-level-snapshot:alice';
    const stored = JSON.stringify({ username: 'alice', values: { 'connect:访问天数': 80 } });
    asyncStorage.__store.set(key, stored);
    let current = true;
    const fetcher: Fetcher = async (url) => {
      if (url === CONNECT_HOME) {
        current = false;
        return connectResponse(verifiedHtml);
      }
      return forumSummary();
    };

    await expect(
      getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice', isCurrent: () => current })
    ).rejects.toThrow('请求已取消');
    expect(asyncStorage.__store.get(key)).toBe(stored);
  });

  it.each([
    ['an unrotated mid-flight session switch', 'b'.repeat(64)],
    ['a mid-flight Connect cookie clear', null]
  ])(
    'aborts an unlinked Connect refresh after %s without overwriting the previous snapshot (#20)',
    async (_, nextFp) => {
      const previous = JSON.stringify({
        username: 'alice',
        fingerprint: 'a'.repeat(64),
        values: { 'connect:访问天数': 85 }
      });
      connectSession.snapshots.set('linuxdo-level-connect-session', previous);
      connectSession.fingerprint.mockResolvedValueOnce('a'.repeat(64)).mockResolvedValueOnce(nextFp);

      await expect(
        getLinuxDoLevelProfile({
          fetcher: async (url) => (url === CONNECT_HOME ? connectResponse() : forumSummary()),
          expectedUsername: 'alice'
        })
      ).rejects.toThrow('请求已取消');
      expect(connectSession.snapshots.get('linuxdo-level-connect-session')).toBe(previous);
    }
  );

  it.each([
    [0, 1, true],
    [1, 2, true],
    [4, null, false]
  ])('reads level %i with its actual next target and no implicit Connect request', async (level, target, estimate) => {
    const summary = Response.json({ user_summary: { days_visited: 19, likes_received: 4 } });
    Object.defineProperty(summary, 'url', { value: 'https://linux.do/u/alice/summary' });
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/my/summary.json')) return summary;
      if (url.endsWith('/session/current.json'))
        return Response.json({ current_user: { username: 'Alice', trust_level: level } });
      throw new Error('Unexpected request');
    });
    const stored = JSON.stringify({ username: 'Alice', values: { days_visited: 16, 'connect:访问': 8 } });
    asyncStorage.__store.set('linuxdo-level-snapshot:Alice', stored);

    const profile = await getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' });

    expect(profile).toMatchObject({
      currentLevel: level,
      targetLevel: target,
      estimate,
      activity: { daysVisited: 19 }
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://linux.do/my/summary.json',
      'https://linux.do/session/current.json'
    ]);
    if (target === null) {
      expect(AsyncStorage.getItem).not.toHaveBeenCalled();
      expect(AsyncStorage.setItem).not.toHaveBeenCalled();
      expect(asyncStorage.__store.get('linuxdo-level-snapshot:Alice')).toBe(stored);
    }
  });

  it('rejects a summary redirected to another account before publishing its activity or snapshot', async () => {
    const summary = Response.json({ user_summary: { days_visited: 19 } });
    Object.defineProperty(summary, 'url', { value: 'https://linux.do/u/bob/summary' });
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/my/summary.json')
        ? summary
        : Response.json({ current_user: { username: 'alice', trust_level: 1 } })
    );

    await expect(getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' })).rejects.toMatchObject({
      reason: 'account-recheck-required'
    });
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('does not attach activity to the expected account just because the session was expected', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith('/my/summary.json')
        ? Response.json({ user_summary: { trust_level: 3, days_visited: 119 } })
        : new Response('', { status: 503 })
    );
    await expect(getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' })).rejects.toThrow(
      '无法核对当前论坛账号'
    );
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://linux.do/my/summary.json',
      'https://linux.do/session/current.json'
    ]);
    expect(AsyncStorage.getItem).not.toHaveBeenCalled();
  });

  it('checks the active account before requesting a named fallback summary', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/my/summary.json')
        ? new Response('', { status: 503 })
        : Response.json({ current_user: { username: 'bob', trust_level: 1 } })
    );

    await expect(getLinuxDoLevelProfile({ fetcher, expectedUsername: 'alice' })).rejects.toMatchObject({
      reason: 'account-recheck-required'
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://linux.do/my/summary.json',
      'https://linux.do/session/current.json'
    ]);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('rejects work that became stale while loading the level snapshot', async () => {
    let current = true;
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(async () => {
      current = false;
      return null;
    });
    const fetcher = async () =>
      Response.json({ user_summary: { user: { username: 'alice', trust_level: 1 }, days_visited: 19 } });

    await expect(getLinuxDoLevelProfile({ fetcher, isCurrent: () => current })).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('requires an account recheck when a supplementary current-session read explicitly reports logout', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/session/current.json')
        ? new Response('temporarily unavailable', { status: 403, headers: { 'Discourse-Logged-Out': '1' } })
        : Response.json({ user_summary: { days_visited: 2 } })
    );
    await expect(getLinuxDoLevelProfile({ fetcher })).rejects.toMatchObject({ reason: 'account-recheck-required' });
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    asyncStorage.__store.clear();
    vi.clearAllMocks();
    connectSession.snapshots.clear();
    connectSession.fingerprint.mockReset().mockResolvedValue(null);
  });

  it('does not share a snapshot when neither the summary nor the session confirms an account name', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.includes('/session/current')
        ? Response.json({})
        : Response.json({ user_summary: { trust_level: 1, days_visited: 4 } })
    );
    await getLinuxDoLevelProfile({ fetcher });
    expect(AsyncStorage.getItem).not.toHaveBeenCalled();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('rejects an unrelated summary response before creating a zero-progress snapshot', async () => {
    const fetcher = vi.fn(async (url: string) =>
      Response.json(
        url.includes('/session/current') ? { current_user: { username: 'alice', trust_level: 1 } } : { success: true }
      )
    );
    await expect(getLinuxDoLevelProfile({ fetcher })).rejects.toThrow('等级数据');
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('surfaces verification when the current session is needed to resolve the summary', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.includes('/session/current')
        ? new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
        : Response.json({ user_summary: { days_visited: 1 } })
    );
    await expect(getLinuxDoLevelProfile({ fetcher })).rejects.toMatchObject({ verificationRequired: true });
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('cancels a level read before fallback or snapshot persistence when credentials change', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(async () => {
      controller.abort();
      return new Response(JSON.stringify({ username: 'old-user', trust_level: 1 }), {
        headers: { 'content-type': 'application/json' }
      });
    });

    await expect(
      getLinuxDoLevelProfile({
        fetcher,
        signal: controller.signal
      })
    ).rejects.toThrow('请求已取消');

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('calculates level 1 progress from summary statistics', () => {
    const profile = buildDiscourseLevelProfileFromSummary({
      username: 'alice',
      trust_level: 1,
      days_visited: 14,
      likes_given: 1,
      likes_received: 0,
      post_count: 3,
      topics_entered: 20,
      posts_read_count: 99,
      time_read: 3600
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 1,
      targetLevel: 2,
      source: 'summary',
      estimate: true,
      achievedCount: 4,
      totalCount: 7
    });
    expect(profile.requirements.map((item) => [item.key, item.current, item.required, item.met])).toEqual([
      ['days_visited', 14, 15, false],
      ['likes_given', 1, 1, true],
      ['likes_received', 0, 1, false],
      ['post_count', 3, 3, true],
      ['topics_entered', 20, 20, true],
      ['posts_read_count', 99, 100, false],
      ['time_read', 3600, 3600, true]
    ]);
    expect(profile.requirements.every((item) => item.direction === 'minimum')).toBe(true);
  });

  it('keeps official level 0 even when the level 0 requirements are complete', () => {
    const profile = buildDiscourseLevelProfileFromSummary({
      username: 'alice',
      trust_level: 0,
      topics_entered: 5,
      posts_read_count: 30,
      time_read: 600
    });

    expect(profile).toMatchObject({
      currentLevel: 0,
      targetLevel: 1,
      achievedCount: 3,
      totalCount: 3
    });
    expect(profile.requirements.map((item) => item.key)).toEqual(['topics_entered', 'posts_read_count', 'time_read']);
  });

  it('distinguishes missing forum counters from an observed zero', () => {
    const profile = buildDiscourseLevelProfileFromSummary({ username: 'alice', trust_level: 1, likes_given: 0 });
    expect(profile.activity.likesGiven).toBe(0);
    expect(profile.activity.daysVisited).toBeUndefined();
    expect(profile.requirements.find(({ key }) => key === 'days_visited')).toMatchObject({
      displayCurrent: '—',
      met: false
    });
  });

  it('infers level 1 only when the official payload omits the trust level', () => {
    const profile = buildDiscourseLevelProfileFromSummary({
      username: 'alice',
      topics_entered: 5,
      posts_read_count: 30,
      time_read: 600
    });

    expect(profile).toMatchObject({
      currentLevel: 1,
      targetLevel: 2,
      achievedCount: 0,
      totalCount: 7
    });
    expect(profile.requirements.map((item) => item.key)).toEqual([
      'days_visited',
      'likes_given',
      'likes_received',
      'post_count',
      'topics_entered',
      'posts_read_count',
      'time_read'
    ]);
  });

  it('keeps level 2 forum activity apart from rolling Connect requirements', () => {
    const profile = buildDiscourseLevelProfileFromSummary({
      username: 'alice',
      trust_level: 2,
      days_visited: 40,
      likes_given: 30,
      likes_received: 20,
      post_count: 11,
      topics_entered: 800,
      posts_read_count: 2000,
      time_read: 12000
    });

    expect(profile).toMatchObject({
      currentLevel: 2,
      targetLevel: 3,
      estimate: false,
      requirements: [],
      activity: { daysVisited: 40, topicsEntered: 800 }
    });
  });

  it('retains earlier Connect history when updating a local estimate', async () => {
    const key = 'linuxdo-level-snapshot:alice';
    asyncStorage.__store.set(
      key,
      JSON.stringify({ username: 'alice', values: { days_visited: 4, 'connect:访问': 8 } })
    );
    const fetcher = async () =>
      Response.json({ user_summary: { user: { username: 'alice', trust_level: 1 }, days_visited: 7 } });
    const profile = await getLinuxDoLevelProfile({ fetcher });
    expect(profile.requirements.find(({ key }) => key === 'days_visited')?.change).toBe(3);
    expect(JSON.parse(asyncStorage.__store.get(key)!).values).toMatchObject({ days_visited: 7, 'connect:访问': 8 });
  });

  it('reads current account summary and records the previous snapshot delta', async () => {
    asyncStorage.__store.set(
      'linuxdo-level-snapshot:alice',
      JSON.stringify({
        username: 'alice',
        values: {
          days_visited: 13,
          posts_read_count: 80,
          time_read: 3467
        }
      })
    );
    const fetcher = vi.fn(async (input: string) => {
      expect(input).toBe('https://linux.do/my/summary.json');
      return new Response(
        JSON.stringify({
          user_summary: {
            user: { username: 'alice', trust_level: 1 },
            days_visited: 15,
            likes_given: 1,
            likes_received: 1,
            post_count: 3,
            topics_entered: 20,
            posts_read_count: 100,
            time_read: 3600
          }
        }),
        {
          headers: { 'content-type': 'application/json' }
        }
      );
    });

    const profile = await getLinuxDoLevelProfile({
      userAgent: 'Mozilla/5.0',
      fetcher
    });

    expect(profile.username).toBe('alice');
    expect(profile.requirements.find((item) => item.key === 'days_visited')?.change).toBe(2);
    expect(profile.requirements.find((item) => item.key === 'posts_read_count')?.change).toBe(20);
    expect(profile.requirements.find((item) => item.key === 'time_read')?.displayChange).toBe('较上次 +2分');
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(
      'linuxdo-level-snapshot:alice',
      expect.stringContaining('"posts_read_count":100')
    );
  });

  it('keeps absolute observations isolated per username after replacing a corrupt snapshot', async () => {
    asyncStorage.__store.set('linuxdo-level-snapshot:alice', '{corrupt');
    let username = 'alice';
    let daysVisited = 6;
    const fetcher = vi.fn(async (input: string) => {
      expect(input).toBe('https://linux.do/my/summary.json');
      return Response.json({ user_summary: { user: { username, trust_level: 1 }, days_visited: daysVisited } });
    });

    const first = await getLinuxDoLevelProfile({ fetcher, userAgent: 'test' });
    const firstDays = first.requirements.find((item) => item.key === 'days_visited');
    expect(firstDays).toMatchObject({ current: 6 });
    expect(firstDays?.change).toBeUndefined();
    username = 'bob';
    daysVisited = 100;
    const other = await getLinuxDoLevelProfile({ fetcher, userAgent: 'test' });
    const otherDays = other.requirements.find((item) => item.key === 'days_visited');
    expect(otherDays).toMatchObject({ current: 100 });
    expect(otherDays?.change).toBeUndefined();
    username = 'alice';
    daysVisited = 8;
    const latest = await getLinuxDoLevelProfile({ fetcher, userAgent: 'test' });

    expect(latest.requirements.find((item) => item.key === 'days_visited')).toMatchObject({ current: 8, change: 2 });
    expect(JSON.parse(asyncStorage.__store.get('linuxdo-level-snapshot:alice')!).values.days_visited).toBe(8);
    expect(JSON.parse(asyncStorage.__store.get('linuxdo-level-snapshot:bob')!).values.days_visited).toBe(100);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('falls back to the current username summary when my summary is not JSON', async () => {
    const requests: string[] = [];
    const fetcher = vi.fn(async (input: string) => {
      requests.push(input);
      if (input === 'https://linux.do/my/summary.json') {
        return new Response('<html>not json</html>', {
          headers: { 'content-type': 'text/html' }
        });
      }
      if (input === 'https://linux.do/session/current.json') {
        return new Response(
          JSON.stringify({
            current_user: { username: 'alice' }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://linux.do/u/alice/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { username: 'alice', trust_level: 1 },
              days_visited: 15,
              likes_given: 1,
              likes_received: 1,
              post_count: 3,
              topics_entered: 20,
              posts_read_count: 100,
              time_read: 3600
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await getLinuxDoLevelProfile({
      fetcher
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 1,
      achievedCount: 7
    });
    expect(requests).toEqual([
      'https://linux.do/my/summary.json',
      'https://linux.do/session/current.json',
      'https://linux.do/u/alice/summary.json'
    ]);
  });

  it('reports Cloudflare verification instead of a malformed level payload', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('<html><div class="cf-turnstile"></div></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }
        })
    );

    const error = await getLinuxDoLevelProfile({
      fetcher
    }).catch((caught) => caught);

    expect(error).toMatchObject({
      message: 'linux.do 需要完成 Cloudflare 验证',
      source: 'linuxdo',
      reason: 'cloudflare'
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('retains explicit session level zero when a summary has no usable level', async () => {
    const fetcher = async (input: string) =>
      Response.json(
        input.endsWith('/session/current.json')
          ? { current_user: { username: 'alice', trust_level: 0 } }
          : {
              user_summary: {
                user: { username: 'alice', trust_level: null },
                topics_entered: 100,
                posts_read_count: 1000,
                time_read: 9000
              }
            }
      );
    expect((await getLinuxDoLevelProfile({ fetcher })).currentLevel).toBe(0);
  });

  it('uses the current session trust level when my summary omits it', async () => {
    const requests: string[] = [];
    const fetcher = vi.fn(async (input: string) => {
      requests.push(input);
      if (input === 'https://linux.do/my/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { username: 'alice' },
              days_visited: 1,
              likes_given: 0,
              likes_received: 0,
              post_count: 0,
              topics_entered: 1,
              posts_read_count: 1,
              time_read: 60
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://linux.do/session/current.json') {
        return new Response(
          JSON.stringify({
            current_user: { username: 'alice', trust_level: 1 }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await getLinuxDoLevelProfile({
      fetcher
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 1,
      targetLevel: 2
    });
    expect(profile.requirements.map((item) => item.key)).toEqual([
      'days_visited',
      'likes_given',
      'likes_received',
      'post_count',
      'topics_entered',
      'posts_read_count',
      'time_read'
    ]);
    expect(requests).toEqual(['https://linux.do/my/summary.json', 'https://linux.do/session/current.json']);
  });

  it('uses the current session username when my summary omits it', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://linux.do/my/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              trust_level: 1,
              days_visited: 3,
              likes_given: 0,
              likes_received: 0,
              post_count: 0,
              topics_entered: 6,
              posts_read_count: 40,
              time_read: 800
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://linux.do/session/current.json') {
        return new Response(
          JSON.stringify({
            current_user: { username: 'alice', trust_level: 1 }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await getLinuxDoLevelProfile({
      fetcher
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 1,
      targetLevel: 2
    });
  });

  it('keeps the current session trust level when the fallback summary does not include it', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://linux.do/my/summary.json') {
        return new Response('<html>not json</html>', {
          headers: { 'content-type': 'text/html' }
        });
      }
      if (input === 'https://linux.do/session/current.json') {
        return new Response(
          JSON.stringify({
            current_user: { username: 'alice', trust_level: 1 }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://linux.do/u/alice/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              username: 'alice',
              topics_entered: 5,
              posts_read_count: 30,
              time_read: 600
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await getLinuxDoLevelProfile({
      fetcher
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 1,
      targetLevel: 2
    });
    expect(profile.requirements.map((item) => item.key)).toEqual([
      'days_visited',
      'likes_given',
      'likes_received',
      'post_count',
      'topics_entered',
      'posts_read_count',
      'time_read'
    ]);
  });
});
