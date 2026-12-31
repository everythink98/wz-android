import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import './editorRuntime.less';
import {
  type ComposerInitPayload as RuntimeConfig,
  type ComposerToolbarAction,
  type ComposerHostMessage,
  linuxDoPollCapabilitiesSchema
} from './structuredComposerBridge';
import { useState, useCallback, useEffect } from 'react';
import {
  createEditorRuntimeDocument,
  type EditorRuntimeDocumentState,
  type EditorRuntimeDocument,
  editorRuntimeDocumentSite
} from './editorRuntimeDocument';
import {
  type ComposerMode,
  generateNodeSeekPendingPollId,
  normalizePendingNodeSeekPoll,
  nodeSeekPendingPollToken
} from '@/domain/forum/structuredComposer';
import { flushSync } from 'react-dom';
import { EditorContent } from '@tiptap/react';
import { postMessage, useEditorBridge } from './editorRuntimeBridge';
import { useEditorPanes, isTopicDocument, isYaohuoTopic, useEditorTools } from './editorRuntimePanes';
import { createEditorUploads } from './editorRuntimeUploads';
import { useEditorPanels } from './editorRuntimePanels';
import { LinuxDoPollPanel } from './LinuxDoPollPanel';
import { NodeSeekPollPanel, type NodeSeekPollForm } from './NodeSeekPollPanel';
import { NodeSeekStardustPanel, stardustCardFromForm } from './NodeSeekStardustPanel';
import { useEditorCatalog } from './editorRuntimeCatalogs';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import { YaohuoTopicPreview } from './YaohuoTopicPreview';
import {
  type YaohuoPanelRequest,
  YaohuoMediaPanel,
  YaohuoEmojiPanel,
  YaohuoFacePanel,
  YaohuoMentionPanel,
  YaohuoToolsPanel
} from './yaohuoUbbPanels';
import { EditorButton, EditorLinkForm } from './tiptapUi';
import { createRoot } from 'react-dom/client';
import { currentAtom, insertBlockContent, discourseDateMarkup, setExpressionConfig } from './markdownComposerEditors';
import { markdownFormatting } from './editorRuntimeFormatting';
import { useYaohuoEmojiPreviews, yaohuoSelection } from './editorRuntimeYaohuo';
import { EditorExpressions } from './EditorExpressions';
import {
  type ToolbarState,
  EMPTY_TOOLBAR_STATE,
  MarkdownToolbar,
  EditorIcon,
  TableContextMenu,
  BuilderPanel
} from './markdownComposerPanels';
const linuxDoBodyTools = [
  { label: 'Details', block: '[details="详情"]\n在这里输入内容\n[/details]' },
  { label: 'Spoiler', block: '[spoiler]\n在这里输入隐藏内容\n[/spoiler]' },
  { label: '脚注', block: '正文[^1]\n\n[^1]: 脚注内容' },
  { label: '日期/时间', inline: discourseDateMarkup },
  { label: '公式', block: '$$\nE = mc^2\n$$' },
  { label: 'ToC', block: '[toc]' },
  { label: '滚动内容', block: '[wrap=scroll]\n滚动内容\n[/wrap]' },
  { label: 'Mermaid', block: '```mermaid\ngraph TD\n  A --> B\n```' },
  { label: 'Build Chart', block: '```chart\ntype: bar\nlabels: [A, B]\nseries: [1, 2]\n```' },
  { label: 'Graphviz', block: '```graphviz\ndigraph G { A -> B }\n```' },
  { label: '硬换行', hardBreak: '\\\n' }
] as const;
function initialRuntimeSite(): RuntimeConfig['site'] | undefined {
  const site = document.getElementById('root')?.dataset.site;
  return site === 'yaohuo' || site === 'linuxdo' || site === 'nodeseek' ? site : undefined;
}

export function ComposerEditorRuntime() {
  const [documentState, setDocumentState] = useState<EditorRuntimeDocumentState>(() => ({
    kind: 'empty',
    site: initialRuntimeSite()
  }));
  const [runtimeDocument] = useState(() =>
    createEditorRuntimeDocument(
      editorRuntimeDocumentSite(documentState),
      (request) => postMessage('REQUEST_HOST_ACTION', request),
      setDocumentState
    )
  );
  if (documentState.kind === 'destroyed') return null;
  return <ActiveComposerEditorRuntime documentState={documentState} runtimeDocument={runtimeDocument} />;
}

