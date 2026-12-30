import { HTMLElement, type Node } from 'node-html-parser';
import { sanitizeContentHtmlWithRoot } from './contentSanitizer';
import {
  parseForumContentHtml,
  parseHtml,
  escapeHtmlText,
  decodeHtmlEntities,
  nodeTagName,
  hasHtmlClass,
  walkHtmlElements,
  escapeQuotedHtmlTagDelimiters
} from './html';
import {
  FORUM_REPLY_REFERENCE_TAG,
  normalizeForumUserMentionNodes,
  markNodeSeekReplyReferenceNodes,
  markV2exReplyReferenceNodes
} from './topicContentHtml';
import { normalizeForumContentMediaNodes, forumImagePreviewDescriptorsFromHtmlFallback } from './forumContentMedia';
import { discourseQuotedPostMetadataFromNode } from './quotedPosts';
import { mapChanged } from './mapChanged';
import { isDiscourseSource } from './sourceCatalog';
import type {
  PreparedForumContent,
  QuotedPostMetadata,
  RepliesResponse,
  Reply,
  Source,
  TopicDetail,
  TopicPoll
} from './models';
import { forumRowLimits as limits } from './forumRowTypes';
import { pieces, element, literal, fallbackPieces, balancedMarkup } from './forumRowNodes';
import { inlinePollAttribute, RowLayout } from './forumRowLayout';
import { emptyToken } from './forumRowSelection';
import type {
  CompiledForumContent,
  ForumContentCompileOptions,
  ForumContentLayout,
  PreparedReply,
  PreparedRepliesResponse,
  PreparedTopicDetail
} from './forumRowTypes';

export type {
  ForumContentPart,
  ForumProseTag,
  ForumContentAncestorFrame,
  ForumCodeTextRun,
  ForumContentLayout,
  CompiledForumContentRow,
  CompiledForumContent,
  PreparedReply,
  PreparedTopicDetail,
  PreparedRepliesResponse
} from './forumRowTypes';
export {
  forumSelectionTokenForInlineText,
  forumContentRowPlainText,
  forumSelectionPlainText
} from './forumRowSelection';
export { contentPart, canCoalesceForumContentRows } from './forumRowNodes';
export { discoursePollPlaceholder, forumPollMarker } from './forumRowLayout';

type Prepared = PreparedForumContent<ForumContentLayout>;
type Options = ForumContentCompileOptions;

export function standaloneTopicPolls({ source, polls }: Pick<TopicDetail, 'source' | 'polls'>) {
  return polls?.length && !inlinePollAttribute(source) ? polls : undefined;
}

function pollList({ source, role, polls }: Options) {
  return role === 'signature' ||
    (role === 'quoted-reply' && !isDiscourseSource(source)) ||
    (role === 'opening' && !inlinePollAttribute(source))
    ? []
    : (polls ?? []);
}

function key(options: Options) {
  const { source, role, topicId } = options;
  const linked = source === 'v2ex' || (isDiscourseSource(source) && role !== 'signature');
  const attribute = inlinePollAttribute(source);
  const polls = pollList(options).map((poll) => (attribute ? poll[attribute] : null));
  return JSON.stringify([source, role === 'opening' ? 'opening' : 'compact', linked ? (topicId ?? '') : '', polls]);
}

const ancestorTags = new Set(['blockquote', 'details', 'li', 'ul', 'ol', 'forum-terminal-tab']);
const distinctBlocks = new Set(['table', 'aside', 'details', 'pre', 'forum-discourse-poll', 'forum-nodeseek-poll']);
const containers = new Set(['div', 'span', 'section', 'article']);

type Span = { node: HTMLElement; depth: number; frames: number };
type Shape = { height: number; hasQuote: boolean; hasBlock: boolean };

