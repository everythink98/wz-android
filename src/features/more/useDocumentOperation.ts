import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { errorMessage } from '@/platform/network/errors';

type Operation = 'export' | 'import';
export type DocumentOperation = Operation | 'idle';
type Area = 'backup' | 'diagnostic';
type State = { operation: DocumentOperation } | { operation: 'finished'; message: string };

// One task survives a suspended view. The observing layout consumes its receipt exactly once.
function documentTask(area: Area) {
  let state: State = { operation: 'idle' };
  const observers = new Set<() => void>();
  function publish(next: State) {
    state = next;
    for (const observe of observers) observe();
  }
  return {
    subscribe(observer: () => void) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    snapshot: () => state,
    acknowledge(receipt: State) {
      if (receipt !== state || receipt.operation !== 'finished') return;
      publish({ operation: 'idle' });
      return receipt.message;
    },
    async run(operation: Operation, task: (trace: DiagnosticTrace) => Promise<string | null>) {
      if (state.operation !== 'idle') return;
      publish({ operation });
      const trace = beginDiagnosticTrace(area, operation);
      try {
        const message = await task(trace);
        finishDiagnosticTrace(trace, message ? 'success' : 'canceled');
        publish(message ? { operation: 'finished', message } : { operation: 'idle' });
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
        publish({ operation: 'finished', message: errorMessage(error) });
      }
    }
  };
}

export function useDocumentOperation(area: Area, notify: (message: string) => void) {
  const [job] = useState(() => documentTask(area));
  const receipt = useSyncExternalStore(job.subscribe, job.snapshot);
  useLayoutEffect(() => {
    const message = job.acknowledge(receipt);
    if (message) notify(message);
  }, [receipt, job, notify]);
  const operation: DocumentOperation = receipt.operation === 'finished' ? 'idle' : receipt.operation;
  return { operation, run: job.run };
}
