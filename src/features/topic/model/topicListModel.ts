import type { QuotedPostReference, Reply, Source } from '@/domain/forum/models';
import { discourseReplyReadingFloor } from '@/domain/forum/discourseReading';
import type { CompiledForumContentRow } from '@/domain/forum/topicContentSplit';
import type { TopicContentItem, TopicRenderableContentRow } from './topicOpeningPresentation';
import { getReplyKey, type TopicReplyListItem } from './replyListModel';
import { stableTextHash } from './contentIdentity';

export type TopicSelectionItem = Readonly<{
  documentId: 'opening' | 'title';
  rowKey: string;
  selectionToken: string;
}>;

type TopicQuoteSummaryItem = Extract<TopicContentItem, { type: 'quoteSummary' }>;

export type TopicListItem =
  | TopicReplyListItem
  | { type: 'topicHeader'; key: string }
  | { type: 'topicContent'; key: string; content: TopicContentItem }
  | { type: 'topicQuoteSummary'; key: string; content: TopicQuoteSummaryItem; previewVisible: boolean }
  | { type: 'topicQuoteContent'; key: string; content: TopicContentItem; instanceKey: string; source: Source }
  | { type: 'topicAcceptedAnswer'; key: string; content: TopicContentItem[]; preview: boolean; readingFloor?: number }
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

export const ACCEPTED_ANSWER_QUOTE_LIMIT = 3;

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
          ? expandedAnswer?.quotedPosts?.slice(0, ACCEPTED_ANSWER_QUOTE_LIMIT)
          : undefined;
  const references: QuotedPostReference[] = [];
  for (const { reference, author } of quotes ?? []) {
    if (reference.source === 'linuxdo' && (!author?.username || author.label === author.username)) {
      references.push(reference);
    }
  }
  return references;
}

export function topicListReadingFloor(item: TopicListItem): number | undefined {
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
    return item.readingFloor;
  if (item.type === 'reply' || item.type === 'replyContent' || item.type === 'replyQuoteContent')
    return discourseReplyReadingFloor(item.reply);
}

const readingRevisions = new WeakMap<CompiledForumContentRow | TopicContentItem[], string>();
const mediaOnlyRows = new WeakMap<TopicContentItem[], boolean>();

function isMediaOnlyRow(row: CompiledForumContentRow) {
  return row.type === 'video' || row.type === 'imageGallery' || (row.type === 'richText' && !!row.mediaOnly);
}

function topicListBodyRow(item: TopicListItem) {
  return topicListCompiledRow(item) || (item.type === 'reply' ? item.bodyContent : undefined);
}

export function isMediaGroupRow(row: CompiledForumContentRow | null | undefined) {
  return row?.type === 'richText' && row.networkMediaCount - (row.inlineImages ?? 0) > 1 && isMediaOnlyRow(row);
}

export function isTopicMediaGroup(item: TopicListItem | undefined) {
  return isMediaGroupRow(item && topicListBodyRow(item));
}

export function topicListReadingNeedsDisplayedMedia(item: TopicListItem) {
  if (item.type === 'topicAcceptedAnswer') {
    let mediaOnly = mediaOnlyRows.get(item.content);
    if (mediaOnly === undefined) {
      mediaOnly =
        item.content.length > 0 &&
        item.content.every((content) => content.type === 'content' && isMediaOnlyRow(content.row));
      mediaOnlyRows.set(item.content, mediaOnly);
    }
    return mediaOnly;
  }
  const row = topicListBodyRow(item);
  return row ? isMediaOnlyRow(row) : false;
}

// Only layout-relevant content belongs to a reading anchor. The native selection payload
// may change independently and omits image dimensions.
function rowContent(row: CompiledForumContentRow) {
  switch (row.type) {
    case 'richText':
    case 'table':
    case 'video':
      return row.html;
    case 'imageGallery':
      return row.slides;
    case 'codeBlock':
      return [row.variant, row.text];
    case 'disclosureHeader':
      return [row.disclosureKind, row.titleHtml, row.titleLabel, row.hasBody];
    case 'terminalReportHeader':
      return row.tabs.map((tab) => [tab.id, tab.title]);
    case 'poll':
      return [row.poll.title, row.poll.voted, row.poll.closed, row.poll.options.map((o) => [o.id, o.label, o.count])];
    case 'quote':
      return [row.quote.topicTitle, row.quote.author?.label, row.quote.preview];
  }
}

function rowRevision(row: CompiledForumContentRow): string {
  let revision = readingRevisions.get(row);
  if (!revision) {
    const frames = row.ancestorFrames.map((frame) => [frame.kind, frame.part]);
    revision = stableTextHash(JSON.stringify([row.type, row.part, frames, rowContent(row)]));
    readingRevisions.set(row, revision);
  }
  return revision;
}

export function topicListReadingRevision(item: TopicListItem, layout = '') {
  if (item.type === 'topicAcceptedAnswer') {
    if (!item.content.length) return;
    let revision = readingRevisions.get(item.content);
    if (!revision) {
      revision = stableTextHash(
        item.content.flatMap((content) => (content.type === 'accessNotice' ? [] : [rowRevision(content.row)])).join('|')
      );
      readingRevisions.set(item.content, revision);
    }
    return layout + revision;
  }
  const row = topicListBodyRow(item);
  if (row) return layout + rowRevision(row);
}

