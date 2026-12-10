import type { QuotedPostReference, Reply, Source } from '@/domain/forum/models';
import type { CompiledForumContentRow } from '@/domain/forum/topicContentSplit';
import type { TopicContentItem } from './topicOpeningPresentation';
import { getReplyKey, type TopicReplyListItem } from './replyListModel';
import type { TopicSelectionItem } from '../selection/TopicSelectionSurface';
import { stableTextHash } from './contentIdentity';
import { stripHtml } from '@/domain/forum/text';

type TopicQuoteSummaryItem = Extract<TopicContentItem, { type: 'quoteSummary' }>;

export type TopicListItem =
  | TopicReplyListItem
  | { type: 'topicHeader'; key: string }
  | { type: 'topicContent'; key: string; content: TopicContentItem }
  | { type: 'topicQuoteSummary'; key: string; content: TopicQuoteSummaryItem; previewVisible: boolean }
  | { type: 'topicQuoteContent'; key: string; content: TopicContentItem; instanceKey: string; source: Source }
  | { type: 'topicAcceptedAnswer'; key: string; content: TopicContentItem[]; preview: boolean }
  | { type: 'topicPostlude'; key: string };

export function topicListContentScope(item: TopicListItem, purpose: 'body' | 'media' = 'body') {
  if (item.type === 'topicQuoteSummary') return `topic-quote:${item.content.instanceKey}`;
  if (item.type === 'topicQuoteContent') return `topic-quote:${item.instanceKey}`;
  if (item.type === 'topicContent') return 'opening';
  if (item.type === 'replyQuoteSummary') return purpose === 'media' ? `reply-quote:${item.key}` : '';
  if (item.type === 'replyQuoteContent') return `reply-quote:${item.instanceKey}`;
  if (item.type === 'replyContent') return `reply:${getReplyKey(item.reply)}:body`;
  if (item.type === 'replySignatureContent') return `reply:${getReplyKey(item.reply)}:signature`;
  return '';
}

export function topicListItemKey(item: TopicListItem) {
  return item.key;
}

export type TopicViewportFloor = 'opening' | number;

export function topicListViewportFloor(item: TopicListItem): TopicViewportFloor | undefined {
  if ('reply' in item) {
    const { floor } = item.reply;
    return typeof floor === 'number' && Number.isSafeInteger(floor) && floor > 0 ? floor : undefined;
  }
  if (item.type.startsWith('topic')) return 'opening';
}

export function unresolvedLinuxDoAuthorReferences(
  item: TopicListItem,
  topicId: string,
  expandedAnswer?: Reply
): QuotedPostReference[] {
  if ('reply' in item && (item.reply.hidden || item.reply.systemAction)) return [];
  if (item.type === 'reply' || item.type === 'replyStart') {
    const target = item.reply.replyTarget;
    return target?.floor && (!target.author?.name || target.author.name === target.author.username)
      ? [{ source: 'linuxdo', topicId, postNumber: target.floor }]
      : [];
  }
  const quotes =
    item.type === 'replyQuoteSummary'
      ? [item.quote]
      : item.type === 'topicQuoteSummary'
        ? [item.content.quote]
        : item.type === 'topicAcceptedAnswer'
          ? expandedAnswer?.quotedPosts?.slice(0, 3)
          : undefined;
  return (quotes ?? []).flatMap(({ reference, author }) =>
    reference.source === 'linuxdo' && (!author?.username || author.label === author.username) ? [reference] : []
  );
}

export function topicListReadingFloor(item: TopicListItem, acceptedFloor?: number): number | undefined {
  if (
    (item.type === 'topicContent' || item.type === 'topicQuoteContent') &&
    (item.content.type === 'content' || item.content.type === 'poll')
  )
    return 1;
  if (
    item.type === 'topicAcceptedAnswer' &&
    !item.preview &&
    item.content.some((content) => content.type !== 'accessNotice')
  )
    return acceptedFloor;
  if (item.type === 'reply' || item.type === 'replyContent' || item.type === 'replyQuoteContent') {
    if (item.reply.hidden || item.reply.systemAction || item.reply.postType === 4) return;
    return item.reply.floor;
  }
}

const readingRevisions = new WeakMap<CompiledForumContentRow | TopicContentItem[], string>();
const mediaOnlyRows = new WeakMap<CompiledForumContentRow | TopicContentItem[], boolean>();

function rowNeedsDisplayedMedia(row: CompiledForumContentRow) {
  let mediaOnly = mediaOnlyRows.get(row);
  if (mediaOnly === undefined) {
    mediaOnly =
      row.type === 'video' ||
      row.type === 'imageGallery' ||
      (row.type === 'richText' && !stripHtml(row.html, { imageLabels: false }).trim());
    mediaOnlyRows.set(row, mediaOnly);
  }
  return mediaOnly;
}

