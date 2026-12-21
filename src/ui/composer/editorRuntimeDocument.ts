import type { PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import {
  nextComposerRequestId,
  type ComposerHostActionRequest,
  ComposerInitPayload as Config
} from './structuredComposerBridge';

type Site = Config['site'];
type Mode = Config['mode'];
export type EditorRuntimeDocumentState =
  | { kind: 'empty'; site?: Site }
  | { kind: 'queued'; config: Config | null; next: Config }
  | { kind: 'installing'; config: Config }
  | { kind: 'failed'; config: Config }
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
  let revision = 0;
  let projection: Mode | undefined;
  let submission: { requestId: string; phase: 'syncing' | 'locked' } | null = null;
  let lastText: { id: string; markdown: string } | undefined;
  const pendingPolls = new Map<string, PendingNodeSeekPoll>();
  const requests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  function editableConfig() {
    return document.kind === 'ready' && !document.config.readOnly && submission?.phase !== 'locked'
      ? document.config
      : null;
  }
  function changeOrigin(mode: Mode) {
    if (document.kind === 'installing' || projection === mode) return 'projection';
    return editableConfig()?.mode === mode ? 'input' : 'blocked';
  }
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
    get mode(): Mode {
      return document.kind !== 'empty' && document.config ? document.config.mode : 'rich';
    },
    get revision() {
      return revision;
    },
    get editableConfig() {
      return editableConfig();
    },
    changeOrigin,
    // Updating the other pane can dispatch several synchronous editor transactions.
    project(mode: Mode, render: () => void) {
      const previous = projection;
      projection = mode;
      try {
        render();
      } finally {
        projection = previous;
      }
    },
    recordInput(mode: Mode) {
      if (changeOrigin(mode) !== 'input') return false;
      revision++;
      return true;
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
    beginSubmission(requestId: string) {
      if (submission || !editableConfig()) return false;
      submission = { requestId, phase: 'syncing' };
      return true;
    },
    lockSubmission(requestId: string) {
      if (submission?.requestId !== requestId || submission.phase !== 'syncing' || !editableConfig()) return false;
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
      revision = 0;
      pendingPolls.clear();
      for (const poll of config.pendingNodeSeekPolls) pendingPolls.set(poll.localId, poll);
    },
    installed() {
      if (document.kind === 'installing') document = { kind: 'ready', config: document.config };
    },
    installationFailed() {
      if (document.kind !== 'installing') return;
      // Retain the attempted schema for retry, but revoke the install's permission to replace either pane.
      document = { kind: 'failed', config: document.config };
      retireRequests();
      pendingPolls.clear();
    },
    modeChanged(mode: Mode) {
      const config = editableConfig();
      if (config) document = { kind: 'ready', config: { ...config, mode } };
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