function isReplyContentRow(item: TopicListItem) {
  return item.type === 'replyContent' || item.type === 'replyQuoteContent' || item.type === 'replySignatureContent';
}

export function topicListCompiledRow(item: TopicListItem): CompiledForumContentRow | null {
  if (item.type === 'topicContent' || item.type === 'topicQuoteContent') {
    return item.content.type === 'accessNotice' ? null : item.content.row;
  }
  if (item.type === 'topicQuoteSummary') return item.content.row;
  if (isReplyContentRow(item)) return item.content;
  return null;
}

export function topicListItemType(item: TopicListItem) {
  if (terminalImagePanelFrame(topicListCompiledRow(item))) return `${item.type}:terminalPanel`;
  if (item.type === 'reply') {
    const body = item.bodyContent?.type;
    const signature = item.signatureContent?.type;
    if (body && signature) return `reply:${body}+${signature}`;
    return body || signature ? `reply:${body || signature}` : item.type;
  }
  if (isReplyContentRow(item)) return `${item.type}:${item.content.type}`;
  if (item.type === 'topicContent' || item.type === 'topicQuoteContent') {
    return item.content.type === 'content'
      ? `${item.type}:${item.content.row.type}`
      : `${item.type}:${item.content.type}`;
  }
  return item.type;
}

export function terminalImagePanelFrame(row?: CompiledForumContentRow | null) {
  const frame = row?.ancestorFrames.at(-1);
  return frame?.kind === 'terminalTab' && frame.imagePanel ? frame : undefined;
}

function terminalImageKey(item: TopicListItem) {
  const frame = terminalImagePanelFrame(topicListCompiledRow(item));
  return frame ? `terminal-image:${topicListContentScope(item)}:${frame.reportSemanticId}` : undefined;
}

// Prepare the next photo only in a report with exactly two single-image pages.
// A code page immediately before the pair may prepare the first one on selection.
export function terminalImagePairs(...lists: readonly TopicListItem[][]) {
  type Row = TopicRenderableContentRow;
  const groups = new Map<string, { photos: Row[]; preceding?: Row }>();
  for (const items of lists) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = terminalImageKey(item);
      if (!key) continue;
      const row = topicListCompiledRow(item);
      if (row?.type !== 'richText') continue;
      const group = groups.get(key);
      if (group) {
        group.photos.push(row);
        continue;
      }
      const previous = items[i - 1];
      const prior = previous && terminalImageKey(previous) === key ? topicListCompiledRow(previous) : null;
      groups.set(key, { photos: [row], preceding: prior?.type === 'codeBlock' ? prior : undefined });
    }
  }
  const pairs = new Map<Row, Row>();
  for (const { photos, preceding } of groups.values()) {
    if (photos.length !== 2) continue;
    pairs.set(photos[0], photos[1]);
    pairs.set(photos[1], photos[0]);
    if (preceding) pairs.set(preceding, photos[0]);
  }
  return pairs;
}

export function projectTopicListItems(items: readonly TopicListItem[], isVisible: (item: TopicListItem) => boolean) {
  const visibleItems: TopicListItem[] = [];
  const selectionItems: TopicSelectionItem[] = [];
  const selectOpeningRow = (rowKey: string, selectionToken: string) => {
    selectionItems.push({ documentId: 'opening', rowKey, selectionToken });
  };
  let networkMediaCount = 0;
  let plannedRowCount = 0;
  for (const candidate of items) {
    if (!isVisible(candidate)) continue;
    // One mounted cell and viewport registration, separate compiled rows and image requests.
    const panelKey = terminalImageKey(candidate);
    const item = panelKey ? { ...candidate, key: panelKey } : candidate;
    visibleItems.push(item);
    if (item.type === 'reply') {
      networkMediaCount += item.networkMediaCount || 0;
      plannedRowCount += item.plannedRowCount || 0;
    } else if (isReplyContentRow(item)) {
      networkMediaCount += item.content.networkMediaCount;
      plannedRowCount += 1;
    } else if (item.type === 'topicAcceptedAnswer') {
      plannedRowCount += item.content.length;
      for (const content of item.content) {
        if (content.type !== 'accessNotice') networkMediaCount += content.row.networkMediaCount;
      }
    } else if (item.type === 'topicQuoteSummary') {
      if (item.previewVisible) selectOpeningRow(item.key, item.content.row.selectionToken);
    } else if ((item.type === 'topicContent' || item.type === 'topicQuoteContent') && item.content.type === 'content') {
      selectOpeningRow(item.key, item.content.row.selectionToken);
      networkMediaCount += item.content.row.networkMediaCount;
      plannedRowCount += 1;
    }
  }
  return {
    items: visibleItems,
    selectionItems,
    mediaPlanStats: { networkMediaCount, plannedRowCount }
  };
}
