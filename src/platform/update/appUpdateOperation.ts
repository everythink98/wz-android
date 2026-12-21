import type { DownloadTask } from 'expo-file-system';
import { createListenerSet } from '@/domain/shared/listenerSet';
import type { AppUpdateDownloadProgress, AppUpdateInfo } from './appUpdate';
import type { AppUpdateArtifact } from './appUpdateDownload';

export function createAppUpdateProgress(initial: AppUpdateDownloadProgress | null = null) {
  let current = initial;
  const listeners = createListenerSet();
  return {
    getSnapshot: () => current,
    subscribe: listeners.subscribe,
    set(next: AppUpdateDownloadProgress | null) {
      if (
        current?.title === next?.title &&
        current?.downloadedBytes === next?.downloadedBytes &&
        current?.totalBytes === next?.totalBytes
      )
        return;
      current = next;
      listeners.notify();
    }
  };
}
export type AppUpdateProgressSource = Pick<ReturnType<typeof createAppUpdateProgress>, 'getSnapshot' | 'subscribe'>;

export type AppUpdatePhase = 'restoring' | 'idle' | 'checking' | 'downloading' | 'pausing' | 'verifying' | 'installing';
type ActivePhase = Exclude<AppUpdatePhase, 'idle'>;
type Operation = { pauseRequested: boolean; task?: DownloadTask };
type UpdateSnapshot = {
  phase: AppUpdatePhase;
  appUpdateInfo: AppUpdateInfo | null;
  artifact: AppUpdateArtifact | null;
  restoreFailed: boolean;
  appUpdateMessage: string;
};

export function createAppUpdateOperations() {
  const listeners = createListenerSet();
  let snapshot: UpdateSnapshot = {
    phase: 'restoring',
    appUpdateInfo: null,
    artifact: null,
    restoreFailed: false,
    appUpdateMessage: ''
  };
  let active: Operation | 'idle' | 'detached' = 'detached';
  let automaticCheckStarted = false;

  function publish(changes: Partial<UpdateSnapshot>) {
    if ((Object.keys(changes) as (keyof UpdateSnapshot)[]).every((key) => snapshot[key] === changes[key])) return;
    snapshot = { ...snapshot, ...changes };
    listeners.notify();
  }

  function start(phase: ActivePhase, silent = false) {
    const operation: Operation = { pauseRequested: false };
    active = operation;
    publish(silent ? { phase } : { phase, appUpdateMessage: '' });
    return {
      current: () => active === operation,
      get pauseRequested() {
        return operation.pauseRequested;
      },
      stage(next: 'downloading' | 'verifying' | 'installing') {
        if (active === operation) publish({ phase: next });
      },
      update(changes: Partial<Omit<UpdateSnapshot, 'phase'>>) {
        if (active === operation) publish(changes);
      },
      restored(artifact: AppUpdateArtifact | null) {
        if (active === operation) publish({ artifact, restoreFailed: false, appUpdateMessage: '' });
      },
      created(task: DownloadTask) {
        operation.task = task;
      },
      acceptsProgress(task: DownloadTask) {
        return active === operation && snapshot.phase === 'downloading' && operation.task === task;
      },
      released(task: DownloadTask) {
        if (operation.task === task) operation.task = undefined;
        task.release();
      },
      finished() {
        if (active !== operation) return false;
        operation.task?.release();
        active = 'idle';
        publish({ phase: 'idle' });
        return true;
      }
    };
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: listeners.subscribe,
    restore: () => start('restoring'),
    retire() {
      const task = typeof active === 'object' ? active.task : undefined;
      active = 'detached';
      return task;
    },
    claimAutomaticCheck() {
      if (active !== 'idle' || automaticCheckStarted) return false;
      automaticCheckStarted = true;
      return true;
    },
    begin(kind: 'check' | 'download' | 'install', silent: boolean) {
      if (active !== 'idle') return null;
      return start(kind === 'check' ? 'checking' : kind === 'download' ? 'downloading' : 'verifying', silent);
    },
    pause() {
      if (typeof active !== 'object' || snapshot.phase !== 'downloading') return null;
      const operation = active;
      // A failed native pause leaves a running task, but still rules out automatic installation.
      operation.pauseRequested = true;
      publish({ phase: 'pausing' });
      return {
        task: operation.task,
        failed(appUpdateMessage: string) {
          if (active === operation && snapshot.phase === 'pausing') publish({ phase: 'downloading', appUpdateMessage });
        }
      };
    }
  };
}

export type AppUpdateOperation = NonNullable<ReturnType<ReturnType<typeof createAppUpdateOperations>['begin']>>;
