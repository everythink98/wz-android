import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createLinuxDoWebViewFallbackFetcher } from './browserFallback';
import { buildDiscourseLevelProfileFromSummary } from '@/sources/discourse/level';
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

const asyncStorage = AsyncStorage as typeof AsyncStorage & { __store: Map<string, string> };

function connectResponse(markup: string, user = 'alice', url = 'https://connect.linux.do/', siteOwner = '') {
  const owner = user ? `<link itemprop="sameAs" href="https://linux.do/u/${user}">` : '';
  const card = markup.replace(
    '<div class="card">',
    `<div class="card" itemscope itemtype="https://schema.org/Person">${owner}`
  );
  const header = siteOwner ? `<link rel="me" href="https://linux.do/u/${siteOwner}">` : '';
  const response = new Response(`<html><head>${header}</head><body>${card}</body></html>`, {
    headers: { 'content-type': 'text/html' }
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

describe('linux.do level profile', () => {
  it.each([
    ['', 'https://connect.linux.do/'],
    ['other', 'https://connect.linux.do/'],
    ['alice', 'https://connect.linux.do/login'],
    ['alice', '']
  ])('uses the forum estimate if the Connect account or final page is unconfirmed', async (owner, url) => {
    const card =
      '<div class="card"><div class="tl3-ring"><div class="tl3-ring-circle" style="--val: 9; --max: 50"></div><div class="tl3-ring-label">访问</div></div></div>';
    const fetcher = async (input: string) =>
      input.includes('/my/summary.json')
        ? Response.json({ user_summary: { user: { username: 'alice', trust_level: 2 }, days_visited: 4 } })
        : connectResponse(card, owner, url, 'alice');
    const profile = await getLinuxDoLevelProfile({ fetcher });
    expect(profile).toMatchObject({ username: 'alice', source: 'summary', estimate: true });
    expect(JSON.parse(asyncStorage.__store.get('linuxdo-level-snapshot:alice')!).values).not.toHaveProperty(
      'connect:访问'
    );
  });

  it('ignores an unrelated nested profile when reading Connect progress for the card owner', async () => {
    const nested =
      '<div itemscope itemtype="https://schema.org/Person"><link itemprop="sameAs" href="https://linux.do/u/other"><div class="tl3-ring"><div class="tl3-ring-circle" style="--val: 9; --max: 50"></div><div class="tl3-ring-label">嵌套资料的指标</div></div></div>';
    const fetcher = async (url: string) =>
      url.includes('/my/summary.json')
        ? Response.json({ user_summary: { user: { username: 'alice', trust_level: 2 }, days_visited: 4 } })
        : connectResponse(`<div class="card">${nested}</div>`, 'alice', 'https://connect.linux.do/', 'alice');
    const profile = await getLinuxDoLevelProfile({ fetcher });
    expect(profile.source).toBe('summary');
    expect(profile.requirements.some((row) => row.label === '嵌套资料的指标')).toBe(false);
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
  });

  it('requires a confirmed forum username even if the Connect profile matches the display placeholder', async () => {
    const card =
      '<div class="card"><div class="tl3-ring"><div class="tl3-ring-circle" style="--val: 9; --max: 50"></div><div class="tl3-ring-label">访问</div></div></div>';
    const fetcher = async (url: string) =>
      url.includes('connect.linux.do')
        ? connectResponse(card, 'unknown')
        : Response.json(url.includes('/session/current') ? {} : { user_summary: { trust_level: 2, days_visited: 1 } });
    const profile = await getLinuxDoLevelProfile({ fetcher });
    expect(profile.source).toBe('summary');
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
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

  it('keeps level 2 progress as an estimate and uses the broader reference targets', () => {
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
      estimate: true,
      note: expect.stringContaining('参考')
    });
    expect(profile.requirements.some((item) => item.key === 'days_visited' && item.required === 50)).toBe(true);
    expect(profile.requirements.some((item) => item.key === 'topics_entered' && item.required === 500)).toBe(true);
  });

  it('uses official connect requirements for level 2 and above when available', async () => {
    asyncStorage.__store.set(
      'linuxdo-level-snapshot:alice',
      JSON.stringify({
        username: 'alice',
        values: {
          'connect:被举报帖子': 1,
          'connect:举报用户': 6
        }
      })
    );
    const requests: string[] = [];
    const directFetcher = vi.fn(async (input: string) => {
      requests.push(input);
      if (input === 'https://linux.do/my/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { username: 'alice', trust_level: 2 },
              days_visited: 40,
              likes_given: 10,
              likes_received: 8,
              post_count: 5,
              topics_entered: 300,
              posts_read_count: 1000,
              time_read: 12000
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://connect.linux.do/') {
        return connectResponse(
          `
          <div class="card">
            <h2 class="card-title">信任等级 3</h2>
            <span class="badge badge-warning">未达成</span>
            <div class="card-subtitle">最近 100 天</div>
            <div class="tl3-ring">
              <div class="tl3-ring-circle met" style="--val: 50; --max: 50"></div>
              <div class="tl3-ring-label">访问天数</div>
            </div>
            <div class="tl3-ring">
              <div class="tl3-ring-circle" style="--val: 500; --max: 500"></div>
              <div class="tl3-ring-label">浏览话题</div>
            </div>
            <div class="tl3-bar-item">
              <div class="tl3-bar-label">已读帖子</div>
              <div class="tl3-bar-nums">20,000 / 20,000</div>
              <div class="tl3-bar-fill" style="--val: 20000; --max: 20000"></div>
            </div>
            <div class="tl3-quota-card met">
              <div class="tl3-quota-label">被举报帖子</div>
              <div class="tl3-quota-nums">2 / 7</div>
            </div>
            <div class="tl3-quota-card unmet">
              <div class="tl3-quota-label">举报用户</div>
              <div class="tl3-quota-nums">5 / 5</div>
            </div>
            <div class="tl3-quota-card unmet">
              <div class="tl3-quota-label">缺失上限</div>
              <div class="tl3-quota-nums">2</div>
            </div>
            <div class="tl3-quota-card">
              <div class="tl3-quota-label">未知配额状态</div>
              <div class="tl3-quota-nums">0 / 5</div>
            </div>
            <div class="tl3-veto-item met">
              <div class="tl3-veto-front">
                <div class="tl3-veto-label">被封禁</div>
                <div class="tl3-veto-value">0</div>
              </div>
            </div>
            <div class="tl3-veto-item">
              <div class="tl3-veto-front">
                <div class="tl3-veto-label">未知否决状态</div>
                <div class="tl3-veto-value">0</div>
              </div>
            </div>
            <div class="tl3-veto-item unmet">
              <div class="tl3-veto-back">
                <div class="tl3-veto-label">被禁言</div>
                <div class="tl3-veto-value">1</div>
              </div>
            </div>
            <div class="status-unmet">还未达到 TL3</div>
          </div>
        `
        );
      }
      throw new Error(`unexpected ${input}`);
    });
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: directFetcher,
      webViewFetcher: webViewFetcher as never
    });

    const profile = await getLinuxDoLevelProfile({
      fetcher
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 2,
      targetLevel: 3,
      source: 'connect',
      estimate: false,
      note: expect.stringContaining('官方')
    });
    expect(
      profile.requirements.map((item) => [
        item.label,
        item.current,
        item.required,
        item.met,
        item.direction,
        item.ratio
      ])
    ).toEqual([
      ['访问天数', 50, 50, true, 'minimum', 1],
      ['浏览话题', 500, 500, false, 'minimum', 1],
      ['已读帖子', 20000, 20000, false, 'minimum', 1],
      ['被举报帖子', 2, 7, true, 'maximum', 2 / 7],
      ['举报用户', 5, 5, false, 'maximum', 1],
      ['未知配额状态', 0, 5, false, 'maximum', 0],
      ['被封禁', 0, 0, true, 'maximum', 0],
      ['未知否决状态', 0, 0, false, 'maximum', 0],
      ['被禁言', 1, 0, false, 'maximum', 1]
    ]);
    expect(profile.requirements.find((item) => item.label === '被举报帖子')).toMatchObject({
      direction: 'maximum',
      change: 1
    });
    expect(profile.requirements.find((item) => item.label === '举报用户')).toMatchObject({
      direction: 'maximum',
      change: -1
    });
    expect(requests).toEqual(['https://linux.do/my/summary.json', 'https://connect.linux.do/']);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('recovers an expired Connect session once through the existing hidden WebView', async () => {
    const directFetcher = vi.fn(async (input: string) => {
      if (input === 'https://linux.do/my/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { username: 'alice', trust_level: 2 },
              days_visited: 40,
              topics_entered: 300,
              posts_read_count: 1000,
              time_read: 12000
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://connect.linux.do/') {
        return new Response('<html>login required</html>', {
          headers: { 'content-type': 'text/html' }
        });
      }
      throw new Error(`unexpected ${input}`);
    });
    const webViewFetcher = vi.fn(async (input: string) => {
      expect(input).toBe('https://connect.linux.do/');
      return connectResponse(
        `
          <div class="card">
            <div class="tl3-ring">
              <div class="tl3-ring-circle met" style="--val: 50; --max: 50"></div>
              <div class="tl3-ring-label">访问天数</div>
            </div>
          </div>
        `
      );
    });
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: directFetcher,
      webViewFetcher
    });

    const profile = await getLinuxDoLevelProfile({ fetcher });

    expect(profile).toMatchObject({
      source: 'connect',
      estimate: false
    });
    expect(directFetcher).toHaveBeenCalledTimes(2);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it('falls back to the summary estimate when official connect progress is unavailable', async () => {
    asyncStorage.__store.set(
      'linuxdo-level-snapshot:alice',
      JSON.stringify({ username: 'alice', values: { 'connect:被举报帖子': 4 } })
    );
    const requests: string[] = [];
    const directFetcher = vi.fn(async (input: string) => {
      requests.push(input);
      if (input === 'https://linux.do/my/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { username: 'alice', trust_level: 2 },
              days_visited: 40,
              likes_given: 30,
              likes_received: 20,
              post_count: 11,
              topics_entered: 800,
              posts_read_count: 2000,
              time_read: 12000
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (input === 'https://connect.linux.do/') {
        return new Response('<html>login required</html>', {
          status: 403,
          headers: { 'content-type': 'text/html' }
        });
      }
      throw new Error(`unexpected ${input}`);
    });
    const webViewFetcher = vi.fn(async () => {
      throw new Error('hidden renderer unavailable');
    });
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: directFetcher,
      webViewFetcher
    });

    const profile = await getLinuxDoLevelProfile({
      fetcher
    });

    expect(profile).toMatchObject({
      username: 'alice',
      currentLevel: 2,
      targetLevel: 3,
      source: 'summary',
      estimate: true,
      note: expect.stringContaining('参考')
    });
    expect(profile.requirements.some((item) => item.key === 'days_visited' && item.required === 50)).toBe(true);
    expect(JSON.parse(asyncStorage.__store.get('linuxdo-level-snapshot:alice')!).values['connect:被举报帖子']).toBe(4);
    expect(requests).toEqual(['https://linux.do/my/summary.json', 'https://connect.linux.do/']);
    expect(webViewFetcher).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('does not recover Connect through the WebView for level %i', async (trustLevel) => {
    const directFetcher = vi.fn(async (input: string) => {
      expect(input).toBe('https://linux.do/my/summary.json');
      return new Response(
        JSON.stringify({
          user_summary: {
            user: { username: 'alice', trust_level: trustLevel },
            topics_entered: 5,
            posts_read_count: 30,
            time_read: 600
          }
        }),
        {
          headers: { 'content-type': 'application/json' }
        }
      );
    });
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: directFetcher,
      webViewFetcher: webViewFetcher as never
    });

    await getLinuxDoLevelProfile({ fetcher });

    expect(directFetcher).toHaveBeenCalledTimes(1);
    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('does not recover Connect through the WebView after cancellation', async () => {
    const controller = new AbortController();
    const directFetcher = vi.fn(async (input: string) => {
      if (input === 'https://linux.do/my/summary.json') {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { username: 'alice', trust_level: 2 },
              days_visited: 40,
              topics_entered: 300,
              posts_read_count: 1000,
              time_read: 12000
            }
          }),
          {
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      controller.abort();
      return new Response('<html>login required</html>', {
        headers: { 'content-type': 'text/html' }
      });
    });
    const webViewFetcher = vi.fn();
    const fetcher = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: directFetcher,
      webViewFetcher: webViewFetcher as never
    });

    await expect(getLinuxDoLevelProfile({ fetcher, signal: controller.signal })).rejects.toThrow('请求已取消');

    expect(webViewFetcher).not.toHaveBeenCalled();
  });

  it('does not retry a timed-out direct Connect request before WebView recovery', async () => {
    vi.useFakeTimers();
    try {
      const directFetcher = vi.fn((input: string, init?: RequestInit) => {
        if (input === 'https://linux.do/my/summary.json') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                user_summary: {
                  user: { username: 'alice', trust_level: 2 },
                  days_visited: 40,
                  topics_entered: 300,
                  posts_read_count: 1000,
                  time_read: 12000
                }
              }),
              {
                headers: { 'content-type': 'application/json' }
              }
            )
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true
          });
        });
      });
      const webViewFetcher = vi.fn(async () =>
        connectResponse(
          `
            <div class="card">
              <div class="tl3-ring">
                <div class="tl3-ring-circle met" style="--val: 50; --max: 50"></div>
                <div class="tl3-ring-label">访问天数</div>
              </div>
            </div>
          `
        )
      );
      const recoverReadChannel = vi.fn(async () => ({ generation: 1 }));
      const fetcher = createLinuxDoWebViewFallbackFetcher({
        defaultFetcher: directFetcher,
        recoverReadChannel,
        webViewFetcher
      });
      const profilePromise = getLinuxDoLevelProfile({ fetcher });

      await vi.advanceTimersByTimeAsync(8_000);

      await expect(profilePromise).resolves.toMatchObject({ source: 'connect', estimate: false });
      expect(directFetcher).toHaveBeenCalledTimes(2);
      expect(recoverReadChannel).not.toHaveBeenCalled();
      expect(webViewFetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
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
