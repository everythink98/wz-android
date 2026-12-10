import type { ComposerHostMessage } from './structuredComposerBridge';

type Config = Extract<ComposerHostMessage, { type: 'INIT' }>['payload'];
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

export function createEditorRuntimeDocument(initialSite?: Site) {
  let document: EditorRuntimeDocumentState = { kind: 'empty', site: initialSite };
  let generation = 0;
  return {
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
    retireRequests() {
      // Source-view effect reconstruction retires requests without discarding the installed document.
      generation += 1;
    },
    queue(next: Config) {
      if (document.kind === 'destroyed') return false;
      document = { kind: 'queued', config: document.kind === 'empty' ? null : document.config, next };
      return true;
    },
    installing(config: Config) {
      document = { kind: 'installing', config };
    },
    installed() {
      if (document.kind === 'installing') document = { kind: 'ready', config: document.config };
    },
    readOnlyChanged(readOnly: boolean) {
      if (document.kind !== 'ready') return null;
      const config = { ...document.config, readOnly };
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
      document = {
        kind: 'destroyed',
        config: document.kind === 'empty' ? null : document.config,
        site: editorRuntimeDocumentSite(document)
      };
    }
  };
}

export type EditorRuntimeDocument = ReturnType<typeof createEditorRuntimeDocument>;
