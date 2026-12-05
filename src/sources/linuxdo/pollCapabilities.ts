import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import { isRecord } from '@/domain/forum/html';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { acceptForumReadResponse, collectForumReadResponses } from '@/sources/forumSourceReadAttempt';
import { linuxDoPreloadedData, parseLinuxDoRecord } from './preloadedData';
import { LINUXDO_BASE_URL, linuxDoRequestError } from './protocol';
import { runLinuxDoAction } from './actionClient';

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

type LinuxDoRuleOptions = { fetcher: Fetcher; signal?: AbortSignal; userAgent: string; expectedIdentityKey?: string };

export async function loadLinuxDoComposerRules(
  { fetcher, signal, userAgent, expectedIdentityKey }: LinuxDoRuleOptions,
  requireSettings: boolean
) {
  const required = collectForumReadResponses(fetcher);
  const browserFetchIntent = { owner: 'topic', priority: 'foreground' } as const;
  const settingsResponse = async () => {
    const response = await fetchWithTimeout(
      `${LINUXDO_BASE_URL}/latest`,
      withBrowserFetchIntent(
        { headers: { Accept: 'text/html', 'User-Agent': await resolveWebViewUserAgent(userAgent, signal) } },
        browserFetchIntent
      ),
      { fetcher, signal }
    );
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
    )
      throw new LinuxDoCloudflareError(response);
    if (!response.ok) throw linuxDoRequestError(`linux.do 发帖规则读取失败：HTTP ${response.status}`, response.status);
    if (Object.keys(settings).length) acceptForumReadResponse(response);
    return settings;
  };
  const [siteValue, sessionValue, bootSettings] = await Promise.all([
    ...(['/site.json', '/session/current.json'] as const).map((path) =>
      runLinuxDoAction({
        fetcher: required.fetcher,
        signal,
        userAgent,
        browserFetchIntent,
        request: { path, method: 'GET', headers: {} }
      })
    ),
    settingsResponse().catch((error) => {
      if (requireSettings || signal?.aborted) throw error;
      return {};
    })
  ]);
  const site = parseLinuxDoRecord(siteValue);
  const session = parseLinuxDoRecord(sessionValue);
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
  const settings = { ...parseLinuxDoRecord(site.site_settings), ...parseLinuxDoRecord(bootSettings) };
  required.accept();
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
