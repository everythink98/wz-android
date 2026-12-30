import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, NativeModules } from 'react-native';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { createAppUpdateOperations, createAppUpdateProgress, type AppUpdateOperation } from './appUpdateOperation';
import {
  type ApkInstaller,
  checkGithubAppUpdate,
  CURRENT_APP_VERSION,
  formatAppUpdateDownloadProgress,
  openApkInstaller,
  isApkDigestMismatch,
  isInvalidApk,
  sameAppUpdate
} from './appUpdate';
import {
  type AppUpdateArtifact,
  appUpdateFile,
  createAppUpdateDownload,
  finishAppUpdateDownload,
  inspectAppUpdateArtifact,
  measureAppUpdatePrefix,
  prepareAppUpdateArtifact,
  restoreAppUpdateArtifact,
  saveAppUpdateArtifact,
  verifyAppUpdateFile
} from './appUpdateDownload';
import { errorMessage } from '@/platform/network/errors';
import type { Fetcher } from '@/platform/network/request';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';

type UseAppUpdateRuntimeOptions = {
  autoCheck?: boolean;
  beforeRequest: () => Promise<void>;
  fetcher: Fetcher;
  notify: (message: string) => void;
};
type UpdateTrace = ReturnType<typeof beginDiagnosticTrace>;

// One app-level writer. A rebuilt runtime must wait for the old writer and its metadata saves to settle.
const updateWriter = createKeyedSerialRunner<null>();

