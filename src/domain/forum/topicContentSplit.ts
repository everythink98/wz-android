import { decodeHTMLAttribute } from 'entities';
import { mapChanged } from './mapChanged';
import { HTMLElement, TextNode, type Node } from 'node-html-parser';
import { FORUM_TERMINAL_CODE_CLASS, sanitizeContentHtmlWithRoot } from './contentSanitizer';
import {
  FORUM_AUDIO_TAG,
  FORUM_DISCOURSE_POLL_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_NODESEEK_POLL_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
} from './contentTags';
import {
  createClosestElementLookup,
  escapeHtmlAttribute,
  escapeHtmlText,
  escapeQuotedHtmlTagDelimiters,
  forumNodeText,
  htmlElementAttribute,
  htmlElementAttributes,
  nodeTagName,
  parseForumContentHtml,
  walkHtmlElements
} from './html';
import {
  DISCOURSE_CALLOUT_ATTRIBUTE,
  DISCOURSE_CALLOUT_CONTENT_CLASS,
  DISCOURSE_CALLOUT_FOLD_ATTRIBUTE,
  DISCOURSE_CALLOUT_REGISTRY,
  DISCOURSE_CALLOUT_TITLE_CLASS,
  DISCOURSE_CALLOUT_TYPE_ATTRIBUTE,
  isDiscourseCalloutType,
  type DiscourseCalloutType
} from './callouts';
import type {
  PreparedForumContent,
  QuotedPostMetadata,
  RepliesResponse,
  Reply,
  Source,
  TopicDetail,
  TopicPoll
} from './models';
import { discourseQuotedPostMetadataFromNode } from './quotedPosts';
import { isDiscourseSource, sourceCatalog } from './sourceCatalog';
import {
  markNodeSeekReplyReferenceNodes,
  markV2exReplyReferenceNodes,
  normalizeForumUserMentionNodes
} from './topicContentHtml';
import { normalizeMediaReferrerPolicy, type MediaReferrerPolicy } from './mediaReferrer';
import {
  FORUM_CONTENT_BLOCK_TAGS,
  FORUM_INLINE_MEDIA_LINE_TAG,
  FORUM_STICKER_ROW_TAG,
  STICKER_JOIN_ATTR,
  STICKER_SPACE_ATTR,
  INLINE_FORUM_IMAGE_TAG,
  FORUM_STICKER_TAG,
  createForumImageUrlResolver,
  forumImagePreviewDescriptorsFromHtmlFallback,
  isInlineForumImage,
  normalizeForumContentMediaNodes,
  type ForumImageUrlResolver,
  type ForumImagePreviewDescriptor
} from './forumContentMedia';

const MAX_NON_INLINE_MEDIA_PER_ROW = 4;
const MAX_PLANNED_ELEMENT_DEPTH = 64;
const MAX_SEMANTIC_ANCESTOR_REFERENCES = 16_384;
const SEMANTIC_ANCESTOR_TAGS = new Set(['blockquote', 'details', 'ol', 'ul', 'li', FORUM_TERMINAL_TAB_TAG]);
const MAX_DOM_NODES_PER_PLANNED_ROW = 80;
const MAX_SERIALIZED_CHARS_PER_PLANNED_ROW = 16_384;
const MAX_UNSPLIT_TEXT_CHARS = 12_000;
const TARGET_TEXT_CHARS_PER_PLANNED_ROW = 2200;
const CONTENT_TOO_COMPLEX_NOTICE_HTML = '<p>内容过于复杂，请在原站查看。</p>';
const CONTENT_TOO_COMPLEX_SUMMARY_HTML = '<summary>内容过于复杂，请在原站查看。</summary>';
const CONTENT_TOO_COMPLEX_CALLOUT_TITLE_HTML = `<div class="${DISCOURSE_CALLOUT_TITLE_CLASS}">内容过于复杂，请在原站查看。</div>`;
const FORUM_INLINE_IMAGE_TAG = INLINE_FORUM_IMAGE_TAG;
const FORUM_COMPACT_CONTENT_CLASS = 'forum-reply-content';

export function discoursePollPlaceholder(name: string) {
  return `<${FORUM_DISCOURSE_POLL_TAG} name="${escapeHtmlAttribute(name)}"></${FORUM_DISCOURSE_POLL_TAG}>`;
}

type ForumContentCompileRole = 'accepted-answer' | 'opening' | 'quoted-reply' | 'reply' | 'signature';

type ForumContentMaterializationBudget = {
  readonly metrics: NodeMetrics | null;
  readonly regionCount: number;
};

export type ForumContentPart = 'only' | 'first' | 'middle' | 'last';
export type ForumProseTag = 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'hr';

type ForumContentAncestorFrameSeed = { readonly semanticId: string } & (
  | { readonly kind: 'blockquote' }
  | { readonly kind: 'callout'; readonly calloutType: DiscourseCalloutType; readonly defaultExpanded: boolean }
  | { readonly kind: 'details'; readonly defaultExpanded: boolean }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly start?: number }
  | { readonly kind: 'listItem'; readonly marker?: number }
  | {
      readonly defaultTabId: string;
      readonly kind: 'terminalTab';
      readonly reportSemanticId: string;
      readonly imagePanel?: true;
      readonly singleTerminalBlock?: true;
      readonly tabId: string;
    }
);

export type ForumContentAncestorFrame = ForumContentAncestorFrameSeed & { readonly part: ForumContentPart };

type ForumCodeTextStyle = {
  backgroundColor?: string;
  color?: string;
  fontStyle?: 'italic' | 'normal';
  fontWeight?: '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900' | 'bold' | 'normal';
  textDecorationLine?: 'line-through' | 'none' | 'underline' | 'underline line-through';
};

export type ForumCodeTextRun = {
  readonly style?: ForumCodeTextStyle;
  readonly text: string;
};

type ForumSelectionTrailingRun =
  | { readonly id?: string; readonly kind: 'media'; readonly text: string }
  | { readonly kind: 'separator'; readonly text: '\n' | '\t' | ' ' };

type ForumSelectionOwner = {
  readonly tape: readonly { readonly at: number; readonly id?: string; readonly text: string }[];
  readonly text: string;
  readonly trailing: readonly ForumSelectionTrailingRun[];
};

type ForumSelectionTokenPayload = {
  readonly owners: readonly ForumSelectionOwner[];
  readonly prefix: readonly ForumSelectionTrailingRun[];
  readonly version: 1;
};

type ForumSelectionAtom =
  | { readonly collapsed?: true; readonly kind: 'break' }
  | ForumSelectionTrailingRun
  | { readonly kind: 'text'; readonly text: string };

type ForumSelectionUnit =
  | { readonly atom: ForumSelectionAtom; readonly kind: 'atom' }
  | { readonly kind: 'boundary' | 'lineBoundary' }
  | { readonly kind: 'owner'; readonly owner: ForumSelectionOwner };

const SELECTION_BOUNDARY: ForumSelectionUnit = { kind: 'boundary' };
const SELECTION_LINE_BOUNDARY: ForumSelectionUnit = { kind: 'lineBoundary' };
const SELECTION_SPACE: ForumSelectionUnit = { atom: { kind: 'separator', text: ' ' }, kind: 'atom' };
const SELECTION_NEWLINE: ForumSelectionUnit = { atom: { kind: 'separator', text: '\n' }, kind: 'atom' };

const EMPTY_FORUM_SELECTION_PAYLOAD: ForumSelectionTokenPayload = { owners: [], prefix: [], version: 1 };
const EMPTY_FORUM_SELECTION_TOKEN = JSON.stringify(EMPTY_FORUM_SELECTION_PAYLOAD);

function forumSelectionPayloadFromUnits(units: readonly ForumSelectionUnit[]): ForumSelectionTokenPayload {
  const owners: ForumSelectionOwner[] = [];
  const prefix: ForumSelectionTrailingRun[] = [];
  let trailing = prefix;
  for (const unit of completeForumSelectionUnits(units)) {
    if (unit.kind === 'owner') {
      const { tape, text } = unit.owner;
      trailing = unit.owner.trailing.slice();
      owners.push({ tape, text, trailing });
    } else if (unit.kind === 'atom' && (unit.atom.kind === 'media' || unit.atom.kind === 'separator')) {
      trailing.push(unit.atom);
    }
  }
  return { owners, prefix, version: 1 };
}

function forumSelectionTokenFromUnits(units: readonly ForumSelectionUnit[]) {
  return units.length ? JSON.stringify(forumSelectionPayloadFromUnits(units)) : EMPTY_FORUM_SELECTION_TOKEN;
}

function forumSelectionUnitsForBlockText(text: string): readonly ForumSelectionUnit[] {
  return text
    ? [
        {
          kind: 'owner',
          owner: { tape: [], text, trailing: [{ kind: 'separator', text: '\n' }] }
        }
      ]
    : [];
}

function forumSelectionTokenForBlockText(text: string) {
  return forumSelectionTokenFromUnits(forumSelectionUnitsForBlockText(text));
}

// Text rendered outside HTML keeps its exact whitespace. Native offsets count
// the visible text in UTF-16 and the copy operation reinserts each inline label.
export function forumSelectionTokenForInlineText(parts: readonly (string | { label: string })[]) {
  let text = '';
  const tape: { at: number; text: string }[] = [];
  for (const part of parts) {
    if (typeof part === 'string') text += part;
    else tape.push({ at: text.length, text: part.label });
  }
  return text && tape.length
    ? forumSelectionTokenFromUnits([{ kind: 'owner', owner: { text, tape, trailing: [] } }])
    : undefined;
}

type ForumSemanticRowBase = {
  readonly ancestorFrames: readonly ForumContentAncestorFrame[];
  // Static output can restore media omitted from an interactive row. Null means
  // the content itself exceeded a structural limit and cannot be printed intact.
  readonly expandedHtml?: string | null;
  readonly keySuffix: string;
  readonly networkMediaCount: number;
  readonly part: ForumContentPart;
  readonly segmentIndex: number;
  readonly selectionToken: string;
  readonly semanticId: string;
};

type ForumHtmlSemanticRowBase = ForumSemanticRowBase & {
  readonly html: string;
  readonly inlineImages?: number;
};

type ForumRow<Poll> =
  | (ForumSemanticRowBase & { readonly slides: readonly [string, ...string[]]; readonly type: 'imageGallery' })
  | (ForumHtmlSemanticRowBase & {
      readonly type: 'richText';
      // The list's part describes the entire group. Only a reopened prose element shares its margins.
      readonly prosePart?: Exclude<ForumContentPart, 'only'>;
      readonly previousSiblingTag?: ForumProseTag;
    })
  | (ForumHtmlSemanticRowBase & {
      readonly columns: number;
      readonly type: 'table';
    })
  | (ForumHtmlSemanticRowBase & {
      poster?: string;
      referrerPolicy?: MediaReferrerPolicy;
      src: string;
      type: 'video';
      contentType?: 'hls';
    })
  | (ForumSemanticRowBase & {
      readonly copyText?: string;
      readonly runs: readonly ForumCodeTextRun[];
      readonly text: string;
      readonly type: 'codeBlock';
      readonly variant?: 'terminal';
    })
  | (ForumSemanticRowBase & {
      readonly calloutType?: DiscourseCalloutType;
      readonly defaultExpanded: boolean;
      readonly disclosureKind: 'callout' | 'details';
      readonly hasBody: boolean;
      readonly titleHtml?: string;
      readonly titleLabel: string;
      readonly type: 'disclosureHeader';
    })
  | (ForumSemanticRowBase & {
      readonly defaultTabId: string;
      readonly tabs: readonly { readonly id: string; readonly title: string }[];
      readonly type: 'terminalReportHeader';
    })
  | (ForumSemanticRowBase & Poll & { readonly type: 'poll' })
  | (ForumSemanticRowBase & { readonly quote: QuotedPostMetadata; readonly type: 'quote' });

export function forumContentRowPlainText(row: Pick<ForumSemanticRowBase, 'selectionToken'>) {
  const token: ForumSelectionTokenPayload = JSON.parse(row.selectionToken);
  let text = token.prefix.map((run) => run.text).join('');
  for (const owner of token.owners) {
    let offset = 0;
    for (const run of owner.tape) {
      text += owner.text.slice(offset, run.at) + run.text;
      offset = run.at;
    }
    text += owner.text.slice(offset) + owner.trailing.map((run) => run.text).join('');
  }
  return text.trim();
}

type ForumContent<Row> = {
  materializationBudget: ForumContentMaterializationBudget;
  previewImages: readonly ForumImagePreviewDescriptor[];
  rows: readonly Row[];
};
type LayoutRow = ForumRow<{ readonly pollIndex: number }>;
export type ForumContentLayout = ForumContent<LayoutRow>;
export type CompiledForumContentRow = ForumRow<{ readonly poll: TopicPoll }>;
export type CompiledForumContent = ForumContent<CompiledForumContentRow>;

export type PreparedReply = Reply & {
  preparedContent: PreparedForumContent<ForumContentLayout>;
  preparedSignature?: PreparedForumContent<ForumContentLayout>;
};

export type PreparedTopicDetail = TopicDetail & {
  preparedContent: PreparedForumContent<ForumContentLayout>;
  replies: PreparedReply[];
};

export type PreparedRepliesResponse = RepliesResponse & { items: PreparedReply[] };

const EMPTY_COMPILED_FORUM_CONTENT: ForumContent<never> = {
  materializationBudget: { metrics: null, regionCount: 0 },
  previewImages: [],
  rows: []
};

const PLANNED_ISLAND_TAGS = new Set([
  'iframe',
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
]);

function planningNodeHasContent(node: PlanningNode) {
  return Boolean(nodeTagName(node)) || node.toString().trim().length > 0;
}

function keepRootContent(node: PlanningNode, index: number, siblings: readonly PlanningNode[]) {
  // A space between inline links separates visible text, e.g. V2EX's @user and #floor.
  return (
    planningNodeHasContent(node) ||
    (index > 0 &&
      index + 1 < siblings.length &&
      nodeTagName(siblings[index - 1]) === 'a' &&
      nodeTagName(siblings[index + 1]) === 'a')
  );
}

type PlanningNode = {
  attributes?: Record<string, string | undefined>;
  childNodes?: PlanningNode[];
  getAttribute?: (name: string) => string | undefined;
  innerHTML?: string;
  rawAttrs?: unknown;
  rawText?: string;
  rawTagName?: unknown;
  parentNode?: PlanningNode | null;
  querySelector?: (selector: string) => PlanningNode | null;
  tagName?: unknown;
  text?: string;
  toString: () => string;
};

