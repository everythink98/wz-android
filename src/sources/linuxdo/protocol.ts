import type { DiscourseFeedFilter, Topic } from '@/domain/forum/models';
import { accessRequirementFromObject, accessRequirementFromText } from '@/domain/forum/accessRequirements';
import { accessRequirementLevelValue, accessRequirementSpecificity } from '@/domain/forum/presentation';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import { isRecord } from '@/domain/forum/html';
import { discourseAvatarUrl } from '@/sources/discourse/content';

export const LINUXDO_BASE_URL: string = sourceCatalog.linuxdo.baseUrl;
export const LINUXDO_UNCATEGORIZED_CATEGORY_NAME = '未分类';

export function linuxDoSessionLogoutEvidence(response: Response, text: string, parsed?: unknown) {
  if (response.status === 404 && !text.trim()) return 'session-404';
  if (
    [401, 403, 404].includes(response.status) &&
    (response.headers.get('Discourse-Logged-Out')?.trim() === '1' ||
      (isRecord(parsed) && parsed.error_type === 'not_logged_in'))
  )
    return 'server-logged-out';
  if (response.ok && isRecord(parsed) && (parsed.current_user === null || parsed.user === null)) return 'null-user';
  return undefined;
}

export function assertLinuxDoCurrentSession(response: Response, text: string, parsed?: unknown) {
  if (response.url && response.url.split(/[?#]/, 1)[0] !== `${LINUXDO_BASE_URL}/session/current.json`)
    throw new Error('linux.do 当前账号接口返回了其他页面');
  const evidence = linuxDoSessionLogoutEvidence(response, text, parsed);
  if (evidence)
    throw Object.assign(new Error('需要重新核对当前 L 站账号'), {
      source: 'linuxdo',
      kind: 'login-required',
      reason: 'account-recheck-required',
      loginRequired: true,
      accountEvidence: evidence
    });
  if (!response.ok) throw linuxDoRequestError(`L 站账号核对失败：HTTP ${response.status}`, response.status);
}

export function linuxDoRequestError(message: string, status: number, data?: unknown) {
  const accessRequirement = preferredLinuxDoAccessRequirement(
    accessRequirementFromObject(data),
    accessRequirementFromText(message)
  );
  const recheck = accessRequirement?.type === 'login' && !/csrf|authenticity[ _-]?token/i.test(message);
  return Object.assign(new Error(message), {
    source: 'linuxdo',
    status,
    ...(accessRequirement ? { accessRequirement } : {}),
    ...(recheck
      ? { kind: 'login-required', reason: 'account-recheck-required' }
      : status === 403
        ? { reason: 'permission' }
        : {})
  });
}

const LINUXDO_FEED_PATHS: Record<DiscourseFeedFilter, string> = {
  latest: '/latest.json',
  hot: '/hot.json',
  'new-all': '/new.json',
  'new-topics': '/new.json',
  'new-replies': '/new.json'
};

export function linuxDoUserUrl(username: string) {
  return `${LINUXDO_BASE_URL}/u/${encodeURIComponent(username)}`;
}

export function linuxDoAvatarUrl(value: unknown) {
  return discourseAvatarUrl(value, LINUXDO_BASE_URL);
}

export function preferredLinuxDoAccessRequirement(
  topicRequirement?: Topic['accessRequirement'],
  categoryRequirement?: Topic['accessRequirement']
) {
  if (!topicRequirement) {
    return categoryRequirement;
  }
  if (!categoryRequirement) {
    return topicRequirement;
  }
  const topicSpecificity = accessRequirementSpecificity(topicRequirement);
  const categorySpecificity = accessRequirementSpecificity(categoryRequirement);
  if (categorySpecificity > topicSpecificity) {
    return categoryRequirement;
  }
  if (categorySpecificity < topicSpecificity) {
    return topicRequirement;
  }
  if (topicRequirement.type === 'level' && categoryRequirement.type === 'level') {
    const topicLevel = accessRequirementLevelValue(topicRequirement);
    const categoryLevel = accessRequirementLevelValue(categoryRequirement);
    if (!topicLevel && categoryLevel) {
      return categoryRequirement;
    }
    if (topicLevel && categoryLevel && categoryLevel > topicLevel) {
      return categoryRequirement;
    }
  }
  return topicRequirement;
}

export function linuxDoFeedPath(filter: DiscourseFeedFilter = 'latest') {
  return LINUXDO_FEED_PATHS[filter] || LINUXDO_FEED_PATHS.latest;
}

export function linuxDoFeedParams(page: number, category?: string, filter: DiscourseFeedFilter = 'latest') {
  return {
    ...(filter === 'latest' ? { order: 'created', ascending: 'false' } : {}),
    ...(page > 1 ? { page: page - 1 } : {}),
    ...(category ? { category: /^\d+$/.test(category) ? Number(category) : category } : {}),
    ...(filter === 'new-topics' ? { subset: 'topics' } : {}),
    ...(filter === 'new-replies' ? { subset: 'replies' } : {})
  };
}