export function useAppUpdateRuntime({ autoCheck = false, beforeRequest, fetcher, notify }: UseAppUpdateRuntimeOptions) {
  const [operations] = useState(createAppUpdateOperations);
  const snapshot = useSyncExternalStore(operations.subscribe, operations.getSnapshot);
  const [downloadProgress] = useState(createAppUpdateProgress);
  const notifyRef = useRef(notify);
  useEffect(() => {
    notifyRef.current = notify;
  }, [notify]);

  useEffect(() => {
    const visibility = AppState.addEventListener('change', (state) => {
      if (state !== 'active') operations.leaveForeground();
    });
    const operation = operations.restore();
    void updateWriter
      .run(null, async () => {
        if (operation.current()) operation.restored(await restoreAppUpdateArtifact());
      })
      .catch((error) => operation.update({ restoreFailed: true, appUpdateMessage: errorMessage(error) }))
      .finally(operation.finished);
    return () => {
      visibility.remove();
      const task = operations.retire();
      if (task?.state === 'active') void task.pauseAsync().catch(() => undefined);
    };
  }, [operations]);

  const runOperation = useCallback(
    async (
      operation: 'check' | 'download' | 'install',
      action: (request: AppUpdateOperation, trace: UpdateTrace) => Promise<void>,
      silent = false
    ) => {
      const request = operations.begin(operation, silent, AppState.currentState === 'active');
      if (!request) return;
      const trace = beginDiagnosticTrace('update', operation);
      try {
        await updateWriter.run(null, async () => {
          if (request.current()) await action(request, trace);
        });
        const { artifact } = operations.getSnapshot();
        finishDiagnosticTrace(trace, request.current() ? 'success' : 'canceled', {
          ...(operation === 'download'
            ? {
                state: artifact?.kind === 'verified' ? 'verified' : 'paused',
                downloadedBytes: artifact?.kind === 'verified' ? artifact.bytes : artifact?.downloadedBytes || 0
              }
            : {})
        });
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
        if (request.current() && !silent) {
          const { artifact: saved } = operations.getSnapshot();
          const recovery =
            operation === 'check' || !saved
              ? ''
              : saved.kind === 'verified'
                ? '，安装包已保留，可再次安装'
                : saved.downloadedBytes > 0
                  ? '，进度已保留，可继续下载'
                  : '，可重新下载';
          const message = `${errorMessage(error)}${recovery}`;
          request.update({ appUpdateMessage: message });
          notifyRef.current(message);
        }
      } finally {
        if (request.finished()) downloadProgress.set(null);
      }
    },
    [downloadProgress, operations]
  );

  const checkAppUpdate = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      await runOperation(
        'check',
        async (request, trace) => {
          await beforeRequest();
          if (!request.current()) return;
          const update = await checkGithubAppUpdate(withDiagnosticFetcher(trace, fetcher));
          if (!request.current()) return;
          request.update({ appUpdateInfo: update });
          if (!silent) notifyRef.current(update ? `发现新版 ${update.version}` : `已是最新版 ${CURRENT_APP_VERSION}`);
        },
        silent
      );
    },
    [beforeRequest, fetcher, runOperation]
  );

  const openVerifiedArtifact = useCallback(async (uri: string, request: AppUpdateOperation, trace: UpdateTrace) => {
    if (!request.canInstall() || AppState.currentState !== 'active') return;
    request.stage('installing');
    await openApkInstaller(NativeModules.ApkInstallerModule as ApkInstaller | undefined, uri);
    if (!request.current()) return;
    markDiagnosticStage(trace, 'apply', { state: 'installer-opened' });
    notifyRef.current('已打开安装确认');
  }, []);

  const installArtifact = useCallback(
    async (
      target: Extract<AppUpdateArtifact, { kind: 'verified' }>,
      request: AppUpdateOperation,
      trace: UpdateTrace
    ) => {
      request.stage('verifying');
      const file = appUpdateFile(target.update, true);
      try {
        await verifyAppUpdateFile(file, target.update, trace);
      } catch (error) {
        if (request.current() && isInvalidApk(error)) {
          if (file.exists) file.delete();
          request.update({
            artifact: { kind: 'partial', update: target.update, totalBytes: target.bytes, downloadedBytes: 0 }
          });
        }
        throw error;
      }
      await openVerifiedArtifact(file.uri, request, trace);
    },
    [openVerifiedArtifact]
  );

  const transfer = useCallback(
    async (target: AppUpdateArtifact, request: AppUpdateOperation, trace: UpdateTrace) => {
      let latest = target;
      let pendingSave = Promise.resolve();
      try {
        if (target.kind === 'partial') {
          if (!request.pauseRequested) await beforeRequest();
          for (let attempt = 0; attempt < 2; attempt++) {
            let saveError: unknown;
            if (!request.current() || request.pauseRequested || latest.kind === 'verified') break;
            if (attempt > 0) {
              // Drop the rejected prefix only when this writer can start its replacement.
              const partial = appUpdateFile(latest.update);
              if (partial.exists) partial.delete();
              markDiagnosticStage(trace, 'transport', {
                state: 'full-download-retry',
                retryCount: 1,
                downloadedBytes: 0
              });
              downloadProgress.set(null);
              request.update({ artifact: latest, appUpdateMessage: '断点已失效，正在重新下载' });
            }
            request.stage('downloading');
            const { task, offset } = createAppUpdateDownload(latest, (data) => {
              if (!request.acceptsProgress(task) || latest.kind !== 'partial') return;
              const progress = formatAppUpdateDownloadProgress(
                target.update.version,
                data.bytesWritten,
                data.totalBytes
              );
              downloadProgress.set(progress);
              // A resumed request can report a replacement's size while the old prefix remains on disk.
              if (!resuming && progress.totalBytes !== latest.totalBytes) {
                latest = { ...latest, totalBytes: progress.totalBytes };
                const snapshot = latest;
                pendingSave = pendingSave
                  .then(() => saveAppUpdateArtifact(snapshot))
                  .catch((error) => {
                    markDiagnosticStage(trace, 'persist', { state: 'failure', reason: 'storage_error' });
                    saveError = error;
                  });
              }
            });
            const resuming = offset > 0;
            if (offset !== latest.downloadedBytes) latest = { ...latest, downloadedBytes: offset };
            request.created(task);
            markDiagnosticStage(trace, 'transport', {
              endpoint: 'github',
              method: 'GET',
              state: resuming ? 'resuming' : 'start',
              downloadedBytes: latest.downloadedBytes,
              retryCount: attempt
            });
            try {
              const result = await (resuming ? task.resumeAsync() : task.downloadAsync());
              if (!request.current()) return;
              if (!result) break;
              await pendingSave;
              request.stage('verifying');
              request.update({ appUpdateMessage: '' });
              latest = await finishAppUpdateDownload(latest, result, trace);
              if (saveError) throw saveError;
              break;
            } catch (error) {
              if (!request.current()) return;
              const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
              const rejectedRange = ['ERR_DOWNLOAD_RANGE', 'ERR_DOWNLOAD_RANGE_NOT_SATISFIABLE'].includes(String(code));
              const corruptAppend = task.appendedRange && isApkDigestMismatch(error);
              if (attempt === 0 && resuming && (rejectedRange || corruptAppend)) {
                if (rejectedRange) latest = await inspectAppUpdateArtifact(latest, trace);
                if (latest.kind === 'verified') break;
                await pendingSave;
                if (!request.current() || request.pauseRequested) break;
                latest = { ...latest, totalBytes: null, downloadedBytes: 0 };
                await saveAppUpdateArtifact(latest);
              } else {
                throw error;
              }
            } finally {
              request.released(task);
            }
          }
        }
      } finally {
        await pendingSave;
        if (request.current()) {
          if (latest.kind === 'partial') {
            const measured = measureAppUpdatePrefix(
              latest,
              appUpdateFile(latest.update),
              downloadProgress.getSnapshot()?.totalBytes
            );
            if (measured.totalBytes !== latest.totalBytes) {
              try {
                await saveAppUpdateArtifact(measured);
              } catch {
                markDiagnosticStage(trace, 'persist', { state: 'failure', reason: 'storage_error' });
              }
            }
            latest = measured;
          }
          request.update({ artifact: latest });
        }
      }
      if (!request.current()) return;
      request.update({ appUpdateMessage: '' });
      if (latest.kind === 'verified' && request.canInstall() && AppState.currentState === 'active') {
        await installArtifact(latest, request, trace);
      }
    },
    [beforeRequest, downloadProgress, installArtifact]
  );

  const startAppUpdateDownload = useCallback(async () => {
    const { appUpdateInfo: update, restoreFailed, artifact: existing } = operations.getSnapshot();
    if (!update || restoreFailed) return;
    await runOperation('download', async (request, trace) => {
      const target =
        sameAppUpdate(existing?.update, update) && existing ? existing : await prepareAppUpdateArtifact(update, trace);
      if (!request.current()) return;
      request.update({ artifact: target });
      await transfer(target, request, trace);
    });
  }, [operations, runOperation, transfer]);

  const resumeAppUpdateDownload = useCallback(async () => {
    const { artifact: target } = operations.getSnapshot();
    if (!target || target.kind === 'verified') return;
    await runOperation('download', async (request, trace) => {
      const restored = await inspectAppUpdateArtifact(target, trace);
      if (request.current()) await transfer(restored, request, trace);
    });
  }, [operations, runOperation, transfer]);

  const pauseAppUpdateDownload = useCallback(async () => {
    const pause = operations.pause();
    if (!pause) return;
    const trace = beginDiagnosticTrace('update', 'pause');
    const task = pause.task;
    if (task?.state === 'active') {
      try {
        await task.pauseAsync();
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
        pause.failed(errorMessage(error));
        return;
      }
    }
    finishDiagnosticTrace(trace, 'success', { state: 'paused' });
  }, [operations]);

  const installAppUpdate = useCallback(async () => {
    const { artifact: target, restoreFailed } = operations.getSnapshot();
    if (target?.kind !== 'verified' && !restoreFailed) return;
    await runOperation('install', async (request, trace) => {
      if (restoreFailed) {
        const restored = await restoreAppUpdateArtifact();
        if (!request.current()) return;
        request.restored(restored);
        // The restore just checked this exact file in the same operation.
        if (restored?.kind === 'verified') {
          await openVerifiedArtifact(appUpdateFile(restored.update, true).uri, request, trace);
        }
      } else if (target?.kind === 'verified') {
        await installArtifact(target, request, trace);
      }
    });
  }, [installArtifact, openVerifiedArtifact, operations, runOperation]);

  useEffect(() => {
    if (autoCheck && snapshot.phase === 'idle' && operations.claimAutomaticCheck())
      void checkAppUpdate({ silent: true });
  }, [autoCheck, checkAppUpdate, operations, snapshot.phase]);

  return useMemo(
    () => ({
      ...snapshot,
      appUpdateBusy: snapshot.phase !== 'idle',
      downloadProgress,
      checkAppUpdate,
      startAppUpdateDownload,
      pauseAppUpdateDownload,
      resumeAppUpdateDownload,
      installAppUpdate
    }),
    [
      snapshot,
      downloadProgress,
      checkAppUpdate,
      startAppUpdateDownload,
      pauseAppUpdateDownload,
      resumeAppUpdateDownload,
      installAppUpdate
    ]
  );
}