// Only the source tree can have unbounded depth. Scan it before visiting
// metadata, normalizing images or building the recursively consumed pieces.
function boundedRoot(root: HTMLElement, options: Options) {
  const limit = limits.depth - Number(options.role !== 'opening');
  const pending: Span[] = [{ node: root, depth: 0, frames: 0 }];
  const ordered: Span[] = [];
  const drop = new Set<HTMLElement>();
  let pressure = 0,
    overflow = false;
  while (pending.length) {
    const item = pending.pop()!;
    const { node, depth } = item;
    const tag = nodeTagName(node);
    if (tag === FORUM_REPLY_REFERENCE_TAG) drop.add(node);
    if (node.rawAttrs && /data-(?:wz-|forum-reply-)/i.test(node.rawAttrs)) {
      for (const name of Object.keys(node.rawAttributes))
        if (/^data-(?:wz-|forum-reply-)/i.test(name)) node.removeAttribute(name);
    }
    ordered.push(item);
    const frames = item.frames + Number(ancestorTags.has(tag));
    pressure += frames;
    if (depth >= limit && node.childNodes.length) overflow = true;
    for (const n of node.childNodes) {
      if (n instanceof HTMLElement) pending.push({ node: n, depth: depth + 1, frames });
      else pressure += frames;
    }
  }
  overflow ||= pressure > limits.frames;
  let unwrapped = false;
  if (overflow) {
    // Remove semantic scopes as a unit, keeping their text and independently
    // renderable children in source order. Never cut through a media leaf.
    const shapes = new WeakMap<HTMLElement, Shape>();
    for (let i = ordered.length - 1; i > 0; i--) {
      const { node, depth } = ordered[i],
        tag = nodeTagName(node);
      let height = 1,
        childQuote = false,
        childBlock = false;
      for (const c of node.childNodes) {
        if (!(c instanceof HTMLElement)) continue;
        const shape = shapes.get(c)!;
        height = Math.max(height, shape.height + 1);
        childBlock ||= shape.hasBlock;
        childQuote ||= shape.hasQuote;
      }
      const parentTag = nodeTagName(node.parentNode);
      const scope =
        ancestorTags.has(tag) && !(tag === 'blockquote' && parentTag === 'aside' && (!childQuote || depth <= 5));
      const redundant = containers.has(tag) && childBlock;
      const nestedQuote =
        tag === 'aside' && ((depth >= limit && childQuote) || (parentTag === 'blockquote' && depth > 4));
      if (node.childNodes.length && (scope || nestedQuote || redundant)) {
        drop.add(node);
        if (node.parentNode === root && (scope || redundant)) unwrapped = true;
      }
      shapes.set(node, {
        height: height - Number(drop.has(node)),
        hasBlock: childBlock || distinctBlocks.has(tag),
        hasQuote: childQuote || tag === 'aside'
      });
    }
    // Bound the remaining tree from the outside. A cut must leave room for
    // childless media. The compact wrapper consumes one level of its own.
    const capacity = limits.depth - Number(options.role !== 'opening' && !unwrapped);
    const depths = new WeakMap<HTMLElement, number>();
    for (let i = 1; i < ordered.length; i++) {
      const { node } = ordered[i];
      const parentDepth = node.parentNode ? (depths.get(node.parentNode) ?? 0) : 0;
      const candidate = parentDepth + Number(!drop.has(node));
      const { height } = shapes.get(node)!;
      const flattenTail = candidate + height - 1 > limits.depth + 1;
      if (candidate >= capacity && node.childNodes.length && (candidate > capacity || height > 1)) drop.add(node);
      depths.set(node, drop.has(node) && !flattenTail ? parentDepth : candidate);
    }
  }
  if (drop.size) flatten(root, drop);
  return { overflow, unwrapped };
}

function flatten(root: HTMLElement, drop: Set<HTMLElement>) {
  const work: { node: Node; parent: HTMLElement }[] = [];
  const expand = (parent: HTMLElement, from: HTMLElement) => {
    const children = from.childNodes;
    for (let i = children.length - 1; i >= 0; i--) work.push({ node: children[i], parent });
    from.childNodes = [];
  };
  expand(root, root);
  while (work.length) {
    const { node, parent } = work.pop()!;
    if (node instanceof HTMLElement && drop.has(node)) expand(parent, node);
    else {
      node.parentNode = parent;
      parent.childNodes.push(node);
      if (node instanceof HTMLElement) expand(node, node);
    }
  }
}

