import type { Topic, UserProfile, UserReplyActivity } from '@/domain/forum/models';
import { sha256Hex } from '@/domain/network/sha256';
import { yaohuoProfileName } from '@/domain/forum/userNavigation';
import {
  absoluteUrl,
  createClosestElementLookup,
  elementText,
  forumNodeText,
  parseHtml,
  sortTopicsByCreatedAt,
  textExcerptFromPlainText
} from '@/domain/forum/html';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  YAOHUO_BASE_URL as BASE_URL,
  extractYaohuoTopicParts as extractTopicParts,
  yaohuoUserUrl as userUrl
} from './protocol';
import {
  categoryNames,
  currentYaohuoClock,
  parseYaohuoDate,
  profileStats,
  yaohuoFallbackProfileName,
  yaohuoDisplayTimeText,
  yaohuoTrailingTimeText,
  yaohuoProfileLevelLabel
} from './normalization';

export function parseYaohuoUserProfileDocument(
  root: ReturnType<typeof parseHtml>,
  { id, username }: { id: string; username?: string }
): UserProfile {
  const visibleText = elementText(root);
  const displayName =
    yaohuoProfileName(elementText(root.querySelector('.uinfo-nickname'))) ||
    yaohuoProfileName(elementText(root.querySelector('.username, .user-name'))) ||
    yaohuoFallbackProfileName(visibleText.match(/(?:昵称|用户名)\s*[:：]\s*([^\s<]+)/)?.[1]) ||
    yaohuoFallbackProfileName(elementText(root.querySelector('h1'))) ||
    username ||
    id;
  const levelLabel = yaohuoProfileLevelLabel(visibleText);
  const avatar = absoluteUrl(root.querySelector('img.uinfo-avatar-img')?.getAttribute('src'), BASE_URL);
  const stats = profileStats(root, visibleText);
  const seen = new Set<string>();
  const rows = root.querySelectorAll(
    '.uinfo-topics a[href], .uinfo-posts a[href], [data-activity="topics"] a[href], .user-topic-list a[href]'
  );
  const topics: Topic[] = [];
  const authorUrl = userUrl(id);
  const topicRow = createClosestElementLookup('.listdata, .line1, .line2, li, .post-item');
  let previousRow: typeof root | undefined;
  let rowText = '';
  for (const link of rows) {
    const title = elementText(link);
    const { id: topicId, classId, url: topicUrl } = extractTopicParts(link.getAttribute('href'));
    if (!topicId || !title || seen.has(topicId)) continue;
    seen.add(topicId);
    const row = topicRow(link) || link;
    if (row !== previousRow) {
      rowText = row === link ? title : elementText(row);
      previousRow = row;
    }
    const text = rowText.replace(title, ' ');
    const timeText = yaohuoDisplayTimeText(text);
    const createdAt = parseYaohuoDate(timeText || text);
    topics.push({
      source: 'yaohuo',
      id: topicId,
      title,
      author: displayName,
      authorId: id,
      authorUrl,
      categoryId: classId,
      category: classId ? categoryNames.get(classId) : undefined,
      url: topicUrl || `${BASE_URL}/bbs-${topicId}.html`,
      createdAt,
      ...(timeText ? { displayTimeText: timeText } : {}),
      ...(levelLabel ? { authorLevelLabel: levelLabel } : {})
    });
  }
  const result: UserProfile = {
    source: 'yaohuo',
    id,
    username: displayName,
    displayName,
    ...(avatar ? { avatar } : {}),
    ...(levelLabel ? { levelLabel } : {}),
    url: authorUrl,
    ...stats,
    topics: sortTopicsByCreatedAt(topics).slice(0, 30)
  };
  const hasProfileSurface =
    /昵称|用户名|发帖|回帖|等级|注册/.test(visibleText) ||
    Boolean(root.querySelector('.uinfo-nickname, .username, .user-name, h1')) ||
    result.topics.length > 0;
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'html-user',
    candidateCount: 1 + topics.length,
    validCount: (hasProfileSurface ? 1 : 0) + result.topics.length,
    droppedCount: Math.max(0, topics.length - result.topics.length) + (hasProfileSurface ? 0 : 1),
    partialErrorCount: 0,
    isParseEmpty: !hasProfileSurface && result.topics.length === 0
  });
}

function yaohuoActivityId(
  topicId: string,
  floor: number | undefined,
  dateText: string,
  createdAt: string,
  content: string,
  index: number
) {
  if (floor) return `${topicId}:${floor}`;
  if (!dateText && !content) return `${topicId}:row:${index}`;
  const time = /^(?:刚刚|刚才|\d+\s*(?:分钟|小时|天)前)$/.test(dateText) ? dateText : createdAt || dateText;
  return JSON.stringify([topicId, time, sha256Hex(content)]);
}

