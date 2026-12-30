import type { DownloadTask } from 'expo-file-system';
import type { AppUpdateDownloadProgress, AppUpdateInfo } from './appUpdate';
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
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      listeners.forEach((send) => send());
    }
  };
}

export function createAppUpdateProgress(initial: AppUpdateDownloadProgress | null = null) {
  return observable(initial);
}
export type AppUpdateProgressSource = Pick<ReturnType<typeof createAppUpdateProgress>, 'getSnapshot' | 'subscribe'>;

export function createAppUpdateOperations() {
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
      stage(next: 'downloading' | 'verifying' | 'installing') {
        update({ phase: next });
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
      acceptsProgress(task: DownloadTask) {
        return current() && task === attempt.task && getSnapshot().phase === 'downloading';
      },
      finished() {
        if (!current()) return false;
        owner = null;
        publish({ phase: 'idle' });
        return true;
      }
    };
  }

  return {
    getSnapshot,
    subscribe,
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
