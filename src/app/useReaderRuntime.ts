import { useLayoutEffect, useMemo, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { projectReaderSources } from '@/domain/reader/contentSourcePreferences';
import {
  createEmptyReaderState,
  readerStorageRestartMessage,
  type ReaderCommand,
  type ReaderSettingsUpdate,
  type ReaderState
} from '@/domain/reader/readerRecordState';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { errorMessage } from '@/platform/network/errors';
import {
  commitReaderCommand,
  exportReaderDataBackup,
  importReaderDataBackup,
  loadReaderState,
  subscribeReaderStorageFreeze
} from '@/platform/storage/readerDataStore';
import { AppDialog } from '@/ui/controls/appDialog';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { createReaderCommandQueue } from './readerCommandQueue';

type Notify = (message: string) => void;
async function loadInitialReaderData({
  isActive,
  notify,
  onLoaded
}: {
  isActive: () => boolean;
  notify: Notify;
  onLoaded: (data: ReaderState, status: 'ready' | 'recovery') => void;
}) {
  recordStartupPhase('reader-start');
  const trace = beginDiagnosticTrace('reader-data', 'restore');
  let data: ReaderState;
  try {
    data = await loadReaderState();
  } catch (error) {
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    if (isActive()) {
      onLoaded(createEmptyReaderState(), 'recovery');
      notify('本机资料读取失败，已进入恢复模式。请重启重试或导入备份。');
    }
    return;
  }
  finishDiagnosticTrace(trace, 'success');
  if (isActive()) onLoaded(data, 'ready');
}

export function useReaderRuntime({ notify }: { notify: Notify }) {
  const client = useQueryClient();
  const [queue] = useState(createReaderCommandQueue);
  const [snapshot, show] = useState(queue.snapshot);
  const notice = useLatestCallback(notify);

  useLayoutEffect(() => {
    const owner = queue.attached();
    const unsubscribe = subscribeReaderStorageFreeze(() => {
      queue.requireRestart();
      show(queue.snapshot);
    });
    void loadInitialReaderData({
      isActive: () => queue.current(owner.signal) && queue.status !== 'restart-required',
      notify: notice,
      onLoaded(data, status) {
        queue.restored(data, status);
        show(queue.snapshot);
        recordStartupPhase('reader-ready');
      }
    });
    return () => {
      owner.abort();
      unsubscribe();
    };
  }, [notice, queue]);

  const actions = useMemo(() => {
    function refresh(queryKey: QueryKey) {
      void client.cancelQueries({ queryKey });
      void client.invalidateQueries({ queryKey });
    }
    function unavailable() {
      return queue.status === 'restart-required' ? readerStorageRestartMessage : '本机资料尚未恢复，请先导入备份。';
    }
    function commitReaderData(command: ReaderCommand) {
      const op = queue.enqueue(command);
      if (!op) {
        if (!queue.signal.aborted) notice(unavailable());
        return;
      }
      show(queue.snapshot);
      const trace = beginDiagnosticTrace('reader-data', 'mutate');
      void commitReaderCommand(command).then(
        (receipt) => {
          queue.settled(op, receipt);
          if (!queue.signal.aborted) show(queue.snapshot);
          for (const collection of receipt.changed) refresh(readerLibraryQueryKeys.collection(collection));
          finishDiagnosticTrace(trace, 'success');
        },
        (error) => {
          queue.settled(op);
          finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
          if (!queue.signal.aborted) {
            show(queue.snapshot);
            notice(errorMessage(error));
          }
        }
      );
    }
    return {
      commitReaderData,
      updateSettings: (patch: ReaderSettingsUpdate) => commitReaderData({ type: 'settings', patch }),
      async exportBackup() {
        if (queue.status !== 'ready' || queue.signal.aborted) throw new Error(unavailable());
        return exportReaderDataBackup();
      },
      async importBackup(json: string) {
        const { signal, status } = queue;
        if (signal.aborted || (status !== 'ready' && status !== 'recovery')) throw new Error(unavailable());
        const isCurrent = () => queue.current(signal) && queue.status === 'recovery';
        const confirm = () =>
          AppDialog.ask(
            '替换损坏的本机资料？',
            '原有资料无法读取。替换后原件将无法恢复。',
            { text: '替换', style: 'destructive' },
            { signal }
          );
        const data = await importReaderDataBackup(json, status === 'recovery' ? { isCurrent, confirm } : undefined);
        refresh(readerLibraryQueryKeys.all);
        if (queue.current(signal)) {
          queue.restored(data, 'ready');
          show(queue.snapshot);
        }
      }
    };
  }, [client, notice, queue]);
  const { data, status, committedContentSources } = snapshot;
  const sources = data.settings.contentSources;
  const contentSources = useMemo(
    () => projectReaderSources(sources, committedContentSources),
    [sources, committedContentSources]
  );
  return {
    ...actions,
    readerData: data,
    readerDataRef: queue.dataRef,
    readerStatus: status,
    readerDataLoaded: status !== 'loading',
    contentSources
  };
}
