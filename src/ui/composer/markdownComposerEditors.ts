import { type ComposerInitPayload as RuntimeConfig } from './structuredComposerBridge';
import {
  type JSONContent,
  Mark,
  Node as TiptapNode,
  mergeAttributes,
  type Editor as TiptapEditor,
  type MarkdownToken,
  type MarkdownTokenizer,
  Extension,
  getChangedRanges
} from '@tiptap/core';
import { nodeSeekStickerForCode } from '@/domain/forum/nodeSeekStickers';
import { replaceYaohuoRich, yaohuoLineBreaksField, yaohuoSourceChange, insertYaohuoRich } from './yaohuoUbbEditors';
import { EditorView, WidgetType, Decoration as SourceDecoration } from '@codemirror/view';
import { Transaction as CodeMirrorTransaction, StateEffect, EditorState, StateField } from '@codemirror/state';
import {
  type parseNodeSeekStardustReceive,
  NODESEEK_PENDING_POLL_PREFIX as pendingPollPrefix,
  NODESEEK_REMOTE_POLL_PREFIX as remotePollPrefix,
  NODESEEK_STARDUST_PREFIX as stardustPrefix,
  nodeSeekRemotePollAt,
  nodeSeekStardustAt,
  serializeNodeSeekStardustReceive,
  nodeSeekPendingPollTokenRanges,
  nodeSeekRemotePollMarkerRanges,
  type ComposerValidationIssue,
  MAX_COMPOSER_MARKDOWN_LENGTH,
  composerMarkdownIsEmpty,
  nodeSeekStardustMarkerRanges,
  type PendingNodeSeekPoll,
  normalizeNodeSeekStardustRefId,
  MAX_COMPOSER_VALIDATION_ISSUES
} from '@/domain/forum/structuredComposer';
import { parseLinuxDoPoll } from '@/domain/forum/linuxDoPoll';
import { selectedRect } from '@tiptap/pm/tables';
import { StarterKit } from '@tiptap/starter-kit';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { Table, renderTableToMarkdown, TableKit } from '@tiptap/extension-table';
import { Plugin, TextSelection, PluginKey, Selection, NodeSelection } from '@tiptap/pm/state';
import type { Slice } from '@tiptap/pm/model';
import { Mapping } from '@tiptap/pm/transform';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { createParagraphNear } from '@tiptap/pm/commands';
import { DecorationSet, Decoration } from '@tiptap/pm/view';
import { createPendingNodeSeekPollNode } from './editorPendingPolls';
import { markdownBlockStart, readBlockStart } from './markdownBlockStart';
import { type EditorRuntimeDocument, createEditorRuntimeDocument } from './editorRuntimeDocument';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Link } from '@tiptap/extension-link';
import { Markdown } from '@tiptap/markdown';
import { createComposerImage, readComposerLink } from './editorImageExtension';
import { markdownLink } from './markdownLink';
import { transformHtmlSegments, htmlTagAttribute } from '@/domain/forum/htmlSegments';
import DOMPurify from 'dompurify';
import { maskMarkdownCode } from '@/domain/forum/markdownCode';
import { parser as markdownParser } from '@lezer/markdown';

type ExpressionStorage = {
  config: RuntimeConfig | null;
  refreshers: Set<() => void>;
};

function renderExpressionNode(dom: HTMLSpanElement, raw: string, config: RuntimeConfig | null) {
  const preview = expressionPreview(config, raw);
  dom.replaceChildren();
  dom.dataset.composerNode = 'forum-expression';
  dom.contentEditable = 'false';
  if (!preview) {
    dom.className = 'expression-token';
    dom.removeAttribute('role');
    dom.removeAttribute('aria-label');
    dom.textContent = raw;
    return;
  }
  dom.className = `expression-media expression-${preview.presentation}`;
  dom.setAttribute('role', 'img');
  dom.setAttribute('aria-label', preview.label || raw);
  const image = document.createElement('img');
  image.alt = '';
  image.decoding = 'async';
  image.draggable = false;
  image.loading = 'lazy';
  image.src = preview.imageUrl;
  dom.append(image);
}

function rawMarkdownAttributes() {
  return { raw: { default: '' } };
}

export function discourseDateMarkup() {
  const timeZone = 'Asia/Shanghai';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `[date=${year}-${month}-${day} time=12:00:00 timezone="${timeZone}"]`;
}

function footnoteMarkdownAttributes() {
  return { raw: { default: '' }, label: { default: '' } };
}

function renderRawMarkdown(node: JSONContent) {
  return String(node.attrs?.raw || '');
}

const expressionCharacter = String.raw`[\p{Script=Latin}0-9_+-]`;
const expressionTokenSearch = new RegExp(
  `:(?:${expressionCharacter}{1,97}:t[2-6]|${expressionCharacter}{1,100}):`,
  'gu'
);
const expressionToken = new RegExp('^' + expressionTokenSearch.source, 'u');

const ForumExpressionNode = TiptapNode.create<Record<string, never>, ExpressionStorage>({
  name: 'forumExpression',
  inline: true,
  group: 'inline',
  atom: true,
  priority: 1_000,
  addStorage() {
    return { config: null, refreshers: new Set() };
  },
  addAttributes: rawMarkdownAttributes,
  parseHTML() {
    return [{ tag: 'span[data-composer-node="forum-expression"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const raw = String(node.attrs.raw || '');
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'expression-token',
        'data-composer-node': 'forum-expression',
        contenteditable: 'false'
      }),
      raw
    ];
  },
  addNodeView() {
    return ({ node }) => {
      let currentNode = node;
      const dom = document.createElement('span');
      const refresh = () => renderExpressionNode(dom, String(currentNode.attrs.raw || ''), this.storage.config);
      this.storage.refreshers.add(refresh);
      refresh();
      return {
        dom,
        update: (nextNode) => {
          if (nextNode.type.name !== this.name) return false;
          currentNode = nextNode;
          refresh();
          return true;
        },
        destroy: () => this.storage.refreshers.delete(refresh)
      };
    };
  },
  markdownTokenName: 'forumExpression',
  markdownTokenizer: {
    name: 'forumExpression',
    level: 'inline',
    start(source) {
      const colon = source.indexOf(':');
      if (colon < 0 || source.indexOf(':', colon + 1) < 0) return -1;
      expressionTokenSearch.lastIndex = colon;
      return expressionTokenSearch.exec(source)?.index ?? -1;
    },
    tokenize(source) {
      const match = source.match(expressionToken);
      return match ? { type: 'forumExpression', raw: match[0] } : undefined;
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('forumExpression', { raw: token.raw });
  },
  renderMarkdown: renderRawMarkdown
});

type ExpressionPreview = { imageUrl: string; label: string; presentation: 'emoji' | 'sticker' };

const emojiUrlsByCatalog = new WeakMap<RuntimeConfig['discourseEmoji'], Map<string, string>>();

function expressionPreview(config: RuntimeConfig | null, raw: string): ExpressionPreview | null {
  if (config?.site === 'nodeseek') {
    const sticker = nodeSeekStickerForCode(raw);
    return sticker ? { imageUrl: sticker.imageUrl, label: sticker.label, presentation: 'sticker' } : null;
  }
  if (config?.site === 'linuxdo') {
    const catalog = config.discourseEmoji;
    let urls = emojiUrlsByCatalog.get(catalog);
    if (!urls) {
      urls = new Map();
      for (const { name, url } of catalog) {
        if (!urls.has(name)) urls.set(name, url);
      }
      emojiUrlsByCatalog.set(catalog, urls);
    }
    const name = raw.slice(1, -1);
    const imageUrl = urls.get(name);
    return imageUrl ? { imageUrl, label: name.replace(/_/g, ' '), presentation: 'emoji' } : null;
  }
  return null;
}

