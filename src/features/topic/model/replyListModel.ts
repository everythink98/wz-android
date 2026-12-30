import type { QuotedPostMetadata, QuotedPostReference, Reply, Source } from '@/domain/forum/models';
import { discourseReplyReadingFloor } from '@/domain/forum/discourseReading';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import { replyKey } from '@/domain/forum/feed';
import { stripHtml } from '@/domain/forum/text';
import {
  canCoalesceForumContentRows,
  forumSelectionPlainText,
  requirePreparedForumContent,
  type CompiledForumContent,
  type CompiledForumContentRow
} from '@/domain/forum/topicContentSplit';
import {
  quotedPostReferenceKey,
  quotedPostsForSource,
  replyForQuotedPost,
  replyQuotedPostInstanceKey
} from '@/domain/forum/quotedPosts';
import { stableTextHash } from './contentIdentity';

type ReplyQuoteContent = Exclude<CompiledForumContentRow, { type: 'quote' }>;
export type ReplyRenderableContent = Exclude<ReplyQuoteContent, { type: 'poll' }>;

export type TopicReplyListItem =
  | { type: 'replyControls'; key: string }
  | { type: 'replyWindowStart'; key: string }
  | { type: 'emptyReplies'; key: string }
  | ReplyRow;

type ReplyRowBase = { key: string; reply: Reply; replyFloor: number };
type ReplySegment = { first: boolean; last: boolean };

export type ReplyRow = ReplyRowBase &
  (
    | {
        type: 'reply';
        bodyContent?: ReplyRenderableContent;
        networkMediaCount?: number;
        plannedRowCount?: number;
        signatureContent?: ReplyRenderableContent;
      }
    | { type: 'replyStart' }
    | {
        type: 'replyQuoteSummary';
        quote: QuotedPostMetadata;
        quotedReply?: Reply;
        expanded: boolean;
        loading: boolean;
        hasContent: boolean;
      }
    | (ReplySegment & {
        type: 'replyQuoteContent';
        contentToken: string;
        instanceKey: string;
        measureForMaterialization: boolean;
        reference: QuotedPostReference;
        content: ReplyQuoteContent;
      })
    | (ReplySegment & { type: 'replyContent'; content: ReplyQuoteContent })
    | (ReplySegment & { type: 'replySignatureContent'; content: ReplyRenderableContent })
    | { type: 'replyEnd' }
  );

export type ReplyQuoteState = {
  expandedQuotes: Record<string, boolean>;
  loadedQuotedReplies: Record<string, Reply>;
  loadingQuotedFloors: Record<string, boolean>;
  repliesByFloor: Map<number, Reply>;
};

// 同一楼层共用请求，展开意图属于每一处摘录。只预取作者时不占用展开按钮。
export function quoteSummary(
  instanceKey: string,
  reference: QuotedPostReference,
  { expandedQuotes, loadedQuotedReplies, loadingQuotedFloors, repliesByFloor }: ReplyQuoteState,
  source: Source | undefined,
  topicId: string | undefined
) {
  const expanded = Boolean(expandedQuotes[instanceKey]);
  const quotedReply = replyForQuotedPost(reference, source, topicId, repliesByFloor, loadedQuotedReplies);
  const loading =
    expanded && !quotedReply?.preparedContent && Boolean(loadingQuotedFloors[quotedPostReferenceKey(reference)]);
  return { expanded, quotedReply, loading };
}

export const getReplyKey = replyKey;

type ReplyBodyRow = { content: ReplyQuoteContent; key: string };

type QuoteSlot = { type: 'quote'; key: string; quote: QuotedPostMetadata };
type PlannedReplyRow = Exclude<ReplyRow, { type: 'replyQuoteSummary' | 'replyQuoteContent' }> | QuoteSlot;

// The gallery covers every loaded reply. Only replies matching the filter need layout rows.
type ReplyContent = {
  body: CompiledForumContent;
  signature: CompiledForumContent;
  quotes?: readonly QuoteSlot[];
  previewWithReadingOrigin?: { topicId: string; floor: number; descriptors: readonly ForumImagePreviewDescriptor[] };
};
type ReplyRevision = {
  inputs: readonly unknown[];
  display?: ReplyContent;
  quotation?: { rows: ReplyBodyRow[]; token: string };
};
const revisions = new WeakMap<Reply, ReplyRevision>();

