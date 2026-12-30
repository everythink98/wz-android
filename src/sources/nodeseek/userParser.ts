import type {
  Topic,
  UserIdentity,
  UserDetails,
  UserTopicsPage,
  UserRepliesPage,
  UserReference,
  UserReplyActivity
} from '@/domain/forum/models';
import {
  absoluteUrl,
  elementText,
  parseHtml,
  sortTopicsByCreatedAt,
  textExcerptFromPlainText,
  toIsoString
} from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import { accessRequirementFromObject } from '@/domain/forum/accessRequirements';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { nodeSeekGuestControls } from '@/sources/nodeSeekGuestControls';
import {
  NODESEEK_BASE_URL,
  type NodeSeekPageDocument,
  nodeSeekCreatedAt,
  nodeSeekPositiveId,
  nodeSeekSpaceUrl,
  optionalNonNegativeInteger,
  parseViewCount,
  safeNodeSeekTopicUrl
} from './protocol';

const BASE_URL = NODESEEK_BASE_URL;
const USER_ACTIVITY_PAGE_SIZE = 15;

function nodeSeekLevelLabel(user: Record<string, unknown>) {
  const value = user.rank;
  const level =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isInteger(level) && level >= 0 ? `Lv${level}` : undefined;
}

function nodeSeekCurrentUserFromRecord(user: Record<string, unknown>): UserIdentity | null {
  const id = String(user.member_id || user.uid || user.id || user.userId || user.user_id || '').trim();
  const username = String(user.member_name || user.username || user.name || user.displayName || '').trim();
  if (!id || !username) {
    return null;
  }
  return {
    source: 'nodeseek',
    id,
    username,
    displayName: username,
    avatar: absoluteUrl(user.avatar || `/avatar/${encodeURIComponent(id)}.png`, BASE_URL),
    url: nodeSeekSpaceUrl(id)
  };
}

export function nodeSeekCurrentUserFromConfig(value: unknown): UserIdentity | null {
  if (!isRecord(value) || !isRecord(value.user)) {
    return null;
  }
  return nodeSeekCurrentUserFromRecord(value.user);
}

export function parseNodeSeekCurrentUserRoot(
  root: ReturnType<typeof parseHtml>,
  { allowUidText = false }: { allowUidText?: boolean } = {}
) {
  const uid = allowUidText ? elementText(root).match(/UID\s*[:：]\s*(\d+)/i)?.[1] || '' : '';
  const explicitUserLink =
    root.querySelector('a.Username[href*="/space/"]') || root.querySelector('.Username a[href*="/space/"]');
  const uidLink = uid
    ? root
        .querySelectorAll('a[href*="/space/"]')
        .find((link) => link.getAttribute('href')?.match(/\/space\/(\d+)/i)?.[1] === uid)
    : undefined;
  const spaceLink = uidLink ?? explicitUserLink;
  const id = spaceLink?.getAttribute('href')?.match(/\/space\/(\d+)/i)?.[1];
  if (!id) {
    return null;
  }
  const img = spaceLink?.querySelector('img');
  const username = elementText(spaceLink) || String(img?.getAttribute('alt') || '').trim() || id;
  return {
    source: 'nodeseek' as const,
    id,
    username,
    displayName: username,
    avatar: absoluteUrl(img?.getAttribute('src'), BASE_URL),
    url: nodeSeekSpaceUrl(id)
  };
}

const hiddenStyle =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)(?:\s*!important)?\s*(?:;|$)/i;

export function isNodeSeekLoggedOutRoot(root: ReturnType<typeof parseHtml>, url = BASE_URL) {
  const marker = 'meta[name="nodeseekAccountState"]';
  const rendered = root
    .querySelector(`head > ${marker}, html > ${marker}, :scope > ${marker}`)
    ?.getAttribute('content');
  if (rendered === 'anonymous') return true;
  if (rendered === 'no-visible-guest-controls') return false;
  const rules = nodeSeekGuestControls;
  const selector = rules.accountPage.test(url) ? rules.accountPageLinks : rules.navigationLinks;
  const links = root.querySelectorAll(selector);
  if (!links.length) return false;
  // A matching visibility rule can depend on the viewport. Let the WebView resolve it.
  const hiddenSelectors = root.querySelectorAll('style').flatMap((style) =>
    style.rawText.split('}').flatMap((rule) => {
      const [selector, declarations] = rule.split('{').slice(-2);
      return declarations && hiddenStyle.test(declarations) ? [selector.trim()] : [];
    })
  );
  let login = false;
  let register = false;
  for (const link of links) {
    const href = link.getAttribute('href')?.trim();
    if (!href) continue;
    let target: URL;
    try {
      target = new URL(href, url);
    } catch {
      continue;
    }
    const key = `${target.href}\n${elementText(link)}`;
    const loginLink = rules.login.test(key);
    const registerLink = rules.register.test(key);
    if ((!loginLink && !registerLink) || link.closest(rules.excluded)) continue;
    if (
      hiddenSelectors.some((selector) => {
        try {
          return Boolean(link.closest(selector));
        } catch {
          // Browser-only selectors cannot identify a hidden ancestor in the HTML parser.
          return false;
        }
      })
    )
      continue;
    let node: typeof link | null = link;
    while (node) {
      if (hiddenStyle.test(node.getAttribute('style') || '')) break;
      node = node.parentNode;
    }
    if (node) continue;
    login ||= loginLink;
    register ||= registerLink;
    if (login && register) return true;
  }
  return false;
}

