import { useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { useEditor, useEditorState } from '@tiptap/react';
import { type Editor as TiptapEditor, Extension } from '@tiptap/core';
import { undoDepth, redoDepth } from '@tiptap/pm/history';
import { EditorState as RichEditorState, Plugin } from '@tiptap/pm/state';
import {
  type ComposerMode,
  NODESEEK_PENDING_POLL_PREFIX as pendingPollPrefix,
  composerMarkdownIsEmpty
} from '@/domain/forum/structuredComposer';
import type { YaohuoLineBreak } from '@/domain/forum/yaohuoUbbDocument';
import type { ComposerInitPayload as RuntimeConfig } from './structuredComposerBridge';
import type { EditorDraftView, EditorRuntimeDocument } from './editorRuntimeDocument';
import { postMessage, type RuntimeError } from './editorRuntimeBridge';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, placeholder, keymap } from '@codemirror/view';
import { readPollsFromEditor } from './editorPendingPolls';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import {
  history,
  defaultKeymap,
  historyKeymap,
  indentWithTab,
  undo,
  redo,
  undoDepth as sourceUndoDepth,
  redoDepth as sourceRedoDepth
} from '@codemirror/commands';
import {
  yaohuoRichExtensions,
  serializeYaohuoRich,
  yaohuoLineBreaksField,
  serializeYaohuoSource,
  yaohuoSourceExtensions,
  yaohuoSourceChange
} from './yaohuoUbbEditors';
import {
  analyzeMarkdown,
  ComposerImageUpload,
  composerEditorExtensions,
  sanitizePastedHtml,
  htmlHasMergedTableCells,
  validateMarkdown,
  flushEditorInput,
  createSourcePollProtectionField,
  sourceUploadField,
  sourceKeyboardPolicyField,
  replaceCodeMirrorDocument,
  imageUploadKey,
  setExpressionConfig,
  replaceRichMarkdownDocument,
  insertMarkdown
} from './markdownComposerEditors';

type RuntimeTheme = RuntimeConfig['theme'];
const sourceEditability = new Compartment();
// Respond inline when possible. A pending IME commit can change the upload range or snapshot.
function afterEditorInput(
  view: EditorView | TiptapEditor['view'],
  isCurrent: () => boolean,
  apply: () => void,
  reject: () => void
) {
  const deadline = performance.now() + 600;
  const capture = () => {
    if (!isCurrent()) return reject();
    try {
      if (flushEditorInput(view)) return isCurrent() ? apply() : reject();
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
}

function sourceHistoryState(state?: EditorState | null) {
  return { canUndo: !!state && sourceUndoDepth(state) > 0, canRedo: !!state && sourceRedoDepth(state) > 0 };
}

function richHistoryState(editor: TiptapEditor | null) {
  if (!editor || editor.isDestroyed) {
    const commands = editor?.can();
    return { canUndo: commands?.undo() ?? false, canRedo: commands?.redo() ?? false };
  }
  const { state } = editor;
  return { canUndo: undoDepth(state) > 0, canRedo: redoDepth(state) > 0 };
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

export function isTopicDocument(config: RuntimeConfig | null) {
  return config?.intentKind === 'create-topic' || config?.intentKind === 'edit-topic';
}

export function isYaohuoTopic(config: RuntimeConfig) {
  return config.site === 'yaohuo' && isTopicDocument(config);
}

export function useEditorPanes(
  runtimeDocument: EditorRuntimeDocument,
  yaohuoSchema: boolean,
  lookup: Parameters<typeof yaohuoRichExtensions>[0],
  runtimeError: RuntimeError
) {
  const editorRef = useRef<TiptapEditor | null>(null);
  const sourceHostRef = useRef<HTMLDivElement | null>(null);
  const [panes] = useState(() => createEditorPanes(runtimeDocument, editorRef, sourceHostRef, runtimeError));
  const extensions = useMemo(
    () => [
      ...(yaohuoSchema
        ? [...yaohuoRichExtensions(lookup), ComposerImageUpload]
        : composerEditorExtensions(runtimeDocument)),
      Extension.create({
        name: 'submissionLock',
        addProseMirrorPlugins: () => [
          new Plugin({
            filterTransaction: (transaction) =>
              !transaction.docChanged || runtimeDocument.changeOrigin('rich') !== 'blocked'
          })
        ]
      })
    ],
    [lookup, runtimeDocument, yaohuoSchema]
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
          runtimeError('merged-table-paste', '合并单元格无法无损发布为 GFM，已拒绝粘贴该表格。');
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
          'aria-label': isTopicDocument(runtimeDocument.config) ? '主题正文富文本编辑器' : '回复正文富文本编辑器',
          'data-placeholder': isTopicDocument(runtimeDocument.config) ? '输入正文内容…' : '输入回复内容…',
          spellcheck: 'true'
        })
      },
      onUpdate: () => {
        if (runtimeDocument.recordInput('rich')) panes.scheduleSignals();
      }
    },
    [yaohuoSchema]
  );
  useCommitRefValue(editorRef, editor);
  return { editor, panes, sourceHostRef };
}

