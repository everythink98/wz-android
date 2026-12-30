import { useCallback } from 'react';
import { ReaderBackupCanceledError } from '@/domain/reader/readerBackup';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { pickBackupFileText } from '@/platform/storage/backupImportFile';
import { saveBackupDocument } from '@/platform/storage/backupExport';
import { safeFileName } from '@/platform/storage/backupFiles';
import { useDocumentOperation } from './useDocumentOperation';

export function useBackupStatusController({
  notify,
  exportBackup,
  importBackup
}: {
  notify: (message: string) => void;
  exportBackup: () => Promise<string>;
  importBackup: (json: string) => Promise<void>;
}) {
  const { operation: backupOperation, run } = useDocumentOperation('backup', notify);
  const exportBackupFile = useCallback(
    () =>
      run('export', async (trace) => {
        const contents = await exportBackup();
        markDiagnosticStage(trace, 'persist');
        const result = await saveBackupDocument(safeFileName('wz-reader-backup', 'json'), contents);
        return result.status === 'saved' ? '备份已保存到所选位置' : null;
      }),
    [exportBackup, run]
  );
  const importBackupFile = useCallback(
    () =>
      run('import', async (trace) => {
        const contents = await pickBackupFileText();
        if (contents === null) return null;
        markDiagnosticStage(trace, 'apply');
        try {
          await importBackup(contents);
        } catch (error) {
          if (error instanceof ReaderBackupCanceledError) return null;
          throw error;
        }
        return '备份已恢复';
      }),
    [importBackup, run]
  );
  return { backupOperation, exportBackupFile, importBackupFile };
}
