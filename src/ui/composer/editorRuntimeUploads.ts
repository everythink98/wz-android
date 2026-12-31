import type { EditorState } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { closeHistory } from '@tiptap/pm/history';
import { isTopicReplyIntent } from '@/domain/forum/structuredComposer';
import type { EditorRuntimeDocument } from './editorRuntimeDocument';
import type { EditorPanes } from './editorRuntimePanes';
import { postMessage, type EditorCommand, type RuntimeError } from './editorRuntimeBridge';
import {
  sourceKeyboardPolicyEffect,
  imageUploadKey,
  createUploadPlaceholder,
  uploadTarget,
  insertionRange,
  sourceUploadEffect,
  sourceUploadField,
  ensureTextSelectionAfterBlock
} from './markdownComposerEditors';
import { insertYaohuoRich, yaohuoSourceRange, yaohuoLineBreaksField, yaohuoSourceChange } from './yaohuoUbbEditors';

type UploadCommand = Extract<EditorCommand, { name: 'begin-image-upload' | 'finish-image-upload' | 'upload-feedback' }>;
function sourceUploadText(state: EditorState, from: number, to: number) {
  return state.field(yaohuoLineBreaksField, false) ? yaohuoSourceRange(state, from, to) : state.sliceDoc(from, to);
}

