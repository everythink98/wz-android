import type { Editor } from '@tiptap/core';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  MAX_COMPOSER_POLL_COUNT,
  nodeSeekPendingPollTokenRanges,
  replyEditRecoveryText,
  type ComposerSnapshot,
  type PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { readPollsFromEditor, pollsForSource } from './editorPendingPolls';
import {
  EDIT_RECOVERY_CHUNK_LENGTH,
  nextComposerRequestId,
  type ComposerEditorMessage,
  type ComposerHostActionRequest,
  type ComposerHostMessage,
  type ComposerInitPayload as Config
} from './structuredComposerBridge';

type Mode = Config['mode'];
type Site = Config['site'];

export type EditorDraftView = {
  readMarkdown(): string;
  analysis(markdown: string): Pick<ComposerSnapshot, 'isEmpty' | 'validationIssues'> & {
    hasPollMarker: boolean;
    sourcePolls: ReturnType<typeof nodeSeekPendingPollTokenRanges>;
  };
  rich(): Editor | null;
  post(message: ComposerEditorMessage): void;
  isTopic(): boolean;
  input(): null | {
    blur(): void;
    after(isCurrent: () => boolean, apply: () => void, reject: () => void): void;
  };
  syncEditability(): void;
};

type Payload<T extends 'REQUEST_EDIT_RECOVERY' | 'REQUEST_SNAPSHOT' | 'RELEASE_SUBMISSION'> = Extract<
  ComposerHostMessage,
  { type: T }
>['payload'];

export type EditorRuntimeDocumentState =
  | { kind: 'empty'; site?: Site }
  | { kind: 'queued'; config: Config | null; next: Config }
  | { kind: 'installing'; config: Config }
  | { kind: 'failed'; config: Config }
  | { kind: 'ready'; config: Config; sourceFallback?: boolean }
  | { kind: 'destroyed'; config: Config | null; site?: Site };

export function editorRuntimeDocumentSite(state: EditorRuntimeDocumentState): Site | undefined {
  switch (state.kind) {
    case 'empty':
    case 'destroyed':
      return state.site;
    case 'queued':
      return state.next.site;
    default:
      return state.config.site;
  }
}

type Submission = { phase: 'collecting' | 'locked'; requestId: string };

