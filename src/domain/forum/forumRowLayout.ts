import { FORUM_CONTENT_BLOCK_TAGS } from './forumContentMedia';
import {
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_VIDEO_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_INLINE_IMAGE_TAG,
  FORUM_DISCOURSE_POLL_TAG,
  FORUM_NODESEEK_POLL_TAG
} from './contentTags';
import { FORUM_TERMINAL_CODE_CLASS } from './contentSanitizer';
import {
  DISCOURSE_CALLOUT_ATTRIBUTE,
  DISCOURSE_CALLOUT_CONTENT_CLASS,
  DISCOURSE_CALLOUT_FOLD_ATTRIBUTE,
  DISCOURSE_CALLOUT_TITLE_CLASS,
  DISCOURSE_CALLOUT_TYPE_ATTRIBUTE,
  isDiscourseCalloutType,
  type DiscourseCalloutType
} from './callouts';
import { normalizeMediaReferrerPolicy } from './mediaReferrer';
import { escapeHtmlAttribute, hasHtmlClass } from './html';
import { isDiscourseSource } from './sourceCatalog';
import type { QuotedPostMetadata, Source, TopicPoll } from './models';
import { type HTMLElement } from 'node-html-parser';
import type {
  ForumContentAncestorFrameSeed,
  ForumSemanticRowBase,
  ForumContentCompileOptions,
  LayoutRow,
  NodeMetrics,
  ForumContentLayout
} from './forumRowTypes';
import {
  complex,
  contentPart,
  element,
  fits,
  isProse,
  join,
  notice,
  splitFlow,
  textOf,
  total,
  withChildren,
  type Piece
} from './forumRowNodes';
import { forumRowLimits as limits } from './forumRowTypes';
import { codeBlock, tableFragments } from './forumRowBlocks';
import { emptyToken, flowTokens, textToken, tokenFor } from './forumRowSelection';

export function discoursePollPlaceholder(name: string) {
  return (
    '<' + FORUM_DISCOURSE_POLL_TAG + ' name="' + escapeHtmlAttribute(name) + '"></' + FORUM_DISCOURSE_POLL_TAG + '>'
  );
}

export function inlinePollAttribute(source: Source) {
  if (isDiscourseSource(source)) return 'name';
  if (source === 'nodeseek') return 'id';
  return undefined;
}

export function forumPollMarker(source: Source, pollList: readonly TopicPoll[]) {
  const attribute = inlinePollAttribute(source);
  if (!attribute) return null;
  const entries = new Map<string, number>();
  pollList.forEach((poll, i) => {
    const key = poll[attribute];
    if (key) entries.set(key, i);
  });
  return {
    attribute,
    polls: entries.size ? entries : undefined,
    tag: attribute === 'name' ? FORUM_DISCOURSE_POLL_TAG : FORUM_NODESEEK_POLL_TAG
  };
}

function hasClass(n: Piece, name: string) {
  return !!n.source && hasHtmlClass(n.source, name);
}
function numeric(value: string | undefined, fallback: number) {
  return value && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fallback;
}
function significant(node: Piece) {
  return !!node.tag || !!node.text.trim();
}

// A split repeats the wrappers around both fragments. Margins belong to
// siblings inside their last shared wrapper, ignoring source indentation.
function previousProseTag(before: Piece[], after: Piece[]) {
  for (;;) {
    let end = before.length - 1;
    while (end >= 0 && !significant(before[end])) end--;
    const left = before[end];
    const right = after.find(significant);
    if (!left || !right) return;
    if (!left.fragment || left.fragment === 'last') {
      return isProse(left.tag) && isProse(right.tag) ? left.tag : undefined;
    }
    if (isProse(left.tag)) return;
    before = left.children;
    after = right.children;
  }
}

