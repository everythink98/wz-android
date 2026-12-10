import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import { isRecord } from '@/domain/forum/html';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { acceptForumReadResponse, rejectForumReadResponse } from '@/sources/forumSourceReadAttempt';
import { linuxDoPreloadedData, parseLinuxDoRecord } from './preloadedData';
import { LINUXDO_BASE_URL, linuxDoRequestError } from './protocol';
import { runLinuxDoAction } from './actionClient';

export function linuxDoUploadExtensions(value: unknown) {
  return typeof value === 'string'
    ? value
        .split('|')
        .map((item) => item.trim().replace(/^\./, '').toLowerCase())
        .filter(Boolean)
    : [];
}

export function linuxDoUploadByteLimit(value: unknown) {
  const bytes = (typeof value === 'number' || typeof value === 'string' ? Number(value) : 0) * 1024;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

function trustLevel(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return undefined;
  const level = Number(value);
  return Number.isSafeInteger(level) && level >= 0 ? level : undefined;
}

export function normalizeLinuxDoPollCapabilities(siteValue: unknown, sessionValue: unknown): LinuxDoPollCapabilities {
  const site = siteValue && typeof siteValue === 'object' ? (siteValue as Record<string, unknown>) : {};
  const rows = Array.isArray(site.groups) ? site.groups : [];
  const groups = rows.slice(0, 1000).flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const record = row as Record<string, unknown>;
    const id = Number(record.id);
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const displayName =
      [record.display_name, record.full_name]
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .find((value) => value && value.length <= 100) || name;
    return Number.isSafeInteger(id) && id > 0 && name && name !== 'everyone' && name.length <= 100
      ? [{ id, name, displayName }]
      : [];
  });
  const session = sessionValue && typeof sessionValue === 'object' ? (sessionValue as Record<string, unknown>) : {};
  const currentUser =
    session.current_user && typeof session.current_user === 'object'
      ? (session.current_user as Record<string, unknown>)
      : {};
  const staff = currentUser.staff === true || currentUser.admin === true || currentUser.moderator === true;
  const settings =
    site.site_settings && typeof site.site_settings === 'object' ? (site.site_settings as Record<string, unknown>) : {};
  const maximum = Number(settings.poll_maximum_options);
  const minimumTrust = trustLevel(settings.poll_minimum_trust_level_to_create);
  const currentTrust = trustLevel(currentUser.trust_level);
  const membership = Array.isArray(currentUser.groups) ? currentUser.groups : undefined;
  const viewerGroups = membership?.every(
    (group) => isRecord(group) && typeof group.name === 'string' && group.name.trim()
  )
    ? [...new Set(membership.map((group) => String(group.name).trim().toLowerCase()))]
    : undefined;
  return {
    groups,
    ...(viewerGroups ? { viewerGroups } : {}),
    canUseStaffResults: staff,
    ...(Number.isSafeInteger(maximum) && maximum > 0 ? { maxOptions: maximum } : {}),
    ...(typeof settings.poll_default_public === 'boolean' ? { defaultPublic: settings.poll_default_public } : {}),
    ...(minimumTrust !== undefined ? { minTrust: minimumTrust } : {}),
    ...(typeof currentUser.can_create_poll === 'boolean'
      ? { canCreate: settings.poll_enabled !== false && currentUser.can_create_poll }
      : settings.poll_enabled === false ||
          (minimumTrust !== undefined && currentTrust !== undefined && currentTrust < minimumTrust)
        ? { canCreate: false }
        : {})
  };
}

type LinuxDoRuleOptions = { fetcher: Fetcher; signal?: AbortSignal; userAgent?: string; expectedIdentityKey?: string };

const LINUXDO_CURRENT_SESSION_PATH = '/session/current.json';