function planningNodeText(node: PlanningNode | undefined) {
  return node instanceof HTMLElement ? forumNodeText(node) : node?.text || '';
}

function sameCodeTextStyle(left: ForumCodeTextStyle | undefined, right: ForumCodeTextStyle | undefined) {
  return (
    left?.backgroundColor === right?.backgroundColor &&
    left?.color === right?.color &&
    left?.fontStyle === right?.fontStyle &&
    left?.fontWeight === right?.fontWeight &&
    left?.textDecorationLine === right?.textDecorationLine
  );
}

function codeTextStyle(node: PlanningNode, inherited: ForumCodeTextStyle | undefined) {
  const raw = nodeAttribute(node, 'style');
  if (!raw) return inherited;
  const declarations = raw
    .split(';')
    .map((declaration) => declaration.split(':', 2).map((part) => part.trim().toLowerCase()))
    .filter((declaration): declaration is [string, string] => declaration.length === 2 && Boolean(declaration[1]));
  if (!declarations.length) return inherited;
  const style: ForumCodeTextStyle = { ...inherited };
  for (const [name, value] of declarations) {
    if (name === 'background-color') style.backgroundColor = value;
    else if (name === 'color') style.color = value;
    else if (name === 'font-style' && (value === 'italic' || value === 'normal')) style.fontStyle = value;
    else if (name === 'font-weight' && /^(?:bold|normal|[1-9]00)$/.test(value)) {
      style.fontWeight = value as ForumCodeTextStyle['fontWeight'];
    } else if (
      (name === 'text-decoration' || name === 'text-decoration-line') &&
      (value === 'line-through' || value === 'none' || value === 'underline' || value === 'underline line-through')
    ) {
      style.textDecorationLine = value;
    }
  }
  return Object.keys(style).length ? style : undefined;
}

function normalizedCodeRuns(node: PlanningNode) {
  const runs: ForumCodeTextRun[] = [];
  const append = (text: string, style: ForumCodeTextStyle | undefined) => {
    if (!text) return;
    const previous = runs.at(-1);
    if (previous && sameCodeTextStyle(previous.style, style)) {
      runs[runs.length - 1] = { ...previous, text: previous.text + text };
      return;
    }
    runs.push({ ...(style ? { style } : {}), text });
  };
  const visit = (current: PlanningNode, inherited: ForumCodeTextStyle | undefined) => {
    const tagName = nodeTagName(current);
    if (!tagName) {
      append(planningNodeText(current), inherited);
      return;
    }
    if (tagName === 'br') {
      append('\n', inherited);
      return;
    }
    const style = codeTextStyle(current, inherited);
    (current.childNodes || []).forEach((child) => visit(child, style));
  };
  visit(node, undefined);
  return runs;
}

type FragmentMetrics = {
  domNodes: number;
  // A subset of mediaSlots. These attachments follow the text and still count towards markup limits.
  inlineImages: number;
  mediaSlots: number;
  serializedChars: number;
  textChars: number;
};

type NodeMetrics = FragmentMetrics & { elementDepth: number };

type AnalyzedNode = NodeMetrics & {
  directive: TypedForumContentDirective | null;
  containsSemantic: boolean;
  containsTypedDirective: boolean;
};
type NodeAnalysis = Map<PlanningNode, AnalyzedNode>;

function createForumContentMaterializationBudget(metrics: NodeMetrics | null, regionCount: number) {
  return { metrics, regionCount };
}

function addNodeMetrics(total: NodeMetrics, current: NodeMetrics) {
  total.domNodes += current.domNodes;
  total.elementDepth = Math.max(total.elementDepth, current.elementDepth);
  total.inlineImages += current.inlineImages;
  total.mediaSlots += current.mediaSlots;
  total.serializedChars += current.serializedChars;
  total.textChars += current.textChars;
}

function emptyNodeMetrics(): NodeMetrics {
  return { domNodes: 0, elementDepth: 0, inlineImages: 0, mediaSlots: 0, serializedChars: 0, textChars: 0 };
}

type HtmlFragment = FragmentMetrics & {
  html: string;
  incomplete?: true;
  selectionUnits?: readonly ForumSelectionUnit[];
  // Only the planner holds source nodes. Reopening a wrapper need not reopen a paragraph.
  leadingBlock?: PlanningNode;
  trailingBlock?: PlanningNode;
};
type HtmlFragmentReserve = Pick<FragmentMetrics, 'domNodes' | 'serializedChars'>;

const EMPTY_FRAGMENT_RESERVE: HtmlFragmentReserve = { domNodes: 0, serializedChars: 0 };

function combinedFragmentReserve(left: HtmlFragmentReserve, right: HtmlFragmentReserve): HtmlFragmentReserve {
  return {
    domNodes: left.domNodes + right.domNodes,
    serializedChars: left.serializedChars + right.serializedChars
  };
}

function fragmentFromMetrics(
  html: string,
  metrics: AnalyzedNode,
  selectionUnits: readonly ForumSelectionUnit[],
  serializedChars = metrics.serializedChars
): HtmlFragment {
  return {
    domNodes: metrics.domNodes,
    html,
    inlineImages: metrics.inlineImages,
    mediaSlots: metrics.mediaSlots,
    selectionUnits,
    serializedChars,
    textChars: metrics.textChars
  };
}

type TypedForumContentDirective = { type: 'poll'; pollIndex?: number } | { type: 'quote'; quote: QuotedPostMetadata };

function rawNodeAttribute(node: PlanningNode | null | undefined, name: string) {
  return htmlElementAttribute(node, name) ?? '';
}

function nodeAttribute(node: PlanningNode | null | undefined, name: string) {
  return rawNodeAttribute(node, name).trim();
}

function nodeHasAttribute(node: PlanningNode | null | undefined, name: string) {
  return htmlElementAttribute(node, name) !== undefined;
}

function isPlannedDiscourseCallout(node: PlanningNode) {
  return (
    nodeTagName(node) === 'blockquote' &&
    nodeAttribute(node, DISCOURSE_CALLOUT_ATTRIBUTE) === 'true' &&
    isDiscourseCalloutType(nodeAttribute(node, DISCOURSE_CALLOUT_TYPE_ATTRIBUTE))
  );
}

function isDiscourseCalloutTitle(node: PlanningNode) {
  return (
    nodeTagName(node) === 'div' && nodeAttribute(node, 'class').split(/\s+/).includes(DISCOURSE_CALLOUT_TITLE_CLASS)
  );
}

function isDiscourseImageCarousel(node: PlanningNode) {
  return (
    nodeTagName(node) === 'div' &&
    nodeHasClass(node, 'd-image-grid') &&
    nodeAttribute(node, 'data-mode') === 'carousel' &&
    !nodeHasAttribute(node, 'data-disabled')
  );
}

function mediaSourceCount<T>(node: T, tag: string, read: (node: T, name: string) => string) {
  if (tag === FORUM_LINK_CARD_TAG) return Number(!!read(node, 'icon-src')) + Number(!!read(node, 'image-src'));
  if (tag === FORUM_VIDEO_STICKER_TAG) return Number(!!read(node, 'src')) + Number(!!read(node, 'data-fallback-src'));
  if (tag === FORUM_VIDEO_TAG) return Number(!!read(node, 'src')) + Number(!!read(node, 'poster'));
  if (tag === FORUM_INLINE_IMAGE_TAG || tag === FORUM_AUDIO_TAG || tag === FORUM_STICKER_TAG)
    return Number(!!read(node, 'src'));
  return 0;
}

function ownMediaSlots(node: PlanningNode, tagName = nodeTagName(node)) {
  if (tagName === 'video') {
    const nestedSource = node.querySelector?.('source');
    return (
      Number(Boolean(nodeAttribute(node, 'src') || nodeAttribute(nestedSource, 'src'))) +
      Number(Boolean(nodeAttribute(node, 'poster')))
    );
  }
  if (tagName === 'img' || tagName === 'audio' || tagName === 'iframe') return 1;
  return mediaSourceCount(node, tagName, nodeAttribute);
}

const FORUM_SELECTION_MEDIA_TAGS = new Set([
  'img',
  FORUM_INLINE_IMAGE_TAG,
  FORUM_STICKER_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
]);

function collapseForumSelectionWhitespace(text: string) {
  // A line break next to a zero-width space collapses into it. Otherwise each whitespace run is one space.
  if (!/[\t\r\n\f]|  /.test(text)) return text;
  if (!text.includes('\u200b')) return text.replace(/[ \t\r\n\f]+/g, ' ');
  return text
    .replace(/[ \t\r\n\f]+/g, (run) => (/[\r\n\f]/.test(run) ? '\n' : ' '))
    .replace(/(\u200b\n\u200b?|\u200b?\n\u200b)/g, '\u200b')
    .replace(/\n/g, ' ');
}

function selectionTextUnit(text: string): ForumSelectionUnit {
  return { atom: { kind: 'text', text: collapseForumSelectionWhitespace(text) }, kind: 'atom' };
}

function completeForumSelectionUnits(units: readonly ForumSelectionUnit[]) {
  const completed: ForumSelectionUnit[] = [];
  let start = 0;
  let text = '';
  let tape: { at: number; id?: string; text: string }[] = [];
  let collapseSpace = true;
  let trimEnd = false;
  for (let i = 0; i <= units.length; i++) {
    const unit = units[i];
    if (unit?.kind !== 'atom' || unit.atom.kind === 'separator') {
      if (start < i) {
        const startsLine = unit?.kind === 'lineBoundary' && (text.length || tape.length);
        if (trimEnd) text = text.slice(0, -1);
        if (text) completed.push({ kind: 'owner', owner: { tape, text, trailing: [] } });
        // Leave media-only runs for the surrounding block.
        else for (let j = start; j < i; j++) completed.push(units[j]);
        // The renderer collapses the final break in the preceding text, even inside a link or emphasis.
        if (startsLine) completed.push(SELECTION_NEWLINE);
        text = '';
        tape = [];
        collapseSpace = true;
        trimEnd = false;
      }
      if (unit) completed.push(unit);
      start = i + 1;
      continue;
    }
    const { atom } = unit;
    if (atom.kind === 'break') {
      collapseSpace = true;
      trimEnd = !atom.collapsed;
      if (trimEnd) text += '\n';
    } else if (atom.kind === 'text') {
      const next: string = collapseSpace && atom.text.startsWith(' ') ? atom.text.slice(1) : atom.text;
      if (!next) continue;
      text += next;
      trimEnd = next.endsWith(' ');
      collapseSpace = trimEnd || next.endsWith('\n');
    } else {
      tape.push({ at: text.length, ...(atom.id ? { id: atom.id } : {}), text: atom.text });
      collapseSpace = false;
      trimEnd = false;
    }
  }
  return completed;
}

function forumSelectionUnitsWithBlockBreak(units: readonly ForumSelectionUnit[]) {
  if (!units.length) return [];
  const completed = completeForumSelectionUnits(units);
  const last = completed.at(-1);
  if (last?.kind !== 'atom' || last.atom.kind !== 'separator' || last.atom.text !== '\n') {
    completed.push(SELECTION_NEWLINE);
  }
  return completed;
}

// Fragments, galleries and cells check subtree depth before collecting their selection.
function nodeSelectionUnits(node: PlanningNode, tagName = nodeTagName(node)): readonly ForumSelectionUnit[] {
  if (!tagName) {
    const text = planningNodeText(node);
    return text ? [selectionTextUnit(text)] : [];
  }
  if (tagName === 'br') return [{ atom: { kind: 'break' }, kind: 'atom' }];
  if (tagName === 'hr') return [SELECTION_NEWLINE];
  if (tagName === 'script' || tagName === 'style') return [];
  if (tagName === FORUM_AUDIO_TAG || tagName === FORUM_MATH_BLOCK_TAG || tagName === FORUM_MATH_INLINE_TAG) {
    const text = tagName === FORUM_AUDIO_TAG ? '音频' : planningNodeText(node);
    if (!text) return [];
    const media: ForumSelectionUnit = { atom: { kind: 'media', text }, kind: 'atom' };
    if (tagName === FORUM_MATH_INLINE_TAG) return [media];
    return [SELECTION_BOUNDARY, media, SELECTION_BOUNDARY, SELECTION_NEWLINE];
  }
  if (FORUM_SELECTION_MEDIA_TAGS.has(tagName)) {
    const label = nodeAttribute(node, 'alt') || nodeAttribute(node, 'title');
    const media: ForumSelectionUnit = { atom: { kind: 'media', text: label }, kind: 'atom' };
    // Block images are separate views. Keep their label and line ending outside the native text offsets.
    if (tagName === 'img') return [SELECTION_LINE_BOUNDARY, media, SELECTION_NEWLINE];
    if (tagName === FORUM_VIDEO_TAG) return [SELECTION_BOUNDARY, media, SELECTION_BOUNDARY];
    if (tagName === FORUM_STICKER_TAG || tagName === FORUM_VIDEO_STICKER_TAG) {
      const spaces = nodeAttribute(node, STICKER_SPACE_ATTR);
      return [
        spaces === 'before' || spaces === 'both' ? SELECTION_SPACE : SELECTION_BOUNDARY,
        media,
        spaces === 'after' || spaces === 'both' ? SELECTION_SPACE : SELECTION_BOUNDARY
      ];
    }
    if (ownMediaSlots(node, tagName)) return [media];
    return label ? [selectionTextUnit(label)] : [];
  }
  const childUnits = collectChildSelectionUnits(node.childNodes || []);
  if (tagName === FORUM_STICKER_ROW_TAG || tagName === FORUM_INLINE_MEDIA_LINE_TAG) {
    return mediaLineSelection(node, tagName, childUnits, true, true);
  }
  return FORUM_CONTENT_BLOCK_TAGS.has(tagName) ? forumSelectionUnitsWithBlockBreak(childUnits) : childUnits;
}

function mediaLineSelection(
  node: PlanningNode,
  tagName: string,
  units: readonly ForumSelectionUnit[],
  first: boolean,
  last: boolean
) {
  const join = tagName === FORUM_STICKER_ROW_TAG && nodeAttribute(node, STICKER_JOIN_ATTR);
  const start = !first || join === 'before' || join === 'both' ? SELECTION_BOUNDARY : SELECTION_LINE_BOUNDARY;
  const content = !last || join === 'after' || join === 'both' ? units : forumSelectionUnitsWithBlockBreak(units);
  return [start, ...content];
}