export function parseYaohuoUserRepliesDocument(
  root: ReturnType<typeof parseHtml>,
  { id, username }: { id: string; username?: string }
): UserReplyActivity[] {
  const now = currentYaohuoClock();
  const author = username || id;
  const seen = new Set<string>();
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedAuthor = author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const excludedSection = createClosestElementLookup(
    '.recommend, .recommended, .related-topics, .bbscontent, blockquote'
  );
  const replyBody = createClosestElementLookup('.reply-content, .retext, blockquote');
  const modernRows = root.querySelectorAll('div.reply-item').filter((row) => !excludedSection(row) && !replyBody(row));
  const legacyRows = modernRows.length ? [] : root.querySelectorAll('div.listdata, div.line1, div.line2');
  const rows = modernRows.length
    ? modernRows
    : (legacyRows.length ? legacyRows : root.querySelectorAll('div')).filter(
        (row) => !excludedSection(row) && (legacyRows.length || row.children.some((child) => child.matches('a[href]')))
      );
  let candidateCount = 0;
  const replies: UserReplyActivity[] = [];
  const modern = modernRows.length > 0;
  const namedAuthor = `(?:${escapedAuthor}|${escapedId})(?=\\s|\\(|#|$)\\s*(?:\\(${escapedId}\\)\\s*)?`;
  const authorPrefix = new RegExp(
    modern ? `^(?:${namedAuthor}|(?:[^#]+?\\s+)?\\(${escapedId}\\)\\s*)` : `^${namedAuthor}`,
    'i'
  );
  const populatedTopicDates = new Set<string>();
  let authorUrl: string | undefined;
  for (const [index, row] of rows.entries()) {
    const children = modern ? row.children : undefined;
    const meta = children?.find((child) => child.matches('.reply-meta'));
    const links = (meta ?? row).querySelectorAll('a[href*="/bbs-"], a[href*="book_view"]');
    const viewLinks = modern ? links.filter((link) => !replyBody(link)) : links;
    if (viewLinks.length !== 1) continue;
    candidateCount++;
    const [viewLink] = viewLinks;
    const { id: topicId, classId, url } = extractTopicParts(viewLink.getAttribute('href'));
    if (!topicId) continue;

    const textWithoutLink = () =>
      forumNodeText(meta ?? row, new Set([viewLink]))
        .replace(/\s+/g, ' ')
        .trim();
    let dateText: string;
    let floorNumber: number;
    let contentText: string;
    if (children) {
      const header = elementText(children.find((child) => child.matches('.reply-item-header')));
      const explicitUid = header.match(/\((\d+)\)/)?.[1];
      if (explicitUid && explicitUid !== id) continue;
      const authorMatch = header.match(authorPrefix);
      if (!authorMatch) continue;
      floorNumber = Number(header.slice(authorMatch[0].length).match(/^#\s*(\d+)\b/)?.[1]);
      contentText = elementText(children.find((child) => child.matches('.reply-content, .retext')));
      dateText = elementText(meta?.querySelector('.reply-date')) || yaohuoTrailingTimeText(textWithoutLink());
    } else {
      const text = textWithoutLink();
      dateText = yaohuoTrailingTimeText(text);
      const bodyWithPrefix = dateText ? text.slice(0, -dateText.length) : text;
      const authorMatch = bodyWithPrefix.match(authorPrefix);
      if (!authorMatch) continue;
      const body = bodyWithPrefix.slice(authorMatch[0].length);
      const floorMatch = body.match(/^#\s*(\d+)\s*/);
      floorNumber = Number(floorMatch?.[1]);
      contentText = body.slice(floorMatch?.[0].length ?? 0).trim();
    }

    const floor = Number.isSafeInteger(floorNumber) && floorNumber > 0 ? floorNumber : undefined;
    const createdAt = parseYaohuoDate(dateText, now);
    const replyIdentity = yaohuoActivityId(topicId, floor, dateText, createdAt, contentText, index);
    if (seen.has(replyIdentity)) continue;
    seen.add(replyIdentity);
    const linkText = elementText(viewLink);
    const topicUrl = url || `${BASE_URL}/bbs-${topicId}.html`;
    const excerpt = textExcerptFromPlainText(contentText);
    if (createdAt && (floor || excerpt)) populatedTopicDates.add(`${topicId}:${createdAt}`);
    authorUrl ??= userUrl(id);
    replies.push({
      source: 'yaohuo',
      id: replyIdentity,
      topicId,
      topicTitle: !linkText || linkText === '查看' ? '查看原帖' : linkText,
      topicUrl,
      url: topicUrl,
      author,
      authorId: id,
      authorUrl,
      categoryId: classId,
      category: classId ? categoryNames.get(classId) : undefined,
      ...(createdAt ? { createdAt } : {}),
      ...(dateText ? { displayTimeText: dateText } : {}),
      ...(floor ? { floor } : {}),
      ...(excerpt ? { excerpt } : {})
    });
  }
  // A populated reply can follow the empty row it supersedes.
  let missingFloorCount = 0;
  const items = replies.filter((reply) => {
    if (
      !reply.floor &&
      !reply.excerpt &&
      reply.createdAt &&
      populatedTopicDates.has(`${reply.topicId}:${reply.createdAt}`)
    )
      return false;
    if (!reply.floor) missingFloorCount++;
    return true;
  });
  return annotateSourceDiagnosticSummary(items, {
    parserVariant: 'html-user-replies',
    candidateCount,
    validCount: items.length,
    droppedCount: Math.max(0, candidateCount - items.length),
    missingFloorCount,
    isExpectedEmpty: candidateCount === 0
  });
}