function compileTree(root: HTMLElement, options: Options, fallback: boolean, html: string): ForumContentLayout {
  const { overflow: complex, unwrapped } = boundedRoot(root, options);
  const quotes = new Map<HTMLElement, QuotedPostMetadata>();
  if (!fallback) {
    normalizeForumUserMentionNodes(root);
    if (options.source === 'v2ex') markV2exReplyReferenceNodes(root, options.topicId);
    if (options.source === 'nodeseek') markNodeSeekReplyReferenceNodes(root);
    const { source, role, topicId } = options;
    if (isDiscourseSource(source) && role !== 'signature') {
      walkHtmlElements(root, (node, tag) => {
        if (tag !== 'aside' || !hasHtmlClass(node, 'quote')) return;
        const quote = discourseQuotedPostMetadataFromNode(node, source, topicId);
        if (quote) {
          quotes.set(node, quote);
          if (complex) {
            const children: Node[] = [];
            for (const child of node.childNodes) {
              if (nodeTagName(child) === 'blockquote') {
                for (const item of child.childNodes) {
                  item.parentNode = node;
                  children.push(item);
                }
              } else children.push(child);
            }
            node.childNodes = children;
          }
          return false;
        }
      });
    }
  }
  const previewImages = fallback
    ? forumImagePreviewDescriptorsFromHtmlFallback(html)
    : normalizeForumContentMediaNodes(root).previewImages;
  let content = pieces(root.childNodes, fallback, !complex).filter(
    (n, i, all) => !!n.tag || !!n.text.trim() || (all[i - 1]?.tag === 'a' && all[i + 1]?.tag === 'a')
  );
  if (!content.some((c) => c.tag) && html.trim() && !/<(?:[a-z]|!|\/)/i.test(html)) {
    const text = decodeHtmlEntities(html);
    content = [element('p', [literal(escapeHtmlText(text), text)])];
  }
  const layout = new RowLayout(options, quotes, fallback);
  const absent = !content.length && html.length > limits.markup;
  const result = layout.render(content, (complex && (!fallback || !balancedMarkup(html))) || absent, unwrapped);
  return { ...result, previewImages };
}

// Last resort when neither document parser is available. Use the same
// lexical boundaries as the sanitizer. Offsets are unavailable in this path.
function fallbackPlan(html: string, options: Options): ForumContentLayout {
  let root: HTMLElement;
  try {
    root = parseHtml(html);
  } catch {
    const previewImages = forumImagePreviewDescriptorsFromHtmlFallback(html);
    const content = fallbackPieces(html);
    const plan = new RowLayout(options, new Map(), true).render(content ?? [], !content);
    return {
      ...plan,
      previewImages,
      materializationBudget: { metrics: null, regionCount: plan.materializationBudget.regionCount },
      rows: plan.rows.map((row) =>
        row.type === 'richText' && row.expandedHtml !== null ? { ...row, selectionToken: emptyToken } : row
      )
    };
  }
  return compileTree(root, options, true, html);
}
function compileDocument(contentHtml: string, options: Options, root?: HTMLElement): ForumContentLayout {
  const html = contentHtml.trim();
  const supplied = !!root;
  if (!html && !root?.childNodes.some((node) => node instanceof HTMLElement))
    return { previewImages: [], ...new RowLayout(options, new Map()).render([], false) };
  if (!root) {
    try {
      root = parseForumContentHtml(escapeQuotedHtmlTagDelimiters(html));
    } catch {
      return fallbackPlan(html, options);
    }
  }
  return compileTree(root, options, false, supplied ? contentHtml : html);
}

function prepare(contentHtml: string, options: Options, root?: HTMLElement): Prepared {
  const topicId = isDiscourseSource(options.source) || options.source === 'v2ex' ? options.topicId : undefined;
  const contentPlan = compileDocument(contentHtml, { ...options, topicId, polls: pollList(options) }, root);
  return { contentHtml, contentPlan, ...(topicId && { topicId }), contentPlanKey: key(options) };
}
function bind(layout: ForumContentLayout, polls: readonly TopicPoll[]): CompiledForumContent {
  if (!polls.length) return layout as CompiledForumContent;
  return {
    ...layout,
    rows: layout.rows.map((row) => {
      if (row.type !== 'poll') return row;
      const { pollIndex, ...rest } = row;
      return { ...rest, poll: polls[pollIndex] };
    })
  };
}
export function prepareForumContentHtml(contentHtml: string | undefined, options: Options): Prepared {
  return prepare(contentHtml ?? '', options);
}
export function prepareSanitizedForumContent(
  html: unknown,
  {
    afterSanitizeRoot,
    baseUrl,
    transformRoot,
    ...options
  }: Options & {
    afterSanitizeRoot?: (root: HTMLElement) => void;
    baseUrl: string;
    transformRoot?: (root: HTMLElement) => void;
  }
): Prepared {
  const value = sanitizeContentHtmlWithRoot(html, baseUrl, transformRoot, afterSanitizeRoot);
  return prepare(value.contentHtml, options, value.root);
}