function collectChildSelectionUnits(children: readonly PlanningNode[]): readonly ForumSelectionUnit[] {
  const units: ForumSelectionUnit[] = [];
  let trailingBreak = -1;
  for (const child of children) {
    const tag = nodeTagName(child);
    const parts = nodeSelectionUnits(child, tag);
    if (children.length === 1 && tag !== 'br') return parts;
    // Only whitespace text nodes can follow a collapsed final break.
    if (tag) trailingBreak = tag === 'br' ? units.length : -1;
    else if (trailingBreak >= 0) {
      const unit = parts[0];
      if (unit?.kind === 'atom' && unit.atom.kind === 'text' && unit.atom.text !== ' ') trailingBreak = -1;
    }
    for (const unit of parts) units.push(unit);
  }
  if (trailingBreak >= 0) {
    units.length = trailingBreak;
    units.push({ atom: { collapsed: true, kind: 'break' }, kind: 'atom' });
  }
  return units;
}

function analyzeNodes(
  postorder: readonly PlanningNode[],
  resolveImageUrl: ForumImageUrlResolver,
  typedDirectiveFromNode: (node: PlanningNode, tagName: string) => TypedForumContentDirective | null
) {
  const isBlockCodeNode = createBlockCodeClassifier();
  const analysis: NodeAnalysis = new Map();
  for (const node of postorder) {
    const children = node.childNodes || [];
    const tagName = nodeTagName(node);
    const textChars = tagName ? 0 : node instanceof TextNode ? node.rawText.length : node.toString().length;
    const directive = tagName || children.length ? typedDirectiveFromNode(node, tagName) : null;
    const mediaSlots = tagName ? ownMediaSlots(node, tagName) : 0;
    // Mixed photos also use forum-inline-image, but can expand to the full content width.
    const inlineImages =
      tagName === FORUM_INLINE_IMAGE_TAG &&
      mediaSlots &&
      isInlineForumImage(htmlElementAttributes(node), resolveImageUrl)
        ? mediaSlots
        : 0;
    const info: AnalyzedNode = {
      domNodes: 1,
      elementDepth: 0,
      inlineImages,
      mediaSlots,
      serializedChars: tagName ? tagName.length * 2 + String(node.rawAttrs || '').length + 5 : textChars,
      textChars,
      directive,
      containsTypedDirective: Boolean(directive),
      containsSemantic:
        Boolean(directive) ||
        tagName === 'pre' ||
        (tagName === 'code' && isBlockCodeNode(node)) ||
        tagName === 'table' ||
        tagName === 'details' ||
        tagName === 'blockquote' ||
        tagName === 'ol' ||
        tagName === 'ul' ||
        tagName === FORUM_TERMINAL_REPORT_TAG ||
        tagName === FORUM_TERMINAL_TAB_TAG ||
        (tagName === 'div' && (isDiscourseImageCarousel(node) || isTerminalCodeNode(node))) ||
        // A video sticker in a sticker row is an attachment. Promoting it to an independent
        // island would reopen the enclosing paragraph before and after the row.
        (PLANNED_ISLAND_TAGS.has(tagName) &&
          !(tagName === FORUM_VIDEO_STICKER_TAG && nodeAttribute(node, 'data-forum-sticker-row') === 'true'))
    };
    // Postorder gives each parent all its children's metrics and directives in one pass.
    for (const child of children) {
      const childInfo = analysis.get(child)!;
      // The inline renderer replaces the whole element. Its escaped fallback label
      // costs markup bytes but never creates a second text run.
      if (inlineImages && children.length === 1 && child instanceof TextNode) {
        info.serializedChars += childInfo.serializedChars;
        continue;
      }
      addNodeMetrics(info, childInfo);
      info.containsSemantic ||= childInfo.containsSemantic;
      info.containsTypedDirective ||= childInfo.containsTypedDirective;
    }
    if (tagName) info.elementDepth++;
    analysis.set(node, info);
  }
  return { byNode: analysis, isBlockCodeNode };
}

function fragmentFitsRow(metrics: FragmentMetrics, reserved: HtmlFragmentReserve = EMPTY_FRAGMENT_RESERVE) {
  return (
    reserved.domNodes + metrics.domNodes <= MAX_DOM_NODES_PER_PLANNED_ROW &&
    metrics.mediaSlots - metrics.inlineImages <= MAX_NON_INLINE_MEDIA_PER_ROW &&
    reserved.serializedChars + metrics.serializedChars <= MAX_SERIALIZED_CHARS_PER_PLANNED_ROW &&
    metrics.textChars <= MAX_UNSPLIT_TEXT_CHARS
  );
}

// Like continuous prose, text with small attachments can exceed the text target.
// Still bound the rendered nodes and all markup, including image URLs and labels.
function fitsInlineProse(metrics: FragmentMetrics, reserved: HtmlFragmentReserve) {
  return (
    metrics.inlineImages > 0 &&
    metrics.inlineImages === metrics.mediaSlots &&
    reserved.domNodes + metrics.domNodes <= MAX_DOM_NODES_PER_PLANNED_ROW &&
    reserved.serializedChars + metrics.serializedChars - metrics.textChars <= MAX_SERIALIZED_CHARS_PER_PLANNED_ROW
  );
}

function metricsFitRow(
  metrics: NodeMetrics,
  preservedParentDepth = 0,
  reserved: HtmlFragmentReserve = EMPTY_FRAGMENT_RESERVE
) {
  return fragmentFitsRow(metrics, reserved) && preservedParentDepth + metrics.elementDepth <= MAX_PLANNED_ELEMENT_DEPTH;
}

export function canCoalesceForumContentRows(budgets: readonly ForumContentMaterializationBudget[]) {
  const metrics = emptyNodeMetrics();
  let regionCount = 0;
  for (const budget of budgets) {
    if (!(budget.regionCount > 0)) continue;
    if (!budget.metrics) return false;
    addNodeMetrics(metrics, budget.metrics);
    regionCount += budget.regionCount;
  }
  return metricsFitRow(metrics) && (regionCount <= 1 || metrics.textChars <= TARGET_TEXT_CHARS_PER_PLANNED_ROW);
}

const FALLBACK_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
]);

const FALLBACK_STRUCTURE_TOKEN_PATTERN = /<!--[\s\S]*?-->|<![^>]*>|<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi;

function fallbackStructureMetrics(html: string) {
  const stack: string[] = [];
  FALLBACK_STRUCTURE_TOKEN_PATTERN.lastIndex = 0;
  let consumedLength = 0;
  let domNodes = 0;
  let elementCount = 0;
  let hasComment = false;
  let elementDepth = 0;
  let malformed = false;
  let match: RegExpExecArray | null;
  while ((match = FALLBACK_STRUCTURE_TOKEN_PATTERN.exec(html))) {
    if (html.slice(consumedLength, match.index).trim()) domNodes += 1;
    const token = match[0];
    const tagName = (match[1] || '').toLowerCase();
    if (!tagName) {
      domNodes += 1;
      hasComment = true;
    } else if (token.charCodeAt(1) === 47) {
      if (stack.at(-1) === tagName) {
        stack.pop();
      } else {
        malformed = true;
      }
    } else {
      domNodes += 1;
      elementCount += 1;
      if (!FALLBACK_VOID_TAGS.has(tagName) && !/\/\s*>$/.test(token)) {
        stack.push(tagName);
        elementDepth = Math.max(elementDepth, stack.length);
      }
    }
    consumedLength = FALLBACK_STRUCTURE_TOKEN_PATTERN.lastIndex;
  }
  if (html.slice(consumedLength).trim()) domNodes += 1;
  return { domNodes, elementCount, elementDepth, hasComment, malformed: malformed || stack.length > 0 };
}

function fallbackFragmentFitsRow(fragment: HtmlFragment) {
  if (!fragmentFitsRow(fragment)) return false;
  const structure = fallbackStructureMetrics(fragment.html);
  return (
    !structure.malformed &&
    structure.domNodes <= MAX_DOM_NODES_PER_PLANNED_ROW &&
    structure.elementDepth <= MAX_PLANNED_ELEMENT_DEPTH
  );
}

function previousCodePointStart(value: string, index: number) {
  if (index <= 0) return 0;
  return index >= 2 && /[\uD800-\uDBFF]/.test(value[index - 2]) && /[\uDC00-\uDFFF]/.test(value[index - 1])
    ? index - 2
    : index - 1;
}

function unsafeGraphemeContinuation(codePoint: number | undefined) {
  return (
    codePoint === 0x200d ||
    (codePoint !== undefined && codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint !== undefined && codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint !== undefined && codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint !== undefined && codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint !== undefined && codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint !== undefined && codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint !== undefined && codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) ||
    (codePoint !== undefined && codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

function safeTextSplitIndex(value: string, desiredIndex: number) {
  let index = Math.max(1, Math.min(desiredIndex, value.length));
  const lastEntityStart = value.lastIndexOf('&', index - 1);
  const lastEntityEnd = value.lastIndexOf(';', index - 1);
  if (lastEntityStart > lastEntityEnd && value.slice(index, lastEntityStart + 65).includes(';')) {
    index = lastEntityStart;
  }
  while (index > 0 && index < value.length) {
    if (/[\uD800-\uDBFF]/.test(value[index - 1]) && /[\uDC00-\uDFFF]/.test(value[index])) {
      index -= 1;
      continue;
    }
    const nextCodePoint = value.codePointAt(index);
    const previousStart = previousCodePointStart(value, index);
    const previousCodePoint = value.codePointAt(previousStart);
    const splitRegionalPair =
      previousCodePoint !== undefined &&
      nextCodePoint !== undefined &&
      previousCodePoint >= 0x1f1e6 &&
      previousCodePoint <= 0x1f1ff &&
      nextCodePoint >= 0x1f1e6 &&
      nextCodePoint <= 0x1f1ff;
    if (unsafeGraphemeContinuation(nextCodePoint) || previousCodePoint === 0x200d || splitRegionalPair) {
      index = previousStart;
      continue;
    }
    break;
  }
  return Math.max(1, index);
}

function textFragment(html: string): HtmlFragment {
  return {
    domNodes: 1,
    html,
    inlineImages: 0,
    mediaSlots: 0,
    selectionUnits: [selectionTextUnit(new TextNode(html).text)],
    serializedChars: html.length,
    textChars: html.length
  };
}

function textFragments(text: string): HtmlFragment[] {
  const fragments: HtmlFragment[] = [];
  let remaining = text;
  while (remaining.length > MAX_UNSPLIT_TEXT_CHARS) {
    const candidate = remaining.slice(0, MAX_UNSPLIT_TEXT_CHARS);
    const whitespace = Math.max(candidate.lastIndexOf('\n'), candidate.lastIndexOf(' '), candidate.lastIndexOf('\t'));
    const requestedSplitAt = whitespace > MAX_UNSPLIT_TEXT_CHARS / 2 ? whitespace + 1 : candidate.length;
    const splitAt = safeTextSplitIndex(remaining, requestedSplitAt);
    fragments.push(textFragment(remaining.slice(0, splitAt)));
    remaining = remaining.slice(splitAt);
  }
  fragments.push(textFragment(remaining));
  return fragments;
}

function continuationRawAttrs(rawAttrs: string, index: number) {
  return index ? rawAttrsWithoutValue(rawAttrs, 'id|name') : rawAttrs;
}

function rawAttrsWithoutValue(rawAttrs: string, name: string) {
  // Consume unrelated whitespace as one run instead of retrying at each space.
  const attribute = new RegExp(`(?:^|\\s+)(?:${name})\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)|(\\s+)`, 'gi');
  return rawAttrs.replace(attribute, '$1').trim();
}

function rawAttrsWithValue(rawAttrs: string, name: string, value: string) {
  const withoutValue = rawAttrsWithoutValue(rawAttrs, name);
  return `${withoutValue}${withoutValue ? ' ' : ''}${name}="${value}"`;
}

function rawAttrsWithStyle(rawAttrs: string, declaration: string) {
  const current = fallbackAttribute(rawAttrs, 'style');
  const separator = current && !current.trimEnd().endsWith(';') ? '; ' : current ? ' ' : '';
  return rawAttrsWithValue(rawAttrs, 'style', `${current}${separator}${declaration}`);
}

function stripCompilerOwnedAttributes(html: string, preserveNavigation = false) {
  if (!/data-(?:wz|forum-reply)-/i.test(html)) return html;
  return html.replace(/<[a-z][a-z0-9-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag) =>
    tag.replace(
      /"[^"]*"|'[^']*'|\s+(data-(?:wz|forum-reply)-[^\s=/>]+)(?=[\s=/>])(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?|\s+/gi,
      (match, compilerOwnedName: string | undefined) =>
        compilerOwnedName && (!preserveNavigation || /^data-wz-/i.test(compilerOwnedName)) ? '' : match
    )
  );
}

// Site callbacks may insert children under a void tag. Inspect the tree, not its serialized HTML.
function indexContentElements(body: HTMLElement) {
  const asides: HTMLElement[] = [];
  let links = false;
  let media = false;
  walkHtmlElements(body, (node, tag) => {
    if (tag === 'aside') asides.push(node);
    if (tag === 'a') links = true;
    if (tag === 'img' || tag === FORUM_STICKER_TAG || tag === FORUM_VIDEO_STICKER_TAG) media = true;
    if (node.rawAttrs && /data-(?:wz|forum-reply)-/i.test(node.rawAttrs)) {
      for (const name of Object.keys(node.rawAttributes)) {
        if (/^data-(?:wz|forum-reply)-/i.test(name)) node.removeAttribute(name);
      }
    }
  });
  return { asides, links, media: media || asides.length > 0 };
}

function elementHtmlWithChildren(node: unknown, childrenHtml: string, rawAttrsOverride?: string) {
  const element = node as { rawAttrs?: unknown; rawTagName?: unknown; tagName?: unknown };
  const tagName = nodeTagName(element);
  const rawAttrs = rawAttrsOverride ?? String(element.rawAttrs || '').trim();
  return `<${tagName}${rawAttrs ? ` ${rawAttrs}` : ''}>${childrenHtml}</${tagName}>`;
}

function generatedWrapperAttributeReserve(tagName: string, orderedListValue?: number) {
  return (tagName === 'ol' ? 32 : 0) + (tagName === 'li' && orderedListValue !== undefined ? 64 : 0);
}

const FALLBACK_MEDIA_TAG_PATTERN = new RegExp(
  `<(img|audio|video|iframe|${FORUM_AUDIO_TAG}|${FORUM_VIDEO_TAG}|${FORUM_VIDEO_STICKER_TAG}|${FORUM_INLINE_IMAGE_TAG}|${FORUM_STICKER_TAG}|${FORUM_LINK_CARD_TAG})(?![a-z0-9-])[^>]*>`,
  'gi'
);

// Callers use fixed attribute names, never values from the document.
const fallbackAttributePatterns = new Map<string, RegExp>();

function rawFallbackAttribute(tag: string, name: string) {
  let pattern = fallbackAttributePatterns.get(name);
  if (!pattern) {
    pattern = new RegExp(`\\b${name}\\s*=\\s*(?:(["'])(.*?)\\1|([^\\s>]+))`, 'i');
    fallbackAttributePatterns.set(name, pattern);
  }
  const match = pattern.exec(tag);
  const raw = match?.[2] ?? match?.[3] ?? '';
  return raw.includes('&') ? decodeHTMLAttribute(raw) : raw;
}

function fallbackAttribute(tag: string, name: string) {
  return rawFallbackAttribute(tag, name).trim();
}

function fallbackMediaSlots(match: RegExpExecArray) {
  const tag = match[0];
  const name = match[1].toLowerCase();
  if (name === 'video') return 1 + Number(Boolean(fallbackAttribute(tag, 'poster')));
  return name.startsWith('forum-') ? mediaSourceCount(tag, name, fallbackAttribute) : 1;
}

function fallbackMediaFragments(html: string) {
  const fragments: HtmlFragment[] = [];
  let currentHtml = '';
  let currentMediaSlots = 0;
  let consumedLength = 0;
  const flush = () => {
    if (!currentHtml) return;
    fragments.push({
      domNodes: currentMediaSlots + 1,
      html: currentHtml,
      inlineImages: 0,
      mediaSlots: currentMediaSlots,
      serializedChars: currentHtml.length,
      textChars: currentHtml.replace(/<[^>]+>/g, '').length
    });
    currentHtml = '';
    currentMediaSlots = 0;
  };
  FALLBACK_MEDIA_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FALLBACK_MEDIA_TAG_PATTERN.exec(html))) {
    const prefix = html.slice(consumedLength, match.index);
    const tag = match[0];
    const mediaSlots = fallbackMediaSlots(match);
    currentHtml += prefix;
    if (currentHtml && currentMediaSlots > 0 && currentMediaSlots + mediaSlots > MAX_NON_INLINE_MEDIA_PER_ROW) {
      flush();
    }
    currentHtml += tag;
    currentMediaSlots += mediaSlots;
    consumedLength = FALLBACK_MEDIA_TAG_PATTERN.lastIndex;
  }
  currentHtml += html.slice(consumedLength);
  flush();
  return fragments;
}