export function setExpressionConfig(editor: TiptapEditor | null, config: RuntimeConfig | null) {
  if (!editor || editor.schema.nodes.yaohuoVideo) return;
  const storage = (editor.storage as unknown as Record<string, unknown>).forumExpression as ExpressionStorage;
  const previous = storage.config;
  storage.config = config;
  if (
    previous?.site !== config?.site ||
    (config?.site === 'linuxdo' && previous?.discourseEmoji !== config.discourseEmoji)
  ) {
    storage.refreshers.forEach((refresh) => refresh());
  }
}

export function replaceRichMarkdownDocument(editor: TiptapEditor | null, markdown: string) {
  if (!editor) return;
  if (editor.schema.nodes.yaohuoVideo) {
    replaceYaohuoRich(editor, markdown);
    return;
  }
  editor
    .chain()
    .setMeta('addToHistory', false)
    .setContent(markdown, { contentType: 'markdown', emitUpdate: false })
    .run();
}

// Neither editor exposes a public synchronous DOM flush. Keep the pinned input-observer contract at this boundary.
export function flushEditorInput(view: EditorView | TiptapEditor['view']) {
  const source = view instanceof EditorView;
  const observer:
    | {
        flush(): void;
        flushSoon(): void;
        pendingRecords(): unknown;
        delayedAndroidKey?: unknown;
        delayedFlush?: number;
        flushingSoon?: number;
      }
    | undefined = Reflect.get(view, source ? 'observer' : 'domObserver');
  if (
    !observer ||
    typeof observer.flush !== 'function' ||
    typeof observer.flushSoon !== 'function' ||
    typeof observer.pendingRecords !== 'function'
  )
    return false;
  const inputSettled = () =>
    source
      ? !view.compositionStarted && observer.delayedAndroidKey === null && observer.delayedFlush === -1
      : !view.composing && observer.flushingSoon === -1;
  if (!inputSettled()) return false;
  const queued = observer.pendingRecords();
  if (!Array.isArray(queued)) return false;
  if (queued.length) {
    observer.flush();
    const remaining = observer.pendingRecords();
    if (!Array.isArray(remaining) || remaining.length) {
      // pendingRecords takes native records into the editor's queue. Let its own observer finish processing them.
      observer.flushSoon();
      return false;
    }
  }
  return inputSettled();
}

export function replaceCodeMirrorDocument(view: EditorView, value: string) {
  const { state } = view;
  const change = state.field(yaohuoLineBreaksField, false)
    ? yaohuoSourceChange(state, 0, state.doc.length, value)
    : { changes: { from: 0, to: state.doc.length, insert: state.toText(value) } };
  view.dispatch({
    ...change,
    selection: { anchor: Math.min(change.changes.insert.length, state.selection.main.head) },
    annotations: CodeMirrorTransaction.addToHistory.of(false)
  });
}

const NodeSeekRemotePollNode = TiptapNode.create({
  name: 'nodeSeekRemotePoll',
  group: 'block',
  atom: true,
  isolating: true,
  addAttributes() {
    return { pollId: { default: '' }, raw: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'div[data-composer-node="nodeseek-remote-poll"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'tiptap-card private-card poll-card readonly-card',
        'data-composer-node': 'nodeseek-remote-poll',
        contenteditable: 'false'
      }),
      ['strong', {}, '已发布的 NodeSeek 投票'],
      ['span', { class: 'card-meta' }, `投票 #${String(node.attrs.pollId || '')} · 只读，可删除`]
    ];
  },
  markdownTokenName: 'nodeSeekRemotePoll',
  markdownTokenizer: {
    name: 'nodeSeekRemotePoll',
    level: 'block',
    start: markdownBlockStart(remotePollPrefix),
    tokenize(source) {
      const poll = nodeSeekRemotePollAt(source);
      if (poll) return { type: 'nodeSeekRemotePoll', raw: source.slice(0, poll.to), pollId: poll.pollId };
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('nodeSeekRemotePoll', { pollId: token.pollId, raw: token.raw });
  },
  renderMarkdown(node) {
    return String(node.attrs?.raw || `${remotePollPrefix}${node.attrs?.pollId || ''}`);
  }
});

const NodeSeekStardustNode = TiptapNode.create({
  name: 'nodeSeekStardust',
  group: 'block',
  atom: true,
  isolating: true,
  addAttributes() {
    return {
      receiverMemberId: { default: '' },
      amount: { default: 0 },
      refId: { default: 0 },
      description: { default: '' },
      oneTime: { default: false },
      rawMarker: { default: '' },
      modified: { default: false }
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-composer-node="nodeseek-stardust"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'tiptap-card private-card stardust-card',
        'data-composer-node': 'nodeseek-stardust',
        contenteditable: 'false'
      }),
      ['strong', {}, `${node.attrs.amount} Stardust 收款卡片`],
      ['span', { class: 'card-meta' }, `收款人 #${node.attrs.receiverMemberId} · Ref ${node.attrs.refId}`],
      ['span', { class: 'card-body' }, String(node.attrs.description || '')],
      ['span', { class: 'card-meta' }, node.attrs.oneTime ? '一次性付款' : '允许多次付款']
    ];
  },
  markdownTokenName: 'nodeSeekStardust',
  markdownTokenizer: {
    name: 'nodeSeekStardust',
    level: 'block',
    start: markdownBlockStart(stardustPrefix),
    tokenize(source) {
      const marker = nodeSeekStardustAt(source);
      if (marker?.receive) return { type: 'nodeSeekStardust', raw: marker.rawMarker, receive: marker.receive };
    }
  },
  parseMarkdown(token, helpers) {
    const receive = token.receive as ReturnType<typeof parseNodeSeekStardustReceive>;
    return helpers.createNode('nodeSeekStardust', { ...receive, modified: false });
  },
  renderMarkdown(node) {
    if (!node.attrs?.modified && node.attrs?.rawMarker) return String(node.attrs.rawMarker);
    return serializeNodeSeekStardustReceive({
      receiverMemberId: String(node.attrs?.receiverMemberId || ''),
      amount: Number(node.attrs?.amount),
      refId: Number(node.attrs?.refId),
      description: String(node.attrs?.description || ''),
      oneTime: Boolean(node.attrs?.oneTime)
    });
  }
});

type PrivateBlock = { kind: string; raw: string };