export function createEditorRuntimeDocument(
  initialSite?: Site,
  send?: (request: ComposerHostActionRequest) => void,
  publish?: (next: EditorRuntimeDocumentState) => void
) {
  const pendingPolls = new Map<string, PendingNodeSeekPoll>();
  const requests = new Map<string, { resolve: (result: unknown) => void; reject: (reason: unknown) => void }>();
  let state: EditorRuntimeDocumentState = { kind: 'empty', site: initialSite };
  let generation = 0;
  let revision = 0;
  let submission: Submission | undefined;
  let baseline: { id: string; markdown: string } | undefined;
  let projection: Mode | undefined;

  function replace(next: EditorRuntimeDocumentState) {
    state = next;
    publish?.(next);
  }

  function config() {
    return state.kind === 'empty' ? null : state.config;
  }

  function editable() {
    if (state.kind !== 'ready' || state.config.readOnly || submission?.phase === 'locked') return null;
    return state.config;
  }

  function changeOrigin(mode: Mode) {
    if (state.kind === 'installing' || projection === mode) return 'projection';
    return editable()?.mode === mode ? 'input' : 'blocked';
  }

  function retireRequests() {
    generation++;
    for (const request of requests.values()) request.reject(new Error('编辑文档已关闭'));
    requests.clear();
    baseline = undefined;
    submission = undefined;
    projection = undefined;
  }

  function sendSnapshot(view: EditorDraftView, requestId?: string, markdownFrom?: string) {
    if (state.kind !== 'ready') return false;
    const { config } = state;
    const { mode, site, documentEpoch = 0 } = config;
    const markdown = view.readMarkdown();
    function invalid(code: string, message: string) {
      view.post({ type: 'ERROR', payload: { documentEpoch, requestId, revision, code, message } });
      return false;
    }
    if (markdown.length > MAX_COMPOSER_MARKDOWN_LENGTH) return invalid('too-long', '正文超过允许长度');
    const analysis = view.analysis(markdown);
    const pendingNodeSeekPolls =
      site !== 'nodeseek'
        ? []
        : mode === 'rich'
          ? readPollsFromEditor(view.rich(), analysis.hasPollMarker, pendingPolls)
          : pollsForSource(analysis.sourcePolls, pendingPolls);
    if (pendingNodeSeekPolls.length > MAX_COMPOSER_POLL_COUNT) return invalid('too-many-polls', '本地投票超过允许数量');
    const snapshot = {
      revision,
      mode,
      isEmpty: analysis.isEmpty,
      pendingNodeSeekPolls,
      validationIssues: analysis.validationIssues
    };
    const previous = baseline;
    if (requestId) baseline = { id: requestId, markdown };
    if (requestId && markdownFrom && markdownFrom === previous?.id && previous.markdown === markdown) {
      view.post({ type: 'SNAPSHOT_METADATA', payload: { documentEpoch, requestId, markdownFrom, snapshot } });
    } else {
      view.post({ type: 'SNAPSHOT', payload: { documentEpoch, requestId, snapshot: { ...snapshot, markdown } } });
    }
    return true;
  }

  return {
    pendingPolls,
    get state() {
      return state;
    },
    get generation() {
      return generation;
    },
    get config() {
      return config();
    },
    get mode(): Mode {
      return config()?.mode ?? 'rich';
    },
    get initialized() {
      return state.kind === 'ready';
    },
    get editableConfig() {
      return editable();
    },
    get revision() {
      return revision;
    },
    queue(next: Config) {
      if (state.kind === 'destroyed') return false;
      retireRequests();
      replace({ kind: 'queued', config: config(), next });
      return true;
    },
    installing(next: Config) {
      state = { kind: 'installing', config: next };
      revision = 0;
      pendingPolls.clear();
      for (const poll of next.pendingNodeSeekPolls) pendingPolls.set(poll.localId, poll);
    },
    installed() {
      if (state.kind === 'installing') replace({ kind: 'ready', config: state.config });
    },
    installationFailed() {
      if (state.kind !== 'installing') return;
      retireRequests();
      pendingPolls.clear();
      replace({ kind: 'failed', config: state.config });
    },
    destroyed() {
      retireRequests();
      pendingPolls.clear();
      replace({ kind: 'destroyed', config: config(), site: editorRuntimeDocumentSite(state) });
    },

    changeOrigin,
    project(mode: Mode, render: () => void) {
      const previous = projection;
      const owner = generation;
      projection = mode;
      try {
        render();
      } finally {
        if (owner === generation) projection = previous;
      }
    },
    recordInput(mode: Mode) {
      if (changeOrigin(mode) !== 'input') return false;
      revision++;
      return true;
    },
    modeChanged(mode: Mode) {
      const current = editable();
      if (current && current.mode !== mode) replace({ kind: 'ready', config: { ...current, mode } });
    },
    readOnlyChanged(readOnly: boolean, preview?: true, sourceFallback = false) {
      if (state.kind !== 'ready') return;
      replace({ kind: 'ready', config: { ...state.config, readOnly, preview }, sourceFallback });
    },
    emojiChanged(discourseEmoji: Config['discourseEmoji']) {
      if (state.kind !== 'ready') return null;
      const config = { ...state.config, discourseEmoji };
      replace({ ...state, config });
      return config;
    },
    yaohuoFaceChanged(yaohuoFace: string, documentEpoch?: number) {
      if (state.kind !== 'ready' || state.config.site !== 'yaohuo') return false;
      if (documentEpoch !== undefined && documentEpoch !== (state.config.documentEpoch ?? 0)) return false;
      replace({ ...state, config: { ...state.config, yaohuoFace } });
      return true;
    },
    nodeSeekMemberChanged(documentEpoch: number, memberId: string | null) {
      if (state.kind !== 'ready' || state.config.site !== 'nodeseek') return false;
      if ((state.config.documentEpoch ?? 0) !== documentEpoch) return false;
      replace({ ...state, config: { ...state.config, nodeSeekMemberId: memberId ?? undefined } });
      return true;
    },

    sendSnapshot,
    recoverEdit(view: EditorDraftView, { requestId, documentEpoch }: Payload<'REQUEST_EDIT_RECOVERY'>) {
      if (state.kind !== 'ready' || state.config.intentKind !== 'edit-reply') return;
      if (documentEpoch !== (state.config.documentEpoch ?? 0)) return;
      const owner = generation;
      const markdown = view.readMarkdown();
      const polls =
        state.config.mode === 'source'
          ? pollsForSource(nodeSeekPendingPollTokenRanges(markdown), pendingPolls)
          : readPollsFromEditor(view.rich(), true, pendingPolls);
      const recovery = replyEditRecoveryText(markdown, polls);
      for (let index = 0; generation === owner; index++) {
        const from = index * EDIT_RECOVERY_CHUNK_LENGTH;
        const to = from + EDIT_RECOVERY_CHUNK_LENGTH;
        const last = to >= recovery.length;
        const text = recovery.slice(from, to);
        view.post({ type: 'EDIT_RECOVERY', payload: { documentEpoch, requestId, index, last, text } });
        if (last) break;
      }
    },
    requestSnapshot(view: EditorDraftView, request: Payload<'REQUEST_SNAPSHOT'>) {
      const { requestId, markdownFrom, closeDocumentEpoch, submission: submit } = request;
      const target = submit?.documentEpoch ?? closeDocumentEpoch;
      const documentEpoch = target ?? config()?.documentEpoch ?? 0;
      const reject = () => {
        const close = closeDocumentEpoch !== undefined;
        const code = close ? 'close-snapshot-unavailable' : 'submit-snapshot-unavailable';
        const message = close ? '暂时无法确认最新正文，请稍后重试关闭' : '输入尚未同步，请确认正文后重试';
        view.post({ type: 'ERROR', payload: { documentEpoch, requestId, revision, code, message } });
      };
      if (state.kind !== 'ready' || documentEpoch !== (state.config.documentEpoch ?? 0)) {
        if (target !== undefined) reject();
        return;
      }
      const respond = () => sendSnapshot(view, requestId, markdownFrom);
      if (target === undefined && !view.isTopic()) return respond();

      const input = view.input();
      if (!input || (submit && (submission || !editable()))) return reject();
      const owner = generation;
      const mode = state.config.mode;
      const claim: Submission | undefined = submit ? { requestId, phase: 'collecting' } : undefined;
      const current = () => owner === generation && config()?.mode === mode && (!claim || submission === claim);
      if (claim) {
        submission = claim;
        input.blur();
      }
      input.after(
        current,
        () => {
          if (!current()) return reject();
          if (claim) {
            if (!editable()) return reject();
            submission = { requestId, phase: 'locked' };
            view.syncEditability();
          }
          respond();
        },
        reject
      );
    },
    releaseSubmission(view: EditorDraftView, { requestId, documentEpoch }: Payload<'RELEASE_SUBMISSION'>) {
      if (documentEpoch !== (config()?.documentEpoch ?? 0) || submission?.requestId !== requestId) return;
      submission = undefined;
      view.syncEditability();
    },

    retireRequests,
    requestHostAction(
      origin: Config | null,
      action: ComposerHostActionRequest['action'],
      data?: unknown
    ): Promise<unknown> {
      return new Promise((resolve, reject) => {
        if (
          !send ||
          !origin ||
          (state.kind !== 'ready' && state.kind !== 'installing') ||
          (origin.documentEpoch ?? 0) !== (state.config.documentEpoch ?? 0)
        ) {
          reject(new Error('编辑文档已关闭'));
          return;
        }
        const requestId = nextComposerRequestId('host');
        requests.set(requestId, { resolve, reject });
        try {
          send({ documentEpoch: origin.documentEpoch ?? 0, requestId, action, data });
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
    }
  };
}

export type EditorRuntimeDocument = ReturnType<typeof createEditorRuntimeDocument>;
