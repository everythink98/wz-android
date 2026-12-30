import { exportDiagnosticLog, type DiagnosticExportMetadata } from '@/platform/diagnostics/diagnosticFileStore';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useDocumentOperation } from './useDocumentOperation';

export function useDiagnosticLogController({
  getCurrentScreen,
  metadata,
  notify
}: {
  getCurrentScreen: () => DiagnosticExportMetadata['currentScreen'];
  metadata: DiagnosticExportMetadata;
  notify: (message: string) => void;
}) {
  const { operation, run } = useDocumentOperation('diagnostic', notify);
  const exportDiagnosticLogFile = useLatestCallback(() =>
    run('export', async (trace) => {
      markDiagnosticStage(trace, 'persist');
      await exportDiagnosticLog({ ...metadata, currentScreen: getCurrentScreen() });
      return '诊断日志已生成';
    })
  );
  return { diagnosticBusy: operation !== 'idle', exportDiagnosticLogFile };
}