const pairedPrivateBlocks = [
  [/^\[poll(?=[\s=\]])[^\]\n]*\]/i, 'poll', 'linuxdo-poll'],
  [/^\[details(?=[\s=\]])[^\]\n]*\]/i, 'details', 'details'],
  [/^\[spoiler(?=[\s=\]])[^\]\n]*\]/i, 'spoiler', 'spoiler'],
  [/^\[math/i, 'math', 'formula'],
  [/^\[wrap=/i, 'wrap', 'scrolling']
] as const;

function maskComposerCode(markdown: string, maskLinks: boolean) {
  // Markdown reads [spoiler][answer](url) as a reference, and [spoiler](answer) as a link.
  const tag = /\[(poll|details|spoiler|math|wrap)(?=[\s=\]])/iy;
  return maskMarkdownCode(markdown, maskLinks, markdownParser, (from, to, labelFrom) => {
    if (labelFrom !== undefined && (markdown.startsWith('[/', from) || markdown.startsWith('[/', labelFrom)))
      return true;
    tag.lastIndex = from;
    const name = tag.exec(markdown)?.[1];
    if (!name) return false;
    const closing = `[/${name.toLowerCase()}]`;
    if (markdown.slice(to, to + closing.length).toLowerCase() === closing) return true;
    if (labelFrom === undefined) return false;
    if (markdown[to] === '(') return true;
    tag.lastIndex = labelFrom;
    return tag.test(markdown);
  });
}

function escapedAt(markdown: string, from: number) {
  let cursor = from;
  while (cursor > 0 && markdown[cursor - 1] === '\\') cursor--;
  return (from - cursor) % 2 === 1;
}

function scanPrivateTags(
  active: string,
  close?: (tag: string, from: number, to: number, opening: number | undefined) => void
) {
  const openings = new Map<string, number[]>([
    ['poll', []],
    ['details', []],
    ['spoiler', []]
  ]);
  for (const marker of active.matchAll(/\[(?:(poll|details|spoiler)(?=[\s=\]]|$)|\/([a-z][\w-]*)\])/gi)) {
    if (escapedAt(active, marker.index)) continue;
    const tag = (marker[1] ?? marker[2])!.toLowerCase();
    const stack = openings.get(tag);
    if (marker[1]) stack!.push(marker.index);
    else {
      const opening = stack?.pop();
      close?.(tag, marker.index, marker.index + marker[0].length, opening);
    }
  }
  return openings;
}

function indexPrivateClosings(source: string) {
  const pairs = new Map<number, number>();
  const legacy = new Map<string, number[]>();
  const lines = new Map<string, number[]>();
  const lengths = new Set<number>();
  scanPrivateTags(maskComposerCode(source, true), (tag, start, end, opening) => {
    if (opening !== undefined) {
      // A closing tag paired with a nested block cannot also close an earlier link or unknown tag.
      pairs.set(opening, start);
      return;
    }
    if (tag === 'math' || tag === 'wrap') {
      if (!legacy.has(tag)) legacy.set(tag, []);
      legacy.get(tag)!.push(start);
    }
    if (end < source.length && source[end] !== '\n') return;
    if (!lines.has(tag)) lines.set(tag, []);
    lines.get(tag)!.push(start);
    lengths.add(tag.length);
  });
  return { length: source.length, pairs, legacy, lines, lengths: [...lengths].sort((a, b) => b - a) };
}

type PrivateBlockCursor = {
  index: ReturnType<typeof indexPrivateClosings>;
  remaining: number;
  count: number;
  last?: MarkdownToken;
  lastLength: number;
};
const closingsByTokens = new WeakMap<MarkdownToken[], PrivateBlockCursor>();

function continuesBlockInput(cursor: PrivateBlockCursor, tokens: MarkdownToken[], remaining: number) {
  // Marked appends new tokens or extends the last raw token, e.g. for a single newline.
  // A blockquote may pass the same list to a fresh input after consuming the previous input.
  if (remaining >= cursor.remaining || tokens.length < cursor.count || tokens[cursor.count - 1] !== cursor.last)
    return false;
  let consumed = (cursor.last?.raw?.length ?? 0) - cursor.lastLength;
  for (let i = cursor.count; i < tokens.length; i++) consumed += tokens[i]!.raw?.length ?? 0;
  return cursor.remaining - consumed === remaining;
}

function privateClosings(source: string, tokens: MarkdownToken[]) {
  const cursor = closingsByTokens.get(tokens);
  const index =
    cursor && continuesBlockInput(cursor, tokens, source.length) ? cursor.index : indexPrivateClosings(source);
  const last = tokens.at(-1);
  closingsByTokens.set(tokens, {
    index,
    remaining: source.length,
    count: tokens.length,
    last,
    lastLength: last?.raw?.length ?? 0
  });
  return index;
}

function nextClosing(starts: number[] | undefined, from: number) {
  if (!starts) return;
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (starts[mid]! < from) low = mid + 1;
    else high = mid;
  }
  return starts[low];
}

function privateBlockFromStart(source: string, tokens: MarkdownToken[]): PrivateBlock | null {
  const first = source[0];
  if (first === '[') {
    if (!/^\[[a-z]/i.test(source)) return null;
    const previous = tokens.at(-1)?.raw;
    if (previous && escapedAt(previous, previous.length)) return null;
    const index = privateClosings(source, tokens);
    const offset = index.length - source.length;
    for (const [pattern, tag, kind] of pairedPrivateBlocks) {
      const match = pattern.exec(source);
      if (!match) continue;
      const after = offset + match[0].length;
      const close =
        tag === 'math' || tag === 'wrap' ? nextClosing(index.legacy.get(tag), after) : index.pairs.get(offset);
      if (close !== undefined && close >= after) return { kind, raw: source.slice(0, close - offset + tag.length + 3) };
    }
    const toc = /^\[toc\]/i.exec(source);
    if (toc) return { kind: 'toc', raw: toc[0] };
    const opening = /^\[([a-z][\w-]*)(?![\w-])[^\]\n]*\]/i.exec(source);
    if (!opening) return null;
    // Prefer the longest matching name, then its first close after the opening.
    const name = opening[1]!.toLowerCase();
    for (const length of index.lengths) {
      if (length > name.length) continue;
      const close = nextClosing(index.lines.get(name.slice(0, length)), offset + opening[0].length);
      if (close !== undefined) return { kind: 'private-block', raw: source.slice(0, close - offset + length + 3) };
    }
    const unknownSingle = /^\[(?!date=)[a-z][^\]\n]*\](?=\n|$)/i.exec(source);
    return unknownSingle ? { kind: 'private-block', raw: unknownSingle[0] } : null;
  }
  if (first === '$' && source.startsWith('$$')) {
    const closeAt = source.indexOf('$$', 2);
    if (closeAt >= 0) return { kind: 'formula', raw: source.slice(0, closeAt + 2) };
  } else if (first === ':' && source.startsWith(':::')) {
    const lineEnd = source.indexOf('\n');
    const closeAt = source.indexOf('\n:::', lineEnd < 0 ? 3 : lineEnd);
    if (closeAt >= 0) return { kind: 'private-block', raw: source.slice(0, closeAt + 4) };
  } else if (first === '<') {
    const toc = /^<!-- toc -->/i.exec(source);
    if (toc) return { kind: 'toc', raw: toc[0] };
  }
  return null;
}

// Known markers may interrupt a paragraph. Unknown tags must occupy their own line.
const privateBlockStart = markdownBlockStart(
  /\[(?:poll|details|spoiler|math|wrap=|toc\])|\$\$|:::|<!-- toc -->|^\[(?!date=)[a-z][^\]\n]*\](?:\n|$)/im
);

