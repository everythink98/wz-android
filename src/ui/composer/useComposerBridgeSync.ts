import { useCallback, useRef, type RefObject } from 'react';
import type { ComposerHostMessage, ComposerInitPayload as InitPayload } from './structuredComposerBridge';

type SyncedProperties = Pick<InitPayload, 'theme' | 'nodeSeekMemberId' | 'yaohuoFace' | 'discourseEmoji'>;

export function useComposerBridgeSync({
  payload,
  acceptsDocumentCommands,
  documentEpochRef,
  send
}: {
  payload: InitPayload;
  acceptsDocumentCommands: () => boolean;
  documentEpochRef: RefObject<number>;
  send: (message: ComposerHostMessage) => void;
}) {
  const sent = useRef<SyncedProperties>(payload);
  const acknowledgeInit = useCallback((initial: InitPayload) => {
    sent.current = initial;
  }, []);
  const { site, intentKind, theme, discourseEmoji, nodeSeekMemberId, yaohuoFace } = payload;
  const syncDocumentProps = useCallback(() => {
    if (!acceptsDocumentCommands()) return;
    const previous = sent.current;
    const documentEpoch = documentEpochRef.current;
    sent.current = { theme, discourseEmoji, nodeSeekMemberId, yaohuoFace };
    if (site === 'nodeseek' && previous.nodeSeekMemberId !== nodeSeekMemberId)
      send({ type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch, memberId: nodeSeekMemberId ?? null } });
    if (site === 'yaohuo' && intentKind === 'reply' && (previous.yaohuoFace ?? '') !== (yaohuoFace ?? ''))
      send({ type: 'SET_YAOHUO_FACE', payload: { documentEpoch, face: yaohuoFace ?? '' } });
    if (previous.theme !== theme) send({ type: 'SET_THEME', payload: theme });
    if (site === 'linuxdo' && previous.discourseEmoji !== discourseEmoji)
      send({ type: 'COMMAND', payload: { name: 'set-discourse-emoji', discourseEmoji: discourseEmoji ?? [] } });
  }, [
    acceptsDocumentCommands,
    documentEpochRef,
    site,
    intentKind,
    theme,
    discourseEmoji,
    nodeSeekMemberId,
    yaohuoFace,
    send
  ]);
  return { acknowledgeInit, syncDocumentProps };
}
