import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import {
  nextComposerRequestId,
  type ComposerEditorMessage,
  type ComposerHostMessage,
  type ComposerInitPayload
} from './structuredComposerBridge';

export class ComposerNotReadyError extends Error {
  constructor() {
    super('编辑器尚未就绪');
  }
}

export type SnapshotPurpose = { submit: string } | { close: AbortSignal } | 'draft';
type SnapshotResponse = Extract<ComposerEditorMessage, { type: 'SNAPSHOT' | 'SNAPSHOT_METADATA' }>;
type SnapshotFailure = 'timeout' | 'canceled' | 'renderer_gone' | 'superseded' | 'stale' | 'invalid_response';
type SnapshotRequest = {
  base?: { id: string; markdown: string };
  purpose?: SnapshotPurpose;
  resolve(snapshot: ComposerSnapshot): void;
  reject(reason: SnapshotFailure, message: string, revision?: number): void;
};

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
  const requests = new Map<string, SnapshotRequest>();
  function retireRequests(reason: 'canceled' | 'renderer_gone' | 'superseded', message: string) {
    for (const request of requests.values()) request.reject(reason, message);
  }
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
        retireRequests('superseded', 'payload' in event ? '编辑文档已切换，请重试' : '编辑器正在重载');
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
            retireRequests('superseded', '编辑文档已切换，请重试');
            phase = 'submitted';
            break;
          case 'initialization-timeout':
            if (phase === 'loading') phase = 'timed-out';
            if (phase === 'loading-retained') phase = 'timed-out-retained';
            break;
          case 'renderer-gone':
            epoch++;
            webViewKey++;
            retireRequests('renderer_gone', '编辑器进程已退出');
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
    close() {
      retireRequests('canceled', '编辑器已关闭');
    },
    observeRevision(revision: number, pending?: (value: boolean) => void) {
      if (!installed || revision < installed.revision) return false;
      if (!revision || revision > installed.revision) pending?.(revision > 0);
      installed.revision = revision;
      return true;
    },
    requestSnapshot(
      intentKey: string,
      site: ComposerInitPayload['site'],
      send: (message: ComposerHostMessage) => void,
      purpose?: SnapshotPurpose
    ) {
      const trace = beginDiagnosticTrace('webview', 'composer-snapshot', {
        site,
        isReady: ready(),
        revision: installed?.revision ?? 0
      });
      const signal = typeof purpose === 'object' && 'close' in purpose ? purpose.close : undefined;
      // During INIT the editor can already accept input before READY reaches the host.
      if (
        !installed ||
        !belongsTo(intentKey) ||
        (signal ? phase === 'gone' || phase === 'submitted' : phase !== 'ready')
      ) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return Promise.reject(new ComposerNotReadyError());
      }
      const submission = typeof purpose === 'object' && 'submit' in purpose ? purpose.submit : undefined;
      const requestId = submission ?? nextComposerRequestId('native');
      // A metadata response must refer to this request's original text, even if another response arrived first.
      const base =
        !signal && !submission && installed.confirmedRequestId
          ? { id: installed.confirmedRequestId, markdown: installed.confirmed.markdown }
          : undefined;
      return new Promise<ComposerSnapshot>((resolve, reject) => {
        const timer = setTimeout(() => request.reject('timeout', '无法取得最新正文，草稿已保留'), 1500);
        const cancel = () => request.reject('canceled', '已取消本次草稿交付');
        function finish() {
          if (!requests.delete(requestId)) return false;
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          return true;
        }
        const request: SnapshotRequest = {
          base,
          purpose,
          resolve(body) {
            if (!finish()) return;
            finishDiagnosticTrace(trace, 'success', { revision: body.revision });
            resolve(body);
          },
          reject(reason, message, revision) {
            if (!finish()) return;
            const outcome =
              reason === 'canceled' ? 'canceled' : reason === 'superseded' || reason === 'stale' ? 'stale' : 'failure';
            finishDiagnosticTrace(trace, outcome, { reason, ...(revision !== undefined && { revision }) });
            reject(new Error(message));
          }
        };
        requests.set(requestId, request);
        if (signal?.aborted) return cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        send({
          type: 'REQUEST_SNAPSHOT',
          payload: {
            requestId,
            ...(signal && { closeDocumentEpoch: epoch }),
            ...(submission && { submission: { documentEpoch: epoch } }),
            ...(base && { markdownFrom: base.id })
          }
        });
      });
    },
    reportSnapshotError(requestId: string, message: string) {
      const request = requests.get(requestId);
      if (!request) return false;
      request.reject('invalid_response', message);
      return !(typeof request.purpose === 'object' && 'close' in request.purpose);
    },
    receiveSnapshot(response: SnapshotResponse, publish: (body: ComposerSnapshot) => void) {
      if (!installed) return;
      const { requestId } = response.payload;
      const request = requestId ? requests.get(requestId) : undefined;
      if (requestId && !request) return;
      const body =
        response.type === 'SNAPSHOT'
          ? response.payload.snapshot
          : request?.base?.id === response.payload.markdownFrom
            ? { ...response.payload.snapshot, markdown: request.base.markdown }
            : undefined;
      if (!body) return 'invalid' as const;
      if (body.revision < installed.revision) {
        request?.reject('stale', '编辑器返回了过期正文，请重试', body.revision);
        return;
      }
      installed.confirmedRequestId = requestId;
      installed.confirmed = { markdown: body.markdown, pendingNodeSeekPolls: body.pendingNodeSeekPolls };
      installed.lastSent = body.markdown;
      installed.revision = body.revision;
      if (request?.purpose !== 'draft') publish(body);
      request?.resolve(body);
      return body;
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
