import { useQueryClient } from '@tanstack/react-query';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { projectReaderSources } from '@/domain/reader/contentSourcePreferences';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import { errorMessage } from '@/platform/network/errors';
import {
  createEmptyReaderState,
  readerStorageRestartMessage,
  type ReaderCommand,
  type ReaderSettingsUpdate,
  type ReaderState
} from '@/domain/reader/readerRecordState';
import {
  commitReaderCommand,
  exportReaderDataBackup,
  importReaderDataBackup,
  loadReaderState,
  subscribeReaderStorageFreeze
} from '@/platform/storage/readerDataStore';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { prepareSavedReaderFonts } from '@/ui/theme/useReaderFonts';
import { createReaderCommandQueue } from './readerCommandQueue';

export async function loadInitialReaderData({
  isActive,
  load = loadReaderState,
  notify,
  onLoaded
}: {
  isActive: () => boolean;
  load?: () => Promise<ReaderState>;
  notify: (message: string) => void;
  onLoaded: (data: ReaderState, status: 'ready' | 'recovery') => void;
}) {
  try {
    const state = await load();
    if (isActive()) onLoaded(state, 'ready');
  } catch (error) {
    if (!isActive()) return;
    notify(`本机资料读取失败，已进入恢复模式；请先导入备份再修改本机资料：${errorMessage(error)}`);
    onLoaded(createEmptyReaderState(), 'recovery');
  }
}

export function useReaderRuntime({ notify }: { notify: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [commands] = useState(createReaderCommandQueue);
  const [view, setView] = useState(commands.snapshot);
  const { data: readerData, status: readerStatus, committedContentSources } = view;
  const contentSources = useMemo(
    () => projectReaderSources(readerData.settings.contentSources, committedContentSources),
    [readerData.settings.contentSources, committedContentSources]
  );
  const readerDataRef = commands.dataRef;
  const notifyRef = useCommittedRef(notify);
  const publish = useCallback(() => {
    if (commands.active) setView(commands.snapshot);
  }, [commands]);
  const requireRestart = useCallback(() => {
    const initializing = commands.status === 'loading';
    commands.requireRestart();
    publish();
    if (initializing) recordStartupPhase('reader-ready');
  }, [commands, publish]);
  useLayoutEffect(() => {
    const lifetime = commands.attached();
    const unsubscribe = subscribeReaderStorageFreeze(requireRestart);
    return () => {
      unsubscribe();
      lifetime.abort();
    };
  }, [commands, requireRestart]);

  const commitReaderData = useCallback(
    (command: ReaderCommand) => {
      const operation = commands.enqueue(command);
      if (!operation) {
        if (!commands.active) return;
        switch (commands.status) {
          case 'restart-required':
            notifyRef.current(readerStorageRestartMessage);
            break;
          case 'recovery':
            notifyRef.current('本机资料读取失败，请先导入备份再修改本机资料。');
            break;
          case 'loading':
            notifyRef.current('本机资料尚未加载完成，请稍后再试。');
            break;
        }
        return;
      }
      const trace = beginDiagnosticTrace('reader-data', 'mutate', { state: 'queued' });
      publish();
      // Storage is the single ordering owner. UI completion handlers preserve the
      // same order and rebase pending absolute intents after success or rollback.
      void commitReaderCommand(command).then(
        (change) => {
          if (commands.settled(operation, change)) publish();
          for (const collection of change.changed)
            void queryClient.invalidateQueries({ queryKey: readerLibraryQueryKeys.collection(collection) });
          finishDiagnosticTrace(trace, 'success');
        },
        (error) => {
          if (commands.settled(operation)) publish();
          finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
          if (commands.current(operation.owner)) notifyRef.current(errorMessage(error));
        }
      );
    },
    [commands, notifyRef, publish, queryClient]
  );

  const updateSettings = useCallback(
    (patch: ReaderSettingsUpdate) => commitReaderData({ type: 'settings', patch }),
    [commitReaderData]
  );
  const importBackup = useCallback(
    async (json: string) => {
      if (commands.status === 'restart-required') throw new Error(readerStorageRestartMessage);
      if (commands.status === 'loading') throw new Error('本机资料尚未加载完成，请稍后再试。');
      const state = await importReaderDataBackup(json, commands.status === 'recovery');
      // Import invalidates all loaded collections, even when membership is equal.
      commands.restored(state, 'ready');
      void queryClient.invalidateQueries({ queryKey: readerLibraryQueryKeys.all });
      publish();
    },
    [commands, publish, queryClient]
  );

  const exportBackup = useCallback(() => {
    if (commands.status === 'restart-required') return Promise.reject(new Error(readerStorageRestartMessage));
    if (commands.status !== 'ready') return Promise.reject(new Error('本机资料尚未恢复，无法导出。'));
    return exportReaderDataBackup();
  }, [commands]);

  useEffect(() => {
    if (commands.status !== 'loading') return;
    const owner = commands.signal;
    const isActive = () => commands.current(owner) && commands.status === 'loading';
    void loadInitialReaderData({
      isActive,
      load: async () => {
        const state = await loadReaderState();
        if (isActive()) await prepareSavedReaderFonts(queryClient, state.settings);
        return state;
      },
      notify: (message) => notifyRef.current(message),
      onLoaded: (state, status) => {
        commands.restored(state, status);
        publish();
        recordStartupPhase('reader-ready');
      }
    });
  }, [commands, notifyRef, publish, queryClient]);

  return {
    commitReaderData,
    updateSettings,
    contentSources,
    readerData,
    readerStatus,
    readerDataLoaded: readerStatus !== 'loading',
    readerDataRef,
    importBackup,
    exportBackup
  };
}