function privateBlockPresentation(kind: string, raw: string) {
  if (kind === 'linuxdo-poll') {
    const poll = parseLinuxDoPoll(raw);
    if (!poll) return { title: 'LinuxDo 投票', body: raw };
    const typeLabel = {
      regular: '单选',
      multiple: '多选',
      number: '数字',
      ranked_choice: '排序选择'
    }[poll.type];
    const resultsLabel = {
      always: '结果始终可见',
      on_vote: '投票后显示结果',
      on_close: '关闭后显示结果',
      staff_only: '结果仅 Staff 可见'
    }[poll.results];
    const body =
      poll.type === 'number'
        ? `范围 ${poll.min}–${poll.max} · 步长 ${poll.step}`
        : poll.options
            .map((option, index) =>
              poll.type === 'ranked_choice'
                ? `${index + 1}. ${option}`
                : `${poll.type === 'multiple' ? '□' : '○'} ${option}`
            )
            .join('\n');
    return {
      title: poll.title || 'LinuxDo 投票',
      meta: [
        typeLabel,
        poll.publicPoll ? '显示投票人' : '不显示投票人',
        resultsLabel,
        poll.groups.length ? `用户组：${poll.groups.join('、')}` : '',
        poll.close ? `关闭：${poll.close}` : ''
      ]
        .filter(Boolean)
        .join(' · '),
      body
    };
  }
  if (kind === 'details') {
    const start = raw.indexOf(']') + 1;
    const summary = raw.slice(0, start).match(/=["']?([^\]"']+)/)?.[1] || '详情';
    const end = raw.match(/^([\s\S]*)\[\/details\]/i)?.[1]?.length ?? -1;
    return {
      title: `详情 · ${summary}`,
      body: raw.slice(start, end).trim()
    };
  }
  if (kind === 'spoiler') return { title: '剧透内容', body: '点击源码模式查看或编辑隐藏内容' };
  if (kind === 'formula')
    return {
      title: '公式',
      body: raw
        .replace(/^\$\$|\$\$$/g, '')
        .replace(/^\[math[^\]]*\]|\[\/math\]$/gi, '')
        .trim()
    };
  const labels: Record<string, string> = {
    scrolling: '滚动内容',
    toc: '目录',
    mermaid: 'Mermaid',
    chart: 'Build Chart',
    graphviz: 'Graphviz'
  };
  return { title: labels[kind] || '站点私有块', body: raw };
}

const ForumPrivateBlockNode = TiptapNode.create({
  name: 'forumPrivateBlock',
  group: 'block',
  atom: true,
  isolating: true,
  addAttributes() {
    return {
      kind: { default: 'private-block' },
      raw: { default: '' },
      continuesLine: { default: false, rendered: false }
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-composer-node="forum-private-block"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const presentation = privateBlockPresentation(String(node.attrs.kind), String(node.attrs.raw));
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: `tiptap-card private-card private-${String(node.attrs.kind)}`,
        'data-composer-node': 'forum-private-block',
        contenteditable: 'false'
      }),
      ['strong', {}, presentation.title],
      ...(presentation.meta ? ([['span', { class: 'card-meta' }, presentation.meta]] as const) : []),
      ['span', { class: 'card-body' }, presentation.body]
    ];
  },
  markdownTokenName: 'forumPrivateBlock',
  markdownTokenizer: {
    name: 'forumPrivateBlock',
    level: 'block',
    start: privateBlockStart,
    tokenize(source, tokens) {
      const block = privateBlockFromStart(source, tokens);
      if (!block) return;
      const next = source[block.raw.length];
      return { type: 'forumPrivateBlock', ...block, continuesLine: next !== undefined && next !== '\n' };
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('forumPrivateBlock', {
      kind: token.kind,
      raw: token.raw,
      continuesLine: token.continuesLine
    });
  },
  renderMarkdown: renderRawMarkdown
});

const LinuxDoDateNode = TiptapNode.create({
  name: 'linuxdoDate',
  inline: true,
  group: 'inline',
  atom: true,
  priority: 1_000,
  addAttributes: rawMarkdownAttributes,
  parseHTML() {
    return [{ tag: 'span[data-composer-node="linuxdo-date"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const raw = String(node.attrs.raw || '');
    const date = raw.match(/\bdate=([^\s\]]+)/i)?.[1] || '';
    const time = raw.match(/\btime=([^\s\]]+)/i)?.[1] || '';
    const value = [date, time].filter(Boolean).join(' ');
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'private-inline',
        'data-composer-node': 'linuxdo-date',
        contenteditable: 'false',
        title: raw
      }),
      `日期${value ? ` · ${value}` : ''}`
    ];
  },
  markdownTokenName: 'linuxdoDate',
  markdownTokenizer: {
    name: 'linuxdoDate',
    level: 'inline',
    start: (source) => source.indexOf('[date='),
    tokenize(source) {
      const match = source.match(/^\[date=[^\]\n]+\]/i);
      return match ? { type: 'linuxdoDate', raw: match[0] } : undefined;
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('linuxdoDate', { raw: token.raw });
  },
  renderMarkdown: renderRawMarkdown
});

const LinuxDoFootnoteReferenceNode = TiptapNode.create({
  name: 'linuxdoFootnoteReference',
  inline: true,
  group: 'inline',
  atom: true,
  priority: 1_000,
  addAttributes: footnoteMarkdownAttributes,
  parseHTML() {
    return [{ tag: 'span[data-composer-node="linuxdo-footnote-reference"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'private-inline',
        'data-composer-node': 'linuxdo-footnote-reference',
        contenteditable: 'false'
      }),
      `脚注 ${String(node.attrs.label || '')}`
    ];
  },
  markdownTokenName: 'linuxdoFootnoteReference',
  markdownTokenizer: {
    name: 'linuxdoFootnoteReference',
    level: 'inline',
    start: (source) => source.indexOf('[^'),
    tokenize(source) {
      const match = source.match(/^\[\^([^\]\n]+)\]/);
      return match ? { type: 'linuxdoFootnoteReference', raw: match[0], label: match[1] } : undefined;
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('linuxdoFootnoteReference', { raw: token.raw, label: token.label });
  },
  renderMarkdown: renderRawMarkdown
});

const LinuxDoFootnoteDefinitionNode = TiptapNode.create({
  name: 'linuxdoFootnoteDefinition',
  group: 'block',
  atom: true,
  isolating: true,
  priority: 1_000,
  addAttributes: footnoteMarkdownAttributes,
  parseHTML() {
    return [{ tag: 'div[data-composer-node="linuxdo-footnote-definition"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'tiptap-card private-card',
        'data-composer-node': 'linuxdo-footnote-definition',
        contenteditable: 'false'
      }),
      ['strong', {}, `脚注定义 ${String(node.attrs.label || '')}`],
      ['span', { class: 'card-body' }, String(node.attrs.raw || '')]
    ];
  },
  markdownTokenName: 'linuxdoFootnoteDefinition',
  markdownTokenizer: {
    name: 'linuxdoFootnoteDefinition',
    level: 'block',
    start: markdownBlockStart(/^\[\^[^\]\n]+\]:/m, '[^'),
    tokenize(source) {
      const first = source.match(/^\[\^([^\]\n]+)\]:[^\n]*(?:\n|$)/);
      if (!first) return undefined;
      let end = first[0].length;
      while (end < source.length) {
        const lineEnd = source.indexOf('\n', end);
        const line = source.slice(end, lineEnd < 0 ? source.length : lineEnd + 1);
        if (!/^\s{2,}\S/.test(line)) break;
        end += line.length;
      }
      const raw = source.slice(0, end).replace(/\n$/, '');
      return { type: 'linuxdoFootnoteDefinition', raw, label: first[1] };
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('linuxdoFootnoteDefinition', { raw: token.raw, label: token.label });
  },
  renderMarkdown: renderRawMarkdown
});

function escapeGfmTableCell(value: string) {
  if (!value.includes('|')) return value;
  // Consume escaped backslashes and pipes in pairs before escaping a bare pipe.
  return value.replace(/\\[\\|]|\|/g, (token) => (token === '|' ? '\\|' : token));
}

export function setGfmColumnAlignment(editor: TiptapEditor, alignment: 'left' | 'center' | 'right') {
  return editor
    .chain()
    .focus()
    .command(({ state, tr }) => {
      const rectangle = selectedRect(state);
      const positions = new Set<number>();
      for (let row = 0; row < rectangle.map.height; row += 1) {
        for (let column = rectangle.left; column < rectangle.right; column += 1) {
          positions.add(rectangle.tableStart + rectangle.map.positionAt(row, column, rectangle.table));
        }
      }
      positions.forEach((position) => {
        const cell = tr.doc.nodeAt(position);
        if (cell) tr.setNodeMarkup(position, undefined, { ...cell.attrs, align: alignment });
      });
      return true;
    })
    .run();
}