function unwrapLinks(children: Piece[]): Piece[] {
  const result: Piece[] = [];
  for (const child of children) {
    if (!child.children.length) result.push(child);
    else if (
      child.tag === 'a' ||
      child.tag === 'em' ||
      child.tag === 'strong' ||
      child.tag === 'b' ||
      child.tag === 'i' ||
      child.tag === 'span'
    )
      for (const text of unwrapLinks(child.children)) result.push(text);
    else result.push(withChildren(child, unwrapLinks(child.children)));
  }
  return result;
}
const isolated = new Set([
  'forum-video-sticker',
  FORUM_MATH_BLOCK_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_AUDIO_TAG,
  FORUM_VIDEO_TAG
]);
const structures = new Set([
  'ul',
  'ol',
  'li',
  'blockquote',
  'details',
  'table',
  'pre',
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG
]);
function carousel(n: Piece) {
  return (
    n.tag === 'div' &&
    n.attrs['data-mode'] === 'carousel' &&
    n.attrs['data-disabled'] !== 'true' &&
    hasClass(n, 'd-image-grid')
  );
}
function slidesFor(n: Piece) {
  if (n.elements > limits.nodes || n.metrics.serializedChars > limits.markup) return;
  const slides = n.children.filter(significant);
  if (slides.length < 2) return;
  for (const child of slides) {
    if (child.tag === 'img') continue;
    if (!child.source || child.source.querySelectorAll('img').length !== 1 || textOf([child]).trim()) return;
  }
  return slides;
}

export class RowLayout {
  private readonly rows: LayoutRow[] = [];
  private readonly usedPolls = new Set<number>();
  private readonly marker: ReturnType<typeof forumPollMarker>;
  private readonly typed = new Set<Piece>();
  private readonly nested = new Set<Piece>();
  private readonly marked = new Set<Piece>();
  private readonly quoted = new Set<Piece>();
  private readonly compact: boolean;
  private unwrapped = false;
  private single: NodeMetrics | null = null;
  private frameCount = 0;
  constructor(
    private readonly options: ForumContentCompileOptions,
    private readonly quotes: Map<HTMLElement, QuotedPostMetadata>,
    private readonly fallback = false
  ) {
    this.compact = options.role !== 'opening';
    this.marker = forumPollMarker(options.source, options.polls ?? []);
  }

