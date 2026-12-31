import { normalizeTopicId } from '@/domain/forum/numericValues';
import { linkedLinuxDoId, ProfileOwnerMismatch } from '@/domain/forum/entityKeys';
import { discourseTopicPath } from '@/domain/forum/topicLinkIdentity.cjs';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, readTextResponse } from '@/platform/network/request';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { isCanceledRequest } from '@/platform/network/errors';
import { isCloudflareChallengeResponse, LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import type {
  Topic,
  UserIdentity,
  UserDetails,
  UserTopicsPage,
  UserRepliesPage,
  UserReplyActivity
} from '@/domain/forum/models';
import {
  parsePositiveInteger,
  sortTopicsByCreatedAt,
  textContentFromHtml,
  textExcerptFromPlainText,
  toIsoString
} from '@/domain/forum/html';
import { isRecord, recordText } from '@/domain/shared/record';
import { stripDiscourseCalloutMarkersFromExcerpt } from '@/domain/forum/callouts';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import { activityFromSummary } from '@/sources/discourse/level';
import { discourseDisplayName, discoursePostId } from '@/sources/discourse/model';
import {
  LINUXDO_BASE_URL as BASE_URL,
  linuxDoAvatarUrl as avatarUrl,
  linuxDoRequestError,
  linuxDoSessionLogoutEvidence,
  linuxDoUserUrl as userUrl
} from './protocol';
import {
  LIST_PAGE_SIZE,
  categoryMapForTopics,
  fetchLinuxDoJson,
  linuxDoErrorText,
  linuxDoLevelLabel,
  normalizeTopic,
  type LinuxDoOptions
} from './reader';

interface LinuxDoCurrentUserOptions extends LinuxDoOptions {
  linuxDoUserAgent?: string;
}

function userActionFloor(action: Record<string, unknown>) {
  return discoursePostId(action.post_number ?? action.postNumber);
}

function normalizeUserActionReply(
  raw: unknown,
  categoryMap: Map<string, { name: string; accessRequirement?: Topic['accessRequirement'] }>,
  profile: UserDetails
): UserReplyActivity | null {
  if (!isRecord(raw)) {
    return null;
  }
  const topicId = normalizeTopicId(raw.topic_id || raw.topicId);
  const topicTitle =
    recordText(raw, 'unicode_title', 'title', 'topic_title') ||
    textContentFromHtml(recordText(raw, 'fancy_title'), { includeImageAlt: true, preserveInlineText: true });
  if (!topicId || !topicTitle) {
    return null;
  }
  const floor = userActionFloor(raw);
  const postId = String(raw.post_id || raw.id || '').trim();
  const category = raw.category_id ? categoryMap.get(String(raw.category_id)) : undefined;
  const topicUrl = BASE_URL + discourseTopicPath(topicId, raw.slug);
  const url = floor ? topicUrl + '/' + floor : topicUrl;
  const rawHtmlExcerpt = recordText(raw, 'excerpt', 'content');
  const excerpt = rawHtmlExcerpt
    ? textExcerptFromPlainText(stripDiscourseCalloutMarkersFromExcerpt(textContentFromHtml(rawHtmlExcerpt)))
    : textExcerptFromPlainText(stripDiscourseCalloutMarkersFromExcerpt(raw.markdown || ''));
  return {
    source: 'linuxdo',
    id: postId || `${topicId}:${floor || 0}`,
    topicId,
    topicTitle,
    topicUrl,
    url,
    author: profile.displayName?.trim() || profile.username,
    authorId: profile.username,
    authorAvatar: profile.avatar,
    authorUrl: userUrl(profile.username),
    categoryId: raw.category_id ? String(raw.category_id) : undefined,
    category: category?.name,
    createdAt: toIsoString(raw.created_at || raw.createdAt) || undefined,
    ...(floor ? { floor } : {}),
    excerpt
  };
}

export async function getLinuxDoUserDetails(
  id: string,
  username: string,
  options: LinuxDoOptions & Pick<UserDetails, 'linuxDoUserId'> = {}
): Promise<UserDetails> {
  const name = (username || id).trim();
  const expected = linkedLinuxDoId(id.trim(), name, options.linuxDoUserId);
  if (!name) throw new Error('linux.do 用户信息不完整');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/u/${encodeURIComponent(name)}/summary.json`,
    undefined,
    options
  );
  const summary = isRecord(data.user_summary) ? data.user_summary : {};
  const summaryUser = isRecord(summary.user) ? summary.user : {};
  const dataUser = isRecord(data.user) ? data.user : {};
  const listedUsers = Array.isArray(data.users) ? data.users.filter(isRecord) : [];
  const userId = summaryUser.id ?? dataUser.id;
  const matchesAccount = (row: Record<string, unknown>) =>
    recordText(row, 'username').toLowerCase() === name.toLowerCase();
  // Match each id to its own username before combining optional profile fields.
  const ids = new Set<number>();
  function noteIdentity(row: Record<string, unknown>) {
    if (!matchesAccount(row) || typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0) return;
    if (expected && String(row.id) !== expected)
      throw new ProfileOwnerMismatch('用户编号与原记录不一致，请核对后重试。');
    ids.add(row.id);
  }
  for (const row of [summaryUser, dataUser, ...listedUsers]) noteIdentity(row);
  const listedUser =
    listedUsers.find(matchesAccount) ?? listedUsers.find((row) => userId != null && String(row.id) === String(userId));
  let user = { ...listedUser, ...dataUser, ...summaryUser };
  const hasProfile =
    Boolean(user.username || user.name || user.id) ||
    (typeof summary.can_see_summary_stats === 'boolean' && typeof summary.can_see_user_actions === 'boolean');
  // A summary can contain only stats and unrelated badge grantors. A saved UID
  // then requires the profile even if we already have a display name.
  const needsOwner = !!expected && !ids.size;
  if (hasProfile && (needsOwner || (!('name' in user) && !discourseDisplayName(user)))) {
    const profile = await fetchLinuxDoJson<Record<string, unknown>>(
      `/u/${encodeURIComponent(name)}.json`,
      undefined,
      options
    ).catch((error: unknown) => {
      if (needsOwner || options.signal?.aborted || isCanceledRequest(error)) throw error;
      return null;
    });
    if (isRecord(profile?.user) && matchesAccount(profile.user)) {
      noteIdentity(profile.user);
      user = { ...user, ...profile.user };
    }
  }
  const resolvedUsername = recordText(user, 'username') || name;
  const linuxDoUserId = matchesAccount(user) && ids.size === 1 ? [...ids][0]! : null;
  if (resolvedUsername.toLowerCase() !== name.toLowerCase() || (expected && !linuxDoUserId))
    throw new ProfileOwnerMismatch('未能核对该用户的资料，请重试。');
  const displayName = discourseDisplayName(user) || resolvedUsername;
  const avatar = avatarUrl(user.avatar_template);
  const levelLabel = linuxDoLevelLabel(user);
  const { postCount, ...activity } = activityFromSummary(summary);
  return annotateSourceDiagnosticSummary(
    {
      source: 'linuxdo',
      id: resolvedUsername,
      linuxDoUserId,
      username: resolvedUsername,
      displayName,
      avatar,
      url: userUrl(resolvedUsername),
      bio:
        typeof user.bio_raw === 'string'
          ? user.bio_raw
          : typeof user.bio_excerpt === 'string'
            ? user.bio_excerpt
            : undefined,
      ...activity,
      // Discourse counts regular non-first posts here; first posts belong to topic_count.
      replyCount: postCount,
      ...(levelLabel ? { levelLabel } : {})
    },
    { parserVariant: 'discourse-user', candidateCount: 1, validCount: hasProfile ? 1 : 0, isParseEmpty: !hasProfile }
  );
}

function userTopicContinuation(link: unknown, path: string, currentPage: number) {
  if (typeof link !== 'string' || !link.trim()) return null;
  try {
    const target = new URL(link, BASE_URL + path);
    const pages = target.searchParams.getAll('page');
    const page = pages.length === 1 && /^\d+$/.test(pages[0]) ? Number(pages[0]) : NaN;
    return target.origin === BASE_URL && Number.isSafeInteger(page) && page > currentPage ? page : null;
  } catch {
    return null;
  }
}

export async function getLinuxDoUserTopics(
  profile: UserDetails,
  options: LinuxDoOptions = {}
): Promise<UserTopicsPage> {
  const page = parsePositiveInteger(options.cursor);
  const path = `/topics/created-by/${encodeURIComponent(profile.username)}.json`;
  const data = await fetchLinuxDoJson<Record<string, unknown>>(path, { page, per_page: LIST_PAGE_SIZE }, options);
  if (!isRecord(data.topic_list) || !Array.isArray(data.topic_list.topics))
    throw new Error('linux.do 主题列表响应不完整');
  const rawTopics = data.topic_list.topics;
  const categories = await categoryMapForTopics(data, rawTopics, options);
  const topics = sortTopicsByCreatedAt(
    rawTopics
      .map((raw) => normalizeTopic(raw, categories, { username: profile.username, name: profile.displayName }))
      .filter((topic): topic is Topic => topic !== null)
      .map((topic) => ({
        ...topic,
        authorAvatar: profile.avatar || topic.authorAvatar,
        authorLevelLabel: profile.levelLabel || topic.authorLevelLabel
      }))
  );
  const nextLink = data.topic_list.more_topics_url;
  // Discourse supplies the continuation on the current list; older responses omit the field.
  const hasMoreByCount =
    profile.topicCount === undefined
      ? rawTopics.length >= LIST_PAGE_SIZE
      : page * LIST_PAGE_SIZE + rawTopics.length < profile.topicCount;
  const next =
    nextLink === undefined ? (hasMoreByCount ? page + 1 : null) : userTopicContinuation(nextLink, path, page);
  return annotateSourceDiagnosticSummary(
    { items: topics, nextCursor: topics.length > 0 && next !== null ? String(next) : null },
    {
      parserVariant: 'discourse-user',
      candidateCount: rawTopics.length,
      validCount: topics.length,
      isExpectedEmpty: rawTopics.length === 0
    }
  );
}

export async function getLinuxDoUserReplies(
  profile: UserDetails,
  options: LinuxDoOptions = {}
): Promise<UserRepliesPage> {
  const offset = parsePositiveInteger(options.cursor);
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    '/user_actions.json',
    {
      offset,
      username: profile.username,
      filter: 5,
      limit: LIST_PAGE_SIZE + 1
    },
    options
  );
  if (!Array.isArray(data.user_actions)) throw new Error('linux.do 回复列表响应不完整');
  const raw = data.user_actions.slice(0, LIST_PAGE_SIZE);
  const categories = await categoryMapForTopics(data, raw, options);
  const replies = raw
    .map((action) => normalizeUserActionReply(action, categories, profile))
    .filter((reply): reply is UserReplyActivity => reply !== null);
  const hasMore =
    data.user_actions.length > raw.length &&
    (replies.length > 0 || Boolean(normalizeUserActionReply(data.user_actions[raw.length], categories, profile)));
  return annotateSourceDiagnosticSummary(
    { items: replies, nextCursor: hasMore ? String(offset + raw.length) : null },
    {
      parserVariant: 'discourse-user',
      candidateCount: raw.length,
      validCount: replies.length,
      isExpectedEmpty: raw.length === 0,
      missingFloorCount: raw.filter((action) => isRecord(action) && !userActionFloor(action)).length
    }
  );
}

export class LinuxDoLoggedOutError extends Error {
  readonly source = 'linuxdo';
  readonly kind = 'login-expired';
  readonly loginRequired = true;
  readonly reason = 'expired';

  constructor(readonly accountEvidence: 'session-404' | 'null-user' | 'server-logged-out') {
    super('linux.do 登录已失效，请重新登录');
  }
}

export async function fetchLinuxDoCurrentUser(
  options: LinuxDoCurrentUserOptions = {}
): Promise<Record<string, unknown> & { username: string }> {
  const currentSessionUrl = `${BASE_URL}/session/current.json`;
  const { response, text } = await fetchWithTimeout(
    currentSessionUrl,
    withBrowserFetchIntent(
      {
        headers: {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: BASE_URL,
          'User-Agent': await resolveWebViewUserAgent(options.linuxDoUserAgent, options.signal),
          'X-Requested-With': 'XMLHttpRequest'
        }
      },
      options.browserFetchIntent || { owner: 'account', priority: 'background' }
    ),
    options,
    readTextResponse
  );
  const accountTrace = beginDiagnosticTrace('session', 'check', { source: 'linuxdo', status: response.status });
  const accountEvidence = (
    evidence:
      LinuxDoLoggedOutError['accountEvidence'] | 'current-user' | 'challenge' | 'http-error' | 'invalid-response'
  ) => {
    finishDiagnosticTrace(accountTrace, evidence === 'current-user' ? 'success' : 'blocked', {
      source: 'linuxdo',
      status: response.status,
      accountEvidence: evidence
    });
  };
  const noUser = (evidence: LinuxDoLoggedOutError['accountEvidence']) => {
    accountEvidence(evidence);
    return new LinuxDoLoggedOutError(evidence);
  };
  const data = await proveForumReadResponse(response, () => {
    if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText: text })) {
      accountEvidence('challenge');
      throw new LinuxDoCloudflareError(response);
    }
    if (response.url && response.url.split(/[?#]/, 1)[0] !== currentSessionUrl) {
      accountEvidence('invalid-response');
      throw new Error('linux.do 当前用户响应地址与账号接口不符');
    }
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      const evidence = linuxDoSessionLogoutEvidence(response, text);
      if (evidence) throw noUser(evidence);
      accountEvidence('invalid-response');
      throw new Error('linux.do 当前用户返回内容格式不正确');
    }
    if (!response.ok) {
      const evidence = linuxDoSessionLogoutEvidence(response, text, parsed);
      if (evidence) throw noUser(evidence);
      accountEvidence('http-error');
      throw linuxDoRequestError(linuxDoErrorText(parsed, `HTTP ${response.status}`), response.status, parsed);
    }
    return parsed;
  });
  const loggedOut = linuxDoSessionLogoutEvidence(response, text, data);
  if (loggedOut) throw noUser(loggedOut);
  const currentUser = isRecord(data) && isRecord(data.current_user) ? data.current_user : {};
  const user = isRecord(data) && isRecord(data.user) ? data.user : {};
  const merged = { ...user, ...currentUser };
  const username = typeof merged.username === 'string' ? merged.username.trim() : '';
  if (!username) {
    accountEvidence('invalid-response');
    throw new Error('无法读取当前 linux.do 用户名，请重新检测 linux.do 登录状态。');
  }
  accountEvidence('current-user');
  return { ...merged, username };
}

export async function getLinuxDoCurrentUserIdentity(options: LinuxDoCurrentUserOptions = {}): Promise<UserIdentity> {
  const user = await fetchLinuxDoCurrentUser(options);
  const { username } = user;
  const displayName = discourseDisplayName(user) || username;
  const levelLabel = linuxDoLevelLabel(user);
  return {
    source: 'linuxdo',
    id: username,
    username,
    displayName,
    avatar: avatarUrl(user.avatar_template),
    url: userUrl(username),
    ...(levelLabel ? { levelLabel } : {})
  };
}
