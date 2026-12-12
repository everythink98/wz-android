import type { QuotedPostMetadata, QuotedPostReference, Reply, Source } from '@/domain/forum/models';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import { replyKey } from '@/domain/forum/feed';
import {
  canCoalesceForumContentRows,
  requirePreparedForumContent,
  type CompiledForumContent,
  type CompiledForumContentRow
} from '@/domain/forum/topicContentSplit';
import { quotedPostsForSource, replyForQuotedPost, replyQuotedPostInstanceKey } from '@/domain/forum/quotedPosts';
import { stableTextHash } from './contentIdentity';
import { requireReplyContentPlans } from './topicDerivedData';

type ReplyQuoteContent = Exclude<CompiledForumContentRow, { type: 'quote' }>;
export type ReplyRenderableContent = Exclude<ReplyQuoteContent, { type: 'poll' }>;

export type TopicReplyListItem =
  | { type: 'replyControls'; key: string }
  | { type: 'replyWindowStart'; key: string }
  | { type: 'emptyReplies'; key: string }
  | ReplyRow;

export type ReplyRow =
  | {
      type: 'reply';
      key: string;
      reply: Reply;
      replyFloor: number;
      bodyContent?: ReplyRenderableContent;
      networkMediaCount?: number;
      plannedRowCount?: number;
      signatureContent?: ReplyRenderableContent;
    }
  | { type: 'replyStart'; key: string; reply: Reply; replyFloor: number }
  | {
      type: 'replyQuoteSummary';
      key: string;
      reply: Reply;
      replyFloor: number;
      quote: QuotedPostMetadata;
      quotedReply?: Reply;
      expanded: boolean;
      loading: boolean;
      hasContent: boolean;
    }
  | {
      type: 'replyQuoteContent';
      key: string;
      contentToken: string;
      reply: Reply;
      replyFloor: number;
      instanceKey: string;
      measureForMaterialization: boolean;
      reference: QuotedPostReference;
      content: ReplyQuoteContent;
      first: boolean;
      last: boolean;
    }
  | {
      type: 'replyContent';
      key: string;
      reply: Reply;
      replyFloor: number;
      content: ReplyQuoteContent;
      first: boolean;
      last: boolean;
    }
  | {
      type: 'replySignatureContent';
      key: string;
      reply: Reply;
      replyFloor: number;
      content: ReplyRenderableContent;
      first: boolean;
      last: boolean;
    }
  | { type: 'replyEnd'; key: string; reply: Reply; replyFloor: number };

export type ReplyQuoteState = {
  expandedQuotes: Record<string, boolean>;
  loadedQuotedReplies: Record<string, Reply>;
  loadingQuotedFloors: Record<string, boolean>;
  repliesByFloor: Map<number, Reply>;
};

export const getReplyKey = replyKey;

type ReplyBodyRow = { content: ReplyQuoteContent; key: string };
type QuotedPostContentEntry = { source: Source; rows: ReplyBodyRow[]; token: string };
const quotedPostContentCache = new WeakMap<Reply, QuotedPostContentEntry>();

type QuoteSlot = { type: 'quote'; key: string; quote: QuotedPostMetadata };
type PlannedReplyRow = Exclude<ReplyRow, { type: 'replyQuoteSummary' | 'replyQuoteContent' }> | QuoteSlot;

// The gallery covers every loaded reply. Only replies matching the filter need layout rows.
type ReplyContent = {
  source: Source;
  body: CompiledForumContent;
  signature: CompiledForumContent;
  quotes?: QuoteSlot[];
  previewWithReadingOrigin?: { topicId: string; floor: number; descriptors: readonly ForumImagePreviewDescriptor[] };
};
const replyContentCache = new WeakMap<Reply, ReplyContent>();

function replyContent(reply: Reply, source: Source): ReplyContent {
  const cached = replyContentCache.get(reply);
  if (cached?.source === source) return cached;
  const { body, signature } = requireReplyContentPlans(reply, source);
  const entry = { source, body, signature };
  replyContentCache.set(reply, entry);
  return entry;
}

// Only the source and owning reply decide which excerpts exist and how duplicate references are numbered.
export function replyQuoteSlots(reply: Reply, source: Source | undefined): readonly QuoteSlot[] {
  const entry = replyContentCache.get(reply);
  const content = entry?.source === source ? entry : undefined;
  if (content?.quotes) return content.quotes;
  const replyKey = getReplyKey(reply);
  const slots = quotedPostsForSource(reply, source).map<QuoteSlot>((quote) => ({
    type: 'quote',
    key: replyQuotedPostInstanceKey(replyKey, quote.reference, quote.occurrence),
    quote
  }));
  if (content) content.quotes = slots;
  return slots;
}

