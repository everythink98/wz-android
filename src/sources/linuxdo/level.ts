import {
  withoutConnectProgress,
  type DiscourseLevelRequirement,
  type LinuxDoLevelProfile
} from '@/domain/forum/discourseLevel';
import { sha256Hex } from '@/domain/network/sha256';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { readConnectLevelSnapshot, saveConnectLevelSnapshot } from '@/platform/storage/connectLevelSnapshot';
import { acceptForumReadResponse } from '@/sources/forumSourceReadAttempt';
import {
  buildDiscourseLevelProfileFromSummary,
  discourseAccountCount,
  displayDiscourseLevelChange,
  trustLevelFromRecord,
  type DiscourseSummaryInput
} from '@/sources/discourse/level';
import { isRecord } from '@/domain/forum/html';
import {
  fetchWithTimeout,
  RequestCanceledError,
  REQUEST_CANCELED_MESSAGE,
  type Fetcher,
  type RequestOptions
} from '@/platform/network/request';
import { ConnectLevelError, LINUXDO_CONNECT_HOME, parseLinuxDoConnectProgress } from './connectLevel';
import { assertLinuxDoCurrentSession, LINUXDO_BASE_URL } from './protocol';

const SNAPSHOT_KEY_PREFIX = 'linuxdo-level-snapshot:';
const snapshotOperations = createKeyedSerialRunner<string>();

type LinuxDoLevelRequirement = DiscourseLevelRequirement;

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

function parseLevelBaseline(raw: string | null, username: string, fingerprint?: string): LevelBaseline {
  if (!raw) {
    return { kind: 'unseen' };
  }
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) &&
      usernameValue(parsed.username).toLowerCase() === username.toLowerCase() &&
      (fingerprint === undefined || parsed.fingerprint === fingerprint) &&
      isRecord(parsed.values)
      ? { kind: 'observed', values: parsed.values }
      : { kind: 'unseen' };
  } catch {
    return { kind: 'unseen' };
  }
}

function currentRequirementValues(profile: LinuxDoLevelProfile) {
  return Object.fromEntries(
    profile.requirements.flatMap(({ key, current }) => (current === undefined ? [] : [[key, current] as const]))
  );
}

async function readConnectLevelSessionFingerprint() {
  const cookies = await import('@/platform/network/managedCookies').catch(() => null);
  return (await cookies?.readConnectLevelSessionFingerprint()) ?? null;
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
      ...currentRequirementValues(profile)
    }
  };
  await AsyncStorage.setItem(`${SNAPSHOT_KEY_PREFIX}${profile.username}`, JSON.stringify(snapshot));
}

function connectSessionTokenFingerprint(token: string) {
  return sha256Hex('connect-level\0' + token);
}

function splitSetCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const raw =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''].filter(Boolean);
  return raw.flatMap((header) => header.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+\s*=)/));
}

function extractResponseConnectSessionFingerprint(response: Response): string | null {
  const tokens = new Set<string>();
  const now = Date.now();
  for (const rawEntry of splitSetCookieHeaders(response)) {
    const parts = rawEntry.split(';');
    const first = parts[0]?.trim() ?? '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    if (name !== 'auth.session-token') continue;
    const value = first.slice(eq + 1).trim();
    if (!value) return null;
    for (const rawAttr of parts.slice(1)) {
      const attr = rawAttr.trim();
      const attrEq = attr.indexOf('=');
      if (attrEq <= 0) continue;
      const attrName = attr.slice(0, attrEq).trim().toLowerCase();
      const attrValue = attr.slice(attrEq + 1).trim();
      if (attrName === 'max-age') {
        const seconds = Number(attrValue);
        if (!Number.isFinite(seconds) || seconds <= 0) return null;
      } else if (attrName === 'expires') {
        const parsed = Date.parse(attrValue);
        if (!Number.isNaN(parsed) && parsed <= now) return null;
      } else if (attrName === 'domain') {
        const domain = attrValue.replace(/^\.+/, '').toLowerCase();
        if (domain !== 'connect.linux.do' && domain !== 'linux.do') return null;
      } else if (attrName === 'path') {
        if (attrValue && attrValue !== '/') return null;
      }
    }
    tokens.add(value);
  }
  if (tokens.size !== 1) return null;
  const [token] = tokens;
  return connectSessionTokenFingerprint(token);
}

