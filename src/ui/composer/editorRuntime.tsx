import './editorRuntime.css';
import {
  type ComposerInitPayload as RuntimeConfig,
  type ComposerToolbarState as HostToolbarState,
  type ComposerToolbarAction,
  type ComposerHostMessage,
  EDIT_RECOVERY_CHUNK_LENGTH,
  composerHostMessageSchema,
  linuxDoPollCapabilitiesSchema
} from './structuredComposerBridge';
import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import {
  createEditorRuntimeDocument,
  type EditorRuntimeDocumentState,
  type EditorRuntimeDocument,
  editorRuntimeDocumentSite
} from './editorRuntimeDocument';
import { EditorState } from '@codemirror/state';
import {
  type YaohuoLineBreak,
  type YaohuoEmoji,
  normalizeYaohuoEmoji,
  yaohuoUbbAtoms,
  type YaohuoMention
} from '@/domain/forum/yaohuoUbbDocument';
import { type Editor as TiptapEditor, Extension } from '@tiptap/core';
import {
  type ComposerMode,
  type ComposerSnapshot,
  type PendingNodeSeekPoll,
  MAX_COMPOSER_MARKDOWN_LENGTH,
  MAX_COMPOSER_POLL_COUNT,
  composerMarkdownIsEmpty,
  isTopicReplyIntent,
  replyEditRecoveryText,
  nodeSeekPendingPollTokenRanges,
  generateNodeSeekPendingPollId,
  normalizePendingNodeSeekPoll,
  nodeSeekPendingPollToken,
  generateNodeSeekStardustRefId,
  serializeNodeSeekStardustReceive
} from '@/domain/forum/structuredComposer';
import { flushSync } from 'react-dom';
import { EditorView, placeholder, keymap } from '@codemirror/view';
import { createEditorRuntimePanels } from './editorRuntimePanels';
import {
  type LinuxDoPollDraft,
  emptyLinuxDoPoll,
  parseLinuxDoPoll,
  serializeLinuxDoPoll
} from '@/domain/forum/linuxDoPoll';
import { createEditorPollCapabilities, createEditorTemplateCatalog } from './editorRuntimeCatalogs';
import { NODESEEK_STICKER_CATEGORIES } from '@/domain/forum/nodeSeekStickers';
import {
  yaohuoRichExtensions,
  serializeYaohuoRich,
  yaohuoLineBreaksField,
  serializeYaohuoSource,
  yaohuoSourceExtensions,
  insertYaohuoRich,
  yaohuoSourceChange,
  yaohuoSourceRange
} from './yaohuoUbbEditors';
import { Plugin } from '@tiptap/pm/state';
import { useEditor, useEditorState, EditorContent } from '@tiptap/react';
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { pollsForSource, readPollsFromEditor, pendingPollPrefix } from './editorPendingPolls';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import { history, defaultKeymap, historyKeymap, indentWithTab, undo, redo } from '@codemirror/commands';
import {
  type YaohuoPanelRequest,
  YaohuoMediaPanel,
  YaohuoEmojiPanel,
  YaohuoFacePanel,
  YaohuoMentionPanel,
  YaohuoToolsPanel
} from './yaohuoUbbPanels';
import {
  EditorToolbar,
  EditorButton,
  EditorDropdown,
  EditorDropdownRadioGroup,
  EditorDropdownRadioItem,
  EditorLinkForm,
  EditorInput
} from './tiptapUi';
import { createRoot } from 'react-dom/client';
import {
  analyzeMarkdown,
  ComposerImageUpload,
  composerEditorExtensions,
  sanitizePastedHtml,
  htmlHasMergedTableCells,
  validateMarkdown,
  flushInputForClose,
  createSourcePollProtectionField,
  sourceUploadField,
  sourceKeyboardPolicyField,
  replaceCodeMirrorDocument,
  sourceKeyboardPolicyEffect,
  imageUploadKey,
  createUploadPlaceholder,
  insertionRange,
  sourceUploadEffect,
  ensureTextSelectionAfterBlock,
  setExpressionConfig,
  replaceRichMarkdownDocument,
  insertMarkdown,
  currentAtom,
  insertBlockContent,
  discourseDateMarkup
} from './markdownComposerEditors';
import {
  type ToolbarState,
  EMPTY_TOOLBAR_STATE,
  ComposerToolbarState,
  EditorIcon,
  TableContextMenu,
  BuilderPanel,
  PollOptionFields,
  LinuxDoGroupChooser,
  linuxDoPollCloseParts,
  linuxDoPollCloseIso,
  ExpressionButton
} from './markdownComposerPanels';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (value: string) => void };
  }
}