export function topicListReadingNeedsDisplayedMedia(item: TopicListItem) {
  if (item.type === 'topicAcceptedAnswer') {
    let mediaOnly = mediaOnlyRows.get(item.content);
    if (mediaOnly === undefined) {
      mediaOnly =
        item.content.length > 0 &&
        item.content.every((content) => content.type === 'content' && rowNeedsDisplayedMedia(content.row));
      mediaOnlyRows.set(item.content, mediaOnly);
    }
    return mediaOnly;
  }
  const row = topicListCompiledRow(item) || (item.type === 'reply' ? item.bodyContent : undefined);
  return row ? rowNeedsDisplayedMedia(row) : false;
}

export function topicListReadingRevision(item: TopicListItem) {
  if (item.type === 'topicAcceptedAnswer') {
    if (!item.content.length) return;
    let revision = readingRevisions.get(item.content);
    if (!revision) {
      revision = stableTextHash(
        JSON.stringify(
          item.content.flatMap((content) => (content.type === 'accessNotice' ? [] : [content.row.selectionToken]))
        )
      );
      readingRevisions.set(item.content, revision);
    }
    return revision;
  }
  const row = topicListCompiledRow(item) || (item.type === 'reply' ? item.bodyContent : undefined);
  if (!row) return;
  let revision = readingRevisions.get(row);
  if (!revision) {
    revision = stableTextHash(row.selectionToken);
    readingRevisions.set(row, revision);
  }
  return revision;
}

export function topicListCompiledRow(item: TopicListItem): CompiledForumContentRow | null {
  if (item.type === 'topicContent' || item.type === 'topicQuoteContent') {
    return item.content.type === 'accessNotice' ? null : item.content.row;
  }
  if (item.type === 'topicQuoteSummary') return item.content.row;
  if (item.type === 'replyContent' || item.type === 'replyQuoteContent') return item.content;
  if (item.type === 'replySignatureContent') return item.content;
  return null;
}

export function topicListItemType(item: TopicListItem) {
  if (item.type === 'reply') {
    const contentTypes = [item.bodyContent?.type, item.signatureContent?.type].filter(Boolean);
    return contentTypes.length ? `${item.type}:${contentTypes.join('+')}` : item.type;
  }
  if (item.type === 'replyQuoteContent') return `${item.type}:${item.content.type}`;
  if (item.type === 'replyContent') return `${item.type}:${item.content.type}`;
  if (item.type === 'replySignatureContent') return `${item.type}:${item.content.type}`;
  if (item.type === 'topicContent' || item.type === 'topicQuoteContent') {
    return item.content.type === 'content'
      ? `${item.type}:${item.content.row.type}`
      : `${item.type}:${item.content.type}`;
  }
  return item.type;
}

export function projectTopicListItems(items: readonly TopicListItem[], isVisible: (item: TopicListItem) => boolean) {
  const visibleItems: TopicListItem[] = [];
  const selectionItems: TopicSelectionItem[] = [];
  const selectionRowKeys = new Set<string>();
  let networkMediaCount = 0;
  let plannedRowCount = 0;
  for (const item of items) {
    if (!isVisible(item)) continue;
    visibleItems.push(item);
    const selectionRow =
      item.type === 'topicQuoteSummary'
        ? item.previewVisible && item.content.quote.preview
          ? item.content.row
          : undefined
        : (item.type === 'topicContent' || item.type === 'topicQuoteContent') && item.content.type === 'content'
          ? item.content.row
          : undefined;
    if (selectionRow) {
      selectionItems.push({ documentId: 'opening', rowKey: item.key, selectionToken: selectionRow.selectionToken });
      selectionRowKeys.add(item.key);
    }
    if (item.type === 'reply') {
      networkMediaCount += item.networkMediaCount || 0;
      plannedRowCount += item.plannedRowCount || 0;
      continue;
    }
    if (item.type === 'replySignatureContent') {
      networkMediaCount += item.content.networkMediaCount;
      plannedRowCount += 1;
      continue;
    }
    if (item.type === 'replyContent' || item.type === 'replyQuoteContent') {
      networkMediaCount += item.content.networkMediaCount;
      plannedRowCount += 1;
      continue;
    }
    if (item.type === 'topicAcceptedAnswer') {
      for (const content of item.content) {
        if (content.type !== 'accessNotice') networkMediaCount += content.row.networkMediaCount;
        plannedRowCount += 1;
      }
      continue;
    }
    if (item.type === 'topicContent' || item.type === 'topicQuoteContent') {
      if (item.content.type === 'content') {
        networkMediaCount += item.content.row.networkMediaCount;
        plannedRowCount += 1;
      }
    }
  }
  return {
    items: visibleItems,
    selectionItems,
    selectionRowKeys,
    mediaPlanStats: { networkMediaCount, plannedRowCount }
  };
}
