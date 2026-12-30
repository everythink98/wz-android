import {
  FORUM_AUDIO_TAG,
  FORUM_VIDEO_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_INLINE_IMAGE_TAG,
  FORUM_INLINE_MEDIA_LINE_TAG,
  FORUM_STICKER_ROW_TAG,
  FORUM_STICKER_TAG,
  FORUM_VIDEO_STICKER_TAG
} from './contentTags';
import { FORUM_CONTENT_BLOCK_TAGS, STICKER_JOIN_ATTR, STICKER_SPACE_ATTR } from './forumContentMedia';
import { textOf, type Piece, type splitFlow } from './forumRowNodes';
import type { ForumSemanticRowBase } from './forumRowTypes';

type Extra = { kind: 'separator' | 'media'; text: string };
type Owner = { tape: { at: number; text: string }[]; text: string; trailing: Extra[] };
type Selection = { owners: Owner[]; prefix: Extra[]; version: 1 };

function encode(owners: Owner[], prefix: Extra[] = []) {
  return JSON.stringify({ owners, prefix, version: 1 });
}
export const emptyToken = encode([]);
export function textToken(text: string) {
  return text ? encode([{ tape: [], text, trailing: [{ kind: 'separator', text: '\n' }] }]) : emptyToken;
}
export function forumSelectionTokenForInlineText(parts: readonly (string | { label: string })[]): string | undefined {
  const owner: Owner = { tape: [], text: '', trailing: [] };
  for (const part of parts) {
    if (typeof part === 'string') owner.text += part;
    else owner.tape.push({ at: owner.text.length, text: part.label });
  }
  if (owner.text && owner.tape.length) return encode([owner]);
}

type SelectionRow = Pick<ForumSemanticRowBase, 'selectionToken'>;

function selectionRowText(row: SelectionRow): string {
  const { prefix, owners }: Selection = JSON.parse(row.selectionToken);
  let result = prefix.map((r) => r.text).join('');
  for (const { text, tape, trailing } of owners) {
    let from = 0;
    for (const item of tape) {
      result += text.slice(from, item.at) + item.text;
      from = item.at;
    }
    result += text.slice(from);
    for (const extra of trailing) result += extra.text;
  }
  return result;
}

export function forumContentRowPlainText(row: SelectionRow) {
  return selectionRowText(row).trim();
}

export function forumSelectionPlainText(rows: readonly SelectionRow[]) {
  return rows.map(selectionRowText).join('').trim();
}

const blocks = new Set([...FORUM_CONTENT_BLOCK_TAGS, FORUM_INLINE_MEDIA_LINE_TAG, 'hr']);
const stickerTags = new Set([FORUM_STICKER_TAG, FORUM_VIDEO_STICKER_TAG]);
function side(value: string | undefined, direction: 'before' | 'after') {
  return value === 'both' || value === direction;
}
function label(piece: Piece) {
  return piece.attrs.alt?.trim() || piece.attrs.title?.trim() || '';
}

// A native row describes offsets in rendered Text. The renderer collapses
// the last <br> of a text run or inline wrapper, so copy that break outside
// native offsets (at the insertion point, or after the run).
class NativeSelectionRow {
  private owners: Owner[] = [];
  private prefix: Extra[] = [];
  private owner: Owner = { tape: [], text: '', trailing: [] };
  private pendingBreak?: 'visible' | 'collapsed';

  private extras() {
    return this.owners.at(-1)?.trailing ?? this.prefix;
  }
  media(text: string) {
    this.extras().push({ kind: 'media', text });
  }
  separate(text = '\n') {
    if (text) this.extras().push({ kind: 'separator', text });
  }
  private flushBreak() {
    if (this.pendingBreak === 'visible') this.owner.text += '\n';
    if (this.pendingBreak === 'collapsed') this.owner.tape.push({ at: this.owner.text.length, text: '\n' });
    this.pendingBreak = undefined;
  }
  lineBreak() {
    this.flushBreak();
    this.pendingBreak = 'visible';
  }
  endInline() {
    if (this.pendingBreak) this.pendingBreak = 'collapsed';
  }
  text(value: string) {
    this.flushBreak();
    this.owner.text += value;
  }
  inline(label: string) {
    this.flushBreak();
    this.owner.tape.push({ at: this.owner.text.length, text: label });
  }
  space() {
    if (this.owner.text || this.owner.tape.length) this.text(' ');
    else this.separate(' ');
  }
  finishText() {
    if (this.owner.text || this.owner.tape.length) {
      if (this.owner.text) this.owners.push(this.owner);
      else for (const { text } of this.owner.tape) this.media(text);
      this.owner = { tape: [], text: '', trailing: [] };
    }
    if (this.pendingBreak) this.separate();
    this.pendingBreak = undefined;
  }
  endCell() {
    this.finishText();
    if (this.extras().at(-1)?.text === '\n') this.extras().pop();
  }
  take() {
    this.finishText();
    const token = encode(this.owners, this.prefix);
    this.owners = [];
    this.prefix = [];
    return token;
  }
}

// Only the source tree decides where lines and spaces belong. Taking a
// virtualized row must leave this state intact, even for media-only rows.
export class SelectionWriter {
  private readonly row = new NativeSelectionRow();
  private lineHasContent = false;
  private blanks = false;
  constructor(private readonly enter?: (node: Piece) => Piece) {}

