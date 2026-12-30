import {
  nextComposerRequestId,
  type ComposerEditorMessage,
  type ComposerHostMessage
} from './structuredComposerBridge';

export type ComposerImageHandoff = Readonly<{ uploadId: string; epoch: number }>;
type Answer = Extract<ComposerEditorMessage, { type: 'UPLOAD_COMMAND_RESULT' }>['payload'];
type Command = Extract<Extract<ComposerHostMessage, { type: 'COMMAND' }>['payload'], { name: Answer['command'] }>;
type Upload = { id: string; epoch: number };
export type ComposerHandoff =
  | null
  | { kind: 'submit'; id: string }
  | { kind: 'panel'; request: object }
  | { kind: 'upload'; upload: Upload }
  | { kind: 'toolbar'; image: ComposerImageHandoff; phase: 'preparing' | 'picker' | 'invalid' };
type CommandWaiter = { request: Command; finish: (accepted: boolean) => void };

export function createComposerHandoffs(render: (next: ComposerHandoff) => void) {
  let owner: ComposerHandoff = null;
  let pending: CommandWaiter | null = null;
  function publish(next: ComposerHandoff) {
    owner = next;
    render(next);
  }
  function cancelCommand() {
    pending?.finish(false);
  }
  const ownsImage = (request: ComposerImageHandoff) =>
    owner?.kind === 'toolbar' && owner.image === request && owner.phase !== 'invalid';
  return {
    get panel() {
      return owner?.kind === 'panel' ? owner.request : null;
    },
    get image() {
      return owner?.kind === 'toolbar' ? owner.image : null;
    },
    get imagePickerOpen() {
      return owner?.kind === 'toolbar' && owner.phase === 'picker';
    },
    get upload() {
      return owner?.kind === 'upload' ? owner.upload : null;
    },
    get submitting() {
      return owner?.kind === 'submit';
    },
    claimPanel() {
      if (owner) return null;
      const request = {};
      publish({ kind: 'panel', request });
      return request;
    },
    releasePanel(request: object) {
      if (owner?.kind === 'panel' && owner.request === request) publish(null);
    },
    invalidatePanel() {
      if (owner?.kind === 'panel') publish(null);
    },
    claimImage(uploadId: string, epoch: number) {
      if (owner) throw new Error('正在准备选择，请稍候');
      const image = { uploadId, epoch };
      publish({ kind: 'toolbar', image, phase: 'preparing' });
      return image;
    },
    ownsImage,
    openImagePicker(image: ComposerImageHandoff) {
      if (owner?.kind === 'toolbar' && ownsImage(image)) publish({ ...owner, phase: 'picker' });
    },
    invalidateImage(reason: 'owner-changed' | 'background') {
      if (owner?.kind !== 'toolbar' || (owner.phase === 'picker' && reason === 'background')) return;
      publish({ ...owner, phase: 'invalid' });
      if (pending?.request.name === 'begin-image-upload') cancelCommand();
    },
    releaseImage(image: ComposerImageHandoff) {
      if (owner?.kind === 'toolbar' && owner.image === image) publish(null);
    },
    claimUpload(id: string, epoch: number) {
      if (owner) throw new Error('请等待当前上传完成');
      const upload = { id, epoch };
      publish({ kind: 'upload', upload });
      return upload;
    },
    releaseUpload(upload: Upload) {
      if (owner?.kind === 'upload' && owner.upload === upload) publish(null);
    },
    claimSubmission() {
      if (owner) return null;
      const id = nextComposerRequestId('native');
      publish({ kind: 'submit', id });
      return id;
    },
    ownsSubmission: (id: string) => owner?.kind === 'submit' && id === owner.id,
    releaseSubmission(id: string) {
      if (owner?.kind === 'submit' && id === owner.id) publish(null);
    },
    reset() {
      cancelCommand();
      if (owner) publish(null);
    },
    sendCommand(payload: Command, send: (message: ComposerHostMessage) => void) {
      return new Promise<void>((resolve, reject) => {
        if (pending) throw new Error('请等待当前上传完成');
        const finish = (accepted: boolean) => {
          if (pending?.request !== payload) return;
          pending = null;
          clearTimeout(timer);
          if (accepted) resolve();
          else
            reject(new Error(payload.name === 'begin-image-upload' ? '尚未开始上传' : '插入结果未确认，请先核对正文'));
        };
        const timer = setTimeout(() => finish(false), 1500);
        pending = { request: payload, finish };
        try {
          send({ type: 'COMMAND', payload });
        } catch {
          finish(false);
        }
      });
    },
    commandResult(answer: Answer) {
      if (!pending) return;
      const { name, uploadId, documentEpoch } = pending.request;
      if (name === answer.command && uploadId === answer.uploadId && documentEpoch === answer.documentEpoch)
        pending.finish(answer.accepted);
    }
  };
}