  private base(
    id: string,
    selectionToken = emptyToken,
    networkMediaCount = 0,
    segmentIndex = 0,
    count = 1
  ): ForumSemanticRowBase {
    return {
      ancestorFrames: [],
      keySuffix: id + ':' + segmentIndex,
      networkMediaCount,
      part: contentPart(segmentIndex > 0, segmentIndex < count - 1),
      segmentIndex,
      selectionToken,
      semanticId: id
    };
  }
  private emit(row: LayoutRow, metrics: NodeMetrics | null = null) {
    this.rows.push(row);
    this.single = this.rows.length === 1 ? metrics : null;
  }
  private notice(id: string, expandedHtml: string | null = null) {
    const n = notice();
    this.emit(
      { ...this.base(id + '-notice', textToken(complex)), type: 'richText', html: join([n]), expandedHtml },
      n.metrics
    );
  }
  private poll(id: string, pollIndex: number, includedInHeading = false) {
    this.usedPolls.add(pollIndex);
    this.emit({ ...this.base(id), type: 'poll', pollIndex, ...(includedInHeading && { includedInHeading: true }) });
  }
  private markerAt(n: Piece) {
    if (!this.marker || this.marker.tag !== n.tag) return;
    return this.marker.polls?.get(n.attrs[this.marker.attribute] ?? '');
  }
  private liftMarkers(nodes: Piece[], id: string, heading = false) {
    nodes.forEach((node, i) => {
      const index = this.markerAt(node),
        key = id + '.' + i;
      if (index !== undefined) this.poll(key, index, heading);
      else if (this.marked.has(node)) this.liftMarkers(node.children, key, heading);
    });
  }
  private group(frame: ForumContentAncestorFrameSeed, body: () => void, headed = false) {
    const start = this.rows.length;
    body();
    const end = this.rows.length;
    if (this.frameCount + end - start > limits.frames) return;
    for (let i = start; i < end; i++) {
      const row = this.rows[i];
      const part = contentPart(headed || i > start, i < end - 1);
      this.rows[i] = { ...row, ancestorFrames: [{ ...frame, part }, ...row.ancestorFrames] };
    }
    this.frameCount += end - start;
  }
  private rich(nodes: Piece[], id: string, wrappers: Piece[], endBlock = false) {
    const reply = this.compact && !this.unwrapped ? element('div', [], { class: 'forum-reply-content' }) : null;
    const wrap = (group: Piece[], continued: boolean) => {
      for (let i = wrappers.length - 1; i >= 0; i--) group = [withChildren(wrappers[i], group, continued)];
      return reply ? [withChildren(reply, group)] : group;
    };
    const flow = splitFlow(nodes, total(wrap([], false)), this.fallback);
    const { chunks } = flow;
    const selections = flowTokens(nodes, flow, endBlock);
    chunks.forEach((group, i) => {
      const actual = wrap(group, i > 0);
      const metrics = total(actual);
      const previous = i > 0 ? previousProseTag(chunks[i - 1], group) : undefined;
      const prosePart = group.find((n) => n.fragment && isProse(n.tag))?.fragment;
      const selection = selections[i];
      const truncated = group.some((n) => n.lost);
      this.emit(
        {
          ...this.base(id, selection, metrics.mediaSlots, i, chunks.length),
          ...(prosePart && prosePart !== 'only' && { prosePart }),
          ...(previous && { previousSiblingTag: previous }),
          ...(metrics.inlineImages && { inlineImages: metrics.inlineImages }),
          html: join(actual),
          type: 'richText',
          ...(!group.some((node) => node.hasReadingText) && { mediaOnly: true as const }),
          ...(truncated && { expandedHtml: null })
        },
        metrics
      );
    });
  }
  private disclosure(n: Piece, id: string, wrappers: Piece[], calloutType?: DiscourseCalloutType) {
    const { children, attrs } = n;
    const title = children.find((c) =>
      calloutType ? hasClass(c, DISCOURSE_CALLOUT_TITLE_CLASS) : c.tag === 'summary'
    );
    const inner = calloutType && children.find((c) => hasClass(c, DISCOURSE_CALLOUT_CONTENT_CLASS));
    const content = title?.children ?? [];
    const expanded = join(content);
    const metrics = total(content);
    const rawLabel = textOf(content).replace(/\s+/g, ' ').trim() || (calloutType ? '提示' : '详情');
    const inlineParts =
      metrics.mediaSlots === metrics.inlineImages && title?.source?.querySelector(FORUM_INLINE_IMAGE_TAG)
        ? unwrapLinks(content)
        : [];
    const titleHtml = join(inlineParts);
    // Count escaped content and label plus the three absent optional fields.
    const serialized = JSON.stringify([expanded, rawLabel, null, null, null]).length;
    const overflow = serialized > limits.markup || !fits({ ...metrics, mediaSlots: 0 });
    const over = overflow || !fits(metrics);
    const label = over ? complex : rawLabel;
    const inline = !over && !!inlineParts.length;
    const text = inline ? inlineParts : [];
    const share = !!expanded && expanded !== (inline ? titleHtml : label);
    const shareLost = this.compact
      ? over
      : overflow || (share && serialized + titleHtml.length + 'expandedHtml:'.length > limits.markup);
    const headerContent = inline ? element('p', text) : undefined;
    const defaultExpanded = calloutType
      ? attrs[DISCOURSE_CALLOUT_FOLD_ATTRIBUTE] !== 'collapsed'
      : attrs.open !== undefined;
    const seed: ForumContentAncestorFrameSeed = calloutType
      ? { kind: 'callout', calloutType, semanticId: id, defaultExpanded }
      : { kind: 'details', semanticId: id, defaultExpanded };
    const index = this.rows.length;
    this.emit({
      ...this.base(id, headerContent ? tokenFor([headerContent]) : textToken(label), total(text).mediaSlots),
      titleLabel: label,
      ...(inline && { titleHtml }),
      ...(shareLost ? { expandedHtml: null } : !this.compact && share ? { expandedHtml: expanded } : {}),
      ...(calloutType && { calloutType }),
      defaultExpanded,
      disclosureKind: seed.kind,
      hasBody: false,
      type: 'disclosureHeader'
    });
    this.group(
      seed,
      () => {
        this.liftMarkers(content, id + '.title', !this.compact);
        if (inner) this.sequence(inner, id + '.content', wrappers);
        else this.sequence(n, id, wrappers, title);
      },
      true
    );
    const row = this.rows[index];
    if (this.rows.length > index + 1 && row.type === 'disclosureHeader')
      this.rows[index] = { ...row, part: 'first', hasBody: true };
  }
  private report(n: Piece, id: string, wrappers: Piece[]) {
    const tabs = n.children.filter((c) => c.tag === FORUM_TERMINAL_TAB_TAG);
    if (!tabs.length) {
      this.notice(id);
      return;
    }
    const headers = tabs.map((tab, i) => {
      const title = tab.attrs.title?.trim();
      return { id: id + '-tab-' + i, title: title && title.length <= limits.text ? title : 'Tab ' + (i + 1) };
    });
    const defaultTabId = headers[0].id;
    const pictures = new Set(
      tabs.filter((tab) => {
        const body = tab.children.filter(significant);
        return (
          body.length === 1 &&
          body[0].metrics.mediaSlots === 1 &&
          !!tab.source?.querySelector('img') &&
          !textOf(body).trim()
        );
      })
    );
    const ranges: number[] = [];
    let chars = 2,
      start = 0;
    for (let i = 0; i < headers.length; i++) {
      const cost = JSON.stringify(headers[i]).length;
      if (i > start && (i - start >= limits.nodes || chars + cost + 1 > limits.markup)) {
        ranges.push(start);
        start = i;
        chars = 2;
      }
      chars += cost + Number(i > start);
    }
    ranges.push(start);
    ranges.forEach((from, part) => {
      const to = ranges[part + 1] ?? headers.length;
      const lost = tabs.slice(from, to).some((tab) => (tab.attrs.title?.length ?? 0) > limits.text);
      this.emit({
        ...this.base(id, emptyToken, 0, part, ranges.length),
        type: 'terminalReportHeader',
        defaultTabId,
        tabs: headers.slice(from, to),
        ...(lost && { expandedHtml: null })
      });
    });
    let ordinal = 0;
    n.children.forEach((tab, i) => {
      if (tab.tag !== FORUM_TERMINAL_TAB_TAG) {
        if (significant(tab)) this.notice(id + '.' + i);
        return;
      }
      const tabId = headers[ordinal++].id;
      const body = tab.children.filter(significant);
      const single = body.length === 1 && hasClass(body[0], FORUM_TERMINAL_CODE_CLASS);
      const imagePanel = pictures.has(tab) || (single && pictures.size > 0);
      this.group(
        {
          defaultTabId,
          kind: 'terminalTab',
          reportSemanticId: id,
          semanticId: tabId,
          tabId,
          ...(imagePanel && { imagePanel: true }),
          ...(single && { singleTerminalBlock: true })
        },
        () => this.sequence(tab, id + '.' + i, wrappers),
        true
      );
    });
  }
  private table(n: Piece, id: string, wrappers: Piece[]) {
    const body: Piece[] = [];
    n.children.forEach((child, i) => {
      if (child.tag === 'caption') this.sequence(child, id + '.caption-' + i, wrappers);
      else body.push(child);
    });
    const table = withChildren(n, body);
    if (body.some((c) => this.marked.has(c) || this.quoted.has(c))) {
      this.sequence(n, id, [...wrappers, table], new Set(n.children.filter((c) => c.tag === 'caption')));
      return;
    }
    const parts = tableFragments(table);
    if (!parts) {
      this.notice(
        id,
        !this.compact && table.metrics.mediaSlots && table.metrics.serializedChars <= limits.markup
          ? join([table])
          : null
      );
      return;
    }
    parts.forEach(({ node, selectionToken, columns, cellPositions }, i) => {
      const metrics = node.metrics;
      this.emit(
        {
          ...this.base(id, selectionToken, metrics.mediaSlots, i, parts.length),
          columns,
          cellPositions,
          html: join([node]),
          ...(metrics.inlineImages && { inlineImages: metrics.inlineImages }),
          type: 'table'
        },
        metrics
      );
    });
  }
  private list(n: Piece, id: string, wrappers: Piece[]) {
    const ordered = n.tag === 'ol',
      reversed = ordered && n.attrs.reversed !== undefined;
    const start = numeric(n.attrs.start, reversed ? n.children.filter((item) => item.tag === 'li').length : 1);
    let marker = start;
    this.group({ kind: 'list', semanticId: id, ordered, ...(ordered && { start }) }, () => {
      n.children.forEach((item, i) => {
        const key = id + '.' + i;
        if (item.tag !== 'li') {
          this.node(item, key, wrappers);
          return;
        }
        marker = numeric(item.attrs.value, marker);
        this.group({ kind: 'listItem', semanticId: key, ...(ordered && { marker }) }, () => {
          if (!item.children.length) this.rich([item], key, wrappers);
          else this.sequence(item, key, wrappers);
        });
        marker += reversed ? -1 : 1;
      });
    });
  }
  private node(n: Piece, id: string, wrappers: Piece[]) {
    const { tag, attrs, children } = n;
    if (!this.typed.has(n)) {
      if (this.nested.has(n)) this.sequence(n, id, [...wrappers, n]);
      else this.rich([n], id, wrappers);
      return;
    }
    if (tag === this.marker?.tag) {
      const index = this.markerAt(n);
      if (index !== undefined) this.poll(id, index);
      return;
    }
    const quote = n.source && this.quotes.get(n.source);
    if (quote) {
      const record = (child: Piece) => {
        const index = this.markerAt(child);
        if (index !== undefined) this.usedPolls.add(index);
        if (this.marked.has(child)) child.children.forEach(record);
      };
      record(n);
      this.emit({
        ...this.base(id, textToken(quote.preview ?? '')),
        type: 'quote',
        quote,
        ...(!this.compact && { expandedHtml: join([n]) })
      });
      return;
    }
    if (tag === 'table') {
      this.table(n, id, wrappers);
      return;
    }
    if (tag === 'details') {
      this.disclosure(n, id, wrappers);
      return;
    }
    if (tag === 'blockquote') {
      const kind = attrs[DISCOURSE_CALLOUT_TYPE_ATTRIBUTE];
      if (
        isDiscourseSource(this.options.source) &&
        attrs[DISCOURSE_CALLOUT_ATTRIBUTE] === 'true' &&
        isDiscourseCalloutType(kind)
      ) {
        this.disclosure(n, id, wrappers, kind);
      } else this.group({ kind: 'blockquote', semanticId: id }, () => this.sequence(n, id, wrappers));
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      this.list(n, id, wrappers);
      return;
    }
    if (tag === FORUM_TERMINAL_REPORT_TAG) {
      this.report(n, id, wrappers);
      return;
    }
    if (tag === FORUM_TERMINAL_TAB_TAG) {
      this.sequence(n, id, wrappers);
      return;
    }

    const terminal = hasClass(n, FORUM_TERMINAL_CODE_CLASS);
    if (tag === 'pre' || tag === 'code' || terminal) {
      const { runs, text, metrics } = codeBlock(n, terminal);
      if (text)
        this.emit(
          {
            ...this.base(id, textToken(text)),
            type: 'codeBlock',
            runs,
            text,
            ...(terminal && { variant: 'terminal' })
          },
          metrics
        );
      return;
    }
    if (this.marked.has(n)) {
      this.notice(id);
      this.liftMarkers(children, id);
      return;
    }
    if (tag === FORUM_VIDEO_TAG && attrs.src && !wrappers.length) {
      const playable = this.compact ? element('div', [n], { class: 'forum-reply-content' }) : n;
      const referrerPolicy = normalizeMediaReferrerPolicy(attrs.referrerpolicy);
      this.emit(
        {
          ...this.base(id, tokenFor([n]), n.metrics.mediaSlots),
          type: 'video',
          src: attrs.src,
          ...(attrs.poster && { poster: attrs.poster }),
          ...(referrerPolicy && { referrerPolicy }),
          ...(attrs['data-stream-type'] === 'hls' && { contentType: 'hls' }),
          html: join([playable])
        },
        playable.metrics
      );
      return;
    }
    if (carousel(n)) {
      if (!isDiscourseSource(this.options.source)) {
        this.sequence(n, id, [...wrappers, n]);
        return;
      }
      const items = slidesFor(n);
      if (items) {
        const slides = items.map((item) => item.source?.querySelector('img')?.toString() ?? join([item])) as [
          string,
          ...string[]
        ];
        this.emit({ ...this.base(id, tokenFor(items), Math.min(3, items.length)), type: 'imageGallery', slides });
        return;
      }
    }
    this.rich([n], id, wrappers);
  }
  private sequence(container: Piece | Piece[], parent: string, wrappers: Piece[], omit?: Piece | Set<Piece>) {
    const nodes = Array.isArray(container) ? container : container.children;
    // Lists, quotes and other dedicated rows render their children without
    // the source wrapper. Its block boundary still belongs to the author.
    const isBlock = (node: Piece) =>
      structures.has(node.tag) ||
      FORUM_CONTENT_BLOCK_TAGS.has(node.tag) ||
      Boolean(node.source && this.quotes.has(node.source));
    let pending: Piece[] = [],
      first = '';
    const flush = (endBlock: boolean) => {
      if (pending.length) this.rich(pending, first, wrappers, endBlock);
      pending = [];
    };
    nodes.forEach((node, i) => {
      if (node === omit || (omit instanceof Set && omit.has(node))) return;
      const id = parent ? parent + '.' + i : 'node-' + i;
      if (this.typed.has(node) || this.nested.has(node)) {
        flush(isBlock(node));
        this.node(node, id, wrappers);
      } else {
        if (!pending.length) first = id;
        pending.push(node);
      }
    });
    flush(!Array.isArray(container) && isBlock(container));
  }
  private classify(nodes: Piece[], parent = '') {
    let onlyChild: boolean | undefined;
    for (const n of nodes) {
      const { children, tag } = n;
      if (!tag) continue;
      if (children.length) this.classify(children, tag);
      if ((n.source && this.quotes.has(n.source)) || children.some((child) => this.quoted.has(child)))
        this.quoted.add(n);
      if (tag === this.marker?.tag || children.some((child) => this.marked.has(child))) this.marked.add(n);
      const standalone =
        tag === 'code' &&
        ['', 'section', 'article', 'div', 'li', 'blockquote', FORUM_TERMINAL_TAB_TAG].includes(parent) &&
        (onlyChild ??= nodes.filter(significant).length === 1);
      if (
        structures.has(tag) ||
        (isolated.has(tag) && parent !== 'forum-sticker-row' && n.attrs['data-forum-sticker-row'] !== 'true') ||
        tag === this.marker?.tag ||
        standalone ||
        hasClass(n, FORUM_TERMINAL_CODE_CLASS) ||
        (n.source && this.quotes.has(n.source)) ||
        carousel(n)
      )
        this.typed.add(n);
      else if (children.some((c) => this.typed.has(c) || this.nested.has(c))) this.nested.add(n);
    }
  }
  render(
    nodes: Piece[],
    complexity: boolean,
    unwrapped = false
  ): Pick<ForumContentLayout, 'materializationBudget' | 'rows'> {
    if (complexity) {
      this.notice('node-complex-content');
      this.unwrapped = unwrapped;
    }
    this.classify(nodes);
    this.sequence(nodes, '', []);
    if (this.options.role !== 'signature') {
      let unmatched = 0;
      this.options.polls?.forEach((_, i) => {
        if (!this.usedPolls.has(i)) this.poll('unmatched-poll-' + unmatched++, i);
      });
    }
    const regionCount = Number(this.rows.some((r) => r.type !== 'poll' && r.type !== 'quote'));
    return { rows: this.rows, materializationBudget: { metrics: this.single, regionCount } };
  }
}