function fallbackNoticeFragment(html = CONTENT_TOO_COMPLEX_NOTICE_HTML): HtmlFragment {
  return {
    domNodes: 2,
    html,
    incomplete: true,
    inlineImages: 0,
    mediaSlots: 0,
    selectionUnits: forumSelectionUnitsForBlockText('内容过于复杂，请在原站查看。'),
    serializedChars: html.length,
    textChars: 16
  };
}

function standaloneFallbackMediaHtml(tag: string) {
  const tagName = tag.match(/^<\s*([a-z][a-z0-9-]*)/i)?.[1]?.toLowerCase() || '';
  if (!tagName || FALLBACK_VOID_TAGS.has(tagName) || /\/\s*>$/.test(tag)) return tag;
  return `${tag}</${tagName}>`;
}

function failClosedFallbackFragments(fragment: HtmlFragment) {
  if (fallbackFragmentFitsRow(fragment)) return [fragment];
  const mediaFragments: HtmlFragment[] = [];
  FALLBACK_MEDIA_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FALLBACK_MEDIA_TAG_PATTERN.exec(fragment.html))) {
    const html = standaloneFallbackMediaHtml(match[0]);
    const mediaFragment = {
      domNodes: 1,
      html,
      inlineImages: 0,
      mediaSlots: fallbackMediaSlots(match),
      serializedChars: html.length,
      textChars: 0
    };
    if (fallbackFragmentFitsRow(mediaFragment)) mediaFragments.push(mediaFragment);
  }
  return packFragments([fallbackNoticeFragment(), ...mediaFragments]).map((candidate) =>
    fallbackFragmentFitsRow(candidate) ? candidate : fallbackNoticeFragment()
  );
}

function planForumContentFallback(clean: string): HtmlFragment[] {
  const fragments = fallbackMediaFragments(clean);
  if (fragments.length <= 1) {
    const fragment = fragments[0];
    return fragment && fallbackFragmentFitsRow(fragment) ? fragments : [fallbackNoticeFragment()];
  }
  const outer = clean.match(/^<([a-z][a-z0-9-]*)\b[^>]*>/i);
  const closing = outer ? clean.match(new RegExp(`</${outer[1]}\\s*>$`, 'i')) : null;
  const innerStart = outer?.[0].length || 0;
  const innerEnd = closing?.index ?? clean.length;
  const innerFragments = outer && closing ? fallbackMediaFragments(clean.slice(innerStart, innerEnd)) : fragments;
  const plannedFragments =
    outer && closing
      ? innerFragments.map((fragment) => ({
          domNodes: fragment.domNodes + 1,
          html: `${outer[0]}${fragment.html}${closing[0]}`,
          inlineImages: 0,
          mediaSlots: fragment.mediaSlots,
          serializedChars: outer[0].length + fragment.serializedChars + closing[0].length,
          textChars: fragment.textChars
        }))
      : fragments;
  return plannedFragments.flatMap(failClosedFallbackFragments);
}

function packFragments(fragments: HtmlFragment[], reserved: HtmlFragmentReserve = EMPTY_FRAGMENT_RESERVE) {
  if (fragments.length === 1 && fragments[0].html) return fragments;
  const groups: HtmlFragment[] = [];
  for (let index = 0; index < fragments.length;) {
    let leading = index;
    const first = fragments[index++];
    let metrics: FragmentMetrics = first;
    let html = first.html;
    let incomplete = first.incomplete;
    const selectionUnits: ForumSelectionUnit[] = [];
    if (first.selectionUnits) selectionUnits.push(...first.selectionUnits);
    while (index < fragments.length) {
      const next = fragments[index];
      const combined = {
        domNodes: metrics.domNodes + next.domNodes,
        inlineImages: metrics.inlineImages + next.inlineImages,
        mediaSlots: metrics.mediaSlots + next.mediaSlots,
        serializedChars: metrics.serializedChars + next.serializedChars,
        textChars: metrics.textChars + next.textChars
      };
      if (
        html &&
        (metrics.textChars >= TARGET_TEXT_CHARS_PER_PLANNED_ROW || !fragmentFitsRow(combined, reserved)) &&
        !fitsInlineProse(combined, reserved)
      )
        break;
      index++;
      html += next.html;
      incomplete ||= next.incomplete;
      metrics = combined;
      if (next.selectionUnits) selectionUnits.push(...next.selectionUnits);
    }
    if (html) {
      // The HTML renderer drops formatting whitespace around blocks, not explicit breaks.
      let trailing = index - 1;
      while (leading < trailing && /^[\t\n\f\r ]*$/.test(fragments[leading].html)) leading++;
      while (trailing > leading && /^[\t\n\f\r ]*$/.test(fragments[trailing].html)) trailing--;
      groups.push({
        ...metrics,
        html,
        ...(incomplete && { incomplete }),
        leadingBlock: fragments[leading].leadingBlock,
        trailingBlock: fragments[trailing].trailingBlock,
        ...(selectionUnits.length ? { selectionUnits } : {})
      });
    }
  }
  return groups;
}

function flattenDescendantsAtDepthLimit(node: PlanningNode, analysis: NodeAnalysis) {
  const fragments: HtmlFragment[] = [];
  const pending = [...(node.childNodes || [])].reverse();
  while (pending.length) {
    const current = pending.pop()!;
    const tagName = nodeTagName(current);
    if (!tagName) {
      fragments.push(...textFragments(current.toString()));
      continue;
    }
    if (ownMediaSlots(current) > 0 || !current.childNodes?.length) {
      const currentMetrics = analysis.get(current);
      if (currentMetrics && metricsFitRow(currentMetrics)) {
        fragments.push(fragmentFromMetrics(current.toString(), currentMetrics, nodeSelectionUnits(current, tagName)));
      } else {
        fragments.push(fallbackNoticeFragment());
      }
      continue;
    }
    const children = current.childNodes || [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push(children[index]);
    }
  }
  return packFragments(fragments);
}

function isProseTag(tag: string): tag is ForumProseTag {
  return /^(?:p|h[1-6]|hr)$/.test(tag);
}

function fragmentNode(
  node: PlanningNode,
  analysis: NodeAnalysis,
  preservedParentDepth: number,
  traversalDepth = 0,
  orderedListValue?: number,
  preservedParentReserve: HtmlFragmentReserve = EMPTY_FRAGMENT_RESERVE
): HtmlFragment | HtmlFragment[] {
  const nodeMetrics = analysis.get(node)!;
  const tagName = nodeTagName(node);
  const fits = metricsFitRow(nodeMetrics, preservedParentDepth, preservedParentReserve);
  const numberedItem = tagName === 'li' && orderedListValue !== undefined;
  const block = isProseTag(tagName) ? { leadingBlock: node, trailingBlock: node } : undefined;
  if (fits && tagName && !numberedItem) {
    const fragment = fragmentFromMetrics(node.toString(), nodeMetrics, nodeSelectionUnits(node, tagName));
    return block ? { ...fragment, ...block } : fragment;
  }
  if (tagName === 'summary' || PLANNED_ISLAND_TAGS.has(tagName)) {
    return fallbackNoticeFragment(tagName === 'summary' ? CONTENT_TOO_COMPLEX_SUMMARY_HTML : undefined);
  }
  const rawAttrs = String(node.rawAttrs || '').trim();
  const wrapperSerializedChars = tagName.length * 2 + rawAttrs.length + 5;
  // Keep continuous selectable prose intact even beyond the target row size.
  if (
    (nodeMetrics.mediaSlots === 0 || fitsInlineProse(nodeMetrics, preservedParentReserve)) &&
    preservedParentDepth + nodeMetrics.elementDepth <= MAX_PLANNED_ELEMENT_DEPTH &&
    (!tagName || wrapperSerializedChars < MAX_SERIALIZED_CHARS_PER_PLANNED_ROW)
  ) {
    const html = node.toString();
    if (!/^\s*(?:<(?:!--|!|\/)|&lt;!--|<p\b[^>]*>\s*&lt;!--)/i.test(html)) {
      const fragment = fragmentFromMetrics(html, nodeMetrics, nodeSelectionUnits(node, tagName));
      return block ? { ...fragment, ...block } : fragment;
    }
  }
  if (!tagName) return textFragments(node.toString());
  if (fits && numberedItem) {
    const attrs = rawAttrsWithValue(rawAttrs, 'value', String(orderedListValue));
    const html = elementHtmlWithChildren(node, (node.childNodes || []).join(''), attrs);
    return fragmentFromMetrics(html, nodeMetrics, nodeSelectionUnits(node, tagName), html.length);
  }
  if (ownMediaSlots(node, tagName) > 0 || !node.childNodes?.length) return fallbackNoticeFragment();

  if (traversalDepth >= MAX_PLANNED_ELEMENT_DEPTH) {
    return flattenDescendantsAtDepthLimit(node, analysis);
  }

  const discourseCallout = isPlannedDiscourseCallout(node);
  const canPreserveWrapper =
    preservedParentDepth < MAX_PLANNED_ELEMENT_DEPTH - 1 &&
    wrapperSerializedChars < MAX_SERIALIZED_CHARS_PER_PLANNED_ROW;
  const generatedAttributeReserve = generatedWrapperAttributeReserve(tagName, orderedListValue);
  const childPreservedParentReserve = canPreserveWrapper
    ? combinedFragmentReserve(preservedParentReserve, {
        domNodes: 1,
        serializedChars: wrapperSerializedChars + generatedAttributeReserve
      })
    : preservedParentReserve;
  const orderedListStartCandidate = Number.parseInt(nodeAttribute(node, 'start'), 10);
  const orderedListStart = Number.isNaN(orderedListStartCandidate) ? 1 : orderedListStartCandidate;
  let nextOrderedListValue = orderedListStart;
  const childPreservedParentDepth = canPreserveWrapper ? preservedParentDepth + 1 : preservedParentDepth;
  const childFragments = node.childNodes.flatMap((child) => {
    if (discourseCallout && isDiscourseCalloutTitle(child)) {
      const metrics = analysis.get(child);
      if (!metrics || !metricsFitRow(metrics, childPreservedParentDepth, childPreservedParentReserve)) {
        return fallbackNoticeFragment(CONTENT_TOO_COMPLEX_CALLOUT_TITLE_HTML);
      }
    }
    let childOrderedListValue: number | undefined;
    if (tagName === 'ol' && nodeTagName(child) === 'li') {
      const explicitValue = Number.parseInt(nodeAttribute(child, 'value'), 10);
      childOrderedListValue = Number.isNaN(explicitValue) ? nextOrderedListValue : explicitValue;
      nextOrderedListValue = childOrderedListValue + 1;
    }
    return fragmentNode(
      child,
      analysis,
      childPreservedParentDepth,
      traversalDepth + 1,
      childOrderedListValue,
      childPreservedParentReserve
    );
  });
  const groups = packFragments(childFragments, childPreservedParentReserve);
  if (!canPreserveWrapper) {
    return groups;
  }
  if (groups.some((group) => !fragmentFitsRow(group, childPreservedParentReserve))) {
    return packFragments(childFragments, preservedParentReserve);
  }
  return groups.map((group, index) => {
    let groupRawAttrs = continuationRawAttrs(rawAttrs, index);
    if (tagName === 'li' && orderedListValue !== undefined) {
      groupRawAttrs = rawAttrsWithValue(groupRawAttrs, 'value', String(orderedListValue));
      if (index > 0) {
        groupRawAttrs = rawAttrsWithStyle(groupRawAttrs, 'list-style-type: none');
      }
    }
    if (tagName === 'ol') {
      const firstListItemTag = group.html.match(/<li\b[^>]*>/i)?.[0] || '';
      const firstListItemValue = Number.parseInt(fallbackAttribute(firstListItemTag, 'value'), 10);
      groupRawAttrs = rawAttrsWithValue(
        groupRawAttrs,
        'start',
        String(Number.isNaN(firstListItemValue) ? orderedListStart : firstListItemValue)
      );
    }
    return {
      ...group,
      ...block,
      ...(tagName === FORUM_STICKER_ROW_TAG || tagName === FORUM_INLINE_MEDIA_LINE_TAG
        ? {
            selectionUnits: mediaLineSelection(
              node,
              tagName,
              group.selectionUnits || [],
              index === 0,
              index === groups.length - 1
            )
          }
        : {}),
      domNodes: group.domNodes + 1,
      html: elementHtmlWithChildren(node, group.html, groupRawAttrs),
      serializedChars: group.serializedChars + tagName.length * 2 + groupRawAttrs.length + 5
    };
  });
}