function replyBodyRows(body: CompiledForumContent | undefined) {
  const bodyRows: ReplyBodyRow[] = [];
  const inlineQuoteOffsets: number[] = [];
  for (const row of body?.rows ?? []) {
    if (row.type === 'quote') {
      inlineQuoteOffsets.push(bodyRows.length);
      continue;
    }
    const key =
      row.type === 'poll'
        ? `poll:${row.keySuffix}:${row.poll.name || row.poll.id || stableTextHash(JSON.stringify(row.poll))}`
        : `${row.type}:${row.semanticId}:${row.segmentIndex}`;
    bodyRows.push({ content: row, key });
  }
  return { bodyRows, inlineQuoteOffsets };
}

// A reply owns its row order and keys. Only the quote slots depend on the current window and expansion state.
function planReplyRows(reply: Reply, source: Source | undefined): PlannedReplyRow[] {
  const content = !reply.systemAction && source ? replyContent(reply, source) : undefined;
  const key = getReplyKey(reply);
  const replyFloor = reply.floor ?? 0;
  const quotes = !reply.systemAction && reply.quotedPosts?.length ? replyQuoteSlots(reply, source) : [];
  const { bodyRows, inlineQuoteOffsets } = replyBodyRows(content?.body);
  const signature = content?.signature.rows.filter((row) => row.type !== 'poll' && row.type !== 'quote') ?? [];
  const bodyContent = bodyRows[0]?.content;
  if (
    !quotes.length &&
    bodyRows.length <= 1 &&
    signature.length <= 1 &&
    bodyContent?.type !== 'poll' &&
    (!content ||
      canCoalesceForumContentRows([content.body.materializationBudget, content.signature.materializationBudget]))
  ) {
    const signatureContent = signature[0];
    return [
      {
        type: 'reply',
        key,
        reply,
        replyFloor,
        bodyContent,
        networkMediaCount: (bodyContent?.networkMediaCount ?? 0) + (signatureContent?.networkMediaCount ?? 0),
        plannedRowCount: bodyRows.length + signature.length,
        signatureContent
      }
    ];
  }

  const rows: PlannedReplyRow[] = [{ type: 'replyStart', key, reply, replyFloor }];
  let bodyIndex = 0;
  const appendBodyUntil = (end: number) => {
    while (bodyIndex < end) {
      const item = bodyRows[bodyIndex];
      rows.push({
        type: 'replyContent',
        key: `${key}:body:${item.key}`,
        reply,
        replyFloor,
        content: item.content,
        first: bodyIndex === 0,
        last: bodyIndex === bodyRows.length - 1
      });
      bodyIndex++;
    }
  };
  quotes.forEach((slot, index) => {
    appendBodyUntil(inlineQuoteOffsets[index] ?? 0);
    rows.push(slot);
  });
  appendBodyUntil(bodyRows.length);
  signature.forEach((row, index) => {
    rows.push({
      type: 'replySignatureContent',
      key: `${key}:signature:${row.type}:${row.semanticId}:${row.segmentIndex}`,
      reply,
      replyFloor,
      content: row,
      first: index === 0,
      last: index === signature.length - 1
    });
  });
  rows.push({ type: 'replyEnd', key: `${key}:body`, reply, replyFloor });
  return rows;
}

export function imagePreviewDescriptorsForReplies(replies: readonly Reply[], source: Source, topicId?: string) {
  return replies.flatMap((reply) => {
    const content = replyContent(reply, source);
    const floor = reply.floor;
    const cached = content.previewWithReadingOrigin;
    if (cached && cached.topicId === topicId && cached.floor === floor) return cached.descriptors;
    const { body, signature } = content;
    const images = signature.previewImages.length
      ? body.previewImages.concat(signature.previewImages)
      : body.previewImages;
    if (!images.length || source !== 'linuxdo' || !topicId || !floor) return images;
    const descriptors = images.map((descriptor) => ({
      ...descriptor,
      readingOrigin: { topicId, floor }
    }));
    content.previewWithReadingOrigin = { topicId, floor, descriptors };
    return descriptors;
  });
}

function quotedPostContent(reply: Reply, source: Source): QuotedPostContentEntry {
  const cached = quotedPostContentCache.get(reply);
  if (cached?.source === source) return cached;
  const body = requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
    polls: reply.polls,
    role: 'quoted-reply',
    source
  });
  const { bodyRows: rows } = replyBodyRows(body);
  const entry = {
    source,
    rows,
    token: `${source}:${reply.contentHtml.length}:${rows.map((item) => item.key).join('|')}`
  };
  quotedPostContentCache.set(reply, entry);
  return entry;
}

type ReplyListOptions = ReplyQuoteState & {
  materializeAllQuotes?: boolean;
  primedQuoteContentTokens?: ReadonlyMap<string, string>;
  replies: Reply[];
  source: Source | undefined;
  topicId: string | undefined;
};