function compareConnectSession(
  profile: LinuxDoLevelProfile,
  fingerprintBefore: string | null,
  responseFingerprint: string | null,
  assertCurrent: () => void
): Promise<LinuxDoLevelProfile> {
  return snapshotOperations.run('connect-level-session', async () => {
    const current = await readConnectLevelSessionFingerprint();
    assertCurrent();
    if (!current) {
      if (fingerprintBefore) throw new RequestCanceledError();
      return profile;
    }
    if (current !== fingerprintBefore && responseFingerprint !== current) {
      throw new RequestCanceledError();
    }

    try {
      const raw = await readConnectLevelSnapshot();
      assertCurrent();
      // Match only the verified post-request fingerprint so a rotated session never inherits another session's delta.
      const baseline = parseLevelBaseline(raw, profile.username, current);
      const values = currentRequirementValues(profile);
      // Keep unlinked Connect observations out of the forum account's history.
      await saveConnectLevelSnapshot({ username: profile.username, fingerprint: current, values });
      assertCurrent();
      return withSnapshotChange(profile, baseline);
    } catch (error) {
      assertCurrent();
      if (error instanceof RequestCanceledError) throw error;
      return profile;
    }
  });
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
  const sessionTrustLevel =
    trustLevelFromRecord(currentUser) ?? trustLevelFromRecord(user) ?? trustLevelFromRecord(data);
  if (sessionTrustLevel !== null) {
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
  const sessionTrustLevel = trustLevelFromRecord(currentUser.user);
  const mergedUser: Record<string, unknown> = {
    ...currentUser.user,
    ...summaryUser,
    username: summary.username || summaryUser.username || currentUser.username
  };
  if (sessionTrustLevel !== null) {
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
        connectAccountVerified: sameAccount,
        requirements,
        achievedCount,
        totalCount: requirements.length,
        fetchedAt: new Date().toISOString()
      };
      return {
        profile: updated,
        sameAccount,
        responseFingerprint: sameAccount ? null : extractResponseConnectSessionFingerprint(response)
      };
    }
  );
}

export async function getLinuxDoLevelProfile({
  userAgent,
  fetcher = fetch,
  signal,
  timeoutMs,
  expectedUsername,
  isCurrent
}: RequestOptions & {
  userAgent?: string;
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
  if (profile.levelConfirmed && (profile.currentLevel === 2 || profile.currentLevel === 3)) {
    if (!username) {
      return withoutConnectProgress(profile, '无法核对当前论坛账号，请重试等级。');
    }
    try {
      const fingerprint = await readConnectLevelSessionFingerprint();
      assertCurrent();
      const connect = await fetchConnectProgress(profile, requestOptions, assertCurrent);
      assertCurrent();
      if (!connect.sameAccount) {
        return await compareConnectSession(connect.profile, fingerprint, connect.responseFingerprint, assertCurrent);
      }
      profile = connect.profile;
    } catch (error) {
      assertCurrent();
      if (error instanceof Error && error.message === REQUEST_CANCELED_MESSAGE) throw error;
      if (error instanceof LinuxDoCloudflareError)
        return {
          ...withoutConnectProgress(profile, 'Connect 需要完成访问验证，请重试等级。'),
          connectVerificationRequired: true
        };
      return withoutConnectProgress(
        profile,
        error instanceof ConnectLevelError ? error.message : '暂时无法读取 Connect 等级要求，请重试等级。'
      );
    }
  }
  if (!username || !profile.requirements.length) return profile;

  return snapshotOperations.run(username.toLowerCase(), async () => {
    assertCurrent();
    const raw = await AsyncStorage.getItem(`${SNAPSHOT_KEY_PREFIX}${username}`);
    assertCurrent();
    const snapshot = parseLevelBaseline(raw, username);
    const updated = withSnapshotChange(profile, snapshot);
    await saveSnapshot(profile, snapshot);
    assertCurrent();
    return updated;
  });
}
