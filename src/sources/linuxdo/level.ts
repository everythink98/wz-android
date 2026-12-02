import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { parse } from 'node-html-parser';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { acceptForumReadResponse, proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import {
  buildDiscourseLevelProfileFromSummary,
  discourseAccountCount,
  displayDiscourseLevelChange,
  numberValue,
  trustLevelFromRecord,
  type DiscourseLevelProfile,
  type DiscourseLevelRequirement,
  type DiscourseSummaryInput
} from '@/sources/discourse/level';
import { forumNodeText, isRecord } from '@/domain/forum/html';
import { parseForumUserLink } from '@/domain/forum/links';
import { withLinuxDoConnectSessionRecoveryIntent } from './browserFallback';
import { fetchWithTimeout, REQUEST_CANCELED_MESSAGE, type Fetcher } from '@/platform/network/request';
import { assertLinuxDoCurrentSession, LINUXDO_BASE_URL } from './protocol';

const CONNECT_URL = 'https://connect.linux.do/';
const SNAPSHOT_KEY_PREFIX = 'linuxdo-level-snapshot:';

type LinuxDoLevelRequirement = DiscourseLevelRequirement;
export type LinuxDoLevelProfile = DiscourseLevelProfile;
type LinuxDoSummaryInput = DiscourseSummaryInput;
type LinuxDoSnapshot = {
  username: string;
  values: Partial<Record<LinuxDoLevelRequirement['key'], number>>;
};
type LevelBaseline = { kind: 'unseen' } | { kind: 'observed'; values: Record<string, unknown> };
type LinuxDoCurrentUser = {
  username: string;
  user: Record<string, unknown>;
};
type LinuxDoRequestOptions = {
  userAgent?: string;
  fetcher: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
};

function noteForOfficialConnect(level: number) {
  if (level >= 4) {
    return '官方 Connect 页面读取到的当前状态；4 级通常仍由人工授予。';
  }
  return '官方 Connect 页面读取到的信任等级要求。';
}

function snapshotValues(profile: LinuxDoLevelProfile) {
  return Object.fromEntries(profile.requirements.map((item) => [item.key, item.current])) as LinuxDoSnapshot['values'];
}

function parseCssNumber(style: string, name: string) {
  const match = new RegExp(`${name}:\\s*([0-9.]+)`).exec(style);
  return match ? numberValue(match[1]) : 0;
}

function parseFirstNumber(value: string) {
  const match = value.replace(/[,，\s]/g, '').match(/-?\d+/);
  return match ? numberValue(match[0]) : 0;
}

function connectRequirementMet(classNames: string) {
  const classes = classNames.split(/\s+/);
  return classes.includes('met') && !classes.includes('unmet');
}

function parseCurrentAndRequired(text: string, fallbackCurrent: number, fallbackRequired: number) {
  const cleaned = text.replace(/[,，]/g, '');
  const numbers = cleaned.match(/-?\d+(?:\.\d+)?/g)?.map((item) => numberValue(item)) || [];
  if (numbers.length >= 2) {
    return {
      current: numbers[0],
      required: numbers[1]
    };
  }
  return {
    current: numbers[0] ?? fallbackCurrent,
    required: fallbackRequired
  };
}

function toConnectRequirement(
  label: string,
  current: number,
  required: number,
  met: boolean,
  direction: LinuxDoLevelRequirement['direction']
): LinuxDoLevelRequirement {
  return {
    key: `connect:${label}`,
    label,
    current,
    required,
    met,
    direction,
    ratio:
      required > 0 ? Math.min(current / required, 1) : direction === 'maximum' ? (current > 0 ? 1 : 0) : met ? 1 : 0,
    displayCurrent: String(current),
    displayRequired: required > 0 ? String(required) : met ? '已通过' : '需为 0'
  };
}

function parseLinuxDoConnectProgress(html: string, summaryProfile: LinuxDoLevelProfile): LinuxDoLevelProfile {
  const document = parse(String(html || ''), {
    blockTextElements: {
      script: true,
      noscript: true,
      style: true,
      pre: true
    }
  });
  const card = document.querySelector('div.card[itemscope][itemtype~="https://schema.org/Person"]');
  if (!card) {
    throw new Error('无法核对 Connect 等级卡片所属的论坛账号');
  }
  const fields = (selector: string, within = card) =>
    within.querySelectorAll(selector).filter((field) => field.closest('[itemscope]') === card);
  const owners = fields('a[itemprop~="sameAs"][href], link[itemprop~="sameAs"][href]')
    .map((link) => {
      try {
        const url = new URL(link.getAttribute('href') || '', CONNECT_URL);
        return url.origin === LINUXDO_BASE_URL && !url.username && !url.password
          ? parseForumUserLink(url.href)?.username?.toLowerCase()
          : undefined;
      } catch {
        return undefined;
      }
    })
    .filter((name): name is string => Boolean(name));
  if (!owners.length || owners.some((name) => name !== summaryProfile.username.toLowerCase())) {
    throw new Error('无法核对 Connect 等级卡片所属的论坛账号');
  }
  const requirements: LinuxDoLevelRequirement[] = [];
  for (const item of fields('.tl3-ring')) {
    const label = forumNodeText(fields('.tl3-ring-label', item)[0]).trim();
    const circle = fields('.tl3-ring-circle', item)[0];
    if (!label || !circle) {
      continue;
    }
    const style = circle.getAttribute('style') || '';
    const current = parseCssNumber(style, '--val');
    const required = parseCssNumber(style, '--max');
    const met = connectRequirementMet(circle.classNames);
    requirements.push(toConnectRequirement(label, current, required, met, 'minimum'));
  }
  for (const item of fields('.tl3-bar-item')) {
    const label = forumNodeText(fields('.tl3-bar-label', item)[0]).trim();
    const fill = fields('.tl3-bar-fill', item)[0];
    if (!label || !fill) {
      continue;
    }
    const style = fill.getAttribute('style') || '';
    const fallbackCurrent = parseCssNumber(style, '--val');
    const fallbackRequired = parseCssNumber(style, '--max');
    const parsed = parseCurrentAndRequired(
      forumNodeText(fields('.tl3-bar-nums', item)[0]).trim(),
      fallbackCurrent,
      fallbackRequired
    );
    const met = connectRequirementMet(fill.classNames);
    requirements.push(toConnectRequirement(label, parsed.current, parsed.required, met, 'minimum'));
  }
  for (const item of fields('.tl3-quota-card')) {
    const label = forumNodeText(fields('.tl3-quota-label', item)[0]).trim();
    if (!label) {
      continue;
    }
    const value = forumNodeText(fields('.tl3-quota-nums', item)[0]).trim();
    const parsed = parseCurrentAndRequired(value, 0, 0);
    if (parsed.required <= 0) {
      continue;
    }
    const met = connectRequirementMet(item.classNames);
    requirements.push(toConnectRequirement(label, parsed.current, parsed.required, met, 'maximum'));
  }
  for (const item of fields('.tl3-veto-item')) {
    const met = connectRequirementMet(item.classNames);
    const face = fields(met ? '.tl3-veto-front' : '.tl3-veto-back', item)[0] || item;
    const label = forumNodeText(fields('.tl3-veto-label', face)[0]).trim();
    if (!label) {
      continue;
    }
    const current = parseFirstNumber(forumNodeText(fields('.tl3-veto-value', face)[0]).trim());
    requirements.push(toConnectRequirement(label, current, 0, met, 'maximum'));
  }
  if (!requirements.length) {
    throw new Error('Connect 未返回等级进度');
  }
  const achievedCount = requirements.filter((item) => item.met).length;
  return {
    ...summaryProfile,
    source: 'connect',
    estimate: false,
    note: noteForOfficialConnect(summaryProfile.currentLevel),
    requirements,
    achievedCount,
    totalCount: requirements.length,
    fetchedAt: new Date().toISOString()
  };
}

async function loadSnapshot(username: string): Promise<LevelBaseline> {
  const raw = await AsyncStorage.getItem(`${SNAPSHOT_KEY_PREFIX}${username}`);
  if (!raw) {
    return { kind: 'unseen' };
  }
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) && isRecord(parsed.values)
      ? { kind: 'observed', values: parsed.values }
      : { kind: 'unseen' };
  } catch {
    return { kind: 'unseen' };
  }
}