function appendQuoteRows(rows: ReplyRow[], reply: Reply, { key, quote }: QuoteSlot, options: ReplyListOptions) {
  const { source, topicId, expandedQuotes, loadingQuotedFloors, repliesByFloor, loadedQuotedReplies } = options;
  const replyFloor = reply.floor ?? 0;
  const expanded = Boolean(expandedQuotes[key]);
  const quotedReply = replyForQuotedPost(quote.reference, source, topicId, repliesByFloor, loadedQuotedReplies);
  const entry =
    expanded && quotedReply?.preparedContent ? quotedPostContent(quotedReply, quote.reference.source) : undefined;
  rows.push({
    type: 'replyQuoteSummary',
    key,
    reply,
    replyFloor,
    quote,
    quotedReply,
    expanded,
    loading: Boolean(loadingQuotedFloors[key]),
    hasContent: Boolean(entry?.rows.length)
  });
  if (!entry) return;

  const { token, rows: content } = entry;
  const fullyMaterialized =
    options.materializeAllQuotes || content.length <= 2 || options.primedQuoteContentTokens?.get(key) === token;
  const visibleCount = fullyMaterialized ? content.length : 2;
  for (let index = 0; index < visibleCount; index++) {
    const item = content[index];
    rows.push({
      type: 'replyQuoteContent',
      key: `${key}:body:${item.key}`,
      contentToken: token,
      reply,
      replyFloor,
      instanceKey: key,
      measureForMaterialization: !fullyMaterialized,
      reference: quote.reference,
      content: item.content,
      first: index === 0,
      last: index === content.length - 1
    });
  }
}

// Retain static rows only for the current display list. A gallery or query cache
// can keep the original replies long after the user has filtered them out.
export function createReplyListProjector() {
  let previous: { source?: Source; replies: Reply[]; plans: Map<Reply, PlannedReplyRow[]> } | undefined;
  return (options: ReplyListOptions) => {
    const { source, replies } = options;
    const cached = previous?.source === source ? previous : undefined;
    const plans = cached?.replies === replies ? cached.plans : new Map<Reply, PlannedReplyRow[]>();
    const rows = buildVirtualizedReplyItems(options, (reply) => {
      const plan = cached?.plans.get(reply) ?? planReplyRows(reply, source);
      if (plans !== cached?.plans) plans.set(reply, plan);
      return plan;
    });
    previous = { source, replies, plans };
    return rows;
  };
}

export function buildVirtualizedReplyItems(options: ReplyListOptions, getPlan = planReplyRows): ReplyRow[] {
  const rows: ReplyRow[] = [];
  for (const reply of options.replies) {
    for (const row of getPlan(reply, options.source)) {
      if (row.type === 'quote') appendQuoteRows(rows, reply, row, options);
      else rows.push(row);
    }
  }
  return rows;
}

export function topicListItemSpacing(leading: TopicReplyListItem, trailing: TopicReplyListItem) {
  if (leading.type === 'replyStart' && (trailing.type === 'replyQuoteSummary' || trailing.type === 'replyContent'))
    return 8;
  if (leading.type === 'replyQuoteSummary') {
    if (leading.hasContent && trailing.type === 'replyQuoteContent') return 0;
    if (trailing.type === 'replyQuoteSummary') return 12;
    if (trailing.type === 'replyEnd') return 8;
  }
  if (leading.type === 'replyQuoteContent') {
    if (trailing.type === 'replyQuoteContent') return 0;
    if (trailing.type === 'replyContent' || trailing.type === 'replySignatureContent') return 0;
    if (trailing.type === 'replyQuoteSummary') return 12;
    if (trailing.type === 'replyEnd') return 8;
  }
  if (leading.type === 'replyContent') {
    if (trailing.type === 'replyContent' || trailing.type === 'replySignatureContent') return 0;
    if (trailing.type === 'replyEnd') return 8;
  }
  if (leading.type === 'replySignatureContent') {
    if (trailing.type === 'replySignatureContent') return 0;
    if (trailing.type === 'replyEnd') return 8;
  }
  return 10;
}

export function buildReplyListItems({
  canShowReplies,
  showWindowStart = false,
  replyItems,
  topicShowsAccessNotice
}: {
  canShowReplies: boolean;
  showWindowStart?: boolean;
  replyItems: TopicReplyListItem[];
  topicShowsAccessNotice: boolean;
}): TopicReplyListItem[] {
  if (!canShowReplies || topicShowsAccessNotice) return [];
  return [
    { type: 'replyControls', key: 'reply-controls' },
    ...(showWindowStart ? ([{ type: 'replyWindowStart', key: 'reply-window-start' }] as const) : []),
    ...(replyItems.length
      ? replyItems
      : ([{ type: 'emptyReplies', key: 'empty-replies' }] satisfies TopicReplyListItem[]))
  ];
}