export function createEditorUploads(
  runtimeDocument: EditorRuntimeDocument,
  panes: Pick<EditorPanes, 'source' | 'draft'>,
  runtimeError: RuntimeError
) {
  let keyboard: { id: string; element: HTMLElement; policy: string | null } | null = null;
  let uploadSequence = 0;
  function restoreImageKeyboardPolicy(id?: string) {
    const owner = keyboard;
    if (!owner || (id !== undefined && owner.id !== id)) return;
    keyboard = null;
    const source = panes.source();
    if (source?.contentDOM === owner.element) source.dispatch({ effects: sourceKeyboardPolicyEffect.of(owner.policy) });
    else if (owner.policy === null) owner.element.removeAttribute('virtualkeyboardpolicy');
    else owner.element.setAttribute('virtualkeyboardpolicy', owner.policy);
  }

  function pendingUpload(pane = panes.draft.input()) {
    return pane?.mode === 'rich'
      ? imageUploadKey.getState(pane.editor.state)
      : pane?.source.state.field(sourceUploadField);
  }

  function beginImageUpload(id: string, visible = true) {
    if (!runtimeDocument.editableConfig) return false;
    const pane = panes.draft.input();
    if (!pane) return false;
    const held = pendingUpload(pane);
    if (held && (!visible || held.id !== id || held.placeholder)) return false;
    const input = pane.element;
    if (!visible) {
      // Chromium's gesture tail may show IME for an input that stayed focused
      // after Back. Hold its current keyboard state until native handoff ends.
      keyboard = { id, element: input, policy: input.getAttribute('virtualkeyboardpolicy') };
      if (pane.mode === 'rich') input.setAttribute('virtualkeyboardpolicy', 'manual');
    }
    try {
      if (visible) {
        input.blur();
        restoreImageKeyboardPolicy(id);
      }
      // Blur can synchronously commit an edit. Keep the first slice and its newly mapped coordinates.
      const pending = held && pendingUpload();
      if (held && pending?.id !== id) return false;
      const placeholder = visible
        ? createUploadPlaceholder(isTopicReplyIntent(runtimeDocument.config?.intentKind))
        : undefined;
      // The hidden anchor maps through IME edits without content/selection writes.
      // Only the host's acknowledged activation may blur and render its widget.
      if (pane.mode === 'rich') {
        const { editor } = pane;
        const { from, to } = pending ?? insertionRange(editor.state.selection);
        const original = pending?.original ?? editor.state.doc.slice(from, to, true);
        editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, { id, from, to, original, placeholder }));
      } else {
        const { source } = pane;
        const { from, to } = pending ?? source.state.selection.main;
        const original = pending?.original ?? sourceUploadText(source.state, from, to);
        source.dispatch({
          effects: [
            sourceUploadEffect.of({ id, from, to, original, placeholder }),
            ...(!visible ? [sourceKeyboardPolicyEffect.of('manual')] : [])
          ]
        });
      }
    } catch (error) {
      restoreImageKeyboardPolicy(id);
      throw error;
    }
    return true;
  }

  function finishImageUpload(id: string, markdown?: string) {
    const pane = panes.draft.input();
    if (!pane) return false;
    const pending = pendingUpload(pane);
    if (pending?.id !== id) return false;
    restoreImageKeyboardPolicy(id);
    if (pane.mode === 'rich') {
      const { editor } = pane;
      if (markdown) {
        try {
          const range = uploadTarget(pending, editor.state.doc.slice(pending.from, pending.to, true));
          if (editor.schema.nodes.yaohuoVideo) {
            editor.view.dispatch(closeHistory(editor.state.tr));
            insertYaohuoRich(editor, markdown, range);
          } else {
            const applied = editor
              .chain()
              .insertContentAt(range, markdown, { contentType: 'markdown' })
              .command(({ tr }) => {
                closeHistory(tr).setMeta(imageUploadKey, null);
                return true;
              })
              .run();
            if (!applied) return false;
            ensureTextSelectionAfterBlock(editor);
          }
        } finally {
          // Subsequent typing must also be a separate undo step.
          editor.view.dispatch(closeHistory(editor.state.tr).setMeta(imageUploadKey, null));
        }
      } else editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, null));
    } else {
      const { source } = pane;
      if (!markdown) {
        source.dispatch({ effects: sourceUploadEffect.of(null) });
        return true;
      }
      const previous = source.state.doc;
      const { from, to } = uploadTarget(pending, sourceUploadText(source.state, pending.from, pending.to));
      const ubb = source.state.field(yaohuoLineBreaksField, false)
        ? yaohuoSourceChange(source.state, from, to, markdown)
        : undefined;
      const changes = ubb?.changes ?? { from, to, insert: source.state.toText(markdown) };
      source.dispatch({
        effects: ubb ? [sourceUploadEffect.of(null), ubb.effects] : sourceUploadEffect.of(null),
        changes,
        selection: { anchor: from + changes.insert.length },
        annotations: isolateHistory.of('full')
      });
      if (source.state.doc === previous) {
        source.dispatch({ effects: sourceUploadEffect.of(null) });
        return false;
      }
    }
    return true;
  }

  const uploadImage = async (kind: 'image' | 'video' = 'image') => {
    const documentGeneration = runtimeDocument.generation;
    const isCurrentDocument = () => runtimeDocument.generation === documentGeneration;
    const uploadId = `reply-upload-${documentGeneration}-${++uploadSequence}`;
    if (!beginImageUpload(uploadId, false)) return;
    try {
      await runtimeDocument.requestHostAction(
        runtimeDocument.config,
        kind === 'video' ? 'upload-video' : 'upload-image',
        { uploadId }
      );
    } catch (error) {
      if (isCurrentDocument())
        runtimeError('image-upload-failed', error instanceof Error ? error.message : '媒体上传失败');
    } finally {
      if (isCurrentDocument()) {
        finishImageUpload(uploadId);
      }
    }
  };

  function command(command: UploadCommand) {
    if (command.name === 'upload-feedback') {
      const current = runtimeDocument.config;
      if (!current || command.documentEpoch !== (current.documentEpoch ?? 0)) return;
      const pending = pendingUpload();
      if (!pending?.placeholder || pending.id !== command.uploadId) return;
      pending.placeholder.update?.({
        label: command.label,
        fraction: command.fraction,
        cancel: command.cancelable
          ? () => runtimeDocument.requestHostAction(current, 'cancel-upload', { uploadId: pending.id })
          : undefined
      });
      return;
    }
    const { documentEpoch, uploadId, name } = command;
    const reply = (accepted: boolean) =>
      postMessage('UPLOAD_COMMAND_RESULT', { documentEpoch, uploadId, command: name, accepted });
    if (documentEpoch !== (runtimeDocument.config?.documentEpoch ?? 0)) return reply(false);
    if (command.name === 'finish-image-upload' && command.markdown) {
      const { generation, mode } = runtimeDocument;
      const input = panes.draft.input();
      if (!input) return reply(false);
      return input.after(
        () =>
          runtimeDocument.generation === generation &&
          runtimeDocument.mode === mode &&
          !!runtimeDocument.editableConfig &&
          pendingUpload()?.id === uploadId,
        () => reply(finishImageUpload(uploadId, command.markdown)),
        () => reply(false)
      );
    }
    try {
      reply(name === 'begin-image-upload' ? beginImageUpload(uploadId) : finishImageUpload(uploadId));
    } catch {
      reply(false);
    }
  }
  function cancel() {
    restoreImageKeyboardPolicy();
    const pending = pendingUpload();
    if (pending) finishImageUpload(pending.id);
  }
  return { pending: pendingUpload, start: uploadImage, command, cancel };
}