// Tiptap's list tokenizers split the whole remaining draft before checking their first item.
// Only reject impossible prefixes here. The original tokenizer owns list grammar and nesting.
function listTokenizer(
  tokenizer: MarkdownTokenizer | undefined,
  prefix: RegExp,
  nestedStart?: ReturnType<typeof markdownBlockStart>
): MarkdownTokenizer | undefined {
  if (!tokenizer) return undefined;
  // A letter marker can interrupt a paragraph only within the same ordered item.
  // The synchronous lexer recursively calls this tokenizer on the item's blocks.
  let depth = 0;
  return {
    ...tokenizer,
    start: nestedStart
      ? function (this: ThisParameterType<ReturnType<typeof markdownBlockStart>>, source: string) {
          return depth ? nestedStart.call(this, source) : -1;
        }
      : tokenizer.start,
    tokenize(source, tokens, lexer) {
      if (!prefix.test(source)) return;
      depth++;
      try {
        return tokenizer.tokenize(source, tokens, lexer);
      } finally {
        depth--;
      }
    }
  };
}

// Tiptap 3.31 separates blocks with two newlines. A second consecutive empty
// paragraph emits &nbsp;, so leave that and all formatted content to the original renderer.
function plainParagraphText(blocks: JSONContent[]) {
  const paragraphs: string[] = [];
  for (const block of blocks) {
    const text = block.content?.[0];
    if (
      block.type !== 'paragraph' ||
      block.marks?.length ||
      (block.content?.length ?? 0) > 1 ||
      (text && (text.type !== 'text' || text.marks?.length)) ||
      (!text && paragraphs.at(-1) === '')
    )
      return;
    paragraphs.push(text?.text ?? '');
  }
  return paragraphs.join('\n\n');
}

const diagramLanguage = /^(mermaid|chart|graphviz)(?=[ \t]|$)/i;

// Only Marked's block tokens can be diagrams. An inline example must never interrupt a paragraph.
function diagramBlock(token: MarkdownToken) {
  const kind = diagramLanguage.exec(token.lang ?? '')?.[1]?.toLowerCase();
  if (!kind || !token.raw) return;
  const raw = token.raw.replace(/\n$/, '');
  const open = /^ {0,3}(`{3,})/.exec(raw);
  if (!open) return;
  // Marked also emits a code token when the closing fence is missing.
  const close = /\n {0,3}(`{3,})[ \t]*$/.exec(raw);
  if (close?.[1]?.startsWith(open[1]!)) return { kind, raw };
}

// A longer delimiter also keeps Marked from ending a link label at an inner run of backticks.
function codeDelimiter(text: string, minimum: number, tilde = false) {
  let width = minimum;
  for (const run of text.matchAll(tilde ? /~+/g : /`+/g)) width = Math.max(width, run[0].length + 1);
  return (tilde ? '~' : '`').repeat(width);
}

export function markdownCodeBlock(text: string, language = '') {
  // A diagram card writes its own raw source. Editable examples must stay ordinary code when reopened.
  const fence = codeDelimiter(text, 3, diagramLanguage.test(language) || language.includes('`'));
  return fence + language + '\n' + text + '\n' + fence;
}

export function markdownCodeSpan(text: string) {
  // An extra inner delimiter also prevents Tiptap from moving edge whitespace outside the mark.
  const fence = codeDelimiter(text, /^\s|\s$/.test(text) ? 2 : 1);
  // CommonMark removes one surrounding space unless the entire span is spaces.
  const pad =
    text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text))
      ? ' '
      : '';
  return fence + pad + text + pad + fence;
}

// Tiptap 3.31 renders a code mark around a placeholder with one backtick
// per side (upstream #8298). Add any extra delimiters to the serialized
// copy while the actual span text is available, including code inside links.
function prepareCodeSpans(node: JSONContent): JSONContent {
  if (node.content) return { ...node, content: node.content.map(prepareCodeSpans) };
  const text = node.text;
  if (!text || !node.marks?.some((mark) => mark.type === 'code')) return node;

  const encoded = markdownCodeSpan(text);
  // Adjacent spans may share delimiters only inside the same link.
  const link = node.marks.find((mark) => mark.type === 'link');
  const marks = link
    ? node.marks.map((mark) => (mark.type === 'code' ? { ...mark, attrs: link.attrs } : mark))
    : node.marks;
  return { ...node, marks, text: encoded.slice(1, -1) };
}

const ComposerStarterKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) => {
      // A Markdown code span can be the label of a link, but its contents are literal.
      if (extension instanceof Mark && extension.name === 'code')
        return extension.extend({ excludes: 'bold code italic strike underline' });
      if (!(extension instanceof TiptapNode)) return extension;
      if (extension.name === 'codeBlock') {
        return extension.extend({
          parseMarkdown(token, helpers) {
            const diagram = diagramBlock(token);
            if (diagram) return helpers.createNode('forumPrivateBlock', diagram);
            // Tiptap 3.31 checks for a fence at column zero and drops indented fences.
            return extension.config.parseMarkdown!({ ...token, raw: token.raw?.trimStart() }, helpers);
          },
          renderMarkdown(node, helpers) {
            return markdownCodeBlock(helpers.renderChildren(node.content ?? []), node.attrs?.language ?? '');
          }
        });
      }
      if (extension.name === 'doc') {
        return extension.extend({
          renderMarkdown(node, helpers, context) {
            const text = plainParagraphText(node.content ?? []);
            if (text !== undefined) return helpers.renderChildren([{ type: 'text', text }]);
            const blocks = (node.content ?? []).map(prepareCodeSpans);
            // The card and the text after it are distinct editor blocks but can share a source line.
            let start = 0;
            const spans: string[] = [];
            for (let i = 1; i < blocks.length; i++) {
              const previous = blocks[i - 1]!;
              if (previous.type !== 'forumPrivateBlock' || !previous.attrs?.continuesLine) continue;
              const next = blocks[i]!;
              if (next.type !== 'forumPrivateBlock' && !(next.type === 'paragraph' && next.content?.length)) continue;
              spans.push(helpers.renderChildren(blocks.slice(start, i), '\n\n'));
              start = i;
            }
            if (!start) return extension.config.renderMarkdown!({ ...node, content: blocks }, helpers, context);
            spans.push(helpers.renderChildren(blocks.slice(start), '\n\n'));
            return spans.join('');
          }
        });
      }
      return extension.name === 'orderedList'
        ? extension.extend({
            markdownTokenizer: listTokenizer(
              extension.config.markdownTokenizer,
              /^\s*[a-zA-Z0-9]+[.)]\s/,
              markdownBlockStart(/\n {0,3}(?:[ivxlcdmIVXLCDM]+|[a-z]{1,2}|[A-Z]{1,2})[.)][ \t]/)
            )
          })
        : extension;
    });
  }
});

const ComposerTaskList = TaskList.extend({
  markdownTokenizer: listTokenizer(TaskList.config.markdownTokenizer, /^\s*[-+*]\s+\[[ xX]\]\s/)
});

const gfmTableSeparatorLine = /^[ \t|:]*-[ \t|:-]*$/;

