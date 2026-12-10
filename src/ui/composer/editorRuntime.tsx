import {
  Extension,
  Node as TiptapNode,
  findParentNodeClosestToPos,
  getChangedRanges,
  mergeAttributes,
  type JSONContent,
  type MarkdownTokenizer,
  type Editor as TiptapEditor
} from '@tiptap/core';
import { Markdown } from '@tiptap/markdown';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { createParagraphNear } from '@tiptap/pm/commands';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { selectedRect } from '@tiptap/pm/tables';
import { Mapping } from '@tiptap/pm/transform';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { StarterKit } from '@tiptap/starter-kit';
import { Table, TableKit, renderTableToMarkdown } from '@tiptap/extension-table';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Image } from '@tiptap/extension-image';
import { Link } from '@tiptap/extension-link';
import { Paragraph } from '@tiptap/extension-paragraph';
import { EditorState, StateEffect, StateField, Transaction as CodeMirrorTransaction } from '@codemirror/state';
import { Decoration as SourceDecoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import { parser as markdownParser } from '@lezer/markdown';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import DOMPurify from 'dompurify';
import {
  Bold,
  ChartColumnIncreasing,
  ChevronDown,
  CodeXml,
  Eye,
  FileText,
  Italic,
  Link as LinkIcon,
  List,
  Minus,
  Pilcrow,
  Plus,
  Quote,
  Redo2,
  Search,
  SquareCode,
  Strikethrough,
  Table2,
  Trash2,
  Type,
  Underline,
  Undo2,
  Wallet,
  Wrench,
  X
} from 'lucide-react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './editorRuntime.css';
import {
  createEditorRuntimeDocument,
  editorRuntimeDocumentSite,
  type EditorRuntimeDocument,
  type EditorRuntimeDocumentState
} from './editorRuntimeDocument';
import { createEditorRuntimePanels } from './editorRuntimePanels';
import { createEditorPollCapabilities, createEditorTemplateCatalog } from './editorRuntimeCatalogs';
import {
  insertYaohuoRich,
  replaceYaohuoRich,
  serializeYaohuoRich,
  serializeYaohuoSource,
  yaohuoLineBreaksField,
  yaohuoRichExtensions,
  yaohuoSourceChange,
  yaohuoSourceRange,
  yaohuoSourceExtensions
} from './yaohuoUbbEditors';
import {
  normalizeYaohuoEmoji,
  yaohuoUbbAtoms,
  type YaohuoEmoji,
  type YaohuoLineBreak,
  type YaohuoMention
} from '@/domain/forum/yaohuoUbbDocument';
import {
  YaohuoEmojiPanel,
  YaohuoFacePanel,
  YaohuoMediaPanel,
  YaohuoMentionPanel,
  YaohuoToolsPanel,
  type YaohuoPanelRequest
} from './yaohuoUbbPanels';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  composerMarkdownIsEmpty,
  MAX_COMPOSER_POLL_COUNT,
  MAX_COMPOSER_VALIDATION_ISSUES,
  generateNodeSeekPendingPollId,
  generateNodeSeekStardustRefId,
  isTopicReplyIntent,
  nodeSeekPendingPollIdFromToken,
  nodeSeekPendingPollToken,
  nodeSeekPendingPollTokenRanges,
  nodeSeekRemotePollMarkerRanges,
  nodeSeekStardustMarkerRanges,
  normalizeNodeSeekStardustRefId,
  normalizePendingNodeSeekPoll,
  parseNodeSeekStardustReceive,
  replyEditRecoveryText,
  serializeNodeSeekStardustReceive,
  type ComposerMode,
  type ComposerSnapshot,
  type ComposerValidationIssue,
  type PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import {
  emptyLinuxDoPoll,
  parseLinuxDoPoll,
  serializeLinuxDoPoll,
  type LinuxDoPollCapabilities,
  type LinuxDoPollDraft
} from '@/domain/forum/linuxDoPoll';
import { NODESEEK_STICKER_CATEGORIES, nodeSeekStickerForCode } from '@/domain/forum/nodeSeekStickers';
import { maskMarkdownCode } from '@/domain/forum/markdownCode';
import { htmlTagAttribute, transformHtmlSegments } from '@/domain/forum/htmlSegments';
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import {
  composerHostMessageSchema,
  nextComposerRequestId,
  EDIT_RECOVERY_CHUNK_LENGTH,
  linuxDoPollCapabilitiesSchema,
  type ComposerHostMessage,
  type ComposerToolbarAction,
  type ComposerToolbarState as HostToolbarState
} from './structuredComposerBridge';
import {
  EditorButton,
  EditorCard,
  EditorCardBody,
  EditorCardHeader,
  EditorDropdown,
  EditorDropdownCheckboxItem,
  EditorDropdownItem,
  EditorDropdownRadioGroup,
  EditorDropdownRadioItem,
  EditorInput,
  EditorLinkForm,
  EditorSeparator,
  EditorToolbar
} from './tiptapUi';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (value: string) => void };
  }
}

type RuntimeConfig = Extract<ComposerHostMessage, { type: 'INIT' }>['payload'];
type RuntimeTheme = RuntimeConfig['theme'];
type TemplateSummary = { id: string; title: string; content: string };
type ComposerBuilder = HostToolbarState['builder'];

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