function isLinuxDoResponseOrigin(responseUrl: string) {
  try {
    const parsed = new URL(responseUrl);
    return parsed.origin === LINUXDO_BASE_URL && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isLinuxDoCurrentSessionResponseUrl(responseUrl: string) {
  try {
    const parsed = new URL(responseUrl);
    return (
      parsed.origin === LINUXDO_BASE_URL &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === LINUXDO_CURRENT_SESSION_PATH &&
      responseUrl.split(/[?#]/, 1)[0] === `${LINUXDO_BASE_URL}${LINUXDO_CURRENT_SESSION_PATH}`
    );
  } catch {
    return false;
  }
}

function assertLinuxDoRuleResponseOrigin(response: Response, { allowEmpty }: { allowEmpty: boolean }) {
  if (!response.url && allowEmpty) return;
  if (isLinuxDoResponseOrigin(response.url)) return;
  rejectForumReadResponse(response);
  throw new Error('linux.do 发帖规则返回了其他站点的页面');
}

function assertLinuxDoCurrentSessionResponseUrl(response: Response) {
  if (isLinuxDoCurrentSessionResponseUrl(response.url)) return;
  rejectForumReadResponse(response);
  throw new Error('linux.do 当前账号接口返回了其他页面');
}

export async function loadLinuxDoComposerRules(
  { fetcher, signal, userAgent, expectedIdentityKey }: LinuxDoRuleOptions,
  requireSettings: boolean
) {
  const browserFetchIntent = { owner: 'topic', priority: 'foreground' } as const;
  const settingsResponse = async (): Promise<{ settings: Record<string, unknown>; accept?: () => void }> => {
    const response = await fetchWithTimeout(
      `${LINUXDO_BASE_URL}/latest`,
      withBrowserFetchIntent(
        { headers: { Accept: 'text/html', 'User-Agent': await resolveWebViewUserAgent(userAgent, signal) } },
        browserFetchIntent
      ),
      { fetcher, signal }
    );
    assertLinuxDoRuleResponseOrigin(response, { allowEmpty: true });
    const html = await response.text();
    const preload = linuxDoPreloadedData(html);
    const settings = parseLinuxDoRecord(preload.siteSettings ?? preload.site_settings);
    if (
      isCloudflareChallengeResponse(response) ||
      (!Object.keys(settings).length &&
        isCloudflareChallengeResponse({
          status: response.status,
          headers: response.headers,
          bodyText: html
        }))
    ) {
      rejectForumReadResponse(response);
      throw new LinuxDoCloudflareError(response);
    }
    if (!response.ok) {
      rejectForumReadResponse(response);
      throw linuxDoRequestError(`linux.do 发帖规则读取失败：HTTP ${response.status}`, response.status);
    }
    assertLinuxDoRuleResponseOrigin(response, { allowEmpty: false });
    return {
      settings,
      accept: Object.keys(settings).length ? () => acceptForumReadResponse(response) : undefined
    };
  };
  const readSite = async (): Promise<{ value: unknown; accept: () => void }> => {
    let response: Response | undefined;
    const siteFetcher: Fetcher = async (url, init) => {
      const next = await fetcher(url, init);
      response = next;
      assertLinuxDoRuleResponseOrigin(next, { allowEmpty: true });
      return next;
    };
    let value: unknown;
    try {
      value = await runLinuxDoAction({
        fetcher: siteFetcher,
        signal,
        userAgent,
        browserFetchIntent,
        request: { path: '/site.json', method: 'GET', headers: {} }
      });
    } catch (error) {
      if (response) rejectForumReadResponse(response);
      throw error;
    }
    const siteResponse = response;
    if (!siteResponse) throw new Error('linux.do 发帖规则返回了其他站点的页面');
    assertLinuxDoRuleResponseOrigin(siteResponse, { allowEmpty: false });
    return { value, accept: () => acceptForumReadResponse(siteResponse) };
  };
  const readSession = async (): Promise<{ value: unknown; accept: () => void }> => {
    let response: Response | undefined;
    const sessionFetcher: Fetcher = async (url, init) => {
      const next = await fetcher(url, init);
      response = next;
      if (next.url && !isLinuxDoResponseOrigin(next.url)) {
        rejectForumReadResponse(next);
        throw new Error('linux.do 当前账号接口返回了其他页面');
      }
      return next;
    };
    let value: unknown;
    try {
      value = await runLinuxDoAction({
        fetcher: sessionFetcher,
        signal,
        userAgent,
        browserFetchIntent,
        request: { path: LINUXDO_CURRENT_SESSION_PATH, method: 'GET', headers: {} }
      });
    } catch (error) {
      if (response) rejectForumReadResponse(response);
      throw error;
    }
    const sessionResponse = response;
    if (!sessionResponse) throw new Error('linux.do 当前账号接口返回了其他页面');
    assertLinuxDoCurrentSessionResponseUrl(sessionResponse);
    return { value, accept: () => acceptForumReadResponse(sessionResponse) };
  };
  const [siteResult, sessionResult, bootSettingsResult] = await Promise.all([
    readSite(),
    readSession(),
    settingsResponse().catch((error) => {
      if (requireSettings || signal?.aborted) throw error;
      return { settings: {}, accept: undefined };
    })
  ]);
  const site = parseLinuxDoRecord(siteResult.value);
  const session = parseLinuxDoRecord(sessionResult.value);
  const username = parseLinuxDoRecord(session.current_user).username;
  if (
    expectedIdentityKey &&
    (typeof username !== 'string' || `linuxdo:${username}`.toLowerCase() !== expectedIdentityKey.toLowerCase())
  )
    throw Object.assign(new Error('原站返回的 linux.do 登录身份已变化'), {
      source: 'linuxdo',
      reason: 'account-recheck-required',
      loginRequired: true
    });
  const settings = { ...parseLinuxDoRecord(site.site_settings), ...parseLinuxDoRecord(bootSettingsResult.settings) };
  siteResult.accept();
  sessionResult.accept();
  bootSettingsResult.accept?.();
  return {
    site,
    session,
    settings,
    pollCapabilities: normalizeLinuxDoPollCapabilities({ ...site, site_settings: settings }, session)
  };
}

export async function fetchLinuxDoPollCapabilities(options: LinuxDoRuleOptions) {
  return (await loadLinuxDoComposerRules(options, false)).pollCapabilities;
}