  separate(text = '\n') {
    this.row.separate(text);
  }
  private closeLine() {
    this.row.finishText();
    if (this.lineHasContent) this.row.separate();
    this.lineHasContent = false;
    this.blanks = false;
  }
  private ready() {
    if (this.blanks && this.lineHasContent) this.row.space();
    this.blanks = false;
    this.lineHasContent = true;
  }
  private literal(text: string) {
    const condensed = /[\t\n\r\f\u200b]|  /.test(text)
      ? text.replace(/[ \t\n\r\f\u200b]+/g, (run) => (run.includes('\u200b') ? '\u200b' : ' '))
      : text;
    const leading = condensed.startsWith(' ');
    const trailing = condensed.endsWith(' ');
    if (leading) this.blanks = true;
    const visible = condensed.slice(Number(leading), condensed.length - Number(trailing));
    if (visible) {
      this.ready();
      this.row.text(visible);
      this.blanks = trailing;
    }
  }
  private blockMedia(node: Piece) {
    const join = node.attrs[STICKER_JOIN_ATTR];
    if (side(join, 'before')) this.row.finishText();
    else this.closeLine();
    const emit = (piece: Piece) => {
      if (piece.tag !== 'img' && !stickerTags.has(piece.tag)) {
        for (const child of piece.children) {
          emit(this.enter?.(child) ?? child);
        }
        return;
      }
      const spaces = piece.attrs[STICKER_SPACE_ATTR];
      if (side(spaces, 'before')) this.row.separate(' ');
      this.row.media(label(piece));
      if (side(spaces, 'after')) this.row.separate(' ');
      this.lineHasContent = true;
    };
    emit(node);
    this.blanks = false;
    if (!side(join, 'after')) this.closeLine();
  }
  private visit(node: Piece) {
    const n = this.enter?.(node) ?? node;
    const { tag, children } = n;
    if (tag === 'script' || tag === 'style') return;
    if (tag === FORUM_INLINE_MEDIA_LINE_TAG && children.every((c) => c.tag === 'br' || (!c.tag && !c.text.trim()))) {
      this.closeLine();
      this.row.separate('\n'.repeat(children.filter((c) => c.tag === 'br').length));
      return;
    }
    if (!tag) {
      this.literal(n.text);
      return;
    }
    if (tag === 'br') {
      if (this.blanks && this.lineHasContent) this.row.space();
      this.row.lineBreak();
      this.lineHasContent = false;
      this.blanks = false;
      return;
    }
    if (tag === FORUM_INLINE_IMAGE_TAG && !n.attrs.src) {
      this.literal(label(n));
      return;
    }
    if (tag === FORUM_INLINE_IMAGE_TAG || tag === FORUM_MATH_INLINE_TAG) {
      this.ready();
      this.row.inline(tag === FORUM_INLINE_IMAGE_TAG ? label(n) : textOf(children));
      return;
    }
    if (tag === 'img' || tag === FORUM_STICKER_ROW_TAG) {
      this.blockMedia(n);
      return;
    }
    if (tag === FORUM_AUDIO_TAG || tag === FORUM_MATH_BLOCK_TAG || tag === FORUM_VIDEO_TAG || stickerTags.has(tag)) {
      this.row.finishText();
      this.row.media(tag === FORUM_AUDIO_TAG ? '音频' : tag === FORUM_MATH_BLOCK_TAG ? textOf(children) : label(n));
      this.lineHasContent = true;
      this.blanks = false;
      if (tag === FORUM_AUDIO_TAG || tag === FORUM_MATH_BLOCK_TAG) this.closeLine();
      return;
    }
    const block = blocks.has(tag);
    if (block) this.closeLine();
    for (const child of children) this.visit(child);
    if (block) this.closeLine();
    else this.row.endInline();
  }
  append(nodes: readonly Piece[]) {
    for (const n of nodes) this.visit(n);
  }
  cell(nodes: Piece[]) {
    this.append(nodes);
    this.row.endCell();
    this.lineHasContent = false;
    this.blanks = false;
  }
  finish(endBlock = false) {
    if (endBlock) this.closeLine();
    return this.row.take();
  }
}
export function tokenFor(nodes: readonly Piece[], endBlock = false) {
  const writer = new SelectionWriter();
  writer.append(nodes);
  return writer.finish(endBlock);
}

// Index only physical cuts and actual substitutions. A single oversized
// element must never expose its hidden text or change the rest of the flow.
export function flowTokens(nodes: Piece[], { chunks, replacements }: ReturnType<typeof splitFlow>, endBlock: boolean) {
  const separate = () => chunks.map((group, i) => tokenFor(group, endBlock && i === chunks.length - 1));
  if (chunks.length < 2) return separate();
  const starts = new Set<Piece>();
  for (let i = 1; i < chunks.length; i++) {
    const first = chunks[i][0];
    starts.add(first.start ?? first);
  }
  const tokens: string[] = [];
  const writer = new SelectionWriter((node) => {
    const visible = replacements.get(node) ?? node;
    if (starts.delete(visible)) tokens.push(writer.finish());
    return visible;
  });
  writer.append(nodes);
  // Opaque native elements cannot be divided into independent text owners.
  if (starts.size) return separate();
  tokens.push(writer.finish(endBlock));
  return tokens;
}