// Upload widgets live in editor state, including the invisible anchor during keyboard handoff.
// Outside the history panel, subscribe only to their presence, never the full document.
export function useEditorTools(
  panes: EditorPanes,
  editor: TiptapEditor | null,
  mode: ComposerMode,
  historyVisible: boolean
) {
  const source = useSyncExternalStore(panes.subscribeSource, () => {
    if (mode !== 'source') return null;
    const state = panes.source()?.state;
    return historyVisible ? state : !!state?.field(sourceUploadField);
  });
  const rich = useEditorState({
    editor,
    selector: ({ editor: current }) =>
      mode === 'rich'
        ? {
            imageBusy: !!current && !current.isDestroyed && !!imageUploadKey.getState(current.state),
            toolHistory: historyVisible ? richHistoryState(current) : null
          }
        : null
  });
  if (mode === 'rich' && rich) return rich;
  return typeof source === 'boolean'
    ? { imageBusy: source, toolHistory: null }
    : { imageBusy: !!source?.field(sourceUploadField), toolHistory: sourceHistoryState(source) };
}

export type EditorPanes = ReturnType<typeof createEditorPanes>;

function createEditorPanes(
  runtimeDocument: EditorRuntimeDocument,
  editorRef: RefObject<TiptapEditor | null>,
  sourceHostRef: RefObject<HTMLDivElement | null>,
  runtimeError: RuntimeError
) {
  let sourceView: EditorView | null = null;
  let sourceStateHandoff: EditorState | null = null;
  let sourceListener: (() => void) | undefined;
  let autosaveTimer: number | null = null;
  let stateTimer: number | null = null;
  let markdownAnalysis: ReturnType<typeof analyzeMarkdown> | null = null;
  let sourceMarkdown: { document: EditorState['doc']; breaks?: readonly YaohuoLineBreak[]; markdown: string } | null =
    null;
  let richMarkdown: { editor: TiptapEditor; document: TiptapEditor['state']['doc']; markdown: string } | null = null;

  function focusPane() {
    if (runtimeDocument.mode === 'rich') editorRef.current?.commands.focus();
    else sourceView?.focus();
  }
  function blurPanes() {
    // Tiptap defers its blur command to the next frame, which can clear a newer focus request.
    editorRef.current?.view.dom.blur();
    sourceView?.contentDOM.blur();
  }
  function insertAtSelection(markdown: string, focusSource = true) {
    if (runtimeDocument.mode === 'rich') {
      if (editorRef.current) insertMarkdown(editorRef.current, markdown);
      return;
    }
    const view = sourceView;
    if (!view) return;
    if (view.state.field(yaohuoLineBreaksField, false)) {
      const { from, to } = view.state.selection.main;
      const change = yaohuoSourceChange(view.state, from, to, markdown);
      view.dispatch({ ...change, selection: { anchor: from + change.changes.insert.length } });
    } else view.dispatch(view.state.replaceSelection(markdown));
    if (focusSource) view.focus();
  }
  function getRichMarkdown() {
    const current = editorRef.current;
    if (!current) return '';
    const document = current.state.doc;
    // Programmatic replacements may change the document without advancing the host revision.
    if (richMarkdown?.editor !== current || richMarkdown.document !== document) {
      const markdown = current.schema.nodes.yaohuoVideo ? serializeYaohuoRich(document.content) : current.getMarkdown();
      richMarkdown = { editor: current, document, markdown };
    }
    return richMarkdown.markdown;
  }
  function getSourceMarkdown(document = sourceView?.state.doc) {
    if (!document) return '';
    const state = sourceView?.state;
    const breaks = state?.doc === document ? state.field(yaohuoLineBreaksField, false) : undefined;
    if (sourceMarkdown?.document !== document || sourceMarkdown.breaks !== breaks) {
      sourceMarkdown = {
        document,
        breaks,
        markdown: breaks ? serializeYaohuoSource(document, breaks) : document.toString()
      };
    }
    return sourceMarkdown.markdown;
  }
  function getMarkdownAnalysis(markdown: string) {
    const site = runtimeDocument.config?.site;
    if (markdownAnalysis?.markdown !== markdown || markdownAnalysis.site !== site) {
      markdownAnalysis = analyzeMarkdown(markdown, site);
    }
    const analysis = markdownAnalysis;
    return {
      isEmpty: analysis.isEmpty,
      hasPollMarker: analysis.hasPollMarker,
      sourcePolls: analysis.sourcePolls,
      validationIssues: validateMarkdown(analysis, runtimeDocument.config, runtimeDocument.pendingPolls)
    };
  }
  function syncEditability(editable = Boolean(runtimeDocument.editableConfig)) {
    const editor = editorRef.current;
    if (editor && editor.options.editable !== editable) editor.setEditable(editable, false);
    const source = sourceView;
    if (source && source.state.facet(EditorView.editable) !== editable)
      source.dispatch({ effects: sourceEditability.reconfigure(EditorView.editable.of(editable)) });
  }

  function input() {
    const editor = editorRef.current;
    const pane =
      runtimeDocument.mode === 'source'
        ? sourceView && { mode: 'source' as const, source: sourceView }
        : editor && !editor.isDestroyed
          ? { mode: 'rich' as const, editor }
          : null;
    if (!pane) return null;
    const view = pane.mode === 'source' ? pane.source : pane.editor.view;
    const element = view instanceof EditorView ? view.contentDOM : view.dom;
    return {
      ...pane,
      element,
      blur: () => element.blur(),
      after: (current: () => boolean, done: () => void, reject: () => void) =>
        afterEditorInput(view, current, done, reject)
    };
  }
  const draft = {
    isTopic: () => isTopicDocument(runtimeDocument.config),
    readMarkdown: () => (runtimeDocument.mode === 'source' ? getSourceMarkdown() : getRichMarkdown()),
    analysis: getMarkdownAnalysis,
    rich: () => editorRef.current,
    post: ({ type, payload }) => postMessage(type, payload),
    syncEditability,
    input
  } satisfies EditorDraftView;
  function postSnapshot() {
    runtimeDocument.sendSnapshot(draft);
  }
  function postState() {
    if (!runtimeDocument.initialized) return;
    const currentEditor = editorRef.current;
    const currentMode = runtimeDocument.mode;
    const isEmpty = () => {
      if (currentMode === 'rich') {
        const first = currentEditor?.state.doc.firstChild;
        if (first?.type.name === 'paragraph' && /^\S/.test(first.firstChild?.text ?? '')) return false;
        if (!currentEditor || currentEditor.isEmpty) return true;
        return currentEditor.state.doc.content.content.every(
          (node) =>
            node.type.name === 'pendingNodeSeekPoll' ||
            (node.type.name === 'paragraph' &&
              node.content.content.every((child) => child.isText && !child.text?.trim()))
        );
      }
      const document = sourceView?.state.doc;
      if (!document) return true;
      for (const part of document.iter()) {
        const text = part.trimStart();
        if (text)
          return (
            runtimeDocument.config?.site !== 'yaohuo' &&
            text.startsWith(pendingPollPrefix) &&
            composerMarkdownIsEmpty(getSourceMarkdown(document))
          );
      }
      return true;
    };
    postMessage('STATE_CHANGED', {
      documentEpoch: runtimeDocument.config?.documentEpoch ?? 0,
      revision: runtimeDocument.revision,
      mode: currentMode,
      isEmpty: isEmpty(),
      ...(currentMode === 'source' ? sourceHistoryState(sourceView?.state) : richHistoryState(currentEditor))
    });
  }
  function scheduleSignals() {
    if (!runtimeDocument.initialized) return;
    const generation = runtimeDocument.generation;
    if (autosaveTimer === null && runtimeDocument.config?.intentKind === 'edit-topic') postState();
    if (stateTimer !== null) window.clearTimeout(stateTimer);
    stateTimer = window.setTimeout(() => {
      if (runtimeDocument.generation === generation) postState();
    }, 100);
    if (autosaveTimer !== null) window.clearTimeout(autosaveTimer);
    autosaveTimer = window.setTimeout(() => {
      autosaveTimer = null;
      if (runtimeDocument.generation === generation) postSnapshot();
    }, 600);
  }
  function cancelSignals() {
    if (autosaveTimer !== null) window.clearTimeout(autosaveTimer);
    if (stateTimer !== null) window.clearTimeout(stateTimer);
    autosaveTimer = null;
    stateTimer = null;
  }
  function ensureSourceView(initialMarkdown = '', newDocument = false) {
    const existing = sourceView;
    if (existing && !newDocument) return existing;
    const host = sourceHostRef.current;
    if (!host) return null;
    const sourcePollProtectionField = createSourcePollProtectionField(getSourceMarkdown);
    const yaohuo = runtimeDocument.config?.site === 'yaohuo';
    const state =
      sourceStateHandoff ??
      EditorState.create({
        doc: initialMarkdown,
        extensions: [
          ...(yaohuo ? yaohuoSourceExtensions(initialMarkdown) : [markdownLanguage(), sourcePollProtectionField]),
          ...(yaohuo && runtimeDocument.config?.intentKind === 'reply' ? [placeholder('输入回复内容…')] : []),
          history(),
          sourceUploadField,
          sourceKeyboardPolicyField,
          sourceEditability.of(EditorView.editable.of(true)),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          EditorView.lineWrapping,
          EditorView.cspNonce.of('wz-composer-runtime'),
          EditorView.contentAttributes.of(() => ({
            'aria-label': isTopicDocument(runtimeDocument.config) ? '主题正文源码编辑器' : '回复正文源码编辑器'
          })),
          EditorState.changeFilter.of((transaction) => {
            if (!transaction.docChanged) return true;
            const origin = runtimeDocument.changeOrigin('source');
            if (origin !== 'input') return origin === 'projection';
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
            if (update.docChanged && runtimeDocument.recordInput('source')) scheduleSignals();
            if (
              update.docChanged ||
              !!update.startState.field(sourceUploadField) !== !!update.state.field(sourceUploadField)
            )
              sourceListener?.();
          })
        ]
      });
    if (existing) {
      existing.setState(state);
      return existing;
    }
    const view = new EditorView({ parent: host, state });
    sourceStateHandoff = null;
    sourceView = view;
    return view;
  }
  function setSource(value: string) {
    if (!sourceView && !sourceStateHandoff) {
      ensureSourceView(value);
      return;
    }
    const view = ensureSourceView();
    if (!view || getSourceMarkdown() === value) return;
    runtimeDocument.project('source', () => replaceCodeMirrorDocument(view, value));
  }

  function changeMode(nextMode: ComposerMode, pendingUpload: boolean) {
    if (nextMode === runtimeDocument.mode) return postSnapshot();
    if (pendingUpload) {
      runtimeError('image-upload-pending', '图片上传完成后再切换编辑模式');
      return postSnapshot();
    }
    const commitMode = () => {
      // Focus requires the target pane to be committed synchronously.
      flushSync(() => runtimeDocument.modeChanged(nextMode));
      focusPane();
      postSnapshot();
      postState();
    };
    if (nextMode === 'source') {
      const markdown = getRichMarkdown();
      readPollsFromEditor(editorRef.current, markdown.includes(pendingPollPrefix), runtimeDocument.pendingPolls);
      setSource(markdown);
      commitMode();
      return;
    }
    const markdown = getSourceMarkdown();
    const issues = getMarkdownAnalysis(markdown).validationIssues;
    if (issues.length) {
      const issue = issues[0]!;
      const view = sourceView;
      if (view && issue.from !== undefined) {
        const anchor = Math.max(0, Math.min(issue.from, view.state.doc.length));
        const head = Math.max(anchor, Math.min(issue.to ?? anchor, view.state.doc.length));
        view.dispatch({ selection: { anchor, head }, scrollIntoView: true });
        view.focus();
      }
      runtimeError('markdown-invalid', issue.message);
      postSnapshot();
      return;
    }
    try {
      runtimeDocument.project('rich', () => {
        setExpressionConfig(editorRef.current, runtimeDocument.config);
        if (getRichMarkdown() !== markdown) replaceRichMarkdownDocument(editorRef.current, markdown);
      });
      commitMode();
    } catch {
      runtimeError('markdown-parse-failed', 'Markdown 无法解析，已保留源码');
    }
  }
  function setReadOnly(readOnly: boolean, preview?: true) {
    const current = runtimeDocument.config;
    if (!current) return;
    if (readOnly !== current.readOnly || preview !== current.preview) {
      let sourceFallback = false;
      if (readOnly && runtimeDocument.mode === 'source' && !isYaohuoTopic(current)) {
        // Preview the source without changing its mode or replacing its undo history.
        try {
          runtimeDocument.project('rich', () => replaceRichMarkdownDocument(editorRef.current, getSourceMarkdown()));
        } catch {
          sourceFallback = true;
          runtimeError('markdown-parse-failed', '预览无法解析，已保留源码');
        }
      }
      runtimeDocument.readOnlyChanged(readOnly, preview, sourceFallback);
    }
    syncEditability();
  }
  function resetMarkdown() {
    sourceStateHandoff = null;
    markdownAnalysis = null;
    sourceMarkdown = null;
    richMarkdown = null;
  }
  function installQueued(resetTools: () => void) {
    const state = runtimeDocument.state;
    if (state.kind !== 'queued') return;
    const { next } = state;
    const current = editorRef.current;
    if (!current || current.isDestroyed || Boolean(current.schema.nodes.yaohuoVideo) !== (next.site === 'yaohuo'))
      return;
    const previous = runtimeDocument.config;
    try {
      runtimeDocument.installing(next);
      resetMarkdown();
      resetTools();
      applyTheme(next.theme);
      // An empty state retires the previous document's history and NodeView requests, even for identical text.
      if (previous) {
        const { schema, plugins } = current.state;
        current.view.updateState(RichEditorState.create({ schema, plugins }));
      }
      setExpressionConfig(current, next);
      if (next.mode === 'rich' || (next.readOnly && !isYaohuoTopic(next)))
        replaceRichMarkdownDocument(current, next.markdown);
      const existingSource = sourceView;
      const sourceState = existingSource?.state;
      if (existingSource && previous && previous.documentEpoch !== next.documentEpoch)
        ensureSourceView(next.markdown, true);
      else if (next.mode === 'source' || existingSource) setSource(next.markdown);
      // A document replacement already updates content attributes. An identical draft may still need the new label.
      if (existingSource && existingSource.state === sourceState && previous?.intentKind !== next.intentKind) {
        existingSource.dispatch({});
      }
      syncEditability(!next.readOnly);
    } catch {
      runtimeDocument.installationFailed();
      runtimeError('document-init-failed', '编辑器无法加载这份草稿');
      return;
    }
    runtimeDocument.installed();
    postMessage('READY', { documentEpoch: next.documentEpoch ?? 0, revision: 0 });
    postState();
  }

  return {
    draft,
    source: () => sourceView,
    focusPane,
    blurPanes,
    insertAtSelection,
    installQueued,
    changeMode,
    setReadOnly,
    scheduleSignals,
    cancelSignals,
    theme(theme: RuntimeTheme) {
      applyTheme(theme);
      sourceView?.requestMeasure();
    },
    history(command: 'undo' | 'redo') {
      if (!runtimeDocument.editableConfig) return;
      if (runtimeDocument.mode === 'rich') editorRef.current?.commands[command]();
      else if (sourceView) (command === 'undo' ? undo : redo)(sourceView);
    },
    subscribeSource(listener: () => void) {
      sourceListener = listener;
      return () => {
        sourceListener = undefined;
      };
    },
    resume() {
      if (sourceStateHandoff) ensureSourceView();
    },
    detach() {
      const view = sourceView;
      sourceView = null;
      if (view && runtimeDocument.initialized) sourceStateHandoff = view.state;
      view?.destroy();
    },
    destroy() {
      resetMarkdown();
      editorRef.current?.destroy();
      sourceView?.destroy();
      sourceView = null;
    }
  };
}