function hasGfmTableDelimiter(source: string, requireHeaderPipe: boolean) {
  const firstBreak = source.indexOf('\n');
  if (firstBreak < 0) return false;
  if (requireHeaderPipe) {
    const pipe = source.indexOf('|');
    if (pipe < 0 || pipe > firstBreak) return false;
  }
  const nextBreak = source.indexOf('\n', firstBreak + 1);
  const sep = source.slice(firstBreak + 1, nextBreak < 0 ? source.length : nextBreak);
  return sep.includes('|') && gfmTableSeparatorLine.test(sep);
}

function tableTokenizer(tokenizer: MarkdownTokenizer | undefined): MarkdownTokenizer | undefined {
  if (!tokenizer || typeof tokenizer.start !== 'function') return tokenizer;
  return {
    ...tokenizer,
    start: (source) => (hasGfmTableDelimiter(source, true) ? 0 : -1),
    tokenize(source, tokens, lexer) {
      if (hasGfmTableDelimiter(source, false)) return tokenizer.tokenize(source, tokens, lexer);
    }
  };
}

const StrictGfmTable = Table.extend({
  markdownTokenizer: tableTokenizer(Table.config.markdownTokenizer),
  renderMarkdown(node, helpers) {
    return renderTableToMarkdown(node, {
      ...helpers,
      renderChildren: (children, separator) => escapeGfmTableCell(helpers.renderChildren(children, separator))
    });
  }
});

const StrictGfmTableHeaders = Extension.create({
  name: 'strictGfmTableHeaders',
  addProseMirrorPlugins() {
    const headerType = this.editor.schema.nodes.tableHeader;
    const cellType = this.editor.schema.nodes.tableCell;
    return [
      new Plugin({
        appendTransaction(transactions, _oldState, newState) {
          if (!headerType || !cellType || !transactions.some((transaction) => transaction.docChanged)) return null;
          const transaction = newState.tr;
          const mapping = new Mapping();
          for (const change of transactions) mapping.appendMapping(change.mapping);
          const checked = new Set<number>();
          let mapOffset = 0;
          for (const change of transactions) {
            mapOffset += change.mapping.maps.length;
            const remaining = mapping.slice(mapOffset);
            for (const { newRange } of getChangedRanges(change)) {
              const from = remaining.map(newRange.from, -1);
              const to = remaining.map(newRange.to, 1);
              // Include both sides of a deletion or a replaced row boundary.
              newState.doc.nodesBetween(
                Math.max(0, from - 1),
                Math.min(newState.doc.content.size, to + 1),
                (node, position) => {
                  if (node.type.name !== 'table') return;
                  if (checked.has(position)) return false;
                  checked.add(position);
                  node.forEach((row, rowOffset, index) => {
                    const expected = index === 0 ? headerType : cellType;
                    row.forEach((cell, offset) => {
                      if (cell.type !== expected)
                        transaction.setNodeMarkup(position + 2 + rowOffset + offset, expected, cell.attrs);
                    });
                  });
                  return false;
                }
              );
            }
          }
          return transaction.steps.length ? transaction : null;
        }
      })
    ];
  }
});

const ComposerTextCaret = Extension.create({
  name: 'composerTextCaret',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        view(view) {
          let followCaret = false;
          const pause = () => {
            followCaret = false;
          };
          const resize = new ResizeObserver(() => {
            if (followCaret && view.hasFocus() && view.state.selection instanceof TextSelection) {
              view.dispatch(view.state.tr.scrollIntoView());
            }
          });
          resize.observe(view.dom);
          resize.observe(document.documentElement);
          document.addEventListener('pointerdown', pause, true);
          document.addEventListener('wheel', pause, true);
          return {
            update(current, previous) {
              if (current.state.doc !== previous.doc || !current.state.selection.eq(previous.selection))
                followCaret = true;
            },
            destroy() {
              resize.disconnect();
              document.removeEventListener('pointerdown', pause, true);
              document.removeEventListener('wheel', pause, true);
            }
          };
        },
        appendTransaction(_transactions, _oldState, state) {
          if (!(state.selection instanceof GapCursor)) return null;
          let paragraph = null;
          createParagraphNear(state, (transaction) => {
            paragraph = transaction.setMeta('addToHistory', false);
          });
          return paragraph;
        }
      })
    ];
  }
});

type UploadFeedback = { label: string; fraction?: number; cancel?: () => Promise<unknown> };

type UploadRange = {
  id: string;
  from: number;
  to: number;
  original: Slice | string;
  placeholder?: ReturnType<typeof createUploadPlaceholder>;
};

// Mapping keeps the position current, but only an unchanged selection may be replaced.
export function uploadTarget({ from, to, original }: UploadRange, current: Slice | string) {
  const unchanged =
    typeof current === 'string' ? current === original : typeof original !== 'string' && current.eq(original);
  return { from: unchanged ? from : to, to };
}

export function createUploadPlaceholder(inline: boolean) {
  const element = document.createElement('span');
  element.className = `composer-image-upload ${inline ? 'composer-inline-upload' : 'composer-image-feedback'}`;
  element.contentEditable = 'false';
  const label = document.createElement('span');
  label.setAttribute('role', 'status');
  label.textContent = inline ? '准备上传…' : '上传中…';
  if (!inline) {
    element.append(label);
    return { element };
  }
  const progress = document.createElement('progress');
  progress.max = 1;
  progress.setAttribute('aria-label', '上传进度');
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.textContent = '取消上传';
  cancelButton.hidden = true;
  const content = document.createElement('span');
  content.className = 'composer-upload-content';
  content.append(label, progress);
  element.append(content, cancelButton);
  return {
    element,
    update({ label: text, fraction, cancel }: UploadFeedback) {
      if (label.textContent !== text) label.textContent = text;
      if (fraction === undefined) progress.removeAttribute('value');
      else progress.value = fraction;
      cancelButton.hidden = !cancel;
      cancelButton.onclick = cancel
        ? () => {
            if (cancelButton.disabled) return;
            cancelButton.disabled = true;
            cancelButton.textContent = '取消中…';
            void cancel().catch(() => {
              cancelButton.disabled = false;
              cancelButton.textContent = '取消上传';
            });
          }
        : null;
    }
  };
}

// Decorations are deliberately outside the document: a pending upload must never
// become Markdown in a saved draft or a real post.
export const imageUploadKey = new PluginKey<UploadRange | null>('imageUpload');

export const ComposerImageUpload = Extension.create({
  name: 'composerImageUpload',
  addProseMirrorPlugins() {
    return [
      new Plugin<UploadRange | null>({
        key: imageUploadKey,
        state: {
          init: () => null,
          apply(transaction, current) {
            const next = transaction.getMeta(imageUploadKey) as UploadRange | null | undefined;
            if (next !== undefined) return next;
            if (!current) return null;
            return {
              ...current,
              from: transaction.mapping.map(current.from, current.from === current.to ? 1 : -1),
              to: transaction.mapping.map(current.to, 1)
            };
          }
        },
        props: {
          decorations(state) {
            const pending = imageUploadKey.getState(state);
            const placeholder = pending?.placeholder;
            return pending && placeholder
              ? DecorationSet.create(state.doc, [
                  Decoration.widget(pending.from, () => placeholder.element, {
                    key: pending.id,
                    stopEvent: () => true,
                    side: 1
                  })
                ])
              : null;
          }
        }
      })
    ];
  }
});

class SourceUploadWidget extends WidgetType {
  constructor(private readonly placeholder: NonNullable<UploadRange['placeholder']>) {
    super();
  }
  eq(other: SourceUploadWidget) {
    return this.placeholder === other.placeholder;
  }
  toDOM() {
    return this.placeholder.element;
  }
}