function matches(
  prepared: PreparedForumContent | undefined,
  raw: string | undefined,
  options?: Options
): prepared is Prepared {
  return (
    !!prepared &&
    prepared.contentHtml === (raw ?? '') &&
    (!options || prepared.contentPlanKey === key({ ...options, topicId: options.topicId ?? prepared.topicId }))
  );
}
function reusable(prepared: PreparedForumContent | undefined, raw: string, options: Options) {
  return matches(prepared, raw, options)
    ? prepared
    : prepareForumContentHtml(raw, { ...options, topicId: options.topicId ?? prepared?.topicId });
}
export function prepareReplyContent(
  reply: Reply,
  source: Source,
  role: 'accepted-answer' | 'quoted-reply' | 'reply' = 'reply',
  topicId?: string
): PreparedReply {
  const preparedContent = reusable(reply.preparedContent, reply.contentHtml, {
    role,
    source,
    topicId,
    polls: reply.polls
  });
  const preparedSignature = reply.signatureHtml?.trim()
    ? reusable(reply.preparedSignature, reply.signatureHtml, { role: 'signature', source, topicId })
    : undefined;
  if (preparedContent === reply.preparedContent && preparedSignature === reply.preparedSignature)
    return reply as PreparedReply;
  return { ...reply, preparedContent, preparedSignature };
}
export function prepareTopicContent(detail: TopicDetail): PreparedTopicDetail {
  const { source, id: topicId, polls } = detail;
  const preparedContent = reusable(detail.preparedContent, detail.contentHtml, {
    role: 'opening',
    source,
    topicId,
    polls
  });
  const replies = mapChanged(detail.replies, (r) => prepareReplyContent(r, source, 'reply', topicId));
  return replies === detail.replies && preparedContent === detail.preparedContent
    ? (detail as PreparedTopicDetail)
    : { ...detail, replies, preparedContent };
}
export function prepareRepliesContent(
  response: RepliesResponse,
  source: Source,
  topicId?: string
): PreparedRepliesResponse {
  const items = mapChanged(response.items, (r) => prepareReplyContent(r, source, 'reply', topicId));
  return items === response.items ? (response as PreparedRepliesResponse) : { ...response, items };
}
export function requirePreparedForumContent(
  prepared: PreparedForumContent | undefined,
  contentHtml: string | undefined
): ForumContentLayout;
export function requirePreparedForumContent(
  prepared: PreparedForumContent | undefined,
  contentHtml: string | undefined,
  options: Options
): CompiledForumContent;
export function requirePreparedForumContent(
  prepared: PreparedForumContent | undefined,
  contentHtml: string | undefined,
  options?: Options
) {
  if (!prepared && !contentHtml?.trim() && (!options || !pollList(options).length))
    return { rows: [], previewImages: [], materializationBudget: { metrics: null, regionCount: 0 } };
  if (!matches(prepared, contentHtml, options)) throw new Error('论坛内容缺少匹配的预编译计划');
  if (!options) return prepared.contentPlan;
  const compiled = bind(prepared.contentPlan, pollList(options));
  if (
    (options.role !== 'quoted-reply' && options.role !== 'accepted-answer') ||
    !compiled.rows.some((row) => row.type === 'quote')
  )
    return compiled;
  const rows = compiled.rows.map((row) => {
    if (row.type !== 'quote') return row;
    const { quote, ...content } = row;
    return {
      ...content,
      type: 'richText' as const,
      html: '<blockquote>' + escapeHtmlText(quote.preview ?? '') + '</blockquote>'
    };
  });
  return { ...compiled, rows };
}