export function hasNodeSeekAccountEvidence(document: NodeSeekPageDocument, url = BASE_URL) {
  if (nodeSeekCurrentUserFromConfig(document.embedded)) return true;
  let allowUidText = false;
  try {
    allowUidText = new URL(url, BASE_URL).pathname === '/setting';
  } catch {
    // Keep ambiguous URLs on the stricter path.
  }
  const root = document.root;
  return Boolean(parseNodeSeekCurrentUserRoot(root, { allowUidText }) || isNodeSeekLoggedOutRoot(root, url));
}

export function parseNodeSeekUserReference(requestedUsername: string, data: unknown): UserReference {
  if (!isRecord(data) || data.success === false || !Array.isArray(data.memberList)) {
    throw new Error('NodeSeek 用户名解析失败');
  }
  const candidates = data.memberList.filter(isRecord);
  const exactMembers = candidates.filter(
    (candidate) => String(candidate.member_name || '').trim() === requestedUsername
  );
  const foldedMembers = exactMembers.length
    ? []
    : candidates.filter(
        (candidate) =>
          String(candidate.member_name || '')
            .trim()
            .toLowerCase() === requestedUsername.toLowerCase()
      );
  const member =
    exactMembers.length === 1 ? exactMembers[0] : foldedMembers.length === 1 ? foldedMembers[0] : undefined;
  const id = member ? String(member.member_id || '').trim() : '';
  if (!member || !/^\d+$/.test(id)) {
    throw new Error('NodeSeek 用户名解析失败');
  }
  const canonicalUsername = String(member.member_name || '').trim();
  return {
    source: 'nodeseek',
    id,
    username: canonicalUsername,
    displayName: canonicalUsername,
    url: nodeSeekSpaceUrl(id)
  };
}

export function parseNodeSeekUserIdentity(requestedId: string, data: unknown) {
  if (!isRecord(data) || data.success === false || !isRecord(data.detail)) {
    throw new Error('NodeSeek 用户主页读取失败');
  }
  const responseId = String(data.detail.member_id || data.detail.id || '').trim();
  if (responseId && (!/^\d+$/.test(responseId) || responseId !== requestedId)) {
    throw new Error('NodeSeek 用户主页身份不匹配');
  }
  return data.detail;
}

export function parseNodeSeekUserDetails(requestedId: string, user: Record<string, unknown>): UserDetails {
  const username = String(user.member_name || user.username || user.name || requestedId).trim() || requestedId;
  const levelLabel = nodeSeekLevelLabel(user);
  const topicCount = optionalNonNegativeInteger(user.nPost);
  const hasIdentity = Boolean(user.member_name || user.username || user.name || user.member_id || user.id);
  return annotateSourceDiagnosticSummary(
    {
      source: 'nodeseek',
      id: requestedId,
      username,
      displayName: username,
      avatar: absoluteUrl(user.avatar || `/avatar/${encodeURIComponent(requestedId)}.png`, BASE_URL),
      url: nodeSeekSpaceUrl(requestedId),
      bio: String(user.bio || user.readme || '').trim() || undefined,
      joinedAt: toIsoString(user.created_at || user.createdAt || user.createdDate) || undefined,
      topicCount,
      postCount: topicCount,
      replyCount: optionalNonNegativeInteger(user.nComment),
      ...(levelLabel ? { levelLabel } : {})
    },
    { parserVariant: 'api-user', candidateCount: 1, validCount: hasIdentity ? 1 : 0 }
  );
}