type RuntimeTheme = RuntimeConfig['theme'];

type TemplateSummary = { id: string; title: string; content: string };

type ComposerBuilder = HostToolbarState['builder'];

function postMessage(type: string, payload: unknown) {
  window.ReactNativeWebView?.postMessage(JSON.stringify({ type, payload }));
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

function initialRuntimeSite(): RuntimeConfig['site'] | undefined {
  const site = document.getElementById('root')?.dataset.site;
  return site === 'yaohuo' || site === 'linuxdo' || site === 'nodeseek' ? site : undefined;
}

export function ComposerEditorRuntime() {
  const [runtimeDocument] = useState(() =>
    createEditorRuntimeDocument(initialRuntimeSite(), (request) => postMessage('REQUEST_HOST_ACTION', request))
  );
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
      const result = await runtimeDocument.requestHostAction(runtimeDocument.config, 'load-yaohuo-emoji', category);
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
        : composerEditorExtensions(runtimeDocument)),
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
            ? pollsForSource(analysis.sourcePolls, runtimeDocument.pendingPolls)
            : readPollsFromEditor(editorRef.current, analysis.hasPollMarker, runtimeDocument.pendingPolls);
      }
      return {
        revision: revisionRef.current,
        markdown,
        mode: snapshotMode,
        isEmpty: analysis.isEmpty,
        validationIssues: validateMarkdown(analysis, runtimeDocument.config, runtimeDocument.pendingPolls),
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
        readPollsFromEditor(editorRef.current, markdown.includes(pendingPollPrefix), runtimeDocument.pendingPolls);
        setSource(markdown);
        commitMode('source', true);
        sourceViewRef.current?.focus();
        postSnapshot(undefined, 'source');
        postState();
        return;
      }
      const markdown = getSourceMarkdown();
      const issues = validateMarkdown(
        getMarkdownAnalysis(markdown),
        runtimeDocument.config,
        runtimeDocument.pendingPolls
      );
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

  const clearEditorOperations = useCallback(() => {
    if (autosaveTimerRef.current !== null) window.clearTimeout(autosaveTimerRef.current);
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    autosaveTimerRef.current = null;
    stateTimerRef.current = null;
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
  }, [editorRef, restoreImageKeyboardPolicy, runtimePanels, publishPanel, pollCapabilities, templateCatalog]);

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
        clearEditorOperations();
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
        clearEditorOperations();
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
            ? pollsForSource(nodeSeekPendingPollTokenRanges(markdown), runtimeDocument.pendingPolls)
            : readPollsFromEditor(editorRef.current, markdown.includes(pendingPollPrefix), runtimeDocument.pendingPolls)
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
            ? () => runtimeDocument.requestHostAction(current, 'cancel-upload', { uploadId: pending.id })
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
        runtimeDocument.settleHostAction(command.requestId, command.result, command.error);
      }
    },
    [
      applyInit,
      beginImageUpload,
      clearEditorOperations,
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
      runtimeDocument.retireRequests();
      clearEditorOperations();
      const view = sourceViewRef.current;
      if (!view) return;
      sourceViewRef.current = null;
      if (runtimeDocument.initialized) sourceStateHandoffRef.current = view.state;
      view.destroy();
    };
  }, [clearEditorOperations, ensureSourceView, runtimeDocument]);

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
    void runtimeDocument
      .requestHostAction(runtimeDocument.config, 'prepare-panel', { documentEpoch: current.documentEpoch ?? 0 })
      .then(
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
    void runtimeDocument.requestHostAction(runtimeDocument.config, 'preview-topic').catch((error) => {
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
      const result = await runtimeDocument.requestHostAction(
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
      runtimeDocument.pendingPolls.set(poll.localId, poll);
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
    const request = runtimeDocument.requestHostAction(runtimeDocument.config, 'load-linuxdo-poll-capabilities');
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
    const request = runtimeDocument.requestHostAction(runtimeDocument.config, 'load-linuxdo-templates');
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
    void runtimeDocument
      .requestHostAction(runtimeDocument.config, 'use-linuxdo-template', { id: template.id })
      .catch(() => {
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
      const result = await runtimeDocument.requestHostAction(runtimeDocument.config, action, data);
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
