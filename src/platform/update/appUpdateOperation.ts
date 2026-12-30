import type { DownloadTask } from 'expo-file-system';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { appUpdateProgress, type AppUpdateDownloadProgress, type AppUpdateInfo } from './appUpdate';
import type { AppUpdateArtifact } from './appUpdateDownload';

export type AppUpdatePhase = 'restoring' | 'idle' | 'checking' | 'downloading' | 'pausing' | 'verifying' | 'installing';
type Snapshot = {
  phase: AppUpdatePhase;
  artifact: AppUpdateArtifact | null;
  restoreFailed: boolean;
  appUpdateMessage: string;
  appUpdateInfo: AppUpdateInfo | null;
};

function observable<T>(value: T) {
  const { subscribe, notify } = createListenerSet();
  return {
    getSnapshot: () => value,
    subscribe,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      notify();
    }
  };
}

export function createAppUpdateProgress(initial: AppUpdateDownloadProgress | null = null) {
  return observable(initial);
}
export type AppUpdateProgressSource = Pick<ReturnType<typeof createAppUpdateProgress>, 'getSnapshot' | 'subscribe'>;

export function createAppUpdateOperations() {
  const progress = createAppUpdateProgress();
  const { set, getSnapshot, subscribe } = observable<Snapshot>({
    phase: 'restoring',
    artifact: null,
    restoreFailed: false,
    appUpdateMessage: '',
    appUpdateInfo: null
  });
  const publish = (patch: Partial<Snapshot>) => set({ ...getSnapshot(), ...patch });
  let automatic = true;
  type Attempt = { task?: DownloadTask; pauseRequested: boolean; allowInstall: boolean };
  let owner: Attempt | null = null;

  function start(phase: AppUpdatePhase, silent = false, allowInstall = false) {
    const attempt: Attempt = { pauseRequested: false, allowInstall };
    owner = attempt;
    const current = () => owner === attempt;
    const update = (patch: Partial<Snapshot>) => {
      if (current()) publish(patch);
    };
    update(silent ? { phase } : { phase, appUpdateMessage: '' });
    return {
      current,
      update,
      canInstall: () => current() && attempt.allowInstall,
      get pauseRequested() {
        return attempt.pauseRequested;
      },
      restart(artifact: AppUpdateArtifact) {
        if (!current()) return;
        progress.set(null);
        update({ phase: 'downloading', artifact, appUpdateMessage: '断点已失效，正在重新下载' });
      },
      restored(artifact: AppUpdateArtifact | null) {
        update({ artifact, restoreFailed: false });
      },
      created(task: DownloadTask) {
        if (current()) attempt.task = task;
      },
      released(task: DownloadTask) {
        if (attempt.task === task) delete attempt.task;
      },
      recordProgress(task: DownloadTask, bytes: number, total: number) {
        if (!current() || task !== attempt.task || getSnapshot().phase !== 'downloading') return;
        const next = appUpdateProgress(bytes, total);
        const last = progress.getSnapshot();
        if (last && last.downloadedBytes === next.downloadedBytes && last.totalBytes === next.totalBytes) return;
        progress.set(next);
        return next;
      },
      finished() {
        if (!current()) return;
        owner = null;
        progress.set(null);
        publish({ phase: 'idle' });
      }
    };
  }

  return {
    getSnapshot,
    subscribe,
    downloadProgress: progress as AppUpdateProgressSource,
    restore: () => start('restoring'),
    retire() {
      const task = owner?.task;
      owner = null;
      return task;
    },
    claimAutomaticCheck() {
      const available = automatic;
      automatic = false;
      return available;
    },
    leaveForeground() {
      if (owner) owner.allowInstall = false;
    },
    begin(kind: 'check' | 'download' | 'install', silent: boolean, foreground: boolean) {
      if (getSnapshot().phase !== 'idle') return null;
      if (kind === 'check') automatic = false;
      return start(
        ({ check: 'checking', download: 'downloading', install: 'verifying' } as const)[kind],
        silent,
        foreground && kind !== 'check'
      );
    },
    pause() {
      if (!owner || getSnapshot().phase !== 'downloading') return null;
      const target = owner;
      // 即使原生暂停失败，用户也已经撤销了下载结束后打开安装器的意图。
      target.pauseRequested = true;
      target.allowInstall = false;
      publish({ phase: 'pausing' });
      return {
        task: target.task,
        failed(appUpdateMessage: string) {
          if (owner === target && getSnapshot().phase === 'pausing')
            publish({ phase: 'downloading', appUpdateMessage });
        }
      };
    }
  };
}

export type AppUpdateOperation = ReturnType<ReturnType<typeof createAppUpdateOperations>['restore']>;
