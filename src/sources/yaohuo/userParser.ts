import type { UserProfile, UserReplyActivity } from '@/domain/forum/models';
import { sha256Hex } from '@/domain/network/sha256';
import { yaohuoProfileName } from '@/domain/forum/userNavigation';
import {
  absoluteUrl,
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
  const topics = rows.flatMap((row) => {
    const link = row;
    const title = elementText(link);
    const { id: topicId, classId, url: topicUrl } = extractTopicParts(link?.getAttribute('href'));
    if (!topicId || !title || seen.has(topicId)) {
      return [];
    }
    seen.add(topicId);
    const text = elementText(link.closest('.listdata, .line1, .line2, li, .post-item') || link).replace(title, ' ');
    const timeText = yaohuoDisplayTimeText(text);
    const createdAt = parseYaohuoDate(timeText || text);
    return [
      {
        source: 'yaohuo' as const,
        id: topicId,
        title,
        author: displayName,
        authorId: id,
        authorUrl: userUrl(id),
        categoryId: classId,
        category: classId ? categoryNames.get(classId) : undefined,
        url: topicUrl || `${BASE_URL}/bbs-${topicId}.html`,
        createdAt,
        ...(timeText ? { displayTimeText: timeText } : {}),
        ...(levelLabel ? { authorLevelLabel: levelLabel } : {})
      }
    ];
  });
  const result: UserProfile = {
    source: 'yaohuo',
    id,
    username: displayName,
    displayName,
    ...(avatar ? { avatar } : {}),
    ...(levelLabel ? { levelLabel } : {}),
    url: userUrl(id),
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
  const authorPrefix = new RegExp(
    `^(?:${escapedAuthor}|${escapedId})(?=\\s|\\(|#|$)\\s*(?:\\(${escapedId}\\)\\s*)?`,
    'i'
  );
  const modernHeaderAuthorPrefix = new RegExp(
    `^(?:(?:${escapedAuthor}|${escapedId})(?=\\s|\\(|#|$)\\s*(?:\\(${escapedId}\\)\\s*)?|(?:[^#]+?\\s+)?\\(${escapedId}\\)\\s*)`,
    'i'
  );
  const modernRows = root
    .querySelectorAll('div.reply-item')
    .filter(
      (row) =>
        !row.closest('.recommend, .recommended, .related-topics, .bbscontent, .reply-content, .retext, blockquote')
    );
  const legacyRows = modernRows.length ? [] : root.querySelectorAll('div.listdata, div.line1, div.line2');
  const rows = modernRows.length
    ? modernRows
    : (legacyRows.length ? legacyRows : root.querySelectorAll('div')).filter(
        (row) =>
          !row.closest('.recommend, .recommended, .related-topics, .bbscontent, blockquote') &&
          (legacyRows.length || row.children.some((child) => child.matches('a[href]')))
      );
  let candidateCount = 0;
  const replies = rows
    .map((row, index) => {
      if (modernRows.length) {
        const meta = row.children.find((child) => child.matches('.reply-meta'));
        const viewLinks = (meta ?? row)
          .querySelectorAll('a[href*="/bbs-"], a[href*="book_view"]')
          .filter((link) => !link.closest('.reply-content, .retext, blockquote'));
        const viewLink = viewLinks.length === 1 ? viewLinks[0] : undefined;
        if (!viewLink) return null;
        candidateCount++;
        const { id: topicId, classId, url: topicUrl } = extractTopicParts(viewLink.getAttribute('href'));
        if (!topicId) return null;
        const header = row.children.find((child) => child.matches('.reply-item-header'));
        const headerText = elementText(header);
        const explicitUid = headerText.match(/\((\d+)\)/)?.[1];
        if (explicitUid && explicitUid !== id) return null;
        const authorMatch = headerText.match(modernHeaderAuthorPrefix);
        if (!authorMatch) return null;
        const floorMatch = headerText.slice(authorMatch[0].length).match(/^#\s*(\d+)\b/);
        const floorNumber = Number(floorMatch?.[1]);
        const floor = Number.isSafeInteger(floorNumber) && floorNumber > 0 ? floorNumber : undefined;
        const contentNode = row.children.find((child) => child.matches('.reply-content, .retext'));
        const contentText = elementText(contentNode);
        const excerpt = textExcerptFromPlainText(contentText);
        const dateNode = meta?.querySelector('.reply-date');
        const dateText =
          elementText(dateNode) ||
          yaohuoTrailingTimeText(
            forumNodeText(meta ?? row, new Set([viewLink]))
              .replace(/\s+/g, ' ')
              .trim()
          );
        const createdAt = parseYaohuoDate(dateText, now);
        const linkText = elementText(viewLink);
        const topicTitle = !linkText || linkText === '查看' ? '查看原帖' : linkText;
        const replyIdentity = yaohuoActivityId(topicId, floor, dateText, createdAt, contentText, index);
        if (seen.has(replyIdentity)) {
          return null;
        }
        seen.add(replyIdentity);
        return {
          source: 'yaohuo' as const,
          id: replyIdentity,
          topicId,
          topicTitle,
          topicUrl: topicUrl || `${BASE_URL}/bbs-${topicId}.html`,
          url: topicUrl || `${BASE_URL}/bbs-${topicId}.html`,
          author,
          authorId: id,
          authorUrl: userUrl(id),
          categoryId: classId,
          category: classId ? categoryNames.get(classId) : undefined,
          ...(createdAt ? { createdAt } : {}),
          ...(dateText ? { displayTimeText: dateText } : {}),
          ...(floor ? { floor } : {}),
          ...(excerpt ? { excerpt } : {})
        };
      }
      const viewLinks = row.querySelectorAll('a[href*="/bbs-"], a[href*="book_view"]');
      const viewLink = viewLinks.length === 1 ? viewLinks[0] : undefined;
      if (!viewLink) return null;
      candidateCount++;
      const { id: topicId, classId, url: topicUrl } = extractTopicParts(viewLink.getAttribute('href'));
      if (!topicId) {
        return null;
      }
      const linkText = elementText(viewLink);
      const text = forumNodeText(row, new Set([viewLink]))
        .replace(/\s+/g, ' ')
        .trim();
      const dateText = yaohuoTrailingTimeText(text);
      const createdAt = parseYaohuoDate(dateText, now);
      const topicTitle = !linkText || linkText === '查看' ? '查看原帖' : linkText;
      const bodyWithPrefix = dateText ? text.slice(0, -dateText.length) : text;
      const authorMatch = bodyWithPrefix.match(authorPrefix);
      if (!authorMatch) return null;
      const body = bodyWithPrefix.slice(authorMatch?.[0].length ?? 0);
      const floorMatch = authorMatch ? body.match(/^#\s*(\d+)\s*/) : null;
      const floorNumber = Number(floorMatch?.[1]);
      const floor = Number.isSafeInteger(floorNumber) && floorNumber > 0 ? floorNumber : undefined;
      const contentText = body.slice(floorMatch?.[0].length ?? 0).trim();
      const excerpt = textExcerptFromPlainText(contentText);
      const replyIdentity = yaohuoActivityId(topicId, floor, dateText, createdAt, contentText, index);
      if (seen.has(replyIdentity)) {
        return null;
      }
      seen.add(replyIdentity);
      return {
        source: 'yaohuo' as const,
        id: replyIdentity,
        topicId,
        topicTitle,
        topicUrl: topicUrl || `${BASE_URL}/bbs-${topicId}.html`,
        url: topicUrl || `${BASE_URL}/bbs-${topicId}.html`,
        author,
        authorId: id,
        authorUrl: userUrl(id),
        categoryId: classId,
        category: classId ? categoryNames.get(classId) : undefined,
        ...(createdAt ? { createdAt } : {}),
        ...(dateText ? { displayTimeText: dateText } : {}),
        ...(floor ? { floor } : {}),
        ...(excerpt ? { excerpt } : {})
      };
    })
    .filter(Boolean) as UserReplyActivity[];
  const populatedTopicDates = new Set(
    replies.flatMap((reply) =>
      reply.createdAt && (reply.floor || reply.excerpt) ? [`${reply.topicId}:${reply.createdAt}`] : []
    )
  );
  const items = replies.filter(
    (reply) =>
      reply.floor ||
      reply.excerpt ||
      !reply.createdAt ||
      !populatedTopicDates.has(`${reply.topicId}:${reply.createdAt}`)
  );
  return annotateSourceDiagnosticSummary(items, {
    parserVariant: 'html-user-replies',
    candidateCount,
    validCount: items.length,
    droppedCount: Math.max(0, candidateCount - items.length),
    missingFloorCount: items.filter((reply) => !reply.floor).length,
    isExpectedEmpty: candidateCount === 0
  });
}
