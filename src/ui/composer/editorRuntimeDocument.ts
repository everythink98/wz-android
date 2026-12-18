import type { PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import {
  nextComposerRequestId,
  type ComposerHostActionRequest,
  ComposerInitPayload as Config
} from './structuredComposerBridge';

type Site = Config['site'];
export type EditorRuntimeDocumentState =
  | { kind: 'empty'; site?: Site }
  | { kind: 'queued'; config: Config | null; next: Config }
  | { kind: 'installing'; config: Config }
  | { kind: 'ready'; config: Config }
  | { kind: 'destroyed'; config: Config | null; site?: Site };

export function editorRuntimeDocumentSite(document: EditorRuntimeDocumentState): Site | undefined {
  if (document.kind === 'queued') return document.next.site;
  if (document.kind === 'empty' || document.kind === 'destroyed') return document.site;
  return document.config.site;
}

export function createEditorRuntimeDocument(initialSite?: Site, send?: (request: ComposerHostActionRequest) => void) {
  let document: EditorRuntimeDocumentState = { kind: 'empty', site: initialSite };
  let generation = 0;
  let submission: { requestId: string; phase: 'syncing' | 'locked' } | null = null;
  let lastText: { id: string; markdown: string } | undefined;
  const pendingPolls = new Map<string, PendingNodeSeekPoll>();
  const requests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  function retireRequests() {
    generation += 1;
    submission = null;
    lastText = undefined;
    for (const request of requests.values()) request.reject(new Error('编辑文档已关闭'));
    requests.clear();
  }
  return {
    pendingPolls,
    rememberSnapshot(id: string, markdown: string, markdownFrom?: string) {
      const reuse = lastText?.id === markdownFrom && lastText?.markdown === markdown;
      lastText = { id, markdown };
      return reuse;
    },
    get config() {
      return document.kind === 'empty' ? null : document.config;
    },
    get state() {
      return document;
    },
    get site() {
      return editorRuntimeDocumentSite(document);
    },
    get initialized() {
      return document.kind === 'ready';
    },
    get generation() {
      return generation;
    },
    retireRequests,
    get submissionLocked() {
      return submission?.phase === 'locked';
    },
    beginSubmission(requestId: string) {
      if (submission || document.kind !== 'ready' || document.config.readOnly) return false;
      submission = { requestId, phase: 'syncing' };
      return true;
    },
    lockSubmission(requestId: string) {
      if (submission?.requestId !== requestId || submission.phase !== 'syncing') return false;
      submission.phase = 'locked';
      return true;
    },
    releaseSubmission(requestId: string) {
      if (submission?.requestId !== requestId) return false;
      submission = null;
      return true;
    },
    requestHostAction(config: Config | null, action: ComposerHostActionRequest['action'], data?: unknown) {
      if (
        !send ||
        !config ||
        (document.kind !== 'installing' && document.kind !== 'ready') ||
        (document.config.documentEpoch ?? 0) !== (config.documentEpoch ?? 0)
      )
        return Promise.reject(new Error('编辑文档已关闭'));
      const documentEpoch = document.config.documentEpoch ?? 0;
      const requestId = nextComposerRequestId('host');
      return new Promise<unknown>((resolve, reject) => {
        requests.set(requestId, { resolve, reject });
        try {
          send({ documentEpoch, requestId, action, ...(data === undefined ? {} : { data }) });
        } catch (error) {
          requests.delete(requestId);
          reject(error);
        }
      });
    },
    settleHostAction(requestId: string, result: unknown, error?: string) {
      const request = requests.get(requestId);
      if (!request) return;
      requests.delete(requestId);
      if (error) request.reject(new Error(error));
      else request.resolve(result);
    },
    queue(next: Config) {
      if (document.kind === 'destroyed') return false;
      retireRequests();
      document = { kind: 'queued', config: document.kind === 'empty' ? null : document.config, next };
      return true;
    },
    installing(config: Config) {
      document = { kind: 'installing', config };
      pendingPolls.clear();
      for (const poll of config.pendingNodeSeekPolls) pendingPolls.set(poll.localId, poll);
    },
    installed() {
      if (document.kind === 'installing') document = { kind: 'ready', config: document.config };
    },
    readOnlyChanged(readOnly: boolean, preview?: true) {
      if (document.kind !== 'ready') return null;
      const config = { ...document.config, readOnly, preview };
      document = { kind: 'ready', config };
      return config;
    },
    emojiChanged(discourseEmoji: Config['discourseEmoji']) {
      if (document.kind !== 'ready') return null;
      const config = { ...document.config, discourseEmoji };
      document = { kind: 'ready', config };
      return config;
    },
    yaohuoFaceChanged(yaohuoFace: string) {
      if (document.kind !== 'ready' || document.config.site !== 'yaohuo') return false;
      document = { kind: 'ready', config: { ...document.config, yaohuoFace } };
      return true;
    },
    nodeSeekMemberChanged(documentEpoch: number, memberId: string | null) {
      if (
        document.kind !== 'ready' ||
        document.config.site !== 'nodeseek' ||
        documentEpoch !== (document.config.documentEpoch ?? 0)
      )
        return false;
      document = { kind: 'ready', config: { ...document.config, nodeSeekMemberId: memberId ?? undefined } };
      return true;
    },
    destroyed() {
      retireRequests();
      pendingPolls.clear();
      document = {
        kind: 'destroyed',
        config: document.kind === 'empty' ? null : document.config,
        site: editorRuntimeDocumentSite(document)
      };
    }
  };
}

export type EditorRuntimeDocument = ReturnType<typeof createEditorRuntimeDocument>;
