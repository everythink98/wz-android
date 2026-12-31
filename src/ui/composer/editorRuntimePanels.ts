import { useState, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { postMessage, type RuntimeError } from './editorRuntimeBridge';
import type { EditorRuntimeDocument } from './editorRuntimeDocument';
import type { EditorPanes } from './editorRuntimePanes';
import type { ComposerInitPayload as RuntimeConfig, ComposerToolbarState } from './structuredComposerBridge';

type Builder = NonNullable<ComposerToolbarState['builder']>;
type PanelRequest = Readonly<{ target: Builder; generation: number; key: number; initial?: Record<string, unknown> }>;
type PanelSnapshot = Readonly<{ active?: PanelRequest; pending?: PanelRequest; expressionsOpened: boolean }>;

function createEditorRuntimePanels(publish: (next: PanelSnapshot) => void) {
  let snapshot: PanelSnapshot = { expressionsOpened: false };
  let sequence = 0;
  function update(active?: PanelRequest, pending?: PanelRequest, expressionsOpened = snapshot.expressionsOpened) {
    if (snapshot.active === active && snapshot.pending === pending && snapshot.expressionsOpened === expressionsOpened)
      return;
    snapshot = { active, pending, expressionsOpened };
    publish(snapshot);
  }
  return {
    get snapshot() {
      return snapshot;
    },
    begin(target: Builder, generation: number, initial?: Record<string, unknown>) {
      if (snapshot.pending) return;
      // Capture selection before the host dismisses the IME. Reopening the same tool starts a new form.
      const request = { target, generation, initial, key: ++sequence };
      update(snapshot.active, request);
      return request;
    },
    settle(request: PanelRequest, generation: number, show: boolean) {
      if (snapshot.pending !== request || request.generation !== generation) return false;
      const active = show ? request : snapshot.active;
      update(
        active,
        undefined,
        snapshot.expressionsOpened || active?.target === 'emoji' || active?.target === 'stickers'
      );
      return true;
    },
    cancelPending: () => update(snapshot.active),
    close: () => update(),
    reset: () => update(undefined, undefined, false)
  };
}

export function useEditorPanels(
  config: RuntimeConfig | null,
  topicEditor: boolean,
  runtimeDocument: EditorRuntimeDocument,
  panes: Pick<EditorPanes, 'focusPane' | 'blurPanes'>,
  runtimeError: RuntimeError
) {
  const [{ active, pending: panelPending, expressionsOpened }, setPanelSnapshot] = useState<PanelSnapshot>({
    expressionsOpened: false
  });
  const builder = active?.target ?? null;
  const [runtimePanels] = useState(() => createEditorRuntimePanels(setPanelSnapshot));
  const closeBuilder = runtimePanels.close;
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
  const panelLayout = expandedPanel ? 'form' : expressionPanel ? 'expression' : undefined;
  useEffect(() => {
    // begin() announces the pending panel synchronously before the keyboard moves.
    if (panelPending) return;
    postMessage('PANEL_CHANGED', {
      documentEpoch: config?.documentEpoch ?? 0,
      open: builder !== null,
      layout: panelLayout
    });
  }, [builder, config?.documentEpoch, panelLayout, panelPending]);
  useEffect(() => {
    if (!builder || expandedPanel || (!topicEditor && !yaohuoReply && !expressionPanel)) return;
    const closePanel = (event: FocusEvent) => {
      if ((event.target as HTMLElement)?.closest('.ProseMirror, .cm-content')) closeBuilder();
    };
    document.addEventListener('focusin', closePanel);
    return () => document.removeEventListener('focusin', closePanel);
  }, [builder, closeBuilder, expandedPanel, expressionPanel, topicEditor, yaohuoReply]);
  const showBuilder = (next: Builder, initial?: Record<string, unknown>) => {
    const current = runtimeDocument.editableConfig;
    if (!current) return;
    const request = runtimePanels.begin(next, runtimeDocument.generation, initial);
    if (!request) return;
    // Keep Topic metadata folded before the host starts hiding the keyboard.
    postMessage('PANEL_CHANGED', {
      documentEpoch: current.documentEpoch ?? 0,
      open: true,
      layout: panelLayout
    });
    void runtimeDocument.requestHostAction(current, 'prepare-panel').then(
      () => {
        const show = !!runtimeDocument.editableConfig;
        if (!runtimePanels.settle(request, runtimeDocument.generation, show) || !show) return;
        panes.blurPanes();
      },
      (error: unknown) => {
        if (!runtimePanels.settle(request, runtimeDocument.generation, false)) return;
        runtimeError('panel-open-failed', error instanceof Error ? error.message : '无法打开编辑工具');
      }
    );
  };

  const returnToEditor = () => {
    postMessage('RETURN_TO_EDITOR', { documentEpoch: runtimeDocument.config?.documentEpoch ?? 0 });
    flushSync(closeBuilder);
    panes.focusPane();
  };
  return {
    runtimePanels,
    builder,
    active,
    expressionsOpened,
    yaohuoReply,
    expandedPanel,
    expressionPanel,
    showBuilder,
    returnToEditor
  };
}