const VIDEO_ELEMENT = `<${FORUM_VIDEO_TAG}\\b([^>]*)>(?:(?!<\\/${FORUM_VIDEO_TAG}\\b)[\\s\\S])*<\\/${FORUM_VIDEO_TAG}\\s*>`;
const DIRECT_VIDEO = new RegExp(`^${VIDEO_ELEMENT}$`, 'i');
const COMPACT_VIDEO = new RegExp(
  `^<div\\b(?=[^>]*\\bclass=(?:"${FORUM_COMPACT_CONTENT_CLASS}"|'${FORUM_COMPACT_CONTENT_CLASS}'))[^>]*>${VIDEO_ELEMENT}<\\/div\\s*>$`,
  'i'
);

function standaloneForumVideo(html: string) {
  const attributes = DIRECT_VIDEO.exec(html)?.[1] || COMPACT_VIDEO.exec(html)?.[1];
  if (!attributes) return null;
  const src = fallbackAttribute(attributes, 'src');
  if (!src) return null;
  const poster = fallbackAttribute(attributes, 'poster');
  const contentType = rawFallbackAttribute(attributes, 'data-stream-type') === 'hls' ? ('hls' as const) : undefined;
  const referrerPolicy = normalizeMediaReferrerPolicy(rawFallbackAttribute(attributes, 'referrerpolicy'));
  return {
    src,
    ...(contentType ? { contentType } : {}),
    ...(poster ? { poster } : {}),
    ...(referrerPolicy ? { referrerPolicy } : {})
  };
}

function compileRoleIncludesPolls(role: ForumContentCompileRole, source: Source) {
  if (role === 'signature') return false;
  if (role === 'opening') return isDiscourseSource(source) || source === 'nodeseek';
  if (role === 'quoted-reply') return isDiscourseSource(source);
  return true;
}

function pollMarkerAttribute(source: Source) {
  return isDiscourseSource(source) ? 'name' : source === 'nodeseek' ? 'id' : null;
}

export function forumPollMarker(source: Source, pollList: readonly TopicPoll[]) {
  const attribute = pollMarkerAttribute(source);
  if (!attribute) return null;
  let polls: Map<string, number> | undefined;
  for (const [index, poll] of pollList.entries()) {
    const key = poll[attribute];
    if (key) (polls ??= new Map()).set(key, index);
  }
  const tag = attribute === 'name' ? FORUM_DISCOURSE_POLL_TAG : FORUM_NODESEEK_POLL_TAG;
  return { attribute, polls, tag };
}

function compileFallbackRows(clean: string, pollList: readonly TopicPoll[], source: Source) {
  const marker = forumPollMarker(source, pollList);
  let matchedPolls: Set<number> | undefined;
  const rows: LayoutRow[] = [];
  const pending: HtmlFragment[] = [];
  const rowBase = (networkMediaCount: number) => semanticRowBase(`fallback-${rows.length}`, networkMediaCount);
  const appendHtml = (value: string) => {
    if (!value.trim()) return;
    for (const fragment of planForumContentFallback(value)) {
      pending.push({ ...fragment, domNodes: fallbackStructureMetrics(fragment.html).domNodes });
    }
  };
  const flushHtml = () => {
    for (const fragment of packFragments(pending)) {
      const html = stripCompilerOwnedAttributes(fragment.html);
      const base = { ...rowBase(fragment.mediaSlots), html, ...(fragment.incomplete && { expandedHtml: null }) };
      const video = standaloneForumVideo(html);
      rows.push(video ? { ...base, ...video, type: 'video' } : { ...base, type: 'richText' });
    }
    pending.length = 0;
  };
  if (!marker) {
    appendHtml(clean);
  } else {
    const markerPattern = new RegExp(`<${marker.tag}\\b[^>]*>\\s*</${marker.tag}\\s*>`, 'gi');
    let consumedLength = 0;
    let match: RegExpExecArray | null;
    while ((match = markerPattern.exec(clean))) {
      appendHtml(clean.slice(consumedLength, match.index));
      const pollIndex = marker.polls?.get(fallbackAttribute(match[0], marker.attribute));
      if (pollIndex !== undefined) {
        (matchedPolls ??= new Set()).add(pollIndex);
        flushHtml();
        rows.push({ ...rowBase(0), pollIndex, type: 'poll' });
      }
      consumedLength = markerPattern.lastIndex;
    }
    appendHtml(clean.slice(consumedLength));
  }
  flushHtml();
  for (let pollIndex = 0; pollIndex < pollList.length; pollIndex++) {
    if (!matchedPolls?.has(pollIndex)) rows.push({ ...rowBase(0), pollIndex, type: 'poll' });
  }
  return rows;
}

function renderedHtmlMediaSlots(html: string) {
  let mediaSlots = 0;
  FALLBACK_MEDIA_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FALLBACK_MEDIA_TAG_PATTERN.exec(html))) mediaSlots += fallbackMediaSlots(match);
  return mediaSlots;
}

function tableElementCount(html: string) {
  return html.match(/<[a-z][a-z0-9-]*\b[^>]*>/gi)?.length || 0;
}

function nodeMetricsFromRenderedHtml(
  html: string,
  kind: 'content' | 'table',
  inlineImages = 0,
  mediaSlots?: number
): NodeMetrics | null {
  const structure = fallbackStructureMetrics(html);
  if (structure.malformed) return null;
  return {
    domNodes:
      kind === 'table' ? (structure.hasComment ? tableElementCount(html) : structure.elementCount) : structure.domNodes,
    elementDepth: structure.elementDepth,
    inlineImages,
    mediaSlots: mediaSlots ?? renderedHtmlMediaSlots(html),
    serializedChars: html.length,
    textChars: html.replace(/<[^>]+>/g, '').length
  };
}

function boundedRenderedMetrics(
  html: string,
  kind: 'content' | 'table' = 'content',
  inlineImages = 0,
  mediaSlots?: number
) {
  if (html.length > MAX_SERIALIZED_CHARS_PER_PLANNED_ROW) return null;
  const metrics = nodeMetricsFromRenderedHtml(html, kind, inlineImages, mediaSlots);
  return metrics && metricsFitRow(metrics) ? metrics : null;
}

// Static output schedules its images in separate batches. Keep every structural
// limit, but do not charge all of those images to a single visible reader row.
function expandedFallbackHtml(html: string, kind: 'content' | 'table') {
  return boundedRenderedMetrics(html, kind, 0, 0) ? stripCompilerOwnedAttributes(html, true) : null;
}

type SemanticHtmlWrapper = {
  readonly node: PlanningNode;
};

type SemanticCompileContext = ReturnType<typeof analyzeNodes> & {
  readonly role: ForumContentCompileRole;
  readonly recognizesDiscourseCallouts: boolean;
};

type SemanticCompileEntry = {
  readonly node: PlanningNode;
  readonly path: string;
};

function flattenSemanticLeaf(root: HTMLElement) {
  type Work =
    | { children: Node[]; kind: 'commit'; node: HTMLElement }
    | { children: Node[]; depth: number; kind: 'visit'; node: Node };
  const children: Node[] = [];
  const pending: Work[] = [{ children, kind: 'commit', node: root }];
  for (let index = root.childNodes.length - 1; index >= 0; index -= 1) {
    pending.push({ children, depth: 1, kind: 'visit', node: root.childNodes[index] });
  }
  while (pending.length) {
    const current = pending.pop()!;
    if (current.kind === 'commit') {
      current.node.set_content(current.children);
      continue;
    }
    const { children: destination, depth, node } = current;
    if (!(node instanceof HTMLElement)) {
      destination.push(node);
      continue;
    }
    const unwrap =
      SEMANTIC_ANCESTOR_TAGS.has(nodeTagName(node)) ||
      (depth >= MAX_PLANNED_ELEMENT_DEPTH - 1 && node.childNodes.length > 0);
    const childNodes: Node[] = unwrap ? destination : [];
    if (!unwrap) {
      destination.push(node);
      pending.push({ children: childNodes, kind: 'commit', node });
    }
    for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
      pending.push({
        children: childNodes,
        depth: unwrap ? depth : depth + 1,
        kind: 'visit',
        node: node.childNodes[index]
      });
    }
  }
}

function planNodeTraversal(nodes: readonly PlanningNode[]) {
  const pending = nodes.map((node) => ({ ancestors: 0, depth: 0, node }));
  const order: PlanningNode[] = [];
  let ancestorReferences = 0;
  let fits = true;
  while (pending.length) {
    const { ancestors, depth, node } = pending.pop()!;
    order.push(node);
    const tagName = nodeTagName(node);
    const childAncestors = ancestors + Number(SEMANTIC_ANCESTOR_TAGS.has(tagName));
    // Bound output rows before copying any ancestor frames.
    const rowUpperBound = tagName
      ? 1
      : 1 +
        Math.floor(
          (node instanceof TextNode ? node.rawText.length : node.toString().length) / (MAX_UNSPLIT_TEXT_CHARS / 2)
        );
    ancestorReferences += childAncestors * rowUpperBound;
    if (depth >= MAX_PLANNED_ELEMENT_DEPTH || ancestorReferences > MAX_SEMANTIC_ANCESTOR_REFERENCES) fits = false;
    for (const child of node.childNodes || [])
      pending.push({ ancestors: childAncestors, depth: depth + 1, node: child });
  }
  // Reversing the traversal puts children before their parents in document order.
  return { fits, postorder: order.reverse() };
}

function boundedSemanticContentNodes(nodes: PlanningNode[]) {
  const { fits, postorder } = planNodeTraversal(nodes);
  if (fits) return { flattened: false, nodes, postorder };

  const isBlockCodeNode = createBlockCodeClassifier();
  const handling = new WeakMap<PlanningNode, 'leaf' | 'unwrap'>();
  for (const node of postorder) {
    const tagName = nodeTagName(node);
    if (
      tagName === 'pre' ||
      tagName === 'table' ||
      tagName === 'aside' ||
      isBlockCodeNode(node) ||
      isTerminalCodeNode(node) ||
      PLANNED_ISLAND_TAGS.has(tagName) ||
      tagName === FORUM_DISCOURSE_POLL_TAG ||
      tagName === FORUM_NODESEEK_POLL_TAG
    ) {
      handling.set(node, 'leaf');
    } else if (SEMANTIC_ANCESTOR_TAGS.has(tagName) || node.childNodes?.some((child) => handling.has(child))) {
      handling.set(node, 'unwrap');
    }
  }

  const flattened: PlanningNode[] = [];
  const remaining = [...nodes].reverse();
  while (remaining.length) {
    const node = remaining.pop()!;
    const action = handling.get(node);
    if (action !== 'unwrap') {
      if (action === 'leaf' && node instanceof HTMLElement) flattenSemanticLeaf(node);
      flattened.push(node);
      continue;
    }
    if (nodeTagName(node) === FORUM_TERMINAL_TAB_TAG) {
      const title = nodeAttribute(node, 'title').trim();
      if (title) {
        const paragraph = new HTMLElement('p', {});
        paragraph.set_content(new TextNode(escapeHtmlAttribute(title)));
        flattened.push(paragraph);
      }
    }
    const children = node.childNodes || [];
    for (let index = children.length - 1; index >= 0; index -= 1) remaining.push(children[index]);
  }
  return { flattened: true, nodes: flattened, postorder: planNodeTraversal(flattened).postorder };
}

export function contentPart(continuesPrevious: boolean, continuesNext: boolean): ForumContentPart {
  if (continuesPrevious) return continuesNext ? 'middle' : 'last';
  return continuesNext ? 'first' : 'only';
}

function semanticRowBase(
  semanticId: string,
  networkMediaCount = 0,
  { index, length } = { index: 0, length: 1 }
): ForumSemanticRowBase {
  return {
    ancestorFrames: [],
    keySuffix: `${semanticId}:${index}`,
    networkMediaCount,
    part: contentPart(index > 0, index + 1 < length),
    segmentIndex: index,
    selectionToken: EMPTY_FORUM_SELECTION_TOKEN,
    semanticId
  };
}

function prependAncestorFrame(rows: readonly LayoutRow[], seed: ForumContentAncestorFrameSeed, followsHeader = false) {
  return rows.map((row, index): LayoutRow => {
    const part = contentPart(followsHeader || index > 0, index + 1 < rows.length);
    return { ...row, ancestorFrames: [{ ...seed, part }, ...row.ancestorFrames] };
  });
}

function semanticRowMetrics(row: LayoutRow): NodeMetrics | null {
  if (row.type !== 'codeBlock')
    return 'html' in row
      ? nodeMetricsFromRenderedHtml(row.html, 'content', row.inlineImages, row.networkMediaCount)
      : null;
  return {
    domNodes: row.runs.length + 1,
    elementDepth: 2,
    inlineImages: 0,
    mediaSlots: 0,
    serializedChars: row.text.length + JSON.stringify(row.runs.map((run) => run.style || null)).length,
    textChars: row.text.length
  };
}

function codeRowsForNode(
  node: PlanningNode,
  nodePath: string,
  variant?: Extract<LayoutRow, { type: 'codeBlock' }>['variant']
): LayoutRow[] | null {
  const normalizedRuns = normalizedCodeRuns(node);
  const ownerRuns = variant
    ? normalizedRuns.map((run) => ({ ...run, text: run.text.replace(/\u00a0/g, ' ') }))
    : normalizedRuns;
  if (!ownerRuns.length) return [];
  const semanticId = `node-${nodePath}`;
  const copyText = ownerRuns.map((run) => run.text).join('');
  const selectionToken = forumSelectionTokenForBlockText(copyText);
  return [
    {
      ...semanticRowBase(semanticId),
      copyText,
      runs: ownerRuns,
      selectionToken,
      text: copyText,
      type: 'codeBlock',
      ...(variant ? { variant } : {})
    }
  ];
}

