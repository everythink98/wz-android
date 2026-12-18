import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import type { ComposerHostMessage, ComposerInitPayload } from './structuredComposerBridge';

export class ComposerNotReadyError extends Error {
  constructor() {
    super('编辑器尚未就绪');
  }
}

type Draft = Pick<ComposerSnapshot, 'markdown' | 'pendingNodeSeekPolls'>;
type Replacement = { onReady(): void };
type DocumentInit = { intentKey: string; replacement?: Replacement; payload: ComposerInitPayload; content: string };
type Reload = { kind: 'reload'; intentKey: string; draft: Draft };
type EditorProperties = Pick<ComposerInitPayload, 'nodeSeekMemberId' | 'yaohuoFace' | 'theme' | 'discourseEmoji'>;
type InstalledDocument = Omit<DocumentInit, 'payload'> & {
  intentKind: ComposerInitPayload['intentKind'];
  properties: EditorProperties;
  lastSent: string;
  confirmed: Draft;
  confirmedRequestId?: string;
  revision: number;
};
type Phase =
  'empty' | 'loading' | 'loading-retained' | 'timed-out' | 'timed-out-retained' | 'ready' | 'submitted' | 'gone';
export type ComposerDocumentEvent =
  | 'mode-loading'
  | 'mode-loaded'
  | 'web-loaded'
  | 'ready'
  | 'submitted'
  | 'initialization-timeout'
  | 'renderer-gone'
  | Reload
  | DocumentInit;

function editorProperties({
  nodeSeekMemberId,
  yaohuoFace,
  theme,
  discourseEmoji
}: ComposerInitPayload): EditorProperties {
  return { nodeSeekMemberId, yaohuoFace, theme, discourseEmoji };
}

function install({ payload, ...identity }: DocumentInit): InstalledDocument {
  return {
    ...identity,
    intentKind: payload.intentKind,
    properties: editorProperties(payload),
    lastSent: payload.markdown,
    confirmed: { markdown: payload.markdown, pendingNodeSeekPolls: payload.pendingNodeSeekPolls },
    revision: 0
  };
}

