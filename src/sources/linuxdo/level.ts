import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { acceptForumReadResponse } from '@/sources/forumSourceReadAttempt';
import {
  buildDiscourseLevelProfileFromSummary,
  discourseAccountCount,
  displayDiscourseLevelChange,
  trustLevelFromRecord,
  type DiscourseLevelProfile,
  type DiscourseLevelRequirement,
  type DiscourseSummaryInput
} from '@/sources/discourse/level';
import { isRecord } from '@/domain/forum/html';
import {
  fetchWithTimeout,
  RequestCanceledError,
  REQUEST_CANCELED_MESSAGE,
  type Fetcher
} from '@/platform/network/request';
import { ConnectLevelError, LINUXDO_CONNECT_HOME, parseLinuxDoConnectProgress } from './connectLevel';
import { assertLinuxDoCurrentSession, LINUXDO_BASE_URL } from './protocol';

const SNAPSHOT_KEY_PREFIX = 'linuxdo-level-snapshot:';
const snapshotOperations = createKeyedSerialRunner<string>();

type LinuxDoLevelRequirement = DiscourseLevelRequirement;
export type LinuxDoLevelProfile = DiscourseLevelProfile & { connectError?: string };
type LinuxDoSummaryInput = DiscourseSummaryInput;
type LinuxDoSnapshot = {
  username: string;
  values: Partial<Record<LinuxDoLevelRequirement['key'], number>>;
};
type LevelBaseline = { kind: 'unseen' } | { kind: 'observed'; values: Record<string, unknown> };
type LinuxDoCurrentUser = {
  username: string;
  user: Record<string, unknown>;
  response: Response;
};
type LinuxDoRequestOptions = {
  userAgent?: string;
  fetcher: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
};

async function loadSnapshot(username: string): Promise<LevelBaseline> {
  const raw = await AsyncStorage.getItem(`${SNAPSHOT_KEY_PREFIX}${username}`);
  if (!raw) {
    return { kind: 'unseen' };
  }
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) &&
      usernameValue(parsed.username).toLowerCase() === username.toLowerCase() &&
      isRecord(parsed.values)
      ? { kind: 'observed', values: parsed.values }
      : { kind: 'unseen' };
  } catch {
    return { kind: 'unseen' };
  }
}

async function saveSnapshot(profile: LinuxDoLevelProfile, baseline: LevelBaseline) {
  const isConnect = profile.source === 'connect';
  const previousOtherSource =
    baseline.kind === 'observed'
      ? Object.entries(baseline.values).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === 'number' && entry[0].startsWith('connect:') !== isConnect
        )
      : [];
  const snapshot: LinuxDoSnapshot = {
    username: profile.username,
    values: {
      ...Object.fromEntries(previousOtherSource),
      ...Object.fromEntries(
        profile.requirements.flatMap(({ key, current }) => (current === undefined ? [] : [[key, current]]))
      )
    }
  };
  await AsyncStorage.setItem(`${SNAPSHOT_KEY_PREFIX}${profile.username}`, JSON.stringify(snapshot));
}

function withSnapshotChange(profile: LinuxDoLevelProfile, baseline: LevelBaseline): LinuxDoLevelProfile {
  if (baseline.kind === 'unseen') {
    return profile;
  }
  return {
    ...profile,
    requirements: profile.requirements.map((item) => {
      const previous = baseline.values[item.key];
      if (typeof previous !== 'number' || !Number.isFinite(previous) || item.current === undefined) {
        return item;
      }
      const change = item.current - previous;
      return { ...item, change, displayChange: displayDiscourseLevelChange(change, item.unit) };
    })
  };
}

function normalizeSummaryPayload(data: unknown) {
  if (!isRecord(data)) {
    throw new Error('linux.do 等级数据格式不正确');
  }
  const summary = isRecord(data.user_summary) ? data.user_summary : data;
  const user = isRecord(summary.user) ? summary.user : isRecord(data.user) ? data.user : {};
  const result = {
    ...summary,
    user,
    username: summary.username || user.username
  };
  const counts = [
    'days_visited',
    'topics_entered',
    'posts_read_count',
    'time_read',
    'likes_given',
    'likes_received',
    'post_count',
    'topic_count'
  ];
  if (
    !(hasUsername(result) && hasTrustLevel(result)) &&
    !counts.some((key) => discourseAccountCount(summary[key]) !== undefined)
  ) {
    throw new Error('linux.do 等级数据格式不正确');
  }
  return result;
}

function forumLevelResponseUrl(response: Response) {
  if (!response.url) return null;
  const url = new URL(response.url);
  if (url.origin !== LINUXDO_BASE_URL || url.username || url.password) {
    throw new Error('linux.do 等级数据接口返回了其他页面');
  }
  return url;
}