export const sourceUploadEffect = StateEffect.define<UploadRange | null>();

export const sourceKeyboardPolicyEffect = StateEffect.define<string | null>();

type SourcePollRange = { from: number; to: number };

type SourcePollProtection = { ranges: readonly SourcePollRange[]; requiresFullScan: boolean };

const SOURCE_POLL_PREFIXES = [pendingPollPrefix, remotePollPrefix] as const;

const SOURCE_POLL_PREFIX_LOOKAROUND = Math.max(...SOURCE_POLL_PREFIXES.map((prefix) => prefix.length)) - 1;

function sourcePollProtection(source: string): SourcePollProtection {
  const local = nodeSeekPendingPollTokenRanges(source);
  const ranges = [...local, ...nodeSeekRemotePollMarkerRanges(source)].sort((a, b) => a.from - b.from);
  let from = source.indexOf(SOURCE_POLL_PREFIXES[0]);
  let index = 0;
  while (from >= 0) {
    const range = local[index++];
    // An unfinished prefix can consume a later token, and trimmed IDs may span lines.
    if (!range || range.from !== from || /[\r\n]/.test(source.slice(range.from, range.to))) {
      return { ranges, requiresFullScan: true };
    }
    from = source.indexOf(SOURCE_POLL_PREFIXES[0], range.to);
  }
  return { ranges, requiresFullScan: false };
}

export function createSourcePollProtectionField(getMarkdown: (document: EditorState['doc']) => string) {
  return StateField.define<SourcePollProtection>({
    create: (state) => sourcePollProtection(getMarkdown(state.doc)),
    update(current, transaction) {
      if (!transaction.docChanged) return current;
      const document = transaction.newDoc;
      if (current.requiresFullScan) return sourcePollProtection(getMarkdown(document));
      const changedLines: SourcePollRange[] = [];
      let rangeIndex = 0;
      transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
        const nearby = document.sliceString(
          Math.max(0, fromB - SOURCE_POLL_PREFIX_LOOKAROUND),
          Math.min(document.length, toB + SOURCE_POLL_PREFIX_LOOKAROUND)
        );
        while (rangeIndex < current.ranges.length && current.ranges[rangeIndex]!.to < fromA) rangeIndex++;
        const range = current.ranges[rangeIndex];
        if ((!range || range.from > toA) && !SOURCE_POLL_PREFIXES.some((prefix) => nearby.includes(prefix))) return;
        const from = document.lineAt(fromB).from;
        const to = document.lineAt(toB).to;
        const previous = changedLines.at(-1);
        if (previous && from <= previous.to + 1) previous.to = Math.max(previous.to, to);
        else changedLines.push({ from, to });
      });
      const ranges: SourcePollRange[] = [];
      let lineIndex = 0;
      for (const range of current.ranges) {
        const from = transaction.changes.mapPos(range.from, 1);
        const to = transaction.changes.mapPos(range.to, -1);
        while (lineIndex < changedLines.length && changedLines[lineIndex]!.to < from) lineIndex++;
        if (from < to && (lineIndex === changedLines.length || changedLines[lineIndex]!.from > to))
          ranges.push({ from, to });
      }
      for (const line of changedLines) {
        const next = sourcePollProtection(document.sliceString(line.from, line.to));
        if (next.requiresFullScan) return sourcePollProtection(getMarkdown(document));
        for (const range of next.ranges) ranges.push({ from: line.from + range.from, to: line.from + range.to });
      }
      if (changedLines.length) ranges.sort((a, b) => a.from - b.from);
      return { ranges, requiresFullScan: false };
    }
  });
}

export const sourceKeyboardPolicyField = StateField.define<string | null>({
  create: () => null,
  update(current, transaction) {
    for (const effect of transaction.effects) if (effect.is(sourceKeyboardPolicyEffect)) return effect.value;
    return current;
  },
  provide: (field) =>
    EditorView.contentAttributes.from(field, (policy): Record<string, string> =>
      policy === null ? {} : { virtualkeyboardpolicy: policy }
    )
});

export const sourceUploadField = StateField.define<UploadRange | null>({
  create: () => null,
  update(current, transaction) {
    for (const effect of transaction.effects) if (effect.is(sourceUploadEffect)) return effect.value;
    return current
      ? {
          ...current,
          from: transaction.changes.mapPos(current.from, current.from === current.to ? 1 : -1),
          to: transaction.changes.mapPos(current.to, 1)
        }
      : null;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (pending) =>
      pending?.placeholder
        ? SourceDecoration.set([
            SourceDecoration.widget({ widget: new SourceUploadWidget(pending.placeholder), side: 1 }).range(
              pending.from
            )
          ])
        : SourceDecoration.none
    )
});

export function composerEditorExtensions(runtimeDocument: EditorRuntimeDocument = createEditorRuntimeDocument()) {
  const paragraph = Paragraph.extend({
    parseMarkdown(token, helpers) {
      const parsed = Paragraph.config.parseMarkdown!(token, helpers);
      if (
        !parsed ||
        Array.isArray(parsed) ||
        !('type' in parsed) ||
        parsed.type !== 'paragraph' ||
        !parsed.content?.some((node) => node.type === 'image')
      )
        return parsed;
      // Tiptap only unwraps a lone Markdown image; mixed image paragraphs otherwise violate inline*.
      const blocks: JSONContent[] = [];
      let content: JSONContent[] = [];
      const flush = () => {
        if (content.length) blocks.push(helpers.createNode('paragraph', parsed.attrs, content));
        content = [];
      };
      for (const node of parsed.content) {
        if (node.type === 'image') {
          flush();
          blocks.push(node);
        } else content.push(node);
      }
      flush();
      return blocks;
    }
  });
  const attachmentLink = Link.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        attachment: {
          default: false,
          parseHTML: (element) =>
            runtimeDocument.config?.site === 'linuxdo' && element.classList.contains('composer-attachment'),
          renderHTML: (attributes) => (attributes.attachment ? { class: 'composer-attachment' } : {})
        }
      };
    },
    parseMarkdown(token, helpers) {
      // Discourse renders the label while keeping its attachment suffix in the link mark.
      const tokens = token.tokens || [];
      const last = tokens.at(-1);
      const attachment =
        runtimeDocument.config?.site === 'linuxdo' && last?.type === 'text' && last.text?.endsWith('|attachment');
      const parsed = Link.config.parseMarkdown!(
        attachment
          ? { ...token, tokens: [...tokens.slice(0, -1), { ...last, text: last.text!.slice(0, -11) }] }
          : token,
        helpers
      );
      if (!parsed || !('mark' in parsed)) return parsed;
      // Tiptap applies link marks to text. An image is a leaf block, so it
      // needs the destination and title before the paragraph is split.
      for (const child of parsed.content ?? []) {
        if (child.type === 'image') child.attrs = { ...child.attrs, imageLink: parsed.attrs };
      }
      return attachment ? { ...parsed, attrs: { ...parsed.attrs, attachment: true } } : parsed;
    },
    renderMarkdown(node, helpers) {
      const { href, title, attachment } = node.attrs ?? {};
      const label = helpers.renderChildren(node) + (attachment ? '|attachment' : '');
      return markdownLink(label, href, title);
    }
  }).configure({ openOnClick: false, autolink: true });
  return [
    ComposerStarterKit.configure({
      link: false,
      paragraph: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      hardBreak: { keepMarks: true }
    }),
    Markdown.configure({
      markedOptions: {
        gfm: true,
        breaks: true,
        extensions: { renderers: {}, childTokens: {}, block: [readBlockStart], inline: [readComposerLink] }
      }
    }),
    paragraph,
    attachmentLink,
    TableKit.configure({ table: false }),
    StrictGfmTable.configure({ resizable: false }),
    StrictGfmTableHeaders,
    ComposerTextCaret,
    ComposerImageUpload,
    ComposerTaskList,
    TaskItem.configure({ nested: true }),
    createComposerImage(runtimeDocument).configure({ allowBase64: false, resize: false }),
    ForumExpressionNode,
    createPendingNodeSeekPollNode(runtimeDocument.pendingPolls),
    NodeSeekRemotePollNode,
    NodeSeekStardustNode,
    ForumPrivateBlockNode,
    LinuxDoDateNode,
    LinuxDoFootnoteDefinitionNode,
    LinuxDoFootnoteReferenceNode
  ];
}