function ActiveComposerEditorRuntime({
  documentState,
  runtimeDocument
}: {
  documentState: Exclude<EditorRuntimeDocumentState, { kind: 'destroyed' }>;
  runtimeDocument: EditorRuntimeDocument;
}) {
  const config = documentState.kind === 'ready' ? documentState.config : null;
  const yaohuoSchema = editorRuntimeDocumentSite(documentState) === 'yaohuo';
  const mode = config?.mode ?? 'rich';
  const topicEditor = isTopicDocument(config);
  const yaohuoTopic = config && isYaohuoTopic(config);
  const yaohuoPreview = yaohuoTopic && config.readOnly && config.preview;
  const sourceFallback = documentState.kind === 'ready' && documentState.sourceFallback;
  const showRich = !yaohuoPreview && (mode === 'rich' || (!yaohuoTopic && config?.readOnly && !sourceFallback));
  const showSource = !yaohuoPreview && !showRich;
  const runtimeError = useCallback(
    (code: string, message: string) => {
      postMessage('ERROR', {
        code,
        message: message.slice(0, 300),
        revision: runtimeDocument.revision,
        documentEpoch: runtimeDocument.config?.documentEpoch ?? 0
      });
    },
    [runtimeDocument]
  );
  const emojiPreviews = useYaohuoEmojiPreviews(runtimeDocument);
  const { editor, panes, sourceHostRef } = useEditorPanes(
    runtimeDocument,
    yaohuoSchema,
    emojiPreviews.matches,
    runtimeError
  );
  const {
    runtimePanels,
    active,
    builder,
    expressionsOpened,
    yaohuoReply,
    expandedPanel,
    expressionPanel,
    showBuilder,
    returnToEditor
  } = useEditorPanels(config, topicEditor, runtimeDocument, panes, runtimeError);
  const closeBuilder = runtimePanels.close;
  const { insertAtSelection } = panes;
  const [pollCapabilitiesSnapshot, pollCapabilities] = useEditorCatalog<LinuxDoPollCapabilities | null>(null, 'clear');
  const [{ value: templates, busy: templateBusy, error: templateError }, templateCatalog] = useEditorCatalog<
    LinuxDoTemplate[]
  >([], 'retain');
  const [uploads] = useState(() => createEditorUploads(runtimeDocument, panes, runtimeError));
  const { toolHistory, imageBusy } = useEditorTools(
    panes,
    editor,
    mode,
    builder === 'more' || builder === 'yaohuo-tools'
  );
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

  function changeMode(nextMode: ComposerMode) {
    runtimePanels.cancelPending();
    if (!runtimeDocument.editableConfig) return;
    flushSync(closeBuilder);
    panes.changeMode(nextMode, !!uploads.pending());
  }
  const clearEditorOperations = useCallback(() => {
    panes.cancelSignals();
    runtimePanels.cancelPending();
    uploads.cancel();
    pollCapabilities.retire();
    templateCatalog.retire();
  }, [panes, runtimePanels, uploads, pollCapabilities, templateCatalog]);

  const resetTools = useCallback(() => {
    runtimePanels.reset();
    templateCatalog.reset();
    pollCapabilities.reset();
  }, [runtimePanels, templateCatalog, pollCapabilities]);

  const previewTopic = () => {
    closeBuilder();
    const generation = runtimeDocument.generation;
    void runtimeDocument.requestHostAction(runtimeDocument.config, 'preview-topic').catch((error) => {
      if (runtimeDocument.generation !== generation) return;
      runtimeError('topic-action-failed', error instanceof Error ? error.message : '无法打开编辑选项');
    });
  };

  const { insertSourceBlock, applyLink, format } = markdownFormatting(runtimeDocument, panes, builder, expandedPanel);
  const selectedAttrs = (type: string) =>
    runtimeDocument.mode === 'rich' ? currentAtom(editor, type)?.attrs : undefined;
  const insertNodeSeekSourceBlock = (markdown: string) => {
    if (!insertSourceBlock(markdown)) throw new Error('请将光标移到投票占位符外，或选中整个占位符后重试');
  };

  function saveNodeSeekPoll(fields: NodeSeekPollForm) {
    const selected = selectedAttrs('pendingNodeSeekPoll');
    const poll = normalizePendingNodeSeekPoll({
      ...fields,
      localId: String(selected?.localId || generateNodeSeekPendingPollId()),
      ...(selected?.remoteId ? { remoteId: String(selected.remoteId) } : {})
    });
    if (runtimeDocument.mode === 'source') insertNodeSeekSourceBlock(nodeSeekPendingPollToken(poll.localId));
    else if (editor)
      insertBlockContent(editor, 'pendingNodeSeekPoll', { ...poll, options: JSON.stringify(poll.options) });
    runtimeDocument.pendingPolls.set(poll.localId, poll);
    returnToEditor();
  }
  const loadLinuxDoPollCapabilities = () => {
    if (pollCapabilities.pending) return;
    const request = runtimeDocument.requestHostAction(runtimeDocument.config, 'load-linuxdo-poll-capabilities');
    void pollCapabilities.load(
      request,
      (result) => {
        const parsed = linuxDoPollCapabilitiesSchema.safeParse(result);
        if (!parsed.success) throw new Error('原站投票配置格式不正确');
        return parsed.data;
      },
      '用户组加载失败'
    );
  };

  const insertPrivate = (tool: (typeof linuxDoBodyTools)[number]) => {
    if ('block' in tool) {
      if (runtimeDocument.mode === 'source') insertSourceBlock(tool.block);
      else insertAtSelection(tool.block);
    } else if ('inline' in tool) insertAtSelection(tool.inline());
    else if (runtimeDocument.mode === 'rich') editor?.chain().focus().setHardBreak().run();
    else insertAtSelection(tool.hardBreak);
    closeBuilder();
  };

  const loadTemplates = () => {
    const request = runtimeDocument.requestHostAction(runtimeDocument.config, 'load-linuxdo-templates');
    return templateCatalog.load(
      request,
      (result) => {
        const data = result as { templates?: LinuxDoTemplate[] };
        return Array.isArray(data?.templates) ? data.templates : [];
      },
      '模板读取失败'
    );
  };

  const insertTemplate = (template: LinuxDoTemplate) => {
    if (!template.content) {
      templateCatalog.reportError('模板没有返回正文');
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
        if (panel.active?.target === 'yaohuo-face' && runtimePanels.snapshot === panel) closeBuilder();
      }
      return result;
    },
    [emojiPreviews, runtimeDocument, runtimePanels, closeBuilder]
  );
  const { transformYaohuoSelection, mentionIds, insertYaohuoMention } = yaohuoSelection(panes.draft, returnToEditor);
  function runToolbarAction(action: ComposerToolbarAction, documentEpoch?: number) {
    const current = runtimeDocument.editableConfig;
    if (!current || (documentEpoch !== undefined && documentEpoch !== (current.documentEpoch ?? 0))) return;
    const isTopic = isTopicDocument(current);
    if (current.site === 'yaohuo') {
      if (action === 'upload-image' && !uploads.pending()) showBuilder('yaohuo-image');
      else if (action === 'upload-video' && !uploads.pending() && current.intentKind !== 'private-message')
        showBuilder('yaohuo-video');
      else if (action === 'emoji') showBuilder('yaohuo-emoji');
      else if (action === 'yaohuo-face') showBuilder('yaohuo-face');
      else if (action === 'mention' && !isTopic && current.intentKind !== 'private-message')
        showBuilder('yaohuo-mention');
      else if (action === 'format' || action === 'more' || action === 'link') showBuilder('yaohuo-tools');
      else if (action === 'toggle-mode') changeMode(runtimeDocument.mode === 'rich' ? 'source' : 'rich');
      else if (action === 'focus-editor') returnToEditor();
      return;
    }
    switch (action) {
      case 'emoji':
        showBuilder(current.site === 'linuxdo' ? 'emoji' : 'stickers');
        break;
      case 'upload-image':
        void uploads.start();
        break;
      case 'link':
        showBuilder('link');
        break;
      case 'poll':
        if (current.site === 'linuxdo') {
          showBuilder('linuxdo-poll', selectedAttrs('forumPrivateBlock'));
          loadLinuxDoPollCapabilities();
        } else if (current.intentKind !== 'private-message')
          showBuilder('nodeseek-poll', selectedAttrs('pendingNodeSeekPoll'));
        break;
      case 'stardust':
        if (current.site === 'nodeseek' && current.intentKind !== 'private-message')
          showBuilder('stardust', selectedAttrs('nodeSeekStardust'));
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
      default:
        return format(action);
    }
  }

  function handleHostMessage(message: ComposerHostMessage) {
    if (message.type === 'INIT') {
      if (!runtimeDocument.queue(message.payload)) return;
      clearEditorOperations();
      panes.installQueued(resetTools);
      return;
    }
    if (message.type === 'DESTROY') {
      const panelWasOpen = runtimePanels.snapshot.active || runtimePanels.snapshot.pending;
      const epoch = runtimeDocument.config?.documentEpoch ?? 0;
      runtimeDocument.destroyed();
      clearEditorOperations();
      if (panelWasOpen) postMessage('PANEL_CHANGED', { documentEpoch: epoch, open: false });
      panes.destroy();
      return;
    }
    if (message.type === 'REQUEST_SNAPSHOT') return runtimeDocument.requestSnapshot(panes.draft, message.payload);
    if (!runtimeDocument.initialized) return;
    if (message.type === 'SET_THEME') {
      panes.theme(message.payload);
      return;
    }
    if (message.type === 'SET_MODE') {
      changeMode(message.payload.mode);
      return;
    }
    if (message.type === 'SET_NODESEEK_MEMBER') {
      runtimeDocument.nodeSeekMemberChanged(message.payload.documentEpoch, message.payload.memberId);
      return;
    }
    if (message.type === 'SET_YAOHUO_FACE') {
      runtimeDocument.yaohuoFaceChanged(message.payload.face, message.payload.documentEpoch);
      return;
    }
    if (message.type === 'RELEASE_SUBMISSION') return runtimeDocument.releaseSubmission(panes.draft, message.payload);
    if (message.type === 'SET_READ_ONLY') {
      panes.setReadOnly(message.payload.readOnly, message.payload.preview);
      if (message.payload.readOnly) {
        closeBuilder();
        panes.blurPanes();
      }
      return;
    }
    if (message.type === 'REQUEST_EDIT_RECOVERY') return runtimeDocument.recoverEdit(panes.draft, message.payload);
    const command = message.payload;
    if (command.name === 'toolbar-action') {
      runToolbarAction(command.action, command.documentEpoch);
      return;
    }
    if (command.name === 'set-discourse-emoji') {
      const currentConfig = runtimeDocument.config;
      if (!currentConfig || currentConfig.site !== 'linuxdo') return;
      const nextConfig = runtimeDocument.emojiChanged(command.discourseEmoji);
      setExpressionConfig(panes.draft.rich(), nextConfig);
    } else if (command.name === 'insert-markdown') {
      if (runtimeDocument.editableConfig) insertAtSelection(command.markdown, false);
    } else if (
      command.name === 'upload-feedback' ||
      command.name === 'begin-image-upload' ||
      command.name === 'finish-image-upload'
    ) {
      uploads.command(command);
    } else if (command.name === 'focus') {
      if (runtimeDocument.editableConfig) panes.focusPane();
    } else if (command.name === 'blur') {
      closeBuilder();
      panes.blurPanes();
    } else if (command.name === 'undo' || command.name === 'redo') {
      panes.history(command.name);
    } else if (command.name === 'host-action-result') {
      runtimeDocument.settleHostAction(command.requestId, command.result, command.error);
    }
  }
  useEditorBridge(!!editor, handleHostMessage, runtimeError);
  useEffect(() => {
    panes.resume();
    return () => {
      runtimeDocument.retireRequests();
      clearEditorOperations();
      panes.detach();
    };
  }, [panes, clearEditorOperations, runtimeDocument]);
  useEffect(() => {
    panes.installQueued(resetTools);
  }, [documentState, editor, panes, resetTools]);

  return (
    <main
      className={`runtime${topicEditor ? ' topic-runtime' : ''}${yaohuoReply ? ' yaohuo-reply-runtime' : ''}${expandedPanel ? ' form-open' : ''}${expressionPanel && !yaohuoReply ? ' expression-open' : ''}`}
    >
      <div className={showRich ? 'editor-pane active' : 'editor-pane'} aria-hidden={expandedPanel || !showRich}>
        <EditorContent className="editor-content" editor={editor} />
        {editor && mode === 'rich' && !config?.readOnly && !builder ? <TableContextMenu editor={editor} /> : null}
      </div>
      <div
        ref={sourceHostRef}
        className={showSource ? 'source-pane active' : 'source-pane'}
        aria-hidden={expandedPanel || !showSource}
      />
      {yaohuoPreview ? (
        <YaohuoTopicPreview key={config.documentEpoch} read={panes.draft.readMarkdown} lookup={emojiPreviews.matches} />
      ) : null}
      {!config ? <div className="loading">正在初始化编辑器…</div> : null}

      {editor && config ? (
        <MarkdownToolbar
          editor={editor}
          open={builder === 'format'}
          rich={mode === 'rich'}
          site={config.site}
          privateMessage={config.intentKind === 'private-message'}
          onAction={runToolbarAction}
          onChange={publishToolbarState}
          onClose={returnToEditor}
        />
      ) : null}
      {builder === 'more' ? (
        <BuilderPanel title="更多编辑工具" onClose={returnToEditor}>
          <div className="topic-more-tools">
            <EditorButton
              aria-label={mode === 'rich' ? '切换到源码' : '切换到富文本'}
              onClick={() => changeMode(mode === 'rich' ? 'source' : 'rich')}
            >
              <EditorIcon name={mode === 'rich' ? 'code' : 'type'} />
              {mode === 'rich' ? '源码' : '富文本'}
            </EditorButton>
            <EditorButton onClick={previewTopic}>
              <EditorIcon name="eye" />
              预览
            </EditorButton>
            <EditorButton
              disabled={!toolHistory?.canUndo}
              onClick={() => {
                panes.history('undo');
              }}
            >
              <EditorIcon name="undo" />
              撤销
            </EditorButton>
            <EditorButton
              disabled={!toolHistory?.canRedo}
              onClick={() => {
                panes.history('redo');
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
          onClose={closeBuilder}
        >
          <YaohuoMediaPanel
            key={builder}
            kind={builder === 'yaohuo-video' ? 'video' : 'image'}
            insert={transformYaohuoSelection}
            upload={() => {
              const kind = builder === 'yaohuo-video' ? 'video' : 'image';
              closeBuilder();
              void uploads.start(kind);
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
        <BuilderPanel expanded={expandedPanel} title="提及用户" onClose={closeBuilder}>
          <YaohuoMentionPanel request={requestYaohuoPanel} insert={insertYaohuoMention} getRaw={mentionIds} />
        </BuilderPanel>
      ) : null}
      {builder === 'yaohuo-tools' ? (
        <BuilderPanel expanded={expandedPanel} title="UBB 工具" onClose={closeBuilder}>
          <YaohuoToolsPanel
            topic={topicEditor}
            transform={transformYaohuoSelection}
            undo={toolHistory?.canUndo ? () => panes.history('undo') : undefined}
            redo={toolHistory?.canRedo ? () => panes.history('redo') : undefined}
          />
        </BuilderPanel>
      ) : null}

      {builder === 'link' ? (
        <BuilderPanel expanded title="链接设置" onClose={closeBuilder}>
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
        <NodeSeekPollPanel
          key={active?.key}
          initial={active?.initial}
          onSave={saveNodeSeekPoll}
          onClose={closeBuilder}
        />
      ) : null}
      {builder === 'stardust' ? (
        <NodeSeekStardustPanel
          key={active?.key}
          initial={active?.initial}
          memberId={config?.nodeSeekMemberId}
          onClose={closeBuilder}
          onSave={(form) => {
            const attrs = stardustCardFromForm(form, runtimeDocument.config?.nodeSeekMemberId);
            if (runtimeDocument.mode === 'source') insertNodeSeekSourceBlock(attrs.rawMarker);
            else if (editor) insertBlockContent(editor, 'nodeSeekStardust', attrs);
            returnToEditor();
          }}
        />
      ) : null}
      {builder === 'linuxdo-poll' ? (
        <LinuxDoPollPanel
          key={active?.key}
          initial={active?.initial}
          snapshot={pollCapabilitiesSnapshot}
          onRetry={loadLinuxDoPollCapabilities}
          onClose={closeBuilder}
          onSave={(raw) => {
            if (runtimeDocument.mode === 'source') insertSourceBlock(raw);
            else if (editor) insertBlockContent(editor, 'forumPrivateBlock', { kind: 'linuxdo-poll', raw });
            returnToEditor();
          }}
        />
      ) : null}

      {builder === 'private' ? (
        <BuilderPanel title="LinuxDo 正文工具" onClose={closeBuilder}>
          <div className="tool-grid">
            {linuxDoBodyTools.map((tool) => (
              <EditorButton type="button" key={tool.label} onClick={() => insertPrivate(tool)}>
                {tool.label}
              </EditorButton>
            ))}
          </div>
        </BuilderPanel>
      ) : null}

      {builder === 'templates' ? (
        <BuilderPanel title="动态模板" onClose={closeBuilder}>
          {templateBusy ? <p>正在读取模板…</p> : null}
          {!templateBusy && templateError ? (
            <div className="inline-retry" role="alert">
              <span className="error">{templateError}</span>
              <EditorButton type="button" onClick={() => void loadTemplates()}>
                重试
              </EditorButton>
            </div>
          ) : null}
          {!templateBusy && !templates.length && !templateError ? <p>没有可用模板</p> : null}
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

      <EditorExpressions
        config={config}
        builder={builder}
        opened={expressionsOpened}
        closeBuilder={closeBuilder}
        panes={panes}
      />
    </main>
  );
}

const mount = document.getElementById('root');

if (mount) createRoot(mount).render(<ComposerEditorRuntime />);