function revisionFor(reply: Reply, source: Source): ReplyRevision {
  const inputs = [
    source,
    getReplyKey(reply),
    reply.floor,
    reply.preparedContent?.contentPlanKey,
    reply.contentHtml,
    reply.preparedSignature?.contentPlanKey,
    reply.signatureHtml,
    reply.polls,
    reply.quotedPosts
  ];
  const current = revisions.get(reply);
  if (current && inputs.every((item, index) => item === current.inputs[index])) return current;
  const next = { inputs };
  revisions.set(reply, next);
  return next;
}

function replyContent(reply: Reply, source: Source): ReplyContent {
  return (revisionFor(reply, source).display ??= {
    body: requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
      polls: reply.polls,
      role: 'reply',
      source
    }),
    signature: requirePreparedForumContent(reply.preparedSignature, reply.signatureHtml, { role: 'signature', source })
  });
}

export function replyQuoteSlots(reply: Reply, source: Source | undefined): readonly QuoteSlot[] {
  return quoteSlots(reply, source, source && reply.preparedContent ? replyContent(reply, source) : undefined);
}

function quoteSlots(reply: Reply, source: Source | undefined, entry?: ReplyContent) {
  if (entry?.quotes) return entry.quotes;
  const slots = quotedPostsForSource(reply, source).map((quote): QuoteSlot => ({
    type: 'quote',
    key: replyQuotedPostInstanceKey(getReplyKey(reply), quote.reference, quote.occurrence),
    quote
  }));
  if (entry) entry.quotes = slots;
  return slots;
}

// Inline excerpts take their place in the text. Metadata-only references are
// headers above it. Any surplus references belong at the last placeholder.
function orderedReplyBody(body: CompiledForumContent['rows'], quotes: readonly QuoteSlot[]) {
  if (body.every((row) => row.type !== 'quote')) {
    return { parts: quotes.length ? [...quotes, ...body] : body, inline: false, bodyCount: body.length };
  }
  const parts: (ReplyQuoteContent | QuoteSlot)[] = [];
  const last = body.findLastIndex((row) => row.type === 'quote');
  let next = 0;
  body.forEach((row, index) => {
    if (row.type !== 'quote') parts.push(row);
    else if (index === last) {
      while (next < quotes.length) parts.push(quotes[next++]);
    } else if (next < quotes.length) parts.push(quotes[next++]);
  });
  return { parts, inline: true, bodyCount: parts.length - quotes.length };
}

// Copy the author’s body, excluding signatures and interactive chrome. Structured
// widgets and safety fallbacks can carry text outside the native selection.
export function replyBodyCopyText(reply: Reply) {
  const { preparedContent, contentHtml } = reply;
  if (!preparedContent) return stripHtml(contentHtml);
  const { rows } = requirePreparedForumContent(preparedContent, contentHtml);
  if (rows.some((row) => row.type === 'poll' || row.type === 'terminalReportHeader' || 'expandedHtml' in row))
    return stripHtml(contentHtml);
  return forumSelectionPlainText(rows);
}

export function replyCopyText(
  reply: Reply,
  { source, topicId }: { source?: Source; topicId?: string },
  { expandedQuotes, repliesByFloor, loadedQuotedReplies }: ReplyQuoteState
): string {
  const content = source && reply.preparedContent ? replyContent(reply, source) : undefined;
  const slots = quoteSlots(reply, source, content);
  if (!slots.length) return replyBodyCopyText(reply);
  const { parts, inline } = orderedReplyBody(content?.body.rows ?? [], slots);
  const text: string[] = [];
  const run: ReplyQuoteContent[] = [];
  function appendBody() {
    if (!run.length) return;
    text.push(forumSelectionPlainText(run));
    run.length = 0;
  }
  for (const row of inline ? parts : slots) {
    if (row.type !== 'quote') {
      run.push(row);
      continue;
    }
    appendBody();
    const { preview, reference } = row.quote;
    const original =
      expandedQuotes[row.key] && replyForQuotedPost(reference, source, topicId, repliesByFloor, loadedQuotedReplies);
    text.push(original ? replyBodyCopyText(original) : (preview ?? ''));
  }
  if (inline) appendBody();
  else text.push(replyBodyCopyText(reply));
  return text.filter(Boolean).join('\n');
}