type SemanticTableRow = {
  readonly domNodes: number;
  readonly html: string;
  readonly inlineImages: number;
  readonly mediaSlots: number;
  readonly sectionAttrs: string;
  readonly sectionTag: '' | 'tbody' | 'tfoot' | 'thead';
  readonly selectionUnits: readonly ForumSelectionUnit[];
  readonly spanToFollowingRows: number;
  readonly textChars: number;
};

function tableCellSpan(raw: string, zeroSpan = 1) {
  if (!/^\d+$/.test(raw)) return 1;
  const value = Number.parseInt(raw, 10);
  return value === 0 ? zeroSpan : Math.min(value, MAX_DOM_NODES_PER_PLANNED_ROW);
}

function semanticTableRows(table: PlanningNode, analysis: NodeAnalysis) {
  const records: SemanticTableRow[] = [];
  let columns = 1;
  const appendSectionRows = (
    children: readonly PlanningNode[],
    sectionTag: SemanticTableRow['sectionTag'],
    sectionAttrs: string
  ) => {
    const rows = children.filter((child) => nodeTagName(child) === 'tr');
    rows.forEach((row, rowIndex) => {
      const cells = (row.childNodes || []).filter((child) => {
        const tagName = nodeTagName(child);
        return tagName === 'td' || tagName === 'th';
      });
      const selectionUnits: ForumSelectionUnit[] = [];
      let spanToFollowingRows = 0;
      let rowColumns = 0;
      cells.forEach((cell, cellIndex) => {
        rowColumns += tableCellSpan(nodeAttribute(cell, 'colspan'));
        // A zero rowspan reaches the end of this section.
        const rowSpan = tableCellSpan(nodeAttribute(cell, 'rowspan'), rows.length - rowIndex);
        spanToFollowingRows = Math.max(spanToFollowingRows, rowSpan - 1);
        const metrics = analysis.get(cell);
        const units = metrics && metrics.elementDepth <= MAX_PLANNED_ELEMENT_DEPTH ? nodeSelectionUnits(cell) : [];
        const last = units.at(-1);
        const end =
          last?.kind === 'atom' && last.atom.kind === 'separator' && last.atom.text === '\n'
            ? units.length - 1
            : units.length;
        for (let i = 0; i < end; i++) selectionUnits.push(units[i]);
        // Each cell separator finishes the preceding selection when the segment is encoded.
        selectionUnits.push({
          kind: 'atom',
          atom: { kind: 'separator', text: cellIndex === cells.length - 1 ? '\n' : '\t' }
        });
      });
      columns = Math.max(columns, rowColumns);
      const rowHtml = row.toString();
      records.push({
        domNodes: tableElementCount(rowHtml),
        html: rowHtml,
        inlineImages: analysis.get(row)?.inlineImages ?? 0,
        mediaSlots: renderedHtmlMediaSlots(rowHtml),
        sectionAttrs,
        sectionTag,
        selectionUnits,
        spanToFollowingRows,
        textChars: rowHtml.replace(/<[^>]+>/g, '').length
      });
    });
  };
  let directRows: PlanningNode[] = [];
  for (const child of table.childNodes || []) {
    const tagName = nodeTagName(child);
    if (!tagName) continue;
    if (tagName === 'tr') {
      directRows.push(child);
      continue;
    }
    if (directRows.length) {
      appendSectionRows(directRows, '', '');
      directRows = [];
    }
    if (tagName === 'thead' || tagName === 'tbody' || tagName === 'tfoot') {
      appendSectionRows(child.childNodes || [], tagName, String(child.rawAttrs || '').trim());
    }
  }
  if (directRows.length) appendSectionRows(directRows, '', '');
  return { rows: records, columns: Math.min(columns, MAX_DOM_NODES_PER_PLANNED_ROW) };
}

function tableHtmlForRows(table: PlanningNode, rows: readonly SemanticTableRow[], continuationIndex: number) {
  const groups: { attrs: string; html: string; tag: SemanticTableRow['sectionTag'] }[] = [];
  rows.forEach((row) => {
    const previous = groups.at(-1);
    if (previous && previous.tag === row.sectionTag && previous.attrs === row.sectionAttrs) previous.html += row.html;
    else groups.push({ attrs: row.sectionAttrs, html: row.html, tag: row.sectionTag });
  });
  const body = groups
    .map((group) => {
      if (!group.tag) return group.html;
      const attrs = continuationIndex ? continuationRawAttrs(group.attrs, continuationIndex) : group.attrs;
      return `<${group.tag}${attrs ? ` ${attrs}` : ''}>${group.html}</${group.tag}>`;
    })
    .join('');
  const attrs = continuationRawAttrs(String(table.rawAttrs || '').trim(), continuationIndex);
  return `<table${attrs ? ` ${attrs}` : ''}>${body}</table>`;
}

function nextTableSegment(
  table: PlanningNode,
  rows: readonly SemanticTableRow[],
  start: number,
  continuationIndex: number
) {
  // The table consumes one element before adding any rows or section wrappers.
  const budget = { domNodes: 1, inlineImages: 0, mediaSlots: 0, serializedChars: 0, textChars: 0 };
  const breaks: number[] = [];
  let connectedUntil = start;
  for (let index = start; index < rows.length; index++) {
    const row = rows[index];
    budget.serializedChars += row.html.length;
    if (budget.serializedChars > MAX_SERIALIZED_CHARS_PER_PLANNED_ROW) break;
    // Match the wrapper groups emitted by tableHtmlForRows, including repeated section names.
    const previous = index > start ? rows[index - 1] : null;
    if (row.sectionTag && (row.sectionTag !== previous?.sectionTag || row.sectionAttrs !== previous?.sectionAttrs)) {
      budget.domNodes++;
    }
    budget.domNodes += row.domNodes;
    budget.inlineImages += row.inlineImages;
    budget.mediaSlots += row.mediaSlots;
    budget.textChars += row.textChars;
    if (!fragmentFitsRow(budget)) break;
    connectedUntil = Math.max(connectedUntil, index + row.spanToFollowingRows);
    if (index === connectedUntil || index + 1 === rows.length) breaks.push(index + 1);
  }
  // Validate the fully wrapped HTML at the largest legal rowspan boundary.
  while (breaks.length) {
    const segment = rows.slice(start, breaks.pop()!);
    const html = tableHtmlForRows(table, segment, continuationIndex);
    const metrics = boundedRenderedMetrics(
      html,
      'table',
      segment.reduce((sum, row) => sum + row.inlineImages, 0)
    );
    if (metrics) return { html, metrics, rows: segment };
  }
  return null;
}

function tableRowsForNode(node: PlanningNode, nodePath: string, context: SemanticCompileContext): LayoutRow[] {
  const { rows, columns } = semanticTableRows(node, context.byNode);
  if (!rows.length) return [];
  const segments = [];
  for (let start = 0; start < rows.length;) {
    const segment = nextTableSegment(node, rows, start, segments.length);
    if (!segment) {
      const expanded =
        context.role === 'opening' ? expandedFallbackHtml(tableHtmlForRows(node, rows, 0), 'table') : null;
      return [compilerNoticeRow(nodePath, expanded)];
    }
    segments.push(segment);
    start += segment.rows.length;
  }
  const semanticId = `node-${nodePath}`;
  return segments.map(({ html, metrics, rows: segment }, index) => ({
    ...semanticRowBase(semanticId, metrics.mediaSlots, { index, length: segments.length }),
    ...(metrics.inlineImages ? { inlineImages: metrics.inlineImages } : {}),
    columns,
    html,
    selectionToken: forumSelectionTokenFromUnits(segment.flatMap((row) => row.selectionUnits)),
    type: 'table'
  }));
}

function compilerNoticeRow(
  nodePath: string,
  expandedHtml: string | null = null
): Extract<LayoutRow, { type: 'richText' }> {
  const semanticId = `node-${nodePath}-notice`;
  return {
    ...semanticRowBase(semanticId),
    expandedHtml,
    html: CONTENT_TOO_COMPLEX_NOTICE_HTML,
    selectionToken: forumSelectionTokenForBlockText('内容过于复杂，请在原站查看。'),
    type: 'richText'
  };
}

function wrapperReserve(wrappers: readonly SemanticHtmlWrapper[]): HtmlFragmentReserve {
  return wrappers.reduce<HtmlFragmentReserve>(
    (total, wrapper) => ({
      domNodes: total.domNodes + 1,
      serializedChars:
        total.serializedChars +
        nodeTagName(wrapper.node).length * 2 +
        String(wrapper.node.rawAttrs || '').trim().length +
        5
    }),
    EMPTY_FRAGMENT_RESERVE
  );
}

function wrapSemanticHtml(html: string, wrappers: readonly SemanticHtmlWrapper[], continuationIndex: number) {
  return wrappers.reduceRight((value, wrapper) => {
    const tagName = nodeTagName(wrapper.node);
    if (!tagName) return value;
    const attrs = continuationRawAttrs(String(wrapper.node.rawAttrs || '').trim(), continuationIndex);
    return `<${tagName}${attrs ? ` ${attrs}` : ''}>${value}</${tagName}>`;
  }, html);
}

function plainSemanticRows(
  entries: readonly SemanticCompileEntry[],
  wrappers: readonly SemanticHtmlWrapper[],
  analysis: NodeAnalysis
) {
  if (!entries.length) return [];
  const reserve = wrapperReserve(wrappers);
  const fragments = entries.flatMap((entry) =>
    fragmentNode(entry.node, analysis, wrappers.length, 0, undefined, reserve)
  );
  const groups = packFragments(fragments, reserve);
  const semanticId = `node-${entries[0].path}`;
  const hasProseWrapper = wrappers.some(({ node }) => isProseTag(nodeTagName(node)));
  return groups.map((group, index): LayoutRow => {
    // Keep compiler-owned dynamic-image ids until materialization has produced
    // every deterministic media variant. They are stripped below before any
    // row reaches a renderer.
    const html = wrapSemanticHtml(group.html, wrappers, index);
    const video = /<forum-video\b/i.test(html) ? standaloneForumVideo(html) : null;
    const networkMediaCount = group.mediaSlots === 0 && !/<video\b/i.test(html) ? 0 : renderedHtmlMediaSlots(html);
    const base = semanticRowBase(semanticId, networkMediaCount, { index, length: groups.length });
    // A line boundary ends the preceding text run, even when its media starts the next physical row.
    const units = group.selectionUnits || [];
    const nextUnit = groups[index + 1]?.selectionUnits?.[0];
    const selectionToken = forumSelectionTokenFromUnits(
      nextUnit?.kind === 'lineBoundary' ? [...units, nextUnit] : units
    );
    if (video) return { ...base, ...video, html, selectionToken, type: 'video' };

    // A row limit can fall inside a paragraph or between two complete siblings.
    // Only the former duplicates a paragraph's margins on both sides of the cut.
    const previous = groups[index - 1]?.trailingBlock;
    const next = groups[index + 1]?.leadingBlock;
    const prosePart = hasProseWrapper
      ? base.part
      : contentPart(!!previous && previous === group.leadingBlock, !!next && next === group.trailingBlock);
    const previousSiblingTag =
      previous &&
      group.leadingBlock &&
      previous !== group.leadingBlock &&
      previous.parentNode === group.leadingBlock.parentNode
        ? nodeTagName(previous)
        : undefined;
    return {
      ...base,
      ...(group.incomplete && { expandedHtml: null }),
      ...(prosePart !== 'only' ? { prosePart } : {}),
      ...(previousSiblingTag && isProseTag(previousSiblingTag) ? { previousSiblingTag } : {}),
      html,
      ...(group.inlineImages ? { inlineImages: group.inlineImages } : {}),
      selectionToken,
      type: 'richText'
    };
  });
}

function typedRowsInSubtree(node: PlanningNode, path: string, context: SemanticCompileContext): LayoutRow[] {
  const directive = context.byNode.get(node)?.directive;
  if (!directive) {
    return (node.childNodes || []).flatMap((child, index) => typedRowsInSubtree(child, `${path}.${index}`, context));
  }
  const base = semanticRowBase(`node-${path}`);
  if (directive.type === 'poll') {
    return directive.pollIndex === undefined ? [] : [{ ...base, pollIndex: directive.pollIndex, type: 'poll' }];
  }
  return [
    {
      ...base,
      ...directive,
      // Only opening posts can be shared. The reader keeps a bounded quote preview in every role.
      ...(context.role === 'opening' && { expandedHtml: stripCompilerOwnedAttributes(node.toString(), true) }),
      selectionToken: forumSelectionTokenForBlockText(directive.quote.preview || '')
    }
  ];
}

function nodeHasClass(node: PlanningNode, className: string) {
  return nodeAttribute(node, 'class').split(/\s+/).includes(className);
}

function isTerminalCodeNode(node: PlanningNode) {
  return nodeTagName(node) === 'div' && nodeHasClass(node, FORUM_TERMINAL_CODE_CLASS);
}

// A code element is a block only when it stands alone. Recompute after any tree rewrite.
function createBlockCodeClassifier() {
  let hasSingleChild: WeakMap<PlanningNode, boolean> | undefined;
  return (node: PlanningNode) => {
    if (nodeTagName(node) !== 'code') return false;
    const parent = node.parentNode;
    const parentTag = parent && nodeTagName(parent);
    if (!parent) return true;
    if (parentTag && !/^(?:article|blockquote|body|details|div|li|section)$/.test(parentTag)) return false;
    hasSingleChild ??= new WeakMap();
    let single = hasSingleChild.get(parent);
    if (single === undefined) {
      single = parent.childNodes?.filter(planningNodeHasContent).length === 1;
      hasSingleChild.set(parent, single);
    }
    return single;
  };
}