async function fetchLinuxDoJson(path: string, options: LinuxDoRequestOptions) {
  const response = await fetchWithTimeout(
    `${LINUXDO_BASE_URL}${path}`,
    {
      headers: {
        Accept: 'application/json,text/plain,*/*',
        'X-Requested-With': 'XMLHttpRequest',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: `${LINUXDO_BASE_URL}/latest`,
        'User-Agent': await resolveWebViewUserAgent(options.userAgent, options.signal)
      }
    },
    {
      fetcher: options.fetcher,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    }
  );
  if (path === '/session/current.json') {
    const url = forumLevelResponseUrl(response);
    if (url && url.pathname !== path) throw new Error('linux.do 当前会话接口返回了其他页面');
  }
  const text = await response.text();
  if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText: text })) {
    throw new LinuxDoCloudflareError(response);
  }
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (path === '/session/current.json') assertLinuxDoCurrentSession(response, text);
      if (!response.ok) {
        throw new Error(`linux.do 等级数据读取失败：HTTP ${response.status}`);
      }
      throw new Error('linux.do 等级数据格式不正确');
    }
  }
  if (path === '/session/current.json') assertLinuxDoCurrentSession(response, text, data);
  if (!response.ok) {
    throw new Error(`linux.do 等级数据读取失败：HTTP ${response.status}`);
  }
  return { data, response };
}

function usernameValue(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function assertSameAccount(...evidence: unknown[]) {
  const usernames = new Set(evidence.map((value) => usernameValue(value).toLowerCase()).filter(Boolean));
  if (usernames.size > 1) {
    throw Object.assign(new Error('需要重新核对当前 L 站账号'), {
      source: 'linuxdo',
      kind: 'login-required',
      reason: 'account-recheck-required',
      loginRequired: true
    });
  }
}

function summaryResponseUsername(response: Response) {
  const url = forumLevelResponseUrl(response);
  if (!url) return '';
  const name = /^\/u\/([^/]+)\/summary(?:\.json)?$/.exec(url.pathname)?.[1];
  if (!name && !/^\/my\/summary(?:\.json)?$/.test(url.pathname)) {
    throw new Error('linux.do 等级数据接口返回了其他页面');
  }
  return name ? decodeURIComponent(name) : '';
}

function usernameFromCurrentUser(data: unknown) {
  if (!isRecord(data)) {
    return null;
  }
  const currentUser = isRecord(data.current_user) ? data.current_user : {};
  const user = isRecord(data.user) ? data.user : {};
  assertSameAccount(currentUser.username, user.username, data.username);
  const username = usernameValue(currentUser.username) || usernameValue(user.username) || usernameValue(data.username);
  if (!username) {
    return null;
  }
  const sessionUser: Record<string, unknown> = { ...user, ...currentUser, username };
  const sessionTrustLevel = Math.max(
    trustLevelFromRecord(data) ?? -1,
    trustLevelFromRecord(user) ?? -1,
    trustLevelFromRecord(currentUser) ?? -1
  );
  if (sessionTrustLevel >= 0) {
    sessionUser.trust_level = sessionTrustLevel;
  }
  return {
    username,
    user: sessionUser
  };
}

async function fetchCurrentUser(options: LinuxDoRequestOptions) {
  const { data, response } = await fetchLinuxDoJson('/session/current.json', options);
  const currentUser = usernameFromCurrentUser(data);
  if (!currentUser) {
    throw new Error('无法读取当前 linux.do 用户名，请重新检测 linux.do 登录状态。');
  }
  return { ...currentUser, response };
}

function mergeCurrentUser(summary: LinuxDoSummaryInput, currentUser: LinuxDoCurrentUser) {
  const summaryUser = isRecord(summary.user) ? summary.user : {};
  const summaryTrustLevel = Math.max(trustLevelFromRecord(summary) ?? -1, trustLevelFromRecord(summaryUser) ?? -1);
  const sessionTrustLevel = trustLevelFromRecord(currentUser.user) ?? -1;
  const mergedUser: Record<string, unknown> = {
    ...currentUser.user,
    ...summaryUser,
    username: summary.username || summaryUser.username || currentUser.username
  };
  if (sessionTrustLevel > summaryTrustLevel) {
    mergedUser.trust_level = sessionTrustLevel;
  }
  return {
    ...summary,
    username: summary.username || currentUser.username,
    user: mergedUser
  };
}

function hasTrustLevel(summary: LinuxDoSummaryInput) {
  const summaryUser = isRecord(summary.user) ? summary.user : {};
  return trustLevelFromRecord(summary) !== null || trustLevelFromRecord(summaryUser) !== null;
}

function hasUsername(summary: LinuxDoSummaryInput) {
  return Boolean(usernameValue(summary.username));
}

async function fetchConnectProgress(
  profile: LinuxDoLevelProfile,
  options: LinuxDoRequestOptions,
  assertCurrent: () => void
) {
  return fetchWithTimeout(
    LINUXDO_CONNECT_HOME,
    {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/html',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache',
        'User-Agent': await resolveWebViewUserAgent(options.userAgent, options.signal)
      }
    },
    options,
    async (response) => {
      assertCurrent();
      const html = await response.text();
      assertCurrent();
      if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText: html })) {
        throw new LinuxDoCloudflareError(response);
      }
      if (response.status === 401) {
        throw new ConnectLevelError('Connect 当前登录会话不可用，请重试等级。');
      }
      if (response.status !== 200) {
        throw new ConnectLevelError(`Connect 等级读取失败（HTTP ${response.status}），请重试等级。`);
      }
      if (
        response.url !== LINUXDO_CONNECT_HOME ||
        response.redirected ||
        !/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type')?.trim() ?? '')
      ) {
        throw new ConnectLevelError('Connect 未返回官方首页，请重试等级。');
      }
      const { requirements, achievedCount, sameAccount } = parseLinuxDoConnectProgress(html, profile);
      acceptForumReadResponse(response);
      const updated: LinuxDoLevelProfile = {
        ...profile,
        source: 'connect',
        estimate: false,
        requirements,
        achievedCount,
        totalCount: requirements.length,
        fetchedAt: new Date().toISOString()
      };
      return { profile: updated, sameAccount };
    }
  );
}

