import { linuxDoPreloadedData, parseLinuxDoRecord } from './preloadedData';
import { proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import { isDiscourseReactionId } from '@/sources/discourse/reactions';
import type { DiscourseInteractionConfig } from '@/domain/forum/discourseInteractions';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { LINUXDO_BASE_URL, linuxDoRequestError } from './protocol';

export function linuxDoSiteSettingsFromHtml(html: string) {
  const preload = linuxDoPreloadedData(html);
  return parseLinuxDoRecord(preload.siteSettings ?? preload.site_settings);
}

export function linuxDoInteractionConfig(settings: Record<string, unknown>): DiscourseInteractionConfig {
  const reactionsEnabled = settings.discourse_reactions_enabled === true;
  const reactionForLike =
    typeof settings.discourse_reactions_reaction_for_like === 'string'
      ? settings.discourse_reactions_reaction_for_like.trim()
      : 'heart';
  if (!isDiscourseReactionId(reactionForLike)) throw new Error('linux.do 默认反应配置不正确');
  const enabledReactions = reactionsEnabled
    ? [
        ...new Set(
          [reactionForLike, ...String(settings.discourse_reactions_enabled_reactions || '').split('|')]
            .map((id) => id.trim())
            .filter(isDiscourseReactionId)
        )
      ]
    : [];
  const maxBoosts = Number(settings.discourse_boosts_max_per_post);
  return {
    reactionsEnabled,
    enabledReactions,
    reactionForLike,
    boostsEnabled: settings.discourse_boosts_enabled === true,
    maxBoostsPerPost: Number.isSafeInteger(maxBoosts) && maxBoosts > 0 && maxBoosts <= 200 ? maxBoosts : 50
  };
}

export async function parseLinuxDoBootSettingsResponse(response: Response, errorPrefix: string) {
  const html = await response.text();
  const settings = linuxDoSiteSettingsFromHtml(html);
  if (
    isCloudflareChallengeResponse(response) ||
    (!Object.keys(settings).length &&
      isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText: html }))
  )
    throw new LinuxDoCloudflareError(response);
  if (!response.ok) throw linuxDoRequestError(`${errorPrefix}：HTTP ${response.status}`, response.status);
  return settings;
}

export async function loadLinuxDoInteractionConfig({
  fetcher,
  signal,
  userAgent,
  timeoutMs
}: {
  fetcher: Fetcher;
  signal?: AbortSignal;
  userAgent?: string;
  timeoutMs?: number;
}) {
  const response = await fetchWithTimeout(
    `${LINUXDO_BASE_URL}/latest`,
    { headers: { Accept: 'text/html', 'User-Agent': await resolveWebViewUserAgent(userAgent, signal) } },
    { fetcher, signal, timeoutMs }
  );
  const settings = await parseLinuxDoBootSettingsResponse(response, 'linux.do 互动配置读取失败');
  if (!Object.keys(settings).length) throw new Error('linux.do 未返回互动配置，请刷新后重试');
  return proveForumReadResponse(response, () => linuxDoInteractionConfig(settings));
}