function replyRowKey(row: ReplyQuoteContent) {
  return row.type === 'poll'
    ? `poll:${row.keySuffix}:${row.poll.name || row.poll.id || stableTextHash(JSON.stringify(row.poll))}`
    : `${row.type}:${row.semanticId}:${row.segmentIndex}`;
}

// A reply owns its row order and keys. Only the quote slots depend on the current window and expansion state.
function planReplyRows(reply: Reply, source: Source | undefined, content?: ReplyContent): PlannedReplyRow[] {
  const key = getReplyKey(reply);
  const replyFloor = reply.floor ?? 0;
  const quotes = !reply.systemAction && reply.quotedPosts?.length ? quoteSlots(reply, source, content) : [];
  const { parts, bodyCount } = orderedReplyBody(content?.body.rows ?? [], quotes);
  const bodyContent = parts[0];
  const signature = content?.signature.rows.filter((row) => row.type !== 'poll' && row.type !== 'quote') ?? [];
  if (
    parts.length <= 1 &&
    signature.length <= 1 &&
    bodyContent?.type !== 'quote' &&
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
        plannedRowCount: bodyCount + signature.length,
        signatureContent
      }
    ];
  }

  const rows: PlannedReplyRow[] = [{ type: 'replyStart', key, reply, replyFloor }];
  let bodyIndex = 0;
  for (const row of parts) {
    if (row.type === 'quote') {
      rows.push(row);
      continue;
    }
    rows.push({
      type: 'replyContent',
      key: `${key}:body:${replyRowKey(row)}`,
      reply,
      replyFloor,
      content: row,
      first: bodyIndex === 0,
      last: bodyIndex === bodyCount - 1
    });
    bodyIndex++;
  }
  signature.forEach((row, index) => {
    rows.push({
      type: 'replySignatureContent',
      key: `${key}:signature:${replyRowKey(row)}`,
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
  return replies.flatMap((reply) => replyPreviewImages(reply, source, topicId));
}

export function replyPreviewImages(reply: Reply, source: Source, topicId?: string) {
  const content = replyContent(reply, source);
  const floor = discourseReplyReadingFloor(reply);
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
}

function quotedPostContent(reply: Reply, source: Source) {
  const revision = revisionFor(reply, source);
  if (revision.quotation) return revision.quotation;
  const plan = requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
    source,
    role: 'quoted-reply',
    polls: reply.polls,
    topicId: reply.preparedContent?.topicId
  });
  const rows = plan.rows
    .filter((row) => row.type !== 'quote')
    .map((content) => ({ content, key: replyRowKey(content) }));
  // Measurement is reusable across wording changes with the same sequence of row kinds.
  const token = stableTextHash(rows.map(({ content }) => `${content.type}:${content.selectionToken.length}`).join('/'));
  return (revision.quotation = { rows, token });
}

type ReplyListOptions = ReplyQuoteState & {
  primedQuoteContentTokens?: ReadonlyMap<string, string>;
  replies: Reply[];
  source: Source | undefined;
  topicId: string | undefined;
};

function appendQuoteRows(rows: ReplyRow[], reply: Reply, { key, quote }: QuoteSlot, options: ReplyListOptions) {
  const replyFloor = reply.floor ?? 0;
  const { expanded, quotedReply, loading } = quoteSummary(
    key,
    quote.reference,
    options,
    options.source,
    options.topicId
  );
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
    loading,
    hasContent: Boolean(entry?.rows.length)
  });
  if (!entry) return;

  const { token, rows: content } = entry;
  const fullyMaterialized = content.length <= 2 || options.primedQuoteContentTokens?.get(key) === token;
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
  const plans = new WeakMap<ReplyContent, PlannedReplyRow[]>();
  return (options: ReplyListOptions) => {
    const { source } = options;
    const rows: ReplyRow[] = [];
    for (const reply of options.replies) {
      const content = source && !reply.systemAction ? replyContent(reply, source) : undefined;
      let plan = content && plans.get(content);
      if (!plan) {
        plan = planReplyRows(reply, source, content);
        if (content) plans.set(content, plan);
      }
      for (const row of plan) {
        if (row.type === 'quote') appendQuoteRows(rows, reply, row, options);
        else rows.push(row);
      }
    }
    return rows;
  };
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