function discourseDateMarkup() {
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
    start: (source) => source.search(/:[A-Za-z0-9][A-Za-z0-9_+-]{0,99}:/),
    tokenize(source) {
      const match = source.match(/^:[A-Za-z0-9][A-Za-z0-9_+-]{0,99}:/);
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

function setExpressionConfig(editor: TiptapEditor | null, config: RuntimeConfig | null) {
  if (!editor || editor.schema.nodes.yaohuoVideo) return;
  ((editor.storage as unknown as Record<string, unknown>).image as { config: RuntimeConfig | null }).config = config;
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

function replaceRichMarkdownDocument(editor: TiptapEditor | null, markdown: string) {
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
function flushInputForClose(view: EditorView | TiptapEditor['view']) {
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

const pendingPolls = new Map<string, PendingNodeSeekPoll>();
const hostActionResolvers = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

function postMessage(type: string, payload: unknown) {
  window.ReactNativeWebView?.postMessage(JSON.stringify({ type, payload }));
}

async function requestHostAction(
  config: RuntimeConfig | null,
  action:
    | 'upload-image'
    | 'preview-topic'
    | 'prepare-panel'
    | 'upload-video'
    | 'cancel-upload'
    | 'load-yaohuo-emoji'
    | 'remember-yaohuo-emoji'
    | 'load-yaohuo-mentions'
    | 'select-yaohuo-face'
    | 'load-linuxdo-templates'
    | 'use-linuxdo-template'
    | 'load-linuxdo-poll-capabilities'
    | 'resolve-linuxdo-upload',
  data?: unknown
) {
  const requestId = nextComposerRequestId('host');
  postMessage('REQUEST_HOST_ACTION', {
    documentEpoch: config?.documentEpoch ?? 0,
    requestId,
    action,
    ...(data === undefined ? {} : { data })
  });
  return new Promise<unknown>((resolve, reject) => hostActionResolvers.set(requestId, { resolve, reject }));
}

function replaceCodeMirrorDocument(view: EditorView, value: string) {
  const { state } = view;
  const insert = state.toText(value);
  view.dispatch({
    ...(state.field(yaohuoLineBreaksField, false)
      ? yaohuoSourceChange(state, 0, state.doc.length, value)
      : { changes: { from: 0, to: state.doc.length, insert } }),
    selection: { anchor: Math.min(insert.length, state.selection.main.head) },
    annotations: CodeMirrorTransaction.addToHistory.of(false)
  });
}

function markdownTokenFromStart(source: string, prefix: string) {
  if (!source.startsWith(prefix)) return null;
  let end = prefix.length;
  while (end < source.length && !/[\s<>"']/u.test(source[end]!)) end += 1;
  return source.slice(0, end);
}

const pendingPollPrefix = '<!-- wz:nodeseek-poll:';

const PendingNodeSeekPollNode = TiptapNode.create({
  name: 'pendingNodeSeekPoll',
  group: 'block',
  atom: true,
  isolating: true,
  addAttributes() {
    return {
      localId: { default: '' },
      title: { default: '' },
      multiple: { default: false },
      isPublic: { default: false },
      options: { default: '[]' },
      fingerprint: { default: '' },
      remoteId: { default: '' }
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-composer-node="pending-nodeseek-poll"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    let options: string[];
    try {
      options = JSON.parse(String(node.attrs.options || '[]'));
    } catch {
      options = [];
    }
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'tiptap-card private-card poll-card',
        'data-composer-node': 'pending-nodeseek-poll',
        contenteditable: 'false'
      }),
      ['strong', {}, String(node.attrs.title || 'NodeSeek 投票')],
      [
        'span',
        { class: 'card-meta' },
        `${node.attrs.multiple ? '多选' : '单选'} · ${node.attrs.isPublic ? '公开' : '匿名'}`
      ],
      ['span', { class: 'card-body' }, options.map((option) => `○ ${option}`).join('\n')]
    ];
  },
  markdownTokenName: 'pendingNodeSeekPoll',
  markdownTokenizer: {
    name: 'pendingNodeSeekPoll',
    level: 'block',
    start: (source) => source.indexOf(pendingPollPrefix),
    tokenize(source) {
      const suffix = ' -->';
      if (!source.startsWith(pendingPollPrefix)) return undefined;
      const end = source.indexOf(suffix);
      if (end < 0) return undefined;
      const raw = source.slice(0, end + suffix.length);
      const localId = nodeSeekPendingPollIdFromToken(raw);
      return localId ? { type: 'pendingNodeSeekPoll', raw, localId } : undefined;
    }
  },
  parseMarkdown(token, helpers) {
    const localId = String(token.localId || '');
    const poll = pendingPolls.get(localId);
    return helpers.createNode('pendingNodeSeekPoll', {
      localId,
      title: poll?.title || '待发布投票',
      multiple: poll?.multiple || false,
      isPublic: poll?.isPublic || false,
      options: JSON.stringify(poll?.options || []),
      fingerprint: poll?.fingerprint || '',
      remoteId: poll?.remoteId || ''
    });
  },
  renderMarkdown(node) {
    return nodeSeekPendingPollToken(String(node.attrs?.localId || ''));
  }
});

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
    start: (source) => source.indexOf('nsapp://vote?id='),
    tokenize(source) {
      const match = source.match(/^nsapp:\/\/vote\?id=(\d+)/);
      return match ? { type: 'nodeSeekRemotePoll', raw: match[0], pollId: match[1] } : undefined;
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('nodeSeekRemotePoll', { pollId: token.pollId, raw: token.raw });
  },
  renderMarkdown(node) {
    return String(node.attrs?.raw || `nsapp://vote?id=${node.attrs?.pollId || ''}`);
  }
});

const stardustPrefix = 'nsapp://stardust-receive?';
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
    start: (source) => source.indexOf(stardustPrefix),
    tokenize(source) {
      const raw = markdownTokenFromStart(source, stardustPrefix);
      if (!raw) return undefined;
      const receive = parseNodeSeekStardustReceive(raw);
      return receive ? { type: 'nodeSeekStardust', raw, receive } : undefined;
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
  [/^\[poll(?=[\s=\]])[^\]\n]*\](?![(\[])[\s\S]*?\[\/poll\]/i, 'linuxdo-poll'],
  [/^\[details(?=[\s=\]])[^\]\n]*\](?![(\[])[\s\S]*?\[\/details\]/i, 'details'],
  [/^\[spoiler(?=[\s=\]])[^\]\n]*\](?![(\[])[\s\S]*?\[\/spoiler\]/i, 'spoiler'],
  [/^\[math[\s\S]*?\[\/math\]/i, 'formula'],
  [/^\[wrap=[\s\S]*?\[\/wrap\]/i, 'scrolling']
] as const;

function asciiLowerCase(text: string) {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function privateBlockFromStart(source: string): PrivateBlock | null {
  // Marked passes the entire remaining draft to each block tokenizer.
  if (!/^[[$:<`]/.test(source)) return null;
  for (const [pattern, kind] of pairedPrivateBlocks) {
    const match = pattern.exec(source);
    if (match) return { kind, raw: match[0] };
  }
  if (source.startsWith('$$')) {
    const closeAt = source.indexOf('$$', 2);
    if (closeAt >= 0) return { kind: 'formula', raw: source.slice(0, closeAt + 2) };
  }
  if (source.startsWith(':::')) {
    const lineEnd = source.indexOf('\n');
    const closeAt = source.indexOf('\n:::', lineEnd < 0 ? 3 : lineEnd);
    if (closeAt >= 0) return { kind: 'private-block', raw: source.slice(0, closeAt + 4) };
  }
  const fenced = source.match(/^```(mermaid|chart|graphviz)\b[^\n]*\n[\s\S]*?\n```(?=\n|$)/i);
  if (fenced) return { kind: fenced[1]!.toLowerCase(), raw: fenced[0] };
  const toc = source.match(/^(?:\[toc\]|<!-- toc -->)/i);
  if (toc) return { kind: 'toc', raw: toc[0] };
  const unknownPair = source.match(/^\[([a-z][\w-]*)(?:[^\]\n]*)\][\s\S]*?\[\/\1\](?=\n|$)/i);
  if (unknownPair) return { kind: 'private-block', raw: unknownPair[0] };
  const unknownSingle = source.match(/^\[(?!date=)[a-z][^\]\n]*\](?=\n|$)/i);
  if (unknownSingle) return { kind: 'private-block', raw: unknownSingle[0] };
  return null;
}

function privateBlockStart(source: string) {
  // Known markers may interrupt a paragraph. Unknown tags must occupy their own line.
  return source.search(
    /\[(?:poll|details|spoiler|math|wrap=|toc\])|\$\$|:::|```(?:mermaid|chart|graphviz)|<!-- toc -->|^\[(?!date=)[a-z][^\]\n]*\](?:\n|$)/im
  );
}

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
    const summary = raw.slice(0, raw.indexOf(']') + 1).match(/=["']?([^\]"']+)/)?.[1] || '详情';
    return {
      title: `详情 · ${summary}`,
      body: raw.slice(raw.indexOf(']') + 1, asciiLowerCase(raw).lastIndexOf('[/details]')).trim()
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
    graphviz: 'Graphviz',
    'private-block': '站点私有块'
  };
  return { title: labels[kind] || '站点私有块', body: raw };
}

const ForumPrivateBlockNode = TiptapNode.create({
  name: 'forumPrivateBlock',
  group: 'block',
  atom: true,
  isolating: true,
  addAttributes() {
    return { kind: { default: 'private-block' }, raw: { default: '' } };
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
    tokenize(source) {
      const block = privateBlockFromStart(source);
      return block ? { type: 'forumPrivateBlock', raw: block.raw, kind: block.kind } : undefined;
    }
  },
  parseMarkdown(token, helpers) {
    return helpers.createNode('forumPrivateBlock', { kind: token.kind, raw: token.raw });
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
    start: (source) => source.search(/^\[\^[^\]\n]+\]:/m),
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
  let output = '';
  let precedingBackslashes = 0;
  for (const character of value) {
    if (character === '|' && precedingBackslashes % 2 === 0) output += '\\';
    output += character;
    precedingBackslashes = character === '\\' ? precedingBackslashes + 1 : 0;
  }
  return output;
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
function listTokenizer(tokenizer: MarkdownTokenizer | undefined, prefix: RegExp): MarkdownTokenizer | undefined {
  if (!tokenizer) return undefined;
  return {
    ...tokenizer,
    tokenize(source, tokens, lexer) {
      if (prefix.test(source)) return tokenizer.tokenize(source, tokens, lexer);
    }
  };
}

const ComposerStarterKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) =>
      extension.name === 'orderedList' && extension instanceof TiptapNode
        ? extension.extend({
            markdownTokenizer: listTokenizer(extension.config.markdownTokenizer, /^\s*[a-zA-Z0-9]+[.)]\s/)
          })
        : extension
    );
  }
});

const ComposerTaskList = TaskList.extend({
  markdownTokenizer: listTokenizer(TaskList.config.markdownTokenizer, /^\s*[-+*]\s+\[[ xX]\]\s/)
});

function tableTokenizer(tokenizer: MarkdownTokenizer | undefined): MarkdownTokenizer | undefined {
  if (!tokenizer || typeof tokenizer.start !== 'function') return tokenizer;
  const start = tokenizer.start;
  return {
    ...tokenizer,
    start(source) {
      // GFM's table-start check reads exactly the header and delimiter rows.
      const firstBreak = source.indexOf('\n');
      if (firstBreak < 0) return -1;
      const nextBreak = source.indexOf('\n', firstBreak + 1);
      return start(nextBreak < 0 ? source : source.slice(0, nextBreak));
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

const ComposerImage = Image.extend({
  draggable: false,
  addStorage() {
    return { config: null as RuntimeConfig | null };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            beforeinput(view, event) {
              const { selection } = view.state;
              if (
                !view.editable ||
                !event.cancelable ||
                !['deleteContentBackward', 'deleteContentForward'].includes(event.inputType)
              )
                return false;
              let { from, to } = selection;
              if (selection instanceof NodeSelection) {
                if (selection.node.type.name !== 'image') return false;
              } else {
                const cursor = selection instanceof TextSelection ? selection.$cursor : null;
                const backward = event.inputType === 'deleteContentBackward';
                if (!cursor || cursor.parentOffset !== (backward ? 0 : cursor.parent.content.size)) return false;
                const edge = backward ? cursor.before() : cursor.after();
                const boundary = view.state.doc.resolve(edge);
                const image = backward ? boundary.nodeBefore : boundary.nodeAfter;
                if (image?.type.name !== 'image') return false;
                from = backward ? edge - image.nodeSize : edge;
                to = from + image.nodeSize;
              }
              // Finish the IME event before removing its DOM node, or Android closes the input connection.
              event.preventDefault();
              const transaction = view.state.tr.delete(from, to).scrollIntoView();
              requestAnimationFrame(() => {
                if (!view.isDestroyed && view.editable && view.state.doc === transaction.before)
                  view.dispatch(transaction);
              });
              return true;
            }
          }
        }
      })
    ];
  },
  addNodeView() {
    return ({ HTMLAttributes }) => {
      const dom = document.createElement('div');
      dom.className = 'composer-image';
      dom.contentEditable = 'false';
      // ProseMirror enables dragging again on mouse down over a selected node.
      Object.defineProperty(dom, 'draggable', {
        get: () => false,
        set: () => undefined
      });
      const preventDrag = (event: Event) => event.preventDefault();
      dom.addEventListener('dragstart', preventDrag, true);
      const feedback = document.createElement('button');
      feedback.type = 'button';
      feedback.className = 'tiptap-button composer-image-feedback';
      feedback.setAttribute('aria-live', 'polite');
      dom.append(feedback);
      type ImageAttempt =
        { kind: 'empty' } | { kind: 'disposed' } | { kind: 'loading' | 'loaded' | 'failed'; image: HTMLImageElement };
      let attempt: ImageAttempt = { kind: 'empty' };
      let resolvedSrc: string | undefined;
      const owns = (image: HTMLImageElement) =>
        attempt.kind !== 'empty' && attempt.kind !== 'disposed' && attempt.image === image;
      const releaseImage = () => {
        if (attempt.kind === 'empty' || attempt.kind === 'disposed') return;
        const { image } = attempt;
        image.onload = null;
        image.onerror = null;
        image.remove();
        attempt = { kind: 'empty' };
      };
      const settle = (image: HTMLImageElement, kind: 'loading' | 'loaded' | 'failed') => {
        if (!owns(image)) return;
        attempt = { kind, image };
        dom.setAttribute('aria-busy', String(kind === 'loading'));
        feedback.hidden = kind === 'loaded';
        feedback.disabled = kind !== 'failed';
        feedback.textContent = kind === 'failed' ? '图片加载失败，点击重试' : '图片加载中…';
        image.hidden = kind !== 'loaded';
      };
      const load = () => {
        if (attempt.kind === 'disposed') return;
        releaseImage();
        const image = document.createElement('img');
        attempt = { kind: 'loading', image };
        Object.entries(HTMLAttributes).forEach(([key, value]) => {
          if (key !== 'src' && value != null) image.setAttribute(key, String(value));
        });
        image.draggable = false;
        image.onload = () => settle(image, 'loaded');
        image.onerror = () => settle(image, 'failed');
        settle(image, 'loading');
        dom.prepend(image);
        const src = String(HTMLAttributes.src || '');
        if (/^upload:/i.test(src)) {
          const short = /^upload:\/\/([a-zA-Z0-9]{1,64}\.[a-zA-Z0-9_-]{1,16})$/.exec(src);
          if (this.storage.config?.site !== 'linuxdo' || !short) {
            settle(image, 'failed');
            return;
          }
          if (resolvedSrc) {
            image.src = resolvedSrc;
            return;
          }
          void requestHostAction(this.storage.config, 'resolve-linuxdo-upload', { shortUrl: src }).then(
            (result) => {
              if (!owns(image)) return;
              const url = (result as { url?: unknown } | undefined)?.url;
              if (typeof url !== 'string' || !url.startsWith('https://')) {
                settle(image, 'failed');
                return;
              }
              resolvedSrc = url;
              image.src = url;
            },
            () => settle(image, 'failed')
          );
        } else {
          image.src = src;
        }
      };
      feedback.onclick = load;
      load();
      return {
        dom,
        selectNode: () => dom.classList.add('ProseMirror-selectednode'),
        deselectNode: () => dom.classList.remove('ProseMirror-selectednode'),
        stopEvent: (event) => event.target === feedback,
        ignoreMutation: () => true,
        destroy: () => {
          dom.removeEventListener('dragstart', preventDrag, true);
          feedback.onclick = null;
          releaseImage();
          attempt = { kind: 'disposed' };
        }
      };
    };
  }
});

type UploadFeedback = { label: string; fraction?: number; cancel?: () => Promise<unknown> };
type UploadRange = {
  id: string;
  from: number;
  to: number;
  placeholder?: ReturnType<typeof createUploadPlaceholder>;
};

function createUploadPlaceholder(inline: boolean) {
  const element = document.createElement('span');
  element.className = `composer-image-upload ${inline ? 'composer-inline-upload' : 'composer-image-feedback'}`;
  element.contentEditable = 'false';
  const label = document.createElement('span');
  label.setAttribute('role', 'status');
  label.textContent = inline ? '准备上传…' : '上传中…';
  const progress = document.createElement('progress');
  progress.max = 1;
  progress.hidden = !inline;
  progress.setAttribute('aria-label', '上传进度');
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.textContent = '取消上传';
  cancelButton.hidden = true;
  if (inline) {
    const content = document.createElement('span');
    content.className = 'composer-upload-content';
    content.append(label, progress);
    element.append(content, cancelButton);
  } else element.append(label, progress, cancelButton);
  return {
    element,
    update({ label: text, fraction, cancel }: UploadFeedback) {
      if (label.textContent !== text) label.textContent = text;
      progress.hidden = false;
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
const imageUploadKey = new PluginKey<UploadRange | null>('imageUpload');
const ComposerImageUpload = Extension.create({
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
const sourceUploadEffect = StateEffect.define<UploadRange | null>();
const sourceKeyboardPolicyEffect = StateEffect.define<string | null>();
type SourcePollRange = { from: number; to: number };
type SourcePollProtection = { ranges: readonly SourcePollRange[]; requiresFullScan: boolean };
const SOURCE_POLL_PREFIXES = [pendingPollPrefix, 'nsapp://vote?id='] as const;
const SOURCE_POLL_PREFIX_LOOKAROUND = Math.max(...SOURCE_POLL_PREFIXES.map((prefix) => prefix.length)) - 1;

function sourcePollProtection(source: string): SourcePollProtection {
  const local = nodeSeekPendingPollTokenRanges(source);
  const ranges = [...local, ...nodeSeekRemotePollMarkerRanges(source)];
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

function createSourcePollProtectionField(getMarkdown: (document: EditorState['doc']) => string) {
  return StateField.define<SourcePollProtection>({
    create: (state) => sourcePollProtection(getMarkdown(state.doc)),
    update(current, transaction) {
      if (!transaction.docChanged) return current;
      const document = transaction.newDoc;
      if (current.requiresFullScan) return sourcePollProtection(getMarkdown(document));
      const changedLines: SourcePollRange[] = [];
      transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
        const nearby = document.sliceString(
          Math.max(0, fromB - SOURCE_POLL_PREFIX_LOOKAROUND),
          Math.min(document.length, toB + SOURCE_POLL_PREFIX_LOOKAROUND)
        );
        if (
          !current.ranges.some((range) => fromA <= range.to && toA >= range.from) &&
          !SOURCE_POLL_PREFIXES.some((prefix) => nearby.includes(prefix))
        )
          return;
        const from = document.lineAt(fromB).from;
        const to = document.lineAt(toB).to;
        const previous = changedLines.at(-1);
        if (previous && from <= previous.to + 1) previous.to = Math.max(previous.to, to);
        else changedLines.push({ from, to });
      });
      const ranges: SourcePollRange[] = [];
      for (const range of current.ranges) {
        const from = transaction.changes.mapPos(range.from, 1);
        const to = transaction.changes.mapPos(range.to, -1);
        if (from < to && !changedLines.some((line) => from <= line.to && to >= line.from)) ranges.push({ from, to });
      }
      for (const line of changedLines) {
        const next = sourcePollProtection(document.sliceString(line.from, line.to));
        if (next.requiresFullScan) return sourcePollProtection(getMarkdown(document));
        for (const range of next.ranges) ranges.push({ from: line.from + range.from, to: line.from + range.to });
      }
      return { ranges, requiresFullScan: false };
    }
  });
}

const sourceKeyboardPolicyField = StateField.define<string | null>({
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
const sourceUploadField = StateField.define<UploadRange | null>({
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

export function composerEditorExtensions(getSite: () => RuntimeConfig['site'] | undefined = () => undefined) {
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
          parseHTML: (element) => getSite() === 'linuxdo' && element.classList.contains('composer-attachment'),
          renderHTML: (attributes) => (attributes.attachment ? { class: 'composer-attachment' } : {})
        }
      };
    },
    parseMarkdown(token, helpers) {
      // Discourse renders the label while keeping its attachment suffix in the link mark.
      const tokens = token.tokens || [];
      const last = tokens.at(-1);
      const attachment = getSite() === 'linuxdo' && last?.type === 'text' && last.text?.endsWith('|attachment');
      const parsed = Link.config.parseMarkdown!(
        attachment
          ? { ...token, tokens: [...tokens.slice(0, -1), { ...last, text: last.text!.slice(0, -11) }] }
          : token,
        helpers
      );
      return attachment && parsed && 'mark' in parsed
        ? { ...parsed, attrs: { ...parsed.attrs, attachment: true } }
        : parsed;
    },
    renderMarkdown(node, helpers, context) {
      return Link.config.renderMarkdown!(
        node,
        {
          ...helpers,
          renderChildren: (children, separator) =>
            helpers.renderChildren(children, separator) + (node.attrs?.attachment ? '|attachment' : '')
        },
        context
      );
    }
  }).configure({ openOnClick: false, autolink: true });
  return [
    ComposerStarterKit.configure({
      link: false,
      paragraph: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      hardBreak: { keepMarks: true }
    }),
    Markdown.configure({ markedOptions: { gfm: true, breaks: true } }),
    paragraph,
    attachmentLink,
    TableKit.configure({ table: false }),
    StrictGfmTable.configure({ resizable: false }),
    StrictGfmTableHeaders,
    ComposerTextCaret,
    ComposerImageUpload,
    ComposerTaskList,
    TaskItem.configure({ nested: true }),
    ComposerImage.configure({ allowBase64: false, resize: false }),
    ForumExpressionNode,
    PendingNodeSeekPollNode,
    NodeSeekRemotePollNode,
    NodeSeekStardustNode,
    ForumPrivateBlockNode,
    LinuxDoDateNode,
    LinuxDoFootnoteDefinitionNode,
    LinuxDoFootnoteReferenceNode
  ];
}

function currentAtom(editor: TiptapEditor | null, type: string) {
  const selection = editor?.state.selection as { node?: { type: { name: string }; attrs: Record<string, unknown> } };
  return selection?.node?.type.name === type ? selection.node : null;
}

function insertionRange(selection: Selection) {
  return selection instanceof NodeSelection && selection.node.isAtom
    ? { from: selection.to, to: selection.to }
    : selection;
}

function insertMarkdown(editor: TiptapEditor, markdown: string) {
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

function ensureTextSelectionAfterBlock(editor: TiptapEditor) {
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

function insertBlockContent(editor: TiptapEditor, type: string, attrs: Record<string, unknown>) {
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

function htmlHasMergedTableCells(html: string) {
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
  if (htmlHasMergedTableCells(html)) {
    window.alert('合并单元格无法无损发布为 GFM，已拒绝粘贴该表格。');
    return '';
  }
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

function analyzeMarkdown(markdown: string, site: RuntimeConfig['site'] | undefined) {
  if (site === 'yaohuo') {
    const issues: ComposerValidationIssue[] =
      markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH ? [{ code: 'too-long', message: '正文超过允许长度' }] : [];
    return {
      markdown,
      site,
      issues,
      activePolls: [],
      stardust: [],
      sourcePolls: [],
      hasPollMarker: false,
      isEmpty: !markdown.trim()
    };
  }
  const hasPollMarker = markdown.includes(pendingPollPrefix);
  const hasStardust = site === 'nodeseek' && markdown.includes(stardustPrefix);
  const hasPrivateTags = /\[(?:poll|details|spoiler)/i.test(markdown);
  const hasTableCells = /<t[dh]/i.test(markdown);
  // Code masking preserves offsets. A draft without any candidate validation markup needs no syntax tree.
  const activeMarkdown =
    hasPollMarker || hasStardust || hasPrivateTags || hasTableCells
      ? maskMarkdownCode(markdown, hasPrivateTags, markdownParser)
      : markdown;
  const issues: ComposerValidationIssue[] = [];
  const lowerMarkdown = hasPrivateTags ? asciiLowerCase(activeMarkdown) : '';
  if (markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH) {
    issues.push({ code: 'too-long', message: '正文超过允许长度' });
  }
  for (const [opening, closing, code] of [
    ['[poll', '[/poll]', 'linuxdo-poll'],
    ['[details', '[/details]', 'linuxdo-details'],
    ['[spoiler', '[/spoiler]', 'linuxdo-spoiler']
  ] as const) {
    let cursor = 0;
    while ((cursor = lowerMarkdown.indexOf(opening, cursor)) >= 0) {
      const next = lowerMarkdown[cursor + opening.length];
      if (next && !/[\s=\]]/.test(next)) {
        cursor += opening.length;
        continue;
      }
      const closeAt = lowerMarkdown.indexOf(closing, cursor + opening.length);
      if (closeAt < 0) {
        issues.push({ code, message: `${opening} 缺少 ${closing}`, from: cursor, to: cursor + opening.length });
        break;
      }
      cursor = closeAt + closing.length;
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
    isEmpty: composerMarkdownIsEmpty(markdown),
    hasPollMarker,
    activePolls,
    sourcePolls:
      hasPollMarker && site === 'nodeseek' && activeMarkdown !== markdown
        ? nodeSeekPendingPollTokenRanges(markdown)
        : activePolls,
    stardust: hasStardust ? nodeSeekStardustMarkerRanges(activeMarkdown) : []
  };
}

function validateMarkdown(
  analysis: ReturnType<typeof analyzeMarkdown>,
  config: RuntimeConfig | null,
  pollsById: Map<string, PendingNodeSeekPoll>
) {
  const issues = [...analysis.issues];
  for (const token of analysis.activePolls) {
    if (!pollsById.has(token.localId)) {
      issues.push({
        code: 'missing-poll-sidecar',
        message: '本地投票数据缺失，请移除后重新插入',
        from: token.from,
        to: token.to
      });
    }
  }
  if (config?.site === 'nodeseek') {
    analysis.stardust.forEach((range) => {
      if (range.receive && !normalizeNodeSeekStardustRefId(range.receive.refId)) {
        issues.push({
          code: 'stardust-ref-invalid',
          message: 'Ref ID 必须为大于等于 100 的安全整数',
          from: range.from,
          to: range.to
        });
      }
      if (range.receive && config.nodeSeekMemberId && range.receive.receiverMemberId !== config.nodeSeekMemberId) {
        issues.push({
          code: 'stardust-receiver-mismatch',
          message: '收款卡片属于其他账号，请替换为当前账号或移除',
          from: range.from,
          to: range.to
        });
      }
    });
  }
  return issues.slice(0, MAX_COMPOSER_VALIDATION_ISSUES);
}

function readPollsFromEditor(editor: TiptapEditor | null, hasPollMarker: boolean) {
  if (!hasPollMarker) return [];
  const result = new Map<string, PendingNodeSeekPoll>();
  editor?.state.doc.descendants((node) => {
    if (node.type.name !== 'pendingNodeSeekPoll') return;
    try {
      const poll = normalizePendingNodeSeekPoll({
        localId: String(node.attrs.localId),
        title: String(node.attrs.title),
        multiple: Boolean(node.attrs.multiple),
        isPublic: Boolean(node.attrs.isPublic),
        options: JSON.parse(String(node.attrs.options || '[]')),
        fingerprint: String(node.attrs.fingerprint || ''),
        ...(node.attrs.remoteId ? { remoteId: String(node.attrs.remoteId) } : {})
      });
      pendingPolls.set(poll.localId, poll);
      result.set(poll.localId, poll);
    } catch {
      // The snapshot validation below reports the missing sidecar/node.
    }
  });
  return [...result.values()];
}

function pollsForSource(tokens: ReturnType<typeof nodeSeekPendingPollTokenRanges>) {
  return [...new Set(tokens.map((token) => token.localId))]
    .map((id) => pendingPolls.get(id))
    .filter((poll): poll is PendingNodeSeekPoll => Boolean(poll));
}

const editorIcons = {
  bold: Bold,
  italic: Italic,
  strike: Strikethrough,
  underline: Underline,
  link: LinkIcon,
  quote: Quote,
  code: CodeXml,
  list: List,
  codeBlock: SquareCode,
  divider: Minus,
  table: Table2,
  poll: ChartColumnIncreasing,
  wallet: Wallet,
  tools: Wrench,
  template: FileText,
  trash: Trash2,
  plus: Plus,
  search: Search,
  chevronDown: ChevronDown,
  type: Type,
  paragraph: Pilcrow,
  eye: Eye,
  undo: Undo2,
  redo: Redo2,
  close: X
};

type EditorIconName = keyof typeof editorIcons;

function EditorIcon({ name }: { name: EditorIconName }) {
  const Icon = editorIcons[name];
  return <Icon aria-hidden="true" className="tool-icon" />;
}

function applyTheme(theme: RuntimeTheme) {
  const root = document.documentElement;
  root.style.colorScheme = theme.dark ? 'dark' : 'light';
  root.style.setProperty('--ink', theme.ink);
  root.style.setProperty('--muted', theme.muted);
  root.style.setProperty('--surface', theme.surface);
  root.style.setProperty('--surface-2', theme.surface2);
  root.style.setProperty('--line', theme.line);
  root.style.setProperty('--primary', theme.primary);
  root.style.setProperty('--primary-soft', theme.primarySoft);
  root.style.setProperty('--danger', theme.danger);
  root.style.setProperty('--font-scale', String(theme.fontScale));
  root.style.setProperty('--ui-font-scale', String(theme.uiFontScale));
}

type TableAlignment = 'left' | 'center' | 'right';
type ToolbarState = Omit<HostToolbarState, 'imageBusy' | 'builder' | 'mode'>;
const EMPTY_TOOLBAR_STATE: ToolbarState = {
  blockquote: false,
  bold: false,
  bulletList: false,
  code: false,
  codeBlock: false,
  heading: 0,
  italic: false,
  orderedList: false,
  strike: false,
  table: false,
  taskList: false,
  underline: false,
  link: false
};

const toolbarStateByEditor = new WeakMap<
  TiptapEditor,
  { editorState: TiptapEditor['state']; toolbarState: ToolbarState }
>();

function selectToolbarState({ editor }: { editor: TiptapEditor | null }): ToolbarState {
  if (!editor) return EMPTY_TOOLBAR_STATE;
  const editorState = editor.state;
  const cached = toolbarStateByEditor.get(editor);
  if (cached?.editorState === editorState) return cached.toolbarState;
  const toolbarState: ToolbarState = {
    blockquote: editor.isActive('blockquote'),
    bold: editor.isActive('bold'),
    bulletList: editor.isActive('bulletList'),
    code: editor.isActive('code'),
    codeBlock: editor.isActive('codeBlock'),
    heading: editor.isActive('heading') ? Number(editor.getAttributes('heading').level || 2) : 0,
    italic: editor.isActive('italic'),
    orderedList: editor.isActive('orderedList'),
    strike: editor.isActive('strike'),
    table: editor.isActive('table'),
    taskList: editor.isActive('taskList'),
    underline: editor.isActive('underline'),
    link: editor.isActive('link')
  };
  toolbarStateByEditor.set(editor, { editorState, toolbarState });
  return toolbarState;
}

function ComposerToolbarState({
  children,
  editor,
  onChange
}: {
  children?: (state: ToolbarState) => React.ReactNode;
  editor: TiptapEditor;
  onChange?: (state: ToolbarState) => void;
}) {
  const state = useEditorState({ editor, selector: selectToolbarState });
  useEffect(() => {
    if (state) onChange?.(state);
  }, [onChange, state]);
  return state ? children?.(state) : null;
}

/*
 * Whole-table anchoring follows mui-tiptap's MIT TableBubbleMenu pattern at
 * https://github.com/sjdemartini/mui-tiptap/blob/d8258685e23fdb150a61168553c52ef15420fd74/src/TableBubbleMenu.tsx
 * See ./mui-tiptap.LICENSE.
 */
function TableContextMenu({ editor }: { editor: TiptapEditor }) {
  const tableState = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => {
      if (!currentEditor || !selectToolbarState({ editor: currentEditor }).table) return null;
      return {
        alignment: (currentEditor.getAttributes('tableCell').align ||
          currentEditor.getAttributes('tableHeader').align ||
          'left') as TableAlignment,
        canAddColumnAfter: currentEditor.can().addColumnAfter(),
        canAddColumnBefore: currentEditor.can().addColumnBefore(),
        canAddRowAfter: currentEditor.can().addRowAfter(),
        canAddRowBefore: currentEditor.can().addRowBefore(),
        canDeleteColumn: currentEditor.can().deleteColumn(),
        canDeleteRow: currentEditor.can().deleteRow(),
        canDeleteTable: currentEditor.can().deleteTable()
      };
    }
  });
  const focusEditor = () => {
    if (!editor.isFocused) editor.commands.focus();
  };
  const getTableReference = useCallback(() => {
    const parent = findParentNodeClosestToPos(editor.state.selection.$anchor, (node) => node.type.name === 'table');
    if (!parent) return null;
    const node = editor.view.nodeDOM(parent.pos);
    if (!(node instanceof HTMLElement)) return null;
    const table = node.matches('table') ? node : node.querySelector('table');
    if (!table) return null;
    return {
      contextElement: table,
      getBoundingClientRect: () => table.getBoundingClientRect(),
      getClientRects: () => [table.getBoundingClientRect()]
    };
  }, [editor]);

  return (
    <BubbleMenu
      appendTo={() => document.body}
      aria-label="表格操作"
      className="tiptap-card table-context-toolbar"
      editor={editor}
      getReferencedVirtualElement={getTableReference}
      options={{
        strategy: 'fixed',
        placement: 'top-start',
        offset: 6,
        flip: { fallbackPlacements: ['bottom-start'], padding: 8 },
        shift: { padding: 8 }
      }}
      pluginKey="composerTableMenu"
      resizeDelay={60}
      role="toolbar"
      shouldShow={({ editor: currentEditor }) => currentEditor.isEditable && currentEditor.isActive('table')}
      updateDelay={250}
    >
      <EditorDropdown
        label="行操作"
        onCloseAutoFocus={focusEditor}
        portal={false}
        trigger={
          <EditorButton aria-label="行操作" aria-haspopup="menu" className="table-menu-trigger" type="button">
            行
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <EditorDropdownItem
          disabled={!tableState?.canAddRowBefore}
          label="在上方插入"
          onSelect={() => editor.chain().focus().addRowBefore().run()}
        >
          在上方插入
        </EditorDropdownItem>
        <EditorDropdownItem
          disabled={!tableState?.canAddRowAfter}
          label="在下方插入"
          onSelect={() => editor.chain().focus().addRowAfter().run()}
        >
          在下方插入
        </EditorDropdownItem>
        <EditorDropdownItem
          danger
          disabled={!tableState?.canDeleteRow}
          label="删除当前行"
          onSelect={() => editor.chain().focus().deleteRow().run()}
        >
          删除当前行
        </EditorDropdownItem>
      </EditorDropdown>
      <EditorSeparator />
      <EditorDropdown
        label="列操作"
        onCloseAutoFocus={focusEditor}
        portal={false}
        trigger={
          <EditorButton aria-label="列操作" aria-haspopup="menu" className="table-menu-trigger" type="button">
            列
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <EditorDropdownItem
          disabled={!tableState?.canAddColumnBefore}
          label="在左侧插入"
          onSelect={() => editor.chain().focus().addColumnBefore().run()}
        >
          在左侧插入
        </EditorDropdownItem>
        <EditorDropdownItem
          disabled={!tableState?.canAddColumnAfter}
          label="在右侧插入"
          onSelect={() => editor.chain().focus().addColumnAfter().run()}
        >
          在右侧插入
        </EditorDropdownItem>
        <EditorDropdownItem
          danger
          disabled={!tableState?.canDeleteColumn}
          label="删除当前列"
          onSelect={() => editor.chain().focus().deleteColumn().run()}
        >
          删除当前列
        </EditorDropdownItem>
      </EditorDropdown>
      <EditorSeparator />
      <EditorDropdown
        label="列对齐"
        onCloseAutoFocus={focusEditor}
        portal={false}
        trigger={
          <EditorButton aria-label="列对齐" aria-haspopup="menu" className="table-menu-trigger" type="button">
            对齐
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <EditorDropdownRadioGroup>
          {(
            [
              ['left', '左对齐'],
              ['center', '居中'],
              ['right', '右对齐']
            ] as const
          ).map(([value, label]) => (
            <EditorDropdownRadioItem
              checked={tableState?.alignment === value}
              key={value}
              label={label}
              onSelect={() => setGfmColumnAlignment(editor, value)}
            >
              {label}
            </EditorDropdownRadioItem>
          ))}
        </EditorDropdownRadioGroup>
      </EditorDropdown>
      <EditorSeparator />
      <EditorButton
        aria-label="删除整个表格"
        className="table-delete"
        danger
        disabled={!tableState?.canDeleteTable}
        type="button"
        onClick={() => editor.chain().focus().deleteTable().run()}
      >
        <EditorIcon name="trash" />
        删除表格
      </EditorButton>
    </BubbleMenu>
  );
}

function ExpressionButton({
  label,
  src,
  visible,
  onInsert
}: {
  label: string;
  src: string;
  visible: boolean;
  onInsert: () => void;
}) {
  const [requested, setRequested] = useState(visible);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const current = useRef({ attempt: 0, failed: false });
  const retry = useCallback(() => {
    if (!current.current.failed) return;
    current.current = { attempt: current.current.attempt + 1, failed: false };
    setAttempt(current.current.attempt);
    setStatus('loading');
  }, []);
  useEffect(() => {
    if (visible) setRequested(true);
    if (visible && current.current.failed) retry();
  }, [retry, visible]);
  useEffect(() => {
    if (!visible || status !== 'failed') return;
    const delay = Math.min(1000 * 2 ** Math.min(attempt, 5), 30000);
    const timer = window.setTimeout(retry, delay);
    return () => window.clearTimeout(timer);
  }, [attempt, retry, status, visible]);
  const settle = (next: 'loaded' | 'failed') => {
    if (current.current.attempt !== attempt) return;
    current.current.failed = next === 'failed';
    setStatus(next);
  };
  return (
    <EditorButton
      aria-label={status === 'failed' ? `${label}，加载失败，点击重试` : label}
      aria-busy={status === 'loading'}
      data-image-status={status}
      type="button"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        if (status === 'failed') retry();
        else if (attempt === 0 || status === 'loaded') onInsert();
      }}
    >
      <img
        key={attempt}
        alt=""
        decoding="async"
        loading="lazy"
        src={requested ? src : undefined}
        onLoad={() => settle('loaded')}
        onError={() => settle('failed')}
      />
      {status === 'failed' ? <span className="expression-retry">重试</span> : null}
    </EditorButton>
  );
}

function BuilderPanel({
  actions,
  children,
  expanded = false,
  expression = false,
  floatingExpressions = false,
  navigation,
  onClose,
  title
}: {
  actions?: React.ReactNode;
  children: React.ReactNode;
  expanded?: boolean;
  expression?: boolean;
  floatingExpressions?: boolean;
  navigation?: React.ReactNode;
  onClose: () => void;
  title: string;
}) {
  return (
    <div
      className="builder-backdrop"
      data-expanded={expanded || undefined}
      data-expression={Boolean(navigation) || expression || undefined}
      data-floating-expressions={floatingExpressions || undefined}
      role="presentation"
    >
      <EditorCard aria-label={title} aria-modal={expanded || undefined} className="builder-panel" role="dialog">
        <EditorCardHeader className="builder-header">
          {navigation ? <div className="expression-navigation">{navigation}</div> : <strong>{title}</strong>}
          <EditorButton aria-label="关闭" iconOnly type="button" onClick={onClose}>
            <EditorIcon name="close" />
          </EditorButton>
        </EditorCardHeader>
        <EditorCardBody className="builder-body">{children}</EditorCardBody>
        {actions ? <div className="builder-actions">{actions}</div> : null}
      </EditorCard>
    </div>
  );
}

function PollOptionFields({
  options,
  maxOptions,
  onChange
}: {
  options: string[];
  maxOptions?: number;
  onChange: (options: string[]) => void;
}) {
  return (
    <fieldset className="poll-options">
      <legend>选项</legend>
      <div className="poll-option-list">
        {options.map((option, index) => (
          <div className="poll-option-row" key={index}>
            <span aria-hidden="true" className="poll-option-number">
              {index + 1}
            </span>
            <EditorInput
              aria-label={`投票选项 ${index + 1}`}
              autoComplete="off"
              placeholder={`选项 ${index + 1}`}
              value={option}
              onChange={(event) =>
                onChange(options.map((value, optionIndex) => (optionIndex === index ? event.target.value : value)))
              }
            />
            <EditorButton
              aria-label={`删除投票选项 ${index + 1}`}
              disabled={options.length <= 1}
              iconOnly
              type="button"
              onClick={() => onChange(options.filter((_, optionIndex) => optionIndex !== index))}
            >
              <EditorIcon name="trash" />
            </EditorButton>
          </div>
        ))}
      </div>
      <EditorButton
        aria-label="添加投票选项"
        disabled={maxOptions !== undefined && options.length >= maxOptions}
        className="poll-option-add"
        type="button"
        onClick={() => onChange([...options, ''])}
      >
        <EditorIcon name="plus" />
        添加选项
      </EditorButton>
    </fieldset>
  );
}

function LinuxDoGroupChooser({
  capabilities,
  error,
  loading,
  onChange,
  onRetry,
  selected
}: {
  capabilities: LinuxDoPollCapabilities | null;
  error: string;
  loading: boolean;
  onChange: (groups: string[]) => void;
  onRetry: () => void;
  selected: string[];
}) {
  const [query, setQuery] = useState('');
  const available = capabilities?.groups || [];
  const availableByName = new Map(available.map((group) => [group.name, group]));
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = available.filter((group) =>
    `${group.displayName}\n${group.name}`.toLowerCase().includes(normalizedQuery)
  );
  const displayNameFor = (name: string) => availableByName.get(name)?.displayName || name;
  const triggerLabel = selected.length
    ? selected.length === 1
      ? displayNameFor(selected[0]!)
      : `已选 ${selected.length} 个用户组`
    : '选择用户组';
  return (
    <div className="tiptap-field group-chooser-field">
      <span>允许用户组</span>
      <EditorDropdown
        label="允许用户组"
        trigger={
          <EditorButton
            aria-label="允许用户组"
            aria-haspopup="menu"
            className="group-chooser-trigger"
            disabled={loading || !capabilities}
            type="button"
          >
            <span>{loading ? '正在加载用户组…' : triggerLabel}</span>
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <div className="group-chooser-menu">
          <div className="expression-search">
            <EditorIcon name="search" />
            <EditorInput
              aria-label="搜索允许用户组"
              autoComplete="off"
              placeholder="搜索用户组"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="group-option-list">
            {filtered.map((group) => {
              const checked = selected.includes(group.name);
              return (
                <EditorDropdownCheckboxItem
                  checked={checked}
                  key={group.id}
                  label={`${checked ? '取消选择' : '选择'}用户组 ${group.displayName}`}
                  onSelect={() =>
                    onChange(checked ? selected.filter((name) => name !== group.name) : [...selected, group.name])
                  }
                >
                  {group.displayName}
                </EditorDropdownCheckboxItem>
              );
            })}
            {!filtered.length ? <p className="hint">没有匹配的用户组</p> : null}
          </div>
        </div>
      </EditorDropdown>
      {selected.length ? (
        <div aria-label="已选用户组" className="group-chip-list">
          {selected.map((name) => (
            <EditorButton
              aria-label={`移除用户组 ${displayNameFor(name)}`}
              className={`group-chip${availableByName.has(name) ? '' : ' unavailable'}`}
              key={name}
              type="button"
              onClick={() => onChange(selected.filter((group) => group !== name))}
            >
              <span>{displayNameFor(name)}</span>
              {!availableByName.has(name) ? <small>不可用，已保留</small> : null}
              <EditorIcon name="close" />
            </EditorButton>
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="inline-retry" role="alert">
          <span>{error}</span>
          <EditorButton type="button" onClick={onRetry}>
            重试
          </EditorButton>
        </div>
      ) : null}
    </div>
  );
}

function linuxDoPollCloseParts(close: string) {
  const date = new Date(close);
  if (!close || Number.isNaN(date.getTime())) return { date: '', time: '' };
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}

function linuxDoPollCloseIso(date: string, time: string) {
  if (!date) return '';
  const value = new Date(`${date}T${time || '12:00'}:00`);
  return Number.isNaN(value.getTime()) ? '' : value.toISOString();
}

function initialRuntimeSite(): RuntimeConfig['site'] | undefined {
  const site = document.getElementById('root')?.dataset.site;
  return site === 'yaohuo' || site === 'linuxdo' || site === 'nodeseek' ? site : undefined;
}

export function ComposerEditorRuntime() {
  const [runtimeDocument] = useState(() => createEditorRuntimeDocument(initialRuntimeSite()));
  const [documentState, setDocumentState] = useState(runtimeDocument.state);
  const publishDocument = useCallback(() => setDocumentState(runtimeDocument.state), [runtimeDocument]);
  if (documentState.kind === 'destroyed') return null;
  return (
    <ActiveComposerEditorRuntime
      documentState={documentState}
      publishDocument={publishDocument}
      runtimeDocument={runtimeDocument}
    />
  );
}

function ActiveComposerEditorRuntime({
  documentState,
  publishDocument,
  runtimeDocument
}: {
  documentState: Exclude<EditorRuntimeDocumentState, { kind: 'destroyed' }>;
  publishDocument: () => void;
  runtimeDocument: EditorRuntimeDocument;
}) {
  useEffect(() => {
    const onInput = (event: Event) => {
      if (event.isTrusted) postMessage('USER_INTERACTION', {});
    };
    document.addEventListener('input', onInput, { capture: true, passive: true });
    return () => document.removeEventListener('input', onInput, true);
  }, []);
  const config = documentState.kind === 'ready' ? documentState.config : null;
  const yaohuoSchema = editorRuntimeDocumentSite(documentState) === 'yaohuo';
  const submissionLockedRef = useRef(false);
  const markdownAnalysisRef = useRef<ReturnType<typeof analyzeMarkdown> | null>(null);
  const sourceMarkdownRef = useRef<{
    document: EditorState['doc'];
    breaks?: readonly YaohuoLineBreak[];
    markdown: string;
  } | null>(null);
  const richMarkdownRef = useRef<{
    editor: TiptapEditor;
    document: TiptapEditor['state']['doc'];
    markdown: string;
  } | null>(null);
  const [mode, setMode] = useState<ComposerMode>('rich');
  const topicEditor = config?.intentKind === 'create-topic' || config?.intentKind === 'edit-topic';
  const modeRef = useRef<ComposerMode>('rich');
  const commitMode = useCallback((next: ComposerMode, beforeFocus = false) => {
    modeRef.current = next;
    // Focus requires the target pane to be committed, not merely scheduled for a browser frame.
    if (beforeFocus) flushSync(() => setMode(next));
    else setMode(next);
  }, []);
  const revisionRef = useRef(0);
  const runtimeError = useCallback(
    (code: string, message: string) => {
      postMessage('ERROR', {
        code,
        message: message.slice(0, 300),
        revision: revisionRef.current,
        documentEpoch: runtimeDocument.config?.documentEpoch ?? 0
      });
    },
    [runtimeDocument]
  );
  const suppressChangesRef = useRef(false);
  const sourceProgrammaticRef = useRef(false);
  const sourceHostRef = useRef<HTMLDivElement | null>(null);
  const sourceViewRef = useRef<EditorView | null>(null);
  const sourceStateHandoffRef = useRef<EditorState | null>(null);
  const imageBusyRef = useRef(false);
  const imageKeyboardPolicyRef = useRef<{ id: string; element: HTMLElement; policy: string | null } | null>(null);
  const uploadSequenceRef = useRef(0);
  const autosaveTimerRef = useRef<number | null>(null);
  const stateTimerRef = useRef<number | null>(null);
  const scheduleSignalsRef = useRef<() => void>(() => undefined);
  const toolbarActionRef = useRef<(action: ComposerToolbarAction) => void>(() => undefined);
  const [runtimePanels] = useState(createEditorRuntimePanels);
  const [panelSnapshot, setPanelSnapshot] = useState(runtimePanels.snapshot);
  const { builder, pending: panelPending } = panelSnapshot;
  const publishPanel = useCallback(() => setPanelSnapshot(runtimePanels.snapshot), [runtimePanels]);
  const closeBuilder = useCallback(() => {
    runtimePanels.close();
    publishPanel();
  }, [runtimePanels, publishPanel]);
  const yaohuoReply = config?.site === 'yaohuo' && config.intentKind === 'reply';
  const expandedPanel =
    builder === 'link' ||
    builder === 'nodeseek-poll' ||
    builder === 'linuxdo-poll' ||
    builder === 'stardust' ||
    (!yaohuoReply &&
      (builder === 'yaohuo-image' ||
        builder === 'yaohuo-video' ||
        builder === 'yaohuo-mention' ||
        builder === 'yaohuo-tools'));
  const expressionPanel =
    builder === 'emoji' || builder === 'stickers' || builder === 'yaohuo-emoji' || builder === 'yaohuo-face';
  const [expressionsOpened, setExpressionsOpened] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const updateVisibility = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', updateVisibility);
    return () => document.removeEventListener('visibilitychange', updateVisibility);
  }, []);
  useEffect(() => {
    postMessage('PANEL_CHANGED', {
      documentEpoch: config?.documentEpoch ?? 0,
      open: builder !== null || panelPending,
      ...(expandedPanel ? { layout: 'form' } : expressionPanel ? { layout: 'expression' } : {})
    });
  }, [builder, config?.documentEpoch, expandedPanel, expressionPanel, panelPending]);
  useEffect(() => {
    if (!builder || expandedPanel || (!topicEditor && !yaohuoReply && !expressionPanel)) return;
    const closePanel = (event: FocusEvent) => {
      if ((event.target as HTMLElement)?.closest('.ProseMirror, .cm-content')) closeBuilder();
    };
    document.addEventListener('focusin', closePanel);
    return () => document.removeEventListener('focusin', closePanel);
  }, [builder, closeBuilder, expandedPanel, expressionPanel, topicEditor, yaohuoReply]);
  const [builderError, setBuilderError] = useState('');
  const [imageBusy, setImageBusy] = useState(false);
  const publishToolbarState = useCallback(
    (state: ToolbarState) => {
      if (!runtimeDocument.initialized || !config) return;
      postMessage('TOOLBAR_STATE', {
        documentEpoch: config.documentEpoch ?? 0,
        state: { ...(mode === 'rich' ? state : EMPTY_TOOLBAR_STATE), imageBusy, builder, mode }
      });
    },
    [builder, config, imageBusy, mode, runtimeDocument]
  );
  const [pollTitle, setPollTitle] = useState('');
  const [pollOptions, setPollOptions] = useState(['选项一', '选项二']);
  const [pollMultiple, setPollMultiple] = useState(false);
  const [pollPublic, setPollPublic] = useState(false);
  const [linuxPoll, setLinuxPoll] = useState<Omit<LinuxDoPollDraft, 'publicPoll'> & { publicPoll?: boolean }>(
    emptyLinuxDoPoll
  );
  const [linuxPollAdvanced, setLinuxPollAdvanced] = useState(false);
  const [editingLinuxPoll, setEditingLinuxPoll] = useState(false);
  const [pollCapabilities] = useState(createEditorPollCapabilities);
  const [pollCapabilitiesSnapshot, setPollCapabilitiesSnapshot] = useState(pollCapabilities.snapshot);
  const {
    value: linuxPollCapabilities,
    busy: linuxPollCapabilitiesBusy,
    error: linuxPollCapabilitiesError
  } = pollCapabilitiesSnapshot;
  const publishPollCapabilities = useCallback(
    () => setPollCapabilitiesSnapshot(pollCapabilities.snapshot),
    [pollCapabilities]
  );
  const [stardustAmount, setStardustAmount] = useState('1');
  const [stardustRefId, setStardustRefId] = useState('');
  const [stardustDescription, setStardustDescription] = useState('Pay with Stardust');
  const [stardustOneTime, setStardustOneTime] = useState(false);
  const [templateCatalog] = useState(createEditorTemplateCatalog);
  const [templateSnapshot, setTemplateSnapshot] = useState(templateCatalog.snapshot);
  const { templates, busy: templateBusy } = templateSnapshot;
  const publishTemplates = useCallback(() => setTemplateSnapshot(templateCatalog.snapshot), [templateCatalog]);
  const [stickerCategory, setStickerCategory] = useState(NODESEEK_STICKER_CATEGORIES[0]!.label);
  const [emojiQuery, setEmojiQuery] = useState('');
  const [emojiLimit, setEmojiLimit] = useState(120);
  const filteredEmoji = useMemo(() => {
    const query = emojiQuery.trim().toLowerCase();
    const catalog: { name: string; url: string }[] = config?.discourseEmoji || [];
    return catalog.filter((item) => !query || item.name.toLowerCase().includes(query));
  }, [config?.discourseEmoji, emojiQuery]);
  const visibleEmoji = filteredEmoji.slice(0, emojiLimit);
  const loadMoreEmoji = () => setEmojiLimit((limit) => Math.min(limit + 120, filteredEmoji.length));

  const emojiPreviews = useMemo(() => {
    const urls = new Set<string>();
    const categories = new Map<string, YaohuoEmoji[]>();
    const read = async (category: string) => {
      const known = categories.get(category);
      if (known) return known;
      const result = await requestHostAction(runtimeDocument.config, 'load-yaohuo-emoji', category);
      const items: YaohuoEmoji[] = Array.isArray(result)
        ? result.flatMap((entry) => normalizeYaohuoEmoji(entry) ?? [])
        : [];
      for (const emoji of items) for (const url of emoji.urls) urls.add(url);
      if (category !== 'recent') categories.set(category, items);
      return items;
    };
    let recent: Promise<unknown> | undefined;
    return {
      read,
      matches(src: string) {
        if (urls.has(src)) return true;
        // Restore previously used CDN images without fetching public catalogs.
        recent ??= read('recent').catch(() => {
          recent = undefined;
        });
        return recent.then(() => urls.has(src));
      }
    };
  }, [runtimeDocument]);
  const extensions = useMemo(
    () => [
      ...(yaohuoSchema
        ? [...yaohuoRichExtensions(emojiPreviews.matches), ComposerImageUpload]
        : composerEditorExtensions(() => runtimeDocument.config?.site)),
      Extension.create({
        name: 'submissionLock',
        addProseMirrorPlugins: () => [
          new Plugin({
            filterTransaction: (transaction) =>
              !transaction.docChanged ||
              suppressChangesRef.current ||
              (runtimeDocument.initialized && !submissionLockedRef.current)
          })
        ]
      })
    ],
    [emojiPreviews, runtimeDocument, yaohuoSchema]
  );
  const editor = useEditor(
    {
      extensions,
      ...(yaohuoSchema
        ? { content: { type: 'doc', content: [{ type: 'paragraph' }] } }
        : { content: '', contentType: 'markdown' as const }),
      enableInputRules: !yaohuoSchema,
      enablePasteRules: !yaohuoSchema,
      injectNonce: 'wz-composer-runtime',
      editorProps: {
        transformPastedHTML: yaohuoSchema ? () => '' : sanitizePastedHtml,
        handlePaste: (_view, event) => {
          if (yaohuoSchema) return false;
          const html = event.clipboardData?.getData('text/html') || '';
          if (!html || !htmlHasMergedTableCells(html)) return false;
          event.preventDefault();
          window.alert('合并单元格无法无损发布为 GFM，已拒绝粘贴该表格。');
          return true;
        },
        handleClickOn: (_view, _pos, _node, _nodePos, event) => {
          if ((event.target as HTMLElement | null)?.closest('a')) {
            event.preventDefault();
            return true;
          }
          return false;
        },
        attributes: ({ doc }) => ({
          class: yaohuoSchema ? 'ProseMirror composer-document yaohuo-ubb' : 'ProseMirror composer-document',
          'data-empty':
            doc.childCount === 1 && doc.firstChild?.isTextblock && doc.firstChild.content.size === 0 ? 'true' : 'false',
          'aria-label':
            runtimeDocument.config?.intentKind === 'create-topic' || runtimeDocument.config?.intentKind === 'edit-topic'
              ? '主题正文富文本编辑器'
              : '回复正文富文本编辑器',
          'data-placeholder':
            runtimeDocument.config?.intentKind === 'create-topic' || runtimeDocument.config?.intentKind === 'edit-topic'
              ? '输入正文内容…'
              : '输入回复内容…',
          spellcheck: 'true'
        })
      },
      onUpdate: () => {
        if (suppressChangesRef.current) return;
        revisionRef.current += 1;
        scheduleSignalsRef.current();
      }
    },
    [yaohuoSchema]
  );
  const richHistory = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => {
      if (builder !== 'more' || mode !== 'rich') return null;
      const commands = currentEditor?.can();
      return { canUndo: commands?.undo() ?? false, canRedo: commands?.redo() ?? false };
    }
  });
  const editorRef = useCommittedRef(editor);
  const getRichMarkdown = useCallback(() => {
    const current = editorRef.current;
    if (!current) return '';
    const document = current.state.doc;
    // Programmatic replacements may change the document without advancing the host revision.
    if (richMarkdownRef.current?.editor !== current || richMarkdownRef.current.document !== document) {
      const markdown = current.schema.nodes.yaohuoVideo ? serializeYaohuoRich(document.content) : current.getMarkdown();
      richMarkdownRef.current = { editor: current, document, markdown };
    }
    return richMarkdownRef.current.markdown;
  }, [editorRef]);

  const getSourceMarkdown = useCallback((document = sourceViewRef.current?.state.doc) => {
    if (!document) return '';
    const state = sourceViewRef.current?.state;
    const breaks = state?.doc === document ? state.field(yaohuoLineBreaksField, false) : undefined;
    if (sourceMarkdownRef.current?.document !== document || sourceMarkdownRef.current.breaks !== breaks) {
      sourceMarkdownRef.current = {
        document,
        breaks,
        markdown: breaks ? serializeYaohuoSource(document, breaks) : document.toString()
      };
    }
    return sourceMarkdownRef.current.markdown;
  }, []);
  const getMarkdownAnalysis = useCallback(
    (markdown: string) => {
      const site = runtimeDocument.config?.site;
      if (markdownAnalysisRef.current?.markdown !== markdown || markdownAnalysisRef.current.site !== site) {
        markdownAnalysisRef.current = analyzeMarkdown(markdown, site);
      }
      return markdownAnalysisRef.current;
    },
    [runtimeDocument]
  );

  const makeSnapshot = useCallback(
    (forcedMode?: ComposerMode): ComposerSnapshot => {
      const snapshotMode = forcedMode || modeRef.current;
      const markdown = snapshotMode === 'source' ? getSourceMarkdown() : getRichMarkdown();
      const analysis = getMarkdownAnalysis(markdown);
      let polls: PendingNodeSeekPoll[] = [];
      if (runtimeDocument.config?.site === 'nodeseek') {
        polls =
          snapshotMode === 'source'
            ? pollsForSource(analysis.sourcePolls)
            : readPollsFromEditor(editorRef.current, analysis.hasPollMarker);
      }
      return {
        revision: revisionRef.current,
        markdown,
        mode: snapshotMode,
        isEmpty: analysis.isEmpty,
        validationIssues: validateMarkdown(analysis, runtimeDocument.config, pendingPolls),
        pendingNodeSeekPolls: polls
      };
    },
    [editorRef, getMarkdownAnalysis, getRichMarkdown, getSourceMarkdown, runtimeDocument]
  );

  const postSnapshot = useCallback(
    (requestId?: string, forcedMode?: ComposerMode) => {
      if (!runtimeDocument.initialized) return;
      const snapshot = makeSnapshot(forcedMode);
      const context = {
        documentEpoch: runtimeDocument.config?.documentEpoch ?? 0,
        ...(requestId ? { requestId } : {})
      };
      if (
        snapshot.markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH ||
        snapshot.pendingNodeSeekPolls.length > MAX_COMPOSER_POLL_COUNT
      ) {
        postMessage('ERROR', {
          ...context,
          revision: snapshot.revision,
          code: snapshot.markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH ? 'too-long' : 'too-many-polls',
          message: snapshot.markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH ? '正文超过允许长度' : '本地投票超过允许数量'
        });
        return;
      }
      postMessage('SNAPSHOT', {
        ...context,
        snapshot
      });
    },
    [makeSnapshot, runtimeDocument]
  );

  const postCloseSnapshot = useCallback(
    (requestId: string, documentEpoch: number) => {
      const generation = runtimeDocument.generation;
      const mode = modeRef.current;
      const reject = () =>
        postMessage('ERROR', {
          requestId,
          documentEpoch,
          revision: revisionRef.current,
          code: 'close-snapshot-unavailable',
          message: '暂时无法确认最新正文，请稍后重试关闭'
        });
      if (!runtimeDocument.initialized || (runtimeDocument.config?.documentEpoch ?? 0) !== documentEpoch)
        return reject();
      const editor = editorRef.current;
      const view = mode === 'source' ? sourceViewRef.current : editor && !editor.isDestroyed ? editor.view : null;
      if (!view) return reject();
      // Android may commit the composition after the close action. Leave time for native to offer its fallback.
      const deadline = performance.now() + 600;
      const capture = () => {
        if (!runtimeDocument.initialized || runtimeDocument.generation !== generation || modeRef.current !== mode)
          return reject();
        try {
          if (flushInputForClose(view)) return postSnapshot(requestId, mode);
          if (performance.now() < deadline) {
            window.setTimeout(capture, 20);
            return;
          }
        } catch {
          // A replaced or unavailable input observer cannot confirm this document.
        }
        reject();
      };
      capture();
    },
    [editorRef, postSnapshot, runtimeDocument]
  );

  const postState = useCallback(() => {
    if (!runtimeDocument.initialized) return;
    const currentEditor = editorRef.current;
    const currentMode = modeRef.current;
    const commands = currentMode === 'rich' ? currentEditor?.can() : null;
    const isEmpty = () => {
      if (currentMode === 'rich') {
        if (!currentEditor || currentEditor.isEmpty) return true;
        return currentEditor.state.doc.content.content.every(
          (node) =>
            node.type.name === 'pendingNodeSeekPoll' ||
            (node.type.name === 'paragraph' &&
              node.content.content.every((child) => child.isText && !child.text?.trim()))
        );
      }
      const document = sourceViewRef.current?.state.doc;
      if (!document) return true;
      for (const part of document.iter()) {
        const text = part.trimStart();
        if (text) return text.startsWith(pendingPollPrefix) && composerMarkdownIsEmpty(getSourceMarkdown(document));
      }
      return true;
    };
    postMessage('STATE_CHANGED', {
      documentEpoch: runtimeDocument.config?.documentEpoch ?? 0,
      revision: revisionRef.current,
      mode: currentMode,
      isEmpty: isEmpty(),
      canUndo: currentMode === 'source' || Boolean(commands?.undo()),
      canRedo: currentMode === 'source' || Boolean(commands?.redo())
    });
  }, [editorRef, getSourceMarkdown, runtimeDocument]);

  const scheduleSignals = useCallback(() => {
    if (!runtimeDocument.initialized) return;
    const generation = runtimeDocument.generation;
    if (autosaveTimerRef.current === null && runtimeDocument.config?.intentKind === 'edit-topic') postState();
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    stateTimerRef.current = window.setTimeout(() => {
      if (runtimeDocument.generation === generation) postState();
    }, 100);
    if (autosaveTimerRef.current !== null) window.clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      if (runtimeDocument.generation === generation) postSnapshot();
    }, 600);
  }, [postSnapshot, postState, runtimeDocument]);
  useCommitRefValue(scheduleSignalsRef, scheduleSignals);

  const ensureSourceView = useCallback(
    (initialMarkdown = '', newDocument = false) => {
      const existing = sourceViewRef.current;
      if (existing && !newDocument) return existing;
      const host = sourceHostRef.current;
      if (!host) return null;
      const sourcePollProtectionField = createSourcePollProtectionField(getSourceMarkdown);
      const yaohuo = runtimeDocument.config?.site === 'yaohuo';
      const state =
        sourceStateHandoffRef.current ??
        EditorState.create({
          doc: initialMarkdown,
          extensions: [
            ...(yaohuo ? yaohuoSourceExtensions(initialMarkdown) : [markdownLanguage(), sourcePollProtectionField]),
            ...(yaohuo && runtimeDocument.config?.intentKind === 'reply' ? [placeholder('输入回复内容…')] : []),
            history(),
            sourceUploadField,
            sourceKeyboardPolicyField,
            keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
            EditorView.lineWrapping,
            EditorView.cspNonce.of('wz-composer-runtime'),
            EditorView.contentAttributes.of(() => ({
              'aria-label':
                runtimeDocument.config?.intentKind === 'create-topic' ||
                runtimeDocument.config?.intentKind === 'edit-topic'
                  ? '主题正文源码编辑器'
                  : '回复正文源码编辑器'
            })),
            EditorState.changeFilter.of((transaction) => {
              if (sourceProgrammaticRef.current || !transaction.docChanged) return true;
              if (!runtimeDocument.initialized || runtimeDocument.config?.readOnly || submissionLockedRef.current)
                return false;
              if (yaohuo) return true;
              const { ranges } = transaction.startState.field(sourcePollProtectionField);
              let allowed = true;
              transaction.changes.iterChangedRanges((fromA, toA) => {
                ranges.forEach((range) => {
                  const intersects = fromA < range.to && toA > range.from;
                  const removesWholeToken = fromA <= range.from && toA >= range.to;
                  if (intersects && !removesWholeToken) allowed = false;
                });
              });
              return allowed;
            }),
            EditorView.updateListener.of((update) => {
              if (!update.docChanged || sourceProgrammaticRef.current) return;
              revisionRef.current += 1;
              scheduleSignalsRef.current();
            })
          ]
        });
      if (existing) {
        existing.setState(state);
        return existing;
      }
      const view = new EditorView({ parent: host, state });
      sourceStateHandoffRef.current = null;
      sourceViewRef.current = view;
      return view;
    },
    [getSourceMarkdown, runtimeDocument]
  );

  const setSource = useCallback(
    (value: string) => {
      if (!sourceViewRef.current && !sourceStateHandoffRef.current) {
        ensureSourceView(value);
        return;
      }
      const view = ensureSourceView();
      if (!view || getSourceMarkdown() === value) return;
      sourceProgrammaticRef.current = true;
      try {
        replaceCodeMirrorDocument(view, value);
      } finally {
        sourceProgrammaticRef.current = false;
      }
    },
    [ensureSourceView, getSourceMarkdown]
  );

  const restoreImageKeyboardPolicy = useCallback((id?: string) => {
    const owner = imageKeyboardPolicyRef.current;
    if (!owner || (id !== undefined && owner.id !== id)) return;
    imageKeyboardPolicyRef.current = null;
    const source = sourceViewRef.current;
    if (source?.contentDOM === owner.element) source.dispatch({ effects: sourceKeyboardPolicyEffect.of(owner.policy) });
    else if (owner.policy === null) owner.element.removeAttribute('virtualkeyboardpolicy');
    else owner.element.setAttribute('virtualkeyboardpolicy', owner.policy);
  }, []);

  const beginImageUpload = useCallback(
    (id: string, visible = true) => {
      if (runtimeDocument.config?.readOnly || submissionLockedRef.current) return false;
      const editor = editorRef.current;
      const source = sourceViewRef.current;
      const pending =
        modeRef.current === 'rich' && editor
          ? imageUploadKey.getState(editor.state)
          : source?.state.field(sourceUploadField);
      if (imageBusyRef.current && (!visible || pending?.id !== id || pending.placeholder)) return false;
      const input = modeRef.current === 'rich' ? editor?.view.dom : source?.contentDOM;
      if (!input) return false;
      if (!visible) {
        // Chromium's gesture tail may show IME for an input that stayed focused
        // after Back. Hold its current keyboard state until native handoff ends.
        imageKeyboardPolicyRef.current = { id, element: input, policy: input.getAttribute('virtualkeyboardpolicy') };
        if (modeRef.current === 'rich') input.setAttribute('virtualkeyboardpolicy', 'manual');
      }
      try {
        if (visible) {
          input.blur();
          restoreImageKeyboardPolicy(id);
        }
        const placeholder = visible
          ? createUploadPlaceholder(isTopicReplyIntent(runtimeDocument.config?.intentKind))
          : undefined;
        // The hidden anchor maps through IME edits without content/selection writes.
        // Only the host's acknowledged activation may blur and render its widget.
        if (modeRef.current === 'rich' && editor) {
          const range = pending?.id === id ? pending : insertionRange(editor.state.selection);
          editor.view.dispatch(
            editor.state.tr.setMeta(imageUploadKey, { id, from: range.from, to: range.to, placeholder })
          );
        } else if (source) {
          const { from, to } = pending?.id === id ? pending : source.state.selection.main;
          source.dispatch({
            effects: [
              sourceUploadEffect.of({ id, from, to, placeholder }),
              ...(!visible ? [sourceKeyboardPolicyEffect.of('manual')] : [])
            ]
          });
        }
      } catch (error) {
        restoreImageKeyboardPolicy(id);
        throw error;
      }
      imageBusyRef.current = true;
      setImageBusy(true);
      return true;
    },
    [editorRef, restoreImageKeyboardPolicy, runtimeDocument]
  );

  const finishImageUpload = useCallback(
    (id: string, markdown?: string) => {
      if (markdown && (runtimeDocument.config?.readOnly || submissionLockedRef.current)) return false;
      const editor = editorRef.current;
      const source = sourceViewRef.current;
      const pending =
        modeRef.current === 'rich' && editor
          ? imageUploadKey.getState(editor.state)
          : source?.state.field(sourceUploadField);
      if (pending?.id !== id) return false;
      restoreImageKeyboardPolicy(id);
      // Release the UI even if parsing or inserting a confirmed upload throws.
      imageBusyRef.current = false;
      setImageBusy(false);
      if (modeRef.current === 'rich' && editor) {
        if (markdown) {
          try {
            if (editor.schema.nodes.yaohuoVideo) {
              insertYaohuoRich(editor, markdown, pending);
              editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, null));
            } else
              editor
                .chain()
                .insertContentAt({ from: pending.from, to: pending.to }, markdown, { contentType: 'markdown' })
                .command(({ tr }) => {
                  tr.setMeta(imageUploadKey, null);
                  return true;
                })
                .run();
          } catch (error) {
            editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, null));
            throw error;
          }
          if (!editor.schema.nodes.yaohuoVideo) ensureTextSelectionAfterBlock(editor);
        } else editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, null));
      } else if (source) {
        const previous = source.state.doc;
        const ubb =
          markdown && source.state.field(yaohuoLineBreaksField, false)
            ? yaohuoSourceChange(source.state, pending.from, pending.to, markdown)
            : undefined;
        source.dispatch({
          effects: ubb ? [sourceUploadEffect.of(null), ubb.effects] : sourceUploadEffect.of(null),
          ...(markdown
            ? {
                changes: ubb?.changes ?? { from: pending.from, to: pending.to, insert: markdown },
                selection: { anchor: pending.from + source.state.toText(markdown).length }
              }
            : {})
        });
        if (markdown && source.state.doc === previous) {
          source.dispatch({ effects: sourceUploadEffect.of(null) });
          return false;
        }
      } else return false;
      return true;
    },
    [editorRef, restoreImageKeyboardPolicy, runtimeDocument]
  );

  const changeMode = useCallback(
    (nextMode: ComposerMode) => {
      runtimePanels.cancelPending();
      publishPanel();
      if (runtimeDocument.config?.readOnly || submissionLockedRef.current) return;
      flushSync(closeBuilder);
      if (nextMode === modeRef.current) {
        postSnapshot(undefined, nextMode);
        return;
      }
      if (imageBusyRef.current) {
        runtimeError('image-upload-pending', '图片上传完成后再切换编辑模式');
        postSnapshot(undefined, modeRef.current);
        return;
      }
      if (nextMode === 'source') {
        const markdown = getRichMarkdown();
        readPollsFromEditor(editorRef.current, markdown.includes(pendingPollPrefix));
        setSource(markdown);
        commitMode('source', true);
        sourceViewRef.current?.focus();
        postSnapshot(undefined, 'source');
        postState();
        return;
      }
      const markdown = getSourceMarkdown();
      const issues = validateMarkdown(getMarkdownAnalysis(markdown), runtimeDocument.config, pendingPolls);
      if (issues.length) {
        const issue = issues[0]!;
        const view = sourceViewRef.current;
        if (view && issue.from !== undefined) {
          const anchor = Math.max(0, Math.min(issue.from, view.state.doc.length));
          const head = Math.max(anchor, Math.min(issue.to ?? anchor, view.state.doc.length));
          view.dispatch({ selection: { anchor, head }, scrollIntoView: true });
          view.focus();
        }
        runtimeError('markdown-invalid', issue.message);
        postSnapshot(undefined, 'source');
        return;
      }
      try {
        suppressChangesRef.current = true;
        setExpressionConfig(editorRef.current, runtimeDocument.config);
        if (getRichMarkdown() !== markdown) replaceRichMarkdownDocument(editorRef.current, markdown);
        suppressChangesRef.current = false;
        commitMode('rich', true);
        editorRef.current?.commands.focus();
        postSnapshot(undefined, 'rich');
        postState();
      } catch {
        suppressChangesRef.current = false;
        runtimeError('markdown-parse-failed', 'Markdown 无法解析，已保留源码');
      }
    },
    [
      closeBuilder,
      editorRef,
      getMarkdownAnalysis,
      getRichMarkdown,
      getSourceMarkdown,
      postSnapshot,
      postState,
      setSource,
      runtimeDocument,
      runtimeError,
      runtimePanels,
      publishPanel,
      commitMode
    ]
  );

  const cancelHostActions = useCallback(() => {
    if (autosaveTimerRef.current !== null) window.clearTimeout(autosaveTimerRef.current);
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    autosaveTimerRef.current = null;
    stateTimerRef.current = null;
    runtimeDocument.retireRequests();
    runtimePanels.cancelPending();
    publishPanel();
    restoreImageKeyboardPolicy();
    const editor = editorRef.current;
    if (editor && !editor.isDestroyed && imageUploadKey.getState(editor.state)) {
      editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, null));
    }
    const source = sourceViewRef.current;
    if (source?.state.field(sourceUploadField)) source.dispatch({ effects: sourceUploadEffect.of(null) });
    imageBusyRef.current = false;
    setImageBusy(false);
    pollCapabilities.retire();
    templateCatalog.retire();
    hostActionResolvers.forEach((resolver) => resolver.reject(new Error('编辑文档已关闭')));
    hostActionResolvers.clear();
  }, [
    editorRef,
    restoreImageKeyboardPolicy,
    runtimeDocument,
    runtimePanels,
    publishPanel,
    pollCapabilities,
    templateCatalog
  ]);

  const applyInit = useCallback(
    (next: RuntimeConfig) => {
      const previous = runtimeDocument.config;
      runtimeDocument.installing(next);
      publishDocument();
      sourceStateHandoffRef.current = null;
      submissionLockedRef.current = false;
      markdownAnalysisRef.current = null;
      sourceMarkdownRef.current = null;
      richMarkdownRef.current = null;
      closeBuilder();
      setExpressionsOpened(false);
      setBuilderError('');
      templateCatalog.reset();
      publishTemplates();
      setEmojiLimit(120);
      pollCapabilities.reset();
      publishPollCapabilities();
      applyTheme(next.theme);
      pendingPolls.clear();
      next.pendingNodeSeekPolls.forEach((poll) => pendingPolls.set(poll.localId, poll));
      suppressChangesRef.current = true;
      try {
        // Identical content can reuse NodeViews with requests from the previous document.
        if (previous) replaceRichMarkdownDocument(editorRef.current, '');
        setExpressionConfig(editorRef.current, next);
        if (next.mode === 'rich' || next.readOnly) replaceRichMarkdownDocument(editorRef.current, next.markdown);
        editorRef.current?.setEditable(!next.readOnly, false);
        const existingSource = sourceViewRef.current;
        const sourceState = existingSource?.state;
        if (existingSource && previous && previous.documentEpoch !== next.documentEpoch)
          ensureSourceView(next.markdown, true);
        else if (next.mode === 'source' || existingSource) setSource(next.markdown);
        // A document replacement already updates content attributes. An identical draft may still need the new label.
        if (existingSource && existingSource.state === sourceState && previous?.intentKind !== next.intentKind) {
          existingSource.dispatch({});
        }
      } catch {
        runtimeError('document-init-failed', '编辑器无法加载这份草稿');
        return;
      } finally {
        suppressChangesRef.current = false;
      }
      revisionRef.current = 0;
      commitMode(next.mode);
      runtimeDocument.installed();
      publishDocument();
      postMessage('READY', { documentEpoch: next.documentEpoch ?? 0, revision: 0 });
      postState();
    },
    [
      closeBuilder,
      editorRef,
      ensureSourceView,
      postState,
      setSource,
      runtimeDocument,
      runtimeError,
      publishDocument,
      pollCapabilities,
      publishPollCapabilities,
      templateCatalog,
      publishTemplates,
      commitMode
    ]
  );

  const handleHostMessage = useCallback(
    (message: ComposerHostMessage) => {
      if (message.type === 'INIT') {
        if (!runtimeDocument.queue(message.payload)) return;
        cancelHostActions();
        publishDocument();
        const current = editorRef.current;
        if (
          current &&
          !current.isDestroyed &&
          Boolean(current.schema.nodes.yaohuoVideo) === (message.payload.site === 'yaohuo')
        )
          applyInit(message.payload);
        return;
      }
      if (message.type === 'REQUEST_SNAPSHOT' && message.payload.closeDocumentEpoch !== undefined) {
        postCloseSnapshot(message.payload.requestId, message.payload.closeDocumentEpoch);
        return;
      }
      if (message.type === 'DESTROY') {
        const panelWasOpen = runtimePanels.snapshot.builder !== null || runtimePanels.snapshot.pending;
        const epoch = runtimeDocument.config?.documentEpoch ?? 0;
        runtimeDocument.destroyed();
        publishDocument();
        sourceStateHandoffRef.current = null;
        cancelHostActions();
        if (panelWasOpen) postMessage('PANEL_CHANGED', { documentEpoch: epoch, open: false });
        markdownAnalysisRef.current = null;
        sourceMarkdownRef.current = null;
        richMarkdownRef.current = null;
        editorRef.current?.destroy();
        sourceViewRef.current?.destroy();
        sourceViewRef.current = null;
        return;
      }
      if (!runtimeDocument.initialized) return;
      if (message.type === 'SET_THEME') {
        applyTheme(message.payload);
        sourceViewRef.current?.requestMeasure();
        return;
      }
      if (message.type === 'SET_MODE') {
        changeMode(message.payload.mode);
        return;
      }
      if (message.type === 'SET_NODESEEK_MEMBER') {
        if (runtimeDocument.nodeSeekMemberChanged(message.payload.documentEpoch, message.payload.memberId))
          publishDocument();
        return;
      }
      if (message.type === 'SET_YAOHUO_FACE') {
        if (
          message.payload.documentEpoch === (runtimeDocument.config?.documentEpoch ?? 0) &&
          runtimeDocument.yaohuoFaceChanged(message.payload.face)
        )
          publishDocument();
        return;
      }
      if (message.type === 'SET_READ_ONLY') {
        submissionLockedRef.current = false;
        const current = runtimeDocument.config;
        if (!current) return;
        const readOnly = message.payload.readOnly;
        if (readOnly && !current.readOnly && modeRef.current === 'source') {
          // Preview the source without changing its mode or replacing its undo history.
          suppressChangesRef.current = true;
          try {
            replaceRichMarkdownDocument(editorRef.current, getSourceMarkdown());
          } catch {
            runtimeError('markdown-parse-failed', '预览无法解析，已保留源码');
          } finally {
            suppressChangesRef.current = false;
          }
        }
        if (readOnly !== current.readOnly) {
          runtimeDocument.readOnlyChanged(readOnly);
          publishDocument();
        }
        const editor = editorRef.current;
        const editable = !readOnly;
        if (editor && editor.options.editable !== editable) editor.setEditable(editable, false);
        if (readOnly) {
          closeBuilder();
          editorRef.current?.view.dom.blur();
          sourceViewRef.current?.contentDOM.blur();
        }
        return;
      }
      if (message.type === 'REQUEST_EDIT_RECOVERY') {
        const config = runtimeDocument.config;
        const { documentEpoch, requestId } = message.payload;
        if (config?.intentKind !== 'edit-reply' || (config.documentEpoch ?? 0) !== documentEpoch) return;
        const source = modeRef.current === 'source';
        const markdown = source ? getSourceMarkdown() : getRichMarkdown();
        const text = replyEditRecoveryText(
          markdown,
          source
            ? pollsForSource(nodeSeekPendingPollTokenRanges(markdown))
            : readPollsFromEditor(editorRef.current, markdown.includes(pendingPollPrefix))
        );
        const count = Math.max(1, Math.ceil(text.length / EDIT_RECOVERY_CHUNK_LENGTH));
        for (let index = 0; index < count; index++) {
          postMessage('EDIT_RECOVERY', {
            documentEpoch,
            requestId,
            index,
            last: index + 1 === count,
            text: text.slice(index * EDIT_RECOVERY_CHUNK_LENGTH, (index + 1) * EDIT_RECOVERY_CHUNK_LENGTH)
          });
        }
        return;
      }
      if (message.type === 'REQUEST_SNAPSHOT') {
        const submission = message.payload.submission;
        if (submission?.documentEpoch === (runtimeDocument.config?.documentEpoch ?? 0)) {
          submissionLockedRef.current = true;
          editorRef.current?.setEditable(false, false);
        }
        postSnapshot(message.payload.requestId);
        return;
      }
      const command = message.payload;
      if (command.name === 'toolbar-action') {
        const current = runtimeDocument.config;
        if (
          !current ||
          current.readOnly ||
          submissionLockedRef.current ||
          command.documentEpoch !== (current.documentEpoch ?? 0)
        )
          return;
        toolbarActionRef.current(command.action);
        return;
      }
      if (
        (runtimeDocument.config?.readOnly || submissionLockedRef.current) &&
        ['insert-markdown', 'undo', 'redo', 'focus'].includes(command.name)
      )
        return;
      if (command.name === 'set-discourse-emoji') {
        const currentConfig = runtimeDocument.config;
        if (!currentConfig || currentConfig.site !== 'linuxdo') return;
        const nextConfig = runtimeDocument.emojiChanged(command.discourseEmoji);
        publishDocument();
        setExpressionConfig(editorRef.current, nextConfig);
      } else if (command.name === 'insert-markdown') {
        if (modeRef.current === 'rich' && editorRef.current) insertMarkdown(editorRef.current, command.markdown);
        else {
          const view = sourceViewRef.current;
          if (view && view.state.field(yaohuoLineBreaksField, false)) {
            const { from, to } = view.state.selection.main;
            const change = yaohuoSourceChange(view.state, from, to, command.markdown);
            view.dispatch({ ...change, selection: { anchor: from + change.changes.insert.length } });
          } else if (view) view.dispatch(view.state.replaceSelection(command.markdown));
        }
      } else if (command.name === 'upload-feedback') {
        const current = runtimeDocument.config;
        if (!current || command.documentEpoch !== (current.documentEpoch ?? 0)) return;
        const currentEditor = editorRef.current;
        const source = sourceViewRef.current;
        const pending =
          modeRef.current === 'rich' && currentEditor
            ? imageUploadKey.getState(currentEditor.state)
            : source?.state.field(sourceUploadField);
        if (!pending?.placeholder || pending.id !== command.uploadId) return;
        pending.placeholder.update({
          label: command.label,
          fraction: command.fraction,
          cancel: command.cancelable
            ? () => requestHostAction(current, 'cancel-upload', { uploadId: pending.id })
            : undefined
        });
      } else if (command.name === 'begin-image-upload' || command.name === 'finish-image-upload') {
        const accepted =
          command.documentEpoch === (runtimeDocument.config?.documentEpoch ?? 0) &&
          (command.name === 'begin-image-upload'
            ? beginImageUpload(command.uploadId)
            : finishImageUpload(command.uploadId, command.markdown));
        postMessage('UPLOAD_COMMAND_RESULT', {
          documentEpoch: command.documentEpoch,
          uploadId: command.uploadId,
          command: command.name,
          accepted
        });
      } else if (command.name === 'focus') {
        if (modeRef.current === 'rich') editorRef.current?.commands.focus();
        else sourceViewRef.current?.focus();
      } else if (command.name === 'blur') {
        closeBuilder();
        // Tiptap defers blur to the next frame, which can clear a newer focus request.
        editorRef.current?.view.dom.blur();
        sourceViewRef.current?.contentDOM.blur();
      } else if (command.name === 'undo') {
        if (modeRef.current === 'rich') editorRef.current?.commands.undo();
        else if (sourceViewRef.current) undo(sourceViewRef.current);
      } else if (command.name === 'redo') {
        if (modeRef.current === 'rich') editorRef.current?.commands.redo();
        else if (sourceViewRef.current) redo(sourceViewRef.current);
      } else if (command.name === 'host-action-result') {
        const resolver = hostActionResolvers.get(command.requestId);
        hostActionResolvers.delete(command.requestId);
        if (command.error) resolver?.reject(new Error(command.error));
        else resolver?.resolve(command.result);
      }
    },
    [
      applyInit,
      beginImageUpload,
      cancelHostActions,
      changeMode,
      closeBuilder,
      editorRef,
      finishImageUpload,
      getRichMarkdown,
      getSourceMarkdown,
      postCloseSnapshot,
      postSnapshot,
      runtimeDocument,
      runtimeError,
      runtimePanels,
      publishDocument
    ]
  );

  useEffect(() => {
    const receive = (event: Event) => {
      const raw = (event as MessageEvent).data;
      if (typeof raw !== 'string') return;
      try {
        const parsed = composerHostMessageSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          runtimeError('bridge-invalid', '编辑器收到无效消息');
          return;
        }
        handleHostMessage(parsed.data);
      } catch {
        runtimeError('bridge-invalid-json', '编辑器收到无效消息');
      }
    };
    window.addEventListener('message', receive);
    document.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
      document.removeEventListener('message', receive);
    };
  }, [handleHostMessage, runtimeError]);

  useEffect(() => {
    if (sourceStateHandoffRef.current) ensureSourceView();
    return () => {
      cancelHostActions();
      const view = sourceViewRef.current;
      if (!view) return;
      sourceViewRef.current = null;
      if (runtimeDocument.initialized) sourceStateHandoffRef.current = view.state;
      view.destroy();
    };
  }, [cancelHostActions, ensureSourceView, runtimeDocument]);

  useEffect(() => {
    const initialDocument = document.getElementById('composer-initial-document');
    if (!editor || !initialDocument) return;
    const serialized = initialDocument.textContent;
    initialDocument.remove();
    try {
      const message = composerHostMessageSchema.parse(JSON.parse(serialized || 'null'));
      if (message.type !== 'INIT') throw new Error('Expected initial document');
      handleHostMessage(message);
    } catch {
      runtimeError('bridge-invalid-initial-document', '编辑器收到无效初始草稿');
    }
  }, [editor, handleHostMessage, runtimeError]);

  useEffect(() => {
    const current = runtimeDocument.state;
    if (
      current.kind === 'queued' &&
      editor &&
      !editor.isDestroyed &&
      Boolean(editor.schema.nodes.yaohuoVideo) === (current.next.site === 'yaohuo')
    )
      applyInit(current.next);
  }, [applyInit, documentState, editor, runtimeDocument]);

  const showBuilder = (next: Exclude<ComposerBuilder, null>) => {
    const current = runtimeDocument.config;
    if (!current || current.readOnly || submissionLockedRef.current || runtimePanels.pending) return;
    const open = (target: Exclude<ComposerBuilder, null>) => {
      if (target === 'emoji' || target === 'stickers') setExpressionsOpened(true);
      setBuilderError('');
      editorRef.current?.view.dom.blur();
      sourceViewRef.current?.contentDOM.blur();
      runtimePanels.present(target);
      publishPanel();
    };
    const request = runtimePanels.begin(next, runtimeDocument.generation);
    if (!request) return;
    publishPanel();
    // Keep Topic metadata folded before the host starts hiding the keyboard.
    postMessage('PANEL_CHANGED', {
      documentEpoch: current.documentEpoch ?? 0,
      open: true,
      ...(expandedPanel ? { layout: 'form' } : expressionPanel ? { layout: 'expression' } : {})
    });
    void requestHostAction(runtimeDocument.config, 'prepare-panel', { documentEpoch: current.documentEpoch ?? 0 }).then(
      () => {
        if (!runtimePanels.settle(request, runtimeDocument.generation)) return;
        publishPanel();
        if (runtimeDocument.initialized && !runtimeDocument.config?.readOnly && !submissionLockedRef.current)
          open(request.target);
      },
      (error: unknown) => {
        if (!runtimePanels.settle(request, runtimeDocument.generation)) return;
        publishPanel();
        runtimeError('panel-open-failed', error instanceof Error ? error.message : '无法打开编辑工具');
      }
    );
  };

  const returnToEditor = () => {
    postMessage('RETURN_TO_EDITOR', { documentEpoch: runtimeDocument.config?.documentEpoch ?? 0 });
    flushSync(closeBuilder);
    if (modeRef.current === 'rich') editorRef.current?.commands.focus();
    else sourceViewRef.current?.focus();
  };
  const previewTopic = () => {
    closeBuilder();
    const generation = runtimeDocument.generation;
    void requestHostAction(runtimeDocument.config, 'preview-topic').catch((error) => {
      if (runtimeDocument.generation !== generation) return;
      runtimeError('topic-action-failed', error instanceof Error ? error.message : '无法打开编辑选项');
    });
  };

  const insertAtSelection = (markdown: string) => {
    if (modeRef.current === 'rich' && editorRef.current) {
      insertMarkdown(editorRef.current, markdown);
      return;
    }
    const view = sourceViewRef.current;
    if (view) {
      view.dispatch(view.state.replaceSelection(markdown));
      view.focus();
    }
  };

  const insertExpression = (raw: string) => {
    if (modeRef.current === 'source' || !editorRef.current) {
      const view = sourceViewRef.current;
      if (view) view.dispatch(view.state.replaceSelection(raw));
    } else {
      editorRef.current
        .chain()
        .insertContent({
          type: 'forumExpression',
          attrs: { raw }
        })
        .run();
    }
  };

  const transformSourceSelection = (transform: (selected: string) => string, block = false) => {
    const view = sourceViewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    const selected = view.state.sliceDoc(from, to);
    const value = transform(selected);
    const before = view.state.sliceDoc(0, from);
    const after = view.state.sliceDoc(to);
    const prefix = block && before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
    const suffix = block && after && !after.startsWith('\n\n') ? (after.startsWith('\n') ? '\n' : '\n\n') : '';
    const replacement = `${prefix}${value}${suffix}`;
    view.dispatch({
      changes: { from, to, insert: replacement },
      selection: { anchor: from + replacement.length },
      scrollIntoView: true
    });
    if (builder !== 'format' && !expandedPanel) view.focus();
  };

  const insertSourceBlock = (markdown: string) => transformSourceSelection(() => markdown, true);

  const applyQuickFormat = (action: 'bold' | 'italic' | 'quote' | 'code' | 'list') => {
    if (modeRef.current === 'source') {
      transformSourceSelection(
        (selected) => {
          if (action === 'bold') return `**${selected || '粗体'}**`;
          if (action === 'italic') return `*${selected || '斜体'}*`;
          if (action === 'quote')
            return (selected || '引用内容')
              .split('\n')
              .map((line) => `> ${line}`)
              .join('\n');
          if (action === 'code')
            return selected.includes('\n') ? `\`\`\`\n${selected}\n\`\`\`` : `\`${selected || '代码'}\``;
          return (selected || '列表项')
            .split('\n')
            .map((line) => `- ${line}`)
            .join('\n');
        },
        action === 'quote' || action === 'list'
      );
      return;
    }
    const current = editorRef.current;
    if (!current) return;
    const chain = current.chain();
    if (builder !== 'format') chain.focus();
    if (action === 'bold') chain.toggleBold().run();
    else if (action === 'italic') chain.toggleItalic().run();
    else if (action === 'quote') chain.toggleBlockquote().run();
    else if (action === 'code') chain.toggleCode().run();
    else chain.toggleBulletList().run();
  };

  const setHeading = (level: 0 | 1 | 2 | 3 | 4 | 5 | 6) => {
    if (modeRef.current === 'source') {
      transformSourceSelection((selected) => {
        const value = selected || '标题';
        if (level === 0) return value.replace(/^#{1,6}\s+/gm, '');
        return value
          .split('\n')
          .map((line) => `${'#'.repeat(level)} ${line.replace(/^#{1,6}\s+/, '')}`)
          .join('\n');
      }, level !== 0);
      return;
    }
    if (!editorRef.current) return;
    const chain = editorRef.current.chain();
    if (builder !== 'format') chain.focus();
    if (level === 0) chain.setParagraph().run();
    else chain.setHeading({ level }).run();
  };

  const applyLink = (href: string) => {
    if (modeRef.current === 'source') {
      transformSourceSelection((selected) => `[${selected || '链接文字'}](${href})`);
    } else {
      const current = editorRef.current;
      if (!current) return;
      if (current.state.selection.empty && !current.isActive('link')) insertMarkdown(current, `[链接文字](${href})`);
      else current.chain().focus().extendMarkRange('link').setLink({ href }).run();
    }
  };

  const uploadImage = async (kind: 'image' | 'video' = 'image') => {
    if (imageBusyRef.current) return;
    const documentGeneration = runtimeDocument.generation;
    const isCurrentDocument = () => runtimeDocument.generation === documentGeneration;
    const uploadId = `reply-upload-${documentGeneration}-${++uploadSequenceRef.current}`;
    if (!beginImageUpload(uploadId, false)) return;
    try {
      const result = await requestHostAction(
        runtimeDocument.config,
        kind === 'video' ? 'upload-video' : 'upload-image',
        {
          uploadId,
          documentEpoch: runtimeDocument.config?.documentEpoch ?? 0
        }
      );
      const markdown = typeof result === 'string' ? result : (result as { markdown?: string })?.markdown;
      if (isCurrentDocument() && !finishImageUpload(uploadId, markdown) && markdown)
        runtimeError('image-insert-failed', '无法在此位置插入媒体，请移到正文后重试');
    } catch (error) {
      if (isCurrentDocument())
        runtimeError('image-upload-failed', error instanceof Error ? error.message : '媒体上传失败');
    } finally {
      if (isCurrentDocument()) {
        finishImageUpload(uploadId);
      }
    }
  };

  const runMoreAction = (action: 'strike' | 'underline' | 'ordered-list' | 'task-list' | 'code-block' | 'divider') => {
    const current = editorRef.current;
    if (modeRef.current === 'source') {
      if (action === 'strike') transformSourceSelection((selected) => `~~${selected || '删除线'}~~`);
      else if (action === 'underline') transformSourceSelection((selected) => `++${selected || '下划线'}++`);
      else if (action === 'ordered-list')
        transformSourceSelection(
          (selected) =>
            (selected || '列表项')
              .split('\n')
              .map((line, index) => `${index + 1}. ${line}`)
              .join('\n'),
          true
        );
      else if (action === 'task-list')
        transformSourceSelection(
          (selected) =>
            (selected || '任务项')
              .split('\n')
              .map((line) => `- [ ] ${line}`)
              .join('\n'),
          true
        );
      else if (action === 'code-block')
        transformSourceSelection((selected) => `\`\`\`\n${selected || '代码'}\n\`\`\``, true);
      else if (action === 'divider') insertSourceBlock('---');
    } else if (current) {
      const chain = current.chain();
      if (builder !== 'format') chain.focus();
      if (action === 'strike') chain.toggleStrike().run();
      else if (action === 'underline') chain.toggleUnderline().run();
      else if (action === 'ordered-list') chain.toggleOrderedList().run();
      else if (action === 'task-list') chain.toggleTaskList().run();
      else if (action === 'code-block') chain.toggleCodeBlock().run();
      else if (action === 'divider') chain.setHorizontalRule().run();
    }
  };

  const openNodeSeekPoll = () => {
    const node = modeRef.current === 'rich' ? currentAtom(editor, 'pendingNodeSeekPoll') : null;
    if (node) {
      setPollTitle(String(node.attrs.title || ''));
      setPollMultiple(Boolean(node.attrs.multiple));
      setPollPublic(Boolean(node.attrs.isPublic));
      try {
        const options = JSON.parse(String(node.attrs.options || '[]'));
        setPollOptions(Array.isArray(options) ? options.map(String) : ['选项一', '选项二']);
      } catch {
        setPollOptions(['选项一', '选项二']);
      }
    } else {
      setPollTitle('');
      setPollOptions(['选项一', '选项二']);
      setPollMultiple(false);
      setPollPublic(false);
    }
    showBuilder('nodeseek-poll');
  };

  const saveNodeSeekPoll = () => {
    try {
      const selected = modeRef.current === 'rich' ? currentAtom(editor, 'pendingNodeSeekPoll') : null;
      const localId = String(selected?.attrs.localId || generateNodeSeekPendingPollId());
      const previousRemoteId = String(selected?.attrs.remoteId || '');
      const poll = normalizePendingNodeSeekPoll({
        localId,
        title: pollTitle,
        multiple: pollMultiple,
        isPublic: pollPublic,
        options: pollOptions,
        fingerprint: '',
        ...(previousRemoteId ? { remoteId: previousRemoteId } : {})
      });
      pendingPolls.set(poll.localId, poll);
      const attrs = { ...poll, options: JSON.stringify(poll.options) };
      if (modeRef.current === 'source') insertSourceBlock(nodeSeekPendingPollToken(poll.localId));
      else if (editor) insertBlockContent(editor, 'pendingNodeSeekPoll', attrs);
      returnToEditor();
    } catch (error) {
      setBuilderError(error instanceof Error ? error.message : '投票内容不正确');
    }
  };

  const openStardust = () => {
    const node = modeRef.current === 'rich' ? currentAtom(editor, 'nodeSeekStardust') : null;
    setStardustAmount(String(node?.attrs.amount || 1));
    setStardustRefId(String(node?.attrs.refId ?? generateNodeSeekStardustRefId()));
    setStardustDescription(String(node?.attrs.description || 'Pay with Stardust'));
    setStardustOneTime(Boolean(node?.attrs.oneTime));
    showBuilder('stardust');
  };

  const saveStardust = () => {
    try {
      const receiverMemberId = runtimeDocument.config?.nodeSeekMemberId;
      if (!receiverMemberId) throw new Error('当前 NodeSeek 账号尚未确认');
      const receive = {
        receiverMemberId,
        amount: Number(stardustAmount),
        refId: Number(stardustRefId),
        description: stardustDescription,
        oneTime: stardustOneTime
      };
      const marker = serializeNodeSeekStardustReceive(receive);
      const attrs = { ...receive, modified: true, rawMarker: marker };
      if (modeRef.current === 'source') insertSourceBlock(marker);
      else if (editor) insertBlockContent(editor, 'nodeSeekStardust', attrs);
      returnToEditor();
    } catch (error) {
      setBuilderError(error instanceof Error ? error.message : '收款卡片不正确');
    }
  };

  const loadLinuxDoPollCapabilities = () => {
    if (pollCapabilities.pending) return;
    const request = requestHostAction(runtimeDocument.config, 'load-linuxdo-poll-capabilities');
    pollCapabilities.begin(request);
    publishPollCapabilities();
    void request
      .then((result) => {
        if (!pollCapabilities.owns(request)) return;
        const parsed = linuxDoPollCapabilitiesSchema.safeParse(result);
        if (!parsed.success) throw new Error('原站投票配置格式不正确');
        pollCapabilities.received(request, parsed.data);
        publishPollCapabilities();
      })
      .catch((error) => {
        pollCapabilities.failed(request, error instanceof Error ? error.message : '用户组加载失败');
        publishPollCapabilities();
      })
      .finally(() => {
        pollCapabilities.settled(request);
        publishPollCapabilities();
      });
  };

  const openLinuxPoll = () => {
    const selected = modeRef.current === 'rich' ? currentAtom(editor, 'forumPrivateBlock') : null;
    const parsed = selected?.attrs.kind === 'linuxdo-poll' ? parseLinuxDoPoll(String(selected.attrs.raw || '')) : null;
    setEditingLinuxPoll(Boolean(parsed));
    setLinuxPoll(parsed || { ...emptyLinuxDoPoll(), publicPoll: undefined });
    setLinuxPollAdvanced(
      Boolean(
        parsed &&
        (parsed.type === 'number' ||
          parsed.type === 'ranked_choice' ||
          parsed.title ||
          parsed.dynamic ||
          parsed.groups.length ||
          parsed.close ||
          parsed.results !== 'always')
      )
    );
    showBuilder('linuxdo-poll');
    loadLinuxDoPollCapabilities();
  };

  const saveLinuxPoll = () => {
    try {
      const publicPoll = linuxPoll.publicPoll ?? linuxPollCapabilities?.defaultPublic;
      if (publicPoll === undefined) throw new Error('请选择投票结果是否显示投票人');
      if (!editingLinuxPoll && linuxPollCapabilities?.canCreate !== true)
        throw new Error('原站尚未确认可创建投票，请重试加载投票配置');
      const raw = serializeLinuxDoPoll(
        { ...linuxPoll, publicPoll },
        linuxPollCapabilities && editingLinuxPoll
          ? { ...linuxPollCapabilities, canCreate: undefined }
          : linuxPollCapabilities
      );
      if (modeRef.current === 'source') insertSourceBlock(raw);
      else if (editor) insertBlockContent(editor, 'forumPrivateBlock', { kind: 'linuxdo-poll', raw });
      returnToEditor();
    } catch (error) {
      setBuilderError(error instanceof Error ? error.message : '投票内容不正确');
    }
  };

  const insertPrivate = (kind: string) => {
    const values: Record<string, string> = {
      details: '[details="详情"]\n在这里输入内容\n[/details]',
      spoiler: '[spoiler]\n在这里输入隐藏内容\n[/spoiler]',
      footnote: '正文[^1]\n\n[^1]: 脚注内容',
      formula: '$$\nE = mc^2\n$$',
      toc: '[toc]',
      scrolling: '[wrap=scroll]\n滚动内容\n[/wrap]',
      mermaid: '```mermaid\ngraph TD\n  A --> B\n```',
      chart: '```chart\ntype: bar\nlabels: [A, B]\nseries: [1, 2]\n```',
      graphviz: '```graphviz\ndigraph G { A -> B }\n```',
      hardbreak: '\\\n'
    };
    const value = kind === 'date' ? discourseDateMarkup() : values[kind];
    if (kind === 'hardbreak' && modeRef.current === 'rich') editor?.chain().focus().setHardBreak().run();
    else if (value && modeRef.current === 'source' && kind !== 'date' && kind !== 'hardbreak') insertSourceBlock(value);
    else if (value) insertAtSelection(value);
    closeBuilder();
  };

  const loadTemplates = async () => {
    const request = requestHostAction(runtimeDocument.config, 'load-linuxdo-templates');
    templateCatalog.begin(request);
    publishTemplates();
    setBuilderError('');
    try {
      const result = (await request) as { templates?: TemplateSummary[] };
      if (templateCatalog.owns(request)) {
        templateCatalog.received(request, Array.isArray(result?.templates) ? result.templates : []);
        publishTemplates();
      }
    } catch (error) {
      if (templateCatalog.owns(request)) {
        setBuilderError(error instanceof Error ? error.message : '模板读取失败');
      }
    } finally {
      if (templateCatalog.owns(request)) {
        templateCatalog.settled(request);
        publishTemplates();
      }
    }
  };

  const insertTemplate = (template: TemplateSummary) => {
    if (!template.content) {
      setBuilderError('模板没有返回正文');
      return;
    }
    insertAtSelection(template.content);
    closeBuilder();
    const documentGeneration = runtimeDocument.generation;
    void requestHostAction(runtimeDocument.config, 'use-linuxdo-template', { id: template.id }).catch(() => {
      if (runtimeDocument.generation !== documentGeneration) return;
      runtimeError('template-usage-failed', '模板已插入，但使用次数记录失败');
    });
  };

  const insertTable = () => {
    if (modeRef.current === 'source') {
      insertSourceBlock('| 表头 1 | 表头 2 |\n| --- | --- |\n| 内容 | 内容 |');
      return;
    }
    const current = editorRef.current;
    if (!current) return;
    const chain = current.chain();
    if (builder !== 'format') chain.focus();
    if (!current.isActive('table')) chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
  };

  const requestYaohuoPanel = useCallback<YaohuoPanelRequest>(
    async (action, data) => {
      const generation = runtimeDocument.generation;
      const panel = runtimePanels.snapshot;
      if (action === 'load-yaohuo-emoji' && typeof data === 'string') return emojiPreviews.read(data);
      const result = await requestHostAction(runtimeDocument.config, action, data);
      if (
        action === 'select-yaohuo-face' &&
        typeof data === 'string' &&
        generation === runtimeDocument.generation &&
        runtimeDocument.yaohuoFaceChanged(data)
      ) {
        publishDocument();
        if (panel.builder === 'yaohuo-face' && runtimePanels.snapshot === panel) closeBuilder();
      }
      return result;
    },
    [emojiPreviews, runtimeDocument, runtimePanels, publishDocument, closeBuilder]
  );
  const transformYaohuoSelection = (value: string | ((selected: string) => string), emptyPrefix?: string) => {
    if (modeRef.current === 'rich') {
      const current = editorRef.current;
      if (!current) return;
      const range = typeof value === 'string' ? insertionRange(current.state.selection) : current.state.selection;
      const raw =
        typeof value === 'string'
          ? value
          : value(serializeYaohuoRich(current.state.doc.slice(range.from, range.to).content));
      insertYaohuoRich(current, raw, range, range.from === range.to ? emptyPrefix : undefined);
    } else {
      const source = sourceViewRef.current;
      if (!source) return;
      const { from, to } = source.state.selection.main;
      const raw = typeof value === 'string' ? value : value(yaohuoSourceRange(source.state, from, to));
      const change = yaohuoSourceChange(source.state, from, to, raw);
      const offset =
        from === to && emptyPrefix ? source.state.toText(emptyPrefix).length : change.changes.insert.length;
      source.dispatch({ ...change, selection: { anchor: from + offset }, scrollIntoView: true });
    }
    returnToEditor();
  };
  const mentionIds = () => {
    const raw = modeRef.current === 'rich' ? getRichMarkdown() : getSourceMarkdown();
    return new Set(yaohuoUbbAtoms(raw).flatMap((atom) => (atom.kind === 'mention' ? [atom.id] : [])));
  };
  const insertYaohuoMention = ({ id, nick }: YaohuoMention) => {
    const ids = mentionIds();
    if (ids.size >= 5 && !ids.has(id)) return false;
    transformYaohuoSelection('[url=/bbs/userinfo.aspx?touserid=' + id + ']@' + nick + '[/url] ');
    return true;
  };

  useCommitRefValue(toolbarActionRef, (action) => {
    const current = runtimeDocument.config;
    if (!runtimeDocument.initialized || !current || current.readOnly || submissionLockedRef.current) return;
    const isTopic = current.intentKind === 'create-topic' || current.intentKind === 'edit-topic';
    if (current.site === 'yaohuo') {
      if (action === 'upload-image' && !imageBusyRef.current) showBuilder('yaohuo-image');
      else if (action === 'upload-video' && !imageBusyRef.current && current.intentKind !== 'private-message')
        showBuilder('yaohuo-video');
      else if (action === 'emoji') showBuilder('yaohuo-emoji');
      else if (action === 'yaohuo-face') showBuilder('yaohuo-face');
      else if (action === 'mention' && !isTopic && current.intentKind !== 'private-message')
        showBuilder('yaohuo-mention');
      else if (action === 'format' || action === 'more' || action === 'link') showBuilder('yaohuo-tools');
      else if (action === 'toggle-mode') changeMode(modeRef.current === 'rich' ? 'source' : 'rich');
      else if (action === 'focus-editor') returnToEditor();
      return;
    }
    switch (action) {
      case 'emoji':
        showBuilder(current.site === 'linuxdo' ? 'emoji' : 'stickers');
        break;
      case 'upload-image':
        void uploadImage();
        break;
      case 'bold':
      case 'italic':
      case 'quote':
      case 'code':
      case 'list':
        applyQuickFormat(action);
        break;
      case 'heading-0':
      case 'heading-1':
      case 'heading-2':
      case 'heading-3':
      case 'heading-4':
      case 'heading-5':
      case 'heading-6':
        setHeading(Number(action.slice(-1)) as 0 | 1 | 2 | 3 | 4 | 5 | 6);
        break;
      case 'strike':
      case 'ordered-list':
      case 'task-list':
      case 'code-block':
      case 'divider':
        runMoreAction(action);
        break;
      case 'underline':
        if (current.site === 'linuxdo') runMoreAction(action);
        break;
      case 'link':
        showBuilder('link');
        break;
      case 'table':
        insertTable();
        break;
      case 'poll':
        if (current.site === 'linuxdo') openLinuxPoll();
        else if (current.intentKind !== 'private-message') openNodeSeekPoll();
        break;
      case 'stardust':
        if (current.site === 'nodeseek' && current.intentKind !== 'private-message') openStardust();
        break;
      case 'private':
        if (current.site === 'linuxdo') showBuilder('private');
        break;
      case 'templates':
        if (current.site === 'linuxdo') {
          showBuilder('templates');
          void loadTemplates();
        }
        break;
      case 'format':
      case 'more':
        if (isTopic) showBuilder(action);
        break;
      case 'focus-editor':
        returnToEditor();
        break;
    }
  });

  const toolbar = (() => {
    if (!editor || !config || builder !== 'format') return null;
    const rich = mode === 'rich';
    return (
      <ComposerToolbarState editor={editor}>
        {(toolbarState) => (
          <div className="toolbar-stack">
            <div className="toolbar-shell">
              <EditorToolbar aria-label="格式与插入选项" className="toolbar toolbar-scroll">
                <EditorButton
                  active={rich && toolbarState.bold}
                  aria-label="粗体"
                  iconOnly
                  type="button"
                  onClick={() => applyQuickFormat('bold')}
                >
                  <EditorIcon name="bold" />
                </EditorButton>
                <EditorButton
                  active={rich && toolbarState.italic}
                  aria-label="斜体"
                  iconOnly
                  type="button"
                  onClick={() => applyQuickFormat('italic')}
                >
                  <EditorIcon name="italic" />
                </EditorButton>
                <EditorDropdown
                  label="段落与标题选项"
                  trigger={
                    <EditorButton aria-label="段落与标题" aria-haspopup="menu" className="block-type" type="button">
                      <EditorIcon name="paragraph" />
                      <EditorIcon name="chevronDown" />
                    </EditorButton>
                  }
                >
                  <EditorDropdownRadioGroup>
                    {([0, 1, 2, 3, 4, 5, 6] as const).map((level) => {
                      const label = level === 0 ? '正文' : `标题 ${level}`;
                      return (
                        <EditorDropdownRadioItem
                          checked={Number(rich ? toolbarState.heading || 0 : 0) === level}
                          key={level}
                          label={label}
                          onSelect={() => setHeading(level)}
                        >
                          {label}
                        </EditorDropdownRadioItem>
                      );
                    })}
                  </EditorDropdownRadioGroup>
                </EditorDropdown>
                <EditorButton
                  active={rich && toolbarState.strike}
                  aria-label="删除线"
                  iconOnly
                  type="button"
                  onClick={() => runMoreAction('strike')}
                >
                  <EditorIcon name="strike" />
                </EditorButton>
                {config.site === 'linuxdo' ? (
                  <EditorButton
                    active={rich && toolbarState.underline}
                    aria-label="下划线"
                    iconOnly
                    type="button"
                    onClick={() => runMoreAction('underline')}
                  >
                    <EditorIcon name="underline" />
                  </EditorButton>
                ) : null}
                <EditorButton
                  active={rich && toolbarState.link}
                  aria-label="链接"
                  iconOnly
                  type="button"
                  onClick={() => showBuilder('link')}
                >
                  <EditorIcon name="link" />
                </EditorButton>
                <EditorButton
                  active={rich && toolbarState.blockquote}
                  aria-label="引用"
                  iconOnly
                  type="button"
                  onClick={() => applyQuickFormat('quote')}
                >
                  <EditorIcon name="quote" />
                </EditorButton>
                <EditorButton
                  active={rich && toolbarState.code}
                  aria-label="代码"
                  iconOnly
                  type="button"
                  onClick={() => applyQuickFormat('code')}
                >
                  <EditorIcon name="code" />
                </EditorButton>
                <EditorDropdown
                  label="列表选项"
                  trigger={
                    <EditorButton
                      active={
                        rich && Boolean(toolbarState.bulletList || toolbarState.orderedList || toolbarState.taskList)
                      }
                      aria-label="列表选项"
                      aria-haspopup="menu"
                      className="list-type"
                      type="button"
                    >
                      <EditorIcon name="list" />
                      <EditorIcon name="chevronDown" />
                    </EditorButton>
                  }
                >
                  <EditorDropdownRadioGroup>
                    <EditorDropdownRadioItem
                      checked={rich && toolbarState.bulletList}
                      label="无序列表"
                      onSelect={() => applyQuickFormat('list')}
                    >
                      无序列表
                    </EditorDropdownRadioItem>
                    <EditorDropdownRadioItem
                      checked={rich && toolbarState.orderedList}
                      label="有序列表"
                      onSelect={() => runMoreAction('ordered-list')}
                    >
                      有序列表
                    </EditorDropdownRadioItem>
                    <EditorDropdownRadioItem
                      checked={rich && toolbarState.taskList}
                      label="任务列表"
                      onSelect={() => runMoreAction('task-list')}
                    >
                      任务列表
                    </EditorDropdownRadioItem>
                  </EditorDropdownRadioGroup>
                </EditorDropdown>
                <EditorButton
                  active={rich && toolbarState.codeBlock}
                  aria-label="代码块"
                  iconOnly
                  type="button"
                  onClick={() => runMoreAction('code-block')}
                >
                  <EditorIcon name="codeBlock" />
                </EditorButton>
                <EditorButton aria-label="分隔线" iconOnly type="button" onClick={() => runMoreAction('divider')}>
                  <EditorIcon name="divider" />
                </EditorButton>
                <EditorButton
                  active={rich && toolbarState.table}
                  aria-label="表格"
                  iconOnly
                  type="button"
                  onClick={insertTable}
                >
                  <EditorIcon name="table" />
                </EditorButton>
                <div className="toolbar-site-tools">
                  {config.site === 'nodeseek' && config.intentKind !== 'private-message' ? (
                    <>
                      <EditorButton aria-label="投票" type="button" onClick={openNodeSeekPoll}>
                        <EditorIcon name="poll" />
                        投票
                      </EditorButton>
                      <EditorButton aria-label="Stardust 收款" type="button" onClick={openStardust}>
                        <EditorIcon name="wallet" />
                        Stardust 收款
                      </EditorButton>
                    </>
                  ) : null}
                  {config.site === 'linuxdo' ? (
                    <>
                      <EditorButton aria-label="投票" type="button" onClick={openLinuxPoll}>
                        <EditorIcon name="poll" />
                        投票
                      </EditorButton>
                      <EditorButton aria-label="正文工具" type="button" onClick={() => showBuilder('private')}>
                        <EditorIcon name="tools" />
                        正文工具
                      </EditorButton>
                      <EditorButton
                        aria-label="动态模板"
                        type="button"
                        onClick={() => {
                          showBuilder('templates');
                          void loadTemplates();
                        }}
                      >
                        <EditorIcon name="template" />
                        动态模板
                      </EditorButton>
                    </>
                  ) : null}
                </div>
              </EditorToolbar>
            </div>
          </div>
        )}
      </ComposerToolbarState>
    );
  })();

  return (
    <main
      className={`runtime${topicEditor ? ' topic-runtime' : ''}${yaohuoReply ? ' yaohuo-reply-runtime' : ''}${expandedPanel ? ' form-open' : ''}${expressionPanel && !yaohuoReply ? ' expression-open' : ''}`}
      onInputCapture={() => builderError && setBuilderError('')}
    >
      {editor && config ? <ComposerToolbarState editor={editor} onChange={publishToolbarState} /> : null}
      <div
        className={mode === 'rich' || config?.readOnly ? 'editor-pane active' : 'editor-pane'}
        aria-hidden={expandedPanel || (mode !== 'rich' && !config?.readOnly)}
      >
        <EditorContent className="editor-content" editor={editor} />
        {editor && mode === 'rich' && !config?.readOnly && !builder ? <TableContextMenu editor={editor} /> : null}
      </div>
      <div
        ref={sourceHostRef}
        className={mode === 'source' && !config?.readOnly ? 'source-pane active' : 'source-pane'}
        aria-hidden={expandedPanel || mode !== 'source' || config?.readOnly}
      />
      {!config ? <div className="loading">正在初始化编辑器…</div> : null}

      {builder === 'format' ? (
        <BuilderPanel title="文字格式" onClose={returnToEditor}>
          {toolbar}
        </BuilderPanel>
      ) : null}
      {builder === 'more' ? (
        <BuilderPanel title="更多编辑工具" onClose={returnToEditor}>
          <div className="topic-more-tools">
            <EditorButton
              aria-label={mode === 'rich' ? '切换到源码' : '切换到富文本'}
              onClick={() => {
                closeBuilder();
                changeMode(mode === 'rich' ? 'source' : 'rich');
              }}
            >
              <EditorIcon name={mode === 'rich' ? 'code' : 'type'} />
              {mode === 'rich' ? '源码' : '富文本'}
            </EditorButton>
            <EditorButton onClick={previewTopic}>
              <EditorIcon name="eye" />
              预览
            </EditorButton>
            <EditorButton
              disabled={mode === 'rich' && !richHistory?.canUndo}
              onClick={() => {
                handleHostMessage({ type: 'COMMAND', payload: { name: 'undo' } });
              }}
            >
              <EditorIcon name="undo" />
              撤销
            </EditorButton>
            <EditorButton
              disabled={mode === 'rich' && !richHistory?.canRedo}
              onClick={() => {
                handleHostMessage({ type: 'COMMAND', payload: { name: 'redo' } });
              }}
            >
              <EditorIcon name="redo" />
              重做
            </EditorButton>
          </div>
        </BuilderPanel>
      ) : null}

      {builder === 'yaohuo-image' || builder === 'yaohuo-video' ? (
        <BuilderPanel
          expanded={expandedPanel}
          title={builder === 'yaohuo-video' ? '视频' : '图片'}
          onClose={() => closeBuilder()}
        >
          <YaohuoMediaPanel
            key={builder}
            kind={builder === 'yaohuo-video' ? 'video' : 'image'}
            insert={transformYaohuoSelection}
            upload={() => {
              const kind = builder === 'yaohuo-video' ? 'video' : 'image';
              closeBuilder();
              void uploadImage(kind);
            }}
          />
        </BuilderPanel>
      ) : null}
      {builder === 'yaohuo-emoji' ? (
        <BuilderPanel
          expression={!yaohuoReply}
          floatingExpressions={yaohuoReply}
          title="正文表情"
          onClose={closeBuilder}
        >
          <YaohuoEmojiPanel insert={transformYaohuoSelection} request={requestYaohuoPanel} floating={yaohuoReply} />
        </BuilderPanel>
      ) : null}
      {builder === 'yaohuo-face' ? (
        <BuilderPanel
          expression={!yaohuoReply}
          floatingExpressions={yaohuoReply}
          title="经典表情"
          onClose={closeBuilder}
        >
          <YaohuoFacePanel
            face={config?.yaohuoFace}
            insert={transformYaohuoSelection}
            request={requestYaohuoPanel}
            topic={topicEditor}
          />
        </BuilderPanel>
      ) : null}
      {builder === 'yaohuo-mention' ? (
        <BuilderPanel expanded={expandedPanel} title="提及用户" onClose={() => closeBuilder()}>
          <YaohuoMentionPanel request={requestYaohuoPanel} insert={insertYaohuoMention} getRaw={mentionIds} />
        </BuilderPanel>
      ) : null}
      {builder === 'yaohuo-tools' ? (
        <BuilderPanel expanded={expandedPanel} title="UBB 工具" onClose={() => closeBuilder()}>
          <YaohuoToolsPanel
            topic={topicEditor}
            transform={transformYaohuoSelection}
            undo={() => handleHostMessage({ type: 'COMMAND', payload: { name: 'undo' } })}
            redo={() => handleHostMessage({ type: 'COMMAND', payload: { name: 'redo' } })}
          />
        </BuilderPanel>
      ) : null}

      {builder === 'link' ? (
        <BuilderPanel expanded title="链接设置" onClose={() => closeBuilder()}>
          <EditorLinkForm
            initialHref={mode === 'rich' ? String(editor?.getAttributes('link').href || 'https://') : 'https://'}
            onApply={(href) => {
              applyLink(href);
              returnToEditor();
            }}
            onRemove={
              mode === 'rich' && editor?.isActive('link')
                ? () => {
                    editor.chain().extendMarkRange('link').unsetLink().run();
                    returnToEditor();
                  }
                : undefined
            }
          />
        </BuilderPanel>
      ) : null}

      {builder === 'nodeseek-poll' ? (
        <BuilderPanel
          expanded
          actions={
            <EditorButton className="primary" type="button" onClick={saveNodeSeekPoll}>
              插入投票
            </EditorButton>
          }
          title="NodeSeek 投票"
          onClose={() => closeBuilder()}
        >
          <label className="tiptap-field">
            标题
            <EditorInput
              aria-label="投票标题"
              value={pollTitle}
              onChange={(event) => setPollTitle(event.target.value)}
            />
          </label>
          <PollOptionFields options={pollOptions} onChange={setPollOptions} />
          <label className="tiptap-field check">
            <input type="checkbox" checked={pollMultiple} onChange={(event) => setPollMultiple(event.target.checked)} />
            允许多选
          </label>
          <label className="tiptap-field check">
            <input type="checkbox" checked={pollPublic} onChange={(event) => setPollPublic(event.target.checked)} />
            公开投票人
          </label>
          {builderError ? <p className="error">{builderError}</p> : null}
          <p className="hint">这里只保存本地草稿；发表前不会创建远端投票。</p>
        </BuilderPanel>
      ) : null}

      {builder === 'stardust' ? (
        <BuilderPanel
          expanded
          actions={
            <EditorButton className="primary" type="button" onClick={saveStardust}>
              生成付款码
            </EditorButton>
          }
          title="Stardust 收款卡片"
          onClose={() => closeBuilder()}
        >
          <label className="tiptap-field">
            收款人
            <EditorInput disabled value={config?.nodeSeekMemberId || '账号待确认'} />
          </label>
          <label className="tiptap-field">
            数额
            <EditorInput
              inputMode="numeric"
              value={stardustAmount}
              onChange={(event) => setStardustAmount(event.target.value)}
            />
          </label>
          <label className="tiptap-field">
            Ref ID
            <EditorInput
              inputMode="numeric"
              value={stardustRefId}
              onChange={(event) => setStardustRefId(event.target.value)}
            />
          </label>
          <label className="tiptap-field">
            备注
            <EditorInput value={stardustDescription} onChange={(event) => setStardustDescription(event.target.value)} />
          </label>
          <label className="tiptap-field check">
            <input
              type="checkbox"
              checked={stardustOneTime}
              onChange={(event) => setStardustOneTime(event.target.checked)}
            />
            一次性付款
          </label>
          {builderError ? <p className="error">{builderError}</p> : null}
          <p className="hint">生成卡片不会扣款，也不会发出网络请求。</p>
        </BuilderPanel>
      ) : null}

      {builder === 'linuxdo-poll' ? (
        <BuilderPanel
          expanded
          actions={
            <EditorButton
              className="primary"
              type="button"
              disabled={!editingLinuxPoll && linuxPollCapabilities?.canCreate === false}
              onClick={saveLinuxPoll}
            >
              {editingLinuxPoll ? '保存投票' : '插入投票'}
            </EditorButton>
          }
          title="LinuxDo 投票"
          onClose={() => closeBuilder()}
        >
          <div className="tiptap-field">
            <span>类型</span>
            <div aria-label="投票类型" className="poll-type-segments" role="group">
              {(
                [
                  ['regular', '单选'],
                  ['multiple', '多选'],
                  ...(linuxPollAdvanced
                    ? ([
                        ['number', '数字'],
                        ['ranked_choice', '排序选择']
                      ] as const)
                    : [])
                ] as const
              ).map(([type, label]) => (
                <EditorButton
                  active={linuxPoll.type === type}
                  aria-label={label}
                  key={type}
                  type="button"
                  onClick={() => setLinuxPoll((value) => ({ ...value, type }))}
                >
                  {label}
                </EditorButton>
              ))}
            </div>
          </div>
          {linuxPoll.type !== 'number' ? (
            <PollOptionFields
              options={linuxPoll.options}
              maxOptions={linuxPollCapabilities?.maxOptions}
              onChange={(options) => setLinuxPoll((value) => ({ ...value, options }))}
            />
          ) : null}
          <EditorButton
            active={linuxPollAdvanced}
            aria-label={linuxPollAdvanced ? '收起高级设置' : '展开高级设置'}
            className="poll-advanced-toggle"
            type="button"
            onClick={() => setLinuxPollAdvanced((value) => !value)}
          >
            {linuxPollAdvanced ? '收起高级设置' : '高级设置'}
            <EditorIcon name="chevronDown" />
          </EditorButton>
          {!linuxPollAdvanced && linuxPollCapabilitiesBusy ? (
            <p className="hint" role="status">
              正在读取原站用户组…
            </p>
          ) : null}
          {!linuxPollAdvanced && linuxPollCapabilitiesError ? (
            <div className="inline-retry" role="alert">
              <span>{linuxPollCapabilitiesError}</span>
              <EditorButton type="button" onClick={() => loadLinuxDoPollCapabilities()}>
                重试
              </EditorButton>
            </div>
          ) : null}
          {linuxPollAdvanced ? (
            <section aria-label="LinuxDo 投票高级设置" className="poll-advanced-fields">
              <label className="tiptap-field">
                标题（可选）
                <EditorInput
                  aria-label="投票标题"
                  value={linuxPoll.title}
                  onChange={(event) => setLinuxPoll((value) => ({ ...value, title: event.target.value }))}
                />
              </label>
              {linuxPoll.type === 'multiple' || linuxPoll.type === 'number' ? (
                <div className="field-row">
                  <label className="tiptap-field">
                    最小值
                    <EditorInput
                      inputMode="numeric"
                      type="number"
                      min="0"
                      value={linuxPoll.min}
                      onChange={(event) =>
                        setLinuxPoll((value) => ({ ...value, min: Number(event.target.value || 0) }))
                      }
                    />
                  </label>
                  <label className="tiptap-field">
                    最大值
                    <EditorInput
                      inputMode="numeric"
                      type="number"
                      min="0"
                      value={linuxPoll.max}
                      onChange={(event) =>
                        setLinuxPoll((value) => ({ ...value, max: Number(event.target.value || 0) }))
                      }
                    />
                  </label>
                  {linuxPoll.type === 'number' ? (
                    <label className="tiptap-field">
                      步长
                      <EditorInput
                        inputMode="numeric"
                        type="number"
                        min="1"
                        value={linuxPoll.step}
                        onChange={(event) =>
                          setLinuxPoll((value) => ({ ...value, step: Number(event.target.value || 0) }))
                        }
                      />
                    </label>
                  ) : null}
                </div>
              ) : null}
              <div className="tiptap-field">
                <span>结果显示</span>
                <EditorDropdown
                  label="结果显示"
                  trigger={
                    <EditorButton aria-label="结果显示" aria-haspopup="menu" className="field-dropdown" type="button">
                      <span>
                        {
                          {
                            always: '始终可见',
                            on_vote: '只在投票后',
                            on_close: '投票关闭后',
                            staff_only: '仅 Staff'
                          }[linuxPoll.results]
                        }
                      </span>
                      <EditorIcon name="chevronDown" />
                    </EditorButton>
                  }
                >
                  <EditorDropdownRadioGroup>
                    {(
                      [
                        ['always', '始终可见'],
                        ['on_vote', '只在投票后'],
                        ['on_close', '投票关闭后'],
                        ...(linuxPollCapabilities?.canUseStaffResults ? ([['staff_only', '仅 Staff']] as const) : [])
                      ] as const
                    ).map(([result, label]) => (
                      <EditorDropdownRadioItem
                        checked={linuxPoll.results === result}
                        key={result}
                        label={label}
                        onSelect={() => setLinuxPoll((value) => ({ ...value, results: result }))}
                      >
                        {label}
                      </EditorDropdownRadioItem>
                    ))}
                  </EditorDropdownRadioGroup>
                </EditorDropdown>
                {linuxPoll.results === 'staff_only' && !linuxPollCapabilities?.canUseStaffResults ? (
                  <p className="hint">原投票的 Staff 结果设置将原样保留；当前账号不能新建该设置。</p>
                ) : null}
              </div>
              {linuxPoll.type === 'regular' || linuxPoll.type === 'multiple' ? (
                <div className="tiptap-field">
                  <span>图表</span>
                  <EditorDropdown
                    label="图表"
                    trigger={
                      <EditorButton aria-label="图表" aria-haspopup="menu" className="field-dropdown" type="button">
                        <span>{linuxPoll.chartType === 'pie' ? '饼图' : '柱状图'}</span>
                        <EditorIcon name="chevronDown" />
                      </EditorButton>
                    }
                  >
                    <EditorDropdownRadioGroup>
                      {(
                        [
                          ['bar', '柱状图'],
                          ['pie', '饼图']
                        ] as const
                      ).map(([chartType, label]) => (
                        <EditorDropdownRadioItem
                          checked={linuxPoll.chartType === chartType}
                          key={chartType}
                          label={label}
                          onSelect={() => setLinuxPoll((value) => ({ ...value, chartType }))}
                        >
                          {label}
                        </EditorDropdownRadioItem>
                      ))}
                    </EditorDropdownRadioGroup>
                  </EditorDropdown>
                </div>
              ) : null}
              <label className="tiptap-field">
                投票公开性
                <select
                  value={String(linuxPoll.publicPoll ?? linuxPollCapabilities?.defaultPublic ?? '')}
                  onChange={(event) =>
                    setLinuxPoll((value) => ({ ...value, publicPoll: event.target.value === 'true' }))
                  }
                >
                  <option value="" disabled>
                    请选择
                  </option>
                  <option value="true">显示投票人</option>
                  <option value="false">匿名</option>
                </select>
              </label>
              <label className="tiptap-field check">
                <input
                  type="checkbox"
                  checked={linuxPoll.dynamic}
                  onChange={(event) => setLinuxPoll((value) => ({ ...value, dynamic: event.target.checked }))}
                />
                允许发布后添加或删除选项
              </label>
              <LinuxDoGroupChooser
                capabilities={linuxPollCapabilities}
                error={linuxPollCapabilitiesError}
                loading={linuxPollCapabilitiesBusy}
                selected={linuxPoll.groups}
                onChange={(groups) => setLinuxPoll((value) => ({ ...value, groups }))}
                onRetry={() => loadLinuxDoPollCapabilities()}
              />
              <div className="tiptap-field">
                <span>自动关闭时间</span>
                <div className="field-row">
                  <EditorInput
                    aria-label="自动关闭日期"
                    type="date"
                    value={linuxDoPollCloseParts(linuxPoll.close).date}
                    onChange={(event) => {
                      const parts = linuxDoPollCloseParts(linuxPoll.close);
                      setLinuxPoll((value) => ({
                        ...value,
                        close: linuxDoPollCloseIso(event.target.value, parts.time)
                      }));
                    }}
                  />
                  <EditorInput
                    aria-label="自动关闭时间"
                    type="time"
                    disabled={!linuxDoPollCloseParts(linuxPoll.close).date}
                    value={linuxDoPollCloseParts(linuxPoll.close).time}
                    onChange={(event) => {
                      const parts = linuxDoPollCloseParts(linuxPoll.close);
                      setLinuxPoll((value) => ({
                        ...value,
                        close: linuxDoPollCloseIso(parts.date, event.target.value)
                      }));
                    }}
                  />
                </div>
              </div>
            </section>
          ) : null}
          {linuxPoll.unknownAttributes.length ? (
            <p className="hint">将保留 {linuxPoll.unknownAttributes.length} 个原站未知属性。</p>
          ) : null}
          {builderError ? <p className="error">{builderError}</p> : null}
          {!editingLinuxPoll && linuxPollCapabilities?.canCreate === false ? (
            <p className="error">当前账号不能创建投票</p>
          ) : null}
        </BuilderPanel>
      ) : null}

      {builder === 'private' ? (
        <BuilderPanel title="LinuxDo 正文工具" onClose={() => closeBuilder()}>
          <div className="tool-grid">
            {[
              ['details', 'Details'],
              ['spoiler', 'Spoiler'],
              ['footnote', '脚注'],
              ['date', '日期/时间'],
              ['formula', '公式'],
              ['toc', 'ToC'],
              ['scrolling', '滚动内容'],
              ['mermaid', 'Mermaid'],
              ['chart', 'Build Chart'],
              ['graphviz', 'Graphviz'],
              ['hardbreak', '硬换行']
            ].map(([kind, label]) => (
              <EditorButton type="button" key={kind} onClick={() => insertPrivate(kind!)}>
                {label}
              </EditorButton>
            ))}
          </div>
        </BuilderPanel>
      ) : null}

      {builder === 'templates' ? (
        <BuilderPanel title="动态模板" onClose={() => closeBuilder()}>
          {templateBusy ? <p>正在读取模板…</p> : null}
          {!templateBusy && builderError ? (
            <div className="inline-retry" role="alert">
              <span className="error">{builderError}</span>
              <EditorButton type="button" onClick={() => void loadTemplates()}>
                重试
              </EditorButton>
            </div>
          ) : null}
          {!templateBusy && !templates.length && !builderError ? <p>没有可用模板</p> : null}
          <div className="template-list">
            {templates.map((template) => (
              <EditorButton
                disabled={templateBusy}
                type="button"
                key={template.id}
                onClick={() => void insertTemplate(template)}
              >
                {template.title}
              </EditorButton>
            ))}
          </div>
        </BuilderPanel>
      ) : null}

      {config?.site === 'nodeseek' && expressionsOpened ? (
        <div data-expression-cache="stickers" hidden={builder !== 'stickers'}>
          <BuilderPanel
            title="NodeSeek 贴纸"
            onClose={() => closeBuilder()}
            navigation={
              <div className="category-rail">
                {NODESEEK_STICKER_CATEGORIES.map((category) => (
                  <EditorButton
                    active={category.label === stickerCategory}
                    type="button"
                    key={category.label}
                    onClick={(event) => {
                      if (category.label === stickerCategory) return;
                      setStickerCategory(category.label);
                      const body = event.currentTarget
                        .closest('.builder-panel')
                        ?.querySelector<HTMLElement>('.builder-body');
                      if (body) body.scrollTop = 0;
                    }}
                  >
                    {category.label}
                  </EditorButton>
                ))}
              </div>
            }
          >
            {NODESEEK_STICKER_CATEGORIES.map((category) => (
              <div className="expression-grid" hidden={category.label !== stickerCategory} key={category.label}>
                {category.items.map((item) => (
                  <ExpressionButton
                    label={item.label}
                    src={item.imageUrl}
                    visible={pageVisible && builder === 'stickers' && category.label === stickerCategory}
                    key={item.code}
                    onInsert={() => insertExpression(item.code)}
                  />
                ))}
              </div>
            ))}
          </BuilderPanel>
        </div>
      ) : null}

      {config?.site === 'linuxdo' && expressionsOpened ? (
        <div
          data-expression-cache="emoji"
          hidden={builder !== 'emoji'}
          onScrollCapture={(event) => {
            const target = event.target as HTMLElement;
            if (
              target.classList.contains('builder-body') &&
              target.scrollHeight - target.scrollTop - target.clientHeight <= 96 &&
              visibleEmoji.length < filteredEmoji.length
            ) {
              loadMoreEmoji();
            }
          }}
        >
          <BuilderPanel
            title="LinuxDo Emoji"
            onClose={() => closeBuilder()}
            navigation={
              <div className="expression-search">
                <EditorIcon name="search" />
                <EditorInput
                  aria-label="搜索 Emoji"
                  autoComplete="off"
                  placeholder="搜索表情"
                  type="search"
                  value={emojiQuery}
                  onChange={(event) => setEmojiQuery(event.target.value)}
                />
              </div>
            }
          >
            <div className="expression-grid emoji-grid">
              {visibleEmoji.map((item) => (
                <ExpressionButton
                  label={item.name.replace(/_/g, ' ')}
                  src={item.url}
                  visible={pageVisible && builder === 'emoji'}
                  key={`${item.name}:${item.url}`}
                  onInsert={() => insertExpression(`:${item.name}:`)}
                />
              ))}
            </div>
            {!visibleEmoji.length ? (
              <p className="hint">{config.discourseEmoji.length ? '没有匹配的 Emoji' : '正在读取表情目录…'}</p>
            ) : null}
            {visibleEmoji.length < filteredEmoji.length ? (
              <EditorButton
                aria-label="加载更多 Emoji"
                className="expression-load-more"
                type="button"
                onClick={loadMoreEmoji}
              >
                加载更多
              </EditorButton>
            ) : null}
          </BuilderPanel>
        </div>
      ) : null}
    </main>
  );
}

const mount = document.getElementById('root');
if (mount) createRoot(mount).render(<ComposerEditorRuntime />);