async function saveSnapshot(profile: LinuxDoLevelProfile, baseline: LevelBaseline) {
  const previousOtherSource =
    baseline.kind === 'observed'
      ? Object.entries(baseline.values).filter(
          ([key, value]) => typeof value === 'number' && key.startsWith('connect:') !== (profile.source === 'connect')
        )
      : [];
  const snapshot: LinuxDoSnapshot = {
    username: profile.username,
    values: { ...Object.fromEntries(previousOtherSource), ...snapshotValues(profile) }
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
      if (typeof previous !== 'number') {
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

async function fetchLinuxDoConnectHtml(options: LinuxDoRequestOptions, recoverSession = false) {
  const requestInit: RequestInit = {
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: LINUXDO_BASE_URL,
      'User-Agent': await resolveWebViewUserAgent(options.userAgent, options.signal)
    }
  };
  const response = await fetchWithTimeout(
    CONNECT_URL,
    recoverSession ? withLinuxDoConnectSessionRecoveryIntent(requestInit) : requestInit,
    {
      fetcher: options.fetcher,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    }
  );
  const text = await response.text();
  if (!response.ok || response.url !== CONNECT_URL) {
    throw new Error(`Connect 进度读取失败：HTTP ${response.status}`);
  }
  return { text, response };
}

function usernameFromCurrentUser(data: unknown) {
  if (!isRecord(data)) {
    return null;
  }
  const currentUser = isRecord(data.current_user) ? data.current_user : {};
  const user = isRecord(data.user) ? data.user : {};
  const username = String(currentUser.username || user.username || data.username || '').trim();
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
  acceptForumReadResponse(response);
  return currentUser;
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
  const summaryUser = isRecord(summary.user) ? summary.user : {};
  return Boolean(String(summary.username || summaryUser.username || '').trim());
}

export async function getLinuxDoLevelProfile({
  userAgent,
  fetcher = fetch,
  signal,
  timeoutMs
}: {
  userAgent?: string;
  fetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}) {
  const assertNotAborted = () => {
    if (signal?.aborted) {
      throw new Error(REQUEST_CANCELED_MESSAGE);
    }
  };
  const throwIfCanceled = (error: unknown) => {
    assertNotAborted();
    if (error instanceof Error && error.message === REQUEST_CANCELED_MESSAGE) {
      throw error;
    }
  };
  assertNotAborted();
  const requestOptions: LinuxDoRequestOptions = {
    userAgent,
    fetcher,
    signal,
    timeoutMs
  };
  let summaryRead: Awaited<ReturnType<typeof fetchLinuxDoJson>>;
  let currentUser: LinuxDoCurrentUser | null = null;
  try {
    summaryRead = await fetchLinuxDoJson('/my/summary.json', requestOptions);
    assertNotAborted();
  } catch (error) {
    throwIfCanceled(error);
    if (isRecord(error) && error.reason === 'cloudflare') throw error;
    currentUser = await fetchCurrentUser(requestOptions);
    assertNotAborted();
    summaryRead = await fetchLinuxDoJson(`/u/${encodeURIComponent(currentUser.username)}/summary.json`, requestOptions);
    assertNotAborted();
  }
  const summary = normalizeSummaryPayload(summaryRead.data);
  if (!currentUser && (!hasTrustLevel(summary) || !hasUsername(summary))) {
    try {
      currentUser = await fetchCurrentUser(requestOptions);
      assertNotAborted();
    } catch (error) {
      throwIfCanceled(error);
      if (isRecord(error) && (error.reason === 'cloudflare' || error.reason === 'account-recheck-required'))
        throw error;
      currentUser = null;
    }
  }
  const profile = buildDiscourseLevelProfileFromSummary(currentUser ? mergeCurrentUser(summary, currentUser) : summary);
  acceptForumReadResponse(summaryRead.response);
  let nextProfile = profile;
  const forumOwnerKnown = !!currentUser || hasUsername(summary);
  if (profile.currentLevel >= 2 && forumOwnerKnown) {
    try {
      const { text, response } = await fetchLinuxDoConnectHtml(requestOptions);
      assertNotAborted();
      nextProfile = await proveForumReadResponse(response, () => parseLinuxDoConnectProgress(text, profile));
    } catch (error) {
      throwIfCanceled(error);
      try {
        const { text, response } = await fetchLinuxDoConnectHtml(requestOptions, true);
        assertNotAborted();
        nextProfile = await proveForumReadResponse(response, () => parseLinuxDoConnectProgress(text, profile));
      } catch (recoveryError) {
        throwIfCanceled(recoveryError);
        nextProfile = profile;
      }
    }
  }
  assertNotAborted();
  if (!forumOwnerKnown) return nextProfile;
  const snapshot = await loadSnapshot(nextProfile.username);
  assertNotAborted();
  const profileWithChange = withSnapshotChange(nextProfile, snapshot);
  await saveSnapshot(nextProfile, snapshot);
  assertNotAborted();
  return profileWithChange;
}