function boundedDisclosureTitle(node: PlanningNode | undefined, fallback: string, context: SemanticCompileContext) {
  const plain = (label: string) => ({
    titleLabel: label,
    networkMediaCount: 0,
    selectionToken: forumSelectionTokenForBlockText(label)
  });
  if (!node) return plain(fallback);
  const html = (node.childNodes || []).map((child) => child.toString()).join('');
  const text = planningNodeText(node).replace(/\s+/g, ' ').trim();
  const label = text || fallback;
  const media = context.byNode.get(node);
  const inlineImages = media?.inlineImages ?? 0;
  const tooLong =
    label.length > MAX_UNSPLIT_TEXT_CHARS ||
    JSON.stringify({ html, label }).length > MAX_SERIALIZED_CHARS_PER_PLANNED_ROW;
  if (tooLong || (html && !boundedRenderedMetrics(html, 'content', inlineImages))) {
    return {
      ...plain('内容过于复杂，请在原站查看。'),
      expandedHtml: context.role === 'opening' && !tooLong ? expandedFallbackHtml(html, 'content') : null
    };
  }
  // The whole header toggles the disclosure. Keep only text and semantic inline
  // images inside it, never nested actions or full-size media.
  const parts: PlanningNode[] = [];
  function append(child: PlanningNode) {
    const tag = nodeTagName(child);
    if (
      child instanceof TextNode ||
      tag === 'br' ||
      (tag === FORUM_INLINE_IMAGE_TAG && context.byNode.get(child)?.inlineImages)
    ) {
      parts.push(child);
    } else {
      child.childNodes?.forEach(append);
    }
  }
  if (inlineImages) node.childNodes?.forEach(append);
  const titleHtml = inlineImages
    ? parts.map((part) => (part instanceof TextNode ? escapeHtmlText(part.text) : part.toString())).join('')
    : undefined;
  const title = titleHtml
    ? {
        titleHtml,
        titleLabel: label,
        networkMediaCount: inlineImages,
        selectionToken: forumSelectionTokenFromUnits(
          forumSelectionUnitsWithBlockBreak(collectChildSelectionUnits(parts))
        )
      }
    : plain(label);
  // Only the opening can be shared. Store a second heading only when the interactive
  // version lost markup, and charge both strings to the same serialized budget.
  if (context.role !== 'opening' || !html.includes('<')) return title;
  if (!text && !media?.mediaSlots && !media?.containsTypedDirective) return title;
  const expandedHtml = stripCompilerOwnedAttributes(html, true);
  if (expandedHtml === titleHtml) return title;
  return {
    ...title,
    expandedHtml:
      JSON.stringify({ expandedHtml, titleHtml, titleLabel: label }).length <= MAX_SERIALIZED_CHARS_PER_PLANNED_ROW
        ? expandedHtml
        : null
  };
}

function appendDisclosureRows(
  rows: LayoutRow[],
  body: readonly LayoutRow[],
  title: PlanningNode | undefined,
  context: SemanticCompileContext,
  frame: Extract<ForumContentAncestorFrameSeed, { kind: 'callout' | 'details' }>
) {
  const framedBody = prependAncestorFrame(body, frame, true);
  const fallback = frame.kind === 'callout' ? DISCOURSE_CALLOUT_REGISTRY[frame.calloutType].title : '详情';
  const { networkMediaCount, ...heading } = boundedDisclosureTitle(title, fallback, context);
  const hasBody = body.length > 0;
  rows.push(
    {
      ...semanticRowBase(frame.semanticId, networkMediaCount, { index: 0, length: hasBody ? 2 : 1 }),
      ...heading,
      ...(frame.kind === 'callout' ? { calloutType: frame.calloutType } : {}),
      defaultExpanded: frame.defaultExpanded,
      disclosureKind: frame.kind,
      hasBody,
      type: 'disclosureHeader'
    },
    ...framedBody
  );
}

function semanticChildren(children: readonly PlanningNode[] | undefined, path: string): SemanticCompileEntry[] {
  return (children || []).map((node, index) => ({ node, path: `${path}.${index}` }));
}

function isSingleTabImage(tab: PlanningNode) {
  let node = tab;
  // A media count alone also matches a caption, a video, or an inline emoji.
  while (nodeTagName(node) !== 'img') {
    const children = node.childNodes?.filter(planningNodeHasContent);
    if (children?.length !== 1) return false;
    node = children[0];
    if (!['img', 'p', 'a', 'div', 'picture', 'span'].includes(nodeTagName(node))) return false;
  }
  return Boolean(nodeAttribute(node, 'src')) && !isInlineForumImage(htmlElementAttributes(node));
}

function terminalReportRows(
  node: PlanningNode,
  nodePath: string,
  wrappers: readonly SemanticHtmlWrapper[],
  context: SemanticCompileContext
): LayoutRow[] {
  const childEntries = semanticChildren(node.childNodes, nodePath);
  const tabEntries = childEntries.filter((entry) => nodeTagName(entry.node) === FORUM_TERMINAL_TAB_TAG);
  if (!tabEntries.length) return [compilerNoticeRow(nodePath)];

  const reportSemanticId = `node-${nodePath}`;
  let incomplete = false;
  const tabs = tabEntries.map((entry, index) => {
    const title = nodeAttribute(entry.node, 'title').trim();
    const tooLong =
      title.length > MAX_UNSPLIT_TEXT_CHARS || JSON.stringify(title).length >= MAX_SERIALIZED_CHARS_PER_PLANNED_ROW;
    incomplete ||= tooLong;
    return {
      id: `${reportSemanticId}-tab-${index}`,
      title: title && !tooLong ? title : `Tab ${index + 1}`
    };
  });
  const headerTabGroups: (typeof tabs)[] = [[]];
  // Count the opening bracket once, then a comma or the closing bracket with each tab.
  let headerChars = 1;
  for (const tab of tabs) {
    const group = headerTabGroups.at(-1)!;
    const chars = JSON.stringify(tab).length + 1;
    if (
      group.length &&
      (group.length + 1 >= MAX_DOM_NODES_PER_PLANNED_ROW || headerChars + chars > MAX_SERIALIZED_CHARS_PER_PLANNED_ROW)
    ) {
      headerTabGroups.push([tab]);
      headerChars = 1;
    } else group.push(tab);
    headerChars += chars;
  }

  const pages = tabEntries.map((entry) => {
    const rows = compileSemanticEntries(semanticChildren(entry.node.childNodes, entry.path), wrappers, context);
    const only = rows.length === 1 ? rows[0] : undefined;
    return {
      rows,
      image: only?.type === 'richText' && only.networkMediaCount === 1 && isSingleTabImage(entry.node),
      terminal: only?.type === 'codeBlock' && only.variant === 'terminal'
    };
  });
  const hasImage = pages.some((page) => page.image);
  const bodyRows = pages.flatMap(({ rows, image, terminal }, index) => {
    const tabId = tabs[index].id;
    return prependAncestorFrame(
      rows,
      {
        defaultTabId: tabs[0].id,
        kind: 'terminalTab',
        reportSemanticId,
        semanticId: tabId,
        ...(image || (terminal && hasImage) ? { imagePanel: true } : {}),
        ...(terminal ? { singleTerminalBlock: true } : {}),
        tabId
      },
      true
    );
  });
  const headerRows = headerTabGroups.map((headerTabs, index): Extract<LayoutRow, { type: 'terminalReportHeader' }> => ({
    ...semanticRowBase(reportSemanticId, 0, { index, length: headerTabGroups.length }),
    ...(incomplete && { expandedHtml: null }),
    defaultTabId: tabs[0].id,
    tabs: headerTabs,
    type: 'terminalReportHeader'
  }));
  const unexpectedRows = childEntries.flatMap((entry) =>
    nodeTagName(entry.node) !== FORUM_TERMINAL_TAB_TAG && planningNodeHasContent(entry.node)
      ? [compilerNoticeRow(entry.path)]
      : []
  );
  return [...headerRows, ...bodyRows, ...unexpectedRows];
}

function compileSemanticEntries(
  entries: readonly SemanticCompileEntry[],
  wrappers: readonly SemanticHtmlWrapper[],
  context: SemanticCompileContext
): LayoutRow[] {
  const rows: LayoutRow[] = [];
  let plainStart = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const { node, path } = entry;
    const info = context.byNode.get(node);
    if (!info?.containsSemantic) continue;
    if (plainStart < index) rows.push(...plainSemanticRows(entries.slice(plainStart, index), wrappers, context.byNode));
    plainStart = index + 1;
    if (info.directive) {
      rows.push(...typedRowsInSubtree(node, path, context));
      continue;
    }
    const tagName = nodeTagName(node);
    if (context.recognizesDiscourseCallouts && isDiscourseImageCarousel(node)) {
      const gallery = imageGalleryRowForNode(node, path, context);
      if (gallery) {
        rows.push(gallery);
        continue;
      }
    }
    if (tagName === 'summary' && info.containsTypedDirective) {
      rows.push(compilerNoticeRow(path), ...typedRowsInSubtree(node, path, context));
      continue;
    }
    if (tagName === FORUM_TERMINAL_REPORT_TAG) {
      rows.push(...terminalReportRows(node, path, wrappers, context));
      continue;
    }
    if (tagName === FORUM_TERMINAL_TAB_TAG) {
      rows.push(...compileSemanticEntries(semanticChildren(node.childNodes, path), wrappers, context));
      continue;
    }
    if (PLANNED_ISLAND_TAGS.has(tagName)) {
      rows.push(
        ...(info.containsTypedDirective
          ? [compilerNoticeRow(path), ...typedRowsInSubtree(node, path, context)]
          : plainSemanticRows([entry], wrappers, context.byNode))
      );
      continue;
    }
    if (tagName === 'pre' || context.isBlockCodeNode(node)) {
      rows.push(...(codeRowsForNode(node, path) || [compilerNoticeRow(path)]));
      continue;
    }
    if (isTerminalCodeNode(node)) {
      rows.push(...(codeRowsForNode(node, path, 'terminal') || [compilerNoticeRow(path)]));
      continue;
    }
    if (tagName === 'table') {
      for (const [captionIndex, caption] of (node.childNodes || []).entries()) {
        if (nodeTagName(caption) !== 'caption') continue;
        rows.push(
          ...compileSemanticEntries(
            semanticChildren(caption.childNodes, `${path}.caption-${captionIndex}`),
            wrappers,
            context
          )
        );
      }
      rows.push(
        ...(info.containsTypedDirective
          ? compileSemanticEntries(
              semanticChildren(node.childNodes, path).filter((child) => nodeTagName(child.node) !== 'caption'),
              [...wrappers, { node }],
              context
            )
          : tableRowsForNode(node, path, context))
      );
      continue;
    }
    if (tagName === 'details') {
      const children = node.childNodes || [];
      const summary = children.find((child) => nodeTagName(child) === 'summary');
      const bodyEntries = semanticChildren(children, path).filter((child) => child.node !== summary);
      const bodyRows = compileSemanticEntries(bodyEntries, wrappers, context);
      appendDisclosureRows(rows, bodyRows, summary, context, {
        defaultExpanded: nodeHasAttribute(node, 'open'),
        kind: 'details',
        semanticId: `node-${path}`
      });
      continue;
    }
    if (tagName === 'blockquote' && context.recognizesDiscourseCallouts && isPlannedDiscourseCallout(node)) {
      const children = node.childNodes || [];
      const title = children.find((child) => isDiscourseCalloutTitle(child));
      const content = children.find((child) => nodeHasClass(child, DISCOURSE_CALLOUT_CONTENT_CLASS));
      const bodyNodes = content ? content.childNodes || [] : children.filter((child) => child !== title);
      const bodyRows = compileSemanticEntries(
        semanticChildren(bodyNodes, `${path}.${content ? 'content' : 'body'}`),
        wrappers,
        context
      );
      appendDisclosureRows(rows, bodyRows, title, context, {
        calloutType: nodeAttribute(node, DISCOURSE_CALLOUT_TYPE_ATTRIBUTE) as DiscourseCalloutType,
        defaultExpanded: nodeAttribute(node, DISCOURSE_CALLOUT_FOLD_ATTRIBUTE) !== 'collapsed',
        kind: 'callout',
        semanticId: `node-${path}`
      });
      continue;
    }
    if (tagName === 'blockquote') {
      const bodyRows = compileSemanticEntries(semanticChildren(node.childNodes, path), wrappers, context);
      rows.push(...prependAncestorFrame(bodyRows, { kind: 'blockquote', semanticId: `node-${path}` }));
      continue;
    }
    if (tagName === 'ol' || tagName === 'ul') {
      const ordered = tagName === 'ol';
      const parsedStart = Number.parseInt(nodeAttribute(node, 'start'), 10);
      const start = Number.isNaN(parsedStart) ? 1 : parsedStart;
      let nextMarker = start;
      const listRows: LayoutRow[] = [];
      (node.childNodes || []).forEach((child, index) => {
        const childPath = `${path}.${index}`;
        if (nodeTagName(child) !== 'li') {
          listRows.push(...compileSemanticEntries([{ node: child, path: childPath }], wrappers, context));
          return;
        }
        const explicitMarker = Number.parseInt(nodeAttribute(child, 'value'), 10);
        const marker = ordered ? (Number.isNaN(explicitMarker) ? nextMarker : explicitMarker) : undefined;
        if (marker !== undefined) nextMarker = marker + 1;
        const itemRows = compileSemanticEntries(semanticChildren(child.childNodes, childPath), wrappers, context);
        const nonEmptyRows = itemRows.length
          ? itemRows
          : plainSemanticRows([{ node: child, path: childPath }], wrappers, context.byNode);
        listRows.push(
          ...prependAncestorFrame(nonEmptyRows, {
            kind: 'listItem',
            ...(marker !== undefined ? { marker } : {}),
            semanticId: `node-${childPath}`
          })
        );
      });
      rows.push(
        ...prependAncestorFrame(listRows, {
          kind: 'list',
          ordered,
          semanticId: `node-${path}`,
          ...(ordered ? { start } : {})
        })
      );
      continue;
    }
    const children = semanticChildren(node.childNodes, path);
    const rawAttrs = String(node.rawAttrs || '').trim();
    const canPreserveWrapper =
      Boolean(tagName) &&
      wrappers.length < MAX_PLANNED_ELEMENT_DEPTH - 1 &&
      tagName.length * 2 + rawAttrs.length + 5 < MAX_SERIALIZED_CHARS_PER_PLANNED_ROW;
    rows.push(...compileSemanticEntries(children, canPreserveWrapper ? [...wrappers, { node }] : wrappers, context));
  }
  if (plainStart < entries.length)
    rows.push(...plainSemanticRows(plainStart ? entries.slice(plainStart) : entries, wrappers, context.byNode));
  return rows;
}

