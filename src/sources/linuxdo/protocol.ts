import type { DiscourseFeedFilter, Topic } from '@/domain/forum/models';
import {
  accessRequirementFromObject,
  accessRequirementFromText,
  compareAccessRequirements
} from '@/domain/forum/accessRequirements';
import { sourceCatalog, forumUserUrl } from '@/domain/forum/sourceCatalog';
import { isRecord } from '@/domain/shared/record';
import { discourseAvatarUrl } from '@/sources/discourse/content';

export const LINUXDO_BASE_URL: string = sourceCatalog.linuxdo.baseUrl;
export const LINUXDO_SEARCH_URL = `${LINUXDO_BASE_URL}/search`;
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

export function linuxDoAccountRecheckError(accountEvidence?: ReturnType<typeof linuxDoSessionLogoutEvidence>) {
  return Object.assign(new Error('需要重新核对当前 L 站账号'), {
    source: 'linuxdo',
    kind: 'login-required',
    reason: 'account-recheck-required',
    loginRequired: true,
    ...(accountEvidence ? { accountEvidence } : {})
  });
}

export function assertLinuxDoCurrentSession(response: Response, text: string, parsed?: unknown) {
  if (response.url && response.url.split(/[?#]/, 1)[0] !== `${LINUXDO_BASE_URL}/session/current.json`)
    throw new Error('linux.do 当前账号接口返回了其他页面');
  const evidence = linuxDoSessionLogoutEvidence(response, text, parsed);
  if (evidence) throw linuxDoAccountRecheckError(evidence);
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

const LINUXDO_FEED_ROUTES: Record<DiscourseFeedFilter, { segment: string; subset?: 'topics' | 'replies' }> = {
  latest: { segment: 'latest' },
  hot: { segment: 'hot' },
  'new-all': { segment: 'new' },
  'new-topics': { segment: 'new', subset: 'topics' },
  'new-replies': { segment: 'new', subset: 'replies' }
};
export function linuxDoUserUrl(id: string) {
  return forumUserUrl('linuxdo', id);
}

export function linuxDoAvatarUrl(value: unknown) {
  return discourseAvatarUrl(value, LINUXDO_BASE_URL);
}

export function preferredLinuxDoAccessRequirement(
  topicRequirement?: Topic['accessRequirement'],
  categoryRequirement?: Topic['accessRequirement']
) {
  return compareAccessRequirements(categoryRequirement, topicRequirement) > 0 ? categoryRequirement : topicRequirement;
}

export function linuxDoFeedRoute(filter: DiscourseFeedFilter = 'latest') {
  return LINUXDO_FEED_ROUTES[filter] || LINUXDO_FEED_ROUTES.latest;
}

export function linuxDoFeedPath(filter?: DiscourseFeedFilter) {
  return `/${linuxDoFeedRoute(filter).segment}.json`;
}

export function linuxDoFeedParams(page: number, category?: string, filter: DiscourseFeedFilter = 'latest') {
  const { subset } = linuxDoFeedRoute(filter);
  return {
    ...(filter === 'latest' ? { order: 'created', ascending: 'false' } : {}),
    ...(page > 1 ? { page: page - 1 } : {}),
    ...(category ? { category: /^\d+$/.test(category) ? Number(category) : category } : {}),
    ...(subset ? { subset } : {})
  };
}