function userActivityPage(candidateCount: number, validCount: number, total: number | undefined, page: number) {
  if (candidateCount && !validCount)
    throw Object.assign(new Error('无法解析用户动态，请重试'), { reason: 'parse_empty' });
  const hasMore =
    validCount > 0 &&
    (total === undefined ? candidateCount >= USER_ACTIVITY_PAGE_SIZE : page * USER_ACTIVITY_PAGE_SIZE < total);
  return {
    nextCursor: hasMore ? String(page + 1) : null,
    summary: {
      parserVariant: 'api-user' as const,
      candidateCount,
      validCount,
      isExpectedEmpty: candidateCount === 0
    }
  };
}

function userActivityTopic(row: Record<string, unknown>) {
  const id = nodeSeekPositiveId(row.post_id ?? row.postId ?? row.id);
  const title = row.title ?? row.titleText;
  if (!id || typeof title !== 'string' || !title.trim()) return;
  return { topicId: String(id), title: title.trim() };
}

export function parseNodeSeekUserTopics(
  profile: UserDetails,
  discussions: unknown[],
  cursorPage: number
): UserTopicsPage {
  const { id: requestedId, username, avatar, topicCount } = profile;
  const topics: Topic[] = [];
  let authorUrl: string | undefined;
  for (const discussion of discussions) {
    if (!isRecord(discussion)) continue;
    const topic = userActivityTopic(discussion);
    if (!topic) continue;
    const { topicId, title } = topic;
    const createdAt = nodeSeekCreatedAt(discussion);
    const accessRequirement = accessRequirementFromObject(discussion);
    const categoryId =
      String(
        discussion.category_id ||
          discussion.categoryId ||
          discussion.tag_id ||
          discussion.tagId ||
          discussion.tag_name ||
          ''
      ).trim() || undefined;
    const category =
      String(
        discussion.category_name || discussion.categoryName || discussion.tag_cn_text || discussion.tagName || ''
      ).trim() || undefined;
    const excerpt = textExcerptFromPlainText(
      discussion.text || discussion.content || discussion.markdown || discussion.excerpt || ''
    );
    authorUrl ??= nodeSeekSpaceUrl(requestedId);
    topics.push({
      source: 'nodeseek',
      id: topicId,
      title,
      author: username,
      authorAvatar: avatar,
      authorId: requestedId,
      authorUrl,
      url: safeNodeSeekTopicUrl(topicId, `/post-${topicId}-1`),
      createdAt,
      ...(categoryId ? { categoryId } : {}),
      ...(category ? { category } : {}),
      replyCount: optionalNonNegativeInteger(discussion.comments ?? discussion.commentCount ?? discussion.nComment),
      viewCount: parseViewCount(discussion.views ?? discussion.viewCount),
      ...(excerpt ? { excerpt } : {}),
      ...(accessRequirement ? { accessRequirement } : {})
    });
  }
  const page = userActivityPage(discussions.length, topics.length, topicCount, cursorPage);
  return annotateSourceDiagnosticSummary(
    { items: sortTopicsByCreatedAt(topics), nextCursor: page.nextCursor },
    page.summary
  );
}

export function parseNodeSeekUserReplies(
  profile: UserDetails,
  comments: unknown[],
  cursorPage: number
): UserRepliesPage {
  const { id, username, avatar, replyCount } = profile;
  const replies: UserReplyActivity[] = [];
  let missingFloorCount = 0;
  let authorUrl: string | undefined;
  for (const raw of comments) {
    if (!isRecord(raw)) continue;
    const topic = userActivityTopic(raw);
    const floor = nodeSeekPositiveId(raw.floor_id ?? raw.floor);
    if (!floor) missingFloorCount++;
    if (!topic) continue;
    const { topicId, title: topicTitle } = topic;
    const excerpt = textExcerptFromPlainText(raw.text || raw.content || raw.markdown || raw.comment || '');
    const topicUrl = safeNodeSeekTopicUrl(topicId, raw.url || `/post-${topicId}-1`);
    authorUrl ??= nodeSeekSpaceUrl(id);
    replies.push({
      source: 'nodeseek',
      id: `${topicId}:${floor || 0}:${excerpt}`,
      topicId,
      topicTitle,
      topicUrl,
      url: topicUrl,
      author: username,
      authorId: id,
      authorUrl,
      ...(avatar ? { authorAvatar: avatar } : {}),
      ...(floor ? { floor } : {}),
      ...(excerpt ? { excerpt } : {})
    });
  }
  const page = userActivityPage(comments.length, replies.length, replyCount, cursorPage);
  return annotateSourceDiagnosticSummary(
    { items: replies, nextCursor: page.nextCursor },
    { ...page.summary, missingFloorCount }
  );
}