export function currentAtom(editor: TiptapEditor | null, type: string) {
  const selection = editor?.state.selection as { node?: { type: { name: string }; attrs: Record<string, unknown> } };
  return selection?.node?.type.name === type ? selection.node : null;
}

export function insertionRange(selection: Selection) {
  return selection instanceof NodeSelection && selection.node.isAtom
    ? { from: selection.to, to: selection.to }
    : selection;
}

export function insertMarkdown(editor: TiptapEditor, markdown: string) {
  const selection = editor.state.selection;
  const range = insertionRange(selection);
  if (editor.schema.nodes.yaohuoVideo) {
    insertYaohuoRich(editor, markdown, range);
    editor.commands.focus(undefined, { scrollIntoView: false });
    return;
  }
  const chain = editor.chain().focus(undefined, { scrollIntoView: false });
  if (range === selection) chain.insertContent(markdown, { contentType: 'markdown' }).run();
  else chain.insertContentAt(range.to, markdown, { contentType: 'markdown', updateSelection: true }).run();
  ensureTextSelectionAfterBlock(editor);
}

export function ensureTextSelectionAfterBlock(editor: TiptapEditor) {
  if (editor.state.selection instanceof TextSelection) {
    return;
  }
  const next = Selection.findFrom(editor.state.doc.resolve(editor.state.selection.to), 1, true);
  if (next instanceof TextSelection && next.from <= editor.state.selection.to + 1) {
    editor.view.dispatch(editor.state.tr.setSelection(next));
  } else {
    const position = editor.state.selection.to;
    const transaction = editor.state.tr.insert(position, editor.schema.nodes.paragraph!.create());
    editor.view.dispatch(transaction.setSelection(TextSelection.create(transaction.doc, position + 1)));
  }
}

export function insertBlockContent(editor: TiptapEditor, type: string, attrs: Record<string, unknown>) {
  const selection = editor.state.selection;
  const selected = selection instanceof NodeSelection ? selection.node : null;
  const sameNode =
    selected?.type.name === type &&
    (type !== 'forumPrivateBlock' || String(selected.attrs.kind || '') === String(attrs.kind || ''));
  const chain = editor.chain();
  if (sameNode) chain.updateAttributes(type, attrs).run();
  else if (selected?.isAtom) chain.insertContentAt(selection.to, { type, attrs }, { updateSelection: true }).run();
  else chain.insertContent({ type, attrs }).run();
  ensureTextSelectionAfterBlock(editor);
}

export function htmlHasMergedTableCells(html: string) {
  let merged = false;
  transformHtmlSegments(
    html,
    () => '',
    (tag) => {
      if (!merged && /^<t[dh](?=[\s/>])/i.test(tag)) {
        merged = ['colspan', 'rowspan'].some((name) => Number(htmlTagAttribute(tag, name) || '1') !== 1);
      }
      return '';
    }
  );
  return merged;
}

export function sanitizePastedHtml(html: string) {
  if (htmlHasMergedTableCells(html)) return '';
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p',
      'br',
      'strong',
      'b',
      'em',
      'i',
      's',
      'del',
      'u',
      'code',
      'pre',
      'blockquote',
      'a',
      'img',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'ul',
      'ol',
      'li',
      'hr',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td'
    ],
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'data-type', 'data-checked']
  });
}

export function analyzeMarkdown(markdown: string, site: RuntimeConfig['site'] | undefined) {
  const ubb = site === 'yaohuo';
  const hasPollMarker = !ubb && markdown.includes(pendingPollPrefix);
  const hasStardust = site === 'nodeseek' && markdown.includes(stardustPrefix);
  const hasPrivateTags = site === 'linuxdo' && /\[(?:poll|details|spoiler)/i.test(markdown);
  const hasTableCells = !ubb && /<t[dh]/i.test(markdown);
  // Code masking preserves offsets. A draft without any candidate validation markup needs no syntax tree.
  const activeMarkdown =
    hasPollMarker || hasStardust || hasPrivateTags || hasTableCells
      ? maskComposerCode(markdown, hasPrivateTags)
      : markdown;
  const issues: ComposerValidationIssue[] = [];
  if (markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH) {
    issues.push({ code: 'too-long', message: '正文超过允许长度' });
  }
  if (hasPrivateTags) {
    for (const [tag, stack] of scanPrivateTags(activeMarkdown)) {
      const from = stack[0];
      if (from !== undefined)
        issues.push({ code: `linuxdo-${tag}`, message: `[${tag} 缺少 [/${tag}]`, from, to: from + tag.length + 1 });
    }
  }
  if (hasTableCells && htmlHasMergedTableCells(activeMarkdown)) {
    issues.push({ code: 'merged-table', message: '合并单元格无法无损发布为 GFM' });
  }
  const activePolls = hasPollMarker ? nodeSeekPendingPollTokenRanges(activeMarkdown) : [];
  return {
    markdown,
    site,
    issues,
    isEmpty: ubb ? !markdown.trim() : composerMarkdownIsEmpty(markdown),
    hasPollMarker,
    activePolls,
    sourcePolls:
      hasPollMarker && site === 'nodeseek' && activeMarkdown !== markdown
        ? nodeSeekPendingPollTokenRanges(markdown)
        : ubb
          ? []
          : activePolls,
    stardust: hasStardust ? nodeSeekStardustMarkerRanges(activeMarkdown) : []
  };
}

export function validateMarkdown(
  analysis: ReturnType<typeof analyzeMarkdown>,
  config: RuntimeConfig | null,
  pollsById: Map<string, PendingNodeSeekPoll>
) {
  const issues = [...analysis.issues];
  for (const { localId, from, to } of analysis.activePolls) {
    if (issues.length >= MAX_COMPOSER_VALIDATION_ISSUES) break;
    if (!pollsById.has(localId)) {
      issues.push({ code: 'missing-poll-sidecar', message: '本地投票数据缺失，请移除后重新插入', from, to });
    }
  }
  if (config?.site === 'nodeseek') {
    for (const { receive, from, to } of analysis.stardust) {
      if (issues.length >= MAX_COMPOSER_VALIDATION_ISSUES) break;
      if (!receive) continue;
      if (!normalizeNodeSeekStardustRefId(receive.refId)) {
        issues.push({ code: 'stardust-ref-invalid', message: 'Ref ID 必须为大于等于 100 的安全整数', from, to });
      }
      if (config.nodeSeekMemberId && receive.receiverMemberId !== config.nodeSeekMemberId) {
        issues.push({
          code: 'stardust-receiver-mismatch',
          message: '收款卡片属于其他账号，请替换为当前账号或移除',
          from,
          to
        });
      }
    }
  }
  return issues.length > MAX_COMPOSER_VALIDATION_ISSUES ? issues.slice(0, MAX_COMPOSER_VALIDATION_ISSUES) : issues;
}
