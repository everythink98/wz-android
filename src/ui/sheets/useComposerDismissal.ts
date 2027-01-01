import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref
} from 'react';
import type { ComposerPresentation } from '@/domain/forum/structuredComposer';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { composerIsClosing, createComposerDismissal, type ComposerDismissal } from './composerDismissal';

export type ComposerCloseRequest = (afterClose?: () => void) => void;

export function useComposerDismissal({
  owner,
  document,
  visible,
  routeActive,
  closeRequestRef,
  onCloseStart,
  onClose,
  onBackAfterClose
}: {
  owner?: ComposerDismissal;
  document: string | object;
  visible: boolean;
  routeActive: boolean;
  closeRequestRef?: Ref<ComposerCloseRequest>;
  onCloseStart?: () => void;
  onClose: () => void;
  onBackAfterClose?: () => void;
}) {
  const editor = useRef<StructuredReplyComposerHandle>(null);
  const [presentation, setPresentation] = useState<ComposerPresentation>('sheet');
  const [dismissal] = useState(() => owner ?? createComposerDismissal());
  const phase = useSyncExternalStore(dismissal.subscribe, dismissal.snapshot);
  const previous = useRef({ document, visible });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { document, visible };
    if (
      (visible && (!before.visible || before.document !== document)) ||
      (!visible && dismissal.snapshot().kind === 'saving')
    )
      dismissal.reset();
    if (!routeActive) dismissal.leaveRoute();
  }, [dismissal, document, routeActive, visible]);
  useLayoutEffect(() => () => dismissal.reset(), [dismissal]);
  useEffect(() => {
    // Route removal is safe only after the caller has committed the draft and released its guard.
    if (!visible) dismissal.committedClosed();
  }, [dismissal, visible]);
  const close = useLatestCallback((afterClose?: () => void) => {
    if (!visible) {
      if (afterClose && !dismissal.back(afterClose)) afterClose();
      return;
    }
    dismissal.close(editor.current?.requestCloseSnapshot, onClose, false, onCloseStart);
    if (afterClose) dismissal.back(afterClose);
  });
  const backDuringClose = useLatestCallback(() =>
    Boolean(routeActive && onBackAfterClose && dismissal.back(onBackAfterClose))
  );
  useImperativeHandle(
    closeRequestRef,
    () => (afterClose?: () => void) => {
      if (afterClose || !backDuringClose()) close(afterClose);
    },
    [backDuringClose, close]
  );
  const closeWithConfirmedDraft =
    phase.kind === 'failed' && visible && routeActive
      ? () => {
          if (dismissal.snapshot() === phase) dismissal.close(undefined, onClose, true, onCloseStart);
        }
      : undefined;
  const onPendingBodyChange = useLatestCallback((pending: boolean) => {
    if (pending) dismissal.edited();
  });
  const closing = composerIsClosing(phase);
  const shared = {
    presentation,
    onPresentationChange: setPresentation,
    onOpenChange: useCallback(() => close(), [close])
  };
  return {
    sheet: {
      ...shared,
      visible,
      active: routeActive,
      dismissing: closing,
      onBackDuringClose: onBackAfterClose ? backDuringClose : undefined
    },
    editor: {
      ...shared,
      ref: editor,
      visible: visible && routeActive && !closing,
      onCloseWithConfirmedDraft: closeWithConfirmedDraft,
      onPendingBodyChange
    },
    error: phase.kind === 'failed' ? phase.message : undefined
  };
}