export function createComposerDocumentLifecycle(initial: DocumentInit | null) {
  let installed = initial ? install(initial) : null;
  let recovery: { intentKey: string; content: string; confirmed: Draft } | null = null;
  let phase: Phase = initial ? 'loading' : 'empty';
  let epoch = initial ? 0 : -1;
  let webViewKey = 0;
  let modeLoaded = false;
  let webLoaded = false;
  const ready = () => phase === 'ready' || phase === 'loading-retained' || phase === 'timed-out-retained';
  const view = () => ({
    phase,
    epoch,
    modeLoaded,
    webLoaded,
    webViewKey,
    ready: ready(),
    rendererGone: phase === 'gone',
    initializationTimedOut: phase === 'timed-out' || phase === 'timed-out-retained'
  });
  let snapshot = view();
  const belongsTo = (intentKey: string) => installed?.intentKey === intentKey;
  return {
    get snapshot() {
      return snapshot;
    },
    get hasDocument() {
      return installed !== null && phase !== 'submitted';
    },
    get epoch() {
      return epoch;
    },
    get webViewKey() {
      return webViewKey;
    },
    get revision() {
      return installed?.revision ?? 0;
    },
    get waitingForReady() {
      return phase === 'loading' || phase === 'loading-retained';
    },
    get initializing() {
      return this.waitingForReady || phase === 'timed-out' || phase === 'timed-out-retained';
    },
    belongsTo,
    accepts(intentKey: string) {
      return phase === 'ready' && belongsTo(intentKey);
    },
    hasReplacement(replacement: Replacement | undefined) {
      return installed?.replacement === replacement;
    },
    apply(event: ComposerDocumentEvent) {
      if (typeof event !== 'string') {
        epoch++;
        if ('payload' in event) {
          phase = ready() ? 'loading-retained' : 'loading';
          installed = install(event);
          recovery = null;
        } else {
          const { intentKey, draft } = event;
          recovery = {
            intentKey,
            content: draft.markdown,
            confirmed:
              installed?.intentKey === intentKey && installed.content === draft.markdown ? installed.confirmed : draft
          };
          installed = null;
          webViewKey++;
          webLoaded = false;
          phase = 'empty';
        }
      } else
        switch (event) {
          case 'mode-loaded':
            modeLoaded = true;
            break;
          case 'mode-loading':
            modeLoaded = false;
            break;
          case 'web-loaded':
            webLoaded = true;
            break;
          case 'ready':
            phase = 'ready';
            break;
          case 'submitted':
            // Retire the sent document before an in-flight autosave can restore it.
            epoch++;
            phase = 'submitted';
            break;
          case 'initialization-timeout':
            if (phase === 'loading') phase = 'timed-out';
            if (phase === 'loading-retained') phase = 'timed-out-retained';
            break;
          case 'renderer-gone':
            epoch++;
            webViewKey++;
            phase = 'gone';
            break;
        }
      if (
        phase !== snapshot.phase ||
        epoch !== snapshot.epoch ||
        modeLoaded !== snapshot.modeLoaded ||
        webLoaded !== snapshot.webLoaded
      )
        snapshot = view();
      return snapshot;
    },
    setRevision(revision: number) {
      if (installed) installed.revision = revision;
    },
    get confirmedText() {
      return installed?.confirmedRequestId
        ? { id: installed.confirmedRequestId, markdown: installed.confirmed.markdown }
        : undefined;
    },
    confirm(snapshot: ComposerSnapshot, requestId?: string) {
      if (!installed) return;
      installed.confirmedRequestId = requestId;
      installed.confirmed = { markdown: snapshot.markdown, pendingNodeSeekPolls: snapshot.pendingNodeSeekPolls };
      installed.lastSent = snapshot.markdown;
      installed.revision = snapshot.revision;
    },
    initialPayload(intentKey: string, payload: ComposerInitPayload, preferredMode: ComposerInitPayload['mode']) {
      if (recovery?.intentKey !== intentKey) return payload;
      return { ...payload, ...(recovery.content === payload.markdown ? recovery.confirmed : {}), mode: preferredMode };
    },
    externalContent(content: string): { kind: 'replace' } | { kind: 'insert'; markdown: string } | undefined {
      if (!installed || installed.content === content) return;
      installed.content = content;
      const confirmed = installed.confirmed.markdown;
      if (content === confirmed || content === installed.lastSent) return;
      if (!content || installed.intentKind === 'create-topic' || installed.intentKind === 'edit-topic')
        return { kind: 'replace' };
      installed.lastSent = content;
      return { kind: 'insert', markdown: content.startsWith(confirmed) ? content.slice(confirmed.length) : content };
    },
    syncProps(intentKey: string, next: ComposerInitPayload, send: (message: ComposerHostMessage) => void) {
      if (phase !== 'ready' || !installed || !belongsTo(intentKey)) return;
      const previous = installed.properties;
      installed.properties = editorProperties(next);
      if (next.site === 'nodeseek' && previous.nodeSeekMemberId !== next.nodeSeekMemberId)
        send({
          type: 'SET_NODESEEK_MEMBER',
          payload: { documentEpoch: epoch, memberId: next.nodeSeekMemberId ?? null }
        });
      if (
        next.site === 'yaohuo' &&
        next.intentKind === 'reply' &&
        (previous.yaohuoFace ?? '') !== (next.yaohuoFace ?? '')
      )
        send({ type: 'SET_YAOHUO_FACE', payload: { documentEpoch: epoch, face: next.yaohuoFace ?? '' } });
      if (previous.theme !== next.theme) send({ type: 'SET_THEME', payload: next.theme });
      if (next.site === 'linuxdo' && previous.discourseEmoji !== next.discourseEmoji)
        send({ type: 'COMMAND', payload: { name: 'set-discourse-emoji', discourseEmoji: next.discourseEmoji } });
    }
  };
}