export function withoutConnectProgress(profile: LinuxDoLevelProfile, connectError: string): LinuxDoLevelProfile {
  return {
    ...profile,
    source: 'summary',
    estimate: false,
    requirements: [],
    achievedCount: 0,
    totalCount: 0,
    connectError
  };
}

export async function getLinuxDoLevelProfile({
  userAgent,
  fetcher = fetch,
  signal,
  timeoutMs,
  expectedUsername,
  isCurrent
}: {
  userAgent?: string;
  fetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  expectedUsername?: string;
  isCurrent?: () => boolean;
}): Promise<LinuxDoLevelProfile> {
  const assertCurrent = () => {
    if (signal?.aborted || isCurrent?.() === false) throw new RequestCanceledError();
  };
  const rethrowAccountFailure = (error: unknown) => {
    assertCurrent();
    if (
      (error instanceof Error && error.message === REQUEST_CANCELED_MESSAGE) ||
      (isRecord(error) && (error.reason === 'cloudflare' || error.reason === 'account-recheck-required'))
    ) {
      throw error;
    }
  };
  const requestOptions: LinuxDoRequestOptions = { userAgent, fetcher, signal, timeoutMs };
  assertCurrent();
  let summaryRead: Awaited<ReturnType<typeof fetchLinuxDoJson>>;
  let currentUser: LinuxDoCurrentUser | undefined;
  try {
    summaryRead = await fetchLinuxDoJson('/my/summary.json', requestOptions);
  } catch (error) {
    rethrowAccountFailure(error);
    currentUser = await fetchCurrentUser(requestOptions);
    assertCurrent();
    assertSameAccount(expectedUsername, currentUser.username);
    summaryRead = await fetchLinuxDoJson(
      '/u/' + encodeURIComponent(currentUser.username) + '/summary.json',
      requestOptions
    );
  }
  assertCurrent();
  const summary = normalizeSummaryPayload(summaryRead.data);
  const summaryUser = isRecord(summary.user) ? summary.user : {};
  const responseUsername = summaryResponseUsername(summaryRead.response);
  const summaryUsernames = [expectedUsername, summary.username, summaryUser.username, responseUsername];
  assertSameAccount(...summaryUsernames, currentUser?.username);

  if (!currentUser && (!hasTrustLevel(summary) || !hasUsername(summary))) {
    try {
      currentUser = await fetchCurrentUser(requestOptions);
    } catch (error) {
      rethrowAccountFailure(error);
    }
  }
  assertCurrent();
  assertSameAccount(...summaryUsernames, currentUser?.username);
  const username = usernameValue(summary.username) || currentUser?.username || responseUsername;
  if (expectedUsername && !username) {
    throw new Error('无法核对当前论坛账号，请重试等级。');
  }
  let profile: LinuxDoLevelProfile = buildDiscourseLevelProfileFromSummary({
    ...(currentUser ? mergeCurrentUser(summary, currentUser) : summary),
    username
  });
  acceptForumReadResponse(summaryRead.response);
  if (currentUser) acceptForumReadResponse(currentUser.response);
  if (profile.currentLevel === 2 || profile.currentLevel === 3) {
    if (!username) {
      return withoutConnectProgress(profile, '无法核对当前论坛账号，请重试等级。');
    }
    try {
      const connect = await fetchConnectProgress(profile, requestOptions, assertCurrent);
      assertCurrent();
      if (!connect.sameAccount) return connect.profile;
      profile = connect.profile;
    } catch (error) {
      assertCurrent();
      if (error instanceof Error && error.message === REQUEST_CANCELED_MESSAGE) throw error;
      return withoutConnectProgress(
        profile,
        error instanceof ConnectLevelError
          ? error.message
          : error instanceof LinuxDoCloudflareError
            ? 'Connect 需要完成访问验证，请重试等级。'
            : '暂时无法读取 Connect 等级要求，请重试等级。'
      );
    }
  }
  if (!username || !profile.requirements.length) return profile;

  return snapshotOperations.run(username.toLowerCase(), async () => {
    assertCurrent();
    const snapshot = await loadSnapshot(username);
    assertCurrent();
    const updated = withSnapshotChange(profile, snapshot);
    await saveSnapshot(profile, snapshot);
    assertCurrent();
    return updated;
  });
}