function imageGalleryRowForNode(
  node: PlanningNode,
  nodePath: string,
  context: SemanticCompileContext
): Extract<LayoutRow, { type: 'imageGallery' }> | null {
  const metrics = context.byNode.get(node);
  if (!metrics || metrics.containsTypedDirective || !(node instanceof HTMLElement) || planningNodeText(node).trim())
    return null;
  if (!metricsFitRow({ ...metrics, mediaSlots: Math.min(3, metrics.mediaSlots) })) return null;
  const images = node.querySelectorAll('img');
  if (metrics.mediaSlots !== images.length || images.some((image) => isInlineForumImage(htmlElementAttributes(image))))
    return null;
  const slides = images.map((image) => {
    const parent = image.parentNode;
    // A picture carries the selected source's media type, even when its URL has no extension.
    const slide =
      parent && nodeTagName(parent) === 'picture' && parent.querySelectorAll('img').length === 1 ? parent : image;
    return stripCompilerOwnedAttributes(slide.toString(), true);
  });
  const [first, ...rest] = slides;
  if (first === undefined || slides.some((html) => !boundedRenderedMetrics(html))) return null;
  return {
    ...semanticRowBase(`node-${nodePath}`, Math.min(3, slides.length)),
    selectionToken: forumSelectionTokenFromUnits(nodeSelectionUnits(node)),
    slides: [first, ...rest],
    type: 'imageGallery'
  };
}

function compiledForumContentResult(
  rows: LayoutRow[],
  materializationMetrics: NodeMetrics | null,
  previewImages: readonly ForumImagePreviewDescriptor[] = []
): ForumContentLayout {
  const renderedRows = mapChanged(rows, (row) => {
    if (!('html' in row)) return row;
    const html = stripCompilerOwnedAttributes(row.html, true);
    return html === row.html ? row : { ...row, html };
  });
  const hasContent = renderedRows.some((row) => row.type !== 'poll' && row.type !== 'quote');
  return {
    materializationBudget: createForumContentMaterializationBudget(materializationMetrics, hasContent ? 1 : 0),
    previewImages,
    rows: renderedRows
  };
}

type ForumContentCompileOptions = {
  polls?: readonly TopicPoll[];
  role: ForumContentCompileRole;
  source: Source;
  topicId?: string;
};

function preparedForumContentKey(options: ForumContentCompileOptions, fallbackTopicId?: string) {
  const polls = compileRoleIncludesPolls(options.role, options.source) ? options.polls || [] : [];
  const topicId =
    options.source === 'v2ex' || (options.role !== 'signature' && isDiscourseSource(options.source))
      ? (options.topicId ?? fallbackTopicId) || ''
      : '';
  const attribute = pollMarkerAttribute(options.source);
  const slots = polls.map((poll) => (attribute ? poll[attribute] : null));
  return JSON.stringify([options.source, options.role === 'opening' ? 'opening' : 'compact', topicId, slots]);
}

function preparedForumContentMatches(
  prepared: PreparedForumContent | undefined,
  contentHtml: string,
  options: ForumContentCompileOptions
): prepared is PreparedForumContent<ForumContentLayout> {
  return Boolean(
    prepared &&
    prepared.contentHtml === contentHtml &&
    prepared.contentPlanKey === preparedForumContentKey(options, prepared.topicId)
  );
}

function fallbackCompiledForumContent(
  raw: string,
  pollList: readonly TopicPoll[],
  role: ForumContentCompileRole,
  source: Source
) {
  const fallbackClean = raw
    ? role === 'opening'
      ? raw
      : `<div class="${FORUM_COMPACT_CONTENT_CLASS}">${raw}</div>`
    : '';
  return compiledForumContentResult(
    compileFallbackRows(fallbackClean, pollList, source),
    fallbackClean ? null : emptyNodeMetrics(),
    forumImagePreviewDescriptorsFromHtmlFallback(raw)
  );
}

function wrapContent(body: HTMLElement, wrapper: HTMLElement) {
  const children = body.childNodes;
  body.set_content(wrapper);
  wrapper.set_content(children);
  return wrapper;
}

function compileContentPlan(
  contentHtml: string,
  { polls = [], role, source, topicId }: ForumContentCompileOptions,
  sanitizedRoot?: HTMLElement
): ForumContentLayout {
  const raw = contentHtml.trim();
  const pollList = compileRoleIncludesPolls(role, source) ? polls : [];
  try {
    // Source readers already have the sanitized tree. Rebuild only when given stored HTML.
    const body =
      sanitizedRoot ?? parseForumContentHtml(escapeQuotedHtmlTagDelimiters(raw, { stripReplyReferences: true }));
    const { asides, links, media } = indexContentElements(body);
    if (links) normalizeForumUserMentionNodes(body);
    let compact: HTMLElement | undefined;
    if (raw && body.childNodes.length) {
      if (!body.childNodes.some((node) => node instanceof HTMLElement)) {
        if (/[&<>]/.test(raw)) body.set_content(new TextNode(escapeHtmlText(forumNodeText(body))));
        wrapContent(body, new HTMLElement('p', {}));
      }
      if (role !== 'opening') {
        compact = wrapContent(body, new HTMLElement('div', {}, `class="${FORUM_COMPACT_CONTENT_CLASS}"`));
      }
    }

    const marker = forumPollMarker(source, pollList);
    let matchedPolls: Set<number> | undefined;
    let quotesByNode: WeakMap<object, QuotedPostMetadata | null> | undefined;
    if (role !== 'signature' && isDiscourseSource(source) && asides.length) {
      quotesByNode = new WeakMap();
      const closestAside = createClosestElementLookup(asides);
      for (const node of asides) {
        // An outer quote renders its own preview. If flattenSemanticLeaf unwraps it at the
        // depth limit, only childless asides inside it can survive as standalone rows.
        const parent = node.parentNode && closestAside(node.parentNode);
        if (parent && quotesByNode.has(parent) && node.childNodes.length) {
          quotesByNode.set(node, null);
          continue;
        }
        const quote = discourseQuotedPostMetadataFromNode(node, source, topicId, closestAside);
        if (quote) quotesByNode.set(node, quote);
      }
    }
    const rebuilt =
      source === 'nodeseek' && links && markNodeSeekReplyReferenceNodes(body, `${sourceCatalog.nodeseek.baseUrl}/`);
    if (source === 'v2ex') markV2exReplyReferenceNodes(body, topicId);
    const resolveImageUrl = createForumImageUrlResolver();
    const previewImages = media || rebuilt ? normalizeForumContentMediaNodes(body, resolveImageUrl).previewImages : [];
    const bounded = boundedSemanticContentNodes(body.childNodes.filter(keepRootContent));
    if (raw && !bounded.nodes.length) throw new Error('Parser returned no renderable content.');
    // Depth planning includes the compact wrapper. Its children supply the rows and selection.
    let nodes = bounded.nodes;
    const wrappers: SemanticHtmlWrapper[] = [];
    if (compact && nodes.length === 1 && nodes[0] === compact) {
      bounded.postorder.pop();
      wrappers.push({ node: compact });
      nodes = compact.childNodes.filter(keepRootContent);
    }
    const analysis = analyzeNodes(bounded.postorder, resolveImageUrl, (node, tagName) => {
      if (marker && tagName === marker.tag) {
        const pollIndex = marker.polls?.get(nodeAttribute(node, marker.attribute));
        if (pollIndex !== undefined) (matchedPolls ??= new Set()).add(pollIndex);
        return { pollIndex, type: 'poll' };
      }
      if (quotesByNode && tagName === 'aside') {
        const quote = quotesByNode.get(node);
        return quote ? { quote, type: 'quote' } : null;
      }
      return null;
    });
    const entries = nodes.map((node, index) => ({ node, path: String(index) }));
    const rows = compileSemanticEntries(entries, wrappers, {
      ...analysis,
      role,
      recognizesDiscourseCallouts: isDiscourseSource(source)
    });
    let unmatched = 0;
    for (let pollIndex = 0; pollIndex < pollList.length; pollIndex++) {
      if (matchedPolls?.has(pollIndex)) continue;
      const semanticId = `unmatched-poll-${unmatched++}`;
      rows.push({
        ...semanticRowBase(semanticId),
        pollIndex,
        type: 'poll'
      });
    }

    if (bounded.flattened) rows.unshift(compilerNoticeRow('complex-content'));
    return compiledForumContentResult(rows, rows.length === 1 ? semanticRowMetrics(rows[0]) : null, previewImages);
  } catch {
    return fallbackCompiledForumContent(stripCompilerOwnedAttributes(raw), pollList, role, source);
  }
}

function bindPolls(layout: ForumContentLayout, polls: readonly TopicPoll[] | undefined): CompiledForumContent {
  // The layout key includes the ordered marker list. A layout without polls has only static rows.
  if (!polls?.length) return layout as CompiledForumContent;
  return {
    ...layout,
    rows: layout.rows.map((row) => {
      if (row.type !== 'poll') return row;
      const { pollIndex, ...base } = row;
      return { ...base, poll: polls[pollIndex] };
    })
  };
}

export function compileForumContent({
  html,
  ...options
}: ForumContentCompileOptions & { html: string | undefined }): CompiledForumContent {
  return bindPolls(compileContentPlan(String(html || ''), options), options.polls);
}

function preparedForumContent(
  contentHtml: string,
  options: ForumContentCompileOptions,
  sanitizedRoot?: HTMLElement
): PreparedForumContent<ForumContentLayout> {
  const { source, topicId } = options;
  return {
    contentHtml,
    contentPlan: compileContentPlan(contentHtml, options, sanitizedRoot),
    ...((source === 'v2ex' || isDiscourseSource(source)) && topicId ? { topicId } : {}),
    contentPlanKey: preparedForumContentKey(options)
  };
}

export function prepareForumContentHtml(
  contentHtml: string | undefined,
  options: ForumContentCompileOptions
): PreparedForumContent<ForumContentLayout> {
  return preparedForumContent(String(contentHtml || ''), options);
}

export function prepareSanitizedForumContent(
  html: unknown,
  {
    afterSanitizeRoot,
    baseUrl,
    transformRoot,
    ...options
  }: ForumContentCompileOptions & {
    afterSanitizeRoot?: (root: HTMLElement) => void;
    baseUrl: string;
    transformRoot?: (root: HTMLElement) => void;
  }
): PreparedForumContent<ForumContentLayout> {
  const { root, contentHtml } = sanitizeContentHtmlWithRoot(html, baseUrl, transformRoot, afterSanitizeRoot);
  return preparedForumContent(contentHtml, options, root);
}

export function prepareReplyContent(
  reply: Reply,
  source: Source,
  role: Extract<ForumContentCompileRole, 'accepted-answer' | 'quoted-reply' | 'reply'> = 'reply',
  topicId?: string
): PreparedReply {
  const contentOptions = {
    polls: reply.polls,
    role,
    source,
    topicId: topicId ?? reply.preparedContent?.topicId
  } as const;
  const preparedContent = preparedForumContentMatches(reply.preparedContent, reply.contentHtml, contentOptions)
    ? reply.preparedContent
    : prepareForumContentHtml(reply.contentHtml, contentOptions);
  const signatureHtml = String(reply.signatureHtml || '');
  const signatureOptions = { role: 'signature', source, topicId: contentOptions.topicId } as const;
  const preparedSignature = signatureHtml.trim()
    ? preparedForumContentMatches(reply.preparedSignature, signatureHtml, signatureOptions)
      ? reply.preparedSignature
      : prepareForumContentHtml(signatureHtml, signatureOptions)
    : undefined;
  if (reply.preparedContent === preparedContent && reply.preparedSignature === preparedSignature) {
    return reply as PreparedReply;
  }
  return { ...reply, preparedContent, preparedSignature };
}

export function prepareTopicContent(detail: TopicDetail): PreparedTopicDetail {
  const contentOptions = {
    polls: detail.polls,
    role: 'opening',
    source: detail.source,
    topicId: detail.id
  } as const;
  const preparedContent = preparedForumContentMatches(detail.preparedContent, detail.contentHtml, contentOptions)
    ? detail.preparedContent
    : prepareForumContentHtml(detail.contentHtml, contentOptions);
  const prepare = (reply: Reply) => prepareReplyContent(reply, detail.source, 'reply', detail.id);
  const replies = mapChanged(detail.replies, prepare);
  if (detail.preparedContent === preparedContent && replies === detail.replies) return detail as PreparedTopicDetail;
  return { ...detail, preparedContent, replies };
}

export function prepareRepliesContent(
  response: RepliesResponse,
  source: Source,
  topicId?: string
): PreparedRepliesResponse {
  const items = mapChanged(response.items, (reply) => prepareReplyContent(reply, source, 'reply', topicId));
  return items === response.items ? (response as PreparedRepliesResponse) : { ...response, items };
}

const passiveQuotePlans = new WeakMap<ForumContentLayout, ForumContentLayout>();

function passiveQuoteLayout(plan: ForumContentLayout) {
  const cached = passiveQuotePlans.get(plan);
  if (cached) return cached;
  const passive = plan.rows.some((row) => row.type === 'quote')
    ? {
        ...plan,
        rows: plan.rows.map((row): LayoutRow =>
          row.type !== 'quote'
            ? row
            : { ...row, type: 'richText', html: `<blockquote>${escapeHtmlText(row.quote.preview || '')}</blockquote>` }
        )
      }
    : plan;
  passiveQuotePlans.set(plan, passive);
  return passive;
}

// Text extraction only needs the layout. Display also supplies the current poll values.
export function requirePreparedForumContent(
  prepared: PreparedForumContent | undefined,
  contentHtml: string | undefined
): ForumContentLayout;
export function requirePreparedForumContent(
  prepared: PreparedForumContent | undefined,
  contentHtml: string | undefined,
  options: ForumContentCompileOptions
): CompiledForumContent;
export function requirePreparedForumContent(
  prepared: PreparedForumContent | undefined,
  contentHtml: string | undefined,
  options?: ForumContentCompileOptions
) {
  const normalizedContentHtml = String(contentHtml || '');
  const requiresPollPlan = Boolean(
    options && compileRoleIncludesPolls(options.role, options.source) && options.polls?.length
  );
  if (!prepared && !normalizedContentHtml.trim() && !requiresPollPlan) return EMPTY_COMPILED_FORUM_CONTENT;
  if (
    !prepared ||
    prepared.contentHtml !== normalizedContentHtml ||
    (options && !preparedForumContentMatches(prepared, normalizedContentHtml, options))
  ) {
    throw new Error('论坛内容缺少匹配的预编译计划');
  }
  const layout = prepared.contentPlan as ForumContentLayout;
  if (!options) return layout;
  const passive = options.role === 'quoted-reply' || options.role === 'accepted-answer';
  return bindPolls(passive ? passiveQuoteLayout(layout) : layout, options.polls);
}
