import { useEffect } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import {
  composerHostMessageSchema,
  type ComposerEditorMessage,
  type ComposerHostMessage
} from './structuredComposerBridge';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (value: string) => void };
  }
}
export type EditorCommand = Extract<ComposerHostMessage, { type: 'COMMAND' }>['payload'];
export type RuntimeError = (code: string, message: string) => void;

export function postMessage<T extends ComposerEditorMessage['type']>(
  type: T,
  payload: Extract<ComposerEditorMessage, { type: T }>['payload']
) {
  window.ReactNativeWebView?.postMessage(JSON.stringify({ type, payload }));
}

// Native commands can arrive back-to-back before React renders the previous change.
export function useEditorBridge(
  ready: boolean,
  dispatch: (message: ComposerHostMessage) => void,
  runtimeError: RuntimeError
) {
  const handle = useCommittedRef(dispatch);
  useEffect(() => {
    const onInput = (event: Event) => {
      if (event.isTrusted) postMessage('USER_INTERACTION', {});
    };
    const receive = (event: Event) => {
      const raw = (event as MessageEvent).data;
      if (typeof raw !== 'string') return;
      try {
        const parsed = composerHostMessageSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          runtimeError('bridge-invalid', '编辑器收到无效消息');
          return;
        }
        handle.current(parsed.data);
      } catch {
        runtimeError('bridge-invalid-json', '编辑器收到无效消息');
      }
    };
    window.addEventListener('message', receive);
    document.addEventListener('message', receive);
    document.addEventListener('input', onInput, { capture: true, passive: true });
    return () => {
      document.removeEventListener('input', onInput, true);
      window.removeEventListener('message', receive);
      document.removeEventListener('message', receive);
    };
  }, [handle, runtimeError]);
  useEffect(() => {
    const initialDocument = document.getElementById('composer-initial-document');
    if (!ready || !initialDocument) return;
    const serialized = initialDocument.textContent;
    initialDocument.remove();
    try {
      const message = composerHostMessageSchema.parse(JSON.parse(serialized || 'null'));
      if (message.type !== 'INIT') throw new Error('Expected initial document');
      handle.current(message);
    } catch {
      runtimeError('bridge-invalid-initial-document', '编辑器收到无效初始草稿');
    }
  }, [ready, handle, runtimeError]);
}
